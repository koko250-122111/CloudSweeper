/**
 * contracts/point-store.ts · 接口 [M1 冻结] / 实现 [M2 可扩展]
 *
 * MVP（M1）：单节点退化实现，list() 恒返回 1 个 node。
 * M2：换成八叉树多节点 + LRU→OPFS，**接口签名不变**。
 *
 * 不变量：
 *  1. 全局索引 0..count-1 按 Morton 键升序；node 覆盖连续且不重叠的区间。
 *  2. residentBytes() <= budgetBytes，pinned node 不可淘汰。
 *  3. 淘汰只丢可重建数据；编辑状态在 EditStore，不在 node 内。
 *  4. 预览节点 level = 0，不在索引空间内，禁止被编辑/导出/语义引用。
 *  5. version 单调递增；任何点数据变化都必须 bump version 并发 dirty 事件。
 */

import type { SerializedCsError } from "./errors";

export type Vec3 = [number, number, number];

export interface NodeMeta {
  /** node 稳定 ID；MVP 恒为 1。 */
  id: number;
  /** 0 = 预览（不入索引空间）；>=1 = 正式 node。 */
  level: number;
  /** Morton 键闭区间，用于空间定位与范围查询。 */
  mortonLo: bigint;
  mortonHi: bigint;
  /** node 内点数。 */
  count: number;
  bbox: { min: Vec3; max: Vec3 };
  /** 常驻内存字节数（自建账本，不依赖 three.js）。 */
  bytes: number;
  resident: boolean;
  pinned: boolean;
  /** 屏幕空间误差，用于 LOD 选择；MVP 恒为 0。 */
  lodError: number;
}

/**
 * 与 v2 CloudData 的差异（迁移时必须显式处理）：
 *  - intensity: Uint8Array → Uint16Array（保真，渲染侧归一化）
 *  - colors:    Uint8Array(3N) → rgb: Uint16Array(3N) | null（保真）
 *  - 新增 voxelCounts（导出计数校验需要）
 */
export interface NodeData {
  positions: Float32Array;
  intensity: Uint16Array;
  rgb: Uint16Array | null;
  voxelCounts: Uint32Array;
  hag: Float32Array | null;
  flags: Uint8Array | null;
  reasons: Uint8Array | null;
}

export type PointStoreEvent =
  | { type: "node-loaded"; id: number }
  | { type: "node-evicted"; id: number }
  | { type: "node-dirty"; id: number; ranges: Array<[number, number]> }
  | { type: "budget-exceeded"; residentBytes: number; budgetBytes: number };

export type PointStoreListener = (event: PointStoreEvent) => void;

export interface PointStore {
  readonly contractVersion: number;
  /** 全局展示点总数（不含预览节点）。 */
  readonly count: number;
  readonly version: number;
  readonly budgetBytes: number;

  /** 正式 node 列表（level >= 1），按 id 升序。 */
  list(): readonly NodeMeta[];
  meta(id: number): NodeMeta;
  /** node 在全局索引空间中的半开区间 [start, end)。 */
  nodeRange(id: number): [number, number];

  load(id: number): Promise<NodeData>;
  /** 返回 unpin 函数；pin 期间不可淘汰。 */
  pin(id: number): () => void;
  markDirty(id: number, lo: number, hi: number): void;
  /** 取走并清空脏区。 */
  takeDirty(id: number): Array<[number, number]>;
  evict(id: number): Promise<void>;

  residentBytes(): number;
  subscribe(listener: PointStoreListener): () => void;
}

/** 内存账本：总内存 = JS 堆 + 各 worker WASM + GPU buffer。GPU 必须自建账本。 */
export interface MemoryLedger {
  jsHeapBytes(): number;
  wasmBytes(): number;
  gpuBytes(): number;
  totalBytes(): number;
  peakTotalBytes(): number;
  sample(): MemorySample;
}

export interface MemorySample {
  at: number;
  jsHeapBytes: number;
  wasmBytes: number;
  gpuBytes: number;
  totalBytes: number;
  stage: string;
}

export interface WorkerErrorMessage {
  type: "error";
  v: number;
  runId: number;
  error: SerializedCsError;
}
