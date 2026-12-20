// 照片庫和作品集共用的上傳流程：挑掉不合格的、重試、跳過、計數、進度、結束訊息、上傳中狀態。
// 一張一個請求；圖片一律以原檔上傳，不在瀏覽器端壓縮或縮小。
// 照片庫另外收影片：影片走分段上傳（video-upload.js），一次一支；作品集只收照片。
import { upload } from "./api/client.js";
import { isVideoFile, sendVideo } from "./video-upload.js";

export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence"];
export const PHOTO_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".hif", ".heics", ".heifs"];
// 檔案選擇器的 accept：Android 等系統不一定認得 image/heic，所以連副檔名一起列。
export const PHOTO_ACCEPT = [...PHOTO_TYPES, ...PHOTO_EXTENSIONS].join(",");
const PHOTO_EXTENSION = new RegExp(`(${PHOTO_EXTENSIONS.map((ext) => ext.replace(".", "\\.")).join("|")})$`, "i");

// 瀏覽器有時不回報類型（例如手機分享出來的 IMG_xxx.HEIC.heif）。這時看最後一個副檔名；
// 完全沒有副檔名的交給伺服器依內容判斷。伺服器永遠以檔案內容為準，這裡只是省得白傳。
export function isPhotoFile(file) {
  const type = (file.type || "").split(";", 1)[0].trim().toLowerCase();
  if (PHOTO_TYPES.includes(type)) return true;
  if (type && type !== "application/octet-stream") return false;
  return PHOTO_EXTENSION.test(file.name) || !/\.[^./\\]+$/.test(file.name);
}
export const UPLOADING_TEXT = "圖片上傳中…";
const RETRIES = 2;
// 伺服器只拒絕那一張（尺寸、格式或內容不符）的狀態碼：跳過它，其餘照傳。
const FILE_REJECTED = [413, 422];

// 正在上傳的相簿／作品。放在模組層級，切換頁面再回來仍查得到。
const active = new Map(); // key → 每個進行中批次的狀態文字
const waitingBatches = new Map(); // key → 排隊中還沒結束的批次數
export const uploadingText = (key) => active.get(key)?.at(-1) || (waitingBatches.has(key) ? UPLOADING_TEXT : undefined);
export const isUploading = (key) => active.has(key) || waitingBatches.has(key);

const queues = new Map();

// 上次沒傳成功的檔案（依相簿／作品），重新選圖時在預覽上標出來。
export const fileKey = (name, size) => `${name}/${size}`;
const lastFailed = new Map(); // key → 還沒成功的 File
export const failedBefore = (key) => lastFailed.has(key) ? new Set(lastFailed.get(key).map((file) => fileKey(file.name, file.size))) : undefined;

const COMPARE_CHUNK = 1024 * 1024;

// 要拿掉失敗紀錄時不能只看檔名和大小，否則同名的另一張傳成功就把它洗掉了：內容要逐位元組相同。
async function sameContent(a, b) {
  if (a === b) return true;
  // 後端用內容去重，改了檔名仍是同一張。
  if (a.size !== b.size) return false;
  try {
    // 影片可能有 2 GB：一次讀一段，不整支放進記憶體。
    for (let at = 0; at < a.size; at += COMPARE_CHUNK) {
      const [left, right] = await Promise.all([a, b].map(async (file) => new Uint8Array(await file.slice(at, at + COMPARE_CHUNK).arrayBuffer())));
      if (!left.every((byte, index) => byte === right[index])) return false;
    }
    return true;
  } catch {
    return false; // 讀不到就當成不同，寧可留在清單上
  }
}

// 比對要讀檔，所以同一個相簿／作品的清單更新要排隊，舊的結果才不會蓋掉新的。
const reporting = new Map();
// 照片庫可以同時跑多批。重疊期間任何一批傳成功過的內容就已經在伺服器上，
// 不管哪一批先開始、哪一批先結束，另一批的失敗都不算數。
const running = new Map(); // key → 還沒回報完的批次數
const solved = new Map(); // key → 這段期間傳成功的 File

async function alreadySolved(key, file) {
  for (const done of solved.get(key) || []) {
    if (await sameContent(done, file)) return true;
  }
  return false;
}

function updateFailures(key, title, failed, succeeded, show) {
  const next = (reporting.get(key) || Promise.resolve()).then(async () => {
    // 本批傳成功的也要先記下：同一批可能選到兩張一模一樣的照片。
    solved.set(key, [...(solved.get(key) || []), ...succeeded]);
    const still = [];
    for (const item of failed) if (!await alreadySolved(key, item.file)) still.push(item);
    const settled = [...succeeded, ...still.map((item) => item.file)];
    const resolved = new Set();
    for (const old of lastFailed.get(key) || []) {
      for (const file of settled) {
        if (await sameContent(old, file)) { resolved.add(old); break; }
      }
    }
    const left = [...(lastFailed.get(key) || []).filter((file) => !resolved.has(file)), ...still.map((item) => item.file)];
    if (left.length) lastFailed.set(key, left);
    else lastFailed.delete(key);
    show({ key, title, failed: still, resolved });
  }).catch((error) => console.error(error)).then(() => {
    const count = running.get(key) - 1;
    if (count) running.set(key, count);
    else { running.delete(key); solved.delete(key); }
    if (reporting.get(key) === next) reporting.delete(key);
  });
  reporting.set(key, next);
}

const gigabytes = (bytes) => `${Number((bytes / 1024 ** 3).toFixed(1))} GB`;

// 送出前就能判斷的不合格檔案（和後端限制一致）。
// video 有給才收影片：{ albumId, allowed（目前連線能不能傳）, maxBytes }。
export function splitFiles(picked, video) {
  const files = [];
  const invalid = [];
  const reject = (file, reason) => invalid.push({ file, name: file.name, reason, video: isVideoFile(file) });
  picked.forEach((file) => {
    if (!isVideoFile(file) && isPhotoFile(file)) files.push(file);
    else if (video && isVideoFile(file)) {
      if (!video.allowed) reject(file, "要開啟 Tailscale 才能上傳影片（照片不受影響）");
      else if (file.size > video.maxBytes) reject(file, `超過單支上限 ${gigabytes(video.maxBytes)}`);
      else files.push(file);
    } else if (video) reject(file, "不是 JPG、PNG、WebP、HEIC 圖片或 MP4、MOV 影片");
    else reject(file, "不是 JPG、PNG、WebP 或 HEIC 圖片");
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

// 「3 張照片、1 支影片」這類數量文字；只有一種時用那一種的量詞。
function amount(photos, videos) {
  if (!videos) return `${photos} 張`;
  return photos ? `${photos} 張照片、${videos} 支影片` : `${videos} 支影片`;
}

function summarize({ done, skipped, confirmed, videos, rejected, failure, cancelled, unsure }, noun, formatError) {
  const doneAll = done + videos.done;
  const skippedAll = skipped + videos.skipped;
  const uploaded = amount(done, videos.done);
  const already = skippedAll ? `，${skippedAll} ${videos.skipped ? "個" : "張"}${noun}裡已經有了` : "";
  const retried = confirmed ? `，${confirmed} 張重試後確認已在${noun}裡` : "";
  const unit = videos.done || rejected.some((item) => item.video) ? "個" : "張";
  const refused = rejected.length ? `，${rejected.length} ${unit}沒有成功（${rejected[0].name}：${rejected[0].reason}）` : "";
  const details = `${already}${retried}${refused}`;
  const stopped = failure ? `，其餘沒有成功：${formatError(failure)}` : "";
  const kind = failure || refused ? "error" : undefined;
  if (unsure) return { kind: "error", message: `「${unsure}」不確定有沒有存入，請重新整理${noun}查看${doneAll ? `；已上傳 ${uploaded}` : ""}${details}${stopped}` };
  if (cancelled) return { kind, message: `已取消影片上傳${doneAll ? `；已上傳 ${uploaded}` : ""}${details}${stopped}` };
  if (failure && !doneAll && !details) return { kind, message: `照片沒有上傳成功：${formatError(failure)}` };
  if (kind) return { kind, message: `已上傳 ${uploaded}${details}${stopped}` };
  if (skippedAll && !doneAll && !confirmed) {
    if (skippedAll === 1 && videos.skipped) return { kind, message: `這支影片${noun}裡已經有了` };
    return { kind, message: `這 ${skippedAll} ${videos.skipped ? "個" : "張"}${noun}裡都已經有了` };
  }
  return { kind, message: `已上傳 ${videos.done ? uploaded : `${done} 張照片`}${details}` };
}

/**
 * 上傳一批照片（照片庫另可含影片）並顯示進度與結果。
 * key 用來查詢上傳中狀態；parallel 是同時傳幾張照片（要保留順序時給 1）；noun 是「相簿」或「作品」。
 * onResult 收到每一個成功的回應；onChange(finished) 在開始和結束時各呼叫一次，用來重畫畫面。
 * helpers 由 main.js 提供：uploadProgress、toast、formatError、track、showFailures。video 見 splitFiles。
 */
export function uploadBatch(options) {
  // 要保留順序的上傳（作品集）同一件一次只跑一批；照片庫可同時多批，影片才不會擋住照片。
  if (options.parallel > 1) return runBatch(options);
  const previous = queues.get(options.key);
  let run;
  if (previous) {
    waitingBatches.set(options.key, (waitingBatches.get(options.key) || 0) + 1);
    run = previous.then(() => runBatch(options)).finally(() => {
      const left = waitingBatches.get(options.key) - 1;
      if (left) waitingBatches.set(options.key, left);
      else waitingBatches.delete(options.key);
    });
  }
  const current = run || runBatch(options);
  const settled = current.catch(() => {}).then(() => { if (queues.get(options.key) === settled) queues.delete(options.key); });
  queues.set(options.key, settled);
  return current;
}

async function runBatch({ key, url, picked, parallel, title, noun, helpers, onResult, onChange, video }) {
  const { uploadProgress, toast, formatError, track } = helpers;
  const { files, invalid } = splitFiles(picked, video);
  // 沒成功的每一張（不合格、伺服器拒絕、整批中斷、還沒送出）都要能在清單上看到。
  running.set(key, (running.get(key) || 0) + 1);
  const report = (failed, succeeded) => updateFailures(key, title, failed, succeeded, helpers.showFailures);
  if (!files.length) {
    if (invalid.length) toast(invalidMessage(invalid[0]), "error");
    report(invalid, []);
    return { blocked: true };
  }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0) || 1;
  const sentBytes = files.map(() => 0);
  const rejected = [...invalid];
  const interrupted = [];
  const succeeded = [];
  const unconfirmed = [];
  const photoQueue = files.map((_, index) => index).filter((index) => !isVideoFile(files[index]));
  const videoQueue = files.map((_, index) => index).filter((index) => isVideoFile(files[index]));
  const videoCount = videoQueue.length;
  const videos = { done: 0, skipped: 0 };
  const controller = new AbortController();
  let done = 0;
  let skipped = 0;
  let confirmed = 0;
  let finished = 0;
  let waiting = false;
  let cancelled = false;
  let unsure = ""; // 取消時影片可能已經存入、又問不到伺服器
  let failure = null;

  const status = videoCount ? "上傳中…" : UPLOADING_TEXT;
  active.set(key, [...(active.get(key) || []), status]);
  const label = videoCount ? amount(photoQueue.length, videoCount) : `${files.length} 張`;
  const progress = uploadProgress(`${title}（${label}）`, totalBytes);
  const refresh = () => {
    const fraction = sentBytes.reduce((sum, value) => sum + value, 0) / totalBytes;
    const note = waiting
      ? `連線中斷。網路恢復後從 ${Math.floor(fraction * 100)}% 繼續，請不要關閉這個頁面。`
      : `已完成 ${finished}／${files.length} ${videoCount ? "個" : "張"}`;
    progress.update(fraction, note, waiting);
  };
  const removeCancel = videoCount ? progress.addCancel("取消影片", () => controller.abort()) : null;
  const complete = (index) => {
    finished += 1;
    sentBytes[index] = files[index].size;
    refresh();
  };

  async function photoWorker() {
    // 整批性的錯誤（斷線、找不到、伺服器故障）就不再開始新的，已經在傳的讓它傳完。
    while (!failure && photoQueue.length) {
      const index = photoQueue.shift();
      const file = files[index];
      try {
        const { result, retried } = await send(url, file, (fraction) => { sentBytes[index] = fraction * file.size; refresh(); });
        // 重試才發現「已經有了」：可能是前一次其實傳成功，也可能本來就有，無法分辨，所以分開算。
        if (!result.skipped) done += 1;
        else if (retried) confirmed += 1;
        else skipped += 1;
        succeeded.push(file);
        onResult?.(result);
      } catch (error) {
        const item = { file, name: file.name, reason: formatError(error) };
        if (!FILE_REJECTED.includes(error?.status)) { failure = failure || error; interrupted.push(item); continue; }
        rejected.push(item);
      }
      complete(index);
    }
  }

  // 影片一次一支；某一支失敗不影響其他檔案。
  async function videoWorker() {
    while (!cancelled && videoQueue.length) {
      const index = videoQueue.shift();
      const file = files[index];
      try {
        const result = await sendVideo(video.albumId, file, {
          signal: controller.signal,
          onProgress: (fraction) => { sentBytes[index] = fraction * file.size; refresh(); },
          onWaiting: (value) => { if (waiting !== value) { waiting = value; refresh(); } },
        });
        if (result.skipped) videos.skipped += 1;
        else videos.done += 1;
        succeeded.push(file);
        onResult?.(result);
      } catch (error) {
        waiting = false;
        if (error?.cause === "unconfirmed") unsure = file.name;
        if (controller.signal.aborted) {
          if (error?.cause === "unconfirmed") unconfirmed.push({ file, name: file.name, reason: "不確定有沒有存入，請重新整理後查看", unsure: true });
          cancelled = true; files.forEach((item, at) => { if (isVideoFile(item)) sentBytes[at] = item.size; }); refresh(); break; }
        rejected.push({ file, name: file.name, reason: error?.status ? formatError(error) : "連線中斷太久", video: true });
      }
      complete(index);
    }
    removeCancel?.();
  }

  try {
    await track(async () => {
      refresh();
      onChange?.(false);
      const photoWorkers = Array.from({ length: Math.min(parallel, photoQueue.length) }, photoWorker);
      await Promise.all([...photoWorkers, videoCount ? videoWorker() : null]);
    });
  } finally {
    progress.close();
    const others = active.get(key);
    others.splice(others.indexOf(status), 1);
    if (!others.length) active.delete(key);
  }
  const unsent = photoQueue.map((index) => ({ file: files[index], name: files[index].name, reason: "尚未送出（上傳中途停止）" }));
  const outcome = { done, skipped, confirmed, videos, rejected, failure, cancelled, unsure, blocked: false };
  const { message, kind } = summarize(outcome, noun, formatError);
  toast(message, kind);
  report([...rejected, ...interrupted, ...unsent, ...unconfirmed], succeeded);
  onChange?.(true);
  return outcome;
}
