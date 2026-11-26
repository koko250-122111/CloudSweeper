import type { CandidateMeta, Vec3 } from "./types";

export interface CandidateGroup {
  id: number;
  key: string;
  name: string;
  subtitle: string;
  reason: string;
  evidence: string;
  color: string;
}

export function makeEvidenceMeta(
  group: CandidateGroup,
  count: number,
  min: Vec3,
  max: Vec3,
  topView: boolean,
): CandidateMeta {
  const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const distance = clamp(Math.max(diag * 1.1, 3), 3, 120);
  const position: Vec3 = topView
    ? [center[0] + distance * 0.35, center[1] - distance * 0.55, center[2] + distance * 0.55]
    : [center[0] + distance * 0.6, center[1] - distance * 0.8, center[2] + distance * 0.35];
  return {
    id: group.id,
    key: group.key,
    name: group.name,
    subtitle: group.subtitle,
    reason: group.reason,
    confidence: 1,
    evidence: group.evidence,
    color: group.color,
    count,
    bbox: { min, max },
    view: { position, target: center },
  };
}

export function isFloorCandidate(meta: CandidateMeta): boolean {
  return meta.key.startsWith("floor-");
}

export function nextCandidateId(candidates: CandidateMeta[]): number {
  let max = 0;
  for (const c of candidates) max = Math.max(max, c.id);
  return max + 1;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}