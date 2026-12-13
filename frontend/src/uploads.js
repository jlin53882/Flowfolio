// 照片庫和作品集共用的上傳流程：挑掉不合格的、重試、跳過、計數、進度、結束訊息、上傳中狀態。
// 一張一個請求；圖片一律以原檔上傳，不在瀏覽器端壓縮或縮小。
import { upload } from "./api/client.js";

export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];
export const UPLOADING_TEXT = "圖片上傳中…";
const RETRIES = 2;
// 伺服器只拒絕那一張（尺寸、格式或內容不符）的狀態碼：跳過它，其餘照傳。
const FILE_REJECTED = [413, 422];

// 正在上傳的相簿／作品。放在模組層級，切換頁面再回來仍查得到。
const active = new Map(); // key → 正在進行的批數
export const isUploading = (key) => active.has(key);

// 送出前就能判斷的不合格檔案（和後端限制一致）。
export function splitFiles(picked) {
  const files = [];
  const invalid = [];
  picked.forEach((file) => {
    if (PHOTO_TYPES.includes(file.type)) files.push(file);
    else invalid.push({ name: file.name, reason: "不是 JPG、PNG 或 WebP 圖片（手機的 HEIC 格式需先轉成 JPG）" });
  });
  return { files, invalid };
}

export const invalidMessage = ({ name, reason }) => `「${name}」${reason}。`;

// 連線中斷才重試；伺服器已回應的錯誤重試也一樣，直接回報。
async function send(url, file, onProgress) {
  for (let attempt = 0; ; attempt += 1) {
    const data = new FormData();
    data.append("files", file);
    try {
      return { result: await upload(url, data, onProgress), retried: attempt > 0 };
    } catch (error) {
      if (error?.status || attempt >= RETRIES) throw error;
      onProgress(0);
      await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
    }
  }
}

function summarize({ done, skipped, confirmed, rejected, failure }, noun, formatError) {
  const already = skipped ? `，${skipped} 張${noun}裡已經有了` : "";
  const retried = confirmed ? `，${confirmed} 張重試後確認已在${noun}裡` : "";
  const refused = rejected.length ? `，${rejected.length} 張沒有成功（${rejected[0].name}：${rejected[0].reason}）` : "";
  const details = `${already}${retried}${refused}`;
  if (failure && !done && !details) return { kind: "error", message: `照片沒有上傳成功：${formatError(failure)}` };
  if (failure) return { kind: "error", message: `已上傳 ${done} 張${details}，其餘沒有成功：${formatError(failure)}` };
  if (refused) return { kind: "error", message: `已上傳 ${done} 張${details}` };
  if (skipped && !done && !confirmed) return { kind: undefined, message: `這 ${skipped} 張${noun}裡都已經有了` };
  return { kind: undefined, message: `已上傳 ${done} 張照片${details}` };
}

/**
 * 上傳一批照片並顯示進度與結果。
 * key 用來查詢上傳中狀態；parallel 是同時傳幾張（要保留順序時給 1）；noun 是「相簿」或「作品」。
 * onResult 收到每一張成功的回應；onChange(finished) 在開始和結束時各呼叫一次，用來重畫畫面。
 * helpers 由 main.js 提供：uploadProgress、toast、formatError、track。
 */
export async function uploadBatch({ key, url, picked, parallel, title, noun, helpers, onResult, onChange }) {
  const { uploadProgress, toast, formatError, track } = helpers;
  const { files, invalid } = splitFiles(picked);
  if (!files.length) {
    if (invalid.length) toast(invalidMessage(invalid[0]), "error");
    return { blocked: true };
  }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0) || 1;
  const sentBytes = files.map(() => 0);
  const rejected = [...invalid];
  let done = 0;
  let skipped = 0;
  let confirmed = 0;
  let finished = 0;
  let next = 0;
  let failure = null;

  active.set(key, (active.get(key) || 0) + 1);
  const progress = uploadProgress(`${title}（${files.length} 張）`, totalBytes);
  const refresh = () => progress.update(sentBytes.reduce((sum, value) => sum + value, 0) / totalBytes, `已完成 ${finished}／${files.length} 張`);
  async function worker() {
    // 整批性的錯誤（斷線、找不到、伺服器故障）就不再開始新的，已經在傳的讓它傳完。
    while (!failure && next < files.length) {
      const index = next++;
      const file = files[index];
      try {
        const { result, retried } = await send(url, file, (fraction) => { sentBytes[index] = fraction * file.size; refresh(); });
        // 重試才發現「已經有了」：可能是前一次其實傳成功，也可能本來就有，無法分辨，所以分開算。
        if (!result.skipped) done += 1;
        else if (retried) confirmed += 1;
        else skipped += 1;
        onResult?.(result);
      } catch (error) {
        if (!FILE_REJECTED.includes(error?.status)) { failure = failure || error; continue; }
        rejected.push({ name: file.name, reason: formatError(error) });
      }
      finished += 1;
      sentBytes[index] = file.size;
      refresh();
    }
  }

  try {
    await track(async () => {
      refresh();
      onChange?.(false);
      await Promise.all(Array.from({ length: Math.min(parallel, files.length) }, worker));
    });
  } finally {
    progress.close();
    if (active.get(key) > 1) active.set(key, active.get(key) - 1);
    else active.delete(key);
  }
  const outcome = { done, skipped, confirmed, rejected, failure, blocked: false };
  const { message, kind } = summarize(outcome, noun, formatError);
  toast(message, kind);
  onChange?.(true);
  return outcome;
}
