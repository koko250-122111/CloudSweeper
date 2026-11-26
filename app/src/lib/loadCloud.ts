import type { CloudData, DemoMeta } from "./types";

const DATA_BASE = new URL(import.meta.env.BASE_URL, window.location.href).href;
const dataUrl = (name: string) => new URL(`data/${name}`, DATA_BASE).href;

async function fetchWithProgress(
  url: string,
  fallbackTotal: number,
  onProgress?: (ratio: number, loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const res = await fetch(url, { cache: "force-cache" });
  if (!res.ok) throw new Error(`加载失败：HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || fallbackTotal;
  if (!res.body) {
    const buf = await res.arrayBuffer();
    onProgress?.(1, buf.byteLength, buf.byteLength);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress?.(Math.min(loaded / total, 0.999), loaded, total);
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress?.(1, loaded, total);
  return out.buffer;
}

export async function loadDemo(
  onProgress?: (ratio: number, loaded: number, total: number) => void,
): Promise<CloudData> {
  const metaRes = await fetch(dataUrl("demo-public-v1.json"), { cache: "force-cache" });
  if (!metaRes.ok) throw new Error("无法读取 demo-public-v1.json");
  const meta = (await metaRes.json()) as DemoMeta;
  meta.sourceKind = "demo";

  const expectedBytes = meta.count * meta.bytesPerPoint;
  const buffer = await fetchWithProgress(dataUrl("demo-public-v1.cloud"), expectedBytes, onProgress);
  if (buffer.byteLength !== expectedBytes) {
    throw new Error(`点云大小不匹配：${buffer.byteLength} / ${expectedBytes}`);
  }

  const count = meta.count;
  const positions = new Float32Array(count * 3);
  const heightT = new Float32Array(count);
  const intensity = new Uint8Array(count);
  const alive = new Uint8Array(count).fill(1);

  const u16 = new Uint16Array(buffer);
  const u8 = new Uint8Array(buffer);
  const qmin = meta.quantization.min;
  const qspan: [number, number, number] = [
    meta.quantization.max[0] - qmin[0],
    meta.quantization.max[1] - qmin[1],
    meta.quantization.max[2] - qmin[2],
  ];
  const zMin = meta.bounds.min[2];
  const zSpan = Math.max(meta.bounds.max[2] - zMin, 1e-6);
  const sx = qspan[0] / 65535;
  const sy = qspan[1] / 65535;
  const sz = qspan[2] / 65535;

  for (let i = 0; i < count; i++) {
    const p = i * 3;
    const j = i * 4;
    positions[p] = u16[j] * sx + qmin[0];
    positions[p + 1] = u16[j + 1] * sy + qmin[1];
    const z = u16[j + 2] * sz + qmin[2];
    positions[p + 2] = z;
    heightT[i] = Math.min(1, Math.max(0, (z - zMin) / zSpan));
    intensity[i] = u8[i * meta.bytesPerPoint + 6];
  }

  // Geometry only; the WASM evidence worker fills candidates and HAG.
  meta.candidates = [];
  meta.floorZ = meta.bounds.min[2];

  return {
    meta,
    count,
    positions,
    heightT,
    intensity,
    candidate: new Uint8Array(count),
    alive,
    candidateIndices: new Map<number, Uint32Array>(),
  };
}

export function formatNumber(n: number): string {
  return new Intl.NumberFormat("zh-CN").format(n);
}

export function formatCompact(n: number): string {
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万`;
  return formatNumber(n);
}