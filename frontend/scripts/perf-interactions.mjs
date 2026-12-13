// 互動效能檢查：每個互動從操作到畫面有反應要在 90 ms 內。
//
//   cd frontend && npm run perf
//
// 前端建置到 node_modules/.cache/perf-dist（不動正式服務使用的 dist），API 與圖片由本腳本
// 在本機以假資料提供，因此量到的是前端處理與繪製時間，不含真實網路與後端。
// 選項（環境變數）：ROUNDS=3（每個寬度重複次數）、CPU=4（CPU 降速倍率）、ONLY=日常照片庫（只印名稱含此字的項目）。
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { build } from "vite";

const LIMIT = 90;
const ROUNDS = Number(process.env.ROUNDS || 3);
const CPU = Number(process.env.CPU || 1);
const root = resolve(fileURLToPath(import.meta.url), "../..");
const outDir = join(root, "node_modules/.cache/perf-dist");
const VIEWPORTS = [
  { name: "390", width: 390, height: 844 },
  { name: "1280", width: 1280, height: 800 },
];
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".jpg": "image/jpeg", ".webm": "video/webm" };
const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);

// ───────────── 假資料 ─────────────
let db;
let serial = 0;
const images = {};

const media = (id) => ({ id, original_name: `${id}.jpg`, url: `/mock-img/view.jpg?${id}`, view_url: `/mock-img/view.jpg?${id}`, card_url: `/mock-img/card.jpg?${id}`, thumb_url: `/mock-img/thumb.jpg?${id}` });
const photo = (id, index) => ({ ...media(id), taken_date: `2026-${String(11 - Math.floor(index / 40)).padStart(2, "0")}-${String(28 - (Math.floor(index / 8) % 5)).padStart(2, "0")}` });
const range = (count, make) => Array.from({ length: count }, (_, index) => make(index));
const video = (id, index) => ({ ...photo(id, index), kind: "video", size_bytes: 5_000_000, duration_ms: 42_000, video_codec: "h264", play_url: `/mock-img/video.webm?${id}` });

function seed() {
  db = {
    // 四個年份、兩種性質，依日期新到舊（和後端排序一致）。
    works: range(49, (i) => { const month = `${2025 - Math.floor(i / 13)}-${String(12 - (i % 13 % 12)).padStart(2, "0")}`; return { id: `w${i}`, date: `${month}-01`, month, day: 0, name: `活動後台工作人員_${i}`, type: i % 2 ? "志工" : "工作", income: "1200", hours: "3.5", notes: "" }; }).sort((a, b) => b.date.localeCompare(a.date)),
    todos: range(30, (i) => ({ id: `t${i}`, date: now, time: null, title: `待辦事項 ${i}`, location: "", completed: i >= 24 })),
    goals: range(10, (i) => ({ id: `g${i}`, title: `目標 ${i}`, category: "學習", description: "每週完成閱讀進度", target_value: "1", due_date: "2026-12-31", status: i < 6 ? "active" : "completed", progress_percent: i < 6 ? 30 : 100, completed_at: i < 6 ? null : `${now}T10:00:00`, progress_logs: [] })),
    portfolio: range(4, (i) => ({ id: `p${i}`, date: `2026-0${9 - i}-01`, project: `作品 ${i}`, category: "活動攝影", content: "多張照片", media: range(32, (j) => media(`p${i}m${j}`)) })),
    albums: range(5, (i) => ({ id: `a${i}`, name: `相簿 ${i}` })),
    photos: Object.fromEntries(range(5, (i) => [`a${i}`, range(i === 0 ? 150 : 12, (j) => (i === 1 && j % 2 ? video : photo)(`a${i}p${j}`, j))])),
  };
}

const album = (row) => ({ ...row, photo_count: db.photos[row.id].length, covers: db.photos[row.id].slice(0, 6) });

function list(rows, query) {
  const term = query.get("search");
  const status = query.get("status");
  let all = rows;
  if (status) all = all.filter((row) => row.status === status);
  if (term) all = all.filter((row) => JSON.stringify([row.name, row.type, row.notes, row.project, row.category, row.content]).includes(term));
  if (query.get("date_from")) all = all.filter((row) => row.date >= query.get("date_from") && row.date <= query.get("date_to"));
  if (!query.has("limit")) return all;
  const offset = Number(query.get("offset") || 0);
  const sum = (field) => all.reduce((total, row) => total + Number(row[field] || 0), 0);
  return { items: all.slice(offset, offset + Number(query.get("limit"))), total: all.length, income: String(sum("income")), work_minutes: sum("hours") * 60 };
}

function api(method, path, query, body, received) {
  if (path === "/health") return { service: "Flowfolio", version: "perf" };
  if (path.endsWith("/dashboard")) {
    const date = query.get("selected_date");
    return { income: 1000, work_minutes: 600, active_goals: 6, completion_rate: 0, date, daily: [{ kind: "todo", id: "d", title: `安排 ${date}`, time: null, location: "", completed: false }], recent: [] };
  }
  if (path.endsWith("/analytics/summary")) return range(6, (i) => ({ month: `2026-0${i + 4}`, income: String(1000 * (i + 1)), work_minutes: 600, practice_seconds: 0 }));
  const gallery = path.match(/\/gallery\/(.*)$/)?.[1];
  if (gallery !== undefined) {
    const [kind, id, sub] = gallery.split("/");
    if (kind === "video-upload") return { available: true, allowed: true, max_bytes: 2 * 1024 ** 3 };
    if (kind === "video-uploads") {
      if (method === "PUT") return { received: Number(query.get("offset")) + received };
      const added = video(`new${(serial += 1)}`, 0);
      db.photos[db.uploadAlbum].unshift(added);
      return { added: [added], skipped: 0, album: album(db.albums.find((item) => item.id === db.uploadAlbum)) };
    }
    if (sub === "video-uploads") { db.uploadAlbum = id; return { upload_id: "u1", chunk_size: 1024 * 1024, received: 0 }; }
    if (kind === "photos") {
      for (const key of Object.keys(db.photos)) db.photos[key] = db.photos[key].filter((row) => !body.ids.includes(row.id));
      return { deleted: body.ids.length };
    }
    if (!id && method === "GET") return db.albums.map(album);
    if (!id) { const row = { id: `a${(serial += 1) + 10}`, name: body.name }; db.albums.push(row); db.photos[row.id] = []; return album(row); }
    const row = db.albums.find((item) => item.id === id);
    if (sub === "photos" && method === "GET") { const offset = Number(query.get("offset")); return { items: db.photos[id].slice(offset, offset + Number(query.get("limit"))), total: db.photos[id].length }; }
    if (sub === "photos") { const added = photo(`new${(serial += 1)}`, 0); db.photos[id].unshift(added); return { added: [added], album: album(row) }; }
    if (method === "PATCH") { row.name = body.name; return album(row); }
    db.albums = db.albums.filter((item) => item !== row);
    return null;
  }
  const [, resource, id, sub] = path.match(/\/api\/v1\/(\w+)(?:\/([^/]+))?(?:\/(\w+))?$/) || [];
  const rows = db[resource];
  if (!rows) return [];
  if (method === "GET") return id ? rows.find((item) => item.id === id) : list(rows, query);
  if (method === "DELETE") { db[resource] = rows.filter((row) => row.id !== id); return null; }
  if (method === "POST" && !id) {
    const row = { id: `n${(serial += 1)}`, completed: false, status: "active", progress_percent: 0, target_value: "1", progress_logs: [], media: [], notes: "", ...body };
    rows.unshift(row);
    return row;
  }
  const row = rows.find((item) => item.id === id);
  if (sub === "media") { const added = [media(`m${(serial += 1)}`)]; row.media = [...row.media, ...added]; return { id: row.id, added, skipped: 0 }; }
  if (sub === "progress") { row.status = body.current_value === "0" ? "active" : "completed"; row.progress_percent = row.status === "active" ? 0 : 100; row.completed_at = now; } else Object.assign(row, body);
  return row;
}

async function serve(request, response) {
  const url = new URL(request.url, "http://local");
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (url.pathname.startsWith("/api/") || url.pathname === "/health") {
    const isJson = request.headers["content-type"]?.includes("application/json");
    const raw = Buffer.concat(chunks);
    const result = api(request.method, url.pathname, url.searchParams, isJson && raw.length ? JSON.parse(raw) : {}, raw.length);
    if (result === null) { response.writeHead(204).end(); return; }
    response.writeHead(request.method === "POST" ? 201 : 200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(result));
    return;
  }
  const file = url.pathname === "/" ? "/index.html" : url.pathname;
  try {
    const content = images[file] || (await readFile(join(outDir, file)));
    response.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream", "cache-control": file === "/index.html" ? "no-cache" : "max-age=31536000" }).end(content);
  } catch {
    response.writeHead(404).end();
  }
}

// 和正式縮圖同尺寸（160／800／1600 px），加雜訊讓解碼時間接近真實照片。
async function makeImages(browser) {
  const page = await browser.newPage();
  for (const [name, width] of [["thumb", 160], ["card", 800], ["view", 1600]]) {
    const data = await page.evaluate((size) => {
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = Math.round(size * 0.75);
      const context = canvas.getContext("2d");
      const pixels = context.createImageData(canvas.width, canvas.height);
      for (let i = 0; i < pixels.data.length; i += 4) {
        const x = (i / 4) % canvas.width;
        pixels.data.set([(x / size) * 200 + Math.random() * 40, 120 + Math.random() * 40, 160 + Math.random() * 40, 255], i);
      }
      context.putImageData(pixels, 0, 0);
      return canvas.toDataURL("image/jpeg", 0.8).split(",")[1];
    }, width);
    images[`/mock-img/${name}.jpg`] = Buffer.from(data, "base64");
  }
  // 播放器用的短片（測試用的 Chromium 不含 H.264，改用瀏覽器自己錄的 WebM）。
  const clip = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 360;
    const context = canvas.getContext("2d");
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: "video/webm" });
    const parts = [];
    recorder.ondataavailable = (event) => parts.push(event.data);
    recorder.start();
    for (let frame = 0; frame < 30; frame += 1) {
      context.fillStyle = `hsl(${frame * 12} 50% 50%)`;
      context.fillRect(0, 0, 640, 360);
      await new Promise((next) => setTimeout(next, 33));
    }
    await new Promise((stopped) => { recorder.onstop = stopped; recorder.stop(); });
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
    let binary = "";
    for (const value of bytes) binary += String.fromCharCode(value);
    return btoa(binary);
  });
  images["/mock-img/video.webm"] = Buffer.from(clip, "base64");
  await page.close();
}

// ───────────── 量測 ─────────────
// 起點是瀏覽器收到的操作事件，終點是條件成立的那一格畫面繪製完成。
// response＝畫面第一個看得到的反應（判定用）；done＝內容全部到位。
function install() {
  window.confirm = () => true;
  window.prompt = () => window.__prompt;
  window.__arm = (done, response) => {
    const check = (source) => new Function(`const $ = (s) => document.querySelector(s); const $$ = (s) => [...document.querySelectorAll(s)]; const shown = (i) => i && i.complete && i.naturalWidth > 0; return Boolean(${source});`);
    const isDone = check(done);
    const isResponse = check(response || done);
    window.__result = new Promise((resolve) => {
      const types = ["click", "keydown", "change", "input", "touchend"];
      let start;
      let first;
      const painted = (task) => setTimeout(() => task(performance.now() - start), 0);
      const tick = () => {
        const finished = isDone();
        if (first === undefined && (finished || isResponse())) { first = null; painted((time) => { first = time; }); }
        if (finished) painted((time) => resolve({ response: first ?? time, done: time }));
        else if (performance.now() - start > 8000) resolve({ response: first ?? 8000, done: 8000, timeout: true });
        else requestAnimationFrame(tick);
      };
      const onEvent = (event) => {
        if (start !== undefined) return;
        start = event.timeStamp;
        types.forEach((type) => window.removeEventListener(type, onEvent, true));
        requestAnimationFrame(tick);
      };
      types.forEach((type) => window.addEventListener(type, onEvent, true));
    });
  };
}

const results = new Map();

async function scenario(page, viewport, origin) {
  const mobile = viewport.width <= 1023;
  const settle = async () => { await page.waitForLoadState("networkidle"); await page.waitForTimeout(250); };
  const measure = async (name, action, done, response) => {
    await page.evaluate(([a, b]) => window.__arm(a, b), [done, response]);
    await action();
    const result = await page.evaluate(() => window.__result);
    const key = `${name}|${viewport.name}`;
    results.set(key, [...(results.get(key) || []), result]);
    await settle();
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  const click = (locator) => () => locator.click();
  const fill = (selector, value) => () => page.locator(selector).fill(value);
  const has = (selector, text) => `$$(${JSON.stringify(selector)}).some((n) => n.textContent.includes(${JSON.stringify(text)}))`;

  await page.goto(`${origin}/#/dashboard`);
  await page.waitForSelector(".stat-card");
  await page.waitForTimeout(900);
  await settle();

  if (mobile) {
    const moved = "$('.sidebar').getBoundingClientRect().right > 1";
    const open = "$('.sidebar').getBoundingClientRect().left > -1";
    const closed = "$('.sidebar').getBoundingClientRect().right < 1";
    const closing = "$('.sidebar').getBoundingClientRect().right < $('.sidebar').offsetWidth - 1";
    const toggle = page.locator(".menu-toggle");
    await measure("側邊選單：開啟", click(toggle), open, moved);
    await measure("側邊選單：按背景關閉", () => page.mouse.click(viewport.width - 10, 400), closed, closing);
    await toggle.click();
    await page.waitForTimeout(300);
    await measure("側邊選單：Esc 關閉", () => page.keyboard.press("Escape"), closed, closing);
  }

  const goto = async (label, name, ready) => {
    if (mobile) { await page.locator(".menu-toggle").click(); await page.waitForTimeout(250); }
    await measure(name, click(page.locator(`.nav-link[aria-label="${label}"]`)), `$('.topbar-title strong').textContent === ${JSON.stringify(label)} && ${ready}`, `$('.topbar-title strong').textContent === ${JSON.stringify(label)}`);
  };
  const pages = [
    ["工作紀錄", "$('.work-group')"], ["作品集", "$('.portfolio-album')"], ["日常照片庫", "$('.gallery-album')"], ["目標", "$('#page h1').textContent.startsWith('目標') && $('.task-card')"],
    ["待辦", "$('#page h1').textContent === '待辦事項' && $('.task-card')"], ["分析", "$('.bar-group')"], ["設定", "$('.health-ok')"], ["總覽", "$('.stat-card')"],
  ];
  for (const [label, ready] of pages) await goto(label, `切換頁面：${label}（第一次）`, ready);
  for (const [label, ready] of pages) await goto(label, `切換頁面：${label}（再次）`, ready);

  // 總覽
  await measure("總覽：切換查看日期", fill('[name="date"]', "2026-03-05"), has(".list-row", "2026-03-05"), has(".loading", "讀取") + " || " + has(".list-row", "2026-03-05"));
  await measure("總覽：按「今天」", click(button("今天")), has(".list-row", now), has(".loading", "讀取") + " || " + has(".list-row", now));

  // 工作紀錄
  await goto("工作紀錄", "切換頁面：工作紀錄（再次）", "$('.work-group')");
  const summaryIs = (count) => `$('.work-summary').textContent === '共 ${count} 筆'`;
  const modeIs = (label) => `$('.work-mode[aria-pressed="true"]').textContent === '${label}' && $('.work-group')`;
  await measure("工作：依性質", click(button("依性質")), modeIs("依性質"));
  await measure("工作：年份＋性質", click(button("年份＋性質")), modeIs("年份＋性質"));
  await measure("工作：依年份", click(button("依年份")), modeIs("依年份"));
  await measure("工作：打開一個年份", click(page.locator(".work-list > details > summary").nth(1)), "$$('.work-list > details')[1].open && $$('.work-list > details')[1].querySelector('.work-item')");
  await measure("工作：全部展開", click(button("全部展開")), "$$('.work-item').length === 49");
  await measure("工作：全部收合", click(button("全部收合")), "!$('.work-list details[open]')");

  const drawerOpen = "$('.category-drawer[open]') && $('.category-drawer').getBoundingClientRect().left > -1";
  const drawerClosed = "!$('.category-drawer[open]')";
  const reopen = async () => { await button("分類").click(); await page.waitForTimeout(300); };
  await measure("分類抽屜：開啟", click(button("分類")), drawerOpen, "$('.category-drawer[open]')");
  await measure("分類抽屜：按 ✕ 關閉", click(button("關閉分類")), drawerClosed);
  await reopen();
  await measure("分類抽屜：按背景關閉", () => page.mouse.click(viewport.width - 10, 400), drawerClosed);
  await reopen();
  await measure("分類抽屜：Esc 關閉", () => page.keyboard.press("Escape"), drawerClosed);
  await reopen();
  await measure("分類抽屜：選性質", click(page.locator(".drawer-item", { hasText: "志工" })), `${drawerClosed} && !$('.work-picked').hidden && ${summaryIs(24)}`);
  await measure("工作：取消分類", click(page.locator(".work-picked")), `$('.work-picked').hidden && ${summaryIs(49)}`);
  await measure("工作：搜尋", fill('.works-toolbar [name="search"]', "工作人員_7"), summaryIs(1));
  await measure("工作：清除搜尋", fill('.works-toolbar [name="search"]', ""), summaryIs(49));

  await measure("工作：展開新增表單", click(button("＋ 新增工作")), "$('#work-form')");
  await measure("工作：收起表單", click(button("收起表單")), "!$('#work-form')");
  await button("＋ 新增工作").click();
  await page.locator('[name="name"]').fill("效能新增工作");
  await measure("工作：新增", click(button("新增工作")), has(".work-info strong", "效能新增工作"));
  const row = page.locator(".work-item:visible").first();
  const more = row.getByRole("button", { name: /^編輯或刪除/ });
  await measure("工作：打開 ⋯ 選單", click(more), "$('.work-row-menu:not([hidden])')");
  await measure("工作：按「編輯」", click(row.getByRole("button", { name: "編輯", exact: true })), "$$('#work-form button').some((b) => b.textContent === '儲存修改')");
  await measure("工作：取消編輯", click(button("取消編輯")), "!$('#work-form')");
  if (await row.getByRole("button", { name: "編輯", exact: true }).isHidden()) await more.click();
  await row.getByRole("button", { name: "編輯", exact: true }).click();
  await page.locator('#work-form [name="name"]').fill("效能修改工作");
  await measure("工作：儲存修改", click(button("儲存修改")), has(".work-info strong", "效能修改工作"));
  const edited = page.locator(".work-item", { hasText: "效能修改工作" });
  await edited.getByRole("button", { name: /^編輯或刪除/ }).click();
  await measure("工作：刪除", click(edited.getByRole("button", { name: "刪除", exact: true })), `!${has(".work-info strong", "效能修改工作")}`);

  // 待辦、目標：同一套橫卡版面
  for (const kind of [
    { label: "待辦", heading: "待辦事項", add: "＋ 新增待辦", submit: "新增待辦", save: "儲存修改", form: "#todo-form", done: null },
    { label: "目標", heading: "目標紀錄與回報", add: "＋ 新增目標", submit: "建立目標", save: "儲存目標", form: "#goal-form", done: "標記已達成" },
  ]) {
    const { label } = kind;
    const added = `效能新增${label}`;
    const changed = `效能修改${label}`;
    const card = (text) => page.locator(".task-card", { hasText: text }).first();
    const sheetButton = (name) => page.locator(".task-sheet").getByRole("button", { name, exact: true });
    const sheetOpen = "$('.task-sheet').open";
    const stillActive = (text) => has(".task-card:not(.is-done) .task-title", text);
    await goto(label, `切換頁面：${label}（再次）`, `$('#page h1').textContent === '${kind.heading}' && $('.task-card')`);
    await measure(`${label}：展開新增表單`, click(button(kind.add)), `$('${kind.form}')`);
    await page.locator(`${kind.form} [name="title"]`).fill(added);
    await measure(`${label}：新增`, click(button(kind.submit)), has(".task-title", added));
    await measure(`${label}：打開內容`, click(card(added).locator(".task-open")), sheetOpen);
    await measure(`${label}：按背景關閉內容`, () => page.mouse.click(viewport.width / 2, 20), "!$('.task-sheet').open");
    await card(added).locator(".task-open").click();
    await measure(`${label}：按「編輯」`, click(sheetButton("編輯")), `$$('${kind.form} button').some((b) => b.textContent === '${kind.save}')`);
    await page.locator(`${kind.form} [name="title"]`).fill(changed);
    await measure(`${label}：儲存修改`, click(button(kind.save)), has(".task-title", changed));
    if (kind.done) {
      await card(changed).locator(".task-open").click();
      await measure(`${label}：標記已達成`, click(sheetButton(kind.done)), `!${stillActive(changed)}`);
    } else {
      await measure(`${label}：勾選完成`, click(card(changed).getByRole("checkbox")), `!${stillActive(changed)}`);
    }
    await measure(`${label}：展開已完成`, click(page.locator(".task-finished > summary")), has(".task-card.is-done .task-title", changed));
    await card(changed).locator(".task-open").click();
    await measure(`${label}：刪除`, click(sheetButton("刪除")), `!${has(".task-title", changed)}`);
    const term = `${label === "待辦" ? "事項" : "目標"} 1`;
    await measure(`${label}：搜尋`, fill('[name="search"]', term), `$$('.task-title').length && $$('.task-title').every((n) => n.textContent.includes('${term}'))`);
  }

  // 作品集：相簿格 → 照片方格 → 共用的全螢幕檢視器
  await goto("作品集", "切換頁面：作品集（再次）", "$('.portfolio-album')");
  await measure("作品集：進入作品", click(page.locator(".portfolio-album").first()), "$$('.gallery-photo img').slice(0, 9).every(shown) && $('.portfolio-detail .gallery-grid')", "$('.portfolio-detail')");
  await viewerSteps("作品集檢視器", page.locator(".portfolio-open").first(), 32);
  await measure("作品集檢視器：關閉", click(button("關閉")), "!$('dialog')");
  await measure("作品集：按「編輯」", click(button("編輯")), "$$('#portfolio-form button').some((b) => b.textContent === '儲存作品資訊')");
  await measure("作品集：取消編輯", click(button("取消編輯")), "!$('#portfolio-form')");
  await button("編輯").click();
  await page.locator('#portfolio-form [name="content"]').fill("效能修改內容");
  await measure("作品集：儲存作品資訊", click(button("儲存作品資訊")), has(".portfolio-content", "效能修改內容"));
  const workChooser = page.waitForEvent("filechooser");
  await button("⬆ 上傳照片").click();
  const workPicker = await workChooser;
  const many = range(220, (i) => ({ name: `many${i}.jpg`, mimeType: "image/jpeg", buffer: images["/mock-img/card.jpg"] }));
  await measure("作品集：選 220 張出現預覽", () => workPicker.setFiles(many), "$$('.picker-tile').length === 220 && shown($('.picker-tile img'))", "$('.picker-dialog')");
  await measure("作品集：預覽勾掉一張", click(page.locator(".picker-tile").first()), "$('.picker-tile').getAttribute('aria-pressed') === 'false'");
  await measure("作品集：預覽捲到底", () => page.evaluate(() => { const grid = document.querySelector(".picker-grid"); grid.dispatchEvent(new Event("input", { bubbles: true })); grid.scrollTop = grid.scrollHeight; }), "shown($$('.picker-tile img').at(-1))");
  await measure("作品集：預覽取消", click(button("取消")), "!$('dialog')");
  const oneChooser = page.waitForEvent("filechooser");
  await button("⬆ 上傳照片").click();
  await (await oneChooser).setFiles({ name: "p.jpg", mimeType: "image/jpeg", buffer: images["/mock-img/view.jpg"] });
  await measure("作品集：上傳 1 張", click(page.getByRole("button", { name: "上傳 1 張", exact: true })), "$$('.gallery-photo').length === 33", "$('.upload-progress') || $('.portfolio-detail [role=\"status\"]')");
  // 逐張上傳：三張依序送出，全部顯示出來才算完成。
  const moreChooser = page.waitForEvent("filechooser");
  await button("⬆ 上傳照片").click();
  const morePicker = await moreChooser;
  const morePhotos = [1, 2, 3].map((n) => ({ name: `q${n}.jpg`, mimeType: "image/jpeg", buffer: images["/mock-img/view.jpg"] }));
  await morePicker.setFiles(morePhotos);
  await measure("作品集：上傳 3 張", click(page.getByRole("button", { name: "上傳 3 張", exact: true })), "$$('.gallery-photo').length === 36", "$('.upload-progress') || $('.portfolio-detail [role=\"status\"]')");
  await measure("作品集：返回相簿格", click(button("返回作品集")), "$$('.portfolio-album').length === 4");
  await measure("作品集：搜尋", fill('.page-toolbar [name="search"]', "作品 2"), "$$('.portfolio-album').length === 1");
  await page.locator('.page-toolbar [name="search"]').fill("");
  await settle();
  await measure("作品集：展開新增表單", click(button("＋ 新增作品")), "$('#portfolio-form')");
  await measure("作品集：收起表單", click(button("收起表單")), "!$('#portfolio-form')");
  await button("＋ 新增作品").click();
  await page.locator('#portfolio-form [name="project"]').fill("效能新增作品");
  await measure("作品集：新增（無圖片）", click(button("新增作品")), has(".portfolio-album strong", "效能新增作品"));
  await page.locator(".portfolio-album", { hasText: "效能新增作品" }).click();
  await settle();
  await measure("作品集：刪除", click(button("刪除")), `$('.portfolio-album') && !${has(".portfolio-album strong", "效能新增作品")}`);

  // 日常照片庫
  await goto("日常照片庫", "切換頁面：日常照片庫（再次）", "$('.gallery-album')");
  const thumbsShown = "$$('.gallery-photo img').slice(0, 9).length === 9 && $$('.gallery-photo img').slice(0, 9).every(shown)";
  await measure("日常照片庫：進入相簿", click(page.locator(".gallery-album").first()), thumbsShown, "$('.gallery-album-page')");
  await viewerSteps("日常照片庫檢視器", page.locator(".gallery-photo").first(), 60);
  await measure("日常照片庫檢視器：關閉", click(button("關閉")), "!$('dialog')");
  const on = (count) => `$$('.gallery-photo.on').length === ${count}`;
  await measure("日常照片庫：進入選取模式", click(button("選取")), "!$('.gallery-selection').hidden");
  await measure("日常照片庫：勾選一張", click(page.locator(".gallery-photo").nth(0)), on(1));
  await measure("日常照片庫：取消勾選", click(page.locator(".gallery-photo").nth(0)), on(0));
  await measure("日常照片庫：勾選整天", click(page.locator(".gallery-day-check").first()), on(8));
  await measure("日常照片庫：全選", click(page.getByRole("button", { name: /^全選/ })), on(60));
  await measure("日常照片庫：結束選取", click(button("完成")), "$('.gallery-selection').hidden && " + on(0));
  await button("選取").click();
  await page.locator(".gallery-photo").nth(0).click();
  await page.locator(".gallery-photo").nth(1).click();
  const gone = async (locator) => `!$('.gallery-photo[data-id="${await locator.getAttribute("data-id")}"]')`;
  await measure("日常照片庫：刪除選取 2 張", click(button("刪除選取")), await gone(page.locator(".gallery-photo").nth(0)), "$$('button').some((b) => b.textContent === '刪除選取' && b.disabled)");
  await button("完成").click();
  const removed = await gone(page.locator(".gallery-photo").nth(0));
  await page.locator(".gallery-photo").nth(0).click();
  await settle();
  await measure("日常照片庫檢視器：刪除", click(page.locator(".viewer-actions").getByRole("button", { name: "刪除" })), `!$('dialog') && ${removed}`, "$('dialog button.viewer-action:disabled') || !$('dialog')");
  const chooser = page.waitForEvent("filechooser");
  await button("⬆ 上傳照片／影片").click();
  const picker = await chooser;
  const files = range(3, (i) => ({ name: `u${i}.jpg`, mimeType: "image/jpeg", buffer: images["/mock-img/view.jpg"] }));
  await measure("日常照片庫：上傳 3 張", () => picker.setFiles(files), has(".toast", "已上傳 3 張"), "$('.upload-progress')");
  await measure("日常照片庫：返回相簿格", click(button("返回相簿")), "$$('.gallery-album').length >= 5");

  // 影片：第二本相簿是照片、影片交錯。
  await measure("日常照片庫：進入含影片的相簿", click(page.locator(".gallery-album").nth(1)), "$$('.gallery-duration').length === 6 && $$('.gallery-photo img').slice(0, 9).every(shown)", "$('.gallery-album-page')");
  const playerAt = (position) => `$('dialog[open] .viewer-counter')?.textContent === '${position} / 12' && !$('.viewer-stage video').hidden && $('.viewer-stage video').poster`;
  const imageAt = (position) => `$('dialog[open] .viewer-counter')?.textContent === '${position} / 12' && !$('.viewer-stage img').hidden && shown($('.viewer-stage img'))`;
  await measure("影片檢視器：從照片牆開啟影片", click(page.locator(".gallery-photo").nth(1)), playerAt(2));
  await measure("影片檢視器：影片切到照片", click(button("下一張")), imageAt(3));
  await measure("影片檢視器：照片切到影片", click(button("下一張")), playerAt(4));
  await measure("影片檢視器：影片切到影片（點縮圖）", click(page.locator(".viewer-thumb").nth(5)), playerAt(6));
  await measure("影片檢視器：關閉", click(button("關閉")), "!$('dialog')");
  const videoChooser = page.waitForEvent("filechooser");
  await button("⬆ 上傳照片／影片").click();
  const videoPicker = await videoChooser;
  await measure("日常照片庫：上傳 1 支影片", () => videoPicker.setFiles({ name: "v.mp4", mimeType: "video/mp4", buffer: Buffer.alloc(3 * 1024 * 1024, 1) }), has(".toast", "已上傳 1 支影片"), "$('.upload-progress')");
  await measure("日常照片庫：影片相簿返回相簿格", click(button("返回相簿")), "$$('.gallery-album').length >= 5");
  await page.evaluate(() => { window.__prompt = "效能相簿"; });
  await measure("日常照片庫：新增相簿", click(button("＋ 新增相簿").first()), "$('.gallery-crumb h2')?.textContent === '效能相簿' && $('.gallery-content .empty-state')", "$('.gallery-album-page')");
  await page.evaluate(() => { window.__prompt = "改名後"; });
  await measure("日常照片庫：重新命名相簿", click(button("重新命名")), "$('.gallery-crumb h2').textContent === '改名後'", "$$('button').some((b) => b.textContent === '重新命名' && b.disabled)");
  await measure("日常照片庫：刪除相簿", click(button("刪除相簿")), "$('.gallery-albums') && !$$('.gallery-album strong').some((n) => n.textContent === '改名後')", "$$('button').some((b) => b.textContent === '刪除相簿' && b.disabled)");

  async function viewerSteps(label, opener, count) {
    const at = (position) => `$('dialog[open] .viewer-counter')?.textContent === '${position} / ${count}'`;
    const image = "shown($('.viewer-stage img'))";
    const full = "shown($('.viewer-stage img')) && !$('.viewer-stage img').dataset.loading";
    const step = (name, action, position) => measure(`${label}：${name}`, action, `${at(position)} && ${full}`, `${at(position)} && ${image}`);
    await step("開啟", click(opener), 1);
    await step("下一張（按鈕）", click(button("下一張")), 2);
    await step("上一張（按鈕）", click(button("上一張")), 1);
    await step("下一張（方向鍵）", () => page.keyboard.press("ArrowRight"), 2);
    await step("左滑到下一張", () => page.evaluate(() => {
      const stage = document.querySelector(".viewer-stage");
      const at = (x) => [new Touch({ identifier: 1, target: stage, clientX: x, clientY: 300 })];
      stage.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: at(300), changedTouches: at(300) }));
      stage.dispatchEvent(new TouchEvent("touchend", { bubbles: true, touches: [], changedTouches: at(100) }));
    }), 3);
    await step("點縮圖跳到第 21 張", click(page.locator(".viewer-thumb").nth(20)), 21);
  }
}

// ───────────── 執行 ─────────────
await build({ root, logLevel: "warn", build: { outDir, emptyOutDir: true } });
const server = createServer(serve);
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
await makeImages(browser);
try {
  for (const viewport of VIEWPORTS) {
    for (let round = 0; round < ROUNDS; round += 1) {
      seed();
      const context = await browser.newContext({ viewport, locale: "zh-TW", timezoneId: "Asia/Taipei", hasTouch: false });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      await page.addInitScript(install);
      if (CPU > 1) await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: CPU });
      await scenario(page, viewport, origin).catch(async (error) => {
        const shot = join(root, "node_modules/.cache/perf-failure.png");
        await page.screenshot({ path: shot });
        console.log(`失敗畫面：${shot}，位置 ${page.url()}`);
        console.log([...results].filter(([, runs]) => runs.some((r) => r.timeout)).map(([key]) => `逾時：${key}`).join("\n"));
        throw error;
      });
      await context.close();
      console.log(`完成 ${viewport.name}px 第 ${round + 1} 輪`);
    }
  }
} finally {
  await browser.close();
  server.close();
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const names = [...new Set([...results.keys()].map((key) => key.split("|")[0]))].filter((name) => name.includes(process.env.ONLY || ""));
const summarize = (name, width) => {
  const runs = results.get(`${name}|${width}`);
  if (!runs) return null;
  return { response: Math.round(median(runs.map((r) => r.response))), worst: Math.round(Math.max(...runs.map((r) => r.response))), done: Math.round(median(runs.map((r) => r.done))), timeout: runs.some((r) => r.timeout) };
};
const cell = (value) => (value ? `${value.response}（最大 ${value.worst}）／${value.done}${value.timeout ? " 逾時" : ""}${value.response > LIMIT ? " ✗" : ""}` : "—");
const lines = [`單位 ms，格式：反應中位數（最大）／完成中位數。CPU 降速 ${CPU} 倍，每寬度 ${ROUNDS} 輪。`, "", "| 互動 | 390px | 1280px |", "|---|---|---|"];
const slow = [];
for (const name of names) {
  const row = VIEWPORTS.map((viewport) => summarize(name, viewport.name));
  lines.push(`| ${name} | ${row.map(cell).join(" | ")} |`);
  row.forEach((value, i) => { if (value && (value.response > LIMIT || value.timeout)) slow.push(`${name}（${VIEWPORTS[i].name}px）${value.response} ms`); });
}
lines.push("", slow.length ? `超過 ${LIMIT} ms：\n- ${slow.join("\n- ")}` : `所有互動的反應中位數都在 ${LIMIT} ms 內。`);
const report = join(root, "node_modules/.cache/perf-report.md");
await mkdir(join(root, "node_modules/.cache"), { recursive: true });
await writeFile(report, lines.join("\n"));
console.log(lines.join("\n"));
console.log(`\n報告：${report}`);
process.exitCode = slow.length ? 1 : 0;
