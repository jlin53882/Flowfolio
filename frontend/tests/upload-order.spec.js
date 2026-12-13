// 兩批重疊、完成順序顛倒：介面上很難穩定重現，直接呼叫上傳流程。
import { expect, test } from "@playwright/test";
import { failedBefore, uploadBatch } from "../src/uploads.js";

function startServer(key) {
  const pending = [];
  globalThis.XMLHttpRequest = class {
    upload = { addEventListener() {} };
    listeners = {};
    addEventListener(type, handler) { this.listeners[type] = handler; }
    open() {}
    setRequestHeader() {}
    abort() {}
    send() { pending.push(this); }
  };
  const answer = (request, status, payload) => {
    request.status = status;
    request.responseText = JSON.stringify(payload);
    request.listeners.load();
    request.listeners.loadend?.();
  };
  const file = (name) => new File([name], name, { type: "image/png" });
  const reports = [];
  const helpers = {
    uploadProgress: () => ({ update() {}, close() {}, addCancel: () => () => {} }),
    toast() {},
    formatError: (error) => error.message,
    track: (work) => work(),
    showFailures: (report) => reports.push(report),
  };
  const batch = (picked) => uploadBatch({ key, url: "/u", picked, parallel: 3, title: "相簿", noun: "相簿", helpers });
  return { pending, answer, file, reports, batch };
}

const ok = { added: [{}], skipped: 0 };

test("較早開始、較晚結束的那批，不會把後來那批傳成功的照片放回失敗清單", async () => {
  const { pending, answer, file, reports, batch } = startServer("gallery:1");
  const older = batch([file("x.png"), file("y.png")]);
  await expect.poll(() => pending.length).toBe(2);
  answer(pending[0], 422, { error: { message: "內容不符" } });
  const newer = batch([file("x.png")]);
  await expect.poll(() => pending.length).toBe(3);
  answer(pending[2], 201, ok);
  await newer;
  answer(pending[1], 201, ok);
  await older;
  await expect.poll(() => reports.length).toBe(2);
  expect(reports[1].failed).toEqual([]);
  expect(failedBefore("gallery:1")).toBeUndefined();
});

test("後來開始那批的失敗，也不蓋過較早那批先完成的成功", async () => {
  const { pending, answer, file, reports, batch } = startServer("gallery:2");
  const older = batch([file("x.png")]);
  await expect.poll(() => pending.length).toBe(1);
  const newer = batch([file("x.png"), file("y.png")]);
  await expect.poll(() => pending.length).toBe(3);
  answer(pending[1], 422, { error: { message: "內容不符" } });
  answer(pending[0], 201, ok);
  await older;
  answer(pending[2], 201, ok);
  await newer;
  await expect.poll(() => reports.length).toBe(2);
  expect(reports[1].failed).toEqual([]);
  expect(failedBefore("gallery:2")).toBeUndefined();
});

test("同一批裡兩張一模一樣的照片，一張成功一張失敗時不列失敗", async () => {
  const { pending, answer, file, reports, batch } = startServer("gallery:3");
  const both = batch([file("x.png"), file("x.png")]);
  await expect.poll(() => pending.length).toBe(2);
  answer(pending[0], 201, ok);
  answer(pending[1], 422, { error: { message: "內容不符" } });
  await both;
  await expect.poll(() => reports.length).toBe(1);
  expect(reports[0].failed).toEqual([]);
  expect(failedBefore("gallery:3")).toBeUndefined();
});
