// 照片庫和作品集共用同一套上傳流程：同一組情境兩邊各跑一次，進度文字和結束訊息要一致。
import { expect, test } from "@playwright/test";

const image = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3C/svg%3E";
const names = (count) => Array.from({ length: count }, (_, index) => `批次${index + 1}.png`);
const png = (name) => ({ name, mimeType: "image/png", buffer: Buffer.from(name) });
const unsupported = { name: "p.gif", mimeType: "image/gif", buffer: Buffer.from("x") }; // 不支援的格式

const picture = (name, index) => ({ id: `m${index}`, original_name: name, taken_date: "2020-12-31", url: image, thumb_url: image, card_url: image, view_url: image });

// 兩邊只差回應的形狀；拒絕、斷線、整批錯誤、重複的行為完全相同。
const TARGETS = [
  {
    label: "照片庫", noun: "相簿", parallel: 3, hash: "#/gallery", open: /開啟相簿「日常」/,
    api: (path, state) => {
      const album = () => ({ id: "a1", name: "日常", photo_count: state.stored.length, covers: state.stored.slice(0, 6) });
      if (path === "/api/v1/gallery/albums") return { list: [album()] };
      if (path === "/api/v1/gallery/albums/a1/photos") return { list: { items: state.stored, total: state.stored.length }, saved: (skipped) => ({ added: [], skipped, album: album() }) };
      return null;
    },
  },
  {
    label: "作品集", noun: "作品", parallel: 1, hash: "#/portfolio", open: /開啟作品「日常」/,
    api: (path, state) => {
      const work = () => ({ id: "w1", date: "2026-11-01", project: "日常", category: "測試", content: "", media: state.stored });
      if (path === "/api/v1/portfolio") return { list: { items: [work()], total: 1 } };
      if (path === "/api/v1/portfolio/w1/media") return { saved: (skipped) => ({ id: "w1", added: skipped ? [] : state.stored.slice(-1), skipped }) };
      return null;
    },
  },
];

async function mockServer(page, target) {
  const state = { stored: [], requests: [], inFlight: 0, maxInFlight: 0, delay: 80, abortNext: 0, reject: {}, existing: [], fail: {}, hold: null };
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const found = target.api(new URL(request.url()).pathname, state);
    // 總覽要回正確的形狀：上傳完成後會把結果套進所有已讀過的資料。
    const fallback = request.url().includes("/dashboard") ? { daily: [], recent: [] } : [];
    if (request.method() !== "POST" || !found?.saved) return json(found?.list ?? fallback);
    const name = request.postData()?.match(/filename="([^"]+)"/)?.[1] ?? "";
    state.requests.push(name);
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    await (state.hold || new Promise((resolve) => setTimeout(resolve, state.delay)));
    state.inFlight -= 1;
    if (state.abortNext > 0) { state.abortNext -= 1; return route.abort("connectionreset"); }
    if (state.reject[name]) return json({ error: { message: "圖片內容無法驗證", code: "invalid_media" } }, state.reject[name]);
    if (state.fail[name]) return json({ error: { message: "伺服器故障", code: "failed" } }, state.fail[name]);
    if (state.existing.includes(name)) return json(found.saved(1), 201);
    state.stored.push(picture(name, state.stored.length));
    return json(found.saved(0), 201);
  });
  await page.route("**/health", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ service: "Flowfolio", version: "test" }) }));
  return state;
}

async function openAndUpload(page, target, files) {
  await page.goto(`/${target.hash}`);
  await page.getByRole("button", { name: target.open }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).first().click();
  await (await chooser).setFiles(files);
  // 作品集選完檔案先看預覽，按下確認才開始上傳。
  if (target.parallel === 1) await page.getByRole("button", { name: /^上傳 \d+ 張$/ }).click();
}

const toastWith = (page, text) => page.locator(".toast", { hasText: text });

for (const target of TARGETS) {
  test.describe(`${target.label}上傳`, () => {
    for (const status of [413, 422]) {
      test(`中間一張回 ${status} 只跳過那一張，其餘照傳`, async ({ page }) => {
        const state = await mockServer(page, target);
        state.reject["批次3.png"] = status;
        await openAndUpload(page, target, names(5).map(png));
        await expect(toastWith(page, "已上傳 4 張，1 張沒有成功（批次3.png：圖片內容無法驗證）")).toBeVisible();
        await expect(page.locator(".gallery-photo")).toHaveCount(4);
        await expect(page.locator("#portfolio-form")).toHaveCount(0);
        expect(state.maxInFlight).toBe(target.parallel);
        const stored = state.stored.map((item) => item.original_name);
        // 作品集照送達順序排列，所以必須和選取順序相同。
        expect(target.parallel === 1 ? stored : [...stored].sort()).toEqual(["批次1.png", "批次2.png", "批次4.png", "批次5.png"]);
      });
    }

    test("連線中斷同一張重試 2 次後成功", async ({ page }) => {
      const state = await mockServer(page, target);
      state.abortNext = 2;
      await openAndUpload(page, target, names(2).map(png));
      await expect(toastWith(page, "已上傳 2 張照片")).toBeVisible({ timeout: 15000 });
      expect(state.requests).toHaveLength(4);
    });

    test("重試仍失敗就停止整批", async ({ page }) => {
      const state = await mockServer(page, target);
      state.abortNext = 99;
      await openAndUpload(page, target, names(5).map(png));
      await expect(toastWith(page, "照片沒有上傳成功：目前無法完成操作")).toBeVisible({ timeout: 15000 });
      expect(state.requests).toHaveLength(target.parallel * 3);
    });

    for (const status of [404, 500]) {
      test(`回 ${status} 停止整批並說明已上傳張數`, async ({ page }) => {
        const state = await mockServer(page, target);
        state.fail["批次3.png"] = status;
        await openAndUpload(page, target, names(9).map(png));
        await expect(toastWith(page, /已上傳 \d+ 張，其餘沒有成功：伺服器故障/)).toBeVisible();
        expect(state.requests.length).toBeLessThan(9);
        if (target.parallel === 1) expect(state.requests).toEqual(names(3));
      });
    }

    test("混入不支援格式時挑掉它，其他照傳", async ({ page }) => {
      const state = await mockServer(page, target);
      await openAndUpload(page, target, [png("批次1.png"), unsupported, png("批次2.png")]);
      await expect(toastWith(page, "已上傳 2 張，1 張沒有成功（p.gif：不是 JPG、PNG、WebP 或 HEIC 圖片")).toBeVisible();
      expect(state.requests).toEqual(expect.arrayContaining(["批次1.png", "批次2.png"]));
      expect(state.requests).toHaveLength(2);
    });

    test("收 HEIC：類型是 image/heic、空白或 octet-stream、雙副檔名都照傳", async ({ page }) => {
      const state = await mockServer(page, target);
      const file = (name, mimeType) => ({ name, mimeType, buffer: Buffer.from(name) });
      await openAndUpload(page, target, [
        file("IMG_1.HEIC", "image/heic"),
        file("IMG_4984.HEIC.heif", ""),
        file("IMG_3.heif", "application/octet-stream"),
        file("IMG_4.jpg", ""),
      ]);
      await expect(toastWith(page, "已上傳 4 張")).toBeVisible();
      expect(state.requests).toHaveLength(4);
    });

    test("空白類型但副檔名不是圖片時挑掉", async ({ page }) => {
      const state = await mockServer(page, target);
      await openAndUpload(page, target, [png("批次1.png"), { name: "photo.heic.exe", mimeType: "", buffer: Buffer.from("x") }]);
      await expect(toastWith(page, "已上傳 1 張，1 張沒有成功（photo.heic.exe：")).toBeVisible();
      expect(state.requests).toHaveLength(1);
    });

    test("已經有的照片另外說明", async ({ page }) => {
      const state = await mockServer(page, target);
      state.existing = ["批次1.png", "批次2.png"];
      await openAndUpload(page, target, names(5).map(png));
      await expect(toastWith(page, `已上傳 3 張照片，2 張${target.noun}裡已經有了`)).toBeVisible();
    });

    test("全部都已經有了", async ({ page }) => {
      const state = await mockServer(page, target);
      state.existing = names(2);
      await openAndUpload(page, target, names(2).map(png));
      await expect(toastWith(page, `這 2 張${target.noun}裡都已經有了`)).toBeVisible();
    });

    test("進度列顯示名稱、張數、速度和剩餘時間，並保持螢幕不鎖", async ({ page }) => {
      await page.addInitScript(() => {
        window.wake = { requested: 0, released: 0 };
        Object.defineProperty(navigator, "wakeLock", { value: { request: async () => {
          window.wake.requested += 1;
          return { addEventListener() {}, release: async () => { window.wake.released += 1; } };
        } } });
      });
      const state = await mockServer(page, target);
      state.delay = target.parallel === 1 ? 500 : 1200;
      await openAndUpload(page, target, names(9).map(png));
      await expect(page.locator(".upload-title strong")).toHaveText("日常（9 張）");
      await expect(page.locator(".upload-detail")).toHaveText(/^已完成 \d+／9 張・[\d.]+ (KB|MB)\/s・約剩 /);
      await expect(toastWith(page, "已上傳 9 張照片")).toBeVisible({ timeout: 15000 });
      await expect(page.locator(".upload-progress")).toHaveCount(0);
      expect(await page.evaluate(() => window.wake)).toEqual({ requested: 1, released: 1 });
    });

    test("上傳中按鈕停用、封面和內頁顯示提示，切換頁面回來仍正確", async ({ page }) => {
      const state = await mockServer(page, target);
      let release;
      state.hold = new Promise((resolve) => { release = resolve; });
      await openAndUpload(page, target, [png("批次1.png")]);
      const notice = page.locator("#page").getByText("圖片上傳中…");
      const uploadButtons = page.getByRole("button", { name: "⬆ 上傳照片" });
      await expect(notice).toBeVisible();
      await expect(uploadButtons.first()).toBeDisabled();
      await page.evaluate(() => { location.hash = "#/todos"; });
      await expect(page.getByRole("button", { name: "新增待辦" })).toBeVisible();
      await page.evaluate((hash) => { location.hash = hash; }, target.hash);
      await expect(page.locator(".upload-badge")).toHaveText("圖片上傳中…");
      await page.getByRole("button", { name: target.open }).click();
      await expect(notice).toBeVisible();
      await expect(uploadButtons.first()).toBeDisabled();
      release();
      await expect(toastWith(page, "已上傳 1 張照片")).toBeVisible();
      await expect(page.locator(".gallery-photo")).toHaveCount(1);
      await expect(notice).toBeHidden();
      await expect(uploadButtons.first()).toBeEnabled();
    });
  });
}

test("新增作品混入不支援格式：照樣建立作品並上傳合格的圖片", async ({ page }) => {
  const state = await mockServer(page, TARGETS[1]);
  const created = [];
  await page.route("**/api/v1/portfolio", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    created.push(route.request().postDataJSON());
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "w1", date: "2026-11-01", project: "混合", category: "未分類", content: "", media: [] }) });
  });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: "＋ 新增作品" }).click();
  await page.locator('[name="project"]').fill("混合");
  await page.locator('[name="files"]').setInputFiles([png("批次1.png"), unsupported]);
  await page.getByRole("button", { name: "新增作品", exact: true }).click();
  await expect(toastWith(page, "已上傳 1 張，1 張沒有成功（p.gif：")).toBeVisible();
  expect(created).toHaveLength(1);
  expect(state.requests).toEqual(["批次1.png"]);
  await expect(page.locator(".form-error:visible")).toHaveCount(0);
});

test("作品圖片一張都沒成功（伺服器故障）時切到編輯模式", async ({ page }) => {
  const state = await mockServer(page, TARGETS[1]);
  state.fail["批次1.png"] = 500;
  await openAndUpload(page, TARGETS[1], names(3).map(png));
  await expect(page.locator(".form-error")).toContainText("作品資訊已儲存，但圖片沒有上傳成功：伺服器故障");
  await expect(page.getByRole("button", { name: "儲存作品資訊", exact: true })).toBeVisible();
  expect(state.requests).toEqual(["批次1.png"]);
});

test("失敗清單列出每一張（含尚未送出的），按關閉才消失；重選時標記", async ({ page }) => {
  const state = await mockServer(page, TARGETS[1]);
  state.fail["批次3.png"] = 500;
  await openAndUpload(page, TARGETS[1], names(5).map(png));
  const report = page.locator(".failure-report");
  await expect(report).toContainText("3 張沒有上傳成功");
  await expect(report.locator("li")).toHaveText([/批次3\.png伺服器故障/, /批次4\.png尚未送出/, /批次5\.png尚未送出/]);
  await expect(page.locator(".toast")).toHaveCount(0, { timeout: 8000 });
  await expect(report).toBeVisible();
  await report.getByRole("button", { name: "關閉" }).click();
  await expect(report).toHaveCount(0);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).first().click();
  await (await chooser).setFiles(names(5).map(png));
  await expect(page.locator(".picker-badge.bad")).toHaveCount(3);
});

test("已上傳過的照片打 ✓ 且預設不勾選，可手動加減", async ({ page }) => {
  const state = await mockServer(page, TARGETS[1]);
  state.stored.push({ ...picture("批次1.png", 0), size_bytes: Buffer.byteLength("批次1.png") });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: TARGETS[1].open }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).first().click();
  await (await chooser).setFiles([...names(3).map(png), unsupported]);
  const tiles = page.locator(".picker-tile");
  await expect(tiles).toHaveCount(4);
  await expect(tiles.nth(0)).toHaveAttribute("aria-pressed", "false");
  await expect(tiles.nth(0).locator(".picker-badge.done")).toBeVisible();
  await expect(tiles.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(tiles.nth(3)).toBeDisabled();
  await expect(tiles.nth(3).locator(".picker-badge.bad")).toBeVisible();
  await tiles.nth(2).click();
  await page.getByRole("button", { name: "上傳 1 張", exact: true }).click();
  await expect(toastWith(page, "已上傳 1 張，1 張沒有成功（p.gif：")).toBeVisible();
  expect(state.requests).toEqual(["批次2.png"]);
});

test("新增作品的表單預覽可以取消勾選", async ({ page }) => {
  const state = await mockServer(page, TARGETS[1]);
  await page.route("**/api/v1/portfolio", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "w1", date: "2026-11-01", project: "新的", category: "未分類", content: "", media: [] }) });
  });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: "＋ 新增作品" }).click();
  await page.locator('[name="project"]').fill("新的");
  await page.locator('[name="files"]').setInputFiles(names(3).map(png));
  await page.locator(".picker-tile").nth(1).click();
  await page.getByRole("button", { name: "新增作品", exact: true }).click();
  await expect(toastWith(page, "已上傳 2 張照片")).toBeVisible();
  expect(state.requests).toEqual(["批次1.png", "批次3.png"]);
});

test("只重傳其中一張時，其他沒成功的仍留在清單上", async ({ page }) => {
  const state = await mockServer(page, TARGETS[1]);
  state.fail["批次1.png"] = 500;
  await openAndUpload(page, TARGETS[1], names(3).map(png));
  const rows = page.locator(".failure-report li");
  await expect(rows).toHaveCount(3);
  delete state.fail["批次1.png"];
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: "取消編輯" }).click();
  await page.getByRole("button", { name: TARGETS[1].open }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).first().click();
  await (await chooser).setFiles([png("批次1.png")]);
  await page.getByRole("button", { name: "上傳 1 張", exact: true }).click();
  await expect(rows).toHaveText([/批次2\.png/, /批次3\.png/]);
});

test("儲存失敗填回草稿時，手動勾選的照片仍維持勾選", async ({ page }) => {
  const state = await mockServer(page, TARGETS[1]);
  state.stored.push({ id: "old", original_name: "批次1.png", size_bytes: png("批次1.png").buffer.length, url: "data:," });
  await page.route("**/api/v1/portfolio/w1", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { message: "存不進去" } }) });
  });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: TARGETS[1].open }).click();
  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await page.locator('[name="project"]').fill("改名");
  await page.locator('[name="files"]').setInputFiles([png("批次1.png")]);
  const tile = page.locator(".picker-tile");
  await expect(tile).toHaveAttribute("aria-pressed", "false");
  await tile.click();
  await page.getByRole("button", { name: "儲存作品資訊", exact: true }).click();
  await expect(page.locator(".picker-tile")).toHaveAttribute("aria-pressed", "true");
  expect(state.requests).toEqual([]);
});

test("前一批失敗時，排隊中的下一批照常上傳，不會中途切到編輯模式", async ({ page }) => {
  const state = await mockServer(page, TARGETS[1]);
  const patches = [];
  await page.route("**/api/v1/portfolio/w1", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    patches.push(route);
  });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  await page.route("**/api/v1/portfolio/w1/media", async (route) => {
    calls += 1;
    if (calls > 1) return route.fallback();
    await held;
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { message: "伺服器故障" } }) });
  });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: TARGETS[1].open }).click();
  // 第一次儲存還沒回應時又存一次，兩批圖片就會排在一起。
  for (const [title, name] of [["改一", "甲.png"], ["改二", "乙.png"]]) {
    await page.getByRole("button", { name: "編輯", exact: true }).click();
    await page.locator('[name="project"]').fill(title);
    await page.locator('[name="files"]').setInputFiles([png(name)]);
    await page.getByRole("button", { name: "儲存作品資訊", exact: true }).click();
  }
  await expect.poll(() => patches.length).toBeGreaterThan(0);
  const answer = (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "w1", date: "2026-11-01", project: "改二", category: "測試", content: "", media: [] }) });
  await answer(patches[0]);
  await expect.poll(() => patches.length).toBe(2);
  await answer(patches[1]);
  await expect.poll(() => calls).toBe(1);
  release();
  await expect(toastWith(page, "已上傳 1 張照片")).toBeVisible();
  await expect(page.getByRole("button", { name: "儲存作品資訊", exact: true })).toHaveCount(0);
  expect(state.requests).toEqual(["乙.png"]);
});

test("同名同大小的另一張傳成功，不會把沒成功那張從清單拿掉", async ({ page }) => {
  const state = await mockServer(page, TARGETS[1]);
  const first = png("同名.png");
  const other = { ...first, buffer: Buffer.from(first.buffer).reverse() };
  state.fail["同名.png"] = 500;
  await openAndUpload(page, TARGETS[1], [first]);
  const rows = page.locator(".failure-report li");
  await expect(rows).toHaveCount(1);
  delete state.fail["同名.png"];
  await page.getByRole("button", { name: "取消編輯" }).click();
  await page.getByRole("button", { name: TARGETS[1].open }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).first().click();
  // 同一批再放一張會失敗的：清單出現第二列，才能確定清單已經更新過。
  state.fail["壞.png"] = 422;
  await (await chooser).setFiles([other, png("壞.png")]);
  await page.getByRole("button", { name: "上傳 2 張", exact: true }).click();
  await expect(rows).toHaveText([/同名\.png/, /壞\.png/]);
});
