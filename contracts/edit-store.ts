/**
 * contracts/edit-store.ts · [M1 冻结]
 *
 * 语义替换：v2 的 history 存完整 Uint32Array 索引（12 × 1.3M × 4B ≈ 62MB/栈）；
 * v3 存「本次真正变化的点」的位掩码（N/8 字节），apply / undo / redo 全部是 XOR。
 *
 * 不变量：
 *  1. bitset 与 op log 可互相重建：重放全部 op（按 versionBefore 升序）== 当前 bitset。
 *  2. version 单调递增；每次 apply / undo / redo / clear 都 bump。
 *  3. apply 幂等：delete 遇到已死点、restore 遇到已活点都不计入 changed，也不进掩码。
 *  4. 掩码只标记「状态真的会翻转」的点，因此 XOR 一次即可完成 delete 或 restore。
 *  5. undo(delete) = XOR 同掩码（复活）；undo(restore) = XOR 同掩码（再删）；redo 同理。
 *  6. undo/redo 栈字节数 <= budgetBytes；超出时淘汰最老 op 并置 truncated = true。
 *  7. aliveCount 必须恒等于 popcount(bits)；提供 verify() 供测试与调试断言。
 *
 * 迁移注意（v2 → v3 语义必须保持）：
 *  - v2 的「还原全部」是一条 restore op，可撤销；v3 同样必须是一条 op。
 *  - v2 的 12 条上限在 v3 改为字节预算；如需保持条数上限，用 maxOps 叠加。
 *  - 新操作清空 redo 栈。
 */

export type EditKind = "delete" | "restore";

export interface EditOp {
  id: number;
  kind: EditKind;
  label: string;
  /** N/8 字节；bit=1 表示本次真正翻转的点。 */
  mask: Uint8Array;
  /** 翻转点数（= popcount(mask)）。 */
  changed: number;
  versionBefore: number;
  versionAfter: number;
  /** 计入预算的字节数（mask.byteLength + 固定开销）。 */
  bytes: number;
}

export interface EditStoreOptions {
  /**
   * 撤销+重做栈总字节预算。缺省用 budgetFor(count)。
   * 固定 32 MiB 在大点数下不够：见文件末尾「后果」小节的深度表。
   */
  budgetBytes?: number;
  /** 可选条数上限（叠加在字节预算之上），用于保持 v2 的 12 条语义。 */
  maxOps?: number;
}

export interface EditStoreEvent {
  version: number;
  op?: EditOp;
  /** 本次操作是否触发了历史截断。 */
  truncated?: boolean;
}

export type EditStoreListener = (event: EditStoreEvent) => void;

export interface EditStore {
  readonly count: number;
  readonly version: number;
  readonly aliveCount: number;
  /** 历史是否被预算截断过（UI 必须提示“撤销历史已截断”）。 */
  readonly truncated: boolean;

  isAlive(index: number): boolean;
  /** 只读视图，禁止外部写入。 */
  aliveBits(): Uint8Array;
  /** 独立拷贝，供导出/语义使用；调用方负责 transfer。携带 version 以便检测快照过期。 */
  snapshot(): EditSnapshot;

  /** indices 为全局索引；内部去重并跳过无需翻转的点。 */
  apply(kind: EditKind, indices: ArrayLike<number>, label: string): EditOp;
  /** ranges 为升序不重叠的 [start, end) 全局索引区间。 */
  applyRanges(kind: EditKind, ranges: Uint32Array, label: string): EditOp;

  undo(): EditOp | null;
  redo(): EditOp | null;
  clear(): void;

  /** 调试/测试断言：popcount(bits) === aliveCount。生产热路径禁止调用。 */
  verify(): boolean;

  historyBytes(): number;
  subscribe(listener: EditStoreListener): () => void;
}

/** 位运算工具，EditStore 与 ExportWorker 必须共用同一实现。 */
export function bitGet(bits: Uint8Array, index: number): boolean {
  return (bits[index >> 3] & (1 << (index & 7))) !== 0;
}

export function popcount(bits: Uint8Array): number {
  let total = 0;
  for (let i = 0; i < bits.length; i++) {
    let b = bits[i];
    while (b) {
      b &= b - 1;
      total++;
    }
  }
  return total;
}

/** 导出/语义使用的不可变快照。version 用于检测快照过期（EXPORT_SNAPSHOT_STALE）。 */
export interface EditSnapshot {
  bits: Uint8Array;
  version: number;
  aliveCount: number;
  takenAt: number;
}

/**
 * 预算规则：budget = clamp((ceil(count/8) + 64) * MIN_UNDO_OPS, MIN_BUDGET_BYTES, MAX_BUDGET_BYTES)
 *
 * 两个边界不是同类东西，不矛盾：
 *  - 32 MiB 是**防御性下限**，只在缩放结果低于 32 MiB 时生效，即 count < ~33.5M 展示点。
 *    该区间固定 32 MiB 已提供 ≥25 步（count=10M）到 ≥200 步（count=1.3M），继续缩放无收益；
 *    下限的作用是保证小点数下深度充足，而不是限制预算。
 *  - 256 MiB 是**硬上限**（内存保护），只在 count > ~268M 时生效；超过后深度低于 8 步，
 *    必须截断并置 truncated = true。
 *  - 中间区间（33.5M ≤ count ≤ 268M）预算随点数线性增长，维持恰好 8 步。
 *
 * 深度表（每步掩码 = ceil(count/8) + 64 字节，与删除多少点无关）：
 *   1.3M  → 162,564 B/op → 32 MiB    → 206 步
 *   2M    → 250,064 B/op → 32 MiB    → 134 步
 *   8M    → 1,000,064 B/op → 32 MiB  → 33 步
 *   10M   → 1,250,064 B/op → 32 MiB  → 26 步
 *   33.55M → 4,194,304 B/op → 32 MiB → 8 步（下限与缩放的交点）
 *   100M  → 12,500,064 B/op → 95.4 MiB → 8 步（缩放生效，约占点数据 2.5 GB 的 4%）
 *   268.4M → 33,554,432 B/op → 256 MiB → 8 步（硬上限交点）
 *   1B    → 125,000,064 B/op → 256 MiB → 2 步（硬上限压过缩放，必须截断）
 * 该表由 contracts/__tests__/budget.test.mjs 生成并断言，禁止手算修改。
 *
 * 后果与取舍：
 *  - 承诺范围内（展示点预算 ≤ 8M）预算恒为 32 MiB（≥32 步），缩放规则只在大预算时启用。
 *  - undo/redo 共享同一预算；最坏情况（全部 redo）有效深度减半。
 *  - 真正的解法是 M2 给掩码加 RLE：Morton 排序后删除高度空间聚集，压缩比通常 5–20×。
 *  - 深度不足时必须置 truncated = true 并在 UI 明示「撤销历史已截断」，不得静默丢弃。
 */
export const MIN_UNDO_OPS = 8;
export const MIN_BUDGET_BYTES = 32 * 1024 * 1024;
export const MAX_BUDGET_BYTES = 256 * 1024 * 1024;

export function budgetFor(count: number): number {
  const perOp = Math.ceil(count / 8) + 64;
  const wanted = perOp * MIN_UNDO_OPS;
  return Math.min(MAX_BUDGET_BYTES, Math.max(MIN_BUDGET_BYTES, wanted));
}
