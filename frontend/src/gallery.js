// 照片庫：相簿格 → 依拍攝日期分組的照片牆。和作品集互相獨立，資料走 /api/v1/gallery。
// 共用的畫面工具由 main.js 傳入（h），避免和 main.js 互相匯入。

const PAGE_SIZE = 60;
const MAX_PAGE = 500;
// 一張一個請求、同時送幾張：省掉每張之間的等待，單張失敗也不會連累整批重傳。
// （HTTPS 走 HTTP/2 時這幾張共用一條連線，總速度受傳輸路徑限制。）
// 圖片一律以原檔上傳，不在瀏覽器端壓縮或縮小。
const UPLOAD_PARALLEL = 3;
const UPLOAD_RETRIES = 2;
// 伺服器只拒絕那一張（檔案太大、格式或內容不符）的狀態碼：跳過它，其餘照傳。
const FILE_REJECTED = [413, 422];
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp"];
const WEEKDAYS = "日一二三四五六";
const API = "/api/v1/gallery";

// 切換頁面再回來時先顯示上次讀到的相簿，再向伺服器更新。
let albumCache = null;

export function dayLabel(isoDate, now = new Date()) {
  const [year, month, day] = isoDate.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(year, month - 1, day).getDay()];
  const prefix = year === now.getFullYear() ? "" : `${year}年`;
  return `${prefix}${month}月${day}日 週${weekday}`;
}

// 檢視器標題：一律含年份，例如「2026年12月8日」。
export function fullDate(isoDate) {
  const [year, month, day] = isoDate.split("-").map(Number);
  return `${year}年${month}月${day}日`;
}

export function groupByDay(photos) {
  const groups = [];
  for (const photo of photos) {
    const last = groups[groups.length - 1];
    if (last && last.date === photo.taken_date) last.photos.push(photo);
    else groups.push({ date: photo.taken_date, photos: [photo] });
  }
  return groups;
}

export function checkFiles(files) {
  for (const file of files) {
    if (!ALLOWED_TYPES.includes(file.type)) return `「${file.name}」不是 JPG、PNG 或 WebP 圖片。`;
    if (file.size > MAX_PHOTO_BYTES) return `「${file.name}」有 ${(file.size / 1024 / 1024).toFixed(1)} MB，單張不可超過 8 MB。`;
  }
  return "";
}

export async function renderGallery(outlet, h) {
  const { el, button, api, upload, toast, formatError, emptyState, pageFrame } = h;
  // 使用者離開這一頁或換到別的畫面後，舊的非同步結果不能再動畫面。
  let screen = 0;
  const isLive = (id) => id === screen && outlet.isConnected;

  function pickFiles(onPick) {
    const input = el("input", { type: "file", accept: ALLOWED_TYPES.join(","), multiple: "", hidden: "" });
    input.addEventListener("change", () => { if (input.files.length) onPick([...input.files]); input.remove(); });
    document.body.append(input);
    input.click();
  }

  // ───────────── 相簿格 ─────────────
  async function showAlbums() {
    const id = ++screen;
    const frame = pageFrame("Photo Library", "日常照片庫", "獨立於作品集的相簿，照片依拍攝日期整理，只存放在本機資料目錄。");
    const summary = el("span", { className: "muted gallery-summary" });
    const toolbar = el("div", { className: "toolbar gallery-toolbar" }, [button("＋ 新增相簿", "button primary", createAlbum), summary]);
    const grid = el("div", { className: "gallery-albums" });
    frame.append(toolbar, grid);
    outlet.replaceChildren(frame);

    async function createAlbum() {
      const name = prompt("相簿名稱")?.trim();
      if (!name) return;
      try {
        const album = await api(`${API}/albums`, { method: "POST", body: { name } });
        albumCache = [...(albumCache || []), album];
        toast("相簿已建立");
        showAlbum(album);
      } catch (error) { toast(formatError(error), "error"); }
    }

    function draw(albums) {
      const total = albums.reduce((sum, album) => sum + album.photo_count, 0);
      summary.textContent = albums.length ? `共 ${albums.length} 個相簿、${total} 張照片` : "";
      grid.replaceChildren();
      if (!albums.length) { grid.append(emptyState("還沒有相簿", button("＋ 新增相簿", "button primary", createAlbum))); return; }
      albums.forEach((album) => grid.append(albumCard(album)));
    }

    if (albumCache) draw(albumCache);
    try {
      const albums = await api(`${API}/albums`);
      albumCache = albums;
      if (isLive(id)) draw(albums);
    } catch (error) {
      if (!isLive(id)) return;
      if (albumCache) toast("無法更新，畫面是上次讀到的資料", "error");
      else grid.replaceChildren(emptyState(formatError(error)));
    }
  }

  function albumCard(album) {
    const node = el("button", { className: "gallery-album", type: "button", "aria-label": `開啟相簿「${album.name}」，${album.photo_count} 個項目` });
    node.append(cover(album), el("strong", { text: album.name }), el("small", { text: `${album.photo_count} 個項目` }));
    node.addEventListener("click", () => showAlbum(album));
    return node;
  }

  // 封面：最新的幾張照片拼成一格；第一張放大。
  function cover(album) {
    const covers = album.covers || [];
    const box = el("div", { className: `gallery-cover count-${Math.min(covers.length, 6)}` });
    if (!covers.length) { box.append(el("span", { className: "gallery-cover-empty", "aria-hidden": "true", text: "▦" })); return box; }
    covers.forEach((photo, index) => box.append(el("img", { src: index === 0 ? photo.card_url : photo.thumb_url, alt: "", loading: "lazy", decoding: "async" })));
    return box;
  }

  // ───────────── 相簿內頁 ─────────────
  async function showAlbum(album) {
    const id = ++screen;
    let photos = [];
    let total = 0;
    let selecting = false;
    const selected = new Set();
    let busy = false;

    const title = el("h2", { text: album.name });
    const back = el("button", { className: "gallery-back", type: "button", "aria-label": "返回相簿", text: "←" });
    back.addEventListener("click", showAlbums);
    const selectButton = button("選取", "button secondary", () => setSelecting(!selecting));
    const uploadButton = button("⬆ 上傳照片", "button primary", () => pickFiles(uploadFiles));
    const renameButton = button("重新命名", "button ghost", renameAlbum);
    const removeButton = button("刪除相簿", "button danger", removeAlbum);
    const actions = el("div", { className: "gallery-actions" }, [selectButton, uploadButton, renameButton, removeButton]);
    const header = el("div", { className: "gallery-crumb" }, [back, title, actions]);
    const selectionBar = el("div", { className: "gallery-selection", hidden: "" });
    const selectionText = el("span", { role: "status" });
    const deleteSelected = button("刪除選取", "button danger small", removePhotos);
    const selectAll = button("全選", "button ghost small", () => { photos.forEach((photo) => selected.add(photo.id)); syncSelection(); });
    selectionBar.append(selectionText, selectAll, deleteSelected);
    const content = el("div", { className: "gallery-content" });
    const more = button("顯示更多", "ghost small load-more", () => loadNext());
    const frame = el("div", { className: "page-frame gallery-album-page" }, [header, selectionBar, content]);
    outlet.replaceChildren(frame);

    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) loadNext(); }, { rootMargin: "600px" });

    function setSelecting(value) {
      selecting = value;
      selected.clear();
      selectButton.textContent = selecting ? "完成" : "選取";
      content.classList.toggle("selecting", selecting);
      syncSelection();
    }

    function syncSelection() {
      selectionBar.hidden = !selecting;
      selectionText.textContent = `已選 ${selected.size} 張`;
      deleteSelected.disabled = !selected.size;
      content.querySelectorAll(".gallery-photo").forEach((node) => {
        const on = selected.has(node.dataset.id);
        node.classList.toggle("on", on);
        node.setAttribute("aria-pressed", String(on));
      });
      content.querySelectorAll(".gallery-day").forEach((node) => {
        const ids = (node.dataset.ids || "").split(",");
        node.classList.toggle("on", ids.length > 0 && ids.every((photoId) => selected.has(photoId)));
      });
    }

    function draw() {
      observer.disconnect();
      content.replaceChildren();
      if (!photos.length) {
        content.append(emptyState("這個相簿還沒有照片", button("⬆ 上傳照片", "button primary", () => pickFiles(uploadFiles))));
        return;
      }
      groupByDay(photos).forEach((group) => {
        const ids = group.photos.map((photo) => photo.id);
        const check = el("button", { className: "gallery-day-check", type: "button", "aria-label": `選取${dayLabel(group.date)}的全部照片`, text: "✓" });
        check.addEventListener("click", () => {
          if (!selecting) setSelecting(true);
          const all = ids.every((photoId) => selected.has(photoId));
          ids.forEach((photoId) => (all ? selected.delete(photoId) : selected.add(photoId)));
          syncSelection();
        });
        const day = el("div", { className: "gallery-day", dataset: { ids: ids.join(",") } }, [el("span", { text: dayLabel(group.date) }), check]);
        const grid = el("div", { className: "gallery-grid" });
        group.photos.forEach((photo) => {
          const index = photos.indexOf(photo);
          const node = el("button", { className: "gallery-photo", type: "button", "aria-label": `${dayLabel(group.date)} 第 ${index + 1} 張`, dataset: { id: photo.id } });
          node.append(el("img", { src: photo.thumb_url, alt: photo.original_name, loading: "lazy", decoding: "async" }), el("span", { className: "gallery-tick", "aria-hidden": "true", text: "✓" }));
          node.addEventListener("click", () => {
            if (!selecting) { h.openImageViewer(photos, index, { title: (item) => fullDate(item.taken_date), onDelete: removeOne }); return; }
            if (selected.has(photo.id)) selected.delete(photo.id); else selected.add(photo.id);
            syncSelection();
          });
          node.addEventListener("pointerdown", () => h.preloadImage(photo.view_url));
          grid.append(node);
        });
        content.append(day, grid);
      });
      if (total > photos.length) {
        more.textContent = `顯示更多（尚有 ${total - photos.length} 張）`;
        content.append(more);
        observer.observe(more);
      }
      syncSelection();
    }

    // 重新讀取目前已載入的範圍（新增或刪除後順序可能改變，不能只靠本機推算）。
    async function reload() {
      const limit = Math.min(MAX_PAGE, Math.max(PAGE_SIZE, photos.length));
      const page = await api(`${API}/albums/${album.id}/photos?limit=${limit}&offset=0`);
      if (!isLive(id)) return;
      photos = page.items;
      total = page.total;
      for (const photoId of [...selected]) if (!photos.some((photo) => photo.id === photoId)) selected.delete(photoId);
      draw();
    }

    async function loadNext() {
      if (busy) return;
      busy = true;
      observer.disconnect();
      try {
        const page = await api(`${API}/albums/${album.id}/photos?limit=${PAGE_SIZE}&offset=${photos.length}`);
        if (!isLive(id)) return;
        const known = new Set(photos.map((photo) => photo.id));
        photos = [...photos, ...page.items.filter((photo) => !known.has(photo.id))];
        total = page.total;
        draw();
      } catch (error) {
        toast(formatError(error), "error");
        more.textContent = "載入失敗，再試一次";
        if (isLive(id)) content.append(more);
      } finally { busy = false; }
    }

    // 連線中斷才重試；伺服器已回應（例如格式不符）的錯誤重試也一樣，直接回報。
    async function sendOne(file, onProgress) {
      for (let attempt = 0; ; attempt += 1) {
        const data = new FormData();
        data.append("files", file);
        try {
          const result = await upload(`${API}/albums/${album.id}/photos`, data, onProgress);
          return { ...result, retried: attempt > 0 };
        } catch (error) {
          if (error?.status || attempt >= UPLOAD_RETRIES) throw error;
          onProgress(0);
          await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
        }
      }
    }

    async function uploadFiles(picked) {
      // 不合格的那幾張先挑掉並在最後說明，其餘照傳。
      const files = picked.filter((file) => !checkFiles([file]));
      const rejected = picked.filter((file) => !files.includes(file)).map((file) => checkFiles([file]));
      if (!files.length) { toast(rejected[0], "error"); return; }
      const totalBytes = files.reduce((sum, file) => sum + file.size, 0) || 1;
      const progress = h.uploadProgress(`${album.name}（${files.length} 張）`, totalBytes);
      const sentBytes = files.map(() => 0);
      let done = 0;
      let skipped = 0;
      let next = 0;
      let failure = null;
      let latest = null;
      const refresh = () => progress.update(
        sentBytes.reduce((sum, value) => sum + value, 0) / totalBytes,
        `已完成 ${done + skipped}／${files.length} 張`,
      );
      async function worker() {
        // 整批性的錯誤（斷線、相簿不見）就不再開始新的，已經在傳的讓它傳完。
        while (!failure && next < files.length) {
          const index = next++;
          try {
            const result = await sendOne(files[index], (fraction) => { sentBytes[index] = fraction * files[index].size; refresh(); });
            // 重試才發現「已經有了」，代表是前一次其實傳成功了。
            if (result.skipped && !result.retried) skipped += 1;
            else done += 1;
            if (!latest || result.album.photo_count >= latest.photo_count) latest = result.album;
          } catch (error) {
            if (!FILE_REJECTED.includes(error?.status)) { failure = failure || error; continue; }
            rejected.push(`${files[index].name}：${formatError(error)}`);
          }
          sentBytes[index] = files[index].size;
          refresh();
        }
      }
      function report() {
        const already = skipped ? `，${skipped} 張相簿裡已經有了` : "";
        if (failure) toast(done ? `已上傳 ${done} 張，其餘沒有成功：${formatError(failure)}` : `照片沒有上傳成功：${formatError(failure)}`, "error");
        else if (rejected.length) toast(`已上傳 ${done} 張${already}，${rejected.length} 張沒有成功（${rejected[0]}）`, "error");
        else toast(done ? `已上傳 ${done} 張照片${already}` : `這 ${skipped} 張相簿裡都已經有了`);
      }
      await h.track(async () => {
        try {
          refresh();
          await Promise.all(Array.from({ length: Math.min(UPLOAD_PARALLEL, files.length) }, worker));
          if (latest) {
            album = { ...album, ...latest };
            albumCache = (albumCache || []).map((row) => (row.id === album.id ? album : row));
          }
          report();
        } finally { progress.close(); }
      });
      if ((done || skipped) && isLive(id)) {
        try { await reload(); } catch (error) { toast(formatError(error), "error"); }
      }
    }

    async function removePhotos() {
      const ids = [...selected];
      if (!ids.length || !confirm(`確定刪除 ${ids.length} 張照片？此動作無法復原。`)) return;
      try {
        await h.track(() => api(`${API}/photos/delete`, { method: "POST", body: { ids } }));
        toast(`已刪除 ${ids.length} 張照片`);
        albumCache = null;
        selected.clear();
        await reload();
      } catch (error) { toast(formatError(error), "error"); }
    }

    // 檢視器裡的「刪除」：只刪目前這一張；回傳 true 代表已刪除，檢視器隨之關閉。
    async function removeOne(photo) {
      if (!confirm("確定刪除這張照片？此動作無法復原。")) return false;
      try {
        await h.track(() => api(`${API}/photos/delete`, { method: "POST", body: { ids: [photo.id] } }));
      } catch (error) { toast(formatError(error), "error"); return false; }
      toast("已刪除 1 張照片");
      albumCache = null;
      selected.delete(photo.id);
      if (isLive(id)) reload().catch((error) => toast(formatError(error), "error"));
      return true;
    }

    async function renameAlbum() {
      const name = prompt("相簿名稱", album.name)?.trim();
      if (!name || name === album.name) return;
      try {
        album = { ...album, ...(await api(`${API}/albums/${album.id}`, { method: "PATCH", body: { name } })) };
        albumCache = null;
        if (isLive(id)) title.textContent = album.name;
        toast("相簿已改名");
      } catch (error) { toast(formatError(error), "error"); }
    }

    async function removeAlbum() {
      const count = total || album.photo_count;
      if (!confirm(`確定刪除相簿「${album.name}」與裡面的 ${count} 張照片？此動作無法復原。`)) return;
      try {
        await api(`${API}/albums/${album.id}`, { method: "DELETE" });
        albumCache = null;
        toast("相簿已刪除");
        if (isLive(id)) showAlbums();
      } catch (error) { toast(formatError(error), "error"); }
    }

    try {
      await reload();
    } catch (error) {
      if (isLive(id)) content.replaceChildren(emptyState(formatError(error)));
    }
  }

  await showAlbums();
}
