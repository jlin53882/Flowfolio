import { api } from "./client.js";

export const PAGE_SIZE = 40;

// 清單快取：key 是不含 limit/offset 的路徑，值是 { items, total, ... }，items 累積已載入的頁。
const cache = new Map();

function pagePath(key, offset, limit) {
  return `${key}${key.includes("?") ? "&" : "?"}limit=${limit}&offset=${offset}`;
}

/** 讀第一頁；local 為 true 時直接沿用已讀到的資料（進入／取消編輯用）。 */
export async function loadList(key, { local = false } = {}) {
  if (local && cache.has(key)) return cache.get(key);
  const page = await api(pagePath(key, 0, PAGE_SIZE));
  cache.set(key, page);
  return page;
}

/** 接著讀下一頁，併入快取並回傳新增的項目。 */
export async function loadMore(key) {
  const entry = cache.get(key);
  const page = await api(pagePath(key, entry.items.length, PAGE_SIZE));
  const known = new Set(entry.items.map((item) => item.id));
  const added = page.items.filter((item) => !known.has(item.id));
  entry.items.push(...added);
  entry.total = page.total;
  return added;
}
