export class ApiError extends Error {
  constructor(message, status, code = "api_error") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export async function api(path, options = {}) {
  const request = { ...options, headers: { ...(options.headers || {}) } };
  if (request.body && !(request.body instanceof FormData)) {
    request.headers["Content-Type"] = "application/json";
    request.body = JSON.stringify(request.body);
  }
  const send = () => fetch(path, { ...request, cache: "no-store" });
  // index.html 預先發出的讀取只能用一次；它失敗就照常重送。
  const early = !request.method && window.__early?.[path];
  if (early) delete window.__early[path];
  const response = await (early ? early.catch(send) : send());
  if (response.status === 204) return null;
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json")
    ? await response.json()
    : await response.text();
  if (!response.ok) {
    const error = payload?.error;
    throw new ApiError(error?.message || "伺服器要求失敗", response.status, error?.code);
  }
  return payload;
}

const STALL_TIMEOUT = 60000;
// 送完後等伺服器回應的上限；正常是幾秒，同時很多人上傳時要排隊。重送也不會存成兩張。
const RESPONSE_TIMEOUT = 300000;

// fetch 沒有上傳進度事件，所以上傳用 XMLHttpRequest。
function transfer(method, path, body, { onSent, signal, headers = {}, responseTimeout }) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open(method, path);
    Object.entries(headers).forEach(([name, value]) => request.setRequestHeader(name, value));
    // 傳送途中太久沒有任何進展（例如換了網路），當成連線中斷，由呼叫端重試。
    let stalled;
    const watch = (timeout = STALL_TIMEOUT) => { clearTimeout(stalled); stalled = setTimeout(() => request.abort(), timeout); };
    request.upload.addEventListener("loadstart", () => watch());
    request.upload.addEventListener("progress", (event) => { watch(); onSent.progress(event); });
    request.upload.addEventListener("load", () => { watch(responseTimeout); onSent.load?.(); });
    request.addEventListener("loadend", () => clearTimeout(stalled));
    request.addEventListener("load", () => {
      let payload = null;
      try { payload = JSON.parse(request.responseText); } catch { /* 非 JSON 回應，依狀態碼處理 */ }
      if (request.status >= 200 && request.status < 300 && payload !== null) { resolve(payload); return; }
      const error = payload?.error;
      reject(new ApiError(error?.message || "伺服器要求失敗", request.status, error?.code));
    });
    const failed = () => reject(new Error("upload interrupted"));
    request.addEventListener("error", failed);
    request.addEventListener("abort", failed);
    signal?.addEventListener("abort", () => request.abort(), { once: true });
    request.send(body);
  });
}

/**
 * 上傳表單資料並回報傳送比例（0～1）。
 * 比例到 1 代表檔案已送出，伺服器可能還在處理。
 */
export function upload(path, body, onProgress) {
  return transfer("POST", path, body, {
    responseTimeout: RESPONSE_TIMEOUT,
    onSent: {
      progress: (event) => { if (event.lengthComputable) onProgress(event.loaded / event.total); },
      load: () => onProgress(1),
    },
  });
}

/** 送一段原始位元組並回報已送出的位元組數。 */
export function putBytes(path, blob, onBytes, signal) {
  return transfer("PUT", path, blob, {
    signal,
    headers: { "Content-Type": "application/octet-stream" },
    onSent: { progress: (event) => onBytes(event.loaded) },
  });
}

export function downloadUrl(path) {
  return path;
}

