/**
 * contracts/export.ts · [M1 冻结]
 *
 * 语义替换：v2 导出 = 回读原始文件 + 逐点 Map 查找 + 逐字段重编码（会清零
 * classification / scan angle / user data / point source，并丢弃 GPS time、RGB 降到 8 bit）。
 * v3 导出 = 快照 + 只解码 xyz 算体素键 + **整条原始记录字节拷贝** + header/VLR 原样拷贝 + seek 回填。
 *
 * 不变量：
 *  1. written === expectedRawCount（= Σ alive[i] * voxelCounts[i]），不等即失败，不产出文件。
 *  2. 存活记录的输出字节与源记录字节逐字节相同（保真，见 ADR-002）。
 *  3. header + VLR 原样拷贝（保留 CRS / extra bytes / 全局编码）；只回填 count 与 bounds。
 *  4. 导出基于 snapshot；导出期间 EditStore 继续变更不影响本次输出。
 *  5. 任何失败路径必须 abort()，不留下半截文件（Chrome createWritable 写临时文件，close 才提交）。
 *  6. 体素键必须由与 ingest 完全相同的整数规则计算（同一 origin/units）。
 */

import type { SerializedCsError } from "./errors";
import type { EditSnapshot } from "./edit-store";
import type { IngestQuant } from "./ingest";

export type ExportFormat = "las" | "ply";

export type ExportSink =
  | { kind: "fsa"; handle: FileSystemFileHandle }
  | { kind: "opfs"; name: string }
  | { kind: "blob" };

export interface ExportSource {
  file: File | FileSystemFileHandle;
  /** 源 header + VLR 字节 [0, pointOffset)，原样写回。 */
  headerBytes: Uint8Array;
  pointOffset: number;
  recordLength: number;
  totalPoints: number;
  quant: IngestQuant;
  /** LAS 1.2 / 1.4 / PLY，决定回填偏移。 */
  version: "las-1.2" | "las-1.4" | "ply";
}

export interface ExportJob {
  format: ExportFormat;
  source: ExportSource;
  /** EditStore.snapshot() 的拷贝；主线程必须先 copy 再 transfer。version 用于过期检测。 */
  snapshot: EditSnapshot;
  /** 排序后的 (mortonKeyHi, mortonKeyLo, displayIndex) 三元组，二分查找。 */
  voxelTable: Uint32Array;
  displayCount: number;
  /** Σ alive[i] * voxelCounts[i]，用于计数校验。 */
  expectedRawCount: number;
  sink: ExportSink;
  suggestedName: string;
}

export interface ExportProgress {
  read: number;
  written: number;
  stage: "header" | "filter" | "patch" | "commit";
}

export interface ExportResult {
  written: number;
  bytes: number;
  ms: number;
  streamed: boolean;
  /** 回填后的 header 字节，供测试比对。 */
  headerBytes: Uint8Array;
}

// ---- worker 协议 ----

export interface ExportStartMessage {
  type: "start";
  v: number;
  runId: number;
  job: ExportJob;
}

export interface ExportCancelMessage {
  type: "cancel";
  v: number;
  runId: number;
}

export interface ExportProgressMessage {
  type: "progress";
  v: number;
  runId: number;
  progress: ExportProgress;
}

export interface ExportDoneMessage {
  type: "done";
  v: number;
  runId: number;
  result: ExportResult;
}

export interface ExportErrorMessage {
  type: "error";
  v: number;
  runId: number;
  error: SerializedCsError;
}

export type ExportToMain = ExportProgressMessage | ExportDoneMessage | ExportErrorMessage;
export type MainToExport = ExportStartMessage | ExportCancelMessage;

export interface ExportApi {
  run(
    job: ExportJob,
    onProgress: (p: ExportProgress) => void,
    signal?: AbortSignal,
  ): Promise<ExportResult>;
  cancel(): void;
}

/**
 * header 回填偏移表（实现必须逐项核对，测试必须逐项断言）。
 *
 * LAS 1.2（header 227 B）：
 *   legacy point count      u32 @107
 *   points by return        5 × u32 @111
 *   maxX/minX/maxY/minY/maxZ/minZ  f64 @179/187/195/203/211/219
 * LAS 1.4（header 375 B）：
 *   legacy point count      u32 @107（count > 2^32-1 时必须写 0）
 *   extended point count    u64 @247
 *   extended by return      15 × u64 @255
 *   bounds                  同 1.2 偏移
 * PLY：
 *   header 文本中的 `element vertex N` 用**定宽 + 空格填充**写出，
 *   保证回填前后 header 字节长度不变（禁止改变 header 长度）。
 */
export const HEADER_PATCH = {
  las12: { legacyCount: 107, byReturn: 111, bounds: 179 },
  las14: { legacyCount: 107, extendedCount: 247, extendedByReturn: 255, bounds: 179 },
} as const;
