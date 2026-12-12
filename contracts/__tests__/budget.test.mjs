import test from "node:test";
import assert from "node:assert/strict";
import { budgetFor, MIN_BUDGET_BYTES, MAX_BUDGET_BYTES, MIN_UNDO_OPS } from "../edit-store.ts";

const MiB = 1024 * 1024;
const perOp = (count) => Math.ceil(count / 8) + 64;
const steps = (count) => Math.floor(budgetFor(count) / perOp(count));
// 交点由预算常量推导：perOp(c)*MIN_OPS >= B <=> ceil(c/8) >= ceil(B/MIN_OPS) - 64
// 满足 ceil(c/8) >= k 的最小 c = 8*(k-1)+1
function firstCountReaching(budget, ops) {
  const k = Math.ceil(budget / ops) - 64;
  return k > 0 ? 8 * (k - 1) + 1 : 0;
}
const FLOOR_HIT = firstCountReaching(MIN_BUDGET_BYTES, MIN_UNDO_OPS);
const CAP_HIT = firstCountReaching(MAX_BUDGET_BYTES, MIN_UNDO_OPS);

test("生成预算表（1.3M/2M/8M/10M/100M）", () => {
  const rows = [1_300_000, 2_000_000, 8_000_000, 10_000_000, 100_000_000].map((count) => ({
    count,
    perOpBytes: perOp(count),
    budgetBytes: budgetFor(count),
    budgetMiB: +(budgetFor(count) / MiB).toFixed(2),
    steps: steps(count),
  }));
  console.table(rows);
  assert.deepEqual(rows.map((r) => r.steps), [206, 134, 33, 26, 8]);
});

test("边界：count=0/1 走防御性下限", () => {
  assert.equal(budgetFor(0), MIN_BUDGET_BYTES);
  assert.equal(budgetFor(1), MIN_BUDGET_BYTES);
  assert.ok(steps(0) >= MIN_UNDO_OPS);
  assert.ok(steps(1) >= MIN_UNDO_OPS);
});

test("边界：预算恰好等于 perOp*8 时为 8 步", () => {
  for (const c of [FLOOR_HIT, 100_000_000, CAP_HIT]) {
    assert.equal(budgetFor(c), Math.min(MAX_BUDGET_BYTES, perOp(c) * MIN_UNDO_OPS), `count=${c}`);
    assert.equal(steps(c), MIN_UNDO_OPS, `count=${c}`);
  }
});

test("边界：交点由常量推导，两侧行为精确", () => {
  // 下限交点：预算恰为下限、恰好 MIN_OPS 步；再走一个 ceil 块开始缩放
  assert.equal(budgetFor(FLOOR_HIT), MIN_BUDGET_BYTES);
  assert.equal(steps(FLOOR_HIT), MIN_UNDO_OPS);
  assert.ok(budgetFor(FLOOR_HIT + 8) > MIN_BUDGET_BYTES);
  // 下限区间深处的深度必须大于 MIN_OPS（ceil 量化使交点前一步仍是 8，故不在此断言）
  assert.ok(steps(10_000_000) > MIN_UNDO_OPS);
  // 硬上限交点：预算恰为上限、恰好 MIN_OPS 步；再走一个 ceil 块跌破 MIN_OPS
  assert.equal(budgetFor(CAP_HIT), MAX_BUDGET_BYTES);
  assert.equal(steps(CAP_HIT), MIN_UNDO_OPS);
  assert.equal(budgetFor(CAP_HIT + 8), MAX_BUDGET_BYTES);
  assert.ok(steps(CAP_HIT + 8) < MIN_UNDO_OPS);
});

test("单调性：budget 非降、steps 非增", () => {
  let prevBudget = -1;
  let prevSteps = Infinity;
  for (let c = 0; c <= 300_000_000; c += 5_000_000) {
    const b = budgetFor(c);
    const s = steps(c);
    assert.ok(b >= prevBudget, `budget not monotonic at ${c}`);
    assert.ok(s <= prevSteps, `steps not monotonic at ${c}`);
    prevBudget = b;
    prevSteps = s;
  }
});
