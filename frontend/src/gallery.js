// 照片庫：相簿格 → 依拍攝日期分組的照片牆。和作品集互相獨立，資料走 /api/v1/gallery。
// 共用的畫面工具由 main.js 傳入（h），避免和 main.js 互相匯入；上傳流程和作品集共用 uploads.js。
import { PHOTO_TYPES, UPLOADING_TEXT, isUploading, uploadBatch } from "./uploads.js";

const PAGE_SIZE = 60;
const MAX_PAGE = 500;
// 同時傳幾張：省掉每張之間的等待。（HTTPS 走 HTTP/2 時共用一條連線，總速度受傳輸路徑限制。）
const UPLOAD_PARALLEL = 3;
const WEEKDAYS = "日一二三四五六";
const API = "/api/v1/gallery";

// 切換頁面再回來時先顯示上次讀到的相簿，再向伺服器更新。
let albumCache = null;
// 相簿清單的讀取順序：較早送出卻較晚回來的回應不採用。
let albumRequests = 0;
let albumWritten = 0;
// 上傳開始或結束時重畫目前的畫面；換畫面時由新畫面接手，所以切走再回來也正確。
let onUploadChange = () => {};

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
    const input = el("input", { type: "file", accept: PHOTO_TYPES.join(","), multiple: "", hidden: "" });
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

    async function refresh() {
      const order = (albumRequests += 1);
      try {
        const albums = await api(`${API}/albums`);
        if (order < albumWritten) return;
        albumWritten = order;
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
      // 先用手上的資料重畫，「上傳中」立刻消失；之後更新失敗也不會一直掛著。
      if (albumCache) draw(albumCache);
      if (finished) refresh();
    };
    if (albumCache) draw(albumCache);
    await refresh();
  }

  function albumCard(album) {
    const node = el("button", { className: "gallery-album", type: "button", "aria-label": `開啟相簿「${album.name}」，${album.photo_count} 個項目` });
    const box = cover(album);
    if (isUploading(`gallery:${album.id}`)) box.append(el("span", { className: "upload-badge", role: "status", text: UPLOADING_TEXT }));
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
    let total = album.photo_count;
    // 下一頁從伺服器的第幾張開始。別人同時新增或刪除時，和畫面上的張數不一定相同。
    let nextOffset = 0;
    let reachedEnd = false;
    let sequence = 0;
    let selecting = false;
    const selected = new Set();
    let busy = false;

    const title = el("h2", { text: album.name });
    const back = el("button", { className: "gallery-back", type: "button", "aria-label": "返回相簿", text: "←" });
    back.addEventListener("click", showAlbums);
    const selectButton = button("選取", "button secondary", () => setSelecting(!selecting));
    const makeUploadButton = () => {
      const node = button("⬆ 上傳照片", "button primary", () => pickFiles(uploadFiles));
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
    const more = button("顯示更多", "ghost small load-more", () => (reachedEnd ? reload().catch((error) => toast(formatError(error), "error")) : loadNext()));
    const uploadingStatus = el("p", { className: "muted", role: "status", text: UPLOADING_TEXT });
    const frame = el("div", { className: "page-frame gallery-album-page" }, [header, selectionBar, uploadingStatus, content]);
    outlet.replaceChildren(frame);

    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) loadNext(); }, { rootMargin: "600px" });

    function syncUploading() {
      const running = isUploading(`gallery:${album.id}`);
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
      selectionText.textContent = `已選 ${selected.size} 張`;
      // 還有沒載入的照片時說清楚，避免以為整本都選到了。
      selectAll.textContent = total > photos.length ? `全選已載入的 ${photos.length} 張` : "全選";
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
        // 已讀到最後卻仍少幾張，代表期間有人改過相簿：由使用者按鈕重讀，不自動一直讀。
        more.textContent = reachedEnd ? `相簿剛才有變動，重新整理（少了 ${total - photos.length} 張）` : `顯示更多（尚有 ${total - photos.length} 張）`;
        content.append(more);
        if (!reachedEnd) observer.observe(more);
      }
      syncSelection();
    }

    // 重新讀取目前已載入的範圍（新增或刪除後順序可能改變，不能只靠本機推算）。
    async function reload() {
      const order = (sequence += 1);
      const limit = Math.min(MAX_PAGE, Math.max(PAGE_SIZE, photos.length));
      const page = await api(`${API}/albums/${album.id}/photos?limit=${limit}&offset=0`);
      if (!isLive(id) || order !== sequence) return;
      photos = page.items;
      total = page.total;
      nextOffset = photos.length;
      reachedEnd = false;
      for (const photoId of [...selected]) if (!photos.some((photo) => photo.id === photoId)) selected.delete(photoId);
      draw();
    }

    async function loadNext() {
      if (busy) return;
      busy = true;
      const order = sequence;
      observer.disconnect();
      try {
        const page = await api(`${API}/albums/${album.id}/photos?limit=${PAGE_SIZE}&offset=${nextOffset}`);
        if (!isLive(id) || order !== sequence) return;
        const known = new Set(photos.map((photo) => photo.id));
        photos = [...photos, ...page.items.filter((photo) => !known.has(photo.id))];
        total = page.total;
        nextOffset += page.items.length;
        reachedEnd = !page.items.length;
        draw();
      } catch (error) {
        if (!isLive(id)) return;
        toast(formatError(error), "error");
        more.textContent = "載入失敗，再試一次";
        content.append(more);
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
        // 同時傳好幾張，回應順序不一定：只用照片數沒有變少的那份相簿資料。
        onResult: ({ album: latest }) => {
          albumCache = (albumCache || []).map((row) => (row.id === latest.id && latest.photo_count >= row.photo_count ? latest : row));
        },
        onChange: (finished) => onUploadChange(target.id, finished),
      });
    }

    async function removePhotos() {
      const ids = [...selected];
      if (!ids.length || !confirm(`確定刪除 ${ids.length} 張照片？此動作無法復原。`)) return;
      try {
        await h.track(async () => {
          for (let start = 0; start < ids.length; start += MAX_PAGE) {
            await api(`${API}/photos/delete`, { method: "POST", body: { ids: ids.slice(start, start + MAX_PAGE) } });
          }
        });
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
      const count = total;
      if (!confirm(`確定刪除相簿「${album.name}」與裡面的 ${count} 張照片？此動作無法復原。`)) return;
      try {
        // 伺服器會核對張數：確認之後才有人傳進來的照片，不會跟著被刪掉。
        await h.track(() => api(`${API}/albums/${album.id}?expected_count=${count}`, { method: "DELETE" }));
        albumCache = null;
        toast("相簿已刪除");
        if (isLive(id)) showAlbums();
      } catch (error) {
        toast(formatError(error), "error");
        // 張數不同時重讀，畫面顯示最新內容，讓使用者看過再決定。
        if (error?.code === "album_changed") await reload().catch(() => {});
      }
    }

    onUploadChange = (albumId, finished) => {
      if (!isLive(id) || albumId !== album.id) return;
      syncUploading();
      if (finished) reload().catch((error) => toast(formatError(error), "error"));
    };
    syncUploading();
    try {
      await reload();
    } catch (error) {
      if (isLive(id)) content.replaceChildren(emptyState(formatError(error)));
    }
  }

  await showAlbums();
}
