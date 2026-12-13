import { api } from "./client.js";

export const PAGE_SIZE = 40;

// 讀取快取：清單的 key 是不含 limit/offset 的路徑，值是 { items, total, ... }，items 累積已載入的頁；
// 其他路徑（總覽、分析、健康檢查）直接存回應內容。
const cache = new Map();
const inflight = new Set();
// 尚未被伺服器確認的變更，顯示時疊在快取上；失敗時移除即可還原。
const pending = [];
let generation = 0;
// 每次讀取的先後順序，以及各 key 已寫入快取的是哪一次；較早送出卻較晚回來的回應不採用。
let requests = 0;
const written = new Map();
const LIST_PATH = /^\/api\/v1\/(works|todos|goals|portfolio)(\?|$)/;

function pagePath(key, offset, limit) {
  return `${key}${key.includes("?") ? "&" : "?"}limit=${limit}&offset=${offset}`;
}

// 工作紀錄要算分組合計、待辦和目標要在畫面端搜尋與分出已完成，一次讀完；作品集分頁載入。
const MAX_PAGE = 10000;
const readsAll = (key) => /^\/api\/v1\/(works|todos|goals)/.test(key);
const pageSize = (key) => (readsAll(key) ? MAX_PAGE : PAGE_SIZE);

const loadedCount = (key) => cache.get(key)?.items?.length ?? 0;

function view(key) {
  const data = cache.get(key);
  return data === undefined ? undefined : pending.reduce((result, change) => change(key, result), data);
}

async function read(key, limit) {
  if (!LIST_PATH.test(key)) return api(key);
  const data = await api(pagePath(key, 0, Math.min(limit, MAX_PAGE)));
  // 超過一次能讀的上限時接著讀完，合計與搜尋才不會漏掉後面的紀錄。
  const wanted = readsAll(key) ? Infinity : limit;
  while (data.items.length < Math.min(data.total, wanted)) {
    const page = await api(pagePath(key, data.items.length, MAX_PAGE));
    if (!page.items.length) break;
    data.items.push(...page.items);
  }
  return data;
}

/** 向伺服器讀最新內容並寫入快取；清單會一次讀回目前已載入的筆數。 */
async function refresh(key) {
  const isList = LIST_PATH.test(key);
  inflight.add(key);
  try {
    for (;;) {
      const limit = Math.max(pageSize(key), loadedCount(key));
      const started = generation;
      const order = (requests += 1);
      const data = await read(key, limit);
      // 讀取期間有寫入完成時，這份回應可能是舊的，重讀。
      if (started !== generation) continue;
      // 讀取期間又載入了更多頁時，重讀一次，避免快取比畫面短。
      if (isList && loadedCount(key) > limit) continue;
      if (order < (written.get(key) || 0)) return;
      written.set(key, order);
      cache.set(key, data);
      return;
    }
  } finally {
    inflight.delete(key);
  }
}

/**
 * 先用快取立刻呼叫 show，再向伺服器取最新內容，有變動才重畫。
 * local 為 true 時有快取就不發請求；isLive 回傳 false 代表畫面已經換掉。
 * 沒有快取又讀取失敗時丟出錯誤；有快取時改呼叫 onStale。
 */
export async function load(key, show, { local = false, isLive = () => true, onStale } = {}) {
  const cached = view(key);
  let shown;
  if (cached !== undefined) {
    shown = JSON.stringify(cached);
    show(cached);
    if (local) return;
  }
  try {
    await refresh(key);
  } catch (error) {
    if (cached === undefined) throw error;
    if (isLive()) onStale?.(error);
    return;
  }
  const latest = view(key);
  if (isLive() && JSON.stringify(latest) !== shown) show(latest);
}

/** 閒置時先把其他頁面的資料讀好，第一次切過去就能直接顯示。 */
export async function prefetch(keys) {
  for (const key of keys) {
    if (cache.has(key) || inflight.has(key)) continue;
    try { await refresh(key); } catch { /* 進入該頁時會再讀一次並顯示錯誤 */ }
  }
}

/** 接著讀下一頁，併入快取；回傳新增的項目與尚未載入的筆數。 */
export async function loadMore(key) {
  const page = await api(pagePath(key, loadedCount(key), PAGE_SIZE));
  const entry = cache.get(key);
  const known = new Set(entry.items.map((item) => item.id));
  const added = page.items.filter((item) => !known.has(item.id));
  entry.items.push(...added);
  entry.total = page.total;
  return { added, remaining: entry.total - entry.items.length };
}

/**
 * 先套用變更並呼叫 onApply 重畫，再送出請求。
 * 成功時把伺服器結果寫進快取；失敗時移除變更並丟出錯誤，由呼叫端重畫。
 */
export async function mutate(change, request, onApply) {
  pending.push(change);
  try {
    onApply();
    const result = await request();
    for (const [key, data] of cache) cache.set(key, change(key, data, result));
    return result;
  } finally {
    pending.splice(pending.indexOf(change), 1);
    generation += 1;
  }
}

/** 寫入後在背景更新總覽與分析等彙總資料。 */
export function refreshSummaries() {
  for (const key of cache.keys()) {
    if (!LIST_PATH.test(key) && key !== "/health") refresh(key).catch(() => {});
  }
}
