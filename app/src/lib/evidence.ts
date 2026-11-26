import { makeEvidenceMeta } from "./candidateMeta";
import { POOL_MIN_POINTS, runEvidencePool } from "./denoisePool";
import { addFloorCandidates } from "./floorLayers";
import type { CandidateMeta, CloudData, EvidenceStats, Vec3 } from "./types";

export type EvidencePreset = "dense_indoor" | "sparse_aerial";

export function evidencePresetFor(voxelSize: number | undefined): EvidencePreset {
  return (voxelSize ?? 0) >= 0.3 ? "sparse_aerial" : "dense_indoor";
}

export interface EvidenceProgress {
  stage: "index" | "ground" | "prepare" | "denoise" | "finish";
  state: "start" | "done";
  ms?: number;
  memoryMiB?: number;
}

export interface EvidenceGroundStats {
  pointCount: number;
  flagged: number;
  rorFlagged: number;
  emsFlagged: number;
  groundWidth: number;
  groundHeight: number;
  occupiedCells: number;
  filledCells: number;
  rejectedLowCells: number;
  groundPoints: number;
  belowGroundPoints: number;
  meanHag: number;
  minHag: number;
  maxHag: number;
}

export interface EvidenceResult {
  flags: Uint8Array;
  reasons: Uint8Array;
  hag: Float32Array;
  histogram: Uint32Array;
  histMin: number;
  histMax: number;
  stats: EvidenceGroundStats;
  timings: EvidenceStats["timings"];
  memoryPeakMiB: number;
}

interface WorkerStageMessage extends EvidenceProgress {
  type: "stage";
  runId: number;
}

interface WorkerResultMessage extends EvidenceResult {
  type: "result";
  runId: number;
}

interface WorkerErrorMessage {
  type: "error";
  runId: number;
  message: string;
}

type WorkerMessage = WorkerStageMessage | WorkerResultMessage | WorkerErrorMessage;

const REASON_SOR = 1 << 0;
const REASON_ROR = 1 << 1;
const REASON_EMS = 1 << 2;

let nextRunId = 1;

export function runEvidence(
  positions: Float32Array,
  preset: EvidencePreset,
  onProgress?: (progress: EvidenceProgress) => void,
  signal?: AbortSignal,
): Promise<EvidenceResult> {
  if (signal?.aborted) return Promise.reject(abortError());
  if (positions.length / 3 >= POOL_MIN_POINTS) {
    return runEvidencePool(positions, preset, onProgress, signal);
  }
  const runId = nextRunId++;
  const worker = new Worker(new URL("../workers/evidence.worker.ts", import.meta.url), {
    type: "module",
  });
  const copy = new Float32Array(positions);

  return new Promise<EvidenceResult>((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return false;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
      return true;
    };
    const fail = (error: unknown) => {
      if (!finish()) return;
      reject(error);
    };
    const onAbort = () => fail(abortError());

    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onerror = (event) => {
      fail(new Error(event.message || "WASM 初筛 Worker 初始化失败"));
    };
    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data;
      if (!message || message.runId !== runId) return;
      if (message.type === "stage") {
        onProgress?.({
          stage: message.stage,
          state: message.state,
          ms: message.ms,
          memoryMiB: message.memoryMiB,
        });
        return;
      }
      if (message.type === "error") {
        fail(new Error(message.message));
        return;
      }
      if (message.type === "result") {
        if (!finish()) return;
        resolve(message);
      }
    };
    worker.postMessage(
      {
        type: "run",
        runId,
        positions: copy,
        preset,
      },
      [copy.buffer],
    );
  });
}

export function applyEvidence(cloud: CloudData, result: EvidenceResult, preset: EvidencePreset): CandidateMeta[] {
  const { count, positions } = cloud;
  if (result.flags.length !== count || result.reasons.length !== count || result.hag.length !== count) {
    throw new Error(
      `WASM 初筛输出长度不匹配：${result.flags.length}/${result.reasons.length}/${result.hag.length} vs ${count}`,
    );
  }

  const groups = [
    {
      id: 1,
      key: "flyer",
      name: "稀疏离群点",
      subtitle: "ROR · 0.5m 邻域低支撑",
      reason: "精确物理半径邻域计数低于阈值；孤立点 PCA 无效是正确行为，曲率不参与删除判定。",
      color: "#f59e0b",
      evidence: "精确 ROR",
      count: 0,
    },
    {
      id: 2,
      key: "layer",
      name: "离地异常层",
      subtitle: "EMS · 局部 HAG 模态外",
      reason: "5m core + 1m halo 的局部 HAG 直方图中落在主模态之外，满足支撑与占比约束。",
      color: "#22d3ee",
      evidence: "精确 EMS",
      count: 0,
    },
    {
      id: 3,
      key: "mixed",
      name: "复合证据",
      subtitle: "ROR + EMS · 双证据",
      reason: "同时满足稀疏邻域与离地异常层条件，证据最强，建议优先复核。",
      color: "#f472b6",
      evidence: "精确 ROR+EMS",
      count: 0,
    },
  ];

  for (let i = 0; i < count; i++) {
    if (!result.flags[i]) continue;
    const reason = result.reasons[i];
    const ems = (reason & REASON_EMS) !== 0;
    const ror = (reason & REASON_ROR) !== 0;
    const sor = (reason & REASON_SOR) !== 0;
    if (ems && (ror || sor)) groups[2].count++;
    else if (ems) groups[1].count++;
    else groups[0].count++;
  }

  const indices = groups.map((group) => new Uint32Array(group.count));
  const mins: Vec3[] = groups.map(() => [Infinity, Infinity, Infinity]);
  const maxs: Vec3[] = groups.map(() => [-Infinity, -Infinity, -Infinity]);
  const cursors = [0, 0, 0];
  for (let i = 0; i < count; i++) {
    if (!result.flags[i]) continue;
    const reason = result.reasons[i];
    const ems = (reason & REASON_EMS) !== 0;
    const ror = (reason & REASON_ROR) !== 0;
    const sor = (reason & REASON_SOR) !== 0;
    const group = ems && (ror || sor) ? 2 : ems ? 1 : 0;
    indices[group][cursors[group]++] = i;
  }

  const candidate = new Uint8Array(count);
  const candidateIndices = new Map<number, Uint32Array>();
  const candidates: CandidateMeta[] = [];
  groups.forEach((group, groupIndex) => {
    if (!group.count) return;
    const groupIndices = indices[groupIndex];
    const min = mins[groupIndex];
    const max = maxs[groupIndex];
    for (let k = 0; k < groupIndices.length; k++) {
      const i = groupIndices[k];
      candidate[i] = group.id;
      const x = positions[i * 3];
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2];
      if (x < min[0]) min[0] = x;
      if (y < min[1]) min[1] = y;
      if (z < min[2]) min[2] = z;
      if (x > max[0]) max[0] = x;
      if (y > max[1]) max[1] = y;
      if (z > max[2]) max[2] = z;
    }
    candidateIndices.set(group.id, groupIndices);
    candidates.push(makeEvidenceMeta(group, group.count, min, max, group.key !== "mixed"));
  });

  candidates.sort((a, b) => b.count - a.count);
  cloud.flags = result.flags;
  cloud.reasons = result.reasons;
  cloud.hag = result.hag;
  cloud.candidate = candidate;
  cloud.candidateIndices = candidateIndices;
  cloud.meta.candidates = candidates;
  cloud.meta.floorZ = estimateFloorZ(positions, result.hag, count, cloud.meta.bounds.min[2]);
  cloud.evidence = {
    flagged: result.stats.flagged,
    rorFlagged: result.stats.rorFlagged,
    emsFlagged: result.stats.emsFlagged,
    mixedFlagged: groups[2].count,
    groundPoints: result.stats.groundPoints,
    belowGroundPoints: result.stats.belowGroundPoints,
    meanHag: result.stats.meanHag,
    minHag: result.stats.minHag,
    maxHag: result.stats.maxHag,
    histogram: result.histogram,
    histMin: result.histMin,
    histMax: result.histMax,
    timings: result.timings,
    memoryPeakMiB: result.memoryPeakMiB,
  };
  if (preset === "dense_indoor") addFloorCandidates(cloud);
  return candidates;
}

function estimateFloorZ(positions: Float32Array, hag: Float32Array, count: number, fallback: number): number {
  if (!count) return fallback;
  const stride = Math.max(1, Math.floor(count / 50_000));
  const samples: number[] = [];
  for (let i = 0; i < count; i += stride) {
    const value = positions[i * 3 + 2] - hag[i];
    if (Number.isFinite(value)) samples.push(value);
  }
  if (!samples.length) return fallback;
  samples.sort((a, b) => a - b);
  return samples[samples.length >> 1];
}

function abortError(): DOMException {
  return new DOMException("初筛已取消", "AbortError");
}