// 照片庫：相簿格 → 依拍攝日期分組的照片牆。和作品集互相獨立，資料走 /api/v1/gallery。
// 共用的畫面工具由 main.js 傳入（h），避免和 main.js 互相匯入；上傳流程和作品集共用 uploads.js。
import { PHOTO_TYPES, isUploading, uploadBatch, uploadingText } from "./uploads.js";
import { VIDEO_TYPES } from "./video-upload.js";

const PAGE_SIZE = 60;
const MAX_PAGE = 500;
// 同時傳幾張：省掉每張之間的等待。（HTTPS 走 HTTP/2 時共用一條連線，總速度受傳輸路徑限制。）
const UPLOAD_PARALLEL = 3;
const WEEKDAYS = "日一二三四五六";
const API = "/api/v1/gallery";

// 切換頁面再回來時先顯示上次讀到的相簿，再向伺服器更新。
let albumCache = null;
// 上傳開始或結束時重畫目前的畫面；換畫面時由新畫面接手，所以切走再回來也正確。
let onUploadChange = () => {};
// 伺服器能不能收影片、目前連線能不能傳（換網路會變，所以每次進相簿都重讀）。
let videoInfo = null;

const isVideo = (photo) => photo.kind === "video";
const uploadLabel = () => (videoInfo?.available ? "⬆ 上傳照片／影片" : "⬆ 上傳照片");
// 「3 張照片」；裡面有影片就改說「3 個項目」。
const countText = (count, hasVideo) => (hasVideo ? `${count} 個項目` : `${count} 張照片`);

export function clockText(milliseconds) {
  const seconds = Math.round((milliseconds || 0) / 1000);
  const pad = (value) => String(value).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `${minutes}:${pad(seconds % 60)}`;
}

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

export async function renderGallery(outlet, h) {
  const { el, button, api, toast, formatError, emptyState, pageFrame } = h;
  // 使用者離開這一頁或換到別的畫面後，舊的非同步結果不能再動畫面。
  let screen = 0;
  const isLive = (id) => id === screen && outlet.isConnected;

  function pickFiles(onPick) {
    const types = videoInfo?.available ? [...PHOTO_TYPES, ...VIDEO_TYPES] : PHOTO_TYPES;
    const input = el("input", { type: "file", accept: types.join(","), multiple: "", hidden: "" });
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
      summary.textContent = albums.length ? `共 ${albums.length} 個相簿、${total} 個項目` : "";
      grid.replaceChildren();
      if (!albums.length) { grid.append(emptyState("還沒有相簿", button("＋ 新增相簿", "button primary", createAlbum))); return; }
      albums.forEach((album) => grid.append(albumCard(album)));
    }

    async function refresh() {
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

    onUploadChange = (_albumId, finished) => {
      if (!isLive(id)) return;
      if (finished) refresh();
      else if (albumCache) draw(albumCache);
    };
    if (albumCache) draw(albumCache);
    await refresh();
  }

  function albumCard(album) {
    const node = el("button", { className: "gallery-album", type: "button", "aria-label": `開啟相簿「${album.name}」，${album.photo_count} 個項目` });
    const box = cover(album);
    if (isUploading(`gallery:${album.id}`)) box.append(el("span", { className: "upload-badge", role: "status", text: uploadingText(`gallery:${album.id}`) }));
    node.append(box, el("strong", { text: album.name }), el("small", { text: `${album.photo_count} 個項目` }));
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
    const makeUploadButton = () => {
      const node = button(uploadLabel(), "button primary", () => pickFiles(uploadFiles));
      node.dataset.upload = "true";
      node.disabled = isUploading(`gallery:${album.id}`);
      return node;
    };
    const renameButton = button("重新命名", "button ghost", renameAlbum);
    const removeButton = button("刪除相簿", "button danger", removeAlbum);
    const actions = el("div", { className: "gallery-actions" }, [selectButton, makeUploadButton(), renameButton, removeButton]);
    const header = el("div", { className: "gallery-crumb" }, [back, title, actions]);
    const selectionBar = el("div", { className: "gallery-selection", hidden: "" });
    const selectionText = el("span", { role: "status" });
    const deleteSelected = button("刪除選取", "button danger small", removePhotos);
    const selectAll = button("全選", "button ghost small", () => { photos.forEach((photo) => selected.add(photo.id)); syncSelection(); });
    selectionBar.append(selectionText, selectAll, deleteSelected);
    const content = el("div", { className: "gallery-content" });
    const more = button("顯示更多", "ghost small load-more", () => loadNext());
    const uploadingStatus = el("p", { className: "muted", role: "status" });
    const frame = el("div", { className: "page-frame gallery-album-page" }, [header, selectionBar, uploadingStatus, content]);
    outlet.replaceChildren(frame);

    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) loadNext(); }, { rootMargin: "600px" });

    function syncUploading() {
      const running = isUploading(`gallery:${album.id}`);
      uploadingStatus.textContent = uploadingText(`gallery:${album.id}`) || "";
      uploadingStatus.hidden = !running;
      frame.querySelectorAll("[data-upload]").forEach((node) => { node.disabled = running; });
    }

    function setSelecting(value) {
      selecting = value;
      selected.clear();
      selectButton.textContent = selecting ? "完成" : "選取";
      content.classList.toggle("selecting", selecting);
      syncSelection();
    }

    function syncSelection() {
      selectionBar.hidden = !selecting;
      const hasVideo = photos.some((photo) => isVideo(photo) && selected.has(photo.id));
      selectionText.textContent = `已選 ${selected.size} ${hasVideo ? "個" : "張"}`;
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
        content.append(emptyState("這個相簿還沒有照片", makeUploadButton()));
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
          const kind = isVideo(photo) ? `（影片 ${clockText(photo.duration_ms)}）` : "";
          const node = el("button", { className: "gallery-photo", type: "button", "aria-label": `${dayLabel(group.date)} 第 ${index + 1} 張${kind}`, dataset: { id: photo.id } });
          node.append(el("img", { src: photo.thumb_url, alt: photo.original_name, loading: "lazy", decoding: "async" }), el("span", { className: "gallery-tick", "aria-hidden": "true", text: "✓" }));
          if (isVideo(photo)) node.append(el("span", { className: "gallery-duration", "aria-hidden": "true", text: `▶ ${clockText(photo.duration_ms)}` }));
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

    function uploadFiles(picked) {
      const target = album;
      return uploadBatch({
        key: `gallery:${target.id}`,
        url: `${API}/albums/${target.id}/photos`,
        picked,
        parallel: UPLOAD_PARALLEL,
        title: target.name,
        noun: "相簿",
        helpers: h,
        video: videoInfo?.available ? { albumId: target.id, allowed: videoInfo.allowed, maxBytes: videoInfo.max_bytes } : null,
        // 同時傳好幾張，回應順序不一定：只用照片數沒有變少的那份相簿資料。
        onResult: ({ album: latest }) => {
          albumCache = (albumCache || []).map((row) => (row.id === latest.id && latest.photo_count >= row.photo_count ? latest : row));
        },
        onChange: (finished) => onUploadChange(target.id, finished),
      });
    }

    async function removePhotos() {
      const ids = [...selected];
      const label = countText(ids.length, photos.some((photo) => isVideo(photo) && selected.has(photo.id)));
      if (!ids.length || !confirm(`確定刪除 ${label}？此動作無法復原。`)) return;
      try {
        await h.track(() => api(`${API}/photos/delete`, { method: "POST", body: { ids } }));
        toast(`已刪除 ${label}`);
        albumCache = null;
        selected.clear();
        await reload();
      } catch (error) { toast(formatError(error), "error"); }
    }

    // 檢視器裡的「刪除」：只刪目前這一張；回傳 true 代表已刪除，檢視器隨之關閉。
    async function removeOne(photo) {
      if (!confirm(`確定刪除這${isVideo(photo) ? "支影片" : "張照片"}？此動作無法復原。`)) return false;
      try {
        await h.track(() => api(`${API}/photos/delete`, { method: "POST", body: { ids: [photo.id] } }));
      } catch (error) { toast(formatError(error), "error"); return false; }
      toast(isVideo(photo) ? "已刪除 1 支影片" : "已刪除 1 張照片");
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
      if (!confirm(`確定刪除相簿「${album.name}」與裡面的 ${countText(count, photos.some(isVideo))}？此動作無法復原。`)) return;
      try {
        await api(`${API}/albums/${album.id}`, { method: "DELETE" });
        albumCache = null;
        toast("相簿已刪除");
        if (isLive(id)) showAlbums();
      } catch (error) { toast(formatError(error), "error"); }
    }

    onUploadChange = (albumId, finished) => {
      if (!isLive(id) || albumId !== album.id) return;
      syncUploading();
      if (finished) reload().catch((error) => toast(formatError(error), "error"));
    };
    syncUploading();
    api(`${API}/video-upload`).then((info) => {
      videoInfo = info;
      if (isLive(id)) frame.querySelectorAll("[data-upload]").forEach((node) => { node.textContent = uploadLabel(); });
    }).catch(() => { /* 讀不到就先只收照片 */ });
    try {
      await reload();
    } catch (error) {
      if (isLive(id)) content.replaceChildren(emptyState(formatError(error)));
    }
  }

  await showAlbums();
}
