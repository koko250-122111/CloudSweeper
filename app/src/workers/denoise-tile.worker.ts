import init, { denoise_tile_wasm, denoise_memory_bytes } from "../wasm/cs-denoise/cs_denoise.js";

interface TileMessage {
  type: "tile";
  runId: number;
  taskId: number;
  positions: Float32Array;
  hag: Float32Array;
  coreCount: number;
  preset: string;
  fallbackFlags: Uint8Array;
  fallbackScores: Float32Array;
}

interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<TileMessage>) => void) | null;
}

const ctx = self as unknown as WorkerScope;
let peakMiB = 0;

function memoryMiB(): number {
  const value = denoise_memory_bytes() / (1024 * 1024);
  peakMiB = Math.max(peakMiB, value);
  return value;
}

const wasmReady = init()
  .then(() => {
    memoryMiB();
    ctx.postMessage({
      type: "ready",
      role: "tile",
      memoryBytes: peakMiB * 1024 * 1024,
    });
  })
  .catch((error) => {
    ctx.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
    throw error;
  });

ctx.onmessage = async (event) => {
  const message = event.data;
  if (!message || message.type !== "tile") return;
  try {
    await wasmReady;
    const started = performance.now();
    const { runId, taskId, coreCount, preset } = message;
    const positions = message.positions;
    const hag = message.hag;
    message.positions = null as unknown as Float32Array;
    message.hag = null as unknown as Float32Array;
    const outputs = denoise_tile_wasm(
      positions,
      hag,
      coreCount,
      preset,
      message.fallbackFlags,
      message.fallbackScores,
    );
    const kernelMs = performance.now() - started;
    const flags = outputs.take_flags();
    const reasons = outputs.take_reasons();
    const stats = {
      flagged: outputs.flagged(),
      rorFlagged: outputs.ror_flagged(),
      emsFlagged: outputs.ems_flagged(),
    };
    outputs.free();
    memoryMiB();
    ctx.postMessage(
      {
        type: "tile-done",
        runId,
        taskId,
        coreCount,
        flags,
        reasons,
        stats,
        kernelMs,
        memoryPeakMiB: peakMiB,
      },
      [flags.buffer, reasons.buffer],
    );
  } catch (error) {
    ctx.postMessage({
      type: "error",
      runId: event.data?.runId,
      taskId: event.data?.taskId,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};