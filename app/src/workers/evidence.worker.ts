import init, { Day6Pipeline, cs_browser_memory_bytes } from "../wasm/cs-browser/cs_browser.js";

interface RunMessage {
  type: "run";
  runId: number;
  positions: Float32Array;
  preset: "dense_indoor" | "sparse_aerial";
}

interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<RunMessage>) => void) | null;
}

const ctx = self as unknown as WorkerScope;

let wasmReady: Promise<unknown> | null = null;

function ensureWasm() {
  if (!wasmReady) wasmReady = init();
  return wasmReady;
}

function stage(
  runId: number,
  name: "index" | "ground" | "denoise" | "finish",
  state: "start" | "done",
  ms?: number,
  memoryMiB?: number,
) {
  ctx.postMessage({ type: "stage", runId, stage: name, state, ms, memoryMiB });
}

ctx.onmessage = async (event: MessageEvent<RunMessage>) => {
  const message = event.data;
  if (!message || message.type !== "run") return;
  const { runId, positions, preset } = message;

  let pipeline: Day6Pipeline | null = null;
  try {
    await ensureWasm();
    let memoryPeakMiB = cs_browser_memory_bytes() / 1048576;
    const observeMemory = () => {
      memoryPeakMiB = Math.max(memoryPeakMiB, cs_browser_memory_bytes() / 1048576);
    };

    pipeline = new Day6Pipeline(positions, preset);

    stage(runId, "index", "start", undefined, memoryPeakMiB);
    let started = performance.now();
    pipeline.build_index();
    const indexMs = performance.now() - started;
    observeMemory();
    stage(runId, "index", "done", indexMs, memoryPeakMiB);

    stage(runId, "ground", "start", undefined, memoryPeakMiB);
    started = performance.now();
    pipeline.fit_ground();
    const groundMs = performance.now() - started;
    observeMemory();
    stage(runId, "ground", "done", groundMs, memoryPeakMiB);

    stage(runId, "denoise", "start", undefined, memoryPeakMiB);
    started = performance.now();
    pipeline.denoise();
    const denoiseMs = performance.now() - started;
    observeMemory();
    stage(runId, "denoise", "done", denoiseMs, memoryPeakMiB);

    const pointCount = pipeline.point_count();
    const flagged = pipeline.flagged();
    const rorFlagged = pipeline.ror_flagged();
    const emsFlagged = pipeline.ems_flagged();
    const stats = {
      pointCount,
      flagged,
      rorFlagged,
      emsFlagged,
      groundWidth: pipeline.ground_width(),
      groundHeight: pipeline.ground_height(),
      occupiedCells: pipeline.occupied_cells(),
      filledCells: pipeline.filled_cells(),
      rejectedLowCells: pipeline.rejected_low_cells(),
      groundPoints: pipeline.ground_points(),
      belowGroundPoints: pipeline.below_ground_points(),
      meanHag: pipeline.mean_hag(),
      minHag: pipeline.min_hag(),
      maxHag: pipeline.max_hag(),
    };

    stage(runId, "finish", "start", undefined, memoryPeakMiB);
    started = performance.now();
    const outputs = pipeline.finish();
    const flags = outputs.take_flags();
    const reasons = outputs.take_reasons();
    const hag = outputs.take_hag();
    const histogram = outputs.histogram();
    const histMin = outputs.hist_min();
    const histMax = outputs.hist_max();
    outputs.free();
    const finishMs = performance.now() - started;
    pipeline.free();
    pipeline = null;
    observeMemory();
    stage(runId, "finish", "done", finishMs, memoryPeakMiB);

    ctx.postMessage(
      {
        type: "result",
        runId,
        flags,
        reasons,
        hag,
        histogram,
        histMin,
        histMax,
        stats,
        timings: {
          indexMs,
          groundMs,
          denoiseMs,
          finishMs,
          totalMs: indexMs + groundMs + denoiseMs + finishMs,
        },
        memoryPeakMiB,
      },
      [flags.buffer, reasons.buffer, hag.buffer, histogram.buffer],
    );
  } catch (error) {
    pipeline?.free();
    const message = error instanceof Error ? error.message : String(error);
    ctx.postMessage({ type: "error", runId, message });
  }
};