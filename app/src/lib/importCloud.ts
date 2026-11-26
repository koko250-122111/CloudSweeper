import type {
  CandidateMeta,
  CloudData,
  DemoMeta,
  ImportInfo,
  LasSourceInfo,
  PlyProp,
  PlyPropType,
  PlySourceInfo,
  Vec3,
} from "./types";

export type ImportProgress = (ratio: number, stage: string) => void;

const GRID_DIM = 131072;
const GRID_HALF = GRID_DIM / 2;
const READ_CHUNK = 8 * 1024 * 1024;

const PLY_SIZES: Record<PlyPropType, number> = {
  f4: 4,
  f8: 8,
  u1: 1,
  u2: 2,
  u4: 4,
  i4: 4,
};

const PLY_ALIASES: Record<string, PlyPropType> = {
  float: "f4",
  float32: "f4",
  double: "f8",
  float64: "f8",
  uchar: "u1",
  uint8: "u1",
  char: "u1",
  int8: "u1",
  ushort: "u2",
  uint16: "u2",
  short: "u2",
  int16: "u2",
  uint: "u4",
  uint32: "u4",
  int: "i4",
  int32: "i4",
};

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n));
}

function voxelKey(ix: number, iy: number, iz: number): number {
  if (ix < -GRID_HALF || ix >= GRID_HALF || iy < -GRID_HALF || iy >= GRID_HALF || iz < -GRID_HALF || iz >= GRID_HALF) {
    throw new Error("点云范围超出可处理的网格范围");
  }
  return ((ix + GRID_HALF) * GRID_DIM + (iy + GRID_HALF)) * GRID_DIM + (iz + GRID_HALF);
}

function yieldToUi() {
  return new Promise<void>((resolve) => window.setTimeout(resolve, 0));
}

function assertNotAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("导入已取消", "AbortError");
}

interface LasHeader {
  source: LasSourceInfo;
  totalPoints: number;
  bounds: { min: Vec3; max: Vec3 };
}

async function readLasHeader(file: File): Promise<LasHeader> {
  const headLen = Math.min(375, file.size);
  const buf = await file.slice(0, headLen).arrayBuffer();
  if (buf.byteLength < 227) throw new Error("LAS 文件头不完整");
  const view = new DataView(buf);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== "LASF") throw new Error("不是有效的 LAS 文件（缺少 LASF 头）");

  const major = view.getUint8(24);
  const minor = view.getUint8(25);
  const formatByte = view.getUint8(104);
  // LAZ marks compression with bit 7 only (bit 6 clear); see the LAZ convention.
  if ((formatByte & 0x80) !== 0 && (formatByte & 0x40) === 0) {
    throw new Error("暂不支持 LAZ 压缩，请先在 CoPre / CloudCompare 中解压为 LAS");
  }
  const headerSize = view.getUint16(94, true);
  const pointOffset = view.getUint32(96, true);
  const pointFormat = view.getUint8(104) & 0x3f;
  const recordLength = view.getUint16(105, true);
  const legacyCount = view.getUint32(107, true);
  let totalPoints = legacyCount;

  if (headerSize >= 375 && headLen >= 255) {
    const hi = view.getUint32(247, true);
    const lo = view.getUint32(251, true);
    const wide = hi * 4294967296 + lo;
    if (wide > 0 && (pointFormat >= 6 || legacyCount === 0)) totalPoints = wide;
  }
  if (!totalPoints) totalPoints = Math.floor((file.size - pointOffset) / Math.max(recordLength, 1));

  if (headerSize < 227) throw new Error("LAS 文件头长度异常");
  if (!pointOffset || pointOffset >= file.size) throw new Error("LAS 点数据偏移异常");
  if (recordLength < 14) throw new Error("不支持的 LAS 点记录长度");
  if (!totalPoints || totalPoints < 1) throw new Error("LAS 中没有可读取的点");
  if (totalPoints > Number.MAX_SAFE_INTEGER) throw new Error("点数超出浏览器可处理范围");
  if (totalPoints > Math.floor((file.size - pointOffset) / recordLength)) {
    throw new Error("LAS 点数据不完整（文件可能被截断）");
  }

  const scale: Vec3 = [view.getFloat64(131, true), view.getFloat64(139, true), view.getFloat64(147, true)];
  const offset: Vec3 = [view.getFloat64(155, true), view.getFloat64(163, true), view.getFloat64(171, true)];
  const max: Vec3 = [view.getFloat64(179, true), view.getFloat64(195, true), view.getFloat64(211, true)];
  const min: Vec3 = [view.getFloat64(187, true), view.getFloat64(203, true), view.getFloat64(219, true)];
  if (!scale.every((n) => Number.isFinite(n) && n !== 0)) throw new Error("LAS 坐标缩放无效");
  if (!offset.every(Number.isFinite)) throw new Error("LAS 坐标偏移无效");

  // RGB offsets follow GPS time in formats 3/5 and the 1.4 layouts.
  const rgbOffsets: Record<number, number> = { 2: 20, 3: 28, 5: 28, 7: 30, 8: 30, 10: 32 };
  const rgbAt = rgbOffsets[pointFormat];
  const rgbOffset = rgbAt !== undefined && recordLength >= rgbAt + 6 ? rgbAt : null;

  const boundsValid =
    min.every(Number.isFinite) &&
    max.every(Number.isFinite) &&
    min[0] <= max[0] &&
    min[1] <= max[1] &&
    min[2] <= max[2] &&
    max[0] - min[0] + (max[1] - min[1]) + (max[2] - min[2]) > 0;
  if (!boundsValid) throw new Error("LAS 文件头缺少有效范围信息");

  return {
    source: {
      kind: "las",
      version: `${major}.${minor}`,
      headerSize,
      pointOffset,
      recordLength,
      pointFormat,
      scale,
      offset,
      rgbOffset,
      colorWide: false,
    },
    totalPoints,
    bounds: { min, max },
  };
}

interface PlyHeader {
  source: PlySourceInfo;
  totalPoints: number;
}

async function readPlyHeader(file: File): Promise<PlyHeader> {
  const headLen = Math.min(file.size, 128 * 1024);
  const buf = await file.slice(0, headLen).arrayBuffer();
  const text = new TextDecoder("ascii").decode(new Uint8Array(buf));
  const marker = "end_header";
  const markerAt = text.indexOf(marker);
  if (markerAt < 0) throw new Error("PLY 文件头不完整");
  const after = text.slice(markerAt + marker.length);
  const lineEnd = after.search(/\r?\n/);
  if (lineEnd < 0) throw new Error("PLY 文件头不完整");
  const headerLength = markerAt + marker.length + lineEnd + (after[lineEnd] === "\r" ? 2 : 1);
  const headerText = text.slice(0, headerLength);
  const lines = headerText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || lines[0] !== "ply") throw new Error("不是有效的 PLY 文件");

  let encoding: PlySourceInfo["encoding"] | null = null;
  let vertexCount = 0;
  let recordLength = 0;
  let inVertex = false;
  let seenElement = false;
  const props: { name: string; type: PlyPropType; offset: number }[] = [];

  for (const line of lines) {
    if (line.startsWith("format ")) {
      const fmt = line.split(/\s+/)[1];
      if (fmt === "binary_little_endian" || fmt === "ascii") encoding = fmt;
      else throw new Error("仅支持 binary_little_endian 或 ascii 的 PLY");
    } else if (line.startsWith("element ")) {
      const [, name, count] = line.split(/\s+/);
      if (name === "vertex") {
        if (seenElement) throw new Error("PLY 顶点元素必须位于首个元素");
        vertexCount = Number(count);
        inVertex = true;
        seenElement = true;
      } else {
        inVertex = false;
        seenElement = true;
      }
    } else if (line.startsWith("property ")) {
      if (!inVertex) continue;
      const parts = line.split(/\s+/);
      if (parts[1] === "list") throw new Error("暂不支持顶点中的 list 属性");
      const type = PLY_ALIASES[parts[1]];
      if (!type) throw new Error(`不支持的 PLY 属性类型：${parts[1]}`);
      props.push({ name: parts[2], type, offset: recordLength });
      recordLength += PLY_SIZES[type];
    }
  }

  if (!encoding) throw new Error("PLY 文件未声明编码");
  if (encoding === "ascii") throw new Error("暂不支持 ASCII PLY，请导出为二进制 PLY 后再导入");
  if (!vertexCount || !recordLength) throw new Error("PLY 中没有可读取的顶点");
  if (headerLength >= file.size) throw new Error("PLY 顶点数据为空");
  if (vertexCount > Math.floor((file.size - headerLength) / recordLength)) {
    throw new Error("PLY 顶点数据不完整（文件可能被截断）");
  }

  const find = (names: string[]) => props.find((p) => names.includes(p.name.toLowerCase()));
  const px = find(["x"]);
  const py = find(["y"]);
  const pz = find(["z"]);
  if (!px || !py || !pz) throw new Error("PLY 顶点缺少 x/y/z 属性");
  if (![px.type, py.type, pz.type].every((t) => t === "f4" || t === "f8")) {
    throw new Error("PLY 坐标必须是 float 或 double");
  }
  const pi = find(["intensity", "scalar_intensity", "quality", "reflectance"]);
  let intensity: PlySourceInfo["intensity"] = null;
  if (pi && (pi.type === "u1" || pi.type === "u2" || pi.type === "f4")) {
    intensity = { ...pi, normalized: pi.type === "f4" };
  }
  const pred = find(["red", "r", "diffuse_red"]);
  const pgreen = find(["green", "g", "diffuse_green"]);
  const pblue = find(["blue", "b", "diffuse_blue"]);
  const colorOk = (p: typeof pred) => p && (p.type === "u1" || p.type === "u2" || p.type === "u4" || p.type === "f4" || p.type === "f8");
  const color = colorOk(pred) && colorOk(pgreen) && colorOk(pblue)
    ? { red: pred!, green: pgreen!, blue: pblue! }
    : null;

  return {
    source: {
      kind: "ply",
      encoding,
      headerLength,
      recordLength,
      x: { offset: px.offset, type: px.type },
      y: { offset: py.offset, type: py.type },
      z: { offset: pz.offset, type: pz.type },
      intensity,
      color,
    },
    totalPoints: vertexCount,
  };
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

function plyIntensityToByte(value: number, prop: NonNullable<PlySourceInfo["intensity"]>): number {
  if (!Number.isFinite(value)) return 0;
  if (prop.type === "f4") return clamp(Math.round(value * 255), 0, 255);
  if (prop.type === "u2") return clamp(Math.round(value / 257), 0, 255);
  return clamp(Math.round(value), 0, 255);
}

function plyColorToByte(value: number, type: PlyPropType): number {
  if (!Number.isFinite(value)) return 0;
  if (type === "f4" || type === "f8") return clamp(Math.round(value * 255), 0, 255);
  if (type === "u2") return clamp(Math.round(value / 257), 0, 255);
  if (type === "u4") return clamp(Math.round(value > 65535 ? value / 65793 : value > 255 ? value / 257 : value), 0, 255);
  return clamp(Math.round(value), 0, 255);
}

function lasColorToByte(value: number, wide: boolean): number {
  return wide ? clamp(value >> 8, 0, 255) : clamp(value, 0, 255);
}

function chooseVoxelSize(bounds: { min: Vec3; max: Vec3 }, totalPoints: number): number {
  const dx = bounds.max[0] - bounds.min[0];
  const dy = bounds.max[1] - bounds.min[1];
  const dz = bounds.max[2] - bounds.min[2];
  const diag = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
  let voxel = diag / 2400;
  if (totalPoints > 60_000_000) voxel *= 1.15;
  return clamp(voxel, 0.004, 0.8);
}

async function samplePlyBounds(file: File, header: PlySourceInfo, totalPoints: number): Promise<{ min: Vec3; max: Vec3 }> {
  const stride = Math.max(1, Math.floor(totalPoints / 20_000));
  const step = header.recordLength * stride;
  const wanted = 6 * 1024 * 1024;
  const samplesPerWindow = Math.max(1, Math.floor(wanted / Math.max(step, 1)));
  const startRecords = [0, Math.floor(totalPoints * 0.45), Math.floor(totalPoints * 0.9)];
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  let seen = 0;

  for (const startRecord of startRecords) {
    const recordsByEnd = Math.floor((totalPoints - 1 - startRecord) / stride) + 1;
    const records = Math.min(samplesPerWindow, recordsByEnd);
    if (records <= 0) continue;
    const start = header.headerLength + startRecord * header.recordLength;
    const readLen = records * step;
    const buf = await file.slice(start, start + readLen).arrayBuffer();
    const view = new DataView(buf);
    for (let k = 0; k < records; k++) {
      const at = k * step;
      const x = readPlyProp(view, at, header.x);
      const y = readPlyProp(view, at, header.y);
      const z = readPlyProp(view, at, header.z);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      min[0] = Math.min(min[0], x);
      min[1] = Math.min(min[1], y);
      min[2] = Math.min(min[2], z);
      max[0] = Math.max(max[0], x);
      max[1] = Math.max(max[1], y);
      max[2] = Math.max(max[2], z);
      seen++;
    }
  }

  if (!seen) throw new Error("无法从 PLY 中读取坐标范围");
  return { min, max };
}

function buildMeta(
  fileName: string,
  format: "las" | "ply",
  totalPoints: number,
  count: number,
  bounds: { min: Vec3; max: Vec3 },
  voxelSize: number,
  floorZ: number,
  candidates: CandidateMeta[],
): DemoMeta {
  return {
    version: 1,
    name: fileName,
    source: {
      device: `本地文件 · ${format.toUpperCase()}`,
      rawPoints: totalPoints,
      frames: 0,
      duration: "—",
      pathLength: "—",
      scanDate: "—",
    },
    count,
    bytesPerPoint: 0,
    layout: ["xyz", "intensity"],
    quantization: { min: bounds.min, max: bounds.max },
    bounds,
    floorZ,
    voxelSize,
    candidates,
    generatedAt: new Date().toISOString(),
    sourceKind: "import",
  };
}

async function importLas(
  file: File,
  header: LasHeader,
  onProgress?: ImportProgress,
  signal?: AbortSignal,
): Promise<CloudData> {
  const { source, totalPoints, bounds } = header;
  const voxelSize = chooseVoxelSize(bounds, totalPoints);
  const gridMin = bounds.min;
  const keys = new Map<number, number>();
  const xs: number[] = [];
  const ys: number[] = [];
  const zs: number[] = [];
  const inten: number[] = [];
  const counts: number[] = [];
  const colors: number[] = [];
  let rgbOffset = source.rgbOffset;
  let colorWide = false;
  const chunkBytes = Math.max(source.recordLength, Math.floor(READ_CHUNK / source.recordLength) * source.recordLength);
  const scaleX = source.scale[0];
  const scaleY = source.scale[1];
  const scaleZ = source.scale[2];
  const offX = source.offset[0];
  const offY = source.offset[1];
  const offZ = source.offset[2];
  let read = 0;

  if (rgbOffset !== null) {
    onProgress?.(0.002, "检查颜色通道…");
    const segs = 64;
    const perSeg = Math.min(512, Math.max(1, Math.floor(totalPoints / segs)));
    let sampled = 0;
    let colored = 0;
    let peak = 0;
    for (let s = 0; s < segs; s++) {
      assertNotAborted(signal);
      const first = Math.min(totalPoints - perSeg, Math.floor((s * totalPoints) / segs));
      const probeStart = source.pointOffset + first * source.recordLength;
      const probe = await file.slice(probeStart, probeStart + perSeg * source.recordLength).arrayBuffer();
      const probeView = new DataView(probe);
      for (let k = 0; k < perSeg; k++) {
        const at = k * source.recordLength;
        const r = probeView.getUint16(at + rgbOffset, true);
        const g = probeView.getUint16(at + rgbOffset + 2, true);
        const b = probeView.getUint16(at + rgbOffset + 4, true);
        if (r > peak) peak = r;
        if (g > peak) peak = g;
        if (b > peak) peak = b;
        if (r || g || b) colored++;
      }
      sampled += perSeg;
      await yieldToUi();
    }
    colorWide = peak > 255;
    source.colorWide = colorWide;
    if (colored < Math.max(1, Math.floor(sampled * 0.01))) {
      rgbOffset = null;
      source.rgbOffset = null;
    }
  }

  while (read < totalPoints) {
    assertNotAborted(signal);
    const batch = Math.min(totalPoints - read, Math.floor(chunkBytes / source.recordLength));
    const start = source.pointOffset + read * source.recordLength;
    const buf = await file.slice(start, start + batch * source.recordLength).arrayBuffer();
    const view = new DataView(buf);
    for (let k = 0; k < batch; k++) {
      const at = k * source.recordLength;
      const x = view.getInt32(at, true) * scaleX + offX;
      const y = view.getInt32(at + 4, true) * scaleY + offY;
      const z = view.getInt32(at + 8, true) * scaleZ + offZ;
      const ix = Math.floor((x - gridMin[0]) / voxelSize);
      const iy = Math.floor((y - gridMin[1]) / voxelSize);
      const iz = Math.floor((z - gridMin[2]) / voxelSize);
      const key = voxelKey(ix, iy, iz);
      let idx = keys.get(key);
      if (idx === undefined) {
        idx = xs.length;
        keys.set(key, idx);
        xs.push(x);
        ys.push(y);
        zs.push(z);
        inten.push(view.getUint16(at + 12, true) >> 8);
        if (rgbOffset !== null) {
          const r = lasColorToByte(view.getUint16(at + rgbOffset, true), colorWide);
          const g = lasColorToByte(view.getUint16(at + rgbOffset + 2, true), colorWide);
          const b = lasColorToByte(view.getUint16(at + rgbOffset + 4, true), colorWide);
          colors.push(r, g, b);
        }
        counts.push(1);
      } else {
        counts[idx]++;
      }
    }
    read += batch;
    onProgress?.(read / totalPoints, `解析 LAS · ${read.toLocaleString("zh-CN")} / ${totalPoints.toLocaleString("zh-CN")}`);
    await yieldToUi();
  }

  return finishImport(file, "las", source, totalPoints, xs, ys, zs, inten, colors.length ? colors : null, counts, keys, voxelSize, gridMin, bounds);
}

async function importPly(
  file: File,
  header: PlyHeader,
  onProgress?: ImportProgress,
  signal?: AbortSignal,
): Promise<CloudData> {
  const { source, totalPoints } = header;
  if (source.encoding !== "binary_little_endian") throw new Error("暂不支持 ASCII PLY");
  onProgress?.(0.01, "采样 PLY 坐标范围…");
  const bounds = await samplePlyBounds(file, source, totalPoints);
  const voxelSize = chooseVoxelSize(bounds, totalPoints);
  const gridMin = bounds.min;
  const keys = new Map<number, number>();
  const xs: number[] = [];
  const ys: number[] = [];
  const zs: number[] = [];
  const inten: number[] = [];
  const counts: number[] = [];
  const colors: number[] = [];
  const origMin: Vec3 = [Infinity, Infinity, Infinity];
  const origMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  const chunkBytes = Math.max(source.recordLength, Math.floor(READ_CHUNK / source.recordLength) * source.recordLength);
  let read = 0;

  if (source.color) {
    onProgress?.(0.002, "检查颜色通道…");
    const segs = 64;
    const perSeg = Math.min(512, Math.max(1, Math.floor(totalPoints / segs)));
    const color = source.color;
    let sampled = 0;
    let colored = 0;
    for (let s = 0; s < segs; s++) {
      assertNotAborted(signal);
      const first = Math.min(totalPoints - perSeg, Math.floor((s * totalPoints) / segs));
      const probeStart = source.headerLength + first * source.recordLength;
      const probe = await file.slice(probeStart, probeStart + perSeg * source.recordLength).arrayBuffer();
      const probeView = new DataView(probe);
      for (let k = 0; k < perSeg; k++) {
        const at = k * source.recordLength;
        const r = plyColorToByte(readPlyProp(probeView, at, color.red), color.red.type);
        const g = plyColorToByte(readPlyProp(probeView, at, color.green), color.green.type);
        const b = plyColorToByte(readPlyProp(probeView, at, color.blue), color.blue.type);
        if (r || g || b) colored++;
      }
      sampled += perSeg;
      await yieldToUi();
    }
    if (colored < Math.max(1, Math.floor(sampled * 0.01))) source.color = null;
  }

  while (read < totalPoints) {
    assertNotAborted(signal);
    const batch = Math.min(totalPoints - read, Math.floor(chunkBytes / source.recordLength));
    const start = source.headerLength + read * source.recordLength;
    const buf = await file.slice(start, start + batch * source.recordLength).arrayBuffer();
    const view = new DataView(buf);
    for (let k = 0; k < batch; k++) {
      const at = k * source.recordLength;
      const x = readPlyProp(view, at, source.x);
      const y = readPlyProp(view, at, source.y);
      const z = readPlyProp(view, at, source.z);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < origMin[0]) origMin[0] = x;
      if (x > origMax[0]) origMax[0] = x;
      if (y < origMin[1]) origMin[1] = y;
      if (y > origMax[1]) origMax[1] = y;
      if (z < origMin[2]) origMin[2] = z;
      if (z > origMax[2]) origMax[2] = z;
      const value = source.intensity ? readPlyProp(view, at, source.intensity) : 128;
      const intensity = source.intensity ? plyIntensityToByte(value, source.intensity) : 128;
      const ix = Math.floor((x - gridMin[0]) / voxelSize);
      const iy = Math.floor((y - gridMin[1]) / voxelSize);
      const iz = Math.floor((z - gridMin[2]) / voxelSize);
      const key = voxelKey(ix, iy, iz);
      let idx = keys.get(key);
      if (idx === undefined) {
        idx = xs.length;
        keys.set(key, idx);
        xs.push(x);
        ys.push(y);
        zs.push(z);
        inten.push(intensity);
        if (source.color) {
          const r = plyColorToByte(readPlyProp(view, at, source.color.red), source.color.red.type);
          const g = plyColorToByte(readPlyProp(view, at, source.color.green), source.color.green.type);
          const b = plyColorToByte(readPlyProp(view, at, source.color.blue), source.color.blue.type);
          colors.push(r, g, b);
        }
        counts.push(1);
      } else {
        counts[idx]++;
      }
    }
    read += batch;
    onProgress?.(read / totalPoints, `解析 PLY · ${read.toLocaleString("zh-CN")} / ${totalPoints.toLocaleString("zh-CN")}`);
    await yieldToUi();
  }

  if (!Number.isFinite(origMin[0])) throw new Error("没有解析出有效点");
  return finishImport(
    file,
    "ply",
    source,
    totalPoints,
    xs,
    ys,
    zs,
    inten,
    colors.length ? colors : null,
    counts,
    keys,
    voxelSize,
    gridMin,
    { min: origMin, max: origMax },
  );
}

function finishImport(
  file: File,
  format: "las" | "ply",
  source: LasSourceInfo | PlySourceInfo,
  totalPoints: number,
  xs: number[],
  ys: number[],
  zs: number[],
  inten: number[],
  colors: number[] | null,
  counts: number[],
  keys: Map<number, number>,
  voxelSize: number,
  gridMin: Vec3,
  originalBounds: { min: Vec3; max: Vec3 },
): CloudData {
  const count = xs.length;
  if (!count) throw new Error("没有解析出有效点");

  const positions = new Float32Array(count * 3);
  const intensity = new Uint8Array(count);
  const colorBytes = colors ? new Uint8Array(count * 3) : undefined;
  const alive = new Uint8Array(count).fill(1);
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++) {
    const x = xs[i];
    const y = ys[i];
    const z = zs[i];
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;
    intensity[i] = inten[i];
    if (colorBytes && colors) {
      colorBytes[i * 3] = colors[i * 3];
      colorBytes[i * 3 + 1] = colors[i * 3 + 1];
      colorBytes[i * 3 + 2] = colors[i * 3 + 2];
    }
    if (x < min[0]) min[0] = x;
    if (x > max[0]) max[0] = x;
    if (y < min[1]) min[1] = y;
    if (y > max[1]) max[1] = y;
    if (z < min[2]) min[2] = z;
    if (z > max[2]) max[2] = z;
  }
  const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  for (let i = 0; i < count; i++) {
    positions[i * 3] -= center[0];
    positions[i * 3 + 1] -= center[1];
    positions[i * 3 + 2] -= center[2];
  }
  const bounds = {
    min: [min[0] - center[0], min[1] - center[1], min[2] - center[2]] as Vec3,
    max: [max[0] - center[0], max[1] - center[1], max[2] - center[2]] as Vec3,
  };
  const zSpan = Math.max(bounds.max[2] - bounds.min[2], 1e-6);
  const heightT = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    heightT[i] = clamp((positions[i * 3 + 2] - bounds.min[2]) / zSpan, 0, 1);
  }

  const meta = buildMeta(file.name, format, totalPoints, count, bounds, voxelSize, bounds.min[2], []);
  meta.zOffset = center[2];

  const importInfo: ImportInfo = {
    fileName: file.name,
    format,
    file,
    totalPoints,
    displayPoints: count,
    voxelSize,
    gridMin,
    bounds: originalBounds,
    voxelKeys: keys,
    voxelCounts: new Uint32Array(counts),
    source,
  };

  return {
    meta,
    count,
    positions,
    heightT,
    intensity,
    colors: colorBytes,
    candidate: new Uint8Array(count),
    alive,
    candidateIndices: new Map<number, Uint32Array>(),
    importInfo,
  };
}

export async function importPointCloud(
  file: File,
  onProgress?: ImportProgress,
  signal?: AbortSignal,
): Promise<CloudData> {
  const lower = file.name.toLowerCase();
  const isLas = lower.endsWith(".las");
  const isPly = lower.endsWith(".ply");
  if (!isLas && !isPly) {
    if (lower.endsWith(".laz")) throw new Error("暂不支持压缩的 LAZ，请在 CoPre/CloudCompare 中另存为 LAS 后导入");
    throw new Error("请选择 .las 或 .ply 点云文件");
  }
  if (file.size < 64) throw new Error("文件内容为空");
  onProgress?.(0.005, "读取文件头…");
  if (isLas) {
    const header = await readLasHeader(file);
    return importLas(file, header, onProgress, signal);
  }
  const header = await readPlyHeader(file);
  return importPly(file, header, onProgress, signal);
}

export { voxelKey };