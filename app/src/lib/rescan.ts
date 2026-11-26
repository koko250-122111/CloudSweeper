import { makeEvidenceMeta, nextCandidateId, type CandidateGroup } from "./candidateMeta";
import { runEvidence, type EvidencePreset, type EvidenceProgress } from "./evidence";
import type { CandidateMeta, CloudData, Vec3 } from "./types";

const REASON_EMS = 1 << 2;
const REASON_ROR = 1 << 1;
const REASON_SOR = 1 << 0;

const GROUPS: CandidateGroup[] = [
  {
    id: 0,
    key: "flyer",
    name: "稀疏离群点",
    subtitle: "重筛 · ROR 0.5m 邻域",
    reason: "只对尚未归类的存活点重跑 WASM 精确 ROR；与上一轮候选互相独立。",
    evidence: "重筛 ROR",
    color: "#f59e0b",
  },
  {
    id: 0,
    key: "layer",
    name: "离地异常层",
    subtitle: "重筛 · 局部 HAG 模态外",
    reason: "只对尚未归类的存活点重跑 WASM 精确 EMS；地面已按剩余点重新拟合。",
    evidence: "重筛 EMS",
    color: "#22d3ee",
  },
  {
    id: 0,
    key: "mixed",
    name: "复合证据",
    subtitle: "重筛 · ROR + EMS",
    reason: "剩余点中同时满足稀疏邻域与离地异常层条件，建议优先复核。",
    evidence: "重筛 ROR+EMS",
    color: "#f472b6",
  },
];

export interface RescanOutcome {
  candidates: CandidateMeta[];
  scanned: number;
  flagged: number;
  skipped: number;
}

export async function rescanAlive(
  cloud: CloudData,
  preset: EvidencePreset,
  onProgress?: (progress: EvidenceProgress) => void,
  signal?: AbortSignal,
): Promise<RescanOutcome> {
  const { count, positions, alive, candidateIndices, flags, reasons, hag } = cloud;
  const covered = new Uint8Array(count);
  let skipped = 0;
  for (const indices of candidateIndices.values()) {
    for (let k = 0; k < indices.length; k += 1) {
      const i = indices[k];
      if (!alive[i] || covered[i]) continue;
      covered[i] = 1;
      skipped += 1;
    }
  }

  let scanned = 0;
  for (let i = 0; i < count; i += 1) if (alive[i] && !covered[i]) scanned += 1;
  if (scanned < 200 || !flags || !reasons || !hag) {
    return { candidates: [], scanned, flagged: 0, skipped };
  }

  const compact = new Float32Array(scanned * 3);
  const sourceIndex = new Uint32Array(scanned);
  let n = 0;
  for (let i = 0; i < count; i += 1) {
    if (!alive[i] || covered[i]) continue;
    compact[n * 3] = positions[i * 3];
    compact[n * 3 + 1] = positions[i * 3 + 1];
    compact[n * 3 + 2] = positions[i * 3 + 2];
    sourceIndex[n] = i;
    n += 1;
  }

  const result = await runEvidence(compact, preset, onProgress, signal);

  const groupOf = new Uint8Array(scanned).fill(255);
  const groupSizes = [0, 0, 0];
  for (let k = 0; k < scanned; k += 1) {
    if (!result.flags[k]) continue;
    const reason = result.reasons[k];
    const ems = (reason & REASON_EMS) !== 0;
    const sparse = (reason & (REASON_ROR | REASON_SOR)) !== 0;
    const group = ems && sparse ? 2 : ems ? 1 : 0;
    groupOf[k] = group;
    groupSizes[group] += 1;
  }

  const groupIndices = groupSizes.map((size) => new Uint32Array(size));
  const mins: Vec3[] = groupSizes.map(() => [Infinity, Infinity, Infinity]);
  const maxs: Vec3[] = groupSizes.map(() => [-Infinity, -Infinity, -Infinity]);
  const cursors = [0, 0, 0];
  for (let k = 0; k < scanned; k += 1) {
    const global = sourceIndex[k];
    hag[global] = result.hag[k];
    const group = groupOf[k];
    if (group === 255) continue;
    groupIndices[group][cursors[group]++] = global;
    const min = mins[group];
    const max = maxs[group];
    const x = positions[global * 3];
    const y = positions[global * 3 + 1];
    const z = positions[global * 3 + 2];
    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;
  }

  const candidates: CandidateMeta[] = [];
  const groupIds = [0, 0, 0];
  let nextId = nextCandidateId(cloud.meta.candidates);
  groupIndices.forEach((indices, groupIndex) => {
    if (!indices.length) return;
    const meta = makeEvidenceMeta(
      { ...GROUPS[groupIndex], id: nextId++ },
      indices.length,
      mins[groupIndex],
      maxs[groupIndex],
      GROUPS[groupIndex].key !== "mixed",
    );
    groupIds[groupIndex] = meta.id;
    candidates.push(meta);
    cloud.candidateIndices.set(meta.id, indices);
    cloud.meta.candidates.push(meta);
  });

  let flagged = 0;
  for (let k = 0; k < scanned; k += 1) {
    const group = groupOf[k];
    if (group === 255) continue;
    const global = sourceIndex[k];
    flags[global] = 1;
    reasons[global] = result.reasons[k];
    if (cloud.candidate) cloud.candidate[global] = groupIds[group];
    flagged += 1;
  }

  return { candidates, scanned, flagged, skipped };
}