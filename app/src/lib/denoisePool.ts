import type { EvidencePreset, EvidenceProgress, EvidenceResult } from "./evidence";

export const POOL_MIN_POINTS = 200_000;

const REASON_ROR = 1 << 1;
const REASON_EMS = 1 << 2;

interface CoordinatorStage {
  type: "stage";
  runId: number;
  stage: "index" | "ground" | "prepare";
  state: "start" | "done";
  ms?: number;
  memoryMiB?: number;
}

interface PreparedMessage {
  type: "prepared";
  runId: number;
  tileCount: number;
  fallbackUsed: boolean;
  timings: { indexMs: number; groundMs: number; prepareMs: number; totalMs: number };
  memory: { peakMiB: number };
}

interface TileTask {
  taskId: number;
  coreCount: number;
  positions: Float32Array;
  hag: Float32Array;
  coreIds: Uint32Array;
  fallbackFlags: Uint8Array;
  fallbackScores: Float32Array;
}

interface TileBatchMessage {
  type: "tile-batch";
  runId: number;
  tasks: TileTask[];
  tileCount: number;
}

interface SummaryMessage {
  type: "summary";
  runId: number;
  pointCount: number;
  hag: Float32Array;
  histogram: Uint32Array;
  histMin: number;
  histMax: number;
  timings: { finishMs: number };
  ground: {
    width: number;
    height: number;
    occupiedCells: number;
    filledCells: number;
    rejectedLowCells: number;
    groundPoints: number;
    belowGroundPoints: number;
    meanHag: number;
    minHag: number;
    maxHag: number;
  };
}

interface CoordinatorReady {
  type: "ready";
  role: "coordinator";
  memoryBytes: number;
}

interface CoordinatorError {
  type: "error";
  runId?: number;
  message: string;
}

type CoordinatorMessage =
  | CoordinatorReady
  | CoordinatorError
  | CoordinatorStage
  | PreparedMessage
  | TileBatchMessage
  | SummaryMessage;

interface TileReady {
  type: "ready";
  role: "tile";
  memoryBytes: number;
}

interface TileDone {
  type: "tile-done";
  runId: number;
  taskId: number;
  coreCount: number;
  flags: Uint8Array;
  reasons: Uint8Array;
  stats: { flagged: number; rorFlagged: number; emsFlagged: number };
  kernelMs: number;
  memoryPeakMiB: number;
}

interface TileError {
  type: "error";
  runId?: number;
  taskId?: number;
  message: string;
}

type TileMessage = TileReady | TileError | TileDone;

interface TileEntry {
  id: number;
  worker: Worker;
  ready: boolean;
  busy: boolean;
  peakMiB: number;
}

interface Dispatch {
  entry: TileEntry;
  coreIds: Uint32Array;
  coreCount: number;
}

let nextRunId = 1;

export function poolSizeFor(pointCount: number): number {
  const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 4 : 4;
  const wanted = Math.max(4, Math.min(8, cores - 1));
  return Math.max(2, Math.min(wanted, Math.ceil(pointCount / 150_000)));
}

export function runEvidencePool(
  positions: Float32Array,
  preset: EvidencePreset,
  onProgress?: (progress: EvidenceProgress) => void,
  signal?: AbortSignal,
): Promise<EvidenceResult> {
  if (signal?.aborted) return Promise.reject(abortError());
  const count = positions.length / 3;
  if (!count) return Promise.reject(new Error("点云为空"));
  const runId = nextRunId++;
  const poolSize = poolSizeFor(count);
  const copy = new Float32Array(positions);
  const flags = new Uint8Array(count);
  const reasons = new Uint8Array(count);

  const coordinator = new Worker(
    new URL("../workers/denoise-coordinator.worker.ts", import.meta.url),
    { type: "module" },
  );
  const entries: TileEntry[] = [];
  for (let id = 0; id < poolSize; id += 1) {
    entries.push({
      id,
      worker: new Worker(new URL("../workers/denoise-tile.worker.ts", import.meta.url), {
        type: "module",
      }),
      ready: false,
      busy: false,
      peakMiB: 0,
    });
  }

  return new Promise<EvidenceResult>((resolve, reject) => {
    let settled = false;
    let coordinatorReady = false;
    let tileReadyCount = 0;
    let prepared: PreparedMessage | null = null;
    let preparedAt = 0;
    let denoiseWallMs = 0;
    let totalTiles = 0;
    let requestedTiles = 0;
    let completedTiles = 0;
    let batchPending = false;
    let finishSent = false;
    let coordinatorPeakMiB = 0;
    let flaggedCount = 0;
    let rorCount = 0;
    let emsCount = 0;
    const idle: TileEntry[] = [];
    const pending: TileTask[] = [];
    const inFlight = new Map<number, Dispatch>();

    const terminate = () => {
      coordinator.terminate();
      for (const entry of entries) entry.worker.terminate();
      entries.length = 0;
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      terminate();
      reject(error);
    };
    const succeed = (result: EvidenceResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      terminate();
      resolve(result);
    };
    const onAbort = () => fail(abortError());

    signal?.addEventListener("abort", onAbort, { once: true });

    const maybeStart = () => {
      if (settled || prepared || !coordinatorReady || tileReadyCount < poolSize) return;
      coordinator.postMessage(
        { type: "prepare", runId, positions: copy, preset },
        [copy.buffer],
      );
    };

    const requestTiles = () => {
      if (settled || !prepared || finishSent || batchPending) return;
      if (requestedTiles >= totalTiles) return;
      const free = idle.length - pending.length;
      if (free <= 0) return;
      const want = Math.min(free, totalTiles - requestedTiles);
      if (want <= 0) return;
      batchPending = true;
      coordinator.postMessage({ type: "request-tiles", runId, count: want });
    };

    const dispatchPending = () => {
      while (pending.length > 0 && idle.length > 0) {
        const task = pending.shift()!;
        const entry = idle.shift()!;
        entry.busy = true;
        inFlight.set(task.taskId, {
          entry,
          coreIds: task.coreIds,
          coreCount: task.coreCount,
        });
        entry.worker.postMessage(
          {
            type: "tile",
            runId,
            taskId: task.taskId,
            coreCount: task.coreCount,
            preset,
            positions: task.positions,
            hag: task.hag,
            fallbackFlags: task.fallbackFlags,
            fallbackScores: task.fallbackScores,
          },
          [task.positions.buffer, task.hag.buffer, task.fallbackFlags.buffer, task.fallbackScores.buffer],
        );
      }
    };

    const finishAll = () => {
      if (finishSent) return;
      finishSent = true;
      denoiseWallMs = performance.now() - preparedAt;
      onProgress?.({ stage: "denoise", state: "done", ms: denoiseWallMs, memoryMiB: coordinatorPeakMiB });
      onProgress?.({ stage: "finish", state: "start" });
      coordinator.postMessage({ type: "finish", runId });
    };

    coordinator.onerror = (event) => {
      fail(new Error(event.message || "协调者 Worker 初始化失败"));
    };
    coordinator.onmessage = (event: MessageEvent<CoordinatorMessage>) => {
      const message = event.data;
      if (!message) return;
      if (message.type === "ready") {
        coordinatorReady = true;
        maybeStart();
        return;
      }
      if (message.type === "error") {
        if (message.runId === undefined || message.runId === runId) fail(new Error(message.message));
        return;
      }
      if (settled || message.runId !== runId) return;
      if (message.type === "stage") {
        if (message.state === "done" && message.memoryMiB) {
          coordinatorPeakMiB = Math.max(coordinatorPeakMiB, message.memoryMiB);
        }
        onProgress?.({
          stage: message.stage,
          state: message.state,
          ms: message.ms,
          memoryMiB: message.memoryMiB,
        });
        return;
      }
      if (message.type === "prepared") {
        prepared = message;
        preparedAt = performance.now();
        totalTiles = message.tileCount;
        coordinatorPeakMiB = Math.max(coordinatorPeakMiB, message.memory.peakMiB);
        onProgress?.({ stage: "prepare", state: "done", ms: message.timings.prepareMs });
        if (!totalTiles) {
          fail(new Error("Tile 规划为空"));
          return;
        }
        onProgress?.({ stage: "denoise", state: "start", memoryMiB: coordinatorPeakMiB });
        requestTiles();
        return;
      }
      if (message.type === "tile-batch") {
        batchPending = false;
        requestedTiles += message.tasks.length;
        if (!message.tasks.length && completedTiles < totalTiles) {
          fail(new Error("协调者返回了空 Tile 批次"));
          return;
        }
        for (const task of message.tasks) pending.push(task);
        dispatchPending();
        requestTiles();
        return;
      }
      if (message.type === "summary") {
        onProgress?.({ stage: "finish", state: "done", ms: message.timings.finishMs });
        const poolPeakMiB = entries.reduce((sum, entry) => sum + entry.peakMiB, 0);
        const timings = {
          indexMs: prepared?.timings.indexMs ?? 0,
          groundMs: prepared?.timings.groundMs ?? 0,
          prepareMs: prepared?.timings.prepareMs ?? 0,
          denoiseMs: denoiseWallMs,
          denoiseWallMs,
          finishMs: message.timings.finishMs,
          totalMs:
            (prepared?.timings.indexMs ?? 0) +
            (prepared?.timings.groundMs ?? 0) +
            (prepared?.timings.prepareMs ?? 0) +
            denoiseWallMs +
            message.timings.finishMs,
          poolSize,
          tileCount: totalTiles,
        };
        if (message.pointCount !== count) {
          fail(new Error(`并发输出点数不一致：${message.pointCount} vs ${count}`));
          return;
        }
        succeed({
          flags,
          reasons,
          hag: message.hag,
          histogram: message.histogram,
          histMin: message.histMin,
          histMax: message.histMax,
          stats: {
            pointCount: message.pointCount,
            flagged: flaggedCount,
            rorFlagged: rorCount,
            emsFlagged: emsCount,
            groundWidth: message.ground.width,
            groundHeight: message.ground.height,
            occupiedCells: message.ground.occupiedCells,
            filledCells: message.ground.filledCells,
            rejectedLowCells: message.ground.rejectedLowCells,
            groundPoints: message.ground.groundPoints,
            belowGroundPoints: message.ground.belowGroundPoints,
            meanHag: message.ground.meanHag,
            minHag: message.ground.minHag,
            maxHag: message.ground.maxHag,
          },
          timings,
          memoryPeakMiB: coordinatorPeakMiB + poolPeakMiB,
        });
      }
    };

    for (const entry of entries) {
      entry.worker.onerror = (event) => {
        fail(new Error(event.message || `Tile Worker ${entry.id} 初始化失败`));
      };
      entry.worker.onmessage = (event: MessageEvent<TileMessage>) => {
        const message = event.data;
        if (!message) return;
        if (message.type === "ready") {
          entry.ready = true;
          entry.peakMiB = Math.max(entry.peakMiB, message.memoryBytes / (1024 * 1024));
          tileReadyCount += 1;
          idle.push(entry);
          maybeStart();
          return;
        }
        if (message.type === "error") {
          if (message.runId === undefined || message.runId === runId) {
            fail(new Error(message.message));
          }
          return;
        }
        if (settled || message.runId !== runId) return;
        const dispatch = inFlight.get(message.taskId);
        if (!dispatch) {
          fail(new Error(`缺少 Tile ${message.taskId} 的调度记录`));
          return;
        }
        if (
          message.coreCount !== dispatch.coreCount ||
          message.flags.length !== dispatch.coreCount ||
          message.reasons.length !== dispatch.coreCount
        ) {
          fail(new Error(`Tile ${message.taskId} 返回长度不一致`));
          return;
        }
        inFlight.delete(message.taskId);
        const coreIds = dispatch.coreIds;
        for (let k = 0; k < message.coreCount; k += 1) {
          const index = coreIds[k];
          if (!message.flags[k]) continue;
          flags[index] = 1;
          reasons[index] = message.reasons[k];
          flaggedCount += 1;
          if ((message.reasons[k] & REASON_ROR) !== 0) rorCount += 1;
          if ((message.reasons[k] & REASON_EMS) !== 0) emsCount += 1;
        }
        entry.peakMiB = Math.max(entry.peakMiB, message.memoryPeakMiB);
        entry.busy = false;
        completedTiles += 1;
        idle.push(entry);
        if (completedTiles === totalTiles) {
          finishAll();
          return;
        }
        dispatchPending();
        requestTiles();
      };
    }

    // poolSize entry workers may report ready before the coordinator; maybeStart covers both orders.
    if (poolSize === 0) fail(new Error("无法创建 Tile Worker"));
  });
}

function abortError(): DOMException {
  return new DOMException("初筛已取消", "AbortError");
}