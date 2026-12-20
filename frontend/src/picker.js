// 選圖預覽格（已上傳過的標 ✓、有問題的標 !）與上傳失敗清單。畫面工具由 main.js 傳入（h）。
// 縮圖只有捲到附近時才建立 object URL，捲走或關閉就收回，幾百張也不會一次全部解碼。
import { fileKey, splitFiles } from "./uploads.js";
import { isVideoFile } from "./video-upload.js";

function thumbnails(root) {
  const files = new Map();
  const release = (node) => {
    const image = node.querySelector("img");
    if (!image.src) return;
    URL.revokeObjectURL(image.src);
    image.removeAttribute("src");
  };
  const observer = new IntersectionObserver((entries) => entries.forEach(({ target, isIntersecting }) => {
    // 已經收掉之後才到的通知不處理。
    if (!files.has(target)) return;
    if (!isIntersecting) { release(target); return; }
    const image = target.querySelector("img");
    if (!image.src) image.src = URL.createObjectURL(files.get(target));
  }), { root, rootMargin: "200px" });
  return {
    watch(node, file) {
      const image = node.querySelector("img");
      // 瀏覽器解不開的格式（例如 HEIC）不顯示破圖圖示。
      // 瀏覽器預覽不了的 HEIC 改放文字標籤，仍可勾選；上傳後由伺服器產生預覽。
      image.addEventListener("error", () => {
        image.style.visibility = "hidden";
        if (!node.querySelector(".picker-format")) {
          const label = document.createElement("span");
          label.className = "picker-format";
          label.setAttribute("aria-hidden", "true");
          label.textContent = (file.name.match(/\.([a-z0-9]+)$/i)?.[1] || "圖片").toUpperCase();
          node.append(label);
        }
      });
      image.addEventListener("load", () => { image.style.visibility = ""; node.querySelector(".picker-format")?.remove(); });
      files.set(node, file);
      observer.observe(node);
    },
    destroy() { observer.disconnect(); files.forEach((_, node) => release(node)); files.clear(); },
  };
}

/**
 * 預覽格。existing 是作品裡已有的圖片（比對檔名與大小），failed 是上次沒傳成功的檔案。
 * picked() 回傳勾選的檔案，加上格式不合的（交給上傳流程列進失敗清單）。
 */
export function createPicker({ el, button }, { files, existing = [], failed = new Set(), selected = false, onChange }) {
  const uploaded = new Set(existing.map((item) => fileKey(item.original_name, item.size_bytes)));
  const invalid = new Map(splitFiles(files).invalid.map((item) => [item.file, item.reason]));
  const items = files.map((file) => {
    const key = fileKey(file.name, file.size);
    const done = uploaded.has(key);
    return { file, done, bad: invalid.has(file), failed: !done && failed.has(key), on: (selected || !done) && !invalid.has(file) };
  });
  const count = (test) => items.filter(test).length;
  const summary = el("span", { className: "picker-summary", role: "status" });
  const grid = el("div", { className: "picker-grid" });
  const thumbs = thumbnails(grid);

  function sync() {
    const done = count((item) => item.done);
    const bad = count((item) => item.bad);
    const retry = count((item) => item.failed);
    const parts = [`已選 ${count((item) => item.on)}／${items.length} 張`];
    if (done) parts.push(`${done} 張已上傳過（✓）`);
    if (retry) parts.push(`${retry} 張上次沒成功（!）`);
    if (bad) parts.push(`${bad} 張不是 JPG、PNG、WebP、HEIC（!）`);
    summary.textContent = parts.join("・");
    items.forEach((item) => item.node.setAttribute("aria-pressed", String(item.on)));
    onChange?.(count((item) => item.on));
  }

  items.forEach((item) => {
    const notes = [item.done && "已上傳過", item.failed && "上次沒有上傳成功", item.bad && invalid.get(item.file)].filter(Boolean);
    const label = [item.file.name, ...notes].join("，");
    item.node = el("button", { className: "picker-tile", type: "button", "aria-label": label, title: label }, [el("img", { alt: "", decoding: "async" }), el("span", { className: "picker-check", "aria-hidden": "true", text: "✓" })]);
    if (item.done) item.node.append(el("span", { className: "picker-badge done", "aria-hidden": "true", text: "✓" }));
    if (item.bad || item.failed) item.node.append(el("span", { className: "picker-badge bad", "aria-hidden": "true", text: "!" }));
    item.node.disabled = item.bad;
    item.node.addEventListener("click", () => { item.on = !item.on; sync(); });
    grid.append(item.node);
    thumbs.watch(item.node, item.file);
  });

  const setAll = (value) => { items.forEach((item) => { item.on = value && !item.bad && !item.done; }); sync(); };
  const bar = el("div", { className: "picker-bar" }, [summary, button("全選未上傳", "button ghost small", () => setAll(true)), button("全不選", "button ghost small", () => setAll(false))]);
  const node = el("div", { className: "picker" }, [bar, grid]);
  sync();
  return { node, picked: () => items.filter((item) => item.on || item.bad).map((item) => item.file), destroy: () => thumbs.destroy() };
}

/** 選好檔案後的確認視窗；按「上傳」回傳要送出的檔案，取消回傳 null。 */
export function confirmFiles(h, options) {
  const { el, button } = h;
  return new Promise((resolve) => {
    let result = null;
    const dialog = el("dialog", { className: "picker-dialog", "aria-label": "選擇要上傳的照片" });
    const send = button("上傳", "button primary", () => { result = picker.picked(); dialog.close(); });
    const picker = createPicker(h, { ...options, onChange: (selected) => { send.textContent = `上傳 ${selected} 張`; send.disabled = !selected; } });
    dialog.append(
      el("h2", { text: "選擇要上傳的照片" }),
      picker.node,
      el("div", { className: "picker-actions" }, [button("取消", "button secondary", () => dialog.close()), send]),
    );
    dialog.addEventListener("close", () => { picker.destroy(); dialog.remove(); resolve(result); }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}

// 每個相簿／作品一份失敗清單：只重傳其中幾張時，其餘沒解決的仍留在清單上。
const reports = new Map();

/** 上傳後列出每一張沒成功的照片；按「關閉」才消失。resolved 是這次已經有結果的舊檔案。 */
export function showFailures({ el, button }, { key, title, failed, resolved = new Set() }) {
  const previous = reports.get(key);
  const items = [...(previous?.items || []).filter(({ file }) => !resolved.has(file)), ...failed];
  previous?.close();
  if (!items.length) return;
  const area = document.querySelector("#upload-area") || document.body.appendChild(el("div", { id: "upload-area" }));
  const list = el("ul", { className: "failure-list" });
  const thumbs = thumbnails(list);
  const unit = items.some(({ file }) => isVideoFile(file)) ? "個" : "張";
  const heading = `${title}：${items.length} ${unit}${items.some((item) => item.unsure) ? "沒有確認" : "沒有"}上傳成功`;
  const panel = el("section", { className: "failure-report", "aria-label": heading });
  const close = () => { thumbs.destroy(); panel.remove(); reports.delete(key); };
  panel.append(el("div", { className: "failure-title" }, [el("strong", { text: heading }), button("關閉", "button secondary small", close)]), list);
  items.forEach(({ name, reason, file }) => {
    const thumb = el("span", { className: "failure-thumb" }, [el("img", { alt: "", decoding: "async" }), el("span", { className: "picker-badge bad", "aria-hidden": "true", text: "!" })]);
    list.append(el("li", {}, [thumb, el("span", { className: "failure-text" }, [el("strong", { text: name }), el("small", { text: reason })])]));
    thumbs.watch(thumb, file);
  });
  area.append(panel);
  reports.set(key, { close, items });
}
