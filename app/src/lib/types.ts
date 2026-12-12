export type Vec3 = [number, number, number];

export type ColorMode = "height" | "intensity" | "rgb" | "hag";
export type FlagDisplayMode = "off" | "mark" | "hide";

export interface EvidenceStats {
  flagged: number;
  rorFlagged: number;
  emsFlagged: number;
  mixedFlagged: number;
  groundPoints: number;
  belowGroundPoints: number;
  meanHag: number;
  minHag: number;
  maxHag: number;
  histogram: Uint32Array;
  histMin: number;
  histMax: number;
  timings: {
    indexMs: number;
    groundMs: number;
    prepareMs?: number;
    denoiseMs: number;
    denoiseWallMs?: number;
    finishMs: number;
    totalMs: number;
    poolSize?: number;
    tileCount?: number;
  };
  memoryPeakMiB: number;
}

export interface CandidateMeta {
  id: number;
  key: string;
  name: string;
  subtitle: string;
  reason: string;
  confidence: number;
  evidence?: string;
  color: string;
  count: number;
  bbox: { min: Vec3; max: Vec3 };
  view: { position: Vec3; target: Vec3 };
}

export interface DemoMeta {
  version: number;
  name: string;
  source: {
    device: string;
    rawPoints: number;
    frames: number;
    duration: string;
    pathLength: string;
    scanDate: string;
  };
  count: number;
  bytesPerPoint: number;
  layout: string[];
  quantization: { min: Vec3; max: Vec3 };
  bounds: { min: Vec3; max: Vec3 };
  floorZ: number;
  zOffset?: number;
  voxelSize: number;
  preset?: "dense_indoor" | "sparse_aerial";
  defaultColorMode?: ColorMode;
  candidates: CandidateMeta[];
  presentation?: Record<
    string,
    {
      name?: string;
      subtitle?: string;
      reason?: string;
      color?: string;
      view?: { position: Vec3; target: Vec3 };
    }
  >;
  generatedAt: string;
  sourceKind?: "demo" | "import";
}

export type PlyPropType = "f4" | "f8" | "u1" | "u2" | "u4" | "i4";

export interface PlyProp {
  offset: number;
  type: PlyPropType;
}

export interface LasSourceInfo {
  kind: "las";
  version: string;
  headerSize: number;
  pointOffset: number;
  recordLength: number;
  pointFormat: number;
  scale: Vec3;
  offset: Vec3;
  rgbOffset: number | null;
  colorWide: boolean;
}

export interface PlyColorInfo {
  red: PlyProp;
  green: PlyProp;
  blue: PlyProp;
}

export interface PlySourceInfo {
  kind: "ply";
  encoding: "binary_little_endian" | "ascii";
  headerLength: number;
  recordLength: number;
  x: PlyProp;
  y: PlyProp;
  z: PlyProp;
  intensity: (PlyProp & { normalized: boolean }) | null;
  color: PlyColorInfo | null;
}

export interface ImportInfo {
  fileName: string;
  format: "las" | "ply";
  file: File;
  totalPoints: number;
  displayPoints: number;
  voxelSize: number;
  gridMin: Vec3;
  bounds: { min: Vec3; max: Vec3 };
  voxelKeys: Map<number, number>;
  voxelCounts: Uint32Array;
  source: LasSourceInfo | PlySourceInfo;
}

export interface CloudData {
  meta: DemoMeta;
  count: number;
  positions: Float32Array;
  heightT: Float32Array;
  intensity: Uint8Array;
  colors?: Uint8Array;
  candidate: Uint8Array;
  alive: Uint8Array;
  candidateIndices: Map<number, Uint32Array>;
  flags?: Uint8Array;
  reasons?: Uint8Array;
  hag?: Float32Array;
  evidence?: EvidenceStats;
  importInfo?: ImportInfo;
}

export interface ViewerState {
  aliveTotal: number;
  deletedTotal: number;
  candidateAlive: Record<number, number>;
}

export type CropMode = "rect" | "poly";
export type CropViewMode = "crop" | "move";

export interface CropState {
  mode: CropMode;
  viewMode: CropViewMode;
  hasRegion: boolean;
  vertices: number;
  inside: number;
  outside: number;
}

export interface CropNoiseResult {
  indices: Uint32Array;
  inside: number;
  candidate: number;
  flyer: number;
  fragment: number;
}

export interface ViewPreset {
  key: string;
  name: string;
  icon?: string;
  position: Vec3;
  target: Vec3;
}