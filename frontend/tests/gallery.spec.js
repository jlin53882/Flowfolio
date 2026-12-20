import { expect, test } from "@playwright/test";

const svg = (color) => `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" fill="${color}"/></svg>`;

function photo(id, date, name = `${id}.png`) {
  const base = `/api/v1/gallery/photos/${id}/file`;
  return { id, album_id: "a1", original_name: name, mime_type: "image/png", size_bytes: 10, taken_date: date, url: base, thumb_url: `${base}?variant=thumb`, card_url: `${base}?variant=card`, view_url: `${base}?variant=view` };
}

// 有狀態的假伺服器：相簿、照片、新增、上傳與刪除都會真的改變回應。
async function mockGallery(page, { photos = [], albums } = {}) {
  const state = {
    albums: albums || [{ id: "a1", name: "日常", created_at: "2020-01-01T00:00:00" }],
    photos: [...photos],
    uploads: 0,
    inFlight: 0,
    maxInFlight: 0,
    uploadFiles: [],
    abortNext: 0,
    rejectName: "",
  };
  const albumRow = (album) => {
    const rows = album.id === "a1" ? state.photos : [];
    return { ...album, photo_count: rows.length, covers: rows.slice(0, 6) };
  };
  await page.route("**/api/v1/gallery/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/v1/gallery", "");
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path.endsWith("/file")) return route.fulfill({ status: 200, contentType: "image/svg+xml", body: svg("#0f766e") });
    if (path === "/albums" && request.method() === "GET") return json(state.albums.map(albumRow));
    if (path === "/albums" && request.method() === "POST") {
      const album = { id: `new-${state.albums.length}`, name: request.postDataJSON().name, created_at: "2026-01-01T00:00:00" };
      state.albums.push(album);
      return json(albumRow(album), 201);
    }
    const listing = path.match(/^\/albums\/([^/]+)\/photos$/);
    if (listing && request.method() === "GET") {
      const rows = listing[1] === "a1" ? state.photos : [];
      const offset = Number(url.searchParams.get("offset") || 0);
      return json({ items: rows.slice(offset, offset + Number(url.searchParams.get("limit"))), total: rows.length });
    }
    if (listing && request.method() === "POST") {
      const body = request.postData() || "";
      const names = [...body.matchAll(/filename="([^"]+)"/g)].map((match) => match[1]);
      state.uploadFiles.push(names);
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      await new Promise((resolve) => setTimeout(resolve, state.delay || 120));
      state.inFlight -= 1;
      if (state.abortNext > 0) { state.abortNext -= 1; return route.abort("connectionreset"); }
      if (state.rejectName && names.includes(state.rejectName)) return json({ error: { message: "圖片內容無法驗證", code: "invalid_media" } }, 422);
      if (state.gone) return json({ error: { message: "找不到相簿", code: "album_not_found" } }, 404);
      if (state.existing?.some((name) => names.includes(name))) return json({ added: [], skipped: 1, album: albumRow(state.albums[0]) }, 201);
      state.uploads += 1;
      state.photos.unshift(photo(`up-${state.uploads}`, "2020-12-31", names[0] || "新上傳.png"));
      return json({ added: [state.photos[0]], album: albumRow(state.albums[0]) }, 201);
    }
    if (path === "/photos/delete") {
      const ids = request.postDataJSON().ids;
      state.photos = state.photos.filter((row) => !ids.includes(row.id));
      return json({ deleted: ids.length });
    }
    const one = path.match(/^\/albums\/([^/]+)$/);
    if (one && request.method() === "DELETE") {
      state.albums = state.albums.filter((row) => row.id !== one[1]);
      return route.fulfill({ status: 204 });
    }
    return json([]);
  });
  await page.route(/\/api\/v1\/(dashboard|works|todos|goals|portfolio|analytics)/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
  await page.route("**/health", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ service: "Flowfolio", version: "test" }) }));
  return state;
}

const sample = [
  photo("p1", "2020-10-12"),
  photo("p2", "2020-10-12"),
  photo("p3", "2020-10-11"),
];

test("側欄有照片庫，相簿格顯示名稱與張數", async ({ page }) => {
  await mockGallery(page, { photos: sample });
  await page.goto("/#/dashboard");
  await page.locator(".sidebar-nav").getByRole("link", { name: "日常照片庫" }).click();
  await expect(page.locator("#page h1")).toHaveText("日常照片庫");
  const album = page.getByRole("button", { name: /開啟相簿「日常」/ });
  await expect(album).toContainText("3 個項目");
  await expect(album.locator("img")).toHaveCount(3);
  await expect(page.locator(".gallery-summary")).toHaveText("共 1 個相簿、3 個項目");
});

test("沒有相簿時顯示空狀態並可新增相簿，新增後直接進入該相簿", async ({ page }) => {
  await mockGallery(page, { albums: [] });
  await page.goto("/#/gallery");
  await expect(page.getByText("還沒有相簿")).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept("旅行"));
  await page.getByRole("button", { name: "＋ 新增相簿" }).first().click();
  await expect(page.locator(".gallery-crumb h2")).toHaveText("旅行");
  await expect(page.getByText("這個相簿還沒有照片")).toBeVisible();
});

test("點進相簿依拍攝日期分組，可返回相簿格", async ({ page }) => {
  await mockGallery(page, { photos: sample });
  await page.goto("/#/gallery");
  await page.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  await expect(page.locator(".gallery-crumb h2")).toHaveText("日常");
  await expect(page.locator(".gallery-day span")).toHaveText(["2020年10月12日 週一", "2020年10月11日 週日"]);
  await expect(page.locator(".gallery-grid").first().locator(".gallery-photo")).toHaveCount(2);
  await page.getByRole("button", { name: "返回相簿" }).click();
  await expect(page.getByRole("button", { name: /開啟相簿「日常」/ })).toBeVisible();
});

test("點照片開啟大圖，可用方向鍵切換", async ({ page }) => {
  await mockGallery(page, { photos: sample });
  await page.goto("/#/gallery");
  await page.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  await page.locator(".gallery-photo").first().click();
  await expect(page.locator(".image-dialog")).toBeVisible();
  await expect(page.locator(".viewer-counter")).toHaveText("1 / 3");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".viewer-counter")).toHaveText("2 / 3");
});

test("上傳照片後立刻出現在相簿裡", async ({ page }) => {
  const state = await mockGallery(page, { photos: sample });
  await page.goto("/#/gallery");
  await page.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).click();
  await (await chooser).setFiles({ name: "新上傳.png", mimeType: "image/png", buffer: Buffer.from("png") });
  await expect(page.locator(".toast", { hasText: "已上傳 1 張照片" })).toBeVisible();
  await expect(page.locator(".gallery-photo")).toHaveCount(4);
  await expect(page.locator(".gallery-day span").first()).toHaveText("2020年12月31日 週四");
  expect(state.uploads).toBe(1);
});

const pngs = (count, prefix = "批次") => Array.from({ length: count }, (_, index) => ({ name: `${prefix}${index + 1}.png`, mimeType: "image/png", buffer: Buffer.from("png") }));

async function openAlbumAndUpload(page, files) {
  await page.goto("/#/gallery");
  await page.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).click();
  await (await chooser).setFiles(files);
}

test("多張照片一張一個請求、同時最多 3 條連線上傳", async ({ page }) => {
  const state = await mockGallery(page, { photos: sample });
  await openAlbumAndUpload(page, pngs(7));
  await expect(page.locator(".toast", { hasText: "已上傳 7 張照片" })).toBeVisible();
  expect(state.uploads).toBe(7);
  expect(state.uploadFiles.every((names) => names.length === 1)).toBe(true);
  expect(state.maxInFlight).toBe(3);
  await expect(page.locator(".gallery-photo")).toHaveCount(10);
});

test("連線中斷會自動重試，照片不會漏", async ({ page }) => {
  const state = await mockGallery(page, { photos: sample });
  state.abortNext = 2;
  await openAlbumAndUpload(page, pngs(2));
  await expect(page.locator(".toast", { hasText: "已上傳 2 張照片" })).toBeVisible({ timeout: 15000 });
  expect(state.uploads).toBe(2);
  expect(state.uploadFiles.length).toBe(4);
});

test("有一張被伺服器拒絕就跳過它，其餘照傳並說明原因", async ({ page }) => {
  const state = await mockGallery(page, { photos: sample });
  state.rejectName = "批次4.png";
  await openAlbumAndUpload(page, pngs(9));
  await expect(page.locator(".toast.error", { hasText: "已上傳 8 張，1 張沒有成功（批次4.png：圖片內容無法驗證）" })).toBeVisible();
  expect(state.uploads).toBe(8);
  await expect(page.locator(".gallery-photo")).toHaveCount(11);
});

test("整批性的錯誤就不再開始新的", async ({ page }) => {
  const state = await mockGallery(page, { photos: sample });
  state.gone = true;
  await openAlbumAndUpload(page, pngs(9));
  await expect(page.locator(".toast.error", { hasText: "照片沒有上傳成功：找不到相簿" })).toBeVisible();
  expect(state.uploadFiles.length).toBeLessThan(9);
});

test("相簿裡已經有的照片另外說明", async ({ page }) => {
  const state = await mockGallery(page, { photos: sample });
  state.existing = ["批次1.png", "批次2.png"];
  await openAlbumAndUpload(page, pngs(5));
  await expect(page.locator(".toast", { hasText: "已上傳 3 張照片，2 張相簿裡已經有了" })).toBeVisible();
});

test("上傳中顯示張數、速度和剩餘時間，並保持螢幕不鎖", async ({ page }) => {
  await page.addInitScript(() => {
    window.wake = { requested: 0, released: 0 };
    Object.defineProperty(navigator, "wakeLock", { value: { request: async () => {
      window.wake.requested += 1;
      return { addEventListener() {}, release: async () => { window.wake.released += 1; } };
    } } });
  });
  const state = await mockGallery(page, { photos: sample });
  state.delay = 1200;
  await openAlbumAndUpload(page, pngs(9));
  await expect(page.locator(".upload-detail")).toHaveText(/已完成 \d+／9 張・[\d.]+ (KB|MB)\/s・約剩 /);
  await expect(page.locator(".toast", { hasText: "已上傳 9 張照片" })).toBeVisible();
  await expect(page.locator(".upload-progress")).toHaveCount(0);
  expect(await page.evaluate(() => window.wake)).toEqual({ requested: 1, released: 1 });
});

test("混入格式不符的檔案時，其他照片照傳", async ({ page }) => {
  const state = await mockGallery(page, { photos: sample });
  const note = { name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("hello") };
  await openAlbumAndUpload(page, [...pngs(2), note]);
  await expect(page.locator(".toast.error", { hasText: "已上傳 2 張，1 張沒有成功（note.txt：不是 JPG、PNG、WebP 或 HEIC" })).toBeVisible();
  expect(state.uploads).toBe(2);
});

test("超過 8 MB 的照片照常上傳", async ({ page }) => {
  const state = await mockGallery(page, { photos: sample });
  await openAlbumAndUpload(page, [{ name: "大.png", mimeType: "image/png", buffer: Buffer.alloc(9 * 1024 * 1024) }]);
  await expect(page.locator(".toast", { hasText: "已上傳 1 張照片" })).toBeVisible();
  expect(state.uploads).toBe(1);
});

test("格式不符的檔案在送出前就被擋下", async ({ page }) => {
  const state = await mockGallery(page, { photos: sample });
  await page.goto("/#/gallery");
  await page.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).click();
  await (await chooser).setFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await expect(page.locator(".toast.error", { hasText: "不是 JPG、PNG、WebP 或 HEIC" })).toBeVisible();
  expect(state.uploads).toBe(0);
  await expect(page.locator(".gallery-photo")).toHaveCount(3);
});

test("選取模式可整天全選並刪除，取消確認則不刪", async ({ page }) => {
  await mockGallery(page, { photos: sample });
  await page.goto("/#/gallery");
  await page.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  await page.getByRole("button", { name: "選取", exact: true }).click();
  await expect(page.locator(".gallery-selection")).toContainText("已選 0 張");
  // 選取模式下點照片是勾選，不會開大圖。
  await page.locator(".gallery-photo").nth(2).click();
  await expect(page.locator(".image-dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "選取2020年10月12日 週一的全部項目" }).click();
  await expect(page.locator(".gallery-selection")).toContainText("已選 3 張");

  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "刪除選取" }).click();
  await expect(page.locator(".gallery-photo")).toHaveCount(3);

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "刪除選取" }).click();
  await expect(page.locator(".toast", { hasText: "已刪除 3 張照片" })).toBeVisible();
  await expect(page.getByText("這個相簿還沒有照片")).toBeVisible();
});

test("刪除相簿會先確認，成功後回到相簿格", async ({ page }) => {
  await mockGallery(page, { photos: sample });
  await page.goto("/#/gallery");
  await page.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain("3 張照片");
    dialog.accept();
  });
  await page.getByRole("button", { name: "刪除相簿" }).click();
  await expect(page.getByText("還沒有相簿")).toBeVisible();
});

test("手機版相簿兩欄、照片三欄且不水平溢位", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockGallery(page, { photos: sample });
  await page.goto("/#/gallery");
  const columns = (selector) => page.locator(selector).first().evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length);
  expect(await columns(".gallery-albums")).toBe(2);
  await page.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  expect(await columns(".gallery-grid")).toBe(3);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
});

test("大圖檢視器是全螢幕黑底，標題顯示拍攝日期，可在檢視器刪除目前這張", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockGallery(page, { photos: sample });
  await page.goto("/#/gallery");
  await page.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  await page.locator(".gallery-photo").first().click();
  const dialog = page.locator(".image-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".viewer-title-text")).toHaveText("2020年10月12日");
  const box = await dialog.boundingBox();
  expect(box).toMatchObject({ x: 0, y: 0, width: 390, height: 844 });
  await expect(dialog).toHaveCSS("background-color", "rgb(0, 0, 0)");

  page.once("dialog", (confirmDialog) => confirmDialog.accept());
  await dialog.getByRole("button", { name: "刪除" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".gallery-photo")).toHaveCount(2);
  await expect(page.locator(".toast", { hasText: "已刪除 1 張照片" })).toBeVisible();
});

test("檢視器可左右滑動切換，返回鈕關閉", async ({ page, browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 }, locale: "zh-TW" });
  const touchPage = await context.newPage();
  await mockGallery(touchPage, { photos: sample });
  await touchPage.goto("/#/gallery");
  await touchPage.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  await touchPage.locator(".gallery-photo").first().click();
  await expect(touchPage.locator(".viewer-counter")).toHaveText("1 / 3");
  await touchPage.locator(".viewer-stage").evaluate((node) => {
    const fire = (type, x) => node.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === "touchend" ? [] : [new Touch({ identifier: 1, target: node, clientX: x, clientY: 300 })], changedTouches: [new Touch({ identifier: 1, target: node, clientX: x, clientY: 300 })] }));
    fire("touchstart", 300);
    fire("touchend", 100);
  });
  await expect(touchPage.locator(".viewer-counter")).toHaveText("2 / 3");
  await touchPage.getByRole("button", { name: "關閉", exact: true }).click();
  await expect(touchPage.locator(".image-dialog")).toHaveCount(0);
  await context.close();
});

test("直式照片不會把相簿封面撐出框外", async ({ page }) => {
  await mockGallery(page, { photos: Array.from({ length: 6 }, (_, index) => photo(`tall${index}`, "2026-05-01")) });
  await page.route("**/api/v1/gallery/photos/*/file**", (route) => route.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="160"><rect width="90" height="160" fill="#0f766e"/></svg>' }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/gallery");
  await expect(page.locator(".gallery-cover img")).toHaveCount(6);
  await expect.poll(() => page.locator(".gallery-cover img").evaluateAll((images) => images.every((image) => image.naturalHeight > 0))).toBe(true);
  const outside = await page.locator(".gallery-cover").evaluate((cover) => {
    const box = cover.getBoundingClientRect();
    return [...cover.querySelectorAll("img")].filter((image) => image.getBoundingClientRect().bottom > box.bottom + 1).length;
  });
  expect(outside).toBe(0);
});
