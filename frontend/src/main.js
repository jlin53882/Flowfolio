import { api, ApiError } from "./api/client.js";
import { addItem, addMedia, moveGoal, removeItem, updateItem } from "./api/changes.js";
import { load, loadMore, mutate, prefetch, refreshSummaries } from "./api/store.js";
import { dateText, duration, hours, money, monthOf, today } from "./utils/format.js";
import { renderGallery } from "./gallery.js";
import { PHOTO_ACCEPT, UPLOADING_TEXT, failedBefore, invalidMessage, isUploading, splitFiles, uploadBatch } from "./uploads.js";
import { confirmFiles, createPicker, showFailures } from "./picker.js";
import "./styles/kai-font.css";
import "./styles/main.css";

const app = document.querySelector("#app");
const navItems = [
  ["dashboard", "總覽", "⌂", "main"],
  ["works", "工作紀錄", "▣", "main"],
  ["portfolio", "作品集", "▧", "main"],
  ["gallery", "日常照片庫", "▦", "main"],
  ["practice", "目標", "◎", "main"],
  ["todos", "待辦", "✓", "main"],
  ["analytics", "分析", "◒", "manage"],
  ["settings", "設定", "⚙", "manage"],
];
const navGroups = [["main", "主要功能"], ["manage", "管理"]];
const drawerQuery = window.matchMedia("(max-width: 1023px)");

const state = {
  route: location.hash.replace(/^#\/?/, "") || "dashboard",
  month: monthOf(),
  date: today(),
  workEditing: null,
  goalEditing: null,
  goalFormOpen: false,
  todoEditing: null,
  todoFormOpen: false,
  finishedOpen: {},
  portfolioEditing: null,
  portfolioFormOpen: false,
  workFormOpen: false,
  portfolioError: "",
  workSearch: "",
  workMode: "year",
  workPick: null,
  workOpen: {},
};

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  Object.entries(props).forEach(([key, value]) => {
    if (key === "className") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "htmlFor") node.htmlFor = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value !== undefined && value !== null) node.setAttribute(key, value);
  });
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

// 非同步操作期間停用按鈕：點下去立刻看得到回應，也避免重複送出。
async function whileBusy(node, task) {
  node.disabled = true;
  node.setAttribute("aria-busy", "true");
  try { await task; } finally { node.disabled = false; node.removeAttribute("aria-busy"); }
}

function button(label, className = "secondary", onClick, type = "button") {
  const variants = className.replace(/^button\s+/, "");
  const node = el("button", { className: `c-button ${variants}`, type, text: label });
  if (onClick) node.addEventListener("click", (event) => {
    const result = onClick(event);
    if (result?.then) whileBusy(node, result);
  });
  return node;
}

// 目前頁面的清單重畫函式；{ local: true } 只用手上資料，否則再向伺服器確認。
let reloadPage = () => {};
// 整頁重畫前收掉目前頁面佔用的資源（例如選圖預覽的 object URL）。
let disposePage = () => {};
// 目前頁面依 state 重畫表單的函式。送出後可能換過頁，所以一律呼叫「現在」這一頁的。
let remountForm = () => {};
// 尚未完成的寫入與上傳，離開網頁前要提醒。
let unsaved = 0;
// 送出失敗的表單內容，讓使用者不必重打。
const drafts = {};
let pendingSerial = 0;

window.addEventListener("beforeunload", (event) => {
  if (!unsaved) return;
  event.preventDefault();
  event.returnValue = "";
});

const pendingItem = (fields) => ({ ...fields, id: `pending-${(pendingSerial += 1)}`, pending: true });

// 畫面立刻套用變更；伺服器拒絕時還原並提示。回傳 { result }，失敗回傳 null。
async function commit(change, request, message) {
  unsaved += 1;
  try {
    const result = await mutate(change, request, () => reloadPage({ local: true }));
    if (message) toast(message);
    refreshSummaries();
    return { result };
  } catch (error) {
    toast(formatError(error), "error");
    return null;
  } finally {
    unsaved -= 1;
    reloadPage();
  }
}

// 還沒被伺服器確認的項目不能再操作。
function markPending(node, item) {
  if (item.pending) {
    node.classList.add("is-pending");
    node.querySelectorAll("button, input").forEach((control) => { control.disabled = true; });
  }
  return node;
}

// 送出後留在畫面上的空白表單，使用者還沒有動過（也沒有換頁或改成編輯別筆）。
const isUntouched = (card) => card.isConnected && !card.querySelector("[data-dirty]");

function trackDirty(form) {
  form.addEventListener("input", () => { form.dataset.dirty = "true"; });
}

// 儲存失敗：表單還沒被動過就直接填回；使用者已在打下一筆時改提供按鈕，避免蓋掉。
function restoreDraft(name, draft, formId, restore) {
  drafts[name] = draft;
  const form = document.querySelector(`#${formId}`);
  if (!form) return;
  const fill = () => { restore(draft.editing); remountForm(); };
  // 使用者正在改另一筆時也不打斷。
  if (!form.dataset.dirty && !form.dataset.editing) { fill(); return; }
  form.querySelector(".form-actions").append(button("填回剛才沒存成功的內容", "button ghost small", fill));
}

// 編輯時只送有改的欄位：這段期間別人（或另一台裝置）改過的其他欄位不會被舊內容蓋掉。
function changedFields(body, original) {
  return Object.fromEntries(Object.entries(body).filter(([name, value]) => value !== original[name]));
}

// 草稿只填回同一種狀態的表單：新增的草稿給新增表單，修改的草稿給同一筆的修改表單。
function takeDraft(name, editing) {
  const draft = drafts[name];
  if (!draft || draft.editing?.id !== editing?.id) return undefined;
  delete drafts[name];
  return draft;
}

// 新增或修改一筆紀錄：表單立刻清空、清單立刻更新。changes 是實際送出的欄位，body 是整份表單（存失敗時填回）。
async function saveRecord({ name, body, changes = body, preview, editing, message, formId, restore }) {
  if (editing && !Object.keys(changes).length) { toast("沒有需要儲存的變更"); return true; }
  const change = editing ? updateItem(name, editing.id, preview) : addItem(name, pendingItem(preview));
  const request = () => api(editing ? `/api/v1/${name}/${editing.id}` : `/api/v1/${name}`, { method: editing ? "PATCH" : "POST", body: changes });
  const saved = await commit(change, request, message);
  if (!saved) restoreDraft(name, { body, editing }, formId, restore);
  return saved;
}

function onSubmit(form, task) {
  form.addEventListener("submit", (event) => { event.preventDefault(); task(); });
}

// 只採用最後一次請求的結果，避免較慢的舊回應蓋掉新的搜尋結果。
function latestOnly() {
  let sequence = 0;
  return () => { const id = ++sequence; return () => id === sequence; };
}

// 打字即時搜尋；中文輸入法組字中先不查，選字完成才查。
function onSearchInput(input, run) {
  input.addEventListener("input", (event) => { if (!event.isComposing) run(); });
  input.addEventListener("compositionend", run);
}

// 顯示快取後更新失敗時，保留畫面並告知資料可能不是最新。
const showStale = () => toast("無法更新，畫面是上次讀到的資料", "error");

// 進入／取消編輯只換表單卡片，清單不動、不重新讀取。
function mountCard(current, next) {
  current.replaceWith(next);
  return next;
}

// 長清單分頁：先畫已載入的項目，捲到接近底部（或按「顯示更多」）再向伺服器要下一頁。
function renderList(host, key, entry, create, footer = host) {
  host.append(...entry.items.map(create));
  let busy = false;
  const more = button("顯示更多", "ghost small load-more", () => loadNext());
  const observer = new IntersectionObserver((entries) => { if (entries.some((item) => item.isIntersecting)) loadNext(); }, { rootMargin: "600px" });
  function update(remaining) {
    if (remaining <= 0) { more.remove(); return; }
    more.textContent = `顯示更多（尚有 ${remaining} 筆）`;
    footer.append(more);
    observer.observe(more);
  }
  async function loadNext() {
    if (busy) return;
    busy = true;
    observer.disconnect();
    try {
      const loaded = await loadMore(key, () => more.isConnected);
      if (!loaded) return;
      const { added, remaining } = loaded;
      host.append(...added.map(create));
      update(added.length ? remaining : 0);
    } catch (error) {
      toast(formatError(error), "error");
      more.textContent = "載入失敗，再試一次";
    } finally { busy = false; }
  }
  update(entry.total - entry.items.length);
}

function field(label, type, name, value = "", options = {}) {
  const wrapper = el("label", { className: "c-field" });
  wrapper.append(el("span", { className: "c-field-label", text: label }));
  const input = el(type === "textarea" ? "textarea" : "input", {
    id: options.id || name,
    name,
    type: type === "textarea" ? undefined : type,
    value: type === "textarea" ? undefined : value,
    placeholder: options.placeholder,
    list: options.list,
    min: options.min,
    max: options.max,
    step: options.step,
    required: options.required,
    className: "c-input",
  });
  if (type === "textarea") input.textContent = value;
  if (options.rows) input.rows = options.rows;
  wrapper.append(input);
  return wrapper;
}

function setValue(container, selector, value) {
  const target = container.querySelector(selector);
  if (target) target.value = value ?? "";
}

function getValue(container, selector) {
  return container.querySelector(selector)?.value?.trim() || "";
}

function monthText(month) {
  const [year, value] = String(month || "").split("-");
  return year && value ? `${year}年${Number(value)}月` : "未設定";
}

function isWholeMonth(item) {
  return Number(item.day) === 0 && Boolean(item.month);
}

function lastDayOfMonth(month) {
  const [year, value] = month.split("-").map(Number);
  return `${month}-${String(new Date(year, value, 0).getDate()).padStart(2, "0")}`;
}

function formatError(error) {
  if (error instanceof ApiError) return error.message;
  return "目前無法完成操作，請確認後端服務仍在執行。";
}

function toast(message, type = "success") {
  // 提示區放在 #app 之外：renderShell() 會整頁重繪 #app，放在裡面的提示會在操作後立刻被清掉。
  const area = document.querySelector("#toast-area") || document.body.appendChild(el("div", { id: "toast-area", "aria-live": "polite", popover: "manual" }));
  const item = el("div", { className: `toast ${type}`, text: message });
  area.append(item);
  // 重新放到最上層，開著全螢幕檢視器或對話框時才看得到。
  if (area.showPopover) {
    if (area.matches(":popover-open")) area.hidePopover();
    area.showPopover();
  } else {
    // 較舊的瀏覽器沒有這個功能：改放進開著的對話框裡。
    (document.querySelector("dialog[open]") || document.body).append(area);
  }
  window.setTimeout(() => item.remove(), 3600);
}

function setLoading(container, message = "載入中…") {
  container.replaceChildren(el("div", { className: "loading", text: message }));
}

function emptyState(message, action) {
  const box = el("div", { className: "empty-state" });
  box.append(el("div", { className: "empty-icon", text: "○" }), el("h3", { text: message }));
  if (action) box.append(action);
  return box;
}

function pageFrame(eyebrow, title, description = "") {
  const frame = el("div", { className: "page-frame" });
  const header = el("header", { className: "page-header" });
  const copy = el("div", {});
  copy.append(el("div", { className: "c-eyebrow", text: eyebrow }), el("h1", { text: title }));
  if (description) copy.append(el("p", { className: "page-description", text: description }));
  header.append(copy);
  frame.append(header);
  return frame;
}

function card(title, subtitle = "") {
  const node = el("section", { className: "c-card" });
  if (title) {
    const header = el("div", { className: "c-card-header" });
    const copy = el("div", {});
    copy.append(el("h2", { text: title }));
    if (subtitle) copy.append(el("p", { className: "muted", text: subtitle }));
    header.append(copy);
    node.append(header);
  }
  return node;
}

// 手機／平板抽屜關閉時把側欄設為 inert，避免 Tab 鍵跑進看不到的選單；桌機版常駐可操作。
function syncSidebarInert(shell) {
  const sidebar = shell.querySelector(".sidebar");
  sidebar.inert = drawerQuery.matches && !shell.classList.contains("nav-open");
}

function closeDrawer(shell, toggle) {
  shell.classList.remove("nav-open");
  syncSidebarInert(shell);
  document.body.classList.remove("nav-locked");
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-label", "開啟導覽選單");
}

function renderShell() {
  disposePage();
  disposePage = () => {};
  const active = navItems.some(([key]) => key === state.route) ? state.route : "dashboard";
  if (active !== state.route) history.replaceState(null, "", "#/dashboard");
  state.route = active;
  const [, activeLabel, activeIcon] = navItems.find(([key]) => key === active);
  const dashboardHeaderBrandMarkup = active === "dashboard"
    ? '<div class="main-brand-photo"><img src="/assets/flowfolio-wordmark-cropped.jpg" alt="Flowfolio 右上角品牌字樣" /></div>'
    : "";
  app.innerHTML = `
    <div class="app-shell">
      <aside class="sidebar" id="app-sidebar" aria-label="側邊導覽">
        <div class="brand"><span class="brand-mark" aria-hidden="true">F</span><div><strong>Flowfolio</strong><small>工作與目標節奏</small></div></div>
        <nav class="sidebar-nav" aria-label="主要導覽"></nav>
        <div class="sidebar-footer"><span class="sidebar-avatar" aria-hidden="true">本</span><div><strong>資料存在這台電腦</strong><small><span class="status-dot"></span>知道網址就能使用</small></div></div>
      </aside>
      <div class="sidebar-backdrop" aria-hidden="true"></div>
      <div class="main-column">
        <header class="topbar">
          <button class="menu-toggle" type="button" aria-label="開啟導覽選單" aria-expanded="false" aria-controls="app-sidebar"><span></span><span></span><span></span></button>
          <div class="topbar-title"><span aria-hidden="true">${activeIcon}</span><strong>${activeLabel}</strong></div>
        </header>
        <main class="main-content${active === "dashboard" ? " has-brand" : ""}">${dashboardHeaderBrandMarkup}<div id="page"></div></main>
      </div>
    </div>
  `;
  const sidebarNav = app.querySelector(".sidebar-nav");
  const menuToggle = app.querySelector(".menu-toggle");
  const appShell = app.querySelector(".app-shell");
  document.body.classList.remove("nav-locked");
  syncSidebarInert(appShell);
  menuToggle.addEventListener("click", () => {
    const isOpen = appShell.classList.toggle("nav-open");
    document.body.classList.toggle("nav-locked", isOpen);
    syncSidebarInert(appShell);
    menuToggle.setAttribute("aria-expanded", String(isOpen));
    menuToggle.setAttribute("aria-label", isOpen ? "關閉導覽選單" : "開啟導覽選單");
    // 開啟後把焦點移進選單，鍵盤與螢幕閱讀器使用者可直接操作。
    if (isOpen) sidebarNav.querySelector("a.active, a")?.focus();
  });
  app.querySelector(".sidebar-backdrop").addEventListener("click", () => closeDrawer(appShell, menuToggle));
  appShell.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && appShell.classList.contains("nav-open")) { closeDrawer(appShell, menuToggle); menuToggle.focus(); }
  });
  navGroups.forEach(([group, groupLabel]) => {
    sidebarNav.append(el("div", { className: "nav-section-label", text: groupLabel }));
    navItems.filter((item) => item[3] === group).forEach(([key, label, icon]) => {
      const link = el("a", { className: `nav-link ${active === key ? "active" : ""}`, href: `#/${key}`, "aria-label": label, title: label });
      if (active === key) link.setAttribute("aria-current", "page");
      link.append(el("span", { className: "nav-icon", "aria-hidden": "true", text: icon }), el("span", { className: "nav-label", text: label }));
      link.addEventListener("click", () => closeDrawer(appShell, menuToggle));
      sidebarNav.append(link);
    });
  });
  renderPage(app.querySelector("#page"));
}

drawerQuery.addEventListener("change", () => {
  const shell = app.querySelector(".app-shell");
  const toggle = app.querySelector(".menu-toggle");
  if (shell && toggle) closeDrawer(shell, toggle);
});

function renderPage(outlet) {
  reloadPage = () => {};
  remountForm = () => {};
  const pages = { dashboard: renderDashboard, works: renderWorks, portfolio: renderPortfolio, gallery: renderGalleryPage, practice: renderGoals, todos: renderTodos, analytics: renderAnalytics, settings: renderSettings };
  (pages[state.route] || renderDashboard)(outlet);
}

function statCard(label, value, detail, accent) {
  const node = el("article", { className: `stat-card accent-${accent}` });
  node.append(el("span", { className: "stat-label", text: label }), el("strong", { className: "stat-value", text: value }), el("span", { className: "stat-detail", text: detail }));
  return node;
}

const dashboardKey = () => `/api/v1/dashboard?month=${encodeURIComponent(state.month)}&selected_date=${state.date}`;

async function renderDashboard(outlet) {
  const frame = pageFrame("今天的工作台", "目標與生活\n放在同一個節奏裡~", "收入、工作時數與目標狀態各自保留來源。");
  frame.querySelector("h1").classList.add("dashboard-title");
  const controls = el("div", { className: "toolbar dashboard-toolbar" });
  controls.append(field("統計月份", "month", "month", state.month), field("查看日期", "date", "date", state.date));
  const todayButton = button("今天", "button ghost", () => { dateInput.value = today(); monthInput.value = monthOf(); reload(); });
  controls.append(todayButton, button("重新整理", "button secondary", () => reload()));
  frame.querySelector(".page-header").append(controls);
  const stats = el("div", { className: "stats-grid" });
  const body = el("div", { className: "dashboard-grid" });
  const dailyCard = card("指定日期的安排", "待辦、工作與目標依指定日期顯示。");
  const recentCard = card("最近活動", "依建立時間顯示最近 8 筆紀錄。");
  const dailyList = el("div", { className: "stack-list" });
  const recentList = el("div", { className: "stack-list" });
  dailyCard.append(dailyList);
  recentCard.append(recentList);
  body.append(dailyCard, recentCard);
  frame.append(stats, body);
  outlet.replaceChildren(frame);

  const monthInput = controls.querySelector('[name="month"]');
  const dateInput = controls.querySelector('[name="date"]');
  const begin = latestOnly();
  async function reload({ local = false } = {}) {
    const isLatest = begin();
    state.month = monthInput.value || monthOf();
    state.date = dateInput.value || today();
    const key = dashboardKey();
    setLoading(stats, "讀取統計…");
    const show = (data) => {
      if (!isLatest()) return;
      stats.replaceChildren(
        statCard("本月收入", money(data.income), "工作紀錄收入合計", "teal"),
        statCard("本月工作時數", hours(data.work_minutes), "工作紀錄時間合計", "blue"),
        statCard("進行中目標", data.active_goals ?? 0, "尚未達成的目標", "violet"),
        statCard("當日完成率", `${data.completion_rate}%`, `${data.date} 的已完成項目`, "amber"),
      );
      dailyList.replaceChildren();
      if (!data.daily.length) {
        dailyList.append(emptyState("這一天還沒有安排"));
      }
      data.daily.forEach((item) => {
        const title = item.kind === "todo" ? item.title : item.kind === "work" ? item.name : item.kind === "goal" ? item.title : item.piece;
        const detail = item.kind === "todo" ? `${item.time || "未排時間"}${item.location ? ` · ${item.location}` : ""}` : item.kind === "work" ? `${isWholeMonth(item) ? `整月紀錄（${monthText(item.month)}）` : "當日"} · ${item.type} · ${money(item.income)}` : item.kind === "goal" ? (item.status === "completed" ? "已達成" : "進行中") : duration(item.duration_seconds);
        const row = el("div", { className: `list-row ${item.completed || item.status === "completed" ? "is-done" : ""}` });
        row.append(el("span", { className: `kind-dot ${item.kind}`, text: item.kind === "todo" ? "待" : item.kind === "work" ? "工" : item.kind === "goal" ? "目" : "練" }), el("div", { className: "row-main" }, [el("strong", { text: title }), el("small", { text: detail })]));
        if (item.kind === "todo") row.append(button(item.completed ? "已完成" : "完成", "button ghost small", () => { commit(updateItem("todos", item.id, { completed: !item.completed }), () => api(`/api/v1/todos/${item.id}`, { method: "PATCH", body: { completed: !item.completed } })); }));
        if (item.kind === "goal") row.append(button("查看目標", "button ghost small", () => (location.hash = "#/practice")));
        dailyList.append(row);
      });
      recentList.replaceChildren();
      if (!data.recent.length) recentList.append(emptyState("還沒有活動紀錄"));
      data.recent.forEach((item) => {
        const row = el("div", { className: "list-row" });
        row.append(el("span", { className: `kind-dot ${item.kind}`, text: item.kind === "work" ? "工" : "練" }), el("div", { className: "row-main" }, [el("strong", { text: item.title }), el("small", { text: `${item.kind === "work" ? "工作" : "練習"} · ${isWholeMonth(item) ? `${monthText(item.month)}（整月）` : dateText(item.date)}` })]));
        recentList.append(row);
      });
    };
    try {
      await load(key, show, { local, isLive: () => isLatest() && stats.isConnected, onStale: showStale });
    } catch (error) {
      if (!isLatest()) return;
      stats.replaceChildren(emptyState(formatError(error), button("再試一次", "button secondary", reload)));
      dailyList.replaceChildren();
      recentList.replaceChildren();
    }
  }
  // 月份與日期互相同步：換月份時把查看日期移到該月（同日或月底），換日期時統計月份跟著走。
  monthInput.addEventListener("change", () => {
    const month = monthInput.value;
    if (!month) return;
    if (dateInput.value.slice(0, 7) !== month) {
      const day = Number((dateInput.value || today()).slice(8, 10));
      const last = lastDayOfMonth(month);
      dateInput.value = `${month}-${String(Math.min(day, Number(last.slice(8, 10)))).padStart(2, "0")}`;
    }
    reload();
  });
  dateInput.addEventListener("change", () => {
    if (!dateInput.value) return;
    monthInput.value = dateInput.value.slice(0, 7);
    reload();
  });
  reloadPage = reload;
  reload();
}

function workForm(editing, onCancel, values = editing) {
  const form = el("form", { className: "form-grid", id: "work-form" });
  const editingDate = values?.date || today();
  const editingMonth = values?.month || editingDate.slice(0, 7);
  const editingDay = values ? String(values.day ?? Number(editingDate.slice(8, 10))) : "";
  const typeField = field("紀錄性質", "text", "type", values?.type || "工作", { required: true, list: "work-type-options", placeholder: "選擇或輸入：工作、志工、演出、比賽" });
  const typeOptions = el("datalist", { id: "work-type-options" });
  ["工作", "志工", "演出", "比賽", "學習", "會議", "其他"].forEach((value) => typeOptions.append(el("option", { value })));
  typeField.append(typeOptions);
  form.append(field("年月", "month", "month", editingMonth, { required: true }), field("日（選填）", "number", "day", editingDay, { min: 0, max: 31, step: 1, placeholder: "留空或輸入 0 表示整月" }), field("紀錄名稱", "text", "name", values?.name || "", { required: true, placeholder: "例如：品牌視覺整理、社區服務、校際演出" }), typeField, field("收入（TWD，選填）", "number", "income", values?.income || "0", { min: 0, max: 1000000000, step: 1 }), field("投入時數（選填）", "number", "hours", values?.hours || "0", { min: 0, step: 0.25 }), field("內容摘要", "textarea", "notes", values?.notes || "", { rows: 3 }));
  const actions = el("div", { className: "form-actions" });
  actions.append(button(editing ? "儲存修改" : "新增工作", "button primary", undefined, "submit"));
  if (editing) actions.append(button("取消編輯", "button secondary", () => { state.workEditing = null; onCancel(); }));
  form.append(actions);
  return form;
}

const WORKS_KEY = "/api/v1/works";
const WORK_MODES = [["year", "依年份"], ["type", "依性質"], ["both", "年份＋性質"]];
const workYear = (item) => String(item.month || item.date || "").slice(0, 4) || "未設定";
const workKind = (item) => item.type || "工作";
const workHours = (value) => Number(Number(value || 0).toFixed(2));

function groupBy(items, keyOf) {
  const groups = new Map();
  items.forEach((item) => {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  });
  return groups;
}

function workRow(item, actions) {
  const text = String(item.month || item.date || "");
  const month = text.slice(5, 7);
  const day = isWholeMonth(item) ? 0 : Number(item.day ?? String(item.date).slice(8, 10));
  // 依性質分組時沒有年份標題，日期要帶年份。
  const full = state.workMode === "type";
  const date = full ? `${workYear(item)}/${month}${day ? `/${String(day).padStart(2, "0")}` : ""}` : `${Number(month)}月${day ? `${day}日` : ""}`;
  const meta = el("div", { className: "work-meta" });
  if (state.workMode === "year") meta.append(el("span", { className: "type-chip", text: workKind(item) }));
  meta.append(el("span", { text: `${money(item.income)} · ${workHours(item.hours)} 小時` }));
  const info = el("div", { className: "work-info" }, [el("strong", { text: item.name })]);
  if (item.notes) info.append(el("span", { className: "work-abstract", text: item.notes, title: item.notes }));
  info.append(meta);
  const menu = el("div", { className: "work-row-menu", hidden: "" }, [
    button("編輯", "button ghost small", () => actions.edit(item)),
    button("刪除", "button danger small", () => actions.remove(item)),
  ]);
  const more = el("button", { type: "button", className: "work-more", "aria-label": `編輯或刪除：${item.name}`, "aria-expanded": "false", text: "⋯" });
  more.addEventListener("click", () => {
    menu.hidden = !menu.hidden;
    more.setAttribute("aria-expanded", String(!menu.hidden));
  });
  const line = el("div", { className: "work-row" }, [el("div", { className: full ? "work-date is-full" : "work-date", text: date }), info, more]);
  return markPending(el("div", { className: "work-item" }, [line, menu]), item);
}

// 收著的群組先不建列，打開時才畫，筆數多也不拖慢。
function workGroup({ id, title, items, forced, sub }, fill) {
  const sum = (name) => items.reduce((total, item) => total + Number(item[name] || 0), 0);
  const stats = el("small", {}, [el("span", { text: `${items.length} 筆` }), el("span", { text: `${money(sum("income"))} · ${workHours(sum("hours"))} 小時` })]);
  const summary = el("summary", {}, [el("strong", { text: title }), stats]);
  const details = el("details", { className: sub ? "work-group is-sub" : "work-group", "data-id": id }, [summary]);
  details.fill = () => {
    if (details.dataset.filled) return;
    details.dataset.filled = "true";
    fill(details);
  };
  // 預設收合；只有搜尋中，或這次停留在本頁時打開過的組才展開。
  if (forced || state.workOpen[id]) { details.open = true; details.fill(); }
  summary.addEventListener("click", () => {
    if (!details.open) details.fill();
    if (!forced) state.workOpen[id] = !details.open;
  });
  return details;
}

// 回傳符合目前分類與搜尋的筆數。
function renderWorkGroups(host, items, actions) {
  const term = state.workSearch.toLowerCase();
  const pick = state.workPick;
  const picked = pick ? items.filter((item) => (pick.kind === "year" ? workYear(item) : workKind(item)) === pick.value) : items;
  const shown = term ? picked.filter((item) => [item.name, item.type, item.notes].some((value) => String(value || "").toLowerCase().includes(term))) : picked;
  if (!shown.length) { host.replaceChildren(emptyState(items.length ? "這個條件下沒有工作紀錄" : "還沒有工作紀錄")); return 0; }
  const rows = (list) => (details) => details.append(el("div", { className: "work-rows" }, list.map((item) => workRow(item, actions))));
  const byType = state.workMode === "type";
  const groups = [...groupBy(shown, byType ? workKind : workYear)];
  host.replaceChildren(...groups.map(([key, list]) => {
    const group = { id: `${state.workMode}:${key}`, title: byType ? key : `${key} 年`, items: list, forced: Boolean(term) };
    if (state.workMode !== "both") return workGroup(group, rows(list));
    return workGroup(group, (details) => details.append(...[...groupBy(list, workKind)].map(([kind, subList]) => (
      workGroup({ ...group, id: `${group.id}:${kind}`, title: kind, items: subList, sub: true }, rows(subList))
    ))));
  }));
  return shown.length;
}

// 左側分類抽屜：用 modal dialog，背景、Esc、焦點都由瀏覽器處理。
function categoryDrawer(getItems, onPick) {
  const dialog = el("dialog", { className: "category-drawer", "aria-label": "分類" });
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
  let startX = null;
  dialog.addEventListener("touchstart", (event) => { startX = event.touches[0].clientX; }, { passive: true });
  dialog.addEventListener("touchend", (event) => {
    if (startX !== null && event.changedTouches[0].clientX - startX < -50) dialog.close();
    startX = null;
  });
  const entry = (label, count, pick) => {
    const current = state.workPick?.kind === pick?.kind && state.workPick?.value === pick?.value;
    const node = el("button", { type: "button", className: "drawer-item", "aria-current": String(current) }, [el("span", { text: label }), el("small", { text: `${count} 筆` })]);
    node.addEventListener("click", () => { dialog.close(); onPick(pick); });
    return node;
  };
  const open = () => {
    const items = getItems();
    const close = el("button", { type: "button", className: "drawer-close", "aria-label": "關閉分類", text: "✕" });
    close.addEventListener("click", () => dialog.close());
    dialog.replaceChildren(el("div", { className: "category-drawer-body" }, [
      el("header", {}, [el("strong", { text: "分類" }), close]),
      entry("全部紀錄", items.length, null),
      el("h2", { text: "年份" }),
      ...[...groupBy(items, workYear)].map(([year, list]) => entry(`${year} 年`, list.length, { kind: "year", value: year })),
      el("h2", { text: "性質" }),
      ...[...groupBy(items, workKind)].map(([kind, list]) => entry(kind, list.length, { kind: "type", value: kind })),
    ]));
    dialog.showModal();
  };
  return { dialog, open };
}

async function renderWorks(outlet) {
  const frame = pageFrame("Works", "工作紀錄", "用穩定 ID 管理每一筆工作，收入與工作時數分開統計。");
  frame.classList.add("works-page");
  let formCard = el("section");
  const formSlot = el("div", { className: "page-form-slot" }, [formCard]);
  const search = field("搜尋", "search", "search", state.workSearch, { placeholder: "搜尋名稱、摘要" });
  const addButton = button("＋ 新增工作", "button primary", () => {
    state.workFormOpen = !state.workFormOpen;
    state.workEditing = null;
    mountForm();
  });
  const toolbar = el("div", { className: "toolbar page-toolbar works-toolbar" }, [addButton, search]);
  const modes = el("div", { className: "work-modes", role: "group", "aria-label": "分類方式" });
  WORK_MODES.forEach(([mode, label]) => {
    const node = el("button", { type: "button", className: "work-mode", "aria-pressed": String(state.workMode === mode), text: label });
    node.addEventListener("click", () => {
      state.workMode = mode;
      modes.querySelectorAll("button").forEach((other) => other.setAttribute("aria-pressed", String(other === node)));
      draw();
    });
    modes.append(node);
  });
  let items;
  const list = el("div", { className: "work-list" });
  const drawer = categoryDrawer(() => items || [], (pick) => { state.workPick = pick; draw(); });
  const tool = (label, onClick, aria) => {
    const node = el("button", { type: "button", className: "work-tool", "aria-label": aria, text: label });
    node.addEventListener("click", onClick);
    return node;
  };
  // 由外到內處理：外層打開後，內層群組才會建立。
  const setAll = (open) => {
    const apply = (nodes) => nodes.forEach((details) => {
      if (open) details.fill();
      details.open = open;
      state.workOpen[details.dataset.id] = open;
      apply(details.querySelectorAll(":scope > details"));
    });
    apply(list.querySelectorAll(":scope > details"));
  };
  const summary = el("p", { className: "work-summary", "aria-live": "polite" });
  const tools = el("div", { className: "work-tools" }, [tool("分類", drawer.open), tool("展開", () => setAll(true), "全部展開"), tool("收合", () => setAll(false), "全部收合"), summary]);
  const chip = el("button", { type: "button", className: "work-picked", hidden: "" });
  chip.addEventListener("click", () => { state.workPick = null; draw(); });
  frame.append(toolbar, formSlot, modes, tools, chip, list, drawer.dialog);
  outlet.replaceChildren(frame);
  const edit = (item) => { state.workEditing = item; mountForm(); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const remove = (item) => {
    if (!confirm("確定要刪除這筆工作紀錄嗎？")) return;
    if (state.workEditing?.id === item.id) { state.workEditing = null; state.workFormOpen = false; mountForm(); }
    commit(removeItem("works", item.id), () => api(`/api/v1/works/${item.id}`, { method: "DELETE" }), "工作紀錄已刪除");
  };
  function draw() {
    if (!items) return;
    summary.textContent = `共 ${renderWorkGroups(list, items, { edit, remove })} 筆`;
    const pick = state.workPick;
    chip.hidden = !pick;
    if (pick) chip.textContent = `只看：${pick.kind === "year" ? `${pick.value} 年` : pick.value} ✕`;
  }
  const readForm = (form) => {
    const month = getValue(form, '[name="month"]');
    const day = getValue(form, '[name="day"]');
    return { date: `${month}-01`, month, day: day ? Number(day) : 0, name: getValue(form, '[name="name"]'), type: getValue(form, '[name="type"]'), income: getValue(form, '[name="income"]') || "0", hours: getValue(form, '[name="hours"]') || "0", notes: getValue(form, '[name="notes"]') };
  };
  function mountForm() {
    const editing = state.workEditing;
    const open = Boolean(editing) || state.workFormOpen;
    addButton.textContent = open && !editing ? "收起表單" : "＋ 新增工作";
    if (!open) { formCard = mountCard(formCard, el("section", { hidden: "" })); return; }
    const draft = takeDraft("works", editing);
    const next = card(editing ? "編輯工作" : "新增工作");
    const cancel = () => { state.workFormOpen = false; mountForm(); };
    const form = workForm(editing, cancel, draft?.body || editing);
    if (editing) form.dataset.editing = editing.id;
    trackDirty(form);
    next.append(form);
    formCard = mountCard(formCard, next);
    onSubmit(form, async () => {
      const body = readForm(form);
      const { month } = body;
      const changes = editing ? changedFields(body, readForm(workForm(editing, cancel))) : body;
      // 日期由年、月、日一起決定，改了其中一個就整組送。
      if (editing && ("month" in changes || "day" in changes)) Object.assign(changes, { date: body.date, month, day: body.day });
      // 送出期間表單留著（清空），存失敗才填得回來；存成功且沒有接著打下一筆就收起。
      state.workEditing = null;
      state.workFormOpen = true;
      mountForm();
      const blank = formCard;
      const preview = { ...changes };
      if ("month" in changes) preview.date = `${month}-${String(body.day || 1).padStart(2, "0")}`;
      if ("hours" in changes) preview.work_minutes = Math.round(Number(body.hours) * 60);
      // 打開剛存的那一組，不然存進收著的年份會看不到。
      [`year:${month.slice(0, 4)}`, `type:${body.type}`, `both:${month.slice(0, 4)}`, `both:${month.slice(0, 4)}:${body.type}`].forEach((id) => { state.workOpen[id] = true; });
      const saved = await saveRecord({ name: "works", body, changes, preview, editing, message: editing ? "工作紀錄已更新" : "工作紀錄已新增", formId: "work-form", restore: (item) => { state.workEditing = item; state.workFormOpen = true; } });
      if (saved && isUntouched(blank)) { state.workFormOpen = false; mountForm(); }
    });
  }
  remountForm = mountForm;
  mountForm();
  const begin = latestOnly();
  async function reload({ local = false } = {}) {
    const isLatest = begin();
    try {
      await load(WORKS_KEY, (entry) => {
        if (!isLatest()) return;
        items = entry.items;
        draw();
      }, { local, isLive: () => isLatest() && list.isConnected, onStale: showStale });
    } catch (error) { if (isLatest()) list.replaceChildren(emptyState(formatError(error), button("再試一次", "button secondary", reload))); }
  }
  onSearchInput(search.querySelector("input"), () => { state.workSearch = search.querySelector("input").value.trim(); draw(); });
  reloadPage = reload;
  await reload();
}

function todoForm(editing, onCancel, values = editing) {
  const form = el("form", { className: "form-grid", id: "todo-form" });
  form.append(field("日期", "date", "date", values?.date || state.date, { required: true }), field("時間", "time", "time", values?.time || ""), field("標題", "text", "title", values?.title || "", { required: true, placeholder: "例如：整理專案資料" }), field("地點", "text", "location", values?.location || ""));
  const actions = el("div", { className: "form-actions" }); actions.append(button(editing ? "儲存修改" : "新增待辦", "button primary", undefined, "submit")); if (editing) actions.append(button("取消編輯", "button secondary", () => { state.todoEditing = null; onCancel(); })); form.append(actions); return form;
}

function goalForm(editing, onCancel, values = editing) {
  const form = el("form", { className: "form-grid", id: "goal-form" });
  const fields = [
    field("目標名稱", "text", "title", values?.title || "", { required: true, placeholder: "例如：完成一本書" }),
    field("目標類別", "text", "category", values?.category || "學習", { required: true, placeholder: "例如：學習、工作、健康" }),
    field("目標日期", "date", "due_date", values?.due_date || ""),
    field("內容摘要", "textarea", "description", values?.description || "", { rows: 4 }),
  ];
  form.append(...fields);
  const actions = el("div", { className: "form-actions" });
  actions.append(button(editing ? "儲存目標" : "建立目標", "button primary", undefined, "submit"));
  if (editing) actions.append(button("取消編輯", "button secondary", () => { state.goalEditing = null; onCancel(); }));
  form.append(actions);
  return form;
}

// 待辦和目標共用的版面：一列一件的橫卡，點卡片看操作，打勾的收到下面。
function daysAway(date) {
  const days = Math.round((Date.parse(date) - Date.parse(today())) / 86400000);
  if (days === 0) return "今天";
  return days > 0 ? `還有 ${days} 天` : `過期 ${-days} 天`;
}

function todoCover(item) {
  const day = new Date(`${item.date}T00:00:00`);
  return [el("small", { text: `${day.getMonth() + 1}月` }), el("span", { className: "task-day", text: day.getDate() }), el("small", { text: `週${"日一二三四五六"[day.getDay()]}${item.time ? ` ${item.time}` : ""}` })];
}

const TODO_PAGE = {
  name: "todos",
  eyebrow: "Todos",
  title: "待辦事項",
  description: "把日期、時間與地點保留在同一筆資料裡，完成狀態可直接回寫。",
  noun: "待辦",
  unit: "件待辦",
  searchHint: "搜尋標題、地點",
  finished: "已完成",
  doneAction: "標記完成",
  undoAction: "改回未完成",
  empty: "目前沒有待辦",
  cleared: "都做完了",
  confirmDelete: "確定要刪除這個待辦嗎？",
  deleted: "待辦已刪除",
  keys: ["/api/v1/todos"],
  formId: "todo-form",
  form: todoForm,
  editingKey: "todoEditing",
  openKey: "todoFormOpen",
  read: (form) => ({ date: getValue(form, '[name="date"]'), time: getValue(form, '[name="time"]') || null, title: getValue(form, '[name="title"]'), location: getValue(form, '[name="location"]') }),
  preview: (body) => ({ ...body, completed: false }),
  saved: () => "待辦已儲存",
  isDone: (item) => Boolean(item.completed),
  setDone: (item, completed) => commit(updateItem("todos", item.id, { completed }), () => api(`/api/v1/todos/${item.id}`, { method: "PATCH", body: { completed } })),
  cover: todoCover,
  date: (item) => item.date,
  dateline: (item) => [dateText(item.date), item.completed ? "已完成" : daysAway(item.date)],
  meta: (item) => `${dateText(item.date)}${item.time ? ` ${item.time}` : ""}`,
  summary: (item) => item.location,
  searchable: (item) => [item.title, item.location],
};

const goalDue = (item) => (item.due_date ? `期限 ${dateText(item.due_date)}` : "未設定期限");
const goalFinishedAt = (item) => (item.completed_at ? `完成於 ${dateText(item.completed_at.slice(0, 10))}` : "已達成");

const GOAL_PAGE = {
  name: "goals",
  eyebrow: "Goals",
  title: "目標紀錄與回報",
  description: "不限鋼琴，建立學習、工作、健康與生活中的各種目標。",
  noun: "目標",
  unit: "個目標",
  searchHint: "搜尋名稱、類別或摘要",
  finished: "已達成",
  doneAction: "標記已達成",
  undoAction: "恢復進行中",
  empty: "目前沒有進行中的目標",
  cleared: "進行中的目標都達成了",
  confirmDelete: "確定要刪除這個目標與進度紀錄嗎？",
  deleted: "目標已刪除",
  keys: ["/api/v1/goals?status=active", "/api/v1/goals?status=completed"],
  formId: "goal-form",
  form: goalForm,
  editingKey: "goalEditing",
  openKey: "goalFormOpen",
  read: (form) => ({ title: getValue(form, '[name="title"]'), category: getValue(form, '[name="category"]'), due_date: getValue(form, '[name="due_date"]') || null, description: getValue(form, '[name="description"]') }),
  preview: (body) => ({ ...body, status: "active", progress_percent: 0, completed_at: null, target_value: "1" }),
  saved: (editing) => (editing ? "目標已更新" : "目標已建立"),
  isDone: (item) => item.status === "completed",
  setDone: (item, completed) => {
    const body = { current_value: completed ? item.target_value : "0", record_date: today(), note: completed ? "標記為已達成" : "恢復進行中" };
    return commit(moveGoal(item, completed), () => api(`/api/v1/goals/${item.id}/progress`, { method: "POST", body }), completed ? "目標已達成" : "目標已恢復進行中");
  },
  cover: (item) => [el("span", { className: "task-word", text: item.category }), el("small", { text: item.status === "completed" ? "已達成" : "進行中" })],
  date: (item) => item.due_date,
  dateline: (item) => [goalDue(item), item.status === "completed" ? goalFinishedAt(item) : item.due_date ? daysAway(item.due_date) : ""],
  meta: (item) => [item.category, goalDue(item), item.status === "completed" ? goalFinishedAt(item) : ""].filter(Boolean).join(" · "),
  summary: (item) => item.description,
  searchable: (item) => [item.title, item.category, item.description],
};

async function renderTaskPage(outlet, page) {
  const frame = pageFrame(page.eyebrow, page.title, page.description);
  frame.classList.add("task-page");
  const entries = new Map();
  let term = "";
  const addLabel = `＋ 新增${page.noun}`;
  const addButton = button(addLabel, "button primary", () => {
    state[page.openKey] = state[page.editingKey] ? true : !state[page.openKey];
    state[page.editingKey] = null;
    mountForm();
  });
  const search = field("搜尋", "search", "search", "", { placeholder: page.searchHint });
  const toolbar = el("div", { className: "toolbar page-toolbar works-toolbar" }, [addButton, search]);
  let formCard = el("section");
  const formSlot = el("div", { className: "page-form-slot" }, [formCard]);
  const count = el("p", { className: "task-count", "aria-live": "polite" });
  const list = el("div");
  const sheet = el("dialog", { className: "task-sheet", "aria-label": `${page.noun}內容` });
  sheet.addEventListener("click", (event) => { if (event.target === sheet) sheet.close(); });
  frame.append(toolbar, formSlot, count, list, sheet);
  outlet.replaceChildren(frame);

  function mountForm() {
    const editing = state[page.editingKey];
    const open = Boolean(editing) || state[page.openKey];
    addButton.textContent = open && !editing ? "收起表單" : addLabel;
    if (!open) { formCard = mountCard(formCard, el("section", { hidden: "" })); return; }
    const draft = takeDraft(page.name, editing);
    const next = card(`${editing ? "編輯" : "新增"}${page.noun}`);
    const close = () => { state[page.openKey] = false; mountForm(); };
    const form = page.form(editing, close, draft?.body || editing);
    if (editing) form.dataset.editing = editing.id;
    trackDirty(form);
    next.append(form);
    formCard = mountCard(formCard, next);
    onSubmit(form, async () => {
      const body = page.read(form);
      const changes = editing ? changedFields(body, page.read(page.form(editing, close))) : body;
      // 送出期間表單留著（清空），存失敗才填得回來；存成功且沒有接著打下一筆就收起。
      state[page.editingKey] = null;
      state[page.openKey] = true;
      mountForm();
      const blank = formCard;
      const saved = await saveRecord({ name: page.name, body, changes, preview: editing ? changes : page.preview(body), editing, message: page.saved(editing), formId: page.formId, restore: (item) => { state[page.editingKey] = item; state[page.openKey] = true; } });
      if (saved && isUntouched(blank)) close();
    });
  }

  const edit = (item) => { state[page.editingKey] = item; mountForm(); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const remove = (item) => {
    if (!confirm(page.confirmDelete)) return;
    if (state[page.editingKey]?.id === item.id) { state[page.editingKey] = null; state[page.openKey] = false; mountForm(); }
    commit(removeItem(page.name, item.id), () => api(`/api/v1/${page.name}/${item.id}`, { method: "DELETE" }), page.deleted);
  };

  function showSheet(item) {
    const done = page.isDone(item);
    const act = (label, variant, run) => button(label, variant, () => { sheet.close(); run(); });
    const body = el("div", { className: "task-sheet-body" }, [el("h2", { text: item.title }), el("p", { className: "task-meta", text: page.meta(item) })]);
    const summary = page.summary(item);
    if (summary) body.append(el("p", { text: summary }));
    body.append(el("div", { className: "task-sheet-actions" }, [
      act(done ? page.undoAction : page.doneAction, "button primary", () => page.setDone(item, !done)),
      act("編輯", "button ghost", () => edit(item)),
      act("刪除", "button danger", () => remove(item)),
    ]));
    sheet.replaceChildren(body);
    sheet.showModal();
  }

  function taskCard(item) {
    const done = page.isDone(item);
    const [when, status] = page.dateline(item);
    const text = el("span", { className: "task-text" }, [el("span", { className: "task-dateline" }, [el("span", { text: when }), el("span", { text: status })]), el("span", { className: "task-title", text: item.title })]);
    const summary = page.summary(item);
    if (summary) text.append(el("span", { className: "task-summary", text: summary }));
    const open = el("button", { type: "button", className: "task-open" }, [el("span", { className: "task-cover" }, page.cover(item)), text]);
    open.addEventListener("click", () => showSheet(item));
    const check = el("input", { type: "checkbox", "aria-label": `${page.finished}：${item.title}` });
    check.checked = done;
    check.addEventListener("change", () => page.setDone(item, check.checked));
    return markPending(el("article", { className: done ? "task-card is-done" : "task-card" }, [open, el("label", { className: "task-check" }, check)]), item);
  }

  // 一次先畫 100 張，捲到接近底部再接著畫，筆數多也不拖慢；重畫時保留已經畫出的張數，捲動位置不跳。
  const drawn = {};
  function rows(items, part) {
    const box = el("div", { className: "task-list" });
    let shown = 0;
    const more = button("顯示更多", "ghost small load-more", () => { grow(shown + 100); });
    const observer = new IntersectionObserver((seen) => { if (seen.some((entry) => entry.isIntersecting)) grow(shown + 100); }, { rootMargin: "600px" });
    function grow(target) {
      observer.disconnect();
      box.append(...items.slice(shown, target).map(taskCard));
      shown = Math.min(items.length, target);
      drawn[part] = shown;
      if (shown >= items.length) { more.remove(); return; }
      box.append(more);
      observer.observe(more);
    }
    grow(Math.max(100, drawn[part] || 0));
    return box;
  }

  function draw() {
    if (!page.keys.every((key) => entries.has(key))) return;
    const all = page.keys.flatMap((key) => entries.get(key).items);
    const shown = term ? all.filter((item) => page.searchable(item).some((value) => String(value || "").toLowerCase().includes(term))) : all;
    // 日期近的排前面，沒有期限的放最後。
    shown.sort((a, b) => (page.date(a) || "9999").localeCompare(page.date(b) || "9999") || (a.time || "").localeCompare(b.time || ""));
    const active = shown.filter((item) => !page.isDone(item));
    const done = shown.filter(page.isDone);
    count.textContent = `共 ${shown.length} ${page.unit}`;
    const nodes = [active.length ? rows(active, "active") : emptyState(term ? "找不到符合的內容" : done.length ? page.cleared : page.empty)];
    if (done.length) {
      const summary = el("summary", { text: `${page.finished}（${done.length}）` });
      const box = el("details", { className: "task-finished" }, [summary]);
      // 收著的時候不建卡片，打開才畫。
      const fill = () => { if (!box.querySelector(".task-list")) box.append(rows(done, "done")); };
      if (term || state.finishedOpen[page.name]) { box.open = true; fill(); }
      summary.addEventListener("click", () => {
        if (!box.open) fill();
        if (!term) state.finishedOpen[page.name] = !box.open;
      });
      nodes.push(box);
    }
    list.replaceChildren(...nodes);
  }

  remountForm = mountForm;
  mountForm();
  async function reload({ local = false } = {}) {
    try {
      await Promise.all(page.keys.map((key) => load(key, (entry) => { entries.set(key, entry); draw(); }, { local, isLive: () => list.isConnected, onStale: showStale })));
    } catch (error) { list.replaceChildren(emptyState(formatError(error), button("再試一次", "button secondary", () => reload()))); }
  }
  const input = search.querySelector("input");
  onSearchInput(input, () => { term = input.value.trim().toLowerCase(); draw(); });
  reloadPage = reload;
  await reload();
}

const renderTodos = (outlet) => renderTaskPage(outlet, TODO_PAGE);
const renderGoals = (outlet) => renderTaskPage(outlet, GOAL_PAGE);

async function renderPortfolio(outlet) {
  const frame = pageFrame("日常紀錄", "作品集", "作品只存於本機資料目錄；圖片透過 media ID 取用，不暴露磁碟路徑。");
  const header = frame.querySelector(".page-header");
  const search = field("搜尋", "search", "search", "", { placeholder: "搜尋名稱、分類或內容" });
  const addButton = button("＋ 新增作品", "button primary", () => {
    state.portfolioFormOpen = !state.portfolioFormOpen;
    state.portfolioEditing = null;
    mountForm();
  });
  const summary = el("span", { className: "muted gallery-summary" });
  const toolbar = el("div", { className: "toolbar page-toolbar" }, [addButton, search, summary]);
  let formCard = el("section");
  const formSlot = el("div", { className: "page-form-slot" }, [formCard]);
  const content = el("div");
  frame.append(toolbar, formSlot, content);
  outlet.replaceChildren(frame);
  // 目前打開的作品；null 代表顯示相簿格。
  let openId = null;
  // 表單裡的選圖預覽；重畫表單時收掉舊的。
  let picker = null;
  disposePage = () => picker?.destroy();
  function mountForm() {
    picker?.destroy();
    picker = null;
    const editing = state.portfolioEditing;
    const open = Boolean(editing) || state.portfolioFormOpen;
    addButton.textContent = open && !editing ? "收起表單" : "＋ 新增作品";
    if (!open) { formCard = mountCard(formCard, el("section", { hidden: "" })); return; }
    const draft = takeDraft("portfolio", editing);
    const values = draft?.body || editing;
    const next = card(editing ? "編輯作品資訊" : "新增作品");
    const form = el("form", { className: "form-grid", id: "portfolio-form" });
    if (editing) form.dataset.editing = editing.id;
    form.append(field("日期", "date", "date", values?.date || today(), { required: true }), field("作品名稱", "text", "project", values?.project || "", { required: true }), field("分類", "text", "category", values?.category || "未分類"), field("內容摘要", "textarea", "content", values?.content || "", { rows: 5 }));
    const fileField = field(editing ? `新增圖片（可多選，目前 ${editing.media?.length || 0} 張）` : "圖片（可多選）", "file", "files", "", {});
    const fileInput = fileField.querySelector("input");
    fileInput.multiple = true;
    fileInput.accept = PHOTO_ACCEPT;
    if (draft?.files?.length) { const transfer = new DataTransfer(); draft.files.forEach((file) => transfer.items.add(file)); fileInput.files = transfer.files; }
    form.append(fileField);
    const pickerSlot = el("div", { className: "picker-slot" });
    form.append(pickerSlot);
    // restored：草稿填回的檔案就是上次勾選要傳的那些，全部維持勾選。
    const preview = (restored = false) => {
      picker?.destroy();
      const files = [...fileInput.files];
      picker = files.length ? createPicker(galleryHelpers, { files, existing: editing?.media, failed: editing ? failedBefore(`portfolio:${editing.id}`) : undefined, selected: restored }) : null;
      pickerSlot.replaceChildren(...(picker ? [picker.node] : []));
    };
    fileInput.addEventListener("change", () => preview());
    const actions = el("div", { className: "form-actions" });
    actions.append(button(editing ? "儲存作品資訊" : "新增作品", "button primary", undefined, "submit"));
    if (editing) actions.append(button("取消編輯", "button secondary", () => { state.portfolioEditing = null; state.portfolioFormOpen = false; mountForm(); }));
    form.append(actions); next.append(form);
    trackDirty(form);
    formCard = mountCard(formCard, next);
    if (fileInput.files.length) preview(true);
    const formError = el("p", { className: "form-error", role: "alert", hidden: true });
    const showFormError = (message) => { formError.textContent = message; formError.hidden = !message; };
    form.insertBefore(formError, actions);
    if (state.portfolioError) { showFormError(state.portfolioError); state.portfolioError = ""; }
    onSubmit(form, () => {
      const chosen = [...fileInput.files];
      const files = picker ? picker.picked() : chosen;
      // 要送出的全部不合格才擋下；有合格的就照常建立，不合格的那幾張在上傳結束時說明。
      const { files: valid, invalid } = splitFiles(files);
      let problem = "";
      if (files.length && !valid.length) problem = invalidMessage(invalid[0]);
      else if (editing && valid.length && isUploading(`portfolio:${editing.id}`)) problem = "這件作品的圖片還在上傳中，傳完再新增。";
      showFormError(problem);
      if (problem) return;
      const body = { date: getValue(form, '[name="date"]'), project: getValue(form, '[name="project"]'), category: getValue(form, '[name="category"]') || "未分類", content: getValue(form, '[name="content"]') };
      // 送出期間表單留著（清空），存失敗才填得回來；存成功再收起。
      state.portfolioEditing = null;
      state.portfolioFormOpen = true;
      mountForm();
      savePortfolio(editing, body, files, formCard);
    });
  }
  async function savePortfolio(editing, body, files, blank) {
    const changes = editing ? changedFields(body, { date: editing.date, project: editing.project, category: editing.category || "未分類", content: (editing.content || "").trim() }) : body;
    const change = editing ? updateItem("portfolio", editing.id, changes) : addItem("portfolio", pendingItem({ ...body, media: [] }));
    const request = () => api(editing ? `/api/v1/portfolio/${editing.id}` : "/api/v1/portfolio", { method: editing ? "PATCH" : "POST", body: changes });
    // 只補圖片、文字沒改時不必送出修改。
    const unchanged = editing && !Object.keys(changes).length;
    if (unchanged && !files.length) toast("沒有需要儲存的變更");
    const saved = unchanged ? { result: editing } : await commit(change, request, splitFiles(files).files.length ? "作品已儲存，圖片在背景上傳" : "作品已儲存");
    if (!saved) { restoreDraft("portfolio", { body, files, editing }, "portfolio-form", (item) => { state.portfolioEditing = item; state.portfolioFormOpen = true; }); return; }
    if (files.length) uploadPhotos(saved.result, files);
    if (isUntouched(blank)) { state.portfolioFormOpen = false; mountForm(); }
  }
  remountForm = mountForm;
  mountForm();
  const edit = (item) => { state.portfolioEditing = item; mountForm(); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const begin = latestOnly();
  const remove = (item) => {
    if (!confirm("確定要刪除這件作品與其圖片嗎？")) return;
    if (state.portfolioEditing?.id === item.id) { state.portfolioEditing = null; mountForm(); }
    openId = null;
    commit(removeItem("portfolio", item.id), () => api(`/api/v1/portfolio/${item.id}`, { method: "DELETE" }), "作品已刪除");
  };
  const show = (id) => { openId = id; reload({ local: true }); window.scrollTo({ top: 0 }); };
  const addPhotos = (item) => {
    const input = el("input", { type: "file", accept: PHOTO_ACCEPT, multiple: "", hidden: "" });
    input.addEventListener("change", async () => {
      const chosen = [...input.files];
      input.remove();
      if (!chosen.length) return;
      const files = await confirmFiles(galleryHelpers, { files: chosen, existing: item.media, failed: failedBefore(`portfolio:${item.id}`) });
      if (files) uploadPhotos(item, files);
    });
    document.body.append(input);
    input.click();
  };
  function draw(key, entry) {
    const opened = entry.items.find((item) => item.id === openId);
    if (!opened) openId = null;
    header.hidden = Boolean(opened);
    toolbar.hidden = Boolean(opened);
    summary.textContent = entry.items.length ? `共 ${entry.total} 件作品` : "";
    if (opened) renderPortfolioDetail(content, opened, { back: () => show(null), edit, remove, addPhotos });
    else renderPortfolioAlbums(content, key, entry, show);
  }
  async function reload({ local = false } = {}) {
    const isLatest = begin();
    const key = portfolioKey(getValue(frame, '[name="search"]'));
    try {
      await load(key, (entry) => { if (isLatest()) draw(key, entry); }, { local, isLive: () => isLatest() && content.isConnected, onStale: showStale });
    } catch (error) { if (isLatest()) content.replaceChildren(emptyState(formatError(error))); }
  }
  onSearchInput(search.querySelector("input"), () => reload());
  reloadPage = reload;
  await reload();
}

// 上傳期間不讓手機自動鎖屏（iPhone 鎖屏會中斷上傳）。不支援或被拒絕就照常上傳。
let uploadsRunning = 0;
let screenLock = null;
async function holdScreen() {
  if (!uploadsRunning || screenLock || document.visibilityState !== "visible") return;
  try {
    const lock = await navigator.wakeLock?.request("screen");
    if (!lock) return;
    if (!uploadsRunning || screenLock) { lock.release(); return; }
    screenLock = lock;
    lock.addEventListener("release", () => { if (screenLock === lock) screenLock = null; });
  } catch { /* 省電模式等情況會拒絕 */ }
}
// 切到別的畫面時系統會收回鎖定，回來要重新取得。
document.addEventListener("visibilitychange", holdScreen);

const speedText = (bytesPerSecond) => (bytesPerSecond < 1e5 ? `${Math.round(bytesPerSecond / 1e3)} KB/s` : `${(bytesPerSecond / 1e6).toFixed(1)} MB/s`);
const durationText = (seconds) => {
  const whole = Math.ceil(seconds);
  return whole < 60 ? `${whole} 秒` : `${Math.floor(whole / 60)} 分 ${whole % 60} 秒`;
};

// 上傳進度列放在畫面右上方、#app 之外，切換頁面後仍看得到。
function uploadProgress(title, totalBytes) {
  const area = document.querySelector("#upload-area") || document.body.appendChild(el("div", { id: "upload-area" }));
  const bar = el("progress", { max: "100", value: "0", "aria-label": `${title} 上傳進度` });
  const status = el("span", { className: "upload-status", text: "0%" });
  const detail = el("span", { className: "upload-detail" });
  const node = el("div", { className: "upload-progress" }, [el("div", { className: "upload-title" }, [el("strong", { text: title }), status]), bar, detail]);
  area.append(node);
  // 速度從這個時間點和比例起算；斷線等待後重新起算，剩餘時間才不會被停頓拖長。
  let started = performance.now();
  let startFraction = 0;
  let wasWaiting = false;
  uploadsRunning += 1;
  holdScreen();
  return {
    addCancel(label, onCancel) {
      const cancel = el("button", { className: "upload-cancel", type: "button", text: label });
      cancel.addEventListener("click", () => { cancel.disabled = true; cancel.textContent = "取消中…"; onCancel(); });
      node.append(cancel);
      return () => cancel.remove();
    },
    update(fraction, note = "", waiting = false) {
      if (wasWaiting && !waiting) { started = performance.now(); startFraction = fraction; }
      wasWaiting = waiting;
      const seconds = (performance.now() - started) / 1000;
      const parts = note ? [note] : [];
      const moved = fraction - startFraction;
      // 剛開始的數字跳動很大，傳了 2 秒後才顯示速度和剩餘時間。
      if (!waiting && seconds >= 2 && moved > 0 && fraction < 1) {
        parts.push(speedText((moved * totalBytes) / seconds), `約剩 ${durationText((seconds * (1 - fraction)) / moved)}`);
      }
      detail.textContent = parts.join("・");
      if (fraction >= 1) {
        // 檔案已送出，剩下伺服器驗證與寫入，時間無法估計。
        bar.removeAttribute("value");
        status.textContent = "伺服器處理中…";
        return;
      }
      const percent = Math.floor(fraction * 100);
      bar.value = percent;
      status.textContent = `${percent}%`;
    },
    close() {
      node.remove();
      uploadsRunning -= 1;
      if (!uploadsRunning) { screenLock?.release(); screenLock = null; }
    },
  };
}

// 圖片在背景一張接一張上傳（作品集照送達順序排列，所以不並行），不擋其他操作。
async function uploadPhotos(work, picked) {
  const added = [];
  const outcome = await uploadBatch({
    key: `portfolio:${work.id}`,
    url: `/api/v1/portfolio/${work.id}/media`,
    picked,
    parallel: 1,
    title: work.project,
    noun: "作品",
    helpers: galleryHelpers,
    onResult: (result) => { added.push(...result.added); },
    onChange: (finished) => { if (!finished) reloadPage({ local: true }); },
  });
  if (outcome.blocked) return;
  if (added.length) await mutate(addMedia(work.id, added), async () => null, () => {});
  reloadPage();
  if (outcome.done || outcome.skipped || outcome.confirmed) return;
  // 作品本身已建立／更新，只有圖片一張都沒成功：切到編輯模式，重試只會補圖，不會再多建一件作品。
  // 使用者正在填表單時不打斷（結束訊息已經說明原因）。
  const form = document.querySelector("#portfolio-form");
  // 後面還排著同一件作品的下一批時，先不切換。
  if (isUploading(`portfolio:${work.id}`) || form?.dataset.dirty || state.portfolioEditing || state.route !== "portfolio") return;
  const [first] = outcome.rejected;
  const reason = outcome.failure ? formatError(outcome.failure) : `${first.reason}（${first.name}${outcome.rejected.length > 1 ? ` 等 ${outcome.rejected.length} 張` : ""}）`;
  state.portfolioEditing = { ...work, media: work.media || [] };
  state.portfolioError = `作品資訊已儲存，但圖片沒有上傳成功：${reason}`;
  renderShell();
}

const portfolioKey = (term = "") => `/api/v1/portfolio?search=${encodeURIComponent(term)}`;

// 閒置時先抓使用者接下來最可能打開的圖片；省流量模式下不預抓。
const preloaded = new Set();
const whenIdle = (task) => (window.requestIdleCallback || ((run) => window.setTimeout(run, 200)))(task);

function preloadImage(url) {
  if (!url || preloaded.has(url) || navigator.connection?.saveData) return;
  preloaded.add(url);
  new Image().src = url;
}

function preloadAlbums(works) {
  works.slice(0, 4).forEach(({ media = [] }) => {
    preloadImage(media[0]?.view_url);
    media.slice(0, 6).forEach((item) => preloadImage(item.thumb_url));
  });
}

// 作品集和照片庫同一種版面：一件作品一本相簿，封面用前幾張圖拼成。
function renderPortfolioAlbums(host, key, entry, open) {
  host.className = "gallery-albums";
  host.replaceChildren();
  if (!entry.items.length) { host.className = ""; host.append(emptyState("還沒有作品")); return; }
  whenIdle(() => preloadAlbums(entry.items));
  renderList(host, key, entry, (item) => {
    const media = item.media || [];
    const node = el("button", { className: "gallery-album portfolio-album", type: "button", "aria-label": `開啟作品「${item.project}」，${media.length} 個項目` });
    const cover = el("div", { className: `gallery-cover count-${Math.min(media.length, 6)}` });
    if (!media.length) cover.append(el("span", { className: "gallery-cover-empty", "aria-hidden": "true", text: "▦" }));
    media.slice(0, 6).forEach((photo, index) => cover.append(el("img", { src: (index === 0 ? photo.card_url : photo.thumb_url) || photo.url, alt: "", loading: "lazy", decoding: "async" })));
    if (isUploading(`portfolio:${item.id}`)) cover.append(el("span", { className: "upload-badge", role: "status", text: UPLOADING_TEXT }));
    const dateLine = el("span", { className: "portfolio-dateline" }, [el("span", { className: "portfolio-date", text: dateText(item.date) }), el("small", { text: `${media.length} 個項目` })]);
    node.append(cover, dateLine, el("strong", { text: item.project }));
    if (item.content) node.append(el("span", { className: "portfolio-summary", text: item.content }));
    node.addEventListener("click", () => open(item.id));
    node.disabled = Boolean(item.pending);
    return markPending(node, item);
  });
}

function renderPortfolioDetail(host, item, { back, edit, remove, addPhotos }) {
  const media = item.media || [];
  host.className = "portfolio-detail";
  const backButton = el("button", { className: "gallery-back", type: "button", "aria-label": "返回作品集", text: "←" });
  backButton.addEventListener("click", back);
  const uploadButton = () => {
    const node = button("⬆ 上傳照片", "button primary", () => addPhotos(item));
    node.disabled = isUploading(`portfolio:${item.id}`);
    return node;
  };
  const actions = el("div", { className: "gallery-actions" }, [uploadButton(), button("編輯", "button secondary", () => edit(item)), button("刪除", "button danger", () => remove(item))]);
  host.replaceChildren(
    el("div", { className: "gallery-crumb" }, [backButton, el("h2", { text: item.project }), actions]),
    el("p", { className: "muted portfolio-meta", text: `${dateText(item.date)}・${item.category}・${media.length} 個項目` }),
    el("p", { className: "portfolio-content", text: item.content || "尚未填寫內容" }),
  );
  if (isUploading(`portfolio:${item.id}`)) host.append(el("p", { className: "muted", role: "status", text: UPLOADING_TEXT }));
  if (!media.length) { host.append(emptyState("這件作品還沒有圖片", uploadButton())); return; }
  const grid = el("div", { className: "gallery-grid" });
  media.forEach((photo, index) => {
    const node = el("button", { className: "gallery-photo portfolio-open", type: "button", "aria-label": `查看「${item.project}」第 ${index + 1} 張` });
    node.append(el("img", { src: photo.thumb_url || photo.url, alt: photo.original_name, loading: "lazy", decoding: "async" }));
    node.addEventListener("click", () => openImageViewer(media, index, { title: () => item.project }));
    node.addEventListener("pointerdown", () => preloadImage(photo.view_url));
    grid.append(node);
  });
  host.append(grid);
}

const fileSizeText = (bytes) => {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return bytes >= 1024 ** 2 ? `${Math.round(bytes / 1024 ** 2)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

// 全螢幕檢視器（作品集與照片庫共用）：黑底、上方返回鈕與標題、下方操作列，
// 可左右方向鍵、滑動或縮圖列切換。options.title(item) 決定標題；options.onDelete(item, release) 有給才顯示「刪除」，確認要刪之後呼叫 release() 放掉播放中的影片。
// item.kind 是 "video" 時改用播放器（只有照片庫有影片）。
function openImageViewer(media, index, options = {}) {
  let current = index;
  const isVideo = (item) => item.kind === "video";
  const dialog = el("dialog", { className: "image-dialog", "aria-label": "圖片檢視" });
  const image = el("img", {});
  const title = el("strong", { className: "viewer-title-text" });
  const counter = el("span", { className: "viewer-counter", "aria-live": "polite" });
  const strip = el("div", { className: "viewer-strip" });
  const thumbs = media.map((item, position) => {
    const thumb = el("button", { className: "viewer-thumb", type: "button", "aria-label": `第 ${position + 1} 張` }, [el("img", { src: item.thumb_url || item.url, alt: "", loading: "lazy", decoding: "async" })]);
    if (isVideo(item)) thumb.append(el("span", { className: "viewer-thumb-play", "aria-hidden": "true", text: "▶" }));
    thumb.addEventListener("click", () => show(position));
    thumb.addEventListener("pointerdown", () => preloadImage(item.view_url));
    strip.append(thumb);
    return thumb;
  });
  const viewUrl = (item) => item.view_url || item.url;
  const downloadText = el("span", { text: "下載原圖" });
  const download = el("a", { className: "viewer-action" }, [el("span", { className: "viewer-action-icon", "aria-hidden": "true", text: "⬇" }), downloadText]);

  // 整個檢視器只用一個 <video>：切走就卸載，前後支影片不預載。
  const video = el("video", { controls: "", playsinline: "", preload: "metadata", hidden: "", "aria-label": "影片播放器" });
  const noticeText = el("p", { role: "status" });
  const noticeLink = el("a", { className: "viewer-cant-download" });
  const notice = el("div", { className: "viewer-cant", hidden: "" }, [noticeText, noticeLink]);
  function stopVideo() {
    if (!video.hasAttribute("src")) return;
    video.pause();
    video.removeAttribute("src");
    video.removeAttribute("poster");
    video.load();
  }
  function cannotPlay(networkFailed) {
    if (!video.hasAttribute("src")) return;
    const item = media[current];
    const format = item.video_codec === "hevc" ? "（HEVC）" : "";
    noticeText.textContent = networkFailed
      ? "影片載入失敗，請檢查網路後重新打開。"
      : `這個瀏覽器播不了這支影片的格式${format}。原檔完好，可以下載後用手機播放。`;
    noticeLink.textContent = `下載原檔（${fileSizeText(item.size_bytes)}）`;
    noticeLink.href = item.url;
    noticeLink.setAttribute("download", item.original_name);
    video.hidden = true;
    notice.hidden = false;
  }
  video.addEventListener("error", () => cannotPlay(video.error?.code === 2));
  // 有些瀏覽器解不出畫面只放得出聲音，不會丟錯誤。
  video.addEventListener("loadedmetadata", () => { if (!video.videoWidth) cannotPlay(false); });

  function showVideo(item, startAt) {
    stopVideo();
    image.hidden = true;
    image.removeAttribute("src");
    delete image.dataset.loading;
    video.hidden = false;
    video.poster = viewUrl(item);
    video.src = startAt ? `${item.play_url}#t=${startAt}` : item.play_url;
  }
  // 大圖還沒到之前先顯示小圖，切換時畫面立刻有回應；到齊後預載前後兩張。
  function showImage(item) {
    stopVideo();
    video.hidden = true;
    image.hidden = false;
    const loader = new Image();
    loader.src = viewUrl(item);
    const attempt = (showImage.attempt = (showImage.attempt || 0) + 1); // 快速來回切換時，舊的回呼要忽略
    notice.hidden = true;
    const finish = () => {
      if (media[current] !== item || showImage.attempt !== attempt) return;
      image.hidden = false;
      image.src = loader.src;
      delete image.dataset.loading;
      if (media.length > 1) [1, -1].forEach((step) => { new Image().src = viewUrl(media[(current + step + media.length) % media.length]); });
    };
    // 預覽載入失敗（例如 HEIC 的預覽圖暫時產生不出來）：不要把失敗的網址放進畫面，改提示並提供原檔下載。
    const fail = () => {
      if (media[current] !== item || showImage.attempt !== attempt) return;
      delete image.dataset.loading;
      image.hidden = true;
      image.removeAttribute("src");
      noticeText.textContent = "預覽圖暫時無法顯示，可以先下載原圖查看。";
      noticeLink.textContent = `下載原圖（${fileSizeText(item.size_bytes)}）`;
      noticeLink.href = item.url;
      noticeLink.setAttribute("download", item.original_name);
      notice.hidden = false;
    };
    if (loader.complete) { if (loader.naturalWidth) finish(); else fail(); return; }
    image.src = item.thumb_url || loader.src;
    image.dataset.loading = "true";
    loader.addEventListener("load", finish, { once: true });
    loader.addEventListener("error", fail, { once: true });
  }
  function show(position, startAt = 0) {
    current = (position + media.length) % media.length;
    const item = media[current];
    notice.hidden = true;
    if (isVideo(item)) showVideo(item, startAt);
    else showImage(item);
    image.alt = item.original_name;
    download.href = item.url;
    download.setAttribute("download", item.original_name);
    downloadText.textContent = isVideo(item) ? `下載原檔（${fileSizeText(item.size_bytes)}）` : "下載原圖";
    title.textContent = options.title?.(item) || "";
    counter.textContent = `${current + 1} / ${media.length}`;
    thumbs.forEach((thumb, i) => { thumb.classList.toggle("active", i === current); if (i === current) thumb.setAttribute("aria-current", "true"); else thumb.removeAttribute("aria-current"); });
    thumbs[current].scrollIntoView?.({ block: "nearest", inline: "center" });
  }
  const previous = el("button", { className: "viewer-nav", type: "button", "aria-label": "上一張", text: "‹" });
  previous.addEventListener("click", () => show(current - 1));
  const next = el("button", { className: "viewer-nav next", type: "button", "aria-label": "下一張", text: "›" });
  next.addEventListener("click", () => show(current + 1));
  const close = el("button", { className: "viewer-close", type: "button", "aria-label": "關閉", text: "‹" });
  close.addEventListener("click", () => dialog.close());
  const top = el("header", { className: "viewer-top" }, [close, el("div", { className: "viewer-title" }, [title, counter]), el("span", { className: "viewer-top-balance", "aria-hidden": "true" })]);
  const stage = el("div", { className: "viewer-stage" }, [image, video, notice, previous, next]);
  const actions = el("footer", { className: "viewer-actions" }, [download]);
  if (options.onDelete) {
    const remove = el("button", { className: "viewer-action", type: "button" }, [el("span", { className: "viewer-action-icon", "aria-hidden": "true", text: "🗑" }), el("span", { text: "刪除" })]);
    remove.addEventListener("click", async () => {
      remove.disabled = true;
      const item = media[current];
      let released = null;
      const release = () => {
        if (!video.hasAttribute("src")) return;
        released = { time: video.currentTime, playing: !video.paused };
        stopVideo();
      };
      let removed = false;
      try {
        removed = await options.onDelete(item, release);
        if (removed) dialog.close();
      } finally {
        remove.disabled = false;
        // 沒刪成就從原來的位置接著播；期間切到別張就不動它。
        if (!removed && released && dialog.open && media[current] === item) {
          show(current, released.time);
          if (released.playing) video.play().catch(() => { /* 瀏覽器不允許自動播放時由使用者按 */ });
        }
      }
    });
    actions.append(remove);
  }
  dialog.append(top, stage);
  if (media.length > 1) dialog.append(strip); else { previous.hidden = true; next.hidden = true; }
  dialog.append(actions);
  dialog.addEventListener("keydown", (event) => {
    // 焦點在播放器上時，左右鍵留給它快轉倒退。
    if (media.length < 2 || event.target === video) return;
    if (event.key === "ArrowLeft") { event.preventDefault(); show(current - 1); }
    if (event.key === "ArrowRight") { event.preventDefault(); show(current + 1); }
  });
  // 手機：左右滑動切換。影片下方是控制列（拖進度），那一帶的滑動不算。
  let touchX = null;
  stage.addEventListener("touchstart", (event) => {
    const onControls = event.target === video && event.touches[0].clientY > video.getBoundingClientRect().bottom - 80;
    touchX = event.touches.length === 1 && !onControls ? event.touches[0].clientX : null;
  }, { passive: true });
  stage.addEventListener("touchend", (event) => {
    if (touchX === null || media.length < 2) return;
    const dx = event.changedTouches[0].clientX - touchX;
    touchX = null;
    if (Math.abs(dx) > 50) show(current + (dx < 0 ? 1 : -1));
  }, { passive: true });
  document.body.append(dialog);
  show(index);
  dialog.showModal();
  dialog.addEventListener("close", () => { stopVideo(); dialog.remove(); }, { once: true });
}

// 照片庫放在 gallery.js，共用的畫面工具與「未完成工作」計數由這裡交給它。
const galleryHelpers = {
  el, button, api, toast, formatError, emptyState, pageFrame, uploadProgress, openImageViewer, preloadImage,
  showFailures: (report) => showFailures({ el, button }, report),
  async track(task) { unsaved += 1; try { return await task(); } finally { unsaved -= 1; } },
};

function renderGalleryPage(outlet) {
  return renderGallery(outlet, galleryHelpers);
}

const ANALYTICS_KEY = "/api/v1/analytics/summary?months=6";

async function renderAnalytics(outlet) {
  const frame = pageFrame("Analytics", "數據分析", "只呈現有來源可追溯的月度收入、工作時數與練習時間。"); const chartCard = card("近六個月", "工作與練習維持不同的單位。"); const chart = el("div", { className: "bar-chart" }); chartCard.append(chart); frame.append(chartCard); outlet.replaceChildren(frame);
  const show = (rows) => { chart.replaceChildren(); const max = Math.max(1, ...rows.map((row) => Math.max(Number(row.income), row.work_minutes, row.practice_seconds / 60))); rows.forEach((row) => { const group = el("div", { className: "bar-group" }); group.append(el("span", { className: "bar-label", text: row.month.slice(5) })); const income = el("div", { className: "bar income", style: `height:${Math.max(4, Number(row.income) / max * 180)}px` }); income.title = `收入 ${money(row.income)}`; const work = el("div", { className: "bar work", style: `height:${Math.max(4, row.work_minutes / max * 180)}px` }); work.title = `工作 ${hours(row.work_minutes)}`; const practice = el("div", { className: "bar practice", style: `height:${Math.max(4, row.practice_seconds / 60 / max * 180)}px` }); practice.title = `練習 ${duration(row.practice_seconds)}`; group.append(el("div", { className: "bar-stack" }, [income, work, practice])); chart.append(group); }); chart.append(el("div", { className: "chart-legend" }, [el("span", { text: "收入" }), el("span", { text: "工作時數" }), el("span", { text: "練習時間" })])); };
  try { await load(ANALYTICS_KEY, show, { isLive: () => chart.isConnected, onStale: showStale }); } catch (error) { chart.replaceChildren(emptyState(formatError(error))); }
}

async function renderSettings(outlet) {
    const frame = pageFrame("Settings", "設定與資料維護", "資料庫與媒體由本機服務管理；匯出與備份可供檢查、移轉與復原使用，不會直接覆蓋現有資料。"); const grid = el("div", { className: "settings-grid" }); const health = card("服務狀態", "檢查 API 健康狀態與版本；不顯示環境變數或 webhook 內容。"); const actions = card("資料匯出與備份", "匯出 JSON 用於人工檢查或資料移轉；完整備份會包含 SQLite、媒體檔案與 SHA-256 校驗資訊；照片庫影片不在 ZIP 裡，需另用腳本複製。"); const docs = card("Windows 與遠端連線", "服務啟動與遠端連線設定。");
    const healthText = el("div", { className: "health-panel", text: "檢查中…" }); health.append(healthText); actions.append(el("div", { className: "button-stack" }, [el("a", { className: "c-button primary", href: "/api/v1/maintenance/export", text: "匯出 JSON" }), button("建立完整備份", "secondary", async (event) => { const trigger = event.currentTarget; trigger.textContent = "備份中…"; toast("正在建立備份，照片多時需要幾秒"); try { const result = await api("/api/v1/maintenance/backup", { method: "POST" }); const problems = [result.missing_count && `有 ${result.missing_count} 張照片的原檔不見了，備份裡沒有`, result.copy_failed && "沒有成功另存到第二個位置"].filter(Boolean); toast(`備份完成：${result.archive_name}${problems.map((text) => `，但${text}`).join("")}`, problems.length ? "error" : undefined); } catch (error) { toast(formatError(error), "error"); } finally { trigger.textContent = "建立完整備份"; } })])); docs.append(el("p", { className: "muted", text: "啟動腳本會讀取 .env 的服務、資料與 Tailscale 設定。" }), el("p", { className: "muted", text: "本機服務的 host、port 與資料目錄依 .env 設定；預設為 127.0.0.1:8000。Funnel 公開 port 預設為 10000；若已設定 FLOWFOLIO_WEBHOOK_URL，公開 Funnel 成功啟動會推送網址。" }), el("p", { className: "muted", text: "Tailscale Serve、Funnel 與工作排程器請依部署文件確認後操作。" })); grid.append(health, actions, docs); frame.append(grid); outlet.replaceChildren(frame);
  const showHealth = (result) => healthText.replaceChildren(el("span", { className: "health-ok", text: "● " }), el("strong", { text: "服務正常" }), el("p", { text: `${result.service} · 版本 ${result.version}` }));
  const showDown = (error) => { healthText.textContent = formatError(error); healthText.classList.add("error-text"); };
  // 服務狀態更新失敗時不能沿用舊的「正常」，一律改顯示錯誤。
  try { await load("/health", showHealth, { isLive: () => healthText.isConnected, onStale: showDown }); } catch (error) { showDown(error); }
}

window.addEventListener("hashchange", () => {
  state.route = location.hash.replace(/^#\/?/, "") || "dashboard";
  // 換頁後回來先看清單；存失敗留下的草稿仍會讓表單打開。
  // 編輯存失敗的草稿，要連同當時編輯的那一筆一起還原。
  [["works", "workEditing"], ["todos", "todoEditing"], ["goals", "goalEditing"], ["portfolio", "portfolioEditing"]].forEach(([name, key]) => { if (drafts[name]) state[key] = drafts[name].editing || null; });
  state.workFormOpen = Boolean(drafts.works);
  state.workOpen = {};
  state.todoFormOpen = Boolean(drafts.todos);
  state.goalFormOpen = Boolean(drafts.goals);
  state.finishedOpen = {};
  state.portfolioFormOpen = Boolean(drafts.portfolio);
  renderShell();
});
renderShell();
// 目前頁面開始讀取後，在背景讀好其他頁面的資料。
window.setTimeout(() => prefetch([dashboardKey(), WORKS_KEY, "/api/v1/todos", "/api/v1/goals?status=active", "/api/v1/goals?status=completed", portfolioKey(), ANALYTICS_KEY, "/health"]), 300);
