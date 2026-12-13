import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { benchEnabled, installBenchHooks, markBench } from "../../../src/lib/benchHooks.ts";

const g = globalThis;
const saved = {
  window: Object.getOwnPropertyDescriptor(g, "window"),
  location: Object.getOwnPropertyDescriptor(g, "location"),
  __csBench: Object.getOwnPropertyDescriptor(g, "__csBench"),
};

function setGlobal(name, value) {
  Object.defineProperty(g, name, { value, configurable: true, writable: true });
}

beforeEach(() => {
  delete g.__csBench;
});

afterEach(() => {
  for (const [name, desc] of Object.entries(saved)) {
    if (desc) Object.defineProperty(g, name, desc);
    else delete g[name];
  }
});

test("未注入 window/location 时完全 no-op", () => {
  delete g.window;
  delete g.location;
  assert.equal(benchEnabled(), false);
  assert.equal(installBenchHooks(() => ({ jsHeapBytes: 1, wasmBytes: 2, gpuBytes: 3 })), false);
  markBench("ingest.start");
  assert.equal(g.__csBench, undefined);
});

test("window 存在但无 ?bench 时不挂载", () => {
  setGlobal("window", {});
  setGlobal("location", { search: "?dataset=indoor-10m" });
  assert.equal(installBenchHooks(() => ({ jsHeapBytes: 0, wasmBytes: 0, gpuBytes: 0 })), false);
  assert.equal(g.__csBench, undefined);
});

test("?bench=1 时挂载、幂等、首值优先、memory 透传", () => {
  setGlobal("window", {});
  setGlobal("location", { search: "?bench=1&dataset=indoor-10m" });
  const mem = { jsHeapBytes: 10, wasmBytes: 20, gpuBytes: 30 };
  assert.equal(installBenchHooks(() => mem), true);
  assert.equal(installBenchHooks(() => mem), true);
  assert.equal(g.__csBench.version, 1);
  markBench("first-frame");
  const first = g.__csBench.marks["first-frame"];
  assert.equal(typeof first, "number");
  markBench("first-frame");
  assert.equal(g.__csBench.marks["first-frame"], first);
  markBench("reviewable");
  assert.deepEqual(g.__csBench.memory(), mem);
  assert.deepEqual(Object.keys(g.__csBench.marks).sort(), ["first-frame", "reviewable"]);
});
