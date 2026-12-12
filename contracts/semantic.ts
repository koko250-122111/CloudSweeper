/**
 * contracts/semantic.ts · [M2 可扩展]
 *
 * M1 只实现几何 proposal（model: "geometric"，候选标 “未验证”）。
 * M2 加小模型细分类（ONNX Runtime Web，WebGPU EP 优先 / WASM SIMD 回退，独立 worker）。
 *
 * 明确不做：全场景逐点语义分割（PointNet++ / RandLA-Net）。产品需要对象级候选 + 可撤销掩码。
 *
 * 不变量：
 *  1. 语义候选永不自动删除；必须经 CommandPlan + 人工确认。
 *  2. 每个候选带 bbox / 点数 / 置信度 / 证据串；缺一不得进 UI。
 *  3. 一个 cluster 最多出现在一个类别（argmax 且过阈值）。
 *  4. 模型不可用时退化为几何候选，并标记 unverified = true。
 *  5. 输入必须 structured clone（拷贝），禁止 transfer 主线程点数据。
 *  6. 语义结果不写 candidate 颜色掩码，避免覆盖 ROR/EMS 标记（沿用 v2 HAG 层的做法）。
 */

import type { SerializedCsError } from "./errors";

export type SemanticClass =
  | "person"
  | "vehicle"
  | "vegetation"
  | "pole"
  | "facade"
  | "clutter";

export interface ClusterFeatures {
  count: number;
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
  hagMin: number;
  hagMax: number;
  linearity: number;
  planarity: number;
  scattering: number;
  verticality: number;
  density: number;
  rgbMean: [number, number, number];
  rgbVar: number;
}

export interface ClusterSummary {
  clusterId: number;
  /** 全局索引，升序。用于生成删除计划。 */
  indices: Uint32Array;
  features: ClusterFeatures;
}

export interface SemanticCandidate {
  clusterId: number;
  cls: SemanticClass;
  confidence: number;
  /** 证据串，UI 直接展示，例如 "高 1.72 m · 宽 0.48 m · 孤立 · 垂直度 0.91"。 */
  evidence: string;
  /** true 表示只有几何门控，未经模型验证。 */
  unverified: boolean;
  count: number;
  bbox: { min: [number, number, number]; max: [number, number, number] };
}

export interface SemanticTimings {
  clusterMs: number;
  featureMs: number;
  inferMs: number;
}

export interface SemanticResult {
  clusters: ClusterSummary[];
  candidates: SemanticCandidate[];
  timings: SemanticTimings;
  model: "none" | "geometric" | "onnx";
  modelVersion?: string;
}

export interface SemanticConfig {
  /** 连通域连接半径（米），建议 0.2–0.5，按预设取值。 */
  linkRadius: number;
  /** HAG 低于此值的点视为地面，不参与聚类。 */
  minHag: number;
  /** 参与聚类的最小点数。 */
  minClusterPoints: number;
  /** 尺寸门控：超过即丢弃，不送模型。 */
  maxClusterExtent: number;
  /** 置信度低于此值不产出候选。 */
  minConfidence: number;
}

export type SemanticStatus = "disabled" | "loading" | "ready" | "error";

export interface SemanticInput {
  positions: Float32Array;
  hag: Float32Array;
  alive: Uint8Array;
  config: SemanticConfig;
}

export interface SemanticApi {
  status(): SemanticStatus;
  run(input: SemanticInput, signal?: AbortSignal): Promise<SemanticResult>;
  cancel(): void;
}

// ---- worker 协议 ----

export interface SemanticStartMessage {
  type: "start";
  v: number;
  runId: number;
  input: SemanticInput;
}

export interface SemanticCancelMessage {
  type: "cancel";
  v: number;
  runId: number;
}

export interface SemanticProgressMessage {
  type: "progress";
  v: number;
  runId: number;
  stage: "cluster" | "feature" | "infer";
  done: number;
  total: number;
}

export interface SemanticDoneMessage {
  type: "done";
  v: number;
  runId: number;
  result: SemanticResult;
}

export interface SemanticErrorMessage {
  type: "error";
  v: number;
  runId: number;
  error: SerializedCsError;
}

export type SemanticToMain =
  | SemanticProgressMessage
  | SemanticDoneMessage
  | SemanticErrorMessage;
export type MainToSemantic = SemanticStartMessage | SemanticCancelMessage;

/**
 * 验收口径（M1/M2，已按本机实际数据修正）
 *
 * 现状核实：
 *  - 本机没有任何 person / vehicle / vegetation 的真实标注数据。
 *  - `app/tools/demo_oracle_labels.u8`（1,684,110 字节，5 类：high / outside / object / flyer / union）
 *    是 v1 的噪声类别 oracle，不是语义类别；配套显示云在
 *    `release-snapshots/20261125-pre-hardening/public-data/demo.cloud`（1,684,110 点，本地存在）。
 *  - `specs/001-geometry-kernel/bench.md` 的 D4-dales 只有地面 / 建筑 / 植被，无车与人。
 *
 * 因此验收分三层，**不得用合成集数字冒充真实集**：
 *  1. 合成集（需先写生成器 D9，带精确 person/vehicle/vegetation 标签）：
 *     person-like precision ≥ 0.8 且 recall ≥ 0.6 —— 自动门禁。
 *  2. 真实集代理指标（D0 oracle，本地可跑）：
 *     a) 安全项：语义候选**不得**覆盖 oracle 的 high / outside / flyer 点（覆盖率必须 = 0）；
 *     b) 代理项：语义候选与 oracle `object` 类的 IoU 报告出来，但**不设门禁**。
 *  3. 真实集语义 precision：**待测**。需要人工标注 200 个 cluster（作者本人，估 1–2 人日，
 *     用现有「定位 + 手动裁剪」流程逐个判类，10% 复标一致性检查）。
 *     在标注完成前，对外只能写「合成集 precision，真实集待测」。
 */
