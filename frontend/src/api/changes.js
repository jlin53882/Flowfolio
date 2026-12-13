// 「先改畫面」用的資料變更：每個函式回傳 (key, data, result) => data，不修改原物件。
// result 是伺服器回應；送出前呼叫時是 undefined，用畫面端推得的內容代替。

function parse(key) {
  const url = new URL(key, "http://local");
  return { resource: url.pathname.split("/")[3], params: url.searchParams };
}

function totals(data, removed, added) {
  if (!("work_minutes" in data)) return {};
  const diff = (field) => Number(added?.[field] || 0) - Number(removed?.[field] || 0);
  return { income: String(Number(data.income) + diff("income")), work_minutes: data.work_minutes + diff("work_minutes") };
}

function without(data, found) {
  return { ...data, ...totals(data, found), items: data.items.filter((item) => item !== found), total: data.total - 1 };
}

// 清單的排序方式與後端一致；回傳 true 代表 a 應排在 b 前面。
const BEFORE = {
  works: (a, b) => a.date >= b.date,
  todos: (a, b) => a.date > b.date || (a.date === b.date && (a.time || "") <= (b.time || "")),
  goals: () => true,
  portfolio: (a, b) => a.date >= b.date,
};

function belongs(resource, params, item) {
  if (resource === "goals") return !params.get("status") || params.get("status") === item.status;
  const term = (params.get("search") || "").toLowerCase();
  const fields = resource === "works" ? [item.name, item.type, item.notes] : [item.project, item.category, item.content];
  if (term && !fields.some((value) => String(value || "").toLowerCase().includes(term))) return false;
  const from = params.get("date_from");
  const to = params.get("date_to");
  return !(from && item.date < from) && !(to && item.date > to);
}

function insert(resource, data, item) {
  let index = data.items.findIndex((other) => BEFORE[resource](item, other));
  // 排在已載入範圍之後、但後面還有未載入的頁時，只更新筆數。
  if (index < 0) index = data.items.length >= data.total ? data.items.length : -1;
  const items = [...data.items];
  if (index >= 0) items.splice(index, 0, item);
  return { ...data, ...totals(data, null, item), items, total: data.total + 1 };
}

export function addItem(resource, draft) {
  return (key, data, result) => {
    const item = result || draft;
    const target = parse(key);
    if (target.resource === "dashboard") {
      if (resource !== "todos" || target.params.get("selected_date") !== item.date) return data;
      if (data.daily.some((row) => row.id === item.id)) return data;
      return { ...data, daily: [...data.daily, { ...item, kind: "todo" }] };
    }
    if (target.resource !== resource || !belongs(resource, target.params, item)) return data;
    if (data.items.some((other) => other.id === item.id)) return data;
    return insert(resource, data, item);
  };
}

export function updateItem(resource, id, fields) {
  return (key, data, result) => {
    const next = result || fields;
    const target = parse(key);
    if (target.resource === "dashboard") {
      return { ...data, daily: data.daily.map((row) => (row.id === id ? { ...row, ...next } : row)) };
    }
    const found = target.resource === resource && data.items.find((item) => item.id === id);
    if (!found) return data;
    const merged = { ...found, ...next };
    return { ...data, ...totals(data, found, merged), items: data.items.map((item) => (item === found ? merged : item)) };
  };
}

/** 把剛上傳的圖片接到作品後面；只動圖片，不碰上傳期間可能已被修改的其他欄位。 */
export function addMedia(id, added) {
  return (key, data) => {
    if (parse(key).resource !== "portfolio") return data;
    return { ...data, items: data.items.map((item) => {
      if (item.id !== id) return item;
      const known = new Set((item.media || []).map((media) => media.id));
      return { ...item, media: [...(item.media || []), ...added.filter((media) => !known.has(media.id))] };
    }) };
  };
}

export function removeItem(resource, id) {
  return (key, data) => {
    const target = parse(key);
    if (target.resource === "dashboard") return { ...data, daily: data.daily.filter((row) => row.id !== id) };
    const found = target.resource === resource && data.items.find((item) => item.id === id);
    return found ? without(data, found) : data;
  };
}

/** 目標改變達成狀態時，要在「進行中」與「已達成」兩份清單間搬移。 */
export function moveGoal(goal, completed) {
  const draft = { ...goal, status: completed ? "completed" : "active", progress_percent: completed ? 100 : 0, completed_at: completed ? new Date().toISOString() : null };
  return (key, data, result) => {
    const moved = result || draft;
    const target = parse(key);
    if (target.resource === "dashboard") {
      return { ...data, daily: data.daily.map((row) => (row.id === goal.id ? { ...row, ...moved } : row)) };
    }
    if (target.resource !== "goals") return data;
    const found = data.items.find((item) => item.id === goal.id);
    if (belongs("goals", target.params, moved)) {
      if (!found) return insert("goals", data, moved);
      return { ...data, items: data.items.map((item) => (item === found ? moved : item)) };
    }
    return found ? without(data, found) : data;
  };
}
