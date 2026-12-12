/**
 * contracts/intent.ts · 拒绝码 [M1 冻结] / 目标类型 [M2 可扩展]
 *
 * 替换 v2 的 commandParser.ts：保留全部安全护栏，把「正则直接映射候选组」升级为
 * 「意图 → 目标 → 计划 → 人工确认」。语义目标必须过置信度门控，否则安全拒绝。
 *
 * 不变量：
 *  1. 任何删除先产出 CommandPlan，再由用户显式确认；不存在自动删除路径。
 *  2. 计划点数 === 执行后 EditOp.changed（幂等）。
 *  3. 未知意图不猜；拒绝必须给 code + 可操作建议。
 *  4. 语义目标必须满足 minConfidence 与几何门控，否则 canExecute = false。
 *  5. 大比例（>35% 且 >100k 展示点）仍需二次确认。
 *  6. 拒绝优先级固定：WHOLE_CLOUD > GROUND > SEMANTIC_NOT_READY > LOW_CONFIDENCE > ZERO_MATCH > UNKNOWN。
 */

import type { CsErrorCode } from "./errors";
import type { SemanticClass } from "./semantic";

export type Target =
  | { type: "group"; keys: string[] }
  | { type: "semantic"; cls: SemanticClass; minConfidence: number }
  | { type: "hag"; above: boolean; meters: number };

export type Intent =
  | { kind: "clean"; target: Target }
  | { kind: "locate"; target: Target }
  | { kind: "keep"; target: Target }
  | { kind: "undo" }
  | { kind: "reset" }
  | { kind: "rescan" }
  | { kind: "refuse"; code: CsErrorCode; detail: string };

export interface IntentContext {
  /** 语义层是否就绪（模型已加载或几何候选可用）。 */
  semanticReady: boolean;
  /** 当前可用的候选组 key 列表。 */
  groupKeys: readonly string[];
  /** 语义类别当前可用的最低置信度（几何候选为 0）。 */
  semanticFloor: number;
}

export interface CommandPlan {
  intent: Intent;
  label: string;
  detail: string;
  /** 计划删除/恢复的全局索引；refuse 或 0 点时为 null。 */
  indices: Uint32Array | null;
  count: number;
  currentAlive: number;
  ratio: number;
  canExecute: boolean;
  requiresSecondConfirm: boolean;
  warnings: string[];
}

export interface CommandResult {
  label: string;
  count: number;
}

/** 纯函数：不做 IO、不读点数据，便于单测与 fuzz。 */
export declare function parseIntent(text: string, ctx: IntentContext): Intent;

/** 读 EditStore / CandidateStore 生成计划；不执行删除。 */
export declare function buildPlan(
  intent: Intent,
  store: import("./edit-store").EditStore,
  candidates: CandidateStoreView,
): CommandPlan;

export interface CandidateStoreView {
  /** 某候选组当前存活的全局索引（升序）。 */
  aliveIndices(key: string): Uint32Array;
  /** 某语义类别当前存活的全局索引（升序），按置信度降序。 */
  semanticAliveIndices(cls: SemanticClass, minConfidence: number): Uint32Array;
  /** HAG 谓词求值。 */
  hagIndices(above: boolean, meters: number): Uint32Array;
}
