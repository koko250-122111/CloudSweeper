//! cs-index: Morton-sorted point index with exact fixed-radius neighbor search.
//!
//! The public query radius is always in meters. The spatial hash cell size is a
//! separate build parameter and is never substituted for the query radius.

use cs_core::morton_encode_21;
use std::fmt;
use wasm_bindgen::prelude::*;

pub const QUANT_BITS: u32 = 21;
pub const QUANT_MAX: u32 = (1u32 << QUANT_BITS) - 1;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Aabb {
    pub min: [f64; 3],
    pub max: [f64; 3],
}

impl Aabb {
    fn from_positions(positions: &[f32]) -> Option<Self> {
        if positions.is_empty() {
            return None;
        }
        let mut min = [f64::INFINITY; 3];
        let mut max = [f64::NEG_INFINITY; 3];
        for point in positions.chunks_exact(3) {
            for axis in 0..3 {
                let value = point[axis] as f64;
                if value < min[axis] {
                    min[axis] = value;
                }
                if value > max[axis] {
                    max[axis] = value;
                }
            }
        }
        if min.iter().all(|v| v.is_finite()) && max.iter().all(|v| v.is_finite()) {
            Some(Self { min, max })
        } else {
            None
        }
    }

    pub fn span(&self, axis: usize) -> f64 {
        self.max[axis] - self.min[axis]
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IndexError {
    Empty,
    PositionCount(usize),
    NonFinitePosition(usize),
    InvalidCellSize,
    TooManyPoints(usize),
}

impl fmt::Display for IndexError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => write!(f, "positions must not be empty"),
            Self::PositionCount(len) => {
                write!(f, "positions length {len} is not a multiple of 3")
            }
            Self::NonFinitePosition(index) => {
                write!(f, "position component {index} is not finite")
            }
            Self::InvalidCellSize => write!(f, "cell_size must be finite and greater than zero"),
            Self::TooManyPoints(count) => {
                write!(f, "point count {count} exceeds the u32 source-index limit")
            }
        }
    }
}

impl std::error::Error for IndexError {}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Quantizer {
    min: [f64; 3],
    scale: [f64; 3],
    step: [f64; 3],
}

impl Quantizer {
    pub fn new(bounds: Aabb) -> Self {
        let mut scale = [0.0; 3];
        let mut step = [0.0; 3];
        for axis in 0..3 {
            let span = bounds.span(axis);
            if span.is_finite() && span > 0.0 {
                scale[axis] = QUANT_MAX as f64 / span;
                step[axis] = span / QUANT_MAX as f64;
            }
        }
        Self {
            min: bounds.min,
            scale,
            step,
        }
    }

    pub fn quantize(&self, point: [f64; 3]) -> [u32; 3] {
        let mut result = [0u32; 3];
        for axis in 0..3 {
            let scaled = (point[axis] - self.min[axis]) * self.scale[axis];
            if scaled.is_finite() {
                result[axis] = scaled.floor().clamp(0.0, QUANT_MAX as f64) as u32;
            }
        }
        result
    }

    pub fn step(&self) -> [f64; 3] {
        self.step
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct CellKey {
    x: i64,
    y: i64,
    z: i64,
}

impl CellKey {
    fn from_point(point: [f64; 3], origin: [f64; 3], cell_size: f64) -> Self {
        Self {
            x: ((point[0] - origin[0]) / cell_size).floor() as i64,
            y: ((point[1] - origin[1]) / cell_size).floor() as i64,
            z: ((point[2] - origin[2]) / cell_size).floor() as i64,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct CellEntry {
    key: CellKey,
    index: u32,
}

const MAX_DENSE_CELLS: u128 = 4_000_000;
const DENSE_CELLS_PER_POINT: u128 = 16;
const DENSE_CELLS_BASE: u128 = 65_536;

struct DenseCells {
    origin: CellKey,
    nx: u32,
    ny: u32,
    nz: u32,
    start: Vec<u32>,
    indices: Vec<u32>,
}

impl DenseCells {
    fn try_build(bounds: Aabb, cell_size: f64, cells: &[CellEntry], count: usize) -> Option<Self> {
        let origin = CellKey::from_point(bounds.min, bounds.min, cell_size);
        let max_key = CellKey::from_point(bounds.max, bounds.min, cell_size);
        let nx = (max_key.x - origin.x + 1) as u128;
        let ny = (max_key.y - origin.y + 1) as u128;
        let nz = (max_key.z - origin.z + 1) as u128;
        let dense_cells = nx.saturating_mul(ny).saturating_mul(nz);
        let limit = (count as u128)
            .saturating_mul(DENSE_CELLS_PER_POINT)
            .saturating_add(DENSE_CELLS_BASE)
            .min(MAX_DENSE_CELLS);
        if dense_cells > limit || dense_cells > u32::MAX as u128 {
            return None;
        }

        let nx = nx as u32;
        let ny = ny as u32;
        let nz = nz as u32;
        let dense_cells = dense_cells as usize;
        let mut start = vec![0u32; dense_cells + 1];
        for entry in cells {
            let index = dense_index(entry.key, origin, nx, ny, nz)?;
            start[index + 1] += 1;
        }
        for index in 1..=dense_cells {
            start[index] += start[index - 1];
        }

        let mut cursor = start[..dense_cells].to_vec();
        let mut indices = vec![0u32; count];
        for entry in cells {
            let index = dense_index(entry.key, origin, nx, ny, nz)?;
            let position = cursor[index] as usize;
            indices[position] = entry.index;
            cursor[index] += 1;
        }

        Some(Self {
            origin,
            nx,
            ny,
            nz,
            start,
            indices,
        })
    }

    fn range(&self, key: CellKey) -> &[u32] {
        let Some(index) = dense_index(key, self.origin, self.nx, self.ny, self.nz) else {
            return &[];
        };
        let start = self.start[index] as usize;
        let end = self.start[index + 1] as usize;
        &self.indices[start..end]
    }
}

fn dense_index(key: CellKey, origin: CellKey, nx: u32, ny: u32, nz: u32) -> Option<usize> {
    if key.x < origin.x || key.y < origin.y || key.z < origin.z {
        return None;
    }
    let x = key.x - origin.x;
    let y = key.y - origin.y;
    let z = key.z - origin.z;
    if x >= nx as i64 || y >= ny as i64 || z >= nz as i64 {
        return None;
    }
    Some(x as usize + nx as usize * (y as usize + ny as usize * z as usize))
}

enum CellStore {
    Dense(DenseCells),
    Sparse(Vec<CellEntry>),
}

pub struct PointIndex {
    positions: Vec<f32>,
    count: usize,
    bounds: Aabb,
    quantizer: Quantizer,
    cell_size: f64,
    morton_codes: Vec<u64>,
    morton_order: Vec<u32>,
    cell_store: CellStore,
}

impl PointIndex {
    pub fn build(positions: &[f32], cell_size: f64) -> Result<Self, IndexError> {
        Self::build_owned(positions.to_vec(), cell_size)
    }

    /// Build from an owned XYZ buffer, avoiding a second copy of the point data.
    pub fn build_owned(positions: Vec<f32>, cell_size: f64) -> Result<Self, IndexError> {
        if positions.is_empty() {
            return Err(IndexError::Empty);
        }
        if positions.len() % 3 != 0 {
            return Err(IndexError::PositionCount(positions.len()));
        }
        if !cell_size.is_finite() || cell_size <= 0.0 {
            return Err(IndexError::InvalidCellSize);
        }
        let count = positions.len() / 3;
        if count > u32::MAX as usize {
            return Err(IndexError::TooManyPoints(count));
        }
        for (index, value) in positions.iter().enumerate() {
            if !value.is_finite() {
                return Err(IndexError::NonFinitePosition(index));
            }
        }

        let bounds = Aabb::from_positions(&positions).ok_or(IndexError::Empty)?;
        let quantizer = Quantizer::new(bounds);

        let mut morton_codes = Vec::with_capacity(count);
        let mut cells = Vec::with_capacity(count);
        for i in 0..count {
            let offset = i * 3;
            let point = [
                positions[offset] as f64,
                positions[offset + 1] as f64,
                positions[offset + 2] as f64,
            ];
            let quantized = quantizer.quantize(point);
            morton_codes.push(morton_encode_21(quantized[0], quantized[1], quantized[2]));
            cells.push(CellEntry {
                key: CellKey::from_point(point, bounds.min, cell_size),
                index: i as u32,
            });
        }

        let mut morton_order: Vec<u32> = (0..count as u32).collect();
        morton_order.sort_unstable_by_key(|&index| (morton_codes[index as usize], index));
        cells.sort_unstable();

        let cell_store = match DenseCells::try_build(bounds, cell_size, &cells, count) {
            Some(dense) => CellStore::Dense(dense),
            None => CellStore::Sparse(cells),
        };

        Ok(Self {
            positions,
            count,
            bounds,
            quantizer,
            cell_size,
            morton_codes,
            morton_order,
            cell_store,
        })
    }

    pub fn positions(&self) -> &[f32] {
        &self.positions
    }

    pub fn len(&self) -> usize {
        self.count
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    pub fn bounds(&self) -> Aabb {
        self.bounds
    }

    pub fn cell_size(&self) -> f64 {
        self.cell_size
    }

    pub fn quantizer(&self) -> Quantizer {
        self.quantizer
    }

    pub fn morton_code(&self, index: usize) -> Option<u64> {
        self.morton_codes.get(index).copied()
    }

    pub fn morton_order(&self) -> &[u32] {
        &self.morton_order
    }

    pub fn position(&self, index: usize) -> [f64; 3] {
        let offset = index * 3;
        [
            self.positions[offset] as f64,
            self.positions[offset + 1] as f64,
            self.positions[offset + 2] as f64,
        ]
    }

    pub fn radius_search(&self, point: [f64; 3], radius: f64) -> Vec<usize> {
        let mut hits: Vec<(f64, u32)> = Vec::new();
        self.visit_within_radius(point, radius, |index, distance_sq| {
            hits.push((distance_sq, index));
        });
        hits.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        hits.into_iter().map(|(_, index)| index as usize).collect()
    }

    pub fn visit_within_radius<F>(&self, point: [f64; 3], radius: f64, mut visitor: F)
    where
        F: FnMut(u32, f64),
    {
        if !radius.is_finite() || radius < 0.0 || !point.iter().all(|v| v.is_finite()) {
            return;
        }
        for axis in 0..3 {
            if point[axis] < self.bounds.min[axis] - radius
                || point[axis] > self.bounds.max[axis] + radius
            {
                return;
            }
        }

        let cell_radius_f = (radius / self.cell_size).ceil();
        if !cell_radius_f.is_finite() || cell_radius_f > 1024.0 {
            self.visit_brute_force(point, radius, &mut visitor);
            return;
        }
        let cell_radius = cell_radius_f as i64;
        let side = (2 * cell_radius + 1) as u128;
        if side.saturating_mul(side).saturating_mul(side) > self.count as u128 {
            self.visit_brute_force(point, radius, &mut visitor);
            return;
        }

        let center = CellKey::from_point(point, self.bounds.min, self.cell_size);
        let radius_sq = radius * radius;
        for dz in -cell_radius..=cell_radius {
            for dy in -cell_radius..=cell_radius {
                for dx in -cell_radius..=cell_radius {
                    let key = CellKey {
                        x: center.x + dx,
                        y: center.y + dy,
                        z: center.z + dz,
                    };
                    match &self.cell_store {
                        CellStore::Dense(dense) => {
                            for &index in dense.range(key) {
                                self.visit_if_within(index, point, radius_sq, &mut visitor);
                            }
                        }
                        CellStore::Sparse(cells) => {
                            let start = cells.partition_point(|entry| entry.key < key);
                            let end = cells.partition_point(|entry| entry.key <= key);
                            for entry in &cells[start..end] {
                                self.visit_if_within(entry.index, point, radius_sq, &mut visitor);
                            }
                        }
                    }
                }
            }
        }
    }

    /// Counts points within a physical radius, stopping once `limit` is reached.
    ///
    /// The query point itself is included when it is inside the radius. Callers
    /// that need neighbor counts must subtract one for the query point.
    pub fn count_within_radius(&self, point: [f64; 3], radius: f64, limit: usize) -> usize {
        if limit == 0 || !radius.is_finite() || radius < 0.0 || !point.iter().all(|v| v.is_finite())
        {
            return 0;
        }
        for axis in 0..3 {
            if point[axis] < self.bounds.min[axis] - radius
                || point[axis] > self.bounds.max[axis] + radius
            {
                return 0;
            }
        }

        let cell_radius_f = (radius / self.cell_size).ceil();
        if !cell_radius_f.is_finite() || cell_radius_f > 1024.0 {
            return self.count_brute_force(point, radius, limit);
        }
        let cell_radius = cell_radius_f as i64;
        let side = (2 * cell_radius + 1) as u128;
        if side.saturating_mul(side).saturating_mul(side) > self.count as u128 {
            return self.count_brute_force(point, radius, limit);
        }

        let center = CellKey::from_point(point, self.bounds.min, self.cell_size);
        let radius_sq = radius * radius;
        let mut count = 0usize;
        let cell_origin = self.bounds.min;
        let cell_size = self.cell_size;

        // The query's own cell is checked first. In dense indoor scans it often
        // contains enough neighbours to satisfy the early-exit limit.
        let mut consider = |key: CellKey| -> bool {
            let lo = [
                cell_origin[0] + key.x as f64 * cell_size,
                cell_origin[1] + key.y as f64 * cell_size,
                cell_origin[2] + key.z as f64 * cell_size,
            ];
            let hi = [lo[0] + cell_size, lo[1] + cell_size, lo[2] + cell_size];
            let mut min_sq = 0.0;
            let mut max_sq = 0.0;
            for axis in 0..3 {
                let value = point[axis];
                let delta = if value < lo[axis] {
                    lo[axis] - value
                } else if value > hi[axis] {
                    value - hi[axis]
                } else {
                    0.0
                };
                min_sq += delta * delta;
                let far = (value - lo[axis]).abs().max((value - hi[axis]).abs());
                max_sq += far * far;
            }
            if min_sq > radius_sq {
                return false;
            }

            match &self.cell_store {
                CellStore::Dense(dense) => {
                    let range = dense.range(key);
                    if max_sq <= radius_sq {
                        count = (count + range.len()).min(limit);
                        return count >= limit;
                    }
                    for &index in range {
                        if self.is_within(index, point, radius_sq) {
                            count += 1;
                            if count >= limit {
                                return true;
                            }
                        }
                    }
                }
                CellStore::Sparse(cells) => {
                    let start = cells.partition_point(|entry| entry.key < key);
                    let end = cells.partition_point(|entry| entry.key <= key);
                    if max_sq <= radius_sq {
                        count = (count + end - start).min(limit);
                        return count >= limit;
                    }
                    for entry in &cells[start..end] {
                        if self.is_within(entry.index, point, radius_sq) {
                            count += 1;
                            if count >= limit {
                                return true;
                            }
                        }
                    }
                }
            }
            count >= limit
        };

        if consider(center) {
            return count;
        }

        'cells: for dz in -cell_radius..=cell_radius {
            for dy in -cell_radius..=cell_radius {
                for dx in -cell_radius..=cell_radius {
                    if dx == 0 && dy == 0 && dz == 0 {
                        continue;
                    }
                    let key = CellKey {
                        x: center.x + dx,
                        y: center.y + dy,
                        z: center.z + dz,
                    };
                    if consider(key) {
                        break 'cells;
                    }
                }
            }
        }

        count
    }

    fn count_brute_force(&self, point: [f64; 3], radius: f64, limit: usize) -> usize {
        let radius_sq = radius * radius;
        let mut count = 0usize;
        for index in 0..self.count {
            if self.is_within(index as u32, point, radius_sq) {
                count += 1;
                if count >= limit {
                    break;
                }
            }
        }
        count
    }

    fn is_within(&self, index: u32, point: [f64; 3], radius_sq: f64) -> bool {
        let candidate = self.position(index as usize);
        let dx = candidate[0] - point[0];
        let dy = candidate[1] - point[1];
        let dz = candidate[2] - point[2];
        dx * dx + dy * dy + dz * dz <= radius_sq
    }

    fn visit_if_within<F>(&self, index: u32, point: [f64; 3], radius_sq: f64, visitor: &mut F)
    where
        F: FnMut(u32, f64),
    {
        let candidate = self.position(index as usize);
        let dx = candidate[0] - point[0];
        let dy = candidate[1] - point[1];
        let dz = candidate[2] - point[2];
        let distance_sq = dx * dx + dy * dy + dz * dz;
        if distance_sq <= radius_sq {
            visitor(index, distance_sq);
        }
    }

    fn visit_brute_force<F>(&self, point: [f64; 3], radius: f64, visitor: &mut F)
    where
        F: FnMut(u32, f64),
    {
        if !radius.is_finite() || radius < 0.0 || !point.iter().all(|v| v.is_finite()) {
            return;
        }
        let radius_sq = radius * radius;
        for i in 0..self.count {
            self.visit_if_within(i as u32, point, radius_sq, visitor);
        }
    }

    pub fn knn_search(&self, point: [f64; 3], k: usize, radius: f64) -> Vec<usize> {
        let mut hits = self.radius_search(point, radius);
        hits.truncate(k);
        hits
    }

    pub fn brute_force_radius_search(&self, point: [f64; 3], radius: f64) -> Vec<usize> {
        let mut hits: Vec<(f64, u32)> = Vec::new();
        self.visit_brute_force(point, radius, &mut |index, distance_sq| {
            hits.push((distance_sq, index));
        });
        hits.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        hits.into_iter().map(|(_, index)| index as usize).collect()
    }
}

#[wasm_bindgen]
pub struct WasmIndex {
    inner: PointIndex,
}

#[wasm_bindgen]
impl WasmIndex {
    #[wasm_bindgen(constructor)]
    pub fn new(positions: &[f32], cell_size: f64) -> Result<WasmIndex, JsValue> {
        PointIndex::build(positions, cell_size)
            .map(|inner| Self { inner })
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    #[wasm_bindgen]
    pub fn count(&self) -> u32 {
        self.inner.len() as u32
    }

    #[wasm_bindgen]
    pub fn cell_size(&self) -> f64 {
        self.inner.cell_size()
    }

    #[wasm_bindgen]
    pub fn radius_search(&self, x: f64, y: f64, z: f64, radius: f64) -> Result<Vec<u32>, JsValue> {
        validate_query(x, y, z, radius)?;
        Ok(self
            .inner
            .radius_search([x, y, z], radius)
            .into_iter()
            .map(|index| index as u32)
            .collect())
    }

    #[wasm_bindgen]
    pub fn knn_search(
        &self,
        x: f64,
        y: f64,
        z: f64,
        k: u32,
        radius: f64,
    ) -> Result<Vec<u32>, JsValue> {
        validate_query(x, y, z, radius)?;
        Ok(self
            .inner
            .knn_search([x, y, z], k as usize, radius)
            .into_iter()
            .map(|index| index as u32)
            .collect())
    }

    #[wasm_bindgen]
    pub fn brute_force_radius_search(
        &self,
        x: f64,
        y: f64,
        z: f64,
        radius: f64,
    ) -> Result<Vec<u32>, JsValue> {
        validate_query(x, y, z, radius)?;
        Ok(self
            .inner
            .brute_force_radius_search([x, y, z], radius)
            .into_iter()
            .map(|index| index as u32)
            .collect())
    }
}

fn validate_query(x: f64, y: f64, z: f64, radius: f64) -> Result<(), JsValue> {
    if !x.is_finite() || !y.is_finite() || !z.is_finite() {
        return Err(JsValue::from_str("query coordinates must be finite"));
    }
    if !radius.is_finite() || radius < 0.0 {
        return Err(JsValue::from_str(
            "radius must be finite and greater than or equal to zero",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct XorShift64(u64);

    impl XorShift64 {
        fn new(seed: u64) -> Self {
            Self(seed.max(1))
        }

        fn next_u64(&mut self) -> u64 {
            let mut value = self.0;
            value ^= value << 13;
            value ^= value >> 7;
            value ^= value << 17;
            self.0 = value;
            value
        }

        fn unit(&mut self) -> f64 {
            (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
        }

        fn range(&mut self, low: f64, high: f64) -> f64 {
            low + (high - low) * self.unit()
        }
    }

    fn synthetic_positions(count: usize, seed: u64, low: f64, high: f64) -> Vec<f32> {
        let mut rng = XorShift64::new(seed);
        let mut positions = Vec::with_capacity(count * 3);
        for _ in 0..count {
            positions.push(rng.range(low, high) as f32);
            positions.push(rng.range(low, high) as f32);
            positions.push(rng.range(low, high) as f32);
        }
        positions
    }

    #[test]
    fn quantizer_handles_bounds_and_zero_span() {
        let bounds = Aabb {
            min: [-1.0, -2.0, 3.0],
            max: [1.0, 2.0, 5.0],
        };
        let quantizer = Quantizer::new(bounds);
        assert_eq!(quantizer.quantize([-1.0, -2.0, 3.0]), [0, 0, 0]);
        assert_eq!(
            quantizer.quantize([1.0, 2.0, 5.0]),
            [QUANT_MAX, QUANT_MAX, QUANT_MAX]
        );
        assert_eq!(quantizer.quantize([-2.0, -3.0, 2.0]), [0, 0, 0]);
        assert_eq!(
            quantizer.quantize([2.0, 3.0, 6.0]),
            [QUANT_MAX, QUANT_MAX, QUANT_MAX]
        );

        let zero = Quantizer::new(Aabb {
            min: [5.0; 3],
            max: [5.0; 3],
        });
        assert_eq!(zero.quantize([5.0; 3]), [0; 3]);
        assert_eq!(zero.step(), [0.0; 3]);
    }

    #[test]
    fn morton_order_is_sorted_and_stable() {
        let positions = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let index = PointIndex::build(&positions, 1.0).unwrap();
        let order = index.morton_order();
        for pair in order.windows(2) {
            let left = pair[0] as usize;
            let right = pair[1] as usize;
            let left_code = index.morton_code(left).unwrap();
            let right_code = index.morton_code(right).unwrap();
            assert!(left_code < right_code || (left_code == right_code && left < right));
        }
    }

    #[test]
    fn radius_search_matches_bruteforce_100k() {
        let positions = synthetic_positions(100_000, 0x5eed_1234, -50.0, 50.0);
        let index = PointIndex::build(&positions, 1.0).unwrap();
        assert!(matches!(&index.cell_store, CellStore::Dense(_)));
        let mut rng = XorShift64::new(0xabcdef);
        let mut total_neighbors = 0usize;

        for _ in 0..64 {
            let query = [
                rng.range(-50.0, 50.0),
                rng.range(-50.0, 50.0),
                rng.range(-50.0, 50.0),
            ];
            let fast = index.radius_search(query, 2.5);
            let slow = index.brute_force_radius_search(query, 2.5);
            assert_eq!(fast, slow);
            total_neighbors += fast.len();
        }
        assert!(total_neighbors > 0);
    }

    #[test]
    fn sparse_directory_matches_bruteforce_small() {
        let positions = synthetic_positions(5_000, 0x0dd_ba11, -50.0, 50.0);
        let index = PointIndex::build(&positions, 0.5).unwrap();
        assert!(matches!(&index.cell_store, CellStore::Sparse(_)));
        let mut rng = XorShift64::new(0xfeed_beef);
        let mut total_neighbors = 0usize;

        let source = [
            positions[0] as f64,
            positions[1] as f64,
            positions[2] as f64,
        ];
        let fast = index.radius_search(source, 1.0);
        assert_eq!(fast, index.brute_force_radius_search(source, 1.0));
        total_neighbors += fast.len();

        for _ in 0..32 {
            let query = [
                rng.range(-50.0, 50.0),
                rng.range(-50.0, 50.0),
                rng.range(-50.0, 50.0),
            ];
            let fast = index.radius_search(query, 1.0);
            let slow = index.brute_force_radius_search(query, 1.0);
            assert_eq!(fast, slow);
            total_neighbors += fast.len();
        }
        assert!(total_neighbors > 0);
    }

    #[test]
    fn dense_directory_matches_bruteforce_100k() {
        let positions = synthetic_positions(100_000, 0x5eed_1234, -50.0, 50.0);
        let index = PointIndex::build(&positions, 2.5).unwrap();
        assert!(matches!(&index.cell_store, CellStore::Dense(_)));
        let mut rng = XorShift64::new(0xabcdef);
        let mut total_neighbors = 0usize;

        for _ in 0..64 {
            let query = [
                rng.range(-50.0, 50.0),
                rng.range(-50.0, 50.0),
                rng.range(-50.0, 50.0),
            ];
            let fast = index.radius_search(query, 2.5);
            let slow = index.brute_force_radius_search(query, 2.5);
            assert_eq!(fast, slow);
            total_neighbors += fast.len();
        }
        assert!(total_neighbors > 0);
    }

    #[test]
    fn radius_is_physical_meters() {
        let positions = [0.0, 0.0, 0.0, 0.99, 0.0, 0.0, 1.01, 0.0, 0.0];
        let index = PointIndex::build(&positions, 1.0).unwrap();
        let hits = index.radius_search([0.0, 0.0, 0.0], 1.0);
        assert_eq!(hits, vec![0, 1]);
    }

    #[test]
    fn zero_radius_returns_exact_duplicates() {
        let positions = [1.0, 2.0, 3.0, 1.0, 2.0, 3.0, 1.001, 2.0, 3.0];
        let index = PointIndex::build(&positions, 1.0).unwrap();
        assert_eq!(index.radius_search([1.0, 2.0, 3.0], 0.0), vec![0, 1]);
    }

    #[test]
    fn large_radius_falls_back_and_matches_bruteforce() {
        let positions = synthetic_positions(1_000, 0x1234_5678, -10.0, 10.0);
        let index = PointIndex::build(&positions, 1.0).unwrap();
        let query = [0.5, -0.5, 1.5];
        assert_eq!(
            index.radius_search(query, 1000.0),
            index.brute_force_radius_search(query, 1000.0)
        );
    }

    #[test]
    fn count_within_radius_matches_bruteforce_and_respects_limit() {
        let positions = synthetic_positions(100_000, 0x7117_c0de, -50.0, 50.0);
        let index = PointIndex::build(&positions, 2.5).unwrap();
        let mut rng = XorShift64::new(0xc0ff_ee11);
        let mut total = 0usize;

        for _ in 0..64 {
            let query = [
                rng.range(-50.0, 50.0),
                rng.range(-50.0, 50.0),
                rng.range(-50.0, 50.0),
            ];
            let exact = index.brute_force_radius_search(query, 3.0).len();
            assert_eq!(index.count_within_radius(query, 3.0, usize::MAX), exact);
            let limited = index.count_within_radius(query, 3.0, 7);
            assert_eq!(limited, exact.min(7));
            total += exact;
        }
        assert!(total > 0);
        assert_eq!(index.count_within_radius([0.0; 3], 1.0, 0), 0);
    }

    #[test]
    fn count_within_radius_matches_sparse_directory() {
        let positions = synthetic_positions(5_000, 0x5a17_e001, -50.0, 50.0);
        let index = PointIndex::build(&positions, 0.5).unwrap();
        assert!(matches!(&index.cell_store, CellStore::Sparse(_)));
        let query = [
            positions[0] as f64,
            positions[1] as f64,
            positions[2] as f64,
        ];
        let exact = index.brute_force_radius_search(query, 1.0).len();
        assert_eq!(index.count_within_radius(query, 1.0, usize::MAX), exact);
        assert_eq!(index.count_within_radius(query, 1.0, 3), exact.min(3));
    }

    #[test]
    fn knn_search_truncates_sorted_results() {
        let positions = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 2.0, 0.0, 0.0];
        let index = PointIndex::build(&positions, 1.0).unwrap();
        assert_eq!(index.knn_search([0.0, 0.0, 0.0], 2, 3.0), vec![0, 1]);
    }

    #[test]
    fn invalid_inputs_are_rejected() {
        assert!(matches!(
            PointIndex::build(&[], 1.0),
            Err(IndexError::Empty)
        ));
        assert!(matches!(
            PointIndex::build(&[0.0, 1.0], 1.0),
            Err(IndexError::PositionCount(2))
        ));
        assert!(matches!(
            PointIndex::build(&[0.0, 0.0, 0.0], 0.0),
            Err(IndexError::InvalidCellSize)
        ));
        assert!(matches!(
            PointIndex::build(&[f32::NAN, 0.0, 0.0], 1.0),
            Err(IndexError::NonFinitePosition(0))
        ));
    }
}
