// 照片庫的影片：照片牆標記、播放畫面、分段上傳（斷線接續、取消、限制）。
import { expect, test } from "@playwright/test";

const image = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3C/svg%3E";
const photo = (id, extra = {}) => ({ id, album_id: "a1", kind: "photo", original_name: `${id}.png`, size_bytes: 10, taken_date: "2020-12-31", url: `/api/v1/gallery/photos/${id}/file`, thumb_url: image, card_url: image, view_url: image, ...extra });
const video = (id, extra = {}) => photo(id, { kind: "video", original_name: `${id}.MOV`, size_bytes: 186 * 1024 * 1024, duration_ms: 42_000, video_codec: "hevc", play_url: `/api/v1/gallery/photos/${id}/file?variant=play`, ...extra });

const mp4 = (name, size = 10) => ({ name, mimeType: "video/mp4", buffer: Buffer.alloc(size, 1) });
const png = (name) => ({ name, mimeType: "image/png", buffer: Buffer.from(name) });

async function mockServer(page, { items = [], capability = {} } = {}) {
  const state = {
    items: [...items],
    capability: { available: true, allowed: true, max_bytes: 2 * 1024 ** 3, ...capability },
    chunkSize: 4,
    received: 0,
    size: 0,
    puts: [],
    statusReads: 0,
    failPuts: 0,
    holdPut: null,
    cancelled: 0,
    completes: 0,
    silentCompletes: 0,
    playMode: "hang",
  };
  const album = () => ({ id: "a1", name: "日常", photo_count: state.items.length, covers: state.items.slice(0, 6) });
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/v1/gallery", "");
    const method = request.method();
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path.endsWith("/file")) {
      if (state.playMode === "broken") return route.fulfill({ status: 200, contentType: "video/mp4", body: "not a video" });
      return new Promise(() => {}); // 不回應：播放器停在讀取中
    }
    if (path === "/video-upload") return json(state.capability);
    if (path === "/albums") return json([album()]);
    if (path === "/albums/a1/photos" && method === "GET") return json({ items: state.items, total: state.items.length });
    if (path === "/albums/a1/photos") {
      state.items.unshift(photo(`p${state.items.length}`));
      return json({ added: [state.items[0]], skipped: 0, album: album() }, 201);
    }
    if (path === "/albums/a1/video-uploads") {
      state.size = request.postDataJSON().size;
      state.received = 0;
      return json({ upload_id: "u1", chunk_size: state.chunkSize, received: 0 }, 201);
    }
    if (path === "/video-uploads/u1" && method === "GET") { state.statusReads += 1; return json({ received: state.received, size: state.size }); }
    if (path === "/video-uploads/u1" && method === "DELETE") { state.cancelled += 1; if (state.cancelReply) return state.cancelReply(route, json); return route.fulfill({ status: 204 }); }
    if (path === "/video-uploads/u1" && method === "PUT") {
      const offset = Number(url.searchParams.get("offset"));
      state.puts.push(offset);
      if (state.holdPut) await state.holdPut;
      if (offset !== state.received) return json({ error: { code: "upload_offset", message: "位置不符" } }, 409);
      // 模擬「伺服器收到了但回應沒回來」：資料記下，連線中斷。
      state.received = Math.min(state.size, offset + state.chunkSize);
      if (state.failPuts > 0 && offset > 0) { state.failPuts -= 1; return route.abort("connectionreset"); }
      return json({ received: state.received });
    }
    if (path === "/video-uploads/u1/complete") {
      state.completes += 1;
      if (state.completes <= state.silentCompletes) return new Promise(() => {});
      state.items.unshift(video(`v${state.items.length}`));
      return json({ added: [state.items[0]], skipped: 0, album: album() }, 201);
    }
    return json(url.pathname.includes("/dashboard") ? { daily: [], recent: [] } : []);
  });
  await page.route("**/health", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ service: "Flowfolio", version: "test" }) }));
  return state;
}

async function openAlbum(page) {
  await page.goto("/#/gallery");
  await page.getByRole("button", { name: /開啟相簿「日常」/ }).click();
  await expect(page.locator(".gallery-crumb h2")).toHaveText("日常");
}

async function choose(page, files, label = "⬆ 上傳照片／影片") {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: label }).first().click();
  const picker = await chooser;
  const accept = await picker.element().getAttribute("accept");
  await picker.setFiles(files);
  return accept;
}

const toastWith = (page, text) => page.locator(".toast", { hasText: text });

test("照片牆上的影片有片長標記，檢視器切到影片時換成播放器", async ({ page }) => {
  await mockServer(page, { items: [photo("p1"), video("v1"), photo("p2")] });
  await openAlbum(page);
  await expect(page.locator(".gallery-duration")).toHaveText(["▶ 0:42"]);
  await expect(page.getByRole("button", { name: /第 2 張（影片 0:42）/ })).toBeVisible();

  await page.locator(".gallery-photo").first().click();
  const stage = page.locator(".viewer-stage");
  await expect(stage.locator("img")).toBeVisible();
  await expect(stage.locator("video")).toBeHidden();
  await expect(page.locator(".viewer-actions")).toContainText("下載原圖");

  await page.keyboard.press("ArrowRight");
  await expect(stage.locator("video")).toBeVisible();
  await expect(stage.locator("img")).toBeHidden();
  await expect(stage.locator("video")).toHaveAttribute("src", /v1\/file\?variant=play$/);
  await expect(page.locator(".viewer-actions")).toContainText("下載原檔（186 MB）");
  // 焦點在播放器上時，左右鍵不換下一張。
  await stage.locator("video").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".viewer-counter")).toHaveText("2 / 3");

  await page.getByRole("button", { name: "下一張" }).click();
  await expect(stage.locator("video")).toBeHidden();
  await expect(stage.locator("video")).not.toHaveAttribute("src", /./);
});

test("播不了的影片顯示說明和下載按鈕", async ({ page }) => {
  const state = await mockServer(page, { items: [video("v1"), photo("p1")] });
  state.playMode = "broken";
  await openAlbum(page);
  await page.locator(".gallery-photo").first().click();
  await expect(page.locator(".viewer-cant")).toContainText("播不了這支影片的格式（HEVC）");
  await expect(page.locator(".viewer-cant a")).toHaveAttribute("download", "v1.MOV");
  await page.getByRole("button", { name: "下一張" }).click();
  await expect(page.locator(".viewer-cant")).toBeHidden();
});

test("照片和影片一起上傳：影片分段送，完成後出現在照片牆", async ({ page }) => {
  const state = await mockServer(page, { items: [photo("p1")] });
  await openAlbum(page);
  let release;
  state.holdPut = new Promise((resolve) => { release = resolve; });
  const accept = await choose(page, [png("a.png"), mp4("b.mp4")]);
  expect(accept).toContain("video/mp4");
  await expect(page.locator(".upload-progress strong")).toHaveText("日常（1 張照片、1 支影片）");
  await expect(page.locator("#page").getByText("上傳中…", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "取消影片" })).toBeVisible();
  release();
  await expect(toastWith(page, "已上傳 1 張照片、1 支影片")).toBeVisible();
  expect(state.puts).toEqual([0, 4, 8]);
  await expect(page.locator(".gallery-duration")).toHaveCount(1);
  await expect(page.locator(".upload-progress")).toHaveCount(0);
});

test("斷線後問伺服器收到多少，從那裡接著傳", async ({ page }) => {
  const state = await mockServer(page);
  state.failPuts = 1;
  await openAlbum(page);
  await choose(page, [mp4("b.mp4")]);
  await expect(page.locator(".upload-detail")).toContainText("連線中斷。網路恢復後從");
  await expect(toastWith(page, "已上傳 1 支影片")).toBeVisible();
  // 第二段伺服器其實收到了：接續時直接從第 8 個位元組送，不重送。
  expect(state.puts).toEqual([0, 4, 8]);
  expect(state.statusReads).toBe(1);
});

test("可以取消影片上傳，伺服器暫存一併清掉", async ({ page }) => {
  const state = await mockServer(page);
  state.holdPut = new Promise(() => {});
  await openAlbum(page);
  await choose(page, [mp4("b.mp4")]);
  await page.getByRole("button", { name: "取消影片" }).click();
  await expect(toastWith(page, "已取消影片上傳")).toBeVisible();
  await expect(page.locator(".upload-progress")).toHaveCount(0);
  expect(state.cancelled).toBe(1);
});

test("換網路後完成請求一直沒有回應：放棄這一次並重送", async ({ page }) => {
  await page.clock.install();
  const state = await mockServer(page);
  state.silentCompletes = 1;
  await openAlbum(page);
  await choose(page, [mp4("b.mp4")]);
  await expect.poll(() => state.completes).toBe(1);
  await page.clock.runFor(5 * 60 * 1000);
  await expect(page.locator(".upload-detail")).toContainText("連線中斷");
  await page.clock.runFor(2000);
  await expect(toastWith(page, "已上傳 1 支影片")).toBeVisible();
  expect(state.completes).toBe(2);
});

test("取消影片時，其他沒有成功的檔案照樣說明", async ({ page }) => {
  const state = await mockServer(page);
  state.holdPut = new Promise(() => {});
  await openAlbum(page);
  await choose(page, [png("a.png"), mp4("b.mp4"), { name: "c.heic", mimeType: "image/heic", buffer: Buffer.from("x") }]);
  await expect(page.locator(".upload-detail")).toContainText("已完成 1／2 個");
  await page.getByRole("button", { name: "取消影片" }).click();
  await expect(toastWith(page, "已取消影片上傳；已上傳 1 張，1 張沒有成功（c.heic：")).toBeVisible();
});

test("伺服器已存入才按取消：影片照實算成已上傳", async ({ page }) => {
  const state = await mockServer(page);
  state.silentCompletes = 1;
  state.cancelReply = (_route, json) => json({ error: { code: "upload_finishing", message: "影片已經傳完，不能取消" } }, 409);
  await openAlbum(page);
  await choose(page, [mp4("b.mp4")]);
  await expect.poll(() => state.completes).toBe(1);
  await page.getByRole("button", { name: "取消影片" }).click();
  await expect(toastWith(page, "已上傳 1 支影片")).toBeVisible();
  await expect(page.locator(".gallery-duration")).toHaveCount(1);
});

test("完成途中斷線時取消：無法確認就說明，不假裝已取消", async ({ page }) => {
  const state = await mockServer(page);
  state.silentCompletes = 1;
  state.cancelReply = (route) => route.abort("connectionreset");
  await openAlbum(page);
  await choose(page, [mp4("b.mp4")]);
  await expect.poll(() => state.completes).toBe(1);
  await page.getByRole("button", { name: "取消影片" }).click();
  await expect(toastWith(page, "「b.mp4」不確定有沒有存入，請重新整理相簿查看")).toBeVisible();
  await expect(toastWith(page, "已取消")).toHaveCount(0);
});

test("刪除選取時分開列出照片和影片數量", async ({ page }) => {
  await mockServer(page, { items: [photo("p1"), video("v1"), photo("p2")] });
  await openAlbum(page);
  let asked = "";
  page.on("dialog", (dialog) => { asked = dialog.message(); dialog.dismiss(); });
  await page.getByRole("button", { name: /的全部項目$/ }).click();
  await page.getByRole("button", { name: "刪除選取" }).click();
  await expect.poll(() => asked).toContain("確定刪除 2 張照片、1 支影片？");
});

test("檢視器按刪除又取消：影片不中斷", async ({ page }) => {
  await mockServer(page, { items: [video("v1")] });
  await openAlbum(page);
  await page.locator(".gallery-photo").first().click();
  const player = page.locator(".viewer-stage video");
  await expect(player).toBeVisible();
  await player.evaluate((node) => { node.reloaded = 0; node.addEventListener("emptied", () => { node.reloaded += 1; }); });
  page.on("dialog", (dialog) => dialog.dismiss());
  await page.locator(".viewer-actions").getByRole("button", { name: "刪除" }).click();
  await page.waitForTimeout(100);
  expect(await player.evaluate((node) => node.reloaded)).toBe(0);
});

test("開了 Tailscale 之後不用重新進相簿就能傳影片", async ({ page }) => {
  const state = await mockServer(page, { capability: { allowed: false } });
  await openAlbum(page);
  await choose(page, [mp4("b.mp4")]);
  await expect(toastWith(page, "要開啟 Tailscale 才能上傳影片")).toBeVisible();
  state.capability.allowed = true;
  await choose(page, [mp4("b.mp4")]);
  await expect(toastWith(page, "已上傳 1 支影片")).toBeVisible();
});

test("公開網路不能傳影片，但照片照常上傳", async ({ page }) => {
  const state = await mockServer(page, { capability: { allowed: false } });
  await openAlbum(page);
  await choose(page, [mp4("b.mp4")]);
  await expect(toastWith(page, "「b.mp4」要開啟 Tailscale 才能上傳影片（照片不受影響）。")).toBeVisible();
  await choose(page, [png("a.png"), mp4("c.mp4")]);
  await expect(toastWith(page, "已上傳 1 張，1 個沒有成功（c.mp4：要開啟 Tailscale 才能上傳影片")).toBeVisible();
  expect(state.puts).toEqual([]);
});

test("超過單支上限的影片在送出前就擋下", async ({ page }) => {
  const state = await mockServer(page, { capability: { max_bytes: 5 } });
  await openAlbum(page);
  await choose(page, [mp4("big.mp4", 6)]);
  await expect(toastWith(page, "「big.mp4」超過單支上限")).toBeVisible();
  expect(state.puts).toEqual([]);
});

test("伺服器沒有 ffmpeg 時維持只收照片", async ({ page }) => {
  await mockServer(page, { items: [photo("p1")], capability: { available: false } });
  await openAlbum(page);
  const accept = await choose(page, [png("a.png")], "⬆ 上傳照片");
  expect(accept).not.toContain("video");
  await expect(page.getByRole("button", { name: "⬆ 上傳照片／影片" })).toHaveCount(0);
});
