/**
 * contracts/ingest.ts · 消息协议 [M1 冻结] / 格式集 [M2 可扩展]
 *
 * 目标：把 v2 主线程逐点解析（importCloud.ts）搬到 worker + Rust/WASM，
 * 去掉 JS number[] 与 Map<voxelKey, displayIndex>，改为整数量化 + 开放寻址去重 + Morton 排序。
 *
 * 不变量：
 *  1. displayPoints <= config.displayBudget（预算契约，见 ADR-001）。
 *  2. 同一 voxelKey 全局只对应一个展示点；代表点 = 该体素内**原始记录号最小**的点。
 *  3. 展示点按 Morton 键升序排列；node 覆盖连续区间。
 *  4. 量化规则为整数运算（origin/units），导入与导出必须调用同一实现（见 quant）。
 *  5. 预览节点 level = 0，不进入索引空间；完整摄取完成前禁止编辑。
 *  6. 取消时丢弃未提交 node，不污染 PointStore。
 */

import type { SerializedCsError } from "./errors";

export type IngestFormat = "las" | "ply"; // [M2 可扩展] 未来加 "laz"

export interface IngestQuant {
  /** 量化原点（LAS 为整数坐标原点；PLY 为定点化后的原点）。 */
  origin: [number, number, number];
  /** 每体素的整数单位数；必须 > 0 且为整数。 */
  units: [number, number, number];
  /** 实际体素边长（米）= units * scale，用于 UI 与证据口径。 */
  voxelSize: [number, number, number];
}

export interface IngestConfig {
  /** 展示点硬预算；默认 2_000_000。 */
  displayBudget: number;
  /** 单 node 目标点数；MVP 可设为 budget（单节点）。 */
  nodePoints: number;
  /** 预览节点目标点数；0 表示不产出预览。 */
  previewPoints: number;
  /** 流式读取块字节数；必须对齐到 recordLength。 */
  chunkBytes: number;
  /** 重心化中心；固定后不得在流式过程中改变。 */
  recenter: [number, number, number];
}

export interface IngestNodePayload {
  nodeId: number;
  level: number;
  mortonLo: bigint;
  mortonHi: bigint;
  /** 已在 worker 侧减去 recenter 的 f32 坐标。 */
  positions: Float32Array;
  intensity: Uint16Array;
  rgb: Uint16Array | null;
  voxelCounts: Uint32Array;
  /** 仅 level >= 1 有效：该 node 在全局索引空间的起始下标。 */
  indexOffset: number;
}

export interface IngestSummary {
  format: IngestFormat;
  rawPoints: number;
  displayPoints: number;
  quant: IngestQuant;
  recenter: [number, number, number];
  bounds: { min: [number, number, number]; max: [number, number, number] };
  recordLength: number;
  pointOffset: number;
  /** 拷贝自源文件的 header + VLR 字节 [0, pointOffset)，导出时原样写回。 */
  headerBytes: Uint8Array;
  nodes: number;
  previewPoints: number;
  bytesRead: number;
  ingestMs: number;
}

// ---- worker 协议（全部带 v + runId） ----

export interface IngestStartMessage {
  type: "start";
  v: number;
  runId: number;
  source: File | FileSystemFileHandle;
  config: IngestConfig;
}

export interface IngestCancelMessage {
  type: "cancel";
  v: number;
  runId: number;
}

export interface IngestNodeMessage {
  type: "node";
  v: number;
  runId: number;
  node: IngestNodePayload;
}

export interface IngestProgressMessage {
  type: "progress";
  v: number;
  runId: number;
  read: number;
  total: number;
  display: number;
  stage: "header" | "parse" | "sort" | "emit";
}

export interface IngestDoneMessage {
  type: "done";
  v: number;
  runId: number;
  summary: IngestSummary;
}

export interface IngestErrorMessage {
  type: "error";
  v: number;
  runId: number;
  error: SerializedCsError;
}

export type IngestToMain =
  | IngestNodeMessage
  | IngestProgressMessage
  | IngestDoneMessage
  | IngestErrorMessage;

export type MainToIngest = IngestStartMessage | IngestCancelMessage;

export interface IngestApi {
  start(
    source: File | FileSystemFileHandle,
    config: IngestConfig,
    signal?: AbortSignal,
  ): Promise<IngestSummary>;
  onNode(cb: (node: IngestNodePayload) => void): () => void;
  onProgress(cb: (p: Omit<IngestProgressMessage, "type" | "v" | "runId">) => void): () => void;
  /** 硬取消：超过 CANCEL_GRACE_MS 未退出则 terminate()。 */
  cancel(): void;
}
