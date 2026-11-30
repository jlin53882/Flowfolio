import { api, ApiError } from "./api/client.js";
import { load, loadMore, prefetch } from "./api/store.js";
import { dateText, duration, hours, money, monthOf, today } from "./utils/format.js";
import "./styles/main.css";

const app = document.querySelector("#app");
const navItems = [
  ["dashboard", "總覽", "⌂", "main"],
  ["works", "工作紀錄", "▣", "main"],
  ["portfolio", "作品集", "▧", "main"],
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
  portfolioEditing: null,
  portfolioError: "",
  workFilter: { from: "", to: "", search: "" },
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

function onSubmit(form, task) {
  let saving = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (saving) return;
    saving = true;
    try { await whileBusy(form.querySelector('button[type="submit"]'), task()); } finally { saving = false; }
  });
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
      const { added, remaining } = await loadMore(key);
      if (!more.isConnected) return;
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

function workDateText(item) {
  if (Number(item.day) === 0 && item.month) return `${item.month.replace("-", "/")}/00`;
  // 單日紀錄也用 YYYY/MM/DD，和整月的 YYYY/MM/00 對齊，清單才好掃讀。
  return item.date ? item.date.replaceAll("-", "/") : "未設定";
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
  const area = document.querySelector("#toast-area") || document.body.appendChild(el("div", { id: "toast-area", "aria-live": "polite" }));
  const item = el("div", { className: `toast ${type}`, text: message });
  area.append(item);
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
        <div class="sidebar-footer"><span class="sidebar-avatar" aria-hidden="true">私</span><div><strong>私人本機模式</strong><small><span class="status-dot"></span>本機服務</small></div></div>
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
  const pages = { dashboard: renderDashboard, works: renderWorks, portfolio: renderPortfolio, practice: renderGoals, todos: renderTodos, analytics: renderAnalytics, settings: renderSettings };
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
  async function reload() {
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
        if (item.kind === "todo") row.append(button(item.completed ? "已完成" : "完成", "button ghost small", async () => { try { await api(`/api/v1/todos/${item.id}`, { method: "PATCH", body: { completed: !item.completed } }); await reload(); } catch (error) { toast(formatError(error), "error"); } }));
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
      await load(key, show, { isLive: () => isLatest() && stats.isConnected, onStale: showStale });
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
  reload();
}

function workForm(editing, onCancel) {
  const form = el("form", { className: "form-grid", id: "work-form" });
  const editingDate = editing?.date || today();
  const editingMonth = editing?.month || editingDate.slice(0, 7);
  const editingDay = editing ? String(editing.day ?? Number(editingDate.slice(8, 10))) : "";
  const typeField = field("紀錄性質", "text", "type", editing?.type || "工作", { required: true, list: "work-type-options", placeholder: "選擇或輸入：工作、志工、演出、比賽" });
  const typeOptions = el("datalist", { id: "work-type-options" });
  ["工作", "志工", "演出", "比賽", "學習", "會議", "其他"].forEach((value) => typeOptions.append(el("option", { value })));
  typeField.append(typeOptions);
  form.append(field("年月", "month", "month", editingMonth, { required: true }), field("日（選填）", "number", "day", editingDay, { min: 0, max: 31, step: 1, placeholder: "留空或輸入 0 表示整月" }), field("紀錄名稱", "text", "name", editing?.name || "", { required: true, placeholder: "例如：品牌視覺整理、社區服務、校際演出" }), typeField, field("收入（TWD，選填）", "number", "income", editing?.income || "0", { min: 0, step: 1 }), field("投入時數（選填）", "number", "hours", editing?.hours || "0", { min: 0, step: 0.25 }), field("備註", "textarea", "notes", editing?.notes || "", { rows: 3 }));
  const actions = el("div", { className: "form-actions" });
  actions.append(button(editing ? "儲存修改" : "新增工作", "button primary", undefined, "submit"));
  if (editing) actions.append(button("取消編輯", "button secondary", () => { state.workEditing = null; onCancel(); }));
  form.append(actions);
  return form;
}

function workFilterQuery() {
  const { from, to, search } = state.workFilter;
  const params = new URLSearchParams();
  if (search) params.set("search", search);
  // 以「年月」篩選：整月紀錄 (day=0) 的 date 是月初，所以用月初～月底就能同時涵蓋整月與單日紀錄。
  if (from) params.set("date_from", `${from}-01`);
  if (to) params.set("date_to", lastDayOfMonth(to));
  return params.toString();
}

async function renderWorks(outlet) {
  const frame = pageFrame("Works", "工作紀錄", "用穩定 ID 管理每一筆工作，收入與工作時數分開統計。");
  const layout = el("div", { className: "two-column works-layout" });
  let formCard = el("section");
  const listCard = card("工作清單", "可依年月區間篩選，並搜尋名稱、類型與備註。");
  const filters = el("div", { className: "work-filters", role: "search", "aria-label": "工作清單篩選" });
  const fromField = field("從（年月）", "month", "filter_from", state.workFilter.from);
  const toField = field("到（年月）", "month", "filter_to", state.workFilter.to);
  const search = field("搜尋", "search", "search", state.workFilter.search, { placeholder: "輸入關鍵字" });
  search.classList.add("work-filter-search");
  const presets = el("div", { className: "work-filter-presets" });
  const summary = el("p", { className: "work-summary", "aria-live": "polite" });
  filters.append(fromField, toField, search, presets);
  const list = el("div", { className: "table-wrap works-table-wrap" });
  listCard.append(filters, summary, list);
  layout.append(formCard, listCard);
  frame.append(layout);
  outlet.replaceChildren(frame);
  const fromInput = fromField.querySelector("input");
  const toInput = toField.querySelector("input");
  const searchInput = search.querySelector("input");
  const applyPreset = (from, to) => { fromInput.value = from; toInput.value = to; syncFilter(); reload(); };
  const edit = (item) => { state.workEditing = item; mountForm(); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const year = today().slice(0, 4);
  presets.append(
    button("本月", "button ghost small", () => applyPreset(monthOf(), monthOf())),
    button("今年", "button ghost small", () => applyPreset(`${year}-01`, `${year}-12`)),
    button("去年", "button ghost small", () => applyPreset(`${Number(year) - 1}-01`, `${Number(year) - 1}-12`)),
    button("全部", "button ghost small", () => { searchInput.value = ""; applyPreset("", ""); }),
  );
  function syncFilter() {
    // 起訖顛倒時自動對調，避免查無資料。
    if (fromInput.value && toInput.value && fromInput.value > toInput.value) [fromInput.value, toInput.value] = [toInput.value, fromInput.value];
    state.workFilter = { from: fromInput.value, to: toInput.value, search: searchInput.value.trim() };
  }
  function mountForm() {
    const next = card(state.workEditing ? "編輯工作" : "新增工作");
    const form = workForm(state.workEditing, mountForm);
    next.append(form);
    formCard = mountCard(formCard, next);
    onSubmit(form, async () => {
    const month = getValue(form, '[name="month"]');
    const day = getValue(form, '[name="day"]');
    const body = { date: `${month}-01`, month, day: day ? Number(day) : 0, name: getValue(form, '[name="name"]'), type: getValue(form, '[name="type"]'), income: getValue(form, '[name="income"]') || "0", hours: getValue(form, '[name="hours"]') || "0", notes: getValue(form, '[name="notes"]') };
    try {
      await api(state.workEditing ? `/api/v1/works/${state.workEditing.id}` : "/api/v1/works", { method: state.workEditing ? "PATCH" : "POST", body });
      toast(state.workEditing ? "工作紀錄已更新" : "工作紀錄已新增");
      state.workEditing = null;
      renderShell();
    } catch (error) { toast(formatError(error), "error"); }
    });
  }
  mountForm();
  const begin = latestOnly();
  async function reload() {
    const isLatest = begin();
    const key = `/api/v1/works?${workFilterQuery()}`;
    try {
      await load(key, (entry) => {
      if (!isLatest()) return;
      const { from, to } = state.workFilter;
      const range = from || to ? `${from ? monthText(from) : "最早"} ～ ${to ? monthText(to) : "最新"}` : "全部期間";
      summary.textContent = `${range} · 共 ${entry.total} 筆 · 收入 ${money(entry.income)} · ${(entry.work_minutes / 60).toFixed(2)} 小時`;
      renderWorkTable(list, key, entry, edit);
      }, { isLive: () => isLatest() && list.isConnected, onStale: showStale });
    } catch (error) { if (isLatest()) list.replaceChildren(emptyState(formatError(error), button("再試一次", "button secondary", reload))); }
  }
  [fromInput, toInput].forEach((input) => input.addEventListener("change", () => { syncFilter(); reload(); }));
  onSearchInput(searchInput, () => { syncFilter(); reload(); });
  await reload();
}

function renderWorkTable(container, key, entry, edit) {
  const filtered = state.workFilter.from || state.workFilter.to || state.workFilter.search;
  if (!entry.items.length) { container.replaceChildren(emptyState(filtered ? "這個篩選條件下沒有工作紀錄" : "還沒有工作紀錄")); return; }
  const table = el("table", { className: "work-table" });
  const head = el("thead", {});
  head.append(el("tr", {}, ["日期", "工作", "類型", "收入", "時數", "操作"].map((text, index) => el("th", { text, scope: "col", className: ["cell-date", "cell-name", "cell-type", "cell-income numeric", "cell-hours numeric", "cell-actions"][index] }))));
  table.append(head);
  const body = el("tbody", {});
  const createRow = (item) => {
    const row = el("tr", {});
    const nameCell = el("td", { className: "cell-name" }, [el("strong", { text: item.name })]);
    if (item.notes) nameCell.append(el("small", { className: "table-note", text: item.notes, title: item.notes }));
    row.append(
      el("td", { className: "cell-date", "data-label": "日期", text: workDateText(item) }),
      nameCell,
      el("td", { className: "cell-type" }, [el("span", { className: "type-chip", text: item.type })]),
      el("td", { className: "cell-income numeric", "data-label": "收入", text: money(item.income) }),
      el("td", { className: "cell-hours numeric", "data-label": "時數", text: `${Number(item.hours || 0).toFixed(2)} h` }),
    );
    const actions = el("td", { className: "actions cell-actions" });
    actions.append(button("編輯", "button ghost small", () => edit(item)), button("刪除", "button danger small", async () => { if (!confirm("確定要刪除這筆工作紀錄嗎？")) return; try { await api(`/api/v1/works/${item.id}`, { method: "DELETE" }); toast("工作紀錄已刪除"); renderShell(); } catch (error) { toast(formatError(error), "error"); } }));
    row.append(actions);
    return row;
  };
  table.append(body); container.replaceChildren(table);
  renderList(body, key, entry, createRow, container);
}

function todoForm(editing, onCancel) {
  const form = el("form", { className: "form-grid", id: "todo-form" });
  form.append(field("日期", "date", "date", editing?.date || state.date, { required: true }), field("時間", "time", "time", editing?.time || ""), field("標題", "text", "title", editing?.title || "", { required: true, placeholder: "例如：整理專案資料" }), field("地點", "text", "location", editing?.location || ""));
  const actions = el("div", { className: "form-actions" }); actions.append(button(editing ? "儲存修改" : "新增待辦", "button primary", undefined, "submit")); if (editing) actions.append(button("取消編輯", "button secondary", () => { state.todoEditing = null; onCancel(); })); form.append(actions); return form;
}

async function renderTodos(outlet) {
  const frame = pageFrame("Todos", "待辦事項", "把日期、時間與地點保留在同一筆資料裡，完成狀態可直接回寫。");
  const layout = el("div", { className: "two-column" });
  let formCard = el("section");
  const listCard = card("待辦清單", "按日期與時間排序。"); const list = el("div", { className: "stack-list" }); listCard.append(list); layout.append(formCard, listCard); frame.append(layout); outlet.replaceChildren(frame);
  function mountForm() {
    const next = card(state.todoEditing ? "編輯待辦" : "新增待辦");
    const form = todoForm(state.todoEditing, mountForm);
    next.append(form);
    formCard = mountCard(formCard, next);
    onSubmit(form, async () => { const body = { date: getValue(form, '[name="date"]'), time: getValue(form, '[name="time"]') || null, title: getValue(form, '[name="title"]'), location: getValue(form, '[name="location"]') }; try { await api(state.todoEditing ? `/api/v1/todos/${state.todoEditing.id}` : "/api/v1/todos", { method: state.todoEditing ? "PATCH" : "POST", body }); toast("待辦已儲存"); state.todoEditing = null; renderShell(); } catch (error) { toast(formatError(error), "error"); } });
  }
  mountForm();
  const createRow = (item) => { const row = el("div", { className: `list-row ${item.completed ? "is-done" : ""}` }); const check = el("input", { type: "checkbox" }); check.checked = item.completed; check.addEventListener("change", async () => { check.disabled = true; try { await api(`/api/v1/todos/${item.id}`, { method: "PATCH", body: { completed: check.checked } }); renderShell(); } catch (error) { check.checked = item.completed; check.disabled = false; toast(formatError(error), "error"); } }); row.append(check, el("div", { className: "row-main" }, [el("strong", { text: item.title }), el("small", { text: `${dateText(item.date)}${item.time ? ` · ${item.time}` : ""}${item.location ? ` · ${item.location}` : ""}` })]), button("編輯", "button ghost small", () => { state.todoEditing = item; mountForm(); }), button("刪除", "button danger small", async () => { if (!confirm("確定要刪除這個待辦嗎？")) return; try { await api(`/api/v1/todos/${item.id}`, { method: "DELETE" }); toast("待辦已刪除"); renderShell(); } catch (error) { toast(formatError(error), "error"); } })); return row; };
  const key = "/api/v1/todos";
  try {
    await load(key, (entry) => {
      list.replaceChildren();
      if (!entry.items.length) list.append(emptyState("目前沒有待辦"));
      else renderList(list, key, entry, createRow);
    }, { isLive: () => list.isConnected, onStale: showStale });
  } catch (error) { list.replaceChildren(emptyState(formatError(error))); }
}

function goalForm(editing, onCancel) {
  const form = el("form", { className: "form-grid", id: "goal-form" });
  const fields = [
    field("目標名稱", "text", "title", editing?.title || "", { required: true, placeholder: "例如：完成一本書" }),
    field("目標類別", "text", "category", editing?.category || "學習", { required: true, placeholder: "例如：學習、工作、健康" }),
    field("目標日期", "date", "due_date", editing?.due_date || ""),
    field("目標說明", "textarea", "description", editing?.description || "", { rows: 4 }),
  ];
  form.append(...fields);
  const actions = el("div", { className: "form-actions" });
  actions.append(button(editing ? "儲存目標" : "建立目標", "button primary", undefined, "submit"));
  if (editing) actions.append(button("取消編輯", "button secondary", () => { state.goalEditing = null; onCancel(); }));
  form.append(actions);
  return form;
}

function renderGoalCard(item, onChanged, edit) {
  const node = el("article", { className: `goal-card ${item.status === "completed" ? "is-completed" : ""}` });
  const header = el("div", { className: "goal-card-header" });
  const copy = el("div", {});
  copy.append(el("span", { className: "goal-category", text: item.category }), el("h3", { text: item.title }));
  header.append(copy, el("span", { className: "goal-status", text: item.status === "completed" ? "已達成" : "進行中" }));
  node.append(header);
  if (item.description) node.append(el("p", { className: "goal-description", text: item.description }));
  const meta = el("div", { className: "goal-meta" });
  meta.append(el("span", { text: item.due_date ? `期限 ${dateText(item.due_date)}` : "未設定期限" }));
  node.append(meta);
  const progress = el("div", { className: "goal-progress-track", role: "progressbar", "aria-label": `${item.title} 進度`, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(item.progress_percent) });
  progress.append(el("div", { className: "goal-progress-bar", style: `width:${item.progress_percent}%` }));
  node.append(progress, el("div", { className: "goal-progress-values" }, [el("span", { text: item.status === "completed" ? `完成於 ${dateText(item.completed_at?.slice(0, 10))}` : "尚未達成" })]));
  const updateStatus = async (completed) => {
    try {
      await api(`/api/v1/goals/${item.id}/progress`, { method: "POST", body: { current_value: completed ? item.target_value : "0", record_date: today(), note: completed ? "標記為已達成" : "恢復進行中" } });
      toast(completed ? "目標已達成" : "目標已恢復進行中");
      await onChanged();
    } catch (error) { toast(formatError(error), "error"); }
  };
  const actions = el("div", { className: "actions goal-actions" });
  actions.append(button(item.status === "completed" ? "恢復進行中" : "標記已達成", "button secondary small", () => updateStatus(item.status !== "completed")), button("編輯", "button ghost small", () => edit(item)), button("刪除", "button danger small", async () => { if (!confirm("確定要刪除這個目標與進度紀錄嗎？")) return; try { await api(`/api/v1/goals/${item.id}`, { method: "DELETE" }); toast("目標已刪除"); await onChanged(); } catch (error) { toast(formatError(error), "error"); } }));
  node.append(actions);
  return node;
}

async function renderGoals(outlet) {
  const frame = pageFrame("Goals", "目標紀錄與回報", "不限鋼琴，建立學習、工作、健康與生活中的各種目標。");
  const layout = el("div", { className: "goal-layout" });
  let editor = el("section");
  const activeCard = card("進行中目標", "還在持續累積的目標。");
  const activeList = el("div", { className: "goal-list" });
  activeCard.append(activeList);
  const achievedCard = card("已達成", "完成的目標會保留達成日期。");
  achievedCard.classList.add("goal-achieved");
  const achievedList = el("div", { className: "goal-list" });
  achievedCard.append(achievedList);
  layout.append(editor, activeCard, achievedCard);
  frame.append(layout);
  outlet.replaceChildren(frame);

  function mountForm() {
    const next = card(state.goalEditing ? "編輯目標" : "建立新目標", "設定名稱、類別與日期，完成後可標記為已達成。");
    const form = goalForm(state.goalEditing, mountForm);
    next.append(form);
    editor = mountCard(editor, next);
    onSubmit(form, async () => {
    const body = { title: getValue(form, '[name="title"]'), category: getValue(form, '[name="category"]'), due_date: getValue(form, '[name="due_date"]') || null, description: getValue(form, '[name="description"]') };
    try { await api(state.goalEditing ? `/api/v1/goals/${state.goalEditing.id}` : "/api/v1/goals", { method: state.goalEditing ? "PATCH" : "POST", body }); toast(state.goalEditing ? "目標已更新" : "目標已建立"); state.goalEditing = null; renderShell(); } catch (error) { toast(formatError(error), "error"); }
    });
  }
  mountForm();
  const edit = (item) => { state.goalEditing = item; mountForm(); window.scrollTo({ top: 0, behavior: "smooth" }); };

  async function reload() {
    const sections = [["active", activeList, "目前沒有進行中的目標"], ["completed", achievedList, "還沒有已達成的目標"]];
    await Promise.all(sections.map(async ([status, list, empty]) => {
      const key = `/api/v1/goals?status=${status}`;
      try {
        await load(key, (entry) => {
          list.replaceChildren();
          if (!entry.items.length) list.append(emptyState(empty));
          else renderList(list, key, entry, (item) => renderGoalCard(item, reload, edit));
        }, { isLive: () => list.isConnected, onStale: showStale });
      } catch (error) {
        list.replaceChildren(emptyState(formatError(error)));
      }
    }));
  }
  await reload();
}

const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

// 送出前先檢查圖片格式與大小（與後端限制一致），避免作品建立後才發現圖片被拒絕。
function checkPhotos(files) {
  for (const file of files) {
    if (!PHOTO_TYPES.includes(file.type)) return `「${file.name}」不是 JPG、PNG 或 WebP 圖片（手機的 HEIC 格式需先轉成 JPG）。`;
    if (file.size > MAX_PHOTO_BYTES) return `「${file.name}」有 ${(file.size / 1024 / 1024).toFixed(1)} MB，單張不可超過 8 MB。`;
  }
  return "";
}

async function renderPortfolio(outlet) {
  const frame = pageFrame("日常紀錄", "作品集", "作品只存於本機資料目錄；圖片透過 media ID 取用，不暴露磁碟路徑。");
  const layout = el("div", { className: "two-column portfolio-layout" });
  let formCard = el("section");
  const listCard = card("作品牆", "支援搜尋、縮圖與圖片預覽。"); const search = field("搜尋", "search", "search", "", { placeholder: "搜尋名稱、分類或內容" }); listCard.querySelector(".c-card-header").append(search); const grid = el("div", { className: "portfolio-grid" }); listCard.append(grid); layout.append(formCard, listCard); frame.append(layout); outlet.replaceChildren(frame);
  function mountForm() {
    const editing = state.portfolioEditing;
    const next = card(editing ? "編輯作品資訊" : "新增作品");
    const form = el("form", { className: "form-grid", id: "portfolio-form" });
    form.append(field("日期", "date", "date", editing?.date || today(), { required: true }), field("作品名稱", "text", "project", editing?.project || "", { required: true }), field("分類", "text", "category", editing?.category || "未分類"), field("內容摘要", "textarea", "content", editing?.content || "", { rows: 5 }));
    const fileField = field(editing ? `新增圖片（可多選，目前 ${editing.media?.length || 0} 張）` : "圖片（可多選）", "file", "files", "", {}); fileField.querySelector("input").multiple = true; fileField.querySelector("input").accept = "image/jpeg,image/png,image/webp"; form.append(fileField); const actions = el("div", { className: "form-actions" }); actions.append(button(editing ? "儲存作品資訊" : "新增作品", "button primary", undefined, "submit")); if (editing) actions.append(button("取消編輯", "button secondary", () => { state.portfolioEditing = null; mountForm(); })); form.append(actions); next.append(form);
    formCard = mountCard(formCard, next);
    const formError = el("p", { className: "form-error", role: "alert", hidden: true });
    const showFormError = (message) => { formError.textContent = message; formError.hidden = !message; };
    form.insertBefore(formError, form.querySelector(".form-actions"));
    if (state.portfolioError) { showFormError(state.portfolioError); state.portfolioError = ""; }
    const submitButton = form.querySelector('button[type="submit"]');
    const submitLabel = submitButton.textContent;
    let saving = false;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      // 儲存中不接受重複送出：避免連點「新增」建立多件相同作品。
      if (saving) return;
      const files = [...form.querySelector('[name="files"]').files];
      const problem = checkPhotos(files);
      showFormError(problem);
      if (problem) return;
      saving = true; submitButton.disabled = true; submitButton.textContent = files.length ? "上傳中…" : "儲存中…";
      const body = { date: getValue(form, '[name="date"]'), project: getValue(form, '[name="project"]'), category: getValue(form, '[name="category"]') || "未分類", content: getValue(form, '[name="content"]') };
      let saved = null;
      try {
        saved = await api(editing ? `/api/v1/portfolio/${editing.id}` : "/api/v1/portfolio", { method: editing ? "PATCH" : "POST", body });
        if (files.length) { const data = new FormData(); files.forEach((file) => data.append("files", file)); await api(`/api/v1/portfolio/${saved.id}/media`, { method: "POST", body: data }); }
        toast("作品已儲存"); state.portfolioEditing = null; renderShell();
      } catch (error) {
        const message = formatError(error);
        if (saved) {
          // 作品本身已建立／更新，只有圖片失敗：切到編輯模式並保留錯誤，重試只會補圖，不會再多建一件作品。
          state.portfolioEditing = { ...saved, media: saved.media || [] };
          state.portfolioError = `作品資訊已儲存，但圖片沒有上傳成功：${message}`;
          renderShell();
          return;
        }
        showFormError(message); toast(message, "error");
        saving = false; submitButton.disabled = false; submitButton.textContent = submitLabel;
      }
    });
  }
  mountForm();
  const edit = (item) => { state.portfolioEditing = item; mountForm(); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const begin = latestOnly();
  async function reload() {
    const isLatest = begin();
    const key = portfolioKey(getValue(frame, '[name="search"]'));
    try {
      await load(key, (entry) => { if (isLatest()) renderPortfolioGrid(grid, key, entry, edit); }, { isLive: () => isLatest() && grid.isConnected, onStale: showStale });
    } catch (error) { if (isLatest()) grid.replaceChildren(emptyState(formatError(error))); }
  }
  onSearchInput(search.querySelector("input"), reload); await reload();
}

const portfolioKey = (term = "") => `/api/v1/portfolio?search=${encodeURIComponent(term)}`;

function renderPortfolioGrid(grid, key, entry, edit) {
  grid.replaceChildren(); if (!entry.items.length) { grid.append(emptyState("還沒有作品")); return; }
  renderList(grid, key, entry, (item) => { const cardNode = el("article", { className: "portfolio-card" }); const visual = el("div", { className: "portfolio-visual" }); if (item.media?.length) { const open = el("button", { className: "portfolio-open", type: "button", "aria-label": `查看「${item.project}」的 ${item.media.length} 張圖片` }); open.append(el("img", { src: item.media[0].card_url || item.media[0].url, alt: item.project, loading: "lazy", decoding: "async" })); open.addEventListener("click", () => openImageViewer(item.media, 0)); visual.append(open); visual.append(el("span", { className: "media-count", text: `${item.media.length} 張` })); } else visual.append(el("span", { className: "visual-placeholder", text: "尚無圖片" }), el("small", { className: "visual-hint", text: "按「編輯」可補上圖片" })); const body = el("div", { className: "portfolio-body" }); body.append(el("div", { className: "c-eyebrow", text: item.category }), el("h3", { text: item.project }), el("p", { text: item.content || "尚未填寫內容" }), el("small", { className: "muted", text: dateText(item.date) })); const actions = el("div", { className: "actions" }); actions.append(button("編輯", "ghost small", () => edit(item)), button("刪除", "danger small", async () => { if (!confirm("確定要刪除這件作品與其圖片嗎？")) return; try { await api(`/api/v1/portfolio/${item.id}`, { method: "DELETE" }); toast("作品已刪除"); renderShell(); } catch (error) { toast(formatError(error), "error"); } })); body.append(actions); cardNode.append(visual, body); return cardNode; });
}

function openImageViewer(media, index) {
  // 相簿式檢視：上一張／下一張、左右方向鍵、縮圖列，可瀏覽作品的全部圖片。
  let current = index;
  const dialog = el("dialog", { className: "image-dialog", "aria-label": "作品圖片檢視" });
  const image = el("img", {});
  const counter = el("span", { className: "viewer-counter", "aria-live": "polite" });
  const strip = el("div", { className: "viewer-strip" });
  const thumbs = media.map((item, position) => {
    const thumb = el("button", { className: "viewer-thumb", type: "button", "aria-label": `第 ${position + 1} 張` }, [el("img", { src: item.thumb_url || item.url, alt: "", loading: "lazy", decoding: "async" })]);
    thumb.addEventListener("click", () => show(position));
    strip.append(thumb);
    return thumb;
  });
  const viewUrl = (item) => item.view_url || item.url;
  const download = el("a", { className: "c-button ghost", text: "下載原圖" });
  // 大圖還沒到之前先顯示小圖，切換時畫面立刻有回應；到齊後預載前後兩張。
  function showImage(item) {
    const loader = new Image();
    loader.src = viewUrl(item);
    const finish = () => {
      if (media[current] !== item) return;
      image.src = loader.src;
      delete image.dataset.loading;
      if (media.length > 1) [1, -1].forEach((step) => { new Image().src = viewUrl(media[(current + step + media.length) % media.length]); });
    };
    if (loader.complete) { finish(); return; }
    image.src = item.thumb_url || loader.src;
    image.dataset.loading = "true";
    loader.addEventListener("load", finish, { once: true });
    loader.addEventListener("error", finish, { once: true });
  }
  function show(position) {
    current = (position + media.length) % media.length;
    showImage(media[current]);
    image.alt = media[current].original_name;
    download.href = media[current].url;
    download.setAttribute("download", media[current].original_name);
    counter.textContent = `${current + 1} / ${media.length}`;
    thumbs.forEach((thumb, i) => { thumb.classList.toggle("active", i === current); if (i === current) thumb.setAttribute("aria-current", "true"); else thumb.removeAttribute("aria-current"); });
    thumbs[current].scrollIntoView?.({ block: "nearest", inline: "center" });
  }
  const previous = button("‹", "button secondary viewer-nav", () => show(current - 1)); previous.setAttribute("aria-label", "上一張");
  const next = button("›", "button secondary viewer-nav", () => show(current + 1)); next.setAttribute("aria-label", "下一張");
  const close = button("關閉", "button secondary", () => dialog.close());
  const stage = el("div", { className: "viewer-stage" }, [previous, image, next]);
  const bar = el("div", { className: "dialog-actions viewer-bar" }, [counter, download, close]);
  dialog.append(stage, bar);
  if (media.length > 1) dialog.append(strip); else { previous.hidden = true; next.hidden = true; }
  dialog.addEventListener("keydown", (event) => {
    if (media.length < 2) return;
    if (event.key === "ArrowLeft") { event.preventDefault(); show(current - 1); }
    if (event.key === "ArrowRight") { event.preventDefault(); show(current + 1); }
  });
  document.body.append(dialog);
  show(index);
  dialog.showModal();
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
}

const ANALYTICS_KEY = "/api/v1/analytics/summary?months=6";

async function renderAnalytics(outlet) {
  const frame = pageFrame("Analytics", "數據分析", "只呈現有來源可追溯的月度收入、工作時數與練習時間。"); const chartCard = card("近六個月", "工作與練習維持不同的單位。"); const chart = el("div", { className: "bar-chart" }); chartCard.append(chart); frame.append(chartCard); outlet.replaceChildren(frame);
  const show = (rows) => { chart.replaceChildren(); const max = Math.max(1, ...rows.map((row) => Math.max(Number(row.income), row.work_minutes, row.practice_seconds / 60))); rows.forEach((row) => { const group = el("div", { className: "bar-group" }); group.append(el("span", { className: "bar-label", text: row.month.slice(5) })); const income = el("div", { className: "bar income", style: `height:${Math.max(4, Number(row.income) / max * 180)}px` }); income.title = `收入 ${money(row.income)}`; const work = el("div", { className: "bar work", style: `height:${Math.max(4, row.work_minutes / max * 180)}px` }); work.title = `工作 ${hours(row.work_minutes)}`; const practice = el("div", { className: "bar practice", style: `height:${Math.max(4, row.practice_seconds / 60 / max * 180)}px` }); practice.title = `練習 ${duration(row.practice_seconds)}`; group.append(el("div", { className: "bar-stack" }, [income, work, practice])); chart.append(group); }); chart.append(el("div", { className: "chart-legend" }, [el("span", { text: "收入" }), el("span", { text: "工作時數" }), el("span", { text: "練習時間" })])); };
  try { await load(ANALYTICS_KEY, show, { isLive: () => chart.isConnected, onStale: showStale }); } catch (error) { chart.replaceChildren(emptyState(formatError(error))); }
}

async function renderSettings(outlet) {
    const frame = pageFrame("Settings", "設定與資料維護", "資料庫與媒體由本機服務管理；匯出與備份可供檢查、移轉與復原使用，不會直接覆蓋現有資料。"); const grid = el("div", { className: "settings-grid" }); const health = card("服務狀態", "檢查 API 健康狀態與版本；不顯示環境變數或 webhook 內容。"); const actions = card("資料匯出與備份", "匯出 JSON 用於人工檢查或資料移轉；完整備份會包含 SQLite、媒體檔案與 SHA-256 校驗資訊。"); const docs = card("Windows 與遠端連線", "服務啟動與遠端連線設定。");
    const healthText = el("div", { className: "health-panel", text: "檢查中…" }); health.append(healthText); actions.append(el("div", { className: "button-stack" }, [el("a", { className: "c-button primary", href: "/api/v1/maintenance/export", text: "匯出 JSON" }), button("建立完整備份", "secondary", async (event) => { const trigger = event.currentTarget; trigger.textContent = "備份中…"; toast("正在建立備份，照片多時需要幾秒"); try { const result = await api("/api/v1/maintenance/backup", { method: "POST" }); toast("備份完成：" + result.archive_name); } catch (error) { toast(formatError(error), "error"); } finally { trigger.textContent = "建立完整備份"; } })])); docs.append(el("p", { className: "muted", text: "啟動腳本會讀取 .env 的服務、資料與 Tailscale 設定。" }), el("p", { className: "muted", text: "本機服務的 host、port 與資料目錄依 .env 設定；預設為 127.0.0.1:8000。Funnel 公開 port 預設為 10000；若已設定 FLOWFOLIO_WEBHOOK_URL，公開 Funnel 成功啟動會推送網址。" }), el("p", { className: "muted", text: "Tailscale Serve、Funnel 與工作排程器請依部署文件確認後操作。" })); grid.append(health, actions, docs); frame.append(grid); outlet.replaceChildren(frame);
  const showHealth = (result) => healthText.replaceChildren(el("span", { className: "health-ok", text: "● " }), el("strong", { text: "服務正常" }), el("p", { text: `${result.service} · 版本 ${result.version}` }));
  const showDown = (error) => { healthText.textContent = formatError(error); healthText.classList.add("error-text"); };
  // 服務狀態更新失敗時不能沿用舊的「正常」，一律改顯示錯誤。
  try { await load("/health", showHealth, { isLive: () => healthText.isConnected, onStale: showDown }); } catch (error) { showDown(error); }
}

window.addEventListener("hashchange", () => { state.route = location.hash.replace(/^#\/?/, "") || "dashboard"; renderShell(); });
renderShell();
// 目前頁面開始讀取後，在背景讀好其他頁面的資料。
window.setTimeout(() => prefetch([dashboardKey(), `/api/v1/works?${workFilterQuery()}`, "/api/v1/todos", "/api/v1/goals?status=active", "/api/v1/goals?status=completed", portfolioKey(), ANALYTICS_KEY, "/health"]), 300);
