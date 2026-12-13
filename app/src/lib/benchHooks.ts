/**
 * app/src/lib/benchHooks.ts · 观测钩子
 *
 * 约束（review 必查）：本文件必须保持 erasable-only TypeScript syntax——
 * 只用 type / interface / 泛型 / 可选链；禁止 enum、namespace、参数属性、`import =`。
 * 否则 Node 24 类型剥离无法直跑 .ts，app/scripts/bench/__tests__/benchHooks.test.mjs 失效。
 * 同时禁止在模块顶层读取 window / location / performance：测试必须在调用前注入全局。
 */

export type BenchMark =
  | "ingest.start"
  | "ingest.done"
  | "first-frame"
  | "reviewable"
  | "export.start"
  | "export.done";

export interface BenchMemory {
  jsHeapBytes: number;
  wasmBytes: number;
  gpuBytes: number;
}

export interface BenchApi {
  version: 1;
  marks: Partial<Record<BenchMark, number>>;
  memory(): BenchMemory;
}

type BenchGlobal = typeof globalThis & { __csBench?: BenchApi };

function benchGlobal(): BenchGlobal {
  return globalThis as BenchGlobal;
}

function now(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  return typeof perf?.now === "function" ? perf.now() : Date.now();
}

export function benchEnabled(): boolean {
  if (typeof (globalThis as { window?: unknown }).window === "undefined") return false;
  const loc = (globalThis as { location?: { search?: string } }).location;
  return typeof loc?.search === "string" && new URLSearchParams(loc.search).has("bench");
}

export function installBenchHooks(getMemory: () => BenchMemory): boolean {
  if (!benchEnabled()) return false;
  const g = benchGlobal();
  if (g.__csBench) return true;
  g.__csBench = { version: 1, marks: {}, memory: getMemory };
  return true;
}

export function markBench(name: BenchMark): void {
  const api = benchGlobal().__csBench;
  if (!api || api.marks[name] !== undefined) return;
  api.marks[name] = Math.round(now() * 10) / 10;
  const perf = (globalThis as { performance?: { mark?: (n: string) => void } }).performance;
  if (typeof perf?.mark === "function") perf.mark(name);
}
