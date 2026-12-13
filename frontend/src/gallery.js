// 照片庫：相簿格 → 依拍攝日期分組的照片牆。和作品集互相獨立，資料走 /api/v1/gallery。
// 共用的畫面工具由 main.js 傳入（h），避免和 main.js 互相匯入；上傳流程和作品集共用 uploads.js。
import { PHOTO_TYPES, isUploading, uploadBatch, uploadingText } from "./uploads.js";
import { VIDEO_TYPES, isVideoFile } from "./video-upload.js";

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
// 伺服器能不能收影片、目前連線能不能傳（換網路會變，所以每次進相簿都重讀）。
let videoInfo = null;
let videoInfoRequests = 0;

const isVideo = (photo) => photo.kind === "video";
const uploadLabel = () => (videoInfo?.available ? "⬆ 上傳照片／影片" : "⬆ 上傳照片");
// 「3 張照片」；裡面有影片就改說「3 個項目」。
const countText = (count, hasVideo) => (hasVideo ? `${count} 個項目` : `${count} 張照片`);
// 刪除前分開列出照片和影片的數量：影片不在備份裡，要讓人看得出來有選到。
function detailText(items) {
  const videos = items.filter(isVideo).length;
  return [items.length - videos && `${items.length - videos} 張照片`, videos && `${videos} 支影片`].filter(Boolean).join("、");
}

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
    let total = album.photo_count;
    // 下一頁從伺服器的第幾張開始。別人同時新增或刪除時，和畫面上的張數不一定相同。
    let nextOffset = 0;
    let reachedEnd = false;
    // 重新讀取時的內容版本；刪除相簿時交給伺服器核對。載入下一頁時不更新，中途有變動才擋得下來。
    let version = null;
    // 每次重新讀取的順序，以及畫面上是哪一次的結果；較早送出卻較晚回來的不採用。
    let sequence = 0;
    let shown = 0;
    let selecting = false;
    const selected = new Set();
    let loading = null;
    // 正在邊載入邊選取的那一天；使用者取消其中的照片時設回 null，不會又被選回來。
    let loadingDay = null;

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
    const more = button("顯示更多", "ghost small load-more", () => (reachedEnd ? reload() : loadNext()));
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
      loadingDay = null;
      selecting = value;
      selected.clear();
      selectButton.textContent = selecting ? "完成" : "選取";
      content.classList.toggle("selecting", selecting);
      syncSelection();
    }

    function syncSelection() {
      selectionBar.hidden = !selecting;
      const unit = photos.some((photo) => isVideo(photo) && selected.has(photo.id)) ? "個" : "張";
      selectionText.textContent = `已選 ${selected.size} ${unit}${loadingDay ? "，正在載入當天其餘照片…" : ""}`;
      // 還有沒載入的照片時說清楚，避免以為整本都選到了。
      selectAll.textContent = total > photos.length ? `全選已載入的 ${photos.length} ${photos.some(isVideo) ? "個" : "張"}` : "全選";
      deleteSelected.disabled = Boolean(loadingDay) || !selected.size;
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

    // 選取一整天。這一天可能還有照片沒載入，要先載完才算「全部」。
    // 照片由新到舊載入，所以同一時間只有最後一天可能不完整；期間仍可選取其他天。
    async function toggleDay(date) {
      if (!selecting) setSelecting(true);
      const ids = () => photos.filter((photo) => photo.taken_date === date).map((photo) => photo.id);
      const partial = () => photos.at(-1)?.taken_date === date && total > photos.length && !reachedEnd;
      if (ids().every((photoId) => selected.has(photoId))) {
        if (loadingDay === date) loadingDay = null;
        ids().forEach((photoId) => selected.delete(photoId));
        syncSelection();
        return;
      }
      ids().forEach((photoId) => selected.add(photoId));
      if (partial()) loadingDay = date;
      syncSelection();
      while (loadingDay === date) {
        const before = photos.length;
        await loadNext(MAX_PAGE);
        if (!isLive(id) || loadingDay !== date) return;
        ids().forEach((photoId) => selected.add(photoId));
        const failed = partial() && photos.length <= before;
        if (failed || !partial()) loadingDay = null;
        syncSelection();
        if (failed) toast(`這一天的照片沒有全部載入，目前選了 ${selected.size} 張`, "error");
      }
    }

    // 確認刪掉的先從畫面拿掉，之後重讀失敗也不會還看得到。
    function dropPhotos(ids) {
      ids.forEach((photoId) => selected.delete(photoId));
      const left = photos.filter((photo) => !ids.includes(photo.id));
      const dropped = photos.length - left.length;
      total = Math.max(left.length, total - dropped);
      nextOffset = Math.max(0, nextOffset - dropped);
      photos = left;
    }

    function draw() {
      observer.disconnect();
      content.replaceChildren();
      if (!total) {
        syncSelection();
        content.append(emptyState("這個相簿還沒有照片", makeUploadButton()));
        return;
      }
      groupByDay(photos).forEach((group) => {
        const ids = group.photos.map((photo) => photo.id);
        const check = el("button", { className: "gallery-day-check", type: "button", "aria-label": `選取${dayLabel(group.date)}的全部項目`, text: "✓" });
        check.addEventListener("click", () => toggleDay(group.date));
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
            if (loadingDay === photo.taken_date) loadingDay = null;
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
      let page;
      try {
        page = await api(`${API}/albums/${album.id}/photos?limit=${limit}&offset=0`);
      } catch (error) {
        if (!isLive(id) || order < shown) return;
        if (shown) toast(formatError(error), "error");
        else content.replaceChildren(emptyState(formatError(error)));
        return;
      }
      if (!isLive(id) || order < shown) return;
      shown = order;
      version = page.version;
      photos = page.items;
      total = page.total;
      nextOffset = photos.length;
      reachedEnd = false;
      for (const photoId of [...selected]) if (!photos.some((photo) => photo.id === photoId)) selected.delete(photoId);
      draw();
    }

    // 同時只載入一頁；已經在載入時等同一個結果。
    function loadNext(limit = PAGE_SIZE) {
      loading ??= loadPage(limit).finally(() => { loading = null; });
      return loading;
    }

    async function loadPage(limit) {
      const order = shown;
      observer.disconnect();
      try {
        const page = await api(`${API}/albums/${album.id}/photos?limit=${limit}&offset=${nextOffset}`);
        if (!isLive(id)) return;
        // 期間整個重讀過：這一頁接不上了，捲動位置需要時再重新載入。
        if (order !== shown) { setTimeout(() => { if (isLive(id) && more.isConnected && !reachedEnd) { observer.unobserve(more); observer.observe(more); } }); return; }
        const known = new Set(photos.map((photo) => photo.id));
        photos = [...photos, ...page.items.filter((photo) => !known.has(photo.id))];
        total = page.total;
        nextOffset += page.items.length;
        reachedEnd = !page.items.length;
        draw();
      } catch (error) {
        if (!isLive(id) || order !== shown) return;
        toast(formatError(error), "error");
        more.textContent = "載入失敗，再試一次";
        content.append(more);
      }
    }

    async function readVideoInfo() {
      const order = (videoInfoRequests += 1);
      const info = await api(`${API}/video-upload`);
      if (order !== videoInfoRequests) return; // 換過網路：只採用最後一次問到的
      videoInfo = info;
      if (isLive(id)) frame.querySelectorAll("[data-upload]").forEach((node) => { node.textContent = uploadLabel(); });
    }

    async function uploadFiles(picked) {
      const target = album;
      // 先前不能傳影片的連線，可能剛開了 Tailscale：再問一次，不用重新進相簿。
      if (videoInfo?.available && !videoInfo.allowed && picked.some(isVideoFile)) await readVideoInfo().catch(() => {});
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
      const chosen = photos.filter((photo) => selected.has(photo.id));
      const hasVideo = chosen.some(isVideo);
      const unit = hasVideo ? "個" : "張";
      if (!ids.length || !confirm(`確定刪除 ${detailText(chosen)}？此動作無法復原。`)) return;
      let deleted = 0;
      try {
        await h.track(async () => {
          for (let start = 0; start < ids.length; start += MAX_PAGE) {
            const batch = ids.slice(start, start + MAX_PAGE);
            deleted += (await api(`${API}/photos/delete`, { method: "POST", body: { ids: batch } })).deleted;
            dropPhotos(batch);
          }
        });
        const gone = ids.length - deleted;
        toast(`已刪除 ${countText(deleted, hasVideo)}${gone ? `，另外 ${gone} ${unit}先前已被刪除` : ""}`);
      } catch (error) {
        toast(deleted ? `已刪除 ${deleted} ${unit}，其餘還沒確認刪除：${formatError(error)}` : formatError(error), "error");
      }
      // 部分成功也要重讀，畫面才會和伺服器一致。
      albumCache = null;
      if (!isLive(id)) return;
      draw();
      await reload();
    }

    // 檢視器裡的「刪除」：只刪目前這一張；回傳 true 代表已刪除，檢視器隨之關閉。
    // release 在確認之後才呼叫：播放中的影片要先放掉，伺服器才刪得掉檔案。
    async function removeOne(photo, release) {
      if (!confirm(`確定刪除這${isVideo(photo) ? "支影片" : "張照片"}？此動作無法復原。`)) return false;
      release();
      try {
        await h.track(() => api(`${API}/photos/delete`, { method: "POST", body: { ids: [photo.id] } }));
      } catch (error) { toast(formatError(error), "error"); return false; }
      toast(isVideo(photo) ? "已刪除 1 支影片" : "已刪除 1 張照片");
      albumCache = null;
      dropPhotos([photo.id]);
      if (isLive(id)) { draw(); reload(); }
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
      if (version === null) { toast("照片還沒載入完成，請稍後再試", "error"); return; }
      const seen = version;
      // 還有沒載入的就不知道裡面有沒有影片，一律說「項目」。
      const mixed = total > photos.length || photos.some(isVideo);
      if (!confirm(`確定刪除相簿「${album.name}」與裡面的 ${countText(total, mixed)}？此動作無法復原。`)) return;
      try {
        // 伺服器會核對內容版本：確認之後才有人傳進來的照片，不會跟著被刪掉。
        await h.track(() => api(`${API}/albums/${album.id}?expected_version=${encodeURIComponent(seen)}`, { method: "DELETE" }));
        albumCache = null;
        toast("相簿已刪除");
        if (isLive(id)) showAlbums();
      } catch (error) {
        toast(formatError(error), "error");
        // 內容不同時重讀，畫面顯示最新內容，讓使用者看過再決定。
        if (error?.code === "album_changed") await reload();
      }
    }

    onUploadChange = (albumId, finished) => {
      if (!isLive(id) || albumId !== album.id) return;
      syncUploading();
      if (finished) reload();
    };
    syncUploading();
    readVideoInfo().catch(() => { /* 讀不到就先只收照片 */ });
    await reload();
  }

  await showAlbums();
}
