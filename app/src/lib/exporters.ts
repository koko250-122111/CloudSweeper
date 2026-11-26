import type { CloudData } from "./types";

const LAS_SCALE = 0.0001;

function writeAscii(view: DataView, offset: number, text: string, length: number) {
  for (let i = 0; i < length; i++) {
    view.setUint8(offset + i, i < text.length ? text.charCodeAt(i) & 0x7f : 0);
  }
}

export function exportLas(data: CloudData): Blob {
  let alive = 0;
  for (let i = 0; i < data.count; i++) if (data.alive[i]) alive++;
  if (alive === 0) throw new Error("没有可导出的点");

  const headerSize = 227;
  const hasColor = !!data.colors;
  const recordLength = hasColor ? 26 : 20;
  const buffer = new ArrayBuffer(headerSize + alive * recordLength);
  const view = new DataView(buffer);
  const p = data.positions;

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let k = 0;
  for (let i = 0; i < data.count; i++) {
    if (!data.alive[i]) continue;
    const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    k++;
  }
  if (k === 0) throw new Error("没有可导出的点");

  writeAscii(view, 0, "LASF", 4);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  for (let i = 8; i < 24; i++) view.setUint8(i, 0);
  view.setUint8(24, 1);
  view.setUint8(25, 2);
  writeAscii(view, 26, "CloudSweeper", 32);
  writeAscii(view, 58, "CloudSweeper 0.1 (web)", 32);
  const now = new Date();
  const start = new Date(now.getFullYear(), 0, 0);
  const dayOfYear = Math.floor((now.getTime() - start.getTime()) / 86400000);
  view.setUint16(90, dayOfYear, true);
  view.setUint16(92, now.getFullYear(), true);
  view.setUint16(94, headerSize, true);
  view.setUint32(96, headerSize, true);
  view.setUint32(100, 0, true);
  view.setUint8(104, hasColor ? 2 : 0);
  view.setUint16(105, recordLength, true);
  view.setUint32(107, alive, true);
  view.setUint32(111, alive, true);
  for (let i = 1; i < 5; i++) view.setUint32(111 + i * 4, 0, true);
  view.setFloat64(131, LAS_SCALE, true);
  view.setFloat64(139, LAS_SCALE, true);
  view.setFloat64(147, LAS_SCALE, true);
  view.setFloat64(155, 0, true);
  view.setFloat64(163, 0, true);
  view.setFloat64(171, 0, true);
  view.setFloat64(179, maxX, true);
  view.setFloat64(187, minX, true);
  view.setFloat64(195, maxY, true);
  view.setFloat64(203, minY, true);
  view.setFloat64(211, maxZ, true);
  view.setFloat64(219, minZ, true);

  k = 0;
  for (let i = 0; i < data.count; i++) {
    if (!data.alive[i]) continue;
    const at = headerSize + k * recordLength;
    const x = Math.round(p[i * 3] / LAS_SCALE);
    const y = Math.round(p[i * 3 + 1] / LAS_SCALE);
    const z = Math.round(p[i * 3 + 2] / LAS_SCALE);
    view.setInt32(at, x, true);
    view.setInt32(at + 4, y, true);
    view.setInt32(at + 8, z, true);
    view.setUint16(at + 12, data.intensity[i] * 257, true);
    view.setUint8(at + 14, 0x09);
    view.setUint8(at + 15, 0);
    view.setUint8(at + 16, 0);
    view.setUint8(at + 17, 0);
    view.setUint16(at + 18, 0, true);
    if (hasColor && data.colors) {
      view.setUint16(at + 20, data.colors[i * 3] * 257, true);
      view.setUint16(at + 22, data.colors[i * 3 + 1] * 257, true);
      view.setUint16(at + 24, data.colors[i * 3 + 2] * 257, true);
    }
    k++;
  }

  return new Blob([buffer], { type: "application/octet-stream" });
}

export function exportPly(data: CloudData): Blob {
  let alive = 0;
  for (let i = 0; i < data.count; i++) if (data.alive[i]) alive++;
  if (alive === 0) throw new Error("没有可导出的点");

  const header = [
    "ply",
    "format binary_little_endian 1.0",
    "comment CloudSweeper export",
    `element vertex ${alive}`,
    "property float x",
    "property float y",
    "property float z",
    "property uchar intensity",
    ...(data.colors ? ["property uchar red", "property uchar green", "property uchar blue"] : []),
    "end_header",
    "",
  ].join("\n");
  const headerBytes = new TextEncoder().encode(header);
  const hasColor = !!data.colors;
  const stride = hasColor ? 16 : 13;
  const buffer = new ArrayBuffer(headerBytes.byteLength + alive * stride);
  new Uint8Array(buffer).set(headerBytes);
  const view = new DataView(buffer);
  const p = data.positions;
  let k = 0;
  for (let i = 0; i < data.count; i++) {
    if (!data.alive[i]) continue;
    const at = headerBytes.byteLength + k * stride;
    view.setFloat32(at, p[i * 3], true);
    view.setFloat32(at + 4, p[i * 3 + 1], true);
    view.setFloat32(at + 8, p[i * 3 + 2], true);
    view.setUint8(at + 12, data.intensity[i]);
    if (hasColor && data.colors) {
      view.setUint8(at + 13, data.colors[i * 3]);
      view.setUint8(at + 14, data.colors[i * 3 + 1]);
      view.setUint8(at + 15, data.colors[i * 3 + 2]);
    }
    k++;
  }
  return new Blob([buffer], { type: "application/octet-stream" });
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function timestampName(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}