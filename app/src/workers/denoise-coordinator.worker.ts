import init, { Day7Coordinator, cs_browser_memory_bytes } from "../wasm/cs-browser/cs_browser.js";

interface PrepareMessage {
  type: "prepare";
  runId: number;
  positions: Float32Array;
  preset: string;
}
interface RequestTilesMessage {
  type: "request-tiles";
  runId: number;
  count: number;
}
interface FinishMessage {
  type: "finish";
  runId: number;
}

type IncomingMessage = PrepareMessage | RequestTilesMessage | FinishMessage;

interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<IncomingMessage>) => void) | null;
}

const ctx = self as unknown as WorkerScope;
let pipeline: Day7Coordinator | null = null;
let nextOrdinal = 0;
let tileCount = 0;

const wasmReady = init()
  .then(() => {
    ctx.postMessage({
      type: "ready",
      role: "coordinator",
      memoryBytes: cs_browser_memory_bytes(),
    });
  })
  .catch((error) => {
    ctx.postMessage({ type: "error", message: errorText(error) });
    throw error;
  });

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function memoryMiB(): number {
  return cs_browser_memory_bytes() / (1024 * 1024);
}

function postStage(runId: number, stage: string, state: "start" | "done", extra: Record<string, number> = {}) {
  ctx.postMessage({ type: "stage", runId, stage, state, ...extra });
}

ctx.onmessage = async (event) => {
  const message = event.data;
  if (!message) return;
  try {
    await wasmReady;
    if (message.type === "prepare") prepare(message);
    else if (message.type === "request-tiles") extractBatch(message);
    else if (message.type === "finish") finish(message);
  } catch (error) {
    ctx.postMessage({
      type: "error",
      runId: message.runId,
      message: errorText(error),
    });
  }
};

function prepare(message: PrepareMessage) {
  if (pipeline) throw new Error("coordinator already prepared");
  const { runId, preset } = message;
  let positions = message.positions;
  const memoryStart = memoryMiB();
  let memoryPeak = memoryStart;
  const takeMemory = () => {
    const value = memoryMiB();
    memoryPeak = Math.max(memoryPeak, value);
    return value;
  };

  postStage(runId, "index", "start", { memoryMiB: memoryStart });
  let started = performance.now();
  pipeline = new Day7Coordinator(positions, preset);
  message.positions = null as unknown as Float32Array;
  pipeline.build_index();
  const indexMs = performance.now() - started;
  const afterIndex = takeMemory();
  postStage(runId, "index", "done", { ms: indexMs, memoryMiB: afterIndex });

  postStage(runId, "ground", "start");
  started = performance.now();
  pipeline.fit_ground();
  const groundMs = performance.now() - started;
  const afterGround = takeMemory();
  postStage(runId, "ground", "done", { ms: groundMs, memoryMiB: afterGround });

  postStage(runId, "prepare", "start");
  started = performance.now();
  tileCount = pipeline.prepare_tiles();
  const prepareMs = performance.now() - started;
  const afterPrepare = takeMemory();
  nextOrdinal = 0;
  ctx.postMessage({
    type: "prepared",
    runId,
    tileCount,
    fallbackUsed: pipeline.uses_global_fallback(),
    timings: {
      indexMs,
      groundMs,
      prepareMs,
      totalMs: indexMs + groundMs + prepareMs,
    },
    memory: {
      startMiB: memoryStart,
      afterIndexMiB: afterIndex,
      afterGroundMiB: afterGround,
      afterPrepareMiB: afterPrepare,
      peakMiB: memoryPeak,
    },
  });
}

function extractBatch(message: RequestTilesMessage) {
  if (!pipeline) throw new Error("coordinator not prepared");
  const { runId, count } = message;
  const started = performance.now();
  const requested = Math.max(1, Math.min(count, tileCount - nextOrdinal));
  const tasks: unknown[] = [];
  const transfers: Transferable[] = [];
  for (let index = 0; index < requested; index += 1) {
    const task = pipeline.tile(nextOrdinal);
    nextOrdinal += 1;
    const positions = task.take_positions();
    const hag = task.take_hag();
    const coreIds = task.take_core_ids();
    const fallbackFlags = task.take_fallback_flags();
    const fallbackScores = task.take_fallback_scores();
    const payload = {
      taskId: task.tile_id(),
      coreCount: task.core_count(),
      positions,
      hag,
      coreIds,
      fallbackFlags,
      fallbackScores,
    };
    task.free();
    tasks.push(payload);
    transfers.push(positions.buffer, hag.buffer, coreIds.buffer);
    if (fallbackFlags.byteLength > 0) transfers.push(fallbackFlags.buffer);
    if (fallbackScores.byteLength > 0) transfers.push(fallbackScores.buffer);
  }
  const extractMs = performance.now() - started;
  ctx.postMessage(
    {
      type: "tile-batch",
      runId,
      tasks,
      remaining: tileCount - nextOrdinal,
      tileCount,
      extractMs,
    },
    transfers,
  );
}

function finish(message: FinishMessage) {
  if (!pipeline) throw new Error("coordinator not prepared");
  const started = performance.now();
  const summary = pipeline.finish();
  const hag = summary.take_hag();
  const histogram = summary.histogram();
  const data = {
    type: "summary",
    runId: message.runId,
    pointCount: summary.point_count(),
    hag,
    histogram,
    histMin: summary.hist_min(),
    histMax: summary.hist_max(),
    timings: { finishMs: performance.now() - started },
    ground: {
      width: summary.ground_width(),
      height: summary.ground_height(),
      occupiedCells: summary.occupied_cells(),
      filledCells: summary.filled_cells(),
      rejectedLowCells: summary.rejected_low_cells(),
      groundPoints: summary.ground_points(),
      belowGroundPoints: summary.below_ground_points(),
      meanHag: summary.mean_hag(),
      minHag: summary.min_hag(),
      maxHag: summary.max_hag(),
    },
  };
  summary.free();
  pipeline.free();
  pipeline = null;
  ctx.postMessage(data, [hag.buffer, histogram.buffer]);
}