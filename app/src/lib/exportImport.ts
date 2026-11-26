/*!
 * CloudSweeper · 点云清道夫 — 2026 Qoder 高校创造力大赛参赛作品
 * © 2026 CloudSweeper. All rights reserved.
 * 本代码包含本项目特有的算法逻辑，未经作者书面授权，禁止用于任何比赛、商业产品或参赛作品抄袭。
 * Build mark: CS-2026-QODER-ORIGINAL-V1
 */
import type { CloudData, ImportInfo, PlyProp, PlySourceInfo, Vec3 } from "./types";
import { voxelKey } from "./importCloud";
import { downloadBlob, timestampName } from "./exporters";

export type ImportExportProgress = (ratio: number, stage: string) => void;

interface WritableLike {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

interface FileHandleLike {
  createWritable(): Promise<WritableLike>;
}

type PickerWindow = Window & {
  showSaveFilePicker?: (options: {
    suggestedName?: string;
    types?: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<FileHandleLike>;
};

class BlobSink {
  private chunks: Uint8Array[] = [];

  async write(chunk: Uint8Array) {
    this.chunks.push(chunk);
  }

  async close() {}

  async abort() {
    this.chunks = [];
  }

  toBlob(type: string) {
    return new Blob(this.chunks as BlobPart[], { type });
  }
}

class StreamSink {
  constructor(private writable: WritableLike) {}

  write(chunk: Uint8Array) {
    return this.writable.write(chunk);
  }

  close() {
    return this.writable.close();
  }

  abort(reason?: unknown) {
    return this.writable.abort(reason);
  }
}

type Sink = Pick<BlobSink, "write" | "close" | "abort">;

function writeAscii(view: DataView, offset: number, text: string, length: number) {
  for (let i = 0; i < length; i++) {
    view.setUint8(offset + i, i < text.length ? text.charCodeAt(i) & 0x7f : 0);
  }
}

function buildLasHeader(
  count: number,
  bounds: { min: Vec3; max: Vec3 },
  scale: Vec3,
  offset: Vec3,
  hasColor: boolean,
): Uint8Array {
  const buffer = new ArrayBuffer(227);
  const view = new DataView(buffer);
  writeAscii(view, 0, "LASF", 4);
  view.setUint8(24, 1);
  view.setUint8(25, 2);
  writeAscii(view, 26, "CloudSweeper", 32);
  writeAscii(view, 58, "CloudSweeper 0.1 (web)", 32);
  const now = new Date();
  const start = new Date(now.getFullYear(), 0, 0);
  view.setUint16(90, Math.floor((now.getTime() - start.getTime()) / 86400000), true);
  view.setUint16(92, now.getFullYear(), true);
  view.setUint16(94, 227, true);
  view.setUint32(96, 227, true);
  view.setUint32(100, 0, true);
  view.setUint8(104, hasColor ? 2 : 0);
  view.setUint16(105, hasColor ? 26 : 20, true);
  view.setUint32(107, count, true);
  view.setUint32(111, count, true);
  for (let i = 1; i < 5; i++) view.setUint32(111 + i * 4, 0, true);
  view.setFloat64(131, scale[0], true);
  view.setFloat64(139, scale[1], true);
  view.setFloat64(147, scale[2], true);
  view.setFloat64(155, offset[0], true);
  view.setFloat64(163, offset[1], true);
  view.setFloat64(171, offset[2], true);
  view.setFloat64(179, bounds.max[0], true);
  view.setFloat64(187, bounds.min[0], true);
  view.setFloat64(195, bounds.max[1], true);
  view.setFloat64(203, bounds.min[1], true);
  view.setFloat64(211, bounds.max[2], true);
  view.setFloat64(219, bounds.min[2], true);
  return new Uint8Array(buffer);
}

function buildPlyHeader(count: number, doublePrecision: boolean, hasColor: boolean): Uint8Array {
  const type = doublePrecision ? "double" : "float";
  const header = [
    "ply",
    "format binary_little_endian 1.0",
    "comment CloudSweeper export",
    `element vertex ${count}`,
    `property ${type} x`,
    `property ${type} y`,
    `property ${type} z`,
    "property uchar intensity",
    ...(hasColor ? ["property uchar red", "property uchar green", "property uchar blue"] : []),
    "end_header",
    "",
  ].join("\n");
  return new TextEncoder().encode(header);
}

function readPlyProp(view: DataView, at: number, prop: PlyProp): number {
  switch (prop.type) {
    case "f4":
      return view.getFloat32(at + prop.offset, true);
    case "f8":
      return view.getFloat64(at + prop.offset, true);
    case "u1":
      return view.getUint8(at + prop.offset);
    case "u2":
      return view.getUint16(at + prop.offset, true);
    case "u4":
      return view.getUint32(at + prop.offset, true);
    case "i4":
      return view.getInt32(at + prop.offset, true);
  }
}

function intensityToByte(value: number, prop: PlySourceInfo["intensity"]): number {
  if (!prop || !Number.isFinite(value)) return 0;
  if (prop.type === "f4") return Math.max(0, Math.min(255, Math.round(value * 255)));
  if (prop.type === "u2") return Math.max(0, Math.min(255, Math.round(value / 257)));
  return Math.max(0, Math.min(255, Math.round(value)));
}

function plyColorToByte(value: number, type: PlyProp["type"]): number {
  if (!Number.isFinite(value)) return 0;
  if (type === "f4" || type === "f8") return Math.max(0, Math.min(255, Math.round(value * 255)));
  if (type === "u2") return Math.max(0, Math.min(255, Math.round(value / 257)));
  if (type === "u4") return Math.max(0, Math.min(255, Math.round(value > 65535 ? value / 65793 : value > 255 ? value / 257 : value)));
  return Math.max(0, Math.min(255, Math.round(value)));
}

export function countAliveSourcePoints(data: CloudData): number {
  const info = data.importInfo;
  if (!info) return data.alive.reduce((s, v) => s + (v ? 1 : 0), 0);
  const alive = data.alive;
  let total = 0;
  for (let i = 0; i < alive.length; i++) if (alive[i]) total += info.voxelCounts[i];
  return total;
}

export function importedExportStride(format: "las" | "ply", hasColor = false): number {
  if (format === "las") return hasColor ? 26 : 20;
  return hasColor ? 28 : 25;
}

function assertNotAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("导出已取消", "AbortError");
}

interface WriterOptions {
  format: "las" | "ply";
  stride: number;
  lasScale: Vec3;
  lasOffset: Vec3;
  plyDouble: boolean;
  hasColor: boolean;
}

function lasColorToByte(value: number, wide: boolean): number {
  return wide ? value >> 8 : Math.max(0, Math.min(255, value));
}

async function writeSourceRecords(
  file: File,
  info: ImportInfo,
  alive: Uint8Array,
  options: WriterOptions,
  sink: Sink,
  onProgress?: ImportExportProgress,
  signal?: AbortSignal,
): Promise<number> {
  const source = info.source;
  const gridMin = info.gridMin;
  const voxelSize = info.voxelSize;
  const chunkBytes = Math.max(source.recordLength, Math.floor((8 * 1024 * 1024) / source.recordLength) * source.recordLength);
  const outChunkPoints = Math.max(1, Math.floor(chunkBytes / source.recordLength));
  const total = info.totalPoints;
  let read = 0;
  let carried = 0;
  let written = 0;

  while (read < total) {
    assertNotAborted(signal);
    const batch = Math.min(total - read, Math.floor(chunkBytes / source.recordLength));
    const start = source.kind === "las" ? source.pointOffset + read * source.recordLength : source.headerLength + read * source.recordLength;
    const buf = await file.slice(start, start + batch * source.recordLength).arrayBuffer();
    const view = new DataView(buf);
    const out = new Uint8Array(outChunkPoints * options.stride);
    const outView = new DataView(out.buffer);
    let outCount = 0;

    for (let k = 0; k < batch; k++) {
      const at = k * source.recordLength;
      let x: number;
      let y: number;
      let z: number;
      let intensityByte: number;
      let intensityWord: number;
      let red = 0;
      let green = 0;
      let blue = 0;

      if (source.kind === "las") {
        x = view.getInt32(at, true) * source.scale[0] + source.offset[0];
        y = view.getInt32(at + 4, true) * source.scale[1] + source.offset[1];
        z = view.getInt32(at + 8, true) * source.scale[2] + source.offset[2];
        intensityWord = view.getUint16(at + 12, true);
        intensityByte = intensityWord >> 8;
        if (options.hasColor && source.rgbOffset != null) {
          red = lasColorToByte(view.getUint16(at + source.rgbOffset, true), source.colorWide);
          green = lasColorToByte(view.getUint16(at + source.rgbOffset + 2, true), source.colorWide);
          blue = lasColorToByte(view.getUint16(at + source.rgbOffset + 4, true), source.colorWide);
        }
      } else {
        x = readPlyProp(view, at, source.x);
        y = readPlyProp(view, at, source.y);
        z = readPlyProp(view, at, source.z);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        intensityByte = source.intensity ? intensityToByte(readPlyProp(view, at, source.intensity), source.intensity) : 128;
        intensityWord = intensityByte * 257;
        if (options.hasColor && source.color) {
          red = plyColorToByte(readPlyProp(view, at, source.color.red), source.color.red.type);
          green = plyColorToByte(readPlyProp(view, at, source.color.green), source.color.green.type);
          blue = plyColorToByte(readPlyProp(view, at, source.color.blue), source.color.blue.type);
        }
      }

      const ix = Math.floor((x - gridMin[0]) / voxelSize);
      const iy = Math.floor((y - gridMin[1]) / voxelSize);
      const iz = Math.floor((z - gridMin[2]) / voxelSize);
      const displayIndex = info.voxelKeys.get(voxelKey(ix, iy, iz));
      if (displayIndex === undefined || !alive[displayIndex]) continue;

      const atOut = outCount * options.stride;
      if (options.format === "las") {
        const qx = Math.round((x - options.lasOffset[0]) / options.lasScale[0]);
        const qy = Math.round((y - options.lasOffset[1]) / options.lasScale[1]);
        const qz = Math.round((z - options.lasOffset[2]) / options.lasScale[2]);
        if (qx < -2147483648 || qx > 2147483647 || qy < -2147483648 || qy > 2147483647 || qz < -2147483648 || qz > 2147483647) {
          throw new Error("坐标超出 LAS 可编码范围");
        }
        outView.setInt32(atOut, qx, true);
        outView.setInt32(atOut + 4, qy, true);
        outView.setInt32(atOut + 8, qz, true);
        outView.setUint16(atOut + 12, intensityWord, true);
        outView.setUint8(atOut + 14, 0x09);
        outView.setUint8(atOut + 15, 0);
        outView.setUint8(atOut + 16, 0);
        outView.setUint8(atOut + 17, 0);
        outView.setUint16(atOut + 18, 0, true);
        if (options.hasColor) {
          outView.setUint16(atOut + 20, red * 257, true);
          outView.setUint16(atOut + 22, green * 257, true);
          outView.setUint16(atOut + 24, blue * 257, true);
        }
      } else {
        const intensityAt = options.plyDouble ? 24 : 12;
        if (options.plyDouble) {
          outView.setFloat64(atOut, x, true);
          outView.setFloat64(atOut + 8, y, true);
          outView.setFloat64(atOut + 16, z, true);
        } else {
          outView.setFloat32(atOut, x, true);
          outView.setFloat32(atOut + 4, y, true);
          outView.setFloat32(atOut + 8, z, true);
        }
        outView.setUint8(atOut + intensityAt, intensityByte);
        if (options.hasColor) {
          outView.setUint8(atOut + intensityAt + 1, red);
          outView.setUint8(atOut + intensityAt + 2, green);
          outView.setUint8(atOut + intensityAt + 3, blue);
        }
      }
      outCount++;
      written++;
    }

    if (outCount > 0) {
      await sink.write(out.slice(0, outCount * options.stride));
      carried += outCount;
    }
    read += batch;
    onProgress?.(read / total, `写入点云 · ${read.toLocaleString("zh-CN")} / ${total.toLocaleString("zh-CN")}`);
    if (carried >= 400_000) {
      carried = 0;
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }
  }

  return written;
}

export interface ImportedExportResult {
  cancelled: boolean;
  count: number;
  streamed: boolean;
}

export async function exportImportedCloud(
  data: CloudData,
  format: "las" | "ply",
  onProgress?: ImportExportProgress,
  signal?: AbortSignal,
): Promise<ImportedExportResult> {
  const info = data.importInfo;
  if (!info) throw new Error("当前数据不支持原始分辨率导出");
  const count = countAliveSourcePoints(data);
  if (!count) throw new Error("没有可导出的点");
  if (format === "las" && count > 4294967295) throw new Error("点数超过 LAS 1.2 上限，请改用 PLY");

  const hasColor = !!data.colors;
  const stride = importedExportStride(format, hasColor);
  const doublePrecision = format === "ply";
  const ext = format === "las" ? ".las" : ".ply";
  const suggestedName = `cloudsweeper_${timestampName()}${ext}`;
  const picker = (window as PickerWindow).showSaveFilePicker;
  let sink: Sink | null = null;
  let blobSink: BlobSink | null = null;
  let streamed = false;

  if (picker) {
    try {
      onProgress?.(0, "选择保存位置…");
      const handle = await picker({
        suggestedName,
        types: [
          {
            description: format === "las" ? "LAS 点云" : "PLY 点云",
            accept: { "application/octet-stream": [ext] },
          },
        ],
      });
      const writable = await handle.createWritable();
      sink = new StreamSink(writable);
      streamed = true;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        return { cancelled: true, count, streamed: false };
      }
      throw e;
    }
  } else {
    const estimated = count * stride;
    if (estimated > 1_200_000_000) {
      throw new Error("当前浏览器不支持大文件流式保存，请使用最新版 Chrome / Edge 导入导出");
    }
    blobSink = new BlobSink();
    sink = blobSink;
  }

  assertNotAborted(signal);
  const bounds = info.bounds;
  const lasScale: Vec3 =
    info.source.kind === "las" ? info.source.scale : [0.0001, 0.0001, 0.0001];
  const lasOffset: Vec3 =
    info.source.kind === "las"
      ? info.source.offset
      : [
          (bounds.min[0] + bounds.max[0]) / 2,
          (bounds.min[1] + bounds.max[1]) / 2,
          (bounds.min[2] + bounds.max[2]) / 2,
        ];

  try {
    if (format === "las") {
      await sink.write(buildLasHeader(count, bounds, lasScale, lasOffset, hasColor));
    } else {
      await sink.write(buildPlyHeader(count, doublePrecision, hasColor));
    }
    const written = await writeSourceRecords(
      info.file,
      info,
      data.alive,
      { format, stride, lasScale, lasOffset, plyDouble: doublePrecision, hasColor },
      sink,
      (ratio, stage) => onProgress?.(ratio * 0.98 + 0.02, stage),
      signal,
    );
    if (written !== count) {
      throw new Error(`导出点数校验失败：${written} / ${count}`);
    }
    await sink.close();
  } catch (e) {
    try {
      await sink.abort();
    } catch {
      // ignore secondary abort failure
    }
    throw e;
  }

  if (blobSink) {
    downloadBlob(blobSink.toBlob("application/octet-stream"), suggestedName);
  }
  onProgress?.(1, "导出完成");
  return { cancelled: false, count, streamed };
}