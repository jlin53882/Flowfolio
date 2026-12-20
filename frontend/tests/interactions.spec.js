import { expect, test } from "@playwright/test";

// 帶 limit 的清單請求回傳一頁與合計，和後端相同。
function paged(url, rows) {
  const status = url.searchParams.get("status");
  const all = status ? rows.filter((row) => row.status === status) : rows;
  const offset = Number(url.searchParams.get("offset") || 0);
  const sum = (field) => all.reduce((total, row) => total + Number(row[field] || 0), 0);
  return {
    items: all.slice(offset, offset + Number(url.searchParams.get("limit"))),
    total: all.length,
    income: String(sum("income")),
    work_minutes: sum("hours") * 60,
  };
}

async function mockApi(page, options = {}) {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    let payload = [];
    if (url.pathname.endsWith("/dashboard")) {
      payload = {
        income: 0,
        work_minutes: 0,
        practice_seconds: 0,
        active_goals: 1,
        completed_goals: 1,
        completion_rate: 0,
        date: "2026-11-01",
        daily: options.emptyDaily ? [] : [{ kind: "goal", id: "goal-daily", title: "完成閱讀計畫", current_value: "3", target_value: "10", unit: "本", status: "active", completed: false }],
        recent: [],
      };
    } else if (url.pathname.endsWith("/goals")) {
      payload = [
        { id: "goal-active", title: "完成閱讀計畫", category: "學習", description: "每週完成閱讀進度", target_value: "10", current_value: "3", unit: "本", due_date: "2026-12-31", status: "active", progress_percent: 30, completed_at: null, progress_logs: [] },
        { id: "goal-completed", title: "完成作品集整理", category: "工作", description: "整理並發布作品集", target_value: "1", current_value: "1", unit: "件", due_date: "2026-10-31", status: "completed", progress_percent: 100, completed_at: "2026-10-31T10:00:00", progress_logs: [] },
      ];
    } else if (url.pathname.endsWith("/portfolio")) {
      payload = options.portfolio || [{
        id: "test-portfolio",
        date: "2026-11-01",
        time: "12:00",
        project: "測試作品",
        category: "測試",
        content: "UI 操作驗收",
        media: [{ id: "test-media", original_name: "測試作品.svg", url: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='100'%3E%3Crect width='160' height='100' fill='%230f766e'/%3E%3C/svg%3E" }],
      }];
    } else if (url.pathname.endsWith("/works")) {
      payload = options.works || [];
    }
    const single = url.pathname.match(/\/portfolio\/([^/]+)$/)?.[1];
    if (single) payload = (options.portfolio || []).find((item) => item.id === single) || {};
    if (url.searchParams.has("limit")) payload = paged(url, payload);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
  });
  await page.route("**/health", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ service: "Flowfolio", version: "test" }) });
  });
}

test("操作成功後頁面重繪，提示訊息仍會顯示", async ({ page }) => {
  await mockApi(page);
  await page.route("**/api/v1/todos", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "toast-todo", date: "2026-11-22", title: "提示測試", time: null, location: "", completed: false }) });
  });
  await page.goto("/#/todos");
  await page.getByRole("button", { name: "＋ 新增待辦" }).click();
  await page.locator('[name="title"]').fill("提示測試");
  await page.getByRole("button", { name: "新增待辦", exact: true }).click();
  await expect(page.locator(".toast", { hasText: "待辦已儲存" })).toBeVisible();
});

test("待辦完成與刪除失敗時顯示錯誤並保留項目", async ({ page }) => {
  await mockApi(page);
  const todo = { id: "err-todo", date: "2026-11-22", title: "失敗測試", time: null, location: "", completed: false };
  await page.route(/\/api\/v1\/todos\?/, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(paged(new URL(route.request().url()), [todo])) });
  });
  await page.route("**/api/v1/todos/err-todo", async (route) => {
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { message: "伺服器暫時無法處理" } }) });
  });
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("/#/todos");
  const check = page.getByRole("checkbox");
  await check.click(); // 失敗時會立即還原勾選，check() 的狀態斷言會競爭
  await expect(page.locator(".toast.error, .toast", { hasText: /伺服器暫時無法處理|失敗|錯誤/ }).first()).toBeVisible();
  await expect(check).not.toBeChecked();
  await page.locator(".task-open").click();
  await page.locator(".task-sheet").getByRole("button", { name: "刪除", exact: true }).click();
  await expect(page.locator(".task-title", { hasText: "失敗測試" })).toBeVisible();
});

test("作品圖片預覽可以開啟與關閉", async ({ page }) => {
  await mockApi(page);
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: /開啟作品「測試作品」/ }).click();
  await page.getByRole("img", { name: "測試作品.svg", exact: true }).click();
  await expect(page.locator("dialog")).toBeVisible();
  await page.getByRole("button", { name: "關閉", exact: true }).click();
  await expect(page.locator("dialog")).toHaveCount(0);
});

const svg = (color) => `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='100'%3E%3Crect width='160' height='100' fill='%23${color}'/%3E%3C/svg%3E`;
const multiPhotoWork = {
  id: "multi", date: "2025-05-07", time: "12:00", project: "活動攝影_桃園圖書總館", category: "活動攝影", content: "多張照片",
  media: [
    { id: "m1", original_name: "第一張.svg", url: svg("0f766e") },
    { id: "m2", original_name: "第二張.svg", url: svg("b45309") },
    { id: "m3", original_name: "第三張.svg", url: svg("4f46e5") },
  ],
};

test("作品牆點進去可以瀏覽全部照片", async ({ page }) => {
  await mockApi(page, { portfolio: [multiPhotoWork] });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: /開啟作品「活動攝影_桃園圖書總館」，3 個項目/ }).click();
  await expect(page.locator(".gallery-photo")).toHaveCount(3);
  await page.getByRole("button", { name: "查看「活動攝影_桃園圖書總館」第 1 張" }).click();
  const dialog = page.locator("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".viewer-counter")).toHaveText("1 / 3");
  await expect(dialog.locator(".viewer-stage img")).toHaveAttribute("alt", "第一張.svg");
  await dialog.getByRole("button", { name: "下一張" }).click();
  await expect(dialog.locator(".viewer-counter")).toHaveText("2 / 3");
  await page.keyboard.press("ArrowRight");
  await expect(dialog.locator(".viewer-stage img")).toHaveAttribute("alt", "第三張.svg");
  await page.keyboard.press("ArrowRight");
  await expect(dialog.locator(".viewer-counter")).toHaveText("1 / 3");
  await dialog.getByRole("button", { name: "第 3 張" }).click();
  await expect(dialog.locator(".viewer-counter")).toHaveText("3 / 3");
  await expect(dialog.locator(".viewer-thumb.active")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog")).toHaveCount(0);
});

test("作品相簿內頁可以返回、直接上傳照片與刪除作品", async ({ page }) => {
  await mockApi(page, { portfolio: [multiPhotoWork] });
  const uploads = [];
  await page.route("**/api/v1/portfolio/multi/media", async (route) => {
    uploads.push(route.request().url());
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "multi", added: [], skipped: 1 }) });
  });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: /開啟作品「活動攝影_桃園圖書總館」/ }).click();
  await expect(page.locator(".page-header")).toBeHidden();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "⬆ 上傳照片" }).click();
  await (await chooser).setFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("x") });
  await page.getByRole("button", { name: "上傳 1 張", exact: true }).click();
  await expect.poll(() => uploads.length).toBe(1);
  await page.getByRole("button", { name: "返回作品集" }).click();
  await expect(page.locator(".page-header")).toBeVisible();
  await expect(page.locator(".portfolio-album")).toHaveCount(1);
  await page.getByRole("button", { name: /開啟作品「活動攝影_桃園圖書總館」/ }).click();
  const deleted = page.waitForRequest((request) => request.method() === "DELETE" && request.url().endsWith("/api/v1/portfolio/multi"));
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "刪除", exact: true }).click();
  await deleted;
  await expect(page.locator(".page-header")).toBeVisible();
  await expect(page.locator(".toast", { hasText: "作品已刪除" })).toBeVisible();
});

test("沒有圖片的作品提示可編輯補圖，編輯時可追加圖片", async ({ page }) => {
  const emptyWork = { ...multiPhotoWork, id: "empty", media: [] };
  await mockApi(page, { portfolio: [emptyWork] });
  const uploads = [];
  await page.route("**/api/v1/portfolio/empty**", async (route) => {
    const request = route.request();
    if (request.method() === "PATCH") await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(emptyWork) });
    else if (request.method() === "POST") { uploads.push(request.url()); await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "empty", added: [], skipped: 1 }) }); }
    else await route.fallback();
  });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: /開啟作品「活動攝影_桃園圖書總館」，0 個項目/ }).click();
  await expect(page.locator(".gallery-photo")).toHaveCount(0);
  await expect(page.locator(".empty-state")).toContainText("這件作品還沒有圖片");
  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await expect(page.getByLabel("新增圖片（可多選，目前 0 張）")).toBeVisible();
  await page.getByLabel("新增圖片（可多選，目前 0 張）").setInputFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("x") });
  await page.getByRole("button", { name: "儲存作品資訊", exact: true }).click();
  await expect.poll(() => uploads.length).toBe(1);
  expect(uploads[0]).toContain("/api/v1/portfolio/empty/media");
});

test("連點新增只會建立一件作品，送出後畫面立刻更新", async ({ page }) => {
  await mockApi(page, { portfolio: [] });
  const creates = [];
  await page.route("**/api/v1/portfolio", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    creates.push(route.request().postDataJSON());
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "new-one", date: "2026-11-22", project: "連點測試", category: "未分類", content: "", media: [] }) });
  });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: "＋ 新增作品" }).click();
  await page.locator('[name="project"]').fill("連點測試");
  const submit = page.getByRole("button", { name: "新增作品", exact: true });
  await submit.click();
  // 伺服器回應前卡片已出現且不能操作，表單清空，再送一次會被必填欄位擋下。
  await expect(page.locator(".portfolio-album.is-pending")).toContainText("連點測試");
  await expect(page.locator('[name="project"]')).toHaveValue("");
  await page.locator("#portfolio-form").evaluate((form) => form.requestSubmit());
  await expect(page.locator(".toast", { hasText: "作品已儲存" })).toBeVisible();
  expect(creates).toHaveLength(1);
});

test("HEIC 選得起來：預覽不了時放格式標籤，且不蓋住勾選標記", async ({ page }) => {
  await mockApi(page, { portfolio: [] });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: "＋ 新增作品" }).click();
  await page.locator('[name="files"]').setInputFiles({ name: "IMG_4984.HEIC.heif", mimeType: "", buffer: Buffer.from("x") });
  const tile = page.locator(".picker-tile");
  await expect(tile.locator(".picker-format")).toHaveText("HEIF");
  await expect(page.locator(".picker-summary")).toContainText("已選 1／1 張");
  const layers = await tile.evaluate((node) => ({
    label: Number(getComputedStyle(node.querySelector(".picker-format")).zIndex),
    check: Number(getComputedStyle(node.querySelector(".picker-check")).zIndex),
  }));
  expect(layers.check).toBeGreaterThan(layers.label);
});

test("圖片格式不符時在送出前就提示，不會建立作品", async ({ page }) => {
  await mockApi(page, { portfolio: [] });
  const writes = [];
  page.on("request", (request) => { if (request.method() !== "GET" && request.url().includes("/api/v1/portfolio")) writes.push(request.url()); });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: "＋ 新增作品" }).click();
  await page.locator('[name="project"]').fill("大圖作品");
  await page.locator('[name="files"]').setInputFiles({ name: "photo.gif", mimeType: "image/gif", buffer: Buffer.from("x") });
  await page.getByRole("button", { name: "新增作品", exact: true }).click();
  await expect(page.locator(".form-error")).toContainText("photo.gif");
  expect(writes).toHaveLength(0);
});

test("作品建立後圖片上傳失敗：改為編輯模式保留錯誤，重試不會重複建立", async ({ page }) => {
  await mockApi(page, { portfolio: [] });
  const created = { id: "half", date: "2026-11-22", project: "半成功", category: "未分類", content: "", media: [] };
  const calls = [];
  await page.route("**/api/v1/portfolio**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fallback();
    calls.push(`${request.method()} ${new URL(request.url()).pathname}`);
    if (request.url().endsWith("/media")) return route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: { message: "圖片內容無法驗證", code: "invalid_media" } }) });
    return route.fulfill({ status: request.method() === "POST" ? 201 : 200, contentType: "application/json", body: JSON.stringify(created) });
  });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: "＋ 新增作品" }).click();
  await page.locator('[name="project"]').fill("半成功");
  await page.locator('[name="files"]').setInputFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("x") });
  await page.getByRole("button", { name: "新增作品", exact: true }).click();
  await expect(page.locator(".form-error")).toContainText("作品資訊已儲存，但圖片沒有上傳成功：圖片內容無法驗證");
  await expect(page.getByRole("button", { name: "儲存作品資訊", exact: true })).toBeVisible();
  await page.locator('[name="files"]').setInputFiles({ name: "b.png", mimeType: "image/png", buffer: Buffer.from("x") });
  await page.getByRole("button", { name: "儲存作品資訊", exact: true }).click();
  await expect.poll(() => calls.length).toBe(3);
  // 文字沒有改，只補圖片，不送出修改。
  expect(calls).toEqual(["POST /api/v1/portfolio", "POST /api/v1/portfolio/half/media", "POST /api/v1/portfolio/half/media"]);
});

test("作品集只使用日期不顯示時間", async ({ page }) => {
  await mockApi(page);
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: "＋ 新增作品" }).click();
  await expect(page.locator('[name="date"]')).toHaveCount(1);
  await expect(page.locator('[name="time"]')).toHaveCount(0);
  await expect(page.locator(".portfolio-album .portfolio-date")).not.toContainText("12:00");
});

test("工作紀錄可以選擇志工、演出、比賽或輸入自訂性質", async ({ page }) => {
  await mockApi(page);
  await page.goto("/#/works");
  await page.getByRole("button", { name: "＋ 新增工作" }).click();
  await expect(page.getByLabel("年月", { exact: true })).toHaveAttribute("required", "true");
  await expect(page.getByLabel("日（選填）", { exact: true })).not.toHaveAttribute("required");
  await expect(page.getByLabel("收入（TWD，選填）", { exact: true })).not.toHaveAttribute("required");
  await expect(page.getByLabel("投入時數（選填）", { exact: true })).not.toHaveAttribute("required");
  const workType = page.getByLabel("紀錄性質", { exact: true });
  await expect(workType).toHaveAttribute("type", "text");
  await expect(page.locator('select[name="type"]')).toHaveCount(0);
  await expect(page.locator("#work-type-options option")).toHaveCount(7);
  await workType.fill("志工");
  await expect(workType).toHaveValue("志工");
  await workType.fill("顧問");
  await expect(workType).toHaveValue("顧問");
});

test("編輯整月工作紀錄可以保留 0 日並正常送出", async ({ page }) => {
  await mockApi(page, { works: [{ id: "work-month", date: "2023-03-01", month: "2023-03", day: 0, name: "整月志工服務", type: "志工", income: "500", hours: "5", notes: "" }] });
  const requests = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && request.url().includes("/api/v1/works/work-month")) requests.push(request);
  });
  await page.goto("/#/works");
  await page.getByRole("button", { name: "全部展開" }).click();
  await page.getByRole("button", { name: "編輯或刪除：整月志工服務" }).click();
  await page.getByRole("button", { name: "編輯", exact: true }).click();
  const day = page.getByLabel("日（選填）", { exact: true });
  await expect(day).toHaveValue("0");
  await expect(day).toHaveAttribute("min", "0");
  await page.locator('[name="month"]').fill("2025-08");
  await page.getByRole("button", { name: "儲存修改", exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0].postDataJSON()).toEqual({ date: "2025-08-01", month: "2025-08", day: 0 });
});

test("已移除的報價舊路由會回到總覽", async ({ page }) => {
  await mockApi(page);
  await page.goto("/#/quotes");
  await expect(page).toHaveURL(/#\/dashboard$/);
  await expect(page.locator("#page h1")).toContainText("目標與生活");
  await expect(page.locator("#page h1")).toContainText("放在同一個節奏裡~");
  await expect(page.getByRole("link", { name: "報價", exact: true })).toHaveCount(0);
});

test("總覽指定日期的安排包含目標並提供進度入口", async ({ page }) => {
  await mockApi(page);
  await page.goto("/#/dashboard");
  await expect(page.getByRole("heading", { name: "指定日期的安排", exact: true })).toBeVisible();
  await expect(page.getByText("完成閱讀計畫", { exact: true })).toBeVisible();
  await expect(page.getByText("進行中", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "查看目標", exact: true })).toBeVisible();
});

test("總覽沒有安排時只顯示空狀態", async ({ page }) => {
  await mockApi(page, { emptyDaily: true });
  await page.goto("/#/dashboard");
  await expect(page.getByText("這一天還沒有安排", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "新增待辦", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "新增目標", exact: true })).toHaveCount(0);
});

test("目標頁面顯示進行中與已達成且不含計時器", async ({ page }) => {
  await mockApi(page);
  await page.goto("/#/practice");
  await expect(page.locator("#page h1")).toHaveText("目標紀錄與回報");
  await expect(page.locator(".task-count")).toHaveText("共 2 個目標");
  // 已達成的收在下面，打開才畫。
  await expect(page.locator(".task-card")).toHaveCount(1);
  await page.locator(".task-finished > summary").click();
  await expect(page.locator(".task-card")).toHaveCount(2);
  await expect(page.locator(".task-card.is-done")).toContainText("完成於");
  await page.getByRole("button", { name: "＋ 新增目標" }).click();
  await expect(page.getByLabel("內容摘要", { exact: true })).toBeVisible();
  await expect(page.getByLabel("目前進度", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("目標值", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("單位", { exact: true })).toHaveCount(0);
  await page.locator(".task-card:not(.is-done) .task-open").click();
  await expect(page.locator(".task-sheet").getByRole("button", { name: "標記已達成", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "開始練習", exact: true })).toHaveCount(0);
  await expect(page.getByText("計時中", { exact: true })).toHaveCount(0);
});

test("待辦橫卡依日期排序，打勾的收到下面，點卡片才有編輯刪除", async ({ page }) => {
  await mockApi(page);
  const todo = (id, date, title, more = {}) => ({ id, date, time: null, title, location: "", completed: false, ...more });
  const todos = [todo("b", "2099-03-02", "後天的事"), todo("a", "2099-03-01", "先做的事", { time: "14:00", location: "圖書館" }), todo("c", "2099-02-01", "做完的事", { completed: true })];
  await page.route(/\/api\/v1\/todos\?/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(paged(new URL(route.request().url()), todos)) }));
  let patched;
  await page.route("**/api/v1/todos/a", async (route) => {
    patched = route.request().postDataJSON();
    Object.assign(todos[1], patched);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(todos[1]) });
  });
  await page.goto("/#/todos");
  await expect(page.locator(".task-count")).toHaveText("共 3 件待辦");
  await expect(page.locator(".task-title")).toHaveText(["先做的事", "後天的事"]);
  await expect(page.locator(".task-card").first().locator(".task-cover")).toContainText("14:00");
  // 表單平常收著。
  await expect(page.locator("#todo-form")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "刪除" })).toHaveCount(0);
  await page.locator('[name="search"]').fill("圖書館");
  await expect(page.locator(".task-title")).toHaveText(["先做的事"]);
  await page.locator('[name="search"]').fill("");
  await page.locator(".task-open").first().click();
  const sheet = page.locator(".task-sheet");
  await expect(sheet).toContainText("圖書館");
  await sheet.getByRole("button", { name: "編輯", exact: true }).click();
  await expect(sheet).not.toBeVisible();
  await expect(page.locator('#todo-form [name="title"]')).toHaveValue("先做的事");
  await page.getByRole("button", { name: "取消編輯" }).click();
  await expect(page.locator("#todo-form")).toHaveCount(0);
  // 打勾後卡片移到收著的「已完成」裡，所以用 click 不用 check。
  await page.getByRole("checkbox", { name: "已完成：先做的事" }).click();
  await expect(page.locator(".task-finished > summary")).toHaveText("已完成（2）");
  expect(patched).toEqual({ completed: true });
  await expect(page.locator(".task-title")).toHaveText(["後天的事"]);
});

test("待辦一次讀完，畫面分批畫出", async ({ page }) => {
  await mockApi(page);
  const todos = Array.from({ length: 250 },(_, index) => ({ id: `t${index}`, date: "2026-11-01", time: null, title: `待辦 ${index}`, location: "", completed: false }));
  await page.route(/\/api\/v1\/todos\?/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(paged(new URL(route.request().url()), todos)) }));
  let listRequests = 0;
  page.on("request", (request) => { if (request.method() === "GET" && request.url().includes("/api/v1/todos")) listRequests += 1; });
  await page.goto("/#/todos");
  await expect(page.locator(".task-count")).toHaveText("共 250 件待辦");
  const cards = page.locator(".task-card");
  await expect(cards).toHaveCount(100);
  await expect.poll(async () => {
    if (await page.locator(".load-more").count()) await page.locator(".load-more").scrollIntoViewIfNeeded().catch(() => {});
    return cards.count();
  }).toBe(250);
  expect(listRequests).toBe(1);
});

test("工作紀錄的新增表單按了才展開，存成功後收起", async ({ page }) => {
  await mockApi(page, { works: [] });
  await page.route("**/api/v1/works", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "new", date: "2026-12-01", month: "2026-12", day: 0, name: "新的一筆", type: "工作", income: "0", hours: "0", notes: "" }) });
  });
  await page.goto("/#/works");
  await expect(page.locator("#work-form")).toHaveCount(0);
  await page.getByRole("button", { name: "＋ 新增工作" }).click();
  await expect(page.locator("#work-form")).toBeVisible();
  await page.evaluate(() => { location.hash = "#/todos"; });
  await expect(page.getByRole("button", { name: "新增待辦" })).toBeVisible();
  await page.evaluate(() => { location.hash = "#/works"; });
  await expect(page.locator("#work-form")).toHaveCount(0);
  await page.getByRole("button", { name: "＋ 新增工作" }).click();
  await page.getByRole("button", { name: "收起表單" }).click();
  await expect(page.locator("#work-form")).toHaveCount(0);
  await page.getByRole("button", { name: "＋ 新增工作" }).click();
  await page.getByLabel("紀錄名稱").fill("新的一筆");
  await page.getByLabel("內容摘要").fill("摘要文字");
  await page.getByRole("button", { name: "新增工作", exact: true }).click();
  await expect(page.locator(".toast", { hasText: "工作紀錄已新增" })).toBeVisible();
  await expect(page.locator("#work-form")).toHaveCount(0);
});

const groupedWorks = [
  { id: "g1", date: "2025-07-01", month: "2025-07", day: 0, name: "音樂初心後台", type: "工作", income: "1200", hours: "3.5", notes: "" },
  { id: "g2", date: "2025-03-08", month: "2025-03", day: 8, name: "路跑衣保組", type: "志工", income: "500", hours: "5", notes: "集合地點在大門" },
  { id: "g3", date: "2024-11-01", month: "2024-11", day: 0, name: "會考跑校", type: "志工", income: "0", hours: "2", notes: "" },
];

test("工作紀錄可依年份、性質收合分類，搜尋會展開符合的組", async ({ page }) => {
  await mockApi(page, { works: groupedWorks });
  await page.goto("/#/works");
  const groups = page.locator(".work-list > details");
  await expect(page.locator(".work-summary")).toHaveText("共 3 筆");
  await expect(groups.locator("> summary strong")).toHaveText(["2025 年", "2024 年"]);
  await expect(groups.first().locator("> summary small")).toContainText("2 筆NT$ 1,700 · 8.5 小時");
  // 一打開全部收合，收著的組不建列。
  await expect(page.locator(".work-list details[open]")).toHaveCount(0);
  await expect(page.locator(".work-item")).toHaveCount(0);
  await groups.first().locator("> summary").click();
  await expect(page.locator(".work-item")).toHaveCount(2);
  await expect(page.locator(".work-item").nth(1).locator(".work-abstract")).toHaveText("集合地點在大門");
  // 三種分法一開始也是收著的；離開頁面再回來會重新收合。
  for (const mode of ["依性質", "年份＋性質", "依年份"]) await page.getByRole("button", { name: mode }).click();
  await expect(groups.first()).toHaveAttribute("open", "");
  await page.evaluate(() => { location.hash = "#/todos"; });
  await expect(page.getByRole("button", { name: "新增待辦" })).toBeVisible();
  await page.evaluate(() => { location.hash = "#/works"; });
  await expect(groups.first()).toBeVisible();
  await expect(page.locator(".work-list details[open]")).toHaveCount(0);
  await groups.first().locator("> summary").click();
  await groups.nth(1).locator("> summary").click();
  await expect(page.locator(".work-item")).toHaveCount(3);
  await page.getByRole("button", { name: "全部收合" }).click();
  await expect(page.locator(".work-list details[open]")).toHaveCount(0);
  await page.getByRole("button", { name: "年份＋性質" }).click();
  await page.getByRole("button", { name: "全部展開" }).click();
  await expect(page.locator(".work-group.is-sub[open]")).toHaveCount(3);
  await page.getByRole("button", { name: "依性質" }).click();
  await expect(groups.locator("> summary strong")).toHaveText(["工作", "志工"]);
  await page.getByRole("searchbox", { name: "搜尋" }).fill("大門");
  await expect(page.locator(".work-summary")).toHaveText("共 1 筆");
  await expect(page.locator(".work-item")).toContainText("2025/03/08");
});

test("分類抽屜從左側打開，選分類後只看那一類，可取消", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, { works: groupedWorks });
  await page.goto("/#/works");
  const drawer = page.getByRole("dialog", { name: "分類" });
  const openButton = page.getByRole("button", { name: "分類", exact: true });
  await openButton.click();
  await expect(drawer).toBeVisible();
  await expect.poll(async () => (await drawer.boundingBox()).x).toBe(0);
  expect((await drawer.boundingBox()).height).toBe(844);
  await page.mouse.click(370, 400);
  await expect(drawer).toBeHidden();
  await openButton.click();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await openButton.click();
  await drawer.getByRole("button", { name: "志工 2 筆" }).click();
  await expect(drawer).toBeHidden();
  await expect(page.locator(".work-summary")).toHaveText("共 2 筆");
  await page.getByRole("button", { name: "只看：志工 ✕" }).click();
  await expect(page.locator(".work-summary")).toHaveText("共 3 筆");
});

test("手機版工作列完整顯示類型，⋯ 打開編輯刪除且不貼線", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, { works: [{ id: "w1", date: "2025-05-01", month: "2025-05", day: 0, name: "享管弦事音樂會後台工作人員_國家音樂廳B1", type: "工作", income: "0", hours: "0", notes: "" }] });
  await page.goto("/#/works");
  await page.getByRole("button", { name: "全部展開" }).click();
  const row = page.locator(".work-item").first();
  await expect(row.locator(".type-chip")).toHaveText("工作");
  expect((await row.locator(".type-chip").boundingBox()).height).toBeLessThan(30);
  const remove = row.getByRole("button", { name: "刪除", exact: true });
  await expect(remove).toBeHidden();
  await row.getByRole("button", { name: /^編輯或刪除/ }).click();
  const deleteBox = await remove.boundingBox();
  const lineBox = await row.locator(".work-row").boundingBox();
  expect(deleteBox.x + deleteBox.width).toBeLessThanOrEqual(390);
  expect(deleteBox.y - (lineBox.y + lineBox.height)).toBeGreaterThanOrEqual(10);
});

test("總覽的整月工作紀錄顯示年月", async ({ page }) => {
  await mockApi(page, { emptyDaily: true });
  await page.route("**/api/v1/dashboard?**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ income: 0, work_minutes: 0, active_goals: 0, completion_rate: 0, date: "2026-11-22", recent: [], daily: [{ kind: "work", id: "d", title: "整月紀錄", date: "2023-03-01", month: "2023-03", day: 0, type: "志工", income: "0", hours: "0" }] }) }));
  await page.goto("/#/dashboard");
  await expect(page.locator(".list-row").first()).toContainText("2023年3月");
});

test("總覽切換月份會把查看日期移到該月，切換日期會同步統計月份", async ({ page }) => {
  const requests = [];
  await mockApi(page, { emptyDaily: true });
  page.on("request", (request) => { if (request.url().includes("/api/v1/dashboard")) requests.push(new URL(request.url())); });
  await page.goto("/#/dashboard");
  const month = page.getByLabel("統計月份");
  const day = page.getByLabel("查看日期");
  await day.fill("2026-11-14");
  await day.dispatchEvent("change");
  await month.fill("2025-07");
  await month.dispatchEvent("change");
  await expect(day).toHaveValue("2025-07-14");
  await expect.poll(() => requests.at(-1)?.searchParams.get("selected_date")).toBe("2025-07-14");
  await day.fill("2025-05-31");
  await day.dispatchEvent("change");
  await expect(month).toHaveValue("2025-05");
  await expect.poll(() => requests.at(-1)?.searchParams.get("month")).toBe("2025-05");
});

test("作品牆與相簿使用縮圖，原圖只在下載時取用", async ({ page }) => {
  const sized = (name) => ({ id: name, original_name: `${name}.svg`, url: svg("111111"), card_url: svg("222222"), view_url: svg("333333"), thumb_url: svg("444444") });
  await mockApi(page, { portfolio: [{ ...multiPhotoWork, media: [sized("甲"), sized("乙")] }] });
  await page.goto("/#/portfolio");
  await expect(page.locator(".portfolio-album img").first()).toHaveAttribute("src", svg("222222"));
  await expect(page.locator(".portfolio-album .portfolio-summary")).toHaveText(multiPhotoWork.content);
  await page.locator(".portfolio-album").click();
  await expect(page.locator(".gallery-photo img").first()).toHaveAttribute("src", svg("444444"));
  await page.locator(".gallery-photo").first().click();
  await expect(page.locator(".viewer-stage img")).toHaveAttribute("src", svg("333333"));
  await expect(page.locator(".viewer-thumb img").first()).toHaveAttribute("src", svg("444444"));
  await expect(page.getByRole("link", { name: "下載原圖" })).toHaveAttribute("href", svg("111111"));
});

const manyWorks = Array.from({ length: 100 }, (_, index) => ({ id: `w${index}`, date: "2026-11-01", month: "2026-11", day: 1, name: `工作 ${index}`, type: "接案", income: "1", hours: "1", work_minutes: 60, notes: "" }));

test("工作紀錄一次讀完全部，合計完整；編輯不重新下載清單", async ({ page }) => {
  await mockApi(page, { works: manyWorks });
  let listRequests = 0;
  page.on("request", (request) => { if (request.method() === "GET" && request.url().includes("/api/v1/works")) listRequests += 1; });
  await page.goto("/#/works");
  await expect(page.locator(".work-summary")).toHaveText("共 100 筆");
  await page.getByRole("button", { name: "全部展開" }).click();
  await expect(page.locator(".work-item")).toHaveCount(100);
  const first = page.locator(".work-item").first();
  await first.getByRole("button", { name: /^編輯或刪除/ }).click();
  await first.getByRole("button", { name: "編輯", exact: true }).click();
  await expect(page.getByRole("button", { name: "取消編輯" })).toBeVisible();
  await page.getByRole("button", { name: "取消編輯" }).click();
  await expect(page.getByRole("button", { name: "取消編輯" })).toHaveCount(0);
  expect(listRequests).toBe(1);
});

test("長清單分頁載入，可載入全部", async ({ page }) => {
  const works = Array.from({ length: 100 }, (_, index) => ({ id: `p${index}`, date: "2026-11-01", project: `作品 ${index}`, category: "測試", content: "", media: [] }));
  await mockApi(page, { portfolio: works });
  let listRequests = 0;
  page.on("request", (request) => { if (request.method() === "GET" && request.url().includes("/api/v1/portfolio")) listRequests += 1; });
  await page.goto("/#/portfolio");
  const rows = page.locator(".portfolio-album");
  await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(40);
  await expect.poll(async () => {
    if (await page.locator(".load-more").count()) await page.locator(".load-more").scrollIntoViewIfNeeded().catch(() => {});
    return rows.count();
  }).toBe(100);
  // 40 + 40 + 20 三頁。
  expect(listRequests).toBe(3);
});

test("搜尋立即查詢、組字中不查，較慢的舊結果不會蓋掉新結果", async ({ page }) => {
  await mockApi(page);
  const searches = [];
  await page.route("**/api/v1/portfolio?**", async (route) => {
    const term = new URL(route.request().url()).searchParams.get("search") || "";
    searches.push(term);
    if (term === "舊") await new Promise((resolve) => setTimeout(resolve, 600));
    const rows = term ? [{ id: term, date: "2026-11-01", project: `結果-${term}`, category: "測試", content: "", media: [] }] : [];
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(paged(new URL(route.request().url()), rows)) });
  });
  await page.goto("/#/portfolio");
  const input = page.locator('[name="search"]');
  await input.evaluate((node) => { node.value = "ㄒ"; node.dispatchEvent(new InputEvent("input", { isComposing: true })); });
  await input.fill("舊");
  await input.fill("新");
  await expect(page.locator(".portfolio-album")).toContainText("結果-新");
  await page.waitForTimeout(800);
  await expect(page.locator(".portfolio-album")).toContainText("結果-新");
  expect(searches).toEqual(["", "舊", "新"]);
});

test("送出後立刻顯示，伺服器拒絕時還原清單並填回表單", async ({ page }) => {
  await mockApi(page);
  let release = () => {};
  await page.route("**/api/v1/todos", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: { message: "標題不可用" } }) });
  });
  await page.goto("/#/todos");
  await page.getByRole("button", { name: "＋ 新增待辦" }).click();
  await page.locator('[name="title"]').fill("樂觀新增");
  await page.getByRole("button", { name: "新增待辦", exact: true }).click();
  const row = page.locator(".task-card.is-pending");
  await expect(row).toContainText("樂觀新增");
  await expect(row.getByRole("checkbox")).toBeDisabled();
  await expect(row.locator(".task-open")).toBeDisabled();
  await expect(page.locator('[name="title"]')).toHaveValue("");
  release();
  await expect(page.locator(".toast", { hasText: "標題不可用" })).toBeVisible();
  await expect(page.locator(".task-card")).toHaveCount(0);
  await expect(page.locator('[name="title"]')).toHaveValue("樂觀新增");
});

test("刪除工作立刻更新清單與合計，失敗時還原", async ({ page }) => {
  await mockApi(page, { works: manyWorks.slice(0, 3) });
  let release = () => {};
  await page.route("**/api/v1/works/w0", async (route) => {
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
  });
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("/#/works");
  await expect(page.locator(".work-summary")).toContainText("共 3 筆");
  await page.getByRole("button", { name: "全部展開" }).click();
  const first = page.locator(".work-item").first();
  await first.getByRole("button", { name: /^編輯或刪除/ }).click();
  await first.getByRole("button", { name: "刪除", exact: true }).click();
  await expect(page.locator(".work-summary")).toContainText("共 2 筆");
  await expect(page.locator(".work-list > details > summary small")).toContainText("2 筆NT$ 2 · 2 小時");
  release();
  await expect(page.locator(".work-summary")).toContainText("共 3 筆");
});

test("圖片在背景上傳，期間可切換頁面", async ({ page }) => {
  await mockApi(page, { portfolio: [] });
  let release = () => {};
  const created = { id: "bg", date: "2026-11-22", project: "背景上傳", category: "未分類", content: "", media: [] };
  await page.route("**/api/v1/portfolio", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(created) });
  });
  await page.route("**/api/v1/portfolio/bg/media", async (route) => {
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "bg", added: [{ id: "m1", original_name: "a.png", url: "data:," }], skipped: 0 }) });
  });
  await page.goto("/#/portfolio");
  await page.getByRole("button", { name: "＋ 新增作品" }).click();
  await page.locator('[name="project"]').fill("背景上傳");
  await page.locator('[name="files"]').setInputFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("x") });
  await page.getByRole("button", { name: "新增作品", exact: true }).click();
  await expect(page.locator(".upload-badge")).toBeVisible();
  const progress = page.getByRole("progressbar", { name: "背景上傳（1 張） 上傳進度" });
  await expect(progress).toBeVisible();
  await page.evaluate(() => { location.hash = "#/todos"; });
  await expect(page.getByRole("button", { name: "新增待辦" })).toBeVisible();
  await expect(progress).toBeVisible();
  release();
  await expect(page.locator(".toast", { hasText: "已上傳 1 張照片" })).toBeVisible();
  await expect(page.locator(".upload-progress")).toHaveCount(0);
});

test("切回看過的頁面先顯示上次資料，伺服器回應後更新", async ({ page }) => {
  await mockApi(page);
  let version = "舊資料";
  let release = () => {};
  let hold = false;
  await page.route(/\/api\/v1\/todos\?/, async (route) => {
    if (hold) await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(paged(new URL(route.request().url()), [{ id: "swr", date: "2026-11-22", title: version, completed: false }])) });
  });
  await page.goto("/#/todos");
  await expect(page.getByText("舊資料")).toBeVisible();
  await page.goto("/#/analytics");
  version = "新資料";
  hold = true;
  await page.evaluate(() => { location.hash = "#/todos"; });
  await expect(page.getByText("舊資料")).toBeVisible();
  hold = false;
  release();
  await expect(page.getByText("新資料")).toBeVisible();
});

test("更新失敗時保留上次資料並提示", async ({ page }) => {
  await mockApi(page);
  let fail = false;
  await page.route(/\/api\/v1\/todos\?/, async (route) => {
    if (fail) return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(paged(new URL(route.request().url()), [{ id: "keep", date: "2026-11-22", title: "保留我", completed: false }])) });
  });
  await page.goto("/#/todos");
  await expect(page.getByText("保留我")).toBeVisible();
  await page.goto("/#/analytics");
  fail = true;
  await page.evaluate(() => { location.hash = "#/todos"; });
  await expect(page.locator(".toast", { hasText: "上次讀到的資料" })).toBeVisible();
  await expect(page.getByText("保留我")).toBeVisible();
});

test("開站只讀一次總覽資料", async ({ page }) => {
  await mockApi(page);
  const requests = [];
  page.on("request", (request) => { if (request.url().includes("/api/v1/dashboard")) requests.push(request.url()); });
  await page.goto("/");
  await expect(page.locator(".stat-card")).toHaveCount(4);
  await page.waitForTimeout(600);
  expect(requests).toHaveLength(1);
});
