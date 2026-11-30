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

export function downloadUrl(path) {
  return path;
}

