// 切換頁面、回應順序顛倒、別人同時修改等情況下，畫面與送出的內容仍要正確。
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";

const image = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3C/svg%3E";
const photo = (id) => ({ id, album_id: "a1", original_name: `${id}.png`, taken_date: "2020-12-31", url: image, thumb_url: image, card_url: image, view_url: image });
const photos = (count, prefix = "p") => Array.from({ length: count }, (_, index) => photo(`${prefix}${index}`));
const body = (value, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(value) });
const toastWith = (page, text) => page.locator(".toast", { hasText: text });
const go = (page, hash) => page.evaluate((value) => { location.hash = value; }, hash);

const work = (id, fields = {}) => ({ id, date: "2026-11-01", month: "2026-11", day: 1, name: id, type: "工作", income: "100", hours: "1.6666666666666667", work_minutes: 100, notes: "", ...fields });
const todo = (id, fields = {}) => ({ id, date: "2026-11-01", time: null, title: id, location: "", completed: false, ...fields });

// rows 以資源名稱分組；patches 記錄所有寫入。
async function mockServer(page, rows = {}) {
  const state = { writes: [], hold: null, failWrites: false, listHook: null };
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const [, , , resource, id] = url.pathname.split("/");
    if (request.method() !== "GET") {
      state.writes.push({ method: request.method(), path: url.pathname, body: request.postDataJSON() });
      if (state.hold) await state.hold;
      if (state.failWrites) return route.fulfill(body({ error: { message: "儲存失敗" } }, 500));
      const found = (rows[resource] || []).find((row) => row.id === id);
      return route.fulfill(body({ ...found, ...request.postDataJSON() }));
    }
    if (resource === "dashboard") return route.fulfill(body({ daily: [], recent: [], income: "0", work_minutes: 0 }));
    if (!url.searchParams.has("limit")) return route.fulfill(body([]));
    const all = resource === "goals" ? [] : rows[resource] || [];
    const offset = Number(url.searchParams.get("offset"));
    const limit = Number(url.searchParams.get("limit"));
    return route.fulfill(body({ items: all.slice(offset, offset + limit), total: all.length, income: "0", work_minutes: 0 }));
  });
  await page.route("**/health", (route) => route.fulfill(body({ service: "flowfolio", version: "test" })));
  return state;
}


test("編輯待辦只送出有改的欄位，沒改就不送", async ({ page }) => {
  const state = await mockServer(page, { todos: [todo("買菜", { time: "08:30", location: "市場" })] });
  await page.goto("/#/todos");
  const open = async () => {
    await page.locator(".task-open").click();
    await page.getByRole("button", { name: "編輯", exact: true }).click();
  };
  await open();
  await page.getByRole("button", { name: "儲存修改" }).click();
  await expect(toastWith(page, "沒有需要儲存的變更")).toBeVisible();
  await expect(page.locator("#todo-form")).toHaveCount(0);
  expect(state.writes).toHaveLength(0);
  await open();
  await page.locator('[name="location"]').fill("超市");
  await page.getByRole("button", { name: "儲存修改" }).click();
  await expect(toastWith(page, "待辦已儲存")).toBeVisible();
  expect(state.writes).toEqual([{ method: "PATCH", path: "/api/v1/todos/買菜", body: { location: "超市" } }].map((row) => ({ ...row, path: encodeURI(row.path) })));
});

test("編輯送出後換頁再回來改別筆，存失敗的草稿仍屬於原本那一筆", async ({ page }) => {
  const state = await mockServer(page, { todos: [todo("甲"), todo("乙")] });
  let release;
  state.hold = new Promise((resolve) => { release = resolve; });
  state.failWrites = true;
  await page.goto("/#/todos");
  const edit = async (title) => {
    await page.locator(".task-open", { hasText: title }).click();
    await page.getByRole("button", { name: "編輯", exact: true }).click();
  };
  await edit("甲");
  await page.locator('[name="title"]').fill("甲改過");
  await page.getByRole("button", { name: "儲存修改" }).click();
  await go(page, "#/works");
  await expect(page.getByRole("button", { name: "＋ 新增工作" })).toBeVisible();
  await go(page, "#/todos");
  await edit("乙");
  await expect(page.locator('[name="title"]')).toHaveValue("乙");
  release();
  await expect(toastWith(page, "儲存失敗")).toBeVisible();
  // 正在編輯乙，不能被甲的內容蓋掉。
  await expect(page.locator('[name="title"]')).toHaveValue("乙");
  await page.getByRole("button", { name: "填回剛才沒存成功的內容" }).click();
  await expect(page.locator('[name="title"]')).toHaveValue("甲改過");
  state.failWrites = false;
  await page.getByRole("button", { name: "儲存修改" }).click();
  await expect(toastWith(page, "待辦已儲存")).toBeVisible();
  expect(state.writes.map((row) => decodeURI(row.path))).toEqual(["/api/v1/todos/甲", "/api/v1/todos/甲"]);
  expect(state.writes[1].body).toEqual({ title: "甲改過" });
});

test("換到別頁後編輯存失敗，回來時還原成編輯同一筆", async ({ page }) => {
  const state = await mockServer(page, { todos: [todo("甲")] });
  let release;
  state.hold = new Promise((resolve) => { release = resolve; });
  state.failWrites = true;
  await page.goto("/#/todos");
  await page.locator(".task-open").click();
  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await page.locator('[name="title"]').fill("甲改過");
  await page.getByRole("button", { name: "儲存修改" }).click();
  await go(page, "#/works");
  release();
  await expect(toastWith(page, "儲存失敗")).toBeVisible();
  await go(page, "#/todos");
  await expect(page.locator('[name="title"]')).toHaveValue("甲改過");
  await expect(page.getByRole("button", { name: "儲存修改" })).toBeVisible();
});

test("工作紀錄一次讀完，不分頁拼接", async ({ page }) => {
  await mockServer(page, { works: Array.from({ length: 10001 }, (_, index) => work(`工作${index}`)) });
  const reads = [];
  page.on("request", (request) => { if (request.url().includes("/api/v1/works")) reads.push(request.url()); });
  await page.goto("/#/works");
  await expect(page.locator(".work-summary")).toHaveText(/共 10,?001 筆/);
  expect(reads.filter((url) => !url.includes("offset=0"))).toEqual([]);
});

test("作品集：切走前送出的下一頁晚到，不會把別人刪掉的作品加回來", async ({ page }) => {
  const item = (index) => ({ id: `w${index}`, date: "2026-11-01", project: `作品${index}`, category: "測試", content: "", media: [] });
  const rows = { portfolio: Array.from({ length: 60 }, (_, index) => item(index)) };
  await mockServer(page, rows);
  let release;
  await page.route(/\/portfolio\?.*offset=40/, async (route) => {
    if (release) return route.fallback();
    await new Promise((resolve) => { release = resolve; });
    return route.fulfill(body({ items: rows.old.slice(40), total: 60 }));
  });
  rows.old = rows.portfolio;
  await page.goto("/#/portfolio");
  await page.locator(".load-more").scrollIntoViewIfNeeded();
  await expect.poll(() => Boolean(release)).toBe(true);
  await go(page, "#/todos");
  rows.portfolio = rows.portfolio.slice(0, 45); // 別人刪了後面 15 件
  await go(page, "#/portfolio");
  await page.waitForTimeout(200);
  release();
  await page.locator(".portfolio-album").last().scrollIntoViewIfNeeded();
  await expect(page.locator(".portfolio-album")).toHaveCount(45);
  await page.waitForTimeout(200);
  await expect(page.getByText("作品50", { exact: true })).toHaveCount(0);
});

test("較早送出的舊回應晚到，不會蓋掉新資料", async ({ page }) => {
  await mockServer(page);
  let release = () => {};
  let calls = 0;
  await page.route(/\/api\/v1\/todos\?/, async (route) => {
    calls += 1;
    const order = calls;
    if (order === 2) await new Promise((resolve) => { release = resolve; });
    await route.fulfill(body({ items: [todo(`第${order}次`)], total: 1 }));
  });
  await page.goto("/#/todos");
  await expect(page.getByText("第1次")).toBeVisible();
  for (const hash of ["#/works", "#/todos", "#/works", "#/todos"]) await go(page, hash);
  await expect(page.getByText("第3次")).toBeVisible();
  release();
  await page.waitForTimeout(200);
  await go(page, "#/works");
  await page.route(/\/api\/v1\/todos\?/, () => {}); // 不再回應，只看快取
  await go(page, "#/todos");
  await expect(page.getByText("第3次")).toBeVisible();
});

// ───────────── 照片庫 ─────────────

async function mockGallery(page, rows) {
  const state = { photos: rows, deletes: [], albumCalls: 0, photoCalls: 0, onAlbums: null, onPhotos: null };
  // 內容版本：和後端一樣，照片有增減就會不同。
  const version = () => state.photos.map((row) => row.id).join();
  const album = () => ({ id: "a1", name: "日常", photo_count: state.photos.length, covers: [] });
  await mockServer(page);
  await page.route("**/api/v1/gallery/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "DELETE") {
      const expected = url.searchParams.get("expected_version");
      state.deletes.push(expected);
      if (expected !== version()) return route.fulfill(body({ error: { code: "album_changed", message: `相簿現在有 ${state.photos.length} 張照片` } }, 409));
      return route.fulfill({ status: 204 });
    }
    if (request.method() === "POST") {
      state.photos = [photo("new"), ...state.photos];
      return route.fulfill(body({ added: [state.photos[0]], skipped: 0, album: album() }, 201));
    }
    if (url.pathname.endsWith("/albums")) {
      state.albumCalls += 1;
      const reply = [album()];
      if (await state.onAlbums?.(state.albumCalls)) return route.abort();
      return route.fulfill(body(reply));
    }
    state.photoCalls += 1;
    const offset = Number(url.searchParams.get("offset"));
    const reply = { items: state.photos.slice(offset, offset + Number(url.searchParams.get("limit"))), total: state.photos.length, version: version() };
    if (await state.onPhotos?.(offset, state.photoCalls)) return route.abort();
    return route.fulfill(body(reply));
  });
  await page.goto("/#/gallery");
  return state;
}
const openAlbum = (page) => page.getByRole("button", { name: /開啟相簿「日常」/ }).click();

test("刪除相簿時內容變了（張數相同也算）：不刪除，重讀後可再確認", async ({ page }) => {
  const state = await mockGallery(page, photos(2));
  await openAlbum(page);
  await expect(page.locator(".gallery-photo")).toHaveCount(2);
  state.photos = [photo("別人新傳的"), photo("p1")];
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "刪除相簿" }).click();
  await expect(toastWith(page, "相簿現在有 2 張照片")).toBeVisible();
  await expect(page.locator('.gallery-photo[data-id="別人新傳的"]')).toBeVisible();
  await page.getByRole("button", { name: "刪除相簿" }).click();
  await expect(toastWith(page, "相簿已刪除")).toBeVisible();
  expect(state.deletes).toEqual(["p0,p1", "別人新傳的,p1"]);
});

test("選取一整天：還沒載入的照片會先載完", async ({ page }) => {
  const state = await mockGallery(page, photos(130));
  let release;
  state.onPhotos = (offset) => (offset && !release ? new Promise((resolve) => { release = () => resolve(false); }) : null);
  await openAlbum(page);
  await page.locator(".gallery-day-check").click();
  await expect(page.getByText("已選 60 張，正在載入當天其餘照片")).toBeVisible();
  await expect(page.getByRole("button", { name: "刪除選取" })).toBeDisabled();
  await expect.poll(() => Boolean(release)).toBe(true);
  release();
  await expect(page.getByText("已選 130 張", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "刪除選取" })).toBeEnabled();
  await page.locator(".gallery-day-check").click();
  await expect(page.getByText("已選 0 張")).toBeVisible();
});

test("選取一整天時，載入途中改變主意：不會又被選回來", async ({ page }) => {
  const state = await mockGallery(page, photos(130));
  let release;
  state.onPhotos = (offset) => (offset && !release ? new Promise((resolve) => { release = () => resolve(false); }) : null);
  await openAlbum(page);
  await page.locator(".gallery-day-check").click();
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.locator(".gallery-photo").first().click();
  await expect(page.getByText("已選 59 張", { exact: true })).toBeVisible();
  release();
  await expect(page.locator(".gallery-photo")).not.toHaveCount(60);
  await page.waitForTimeout(200);
  await expect(page.getByText("已選 59 張", { exact: true })).toBeVisible();
});

test("載入較舊那天時再選較新的一天：兩天都完整選到", async ({ page }) => {
  const newer = photos(10, "n").map((row) => ({ ...row, taken_date: "2021-01-01" }));
  const state = await mockGallery(page, [...newer, ...photos(100)]);
  let release;
  state.onPhotos = (offset) => (offset && !release ? new Promise((resolve) => { release = () => resolve(false); }) : null);
  await openAlbum(page);
  await page.locator(".gallery-day-check").nth(1).click();
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.locator(".gallery-day-check").first().click();
  await expect(page.getByText("已選 60 張，正在載入當天其餘照片")).toBeVisible();
  await expect(page.getByRole("button", { name: "刪除選取" })).toBeDisabled();
  release();
  await expect(page.getByText("已選 110 張", { exact: true })).toBeVisible();
});

test("刪完已載入的照片但重讀失敗：不會誤說相簿是空的", async ({ page }) => {
  const state = await mockGallery(page, photos(130));
  let offline = true;
  state.onPhotos = (offset) => (offset ? new Promise(() => {}) : null);
  await page.route("**/photos/delete", (route) => {
    state.photos = state.photos.slice(60);
    state.onPhotos = () => offline;
    return route.fulfill(body({ deleted: 60 }));
  });
  await openAlbum(page);
  await page.getByRole("button", { name: "選取", exact: true }).click();
  await page.getByRole("button", { name: "全選已載入的 60 張" }).click();
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "刪除選取" }).click();
  await expect(toastWith(page, "已刪除 60 張照片")).toBeVisible();
  await expect(page.getByText("這個相簿還沒有照片")).toHaveCount(0);
  await expect(page.locator(".load-more")).toBeVisible();
});

test("刪除成功但重讀失敗：已刪的照片仍從畫面消失", async ({ page }) => {
  const state = await mockGallery(page, photos(3));
  await page.route("**/photos/delete", (route) => { state.onPhotos = () => true; return route.fulfill(body({ deleted: 1 })); });
  await openAlbum(page);
  await page.getByRole("button", { name: "選取", exact: true }).click();
  await page.locator(".gallery-photo").first().click();
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "刪除選取" }).click();
  await expect(toastWith(page, "已刪除 1 張照片")).toBeVisible();
  await expect(page.locator(".gallery-photo")).toHaveCount(2);
  await expect(page.getByText("已選 0 張")).toBeVisible();
});

test("分批刪除中途斷線：說明已刪張數，畫面同步", async ({ page }) => {
  const state = await mockGallery(page, photos(600));
  let calls = 0;
  await page.route("**/photos/delete", (route) => {
    calls += 1;
    if (calls > 1) return route.abort();
    const { ids } = route.request().postDataJSON();
    state.photos = state.photos.filter((row) => !ids.includes(row.id));
    return route.fulfill(body({ deleted: 498 })); // 另外 2 張別人先刪了
  });
  await openAlbum(page);
  await page.locator(".gallery-day-check").click();
  await expect(page.getByText("已選 600 張")).toBeVisible();
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "刪除選取" }).click();
  await expect(toastWith(page, "已刪除 498 張，其餘還沒確認刪除")).toBeVisible();
  await expect(page.getByText("已選 100 張")).toBeVisible();
  await expect(page.locator(".gallery-photo")).toHaveCount(100);
});

test("第一次讀取較晚失敗，不會蓋掉後來讀到的照片", async ({ page }) => {
  const state = await mockGallery(page, photos(2));
  let fail;
  state.onPhotos = (_, call) => (call === 1 ? new Promise((resolve) => { fail = () => resolve(true); }) : null);
  await openAlbum(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).click();
  await (await chooser).setFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("a") });
  await expect(page.locator(".gallery-photo")).toHaveCount(3);
  fail();
  await page.waitForTimeout(200);
  await expect(page.locator(".gallery-photo")).toHaveCount(3);
});

test("捲動載入時別人刪了照片：不會一直重複讀取，可手動重新整理", async ({ page }) => {
  const state = await mockGallery(page, photos(130));
  state.onPhotos = (offset) => { if (offset === 60) state.photos = state.photos.slice(30); };
  await openAlbum(page);
  await page.locator(".load-more").scrollIntoViewIfNeeded();
  await page.waitForTimeout(800);
  expect(state.photoCalls).toBeLessThan(6);
  const button = page.locator(".load-more");
  if (await button.count()) await button.click();
  await page.waitForTimeout(300);
  expect(state.photoCalls).toBeLessThan(8);
});

test("只載入一部分時，全選會說明範圍", async ({ page }) => {
  const state = await mockGallery(page, photos(130));
  state.onPhotos = (offset) => (offset ? new Promise(() => {}) : null);
  await openAlbum(page);
  await page.getByRole("button", { name: "選取", exact: true }).click();
  await page.getByRole("button", { name: "全選已載入的 60 張" }).click();
  await expect(page.getByText("已選 60 張")).toBeVisible();
});

test("相簿清單的舊回應晚到不會蓋掉新張數；更新失敗時上傳中標記也會消失", async ({ page }) => {
  const state = await mockGallery(page, photos(2));
  await openAlbum(page);
  let releaseOld;
  let releaseUpload;
  // 第 2 次讀清單（上傳完成前）延遲回應。
  state.onAlbums = (call) => (call === 2 ? new Promise((resolve) => { releaseOld = () => resolve(false); }) : null);
  await page.route("**/gallery/albums/a1/photos", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await new Promise((resolve) => { releaseUpload = resolve; });
    await route.fallback();
  });
  const upload = async () => {
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "⬆ 上傳照片" }).click();
    await (await chooser).setFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("a") });
    await expect(page.getByText("圖片上傳中…")).toBeVisible();
    await page.getByRole("button", { name: "返回相簿" }).click();
    await expect(page.locator(".upload-badge")).toBeVisible();
  };
  await upload();
  await expect.poll(() => Boolean(releaseOld)).toBe(true);
  releaseUpload();
  await expect(page.getByText("3 個項目", { exact: true })).toBeVisible();
  releaseOld();
  await page.waitForTimeout(200);
  await expect(page.getByText("3 個項目", { exact: true })).toBeVisible();

  await openAlbum(page);
  await upload();
  state.onAlbums = () => true;
  releaseUpload();
  await expect(toastWith(page, "無法更新")).toBeVisible();
  await expect(page.locator(".upload-badge")).toHaveCount(0);
});

test("全螢幕檢視器開著時，提示訊息顯示在最上層", async ({ page }) => {
  await mockGallery(page, photos(1));
  await page.route("**/photos/delete", (route) => route.fulfill(body({ error: { message: "刪除失敗" } }, 500)));
  await openAlbum(page);
  await page.locator(".gallery-photo").click();
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator(".viewer-actions").getByRole("button", { name: "刪除" }).click();
  const toast = toastWith(page, "刪除失敗");
  await expect(toast).toBeVisible();
  // 檢視器會讓外面的元素不接受點擊，所以用截圖比對顏色：提示是紅色，檢視器是黑底。
  const box = await toast.boundingBox();
  const shot = await page.screenshot({ clip: { x: box.x + 4, y: box.y + box.height / 2, width: 1, height: 1 } });
  const red = await page.evaluate(async (data) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const context = new OffscreenCanvas(1, 1).getContext("2d");
    context.drawImage(bitmap, 0, 0);
    return context.getImageData(0, 0, 1, 1).data[0];
  }, shot.toString("base64"));
  expect(red).toBeGreaterThan(100);
});

// ───────────── 上傳結果與備份 ─────────────

test("上傳中途停止時，訊息同時說明重複與被拒收的張數；重試後才發現已存在的另外算", async ({ page }) => {
  const item = { id: "w1", date: "2026-11-01", project: "作品", category: "測試", content: "原內容", media: [] };
  await mockServer(page, { portfolio: [item] });
  const replies = [
    body({ id: "w1", added: [photo("a")], skipped: 0 }, 201),
    body({ id: "w1", added: [], skipped: 1 }, 201),
    "abort",
    body({ id: "w1", added: [], skipped: 1 }, 201),
    body({ error: { message: "內容不符" } }, 422),
    body({ error: { message: "伺服器故障" } }, 500),
  ];
  await page.route("**/portfolio/w1/media", (route) => {
    const reply = replies.shift();
    return reply === "abort" ? route.abort() : route.fulfill(reply);
  });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: /開啟作品/ }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).first().click();
  await (await chooser).setFiles(["A", "B", "C", "D", "E", "F"].map((name) => ({ name: `${name}.png`, mimeType: "image/png", buffer: Buffer.from(name) })));
  await page.getByRole("button", { name: "上傳 6 張", exact: true }).click();
  await expect(toastWith(page, "已上傳 1 張，1 張作品裡已經有了，1 張重試後確認已在作品裡，1 張沒有成功（D.png：內容不符），其餘沒有成功：伺服器故障")).toBeVisible();
});

test("備份缺檔或另存失敗時會提醒", async ({ page }) => {
  await mockServer(page);
  await page.route("**/maintenance/backup", (route) => route.fulfill(body({ archive_name: "b.zip", missing_count: 2, copy_failed: true })));
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "建立完整備份" }).click();
  await expect(page.locator(".toast.error")).toHaveText("備份完成：b.zip，但有 2 張照片的原檔不見了，備份裡沒有，但沒有成功另存到第二個位置");
});

test("瀏覽器不支援最上層提示時，新增作品仍會上傳圖片", async ({ page }) => {
  await page.addInitScript(() => {
    delete HTMLElement.prototype.showPopover;
    const { matches } = Element.prototype;
    Element.prototype.matches = function (selector) {
      if (selector.includes("popover")) throw new SyntaxError(selector);
      return matches.call(this, selector);
    };
  });
  const item = { id: "w1", date: "2026-11-01", project: "作品", category: "測試", content: "", media: [] };
  await mockServer(page, { portfolio: [item] });
  let uploads = 0;
  await page.route("**/api/v1/portfolio", (route) => (route.request().method() === "POST" ? route.fulfill(body(item, 201)) : route.fallback()));
  await page.route("**/portfolio/w1/media", (route) => { uploads += 1; return route.fulfill(body({ id: "w1", added: [photo("a")], skipped: 0 }, 201)); });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: "＋ 新增作品" }).first().click();
  await page.locator('[name="project"]').fill("作品");
  await page.locator('[name="files"]').setInputFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("a") });
  await page.getByRole("button", { name: "新增作品", exact: true }).click();
  await expect(toastWith(page, "已上傳 1 張照片")).toBeVisible();
  expect(uploads).toBe(1);
});

test("檔案送完但伺服器一直沒有回應：逾時後重送", async ({ page }) => {
  await page.clock.install();
  // 要真的把檔案送出去，瀏覽器才會回報「已送完」，所以用一個收完不回應的伺服器。
  const silent = createServer((request) => { request.resume(); });
  await new Promise((resolve) => { silent.listen(0, "127.0.0.1", resolve); });
  await mockGallery(page, photos(1));
  let calls = 0;
  await page.route("**/gallery/albums/a1/photos", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    calls += 1;
    return calls === 1 ? route.continue({ url: `http://127.0.0.1:${silent.address().port}/` }) : route.fallback();
  });
  await openAlbum(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).click();
  await (await chooser).setFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("a") });
  await expect(page.getByText("伺服器處理中")).toBeVisible();
  await page.clock.runFor(240000);
  expect(calls).toBe(1);
  await page.clock.runFor(70000);
  await expect.poll(() => calls).toBe(2);
  silent.closeAllConnections();
  silent.close();
});
