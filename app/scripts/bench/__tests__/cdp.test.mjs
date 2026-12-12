import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { connect } from "../cdp.mjs";

const real = { WebSocket: globalThis.WebSocket, fetch: globalThis.fetch };

class FakeWS {
  static last = null;
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.handlers = {};
    this.closed = false;
    FakeWS.last = this;
    queueMicrotask(() => {
      for (const cb of this.handlers.open ?? []) cb();
    });
  }
  addEventListener(type, cb) {
    (this.handlers[type] ??= []).push(cb);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  emit(obj) {
    for (const cb of this.handlers.message ?? []) cb({ data: JSON.stringify(obj) });
  }
}

beforeEach(() => {
  globalThis.WebSocket = FakeWS;
  globalThis.fetch = async () => ({
    json: async () => [{ type: "page", webSocketDebuggerUrl: "ws://fake" }],
  });
});

afterEach(() => {
  globalThis.WebSocket = real.WebSocket;
  globalThis.fetch = real.fetch;
});

test("send 按 id 关联响应", async () => {
  const s = await connect(9333);
  const p = s.send("Runtime.evaluate", { expression: "1" });
  const msg = FakeWS.last.sent.at(-1);
  FakeWS.last.emit({ id: msg.id, result: { result: { value: 42 } } });
  assert.deepEqual(await p, { result: { value: 42 } });
  s.close();
});

test("error 响应 reject", async () => {
  const s = await connect(9333);
  const p = s.send("Bad.method");
  const msg = FakeWS.last.sent.at(-1);
  FakeWS.last.emit({ id: msg.id, error: { message: "boom" } });
  await assert.rejects(p, /boom/);
  s.close();
});

test("超时 reject", async () => {
  const s = await connect(9333);
  await assert.rejects(s.send("Slow.method", {}, 20), /timeout Slow\.method/);
  s.close();
});

test("事件分发与取消订阅", async () => {
  const s = await connect(9333);
  const seen = [];
  const off = s.on("Page.loadEventFired", (params) => seen.push(params));
  FakeWS.last.emit({ method: "Page.loadEventFired", params: { a: 1 } });
  off();
  FakeWS.last.emit({ method: "Page.loadEventFired", params: { a: 2 } });
  assert.deepEqual(seen, [{ a: 1 }]);
  s.close();
});

test("evaluate 返回值与异常", async () => {
  const s = await connect(9333);
  const p = s.evaluate("location.href");
  let msg = FakeWS.last.sent.at(-1);
  FakeWS.last.emit({ id: msg.id, result: { result: { value: "https://x" } } });
  assert.equal(await p, "https://x");

  const p2 = s.evaluate("throw new Error('x')");
  msg = FakeWS.last.sent.at(-1);
  FakeWS.last.emit({ id: msg.id, result: { exceptionDetails: { text: "Uncaught" } } });
  await assert.rejects(p2, /Uncaught/);
  s.close();
});

test("close 清理 pending", async () => {
  const s = await connect(9333);
  const p = s.send("Never.method");
  s.close();
  await assert.rejects(p, /closed/);
  assert.equal(FakeWS.last.closed, true);
});
