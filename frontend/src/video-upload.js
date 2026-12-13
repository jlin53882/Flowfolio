// 影片分段上傳：一段一段送，斷線就等網路恢復，從伺服器已收到的位置接著傳。
import { api, putBytes } from "./api/client.js";

const API = "/api/v1/gallery";
export const VIDEO_TYPES = ["video/mp4", "video/quicktime"];
// 有些 Android 瀏覽器不回報類型，改看副檔名；最後仍以伺服器檢查內容為準。
export const isVideoFile = (file) => VIDEO_TYPES.includes(file.type) || (!file.type && /\.(mp4|mov)$/i.test(file.name));

// 這麼久完全沒有進展才放棄。
const GIVE_UP_MS = 30 * 60 * 1000;
// 暫時性的狀況：沒有回應（斷線）、代理逾時、同時上傳太多、上傳位置要重新對齊。
const isTemporary = (error) => !error.status || [408, 429, 502, 504].includes(error.status) || error.code === "upload_offset";

// 沒有上傳進度的請求：換網路後舊連線可能一直不回應，太久就放棄這一次，由外層重試。
const REPLY_MS = 60 * 1000;
// 完成時伺服器要檢查影片並取封面，前面還有人就要排隊。
const COMPLETE_MS = 5 * 60 * 1000;

function limited(signal, milliseconds) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  setTimeout(stop, milliseconds);
  signal?.addEventListener("abort", stop, { once: true });
  return controller.signal;
}

// 等一段時間；網路恢復、切回這個頁面或取消時提早結束。
function pause(milliseconds, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("online", done);
      document.removeEventListener("visibilitychange", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    window.addEventListener("online", done);
    document.addEventListener("visibilitychange", done);
    signal.addEventListener("abort", done);
  });
}

/**
 * 上傳一支影片，回傳伺服器的結果（和照片上傳同樣是 added／skipped／album）。
 * onProgress(0～1)、onWaiting(是否在等網路)；signal 取消時丟出錯誤並清掉伺服器上的暫存。
 */
export async function sendVideo(albumId, file, { onProgress, onWaiting, signal }) {
  let advancedAt = Date.now();
  async function patiently(task) {
    for (let delay = 1000; ; delay = Math.min(delay * 2, 15000)) {
      signal.throwIfAborted();
      try {
        const result = await task();
        onWaiting(false);
        return result;
      } catch (error) {
        signal.throwIfAborted();
        if (!isTemporary(error) || Date.now() - advancedAt > GIVE_UP_MS) throw error;
        onWaiting(true);
        await pause(delay, signal);
      }
    }
  }

  const session = await patiently(() => api(`${API}/albums/${albumId}/video-uploads`, { method: "POST", body: { filename: file.name, size: file.size }, signal: limited(signal, REPLY_MS) }));
  const url = `${API}/video-uploads/${session.upload_id}`;
  let finishing = false;
  try {
    let offset = 0;
    let inSync = true;
    while (offset < file.size) {
      await patiently(async () => {
        // 上一次失敗時伺服器可能已收到一部分，以它回報的位置為準。
        if (!inSync) offset = (await api(url, { signal: limited(signal, REPLY_MS) })).received;
        inSync = false;
        if (offset < file.size) {
          const chunk = file.slice(offset, offset + session.chunk_size);
          offset = (await putBytes(`${url}?offset=${offset}`, chunk, (sent) => {
            onWaiting(false);
            onProgress((offset + sent) / file.size);
          }, signal)).received;
        }
        inSync = true;
        advancedAt = Date.now();
      });
      onProgress(offset / file.size);
    }
    finishing = true;
    // 伺服器端重複呼叫會回同樣結果，回應遺失時重送是安全的。
    return await patiently(() => api(`${url}/complete`, { method: "POST", signal: limited(signal, COMPLETE_MS) }));
  } catch (error) {
    // 完成請求已送出才取消：影片可能已經存進相簿，要問過伺服器才知道取消有沒有成功。
    if (finishing && signal.aborted) {
      try {
        await api(url, { method: "DELETE", signal: limited(null, REPLY_MS) });
      } catch (reason) {
        if (reason.code !== "upload_finishing") throw new Error("cancel unconfirmed", { cause: "unconfirmed" });
        return await api(`${url}/complete`, { method: "POST", signal: limited(null, COMPLETE_MS) })
          .catch(() => { throw new Error("cancel unconfirmed", { cause: "unconfirmed" }); });
      }
      throw error;
    }
    api(url, { method: "DELETE" }).catch(() => { /* 傳不到就等伺服器一天後自己清 */ });
    throw error;
  }
}
