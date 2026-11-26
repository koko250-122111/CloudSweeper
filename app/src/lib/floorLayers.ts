import { makeEvidenceMeta, nextCandidateId } from "./candidateMeta";
import type { CandidateMeta, CloudData, Vec3 } from "./types";

const BAND = 0.18;
const BIN = 0.1;
const MAX_FLOORS = 3;
const MIN_SEPARATION = 1.6;
const FLOOR_COLORS = ["#a3e635", "#38bdf8", "#fbbf24"];

/**
 * Detect horizontal HAG layers from the per-point HAG histogram (modes at e.g.
 * 0 m and 5.4 m) and append them as inspection candidates. A layer can be a
 * floor slab, a platform or a ceiling, so the UI calls them 高度层（HAG）.
 * Layer candidates are not written into the candidate color mask, so ROR/EMS
 * marking stays unchanged.
 */
export function addFloorCandidates(cloud: CloudData): CandidateMeta[] {
  const hag = cloud.hag;
  if (!hag) return [];
  const count = cloud.count;
  let maxHag = -Infinity;
  for (let i = 0; i < count; i++) {
    const h = hag[i];
    if (Number.isFinite(h) && h > maxHag) maxHag = h;
  }
  if (!Number.isFinite(maxHag)) return [];
  const lo = -0.6;
  const hi = Math.min(maxHag, 20);
  if (hi - lo < 2.5) return [];

  const bins = Math.ceil((hi - lo) / BIN);
  const counts = new Uint32Array(bins);
  let eligible = 0;
  for (let i = 0; i < count; i++) {
    const h = hag[i];
    if (!Number.isFinite(h) || h < lo || h >= hi) continue;
    counts[Math.min(bins - 1, Math.floor((h - lo) / BIN))] += 1;
    eligible++;
  }
  if (eligible < 2000) return [];

  const smooth = new Float64Array(bins);
  for (let i = 0; i < bins; i++) {
    const prev = i > 0 ? counts[i - 1] : 0;
    const next = i < bins - 1 ? counts[i + 1] : 0;
    smooth[i] = (prev + counts[i] * 2 + next) / 4;
  }

  const minCount = Math.max(300, eligible * 0.004);
  const peaks: { index: number; count: number }[] = [];
  for (let i = 0; i < bins; i++) {
    if (smooth[i] < minCount) continue;
    const prev = i > 0 ? smooth[i - 1] : 0;
    const next = i < bins - 1 ? smooth[i + 1] : 0;
    if (smooth[i] >= prev && smooth[i] >= next) peaks.push({ index: i, count: smooth[i] });
  }
  peaks.sort((a, b) => b.count - a.count);
  const modes: { hag: number; count: number }[] = [];
  for (const peak of peaks) {
    const hagValue = lo + (peak.index + 0.5) * BIN;
    if (modes.every((mode) => Math.abs(mode.hag - hagValue) >= MIN_SEPARATION)) {
      modes.push({ hag: hagValue, count: peak.count });
    }
    if (modes.length === MAX_FLOORS) break;
  }
  if (modes.length < 2) return [];
  modes.sort((a, b) => a.hag - b.hag);

  let id = nextCandidateId(cloud.meta.candidates);
  const floors: CandidateMeta[] = [];
  const floorNames = ["高度层（HAG）1", "高度层（HAG）2", "高度层（HAG）3"];
  modes.forEach((mode, index) => {
    const indices: number[] = [];
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < count; i++) {
      const h = hag[i];
      if (!Number.isFinite(h) || Math.abs(h - mode.hag) > BAND) continue;
      indices.push(i);
      const x = cloud.positions[i * 3];
      const y = cloud.positions[i * 3 + 1];
      const z = cloud.positions[i * 3 + 2];
      if (x < min[0]) min[0] = x;
      if (y < min[1]) min[1] = y;
      if (z < min[2]) min[2] = z;
      if (x > max[0]) max[0] = x;
      if (y > max[1]) max[1] = y;
      if (z > max[2]) max[2] = z;
    }
    if (indices.length < 250) return;
    const meta = makeEvidenceMeta(
      {
        id,
        key: `floor-${index}`,
        name: floorNames[index] ?? `高度层（HAG）${index + 1}`,
        subtitle: `HAG ${mode.hag.toFixed(2)} m · ±${BAND.toFixed(2)} m 水平带 · 可能为地坪/平台/顶棚`,
        reason:
          "由逐点 HAG 直方图众数自动识别，可能是地坪、平台或顶棚；清理只删除该高度带内的点，不影响其他候选，删除后可撤销。",
        evidence: `HAG 众数 ${mode.hag.toFixed(2)} m`,
        color: FLOOR_COLORS[index % FLOOR_COLORS.length],
      },
      indices.length,
      min,
      max,
      true,
    );
    cloud.candidateIndices.set(meta.id, Uint32Array.from(indices));
    cloud.meta.candidates.push(meta);
    floors.push(meta);
    id += 1;
  });
  return floors;
}