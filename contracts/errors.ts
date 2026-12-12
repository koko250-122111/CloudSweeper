/**
 * contracts/errors.ts · [M1 冻结]
 * 错误码只增不改；字符串永不复用。跨线程错误必须序列化为 { code, message, detail }。
 */

export const CONTRACT_VERSION = 1;

/** 取消语义常量（contracts/README.md 引用，实现必须使用这两个值，不得各自硬编码）。 */
export const CANCEL_CHECK_RECORDS = 4096;
export const CANCEL_GRACE_MS = 2000;

export const CsErrorCode = {
  // 通用
  CANCELLED: "CS_CANCELLED",
  INTERNAL: "CS_INTERNAL",
  CONTRACT_MISMATCH: "CS_CONTRACT_MISMATCH",
  STALE_RUN: "CS_STALE_RUN",
  OUT_OF_MEMORY: "CS_OOM",
  UNSUPPORTED: "CS_UNSUPPORTED",

  // 摄取
  INGEST_BAD_HEADER: "CS_INGEST_BAD_HEADER",
  INGEST_TRUNCATED: "CS_INGEST_TRUNCATED",
  INGEST_LAZ_UNSUPPORTED: "CS_INGEST_LAZ",
  INGEST_FORMAT_UNSUPPORTED: "CS_INGEST_FORMAT",
  INGEST_GRID_RANGE: "CS_INGEST_GRID_RANGE",
  INGEST_BUDGET_EXCEEDED: "CS_INGEST_BUDGET",
  INGEST_STORAGE_QUOTA: "CS_INGEST_QUOTA",
  INGEST_EMPTY: "CS_INGEST_EMPTY",

  // 编辑
  EDIT_INVALID_INDEX: "CS_EDIT_BAD_INDEX",
  EDIT_TRUNCATED: "CS_EDIT_TRUNCATED",

  // 导出
  EXPORT_NO_SOURCE: "CS_EXPORT_NO_SOURCE",
  EXPORT_COUNT_MISMATCH: "CS_EXPORT_COUNT_MISMATCH",
  EXPORT_SINK_DENIED: "CS_EXPORT_SINK_DENIED",
  EXPORT_SINK_FULL: "CS_EXPORT_SINK_FULL",
  EXPORT_SEEK_UNSUPPORTED: "CS_EXPORT_SEEK",
  EXPORT_HEADER_PATCH: "CS_EXPORT_HEADER_PATCH",
  EXPORT_COORD_RANGE: "CS_EXPORT_COORD_RANGE",
  EXPORT_SNAPSHOT_STALE: "CS_EXPORT_SNAPSHOT_STALE",

  // 语义
  SEMANTIC_MODEL_LOAD: "CS_SEM_MODEL_LOAD",
  SEMANTIC_MODEL_UNAVAILABLE: "CS_SEM_MODEL_UNAVAILABLE",
  SEMANTIC_TIMEOUT: "CS_SEM_TIMEOUT",

  // 指令拒绝（安全护栏，M1 冻结）
  INTENT_WHOLE_CLOUD: "CS_INTENT_WHOLE_CLOUD",
  INTENT_GROUND: "CS_INTENT_GROUND",
  INTENT_SEMANTIC_NOT_READY: "CS_INTENT_SEM_NOT_READY",
  INTENT_LOW_CONFIDENCE: "CS_INTENT_LOW_CONF",
  INTENT_ZERO_MATCH: "CS_INTENT_ZERO_MATCH",
  INTENT_UNKNOWN: "CS_INTENT_UNKNOWN",
} as const;

export type CsErrorCode = (typeof CsErrorCode)[keyof typeof CsErrorCode];

export interface SerializedCsError {
  code: CsErrorCode;
  message: string;
  detail?: string;
}

export class CsError extends Error {
  readonly code: CsErrorCode;
  readonly detail?: string;

  constructor(code: CsErrorCode, message: string, detail?: string) {
    super(message);
    this.name = "CsError";
    this.code = code;
    this.detail = detail;
  }

  toJSON(): SerializedCsError {
    return { code: this.code, message: this.message, detail: this.detail };
  }
}

export function isCsError(value: unknown): value is CsError {
  return value instanceof CsError;
}

export function isSerializedCsError(value: unknown): value is SerializedCsError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as SerializedCsError).code === "string" &&
    (value as SerializedCsError).code.startsWith("CS_")
  );
}

/** worker 侧统一出口：把任意异常收敛成可序列化错误。 */
export function toSerializedError(error: unknown): SerializedCsError {
  if (isCsError(error)) return error.toJSON();
  if (error instanceof DOMException && error.name === "AbortError") {
    return { code: CsErrorCode.CANCELLED, message: "已取消" };
  }
  return {
    code: CsErrorCode.INTERNAL,
    message: error instanceof Error ? error.message : String(error),
  };
}

/** 主线程统一入口：把 worker 错误还原成 CsError，便于 UI 分支。 */
export function fromSerializedError(error: SerializedCsError): CsError {
  return new CsError(error.code, error.message, error.detail);
}

// typecheck-gate probe (temporary, will be reverted)
export const TYPE_GATE_PROBE: number = "not-a-number";
