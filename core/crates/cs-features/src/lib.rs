//! Exact local PCA features on point clouds.
//!
//! The hot path uses a fixed-size bounded kNN, f64 covariance accumulation and a
//! specialized symmetric 3x3 Jacobi eigensolver. No per-point heap allocation.

use cs_index::{IndexError, PointIndex};
use std::f64::consts::PI;
use std::fmt;
use wasm_bindgen::prelude::*;

pub const MAX_K: usize = 64;
pub const MIN_NEIGHBORS: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FeatureConfig {
    pub k: usize,
    pub max_radius: f64,
    pub density_radius: f64,
    pub min_neighbors: usize,
}

impl Default for FeatureConfig {
    fn default() -> Self {
        Self {
            k: 16,
            max_radius: 0.5,
            density_radius: 0.5,
            min_neighbors: MIN_NEIGHBORS,
        }
    }
}

impl FeatureConfig {
    pub fn validate(&self) -> Result<(), FeatureError> {
        if self.k < MIN_NEIGHBORS || self.k > MAX_K {
            return Err(FeatureError::InvalidK(self.k));
        }
        if self.min_neighbors < MIN_NEIGHBORS || self.min_neighbors > self.k {
            return Err(FeatureError::InvalidMinNeighbors(self.min_neighbors));
        }
        if !self.max_radius.is_finite() || self.max_radius <= 0.0 {
            return Err(FeatureError::InvalidRadius(self.max_radius));
        }
        if !self.density_radius.is_finite()
            || self.density_radius <= 0.0
            || self.density_radius > self.max_radius
        {
            return Err(FeatureError::InvalidDensityRadius(self.density_radius));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum FeatureError {
    InvalidK(usize),
    InvalidMinNeighbors(usize),
    InvalidRadius(f64),
    InvalidDensityRadius(f64),
    InvalidCoreCount(usize),
    Index(IndexError),
}

impl fmt::Display for FeatureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidK(k) => write!(f, "k must be in [{MIN_NEIGHBORS}, {MAX_K}], got {k}"),
            Self::InvalidMinNeighbors(n) => {
                write!(f, "min_neighbors must be in [{MIN_NEIGHBORS}, k], got {n}")
            }
            Self::InvalidRadius(r) => {
                write!(f, "max_radius must be finite and positive, got {r}")
            }
            Self::InvalidDensityRadius(r) => write!(
                f,
                "density_radius must be finite, positive and <= max_radius, got {r}"
            ),
            Self::InvalidCoreCount(n) => write!(f, "core_count {n} is invalid"),
            Self::Index(error) => write!(f, "index error: {error}"),
        }
    }
}

impl std::error::Error for FeatureError {}

impl From<IndexError> for FeatureError {
    fn from(value: IndexError) -> Self {
        Self::Index(value)
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct PointFeature {
    pub normal: [f32; 3],
    pub curvature: f32,
    pub density: f32,
    pub neighbor_count: u32,
    /// Mean distance to the retained k nearest neighbours (excluding self).
    pub mean_distance: f32,
    /// Median z of the retained k nearest neighbours.
    pub local_z_median: f32,
    /// Median absolute deviation of neighbour z around `local_z_median`.
    pub local_z_mad: f32,
    pub valid: bool,
}

pub struct FeatureChunk {
    pub start: usize,
    pub count: usize,
    pub normals: Vec<f32>,
    pub curvature: Vec<f32>,
    pub density: Vec<f32>,
    pub neighbor_counts: Vec<u32>,
    pub mean_distances: Vec<f32>,
    pub local_z_medians: Vec<f32>,
    pub local_z_mads: Vec<f32>,
    pub valid: Vec<u8>,
    pub valid_count: usize,
}

impl FeatureChunk {
    fn empty(start: usize) -> Self {
        Self {
            start,
            count: 0,
            normals: Vec::new(),
            curvature: Vec::new(),
            density: Vec::new(),
            neighbor_counts: Vec::new(),
            mean_distances: Vec::new(),
            local_z_medians: Vec::new(),
            local_z_mads: Vec::new(),
            valid: Vec::new(),
            valid_count: 0,
        }
    }
}

pub struct FeatureExtractor {
    index: PointIndex,
    config: FeatureConfig,
    core_count: usize,
    next: usize,
}

impl FeatureExtractor {
    pub fn new(
        positions: &[f32],
        core_count: usize,
        config: FeatureConfig,
    ) -> Result<Self, FeatureError> {
        config.validate()?;
        let total = positions.len() / 3;
        if core_count == 0 || core_count > total {
            return Err(FeatureError::InvalidCoreCount(core_count));
        }
        let index = PointIndex::build(positions, config.max_radius)?;
        Ok(Self {
            index,
            config,
            core_count,
            next: 0,
        })
    }

    pub fn core_count(&self) -> usize {
        self.core_count
    }

    pub fn remaining(&self) -> usize {
        self.core_count - self.next
    }

    pub fn index(&self) -> &PointIndex {
        &self.index
    }

    pub fn feature_at(&self, index: usize) -> Option<PointFeature> {
        if index >= self.core_count {
            return None;
        }
        Some(self.compute_feature(index, self.index.position(index)))
    }

    pub fn process_chunk(&mut self, max_points: usize) -> FeatureChunk {
        let start = self.next;
        let end = (start + max_points).min(self.core_count);
        if end <= start {
            return FeatureChunk::empty(start);
        }
        let count = end - start;
        let mut normals = Vec::with_capacity(count * 3);
        let mut curvature = Vec::with_capacity(count);
        let mut density = Vec::with_capacity(count);
        let mut neighbor_counts = Vec::with_capacity(count);
        let mut mean_distances = Vec::with_capacity(count);
        let mut local_z_medians = Vec::with_capacity(count);
        let mut local_z_mads = Vec::with_capacity(count);
        let mut valid = Vec::with_capacity(count);
        let mut valid_count = 0;

        for query_index in start..end {
            let point = self.index.position(query_index);
            let feature = self.compute_feature(query_index, point);
            normals.extend_from_slice(&feature.normal);
            curvature.push(feature.curvature);
            density.push(feature.density);
            neighbor_counts.push(feature.neighbor_count);
            mean_distances.push(feature.mean_distance);
            local_z_medians.push(feature.local_z_median);
            local_z_mads.push(feature.local_z_mad);
            valid.push(u8::from(feature.valid));
            valid_count += usize::from(feature.valid);
        }
        self.next = end;

        FeatureChunk {
            start,
            count,
            normals,
            curvature,
            density,
            neighbor_counts,
            mean_distances,
            local_z_medians,
            local_z_mads,
            valid,
            valid_count,
        }
    }

    fn compute_feature(&self, query_index: usize, point: [f64; 3]) -> PointFeature {
        compute_feature(&self.index, query_index, point, &self.config)
    }
}

/// Computes the feature of one point against an existing index.
///
/// This allows callers such as the denoiser to reuse an index instead of
///building a second one. The config is expected to be validated already.
pub fn compute_feature_at(
    index: &PointIndex,
    query_index: usize,
    config: &FeatureConfig,
) -> Result<PointFeature, FeatureError> {
    if query_index >= index.len() {
        return Err(FeatureError::InvalidCoreCount(query_index));
    }
    Ok(compute_feature(
        index,
        query_index,
        index.position(query_index),
        config,
    ))
}

fn compute_feature(
    index: &PointIndex,
    query_index: usize,
    point: [f64; 3],
    config: &FeatureConfig,
) -> PointFeature {
    let k = config.k;
    let max_radius_sq = config.max_radius * config.max_radius;
    let density_radius_sq = config.density_radius * config.density_radius;
    let mut neighbors = [Neighbor::default(); MAX_K];
    let mut used = 0usize;
    let mut density_count = 0u32;

    index.visit_within_radius(point, config.max_radius, |candidate_index, distance_sq| {
        if candidate_index as usize == query_index {
            return;
        }
        if distance_sq <= density_radius_sq {
            density_count = density_count.saturating_add(1);
        }
        if distance_sq > max_radius_sq {
            return;
        }

        let candidate = Neighbor {
            distance_sq,
            index: candidate_index,
        };
        if used < k {
            let mut position = used;
            while position > 0 && better(candidate, neighbors[position - 1]) {
                neighbors[position] = neighbors[position - 1];
                position -= 1;
            }
            neighbors[position] = candidate;
            used += 1;
        } else if better(candidate, neighbors[k - 1]) {
            let mut position = k - 1;
            while position > 0 && better(candidate, neighbors[position - 1]) {
                neighbors[position] = neighbors[position - 1];
                position -= 1;
            }
            neighbors[position] = candidate;
        }
    });

    let density = density_count as f64 / ((4.0 / 3.0) * PI * config.density_radius.powi(3));
    let mut local_z = [0.0f64; MAX_K];
    let mut distance_sum = 0.0f64;
    for (slot, neighbor) in neighbors[..used].iter().enumerate() {
        distance_sum += neighbor.distance_sq.sqrt();
        local_z[slot] = index.position(neighbor.index as usize)[2];
    }
    let mean_distance = if used > 0 {
        distance_sum / used as f64
    } else {
        0.0
    };
    let (local_z_median, local_z_mad) = local_z_stats(&mut local_z[..used]);

    let base = PointFeature {
        density: density as f32,
        neighbor_count: density_count,
        mean_distance: mean_distance as f32,
        local_z_median: local_z_median as f32,
        local_z_mad: local_z_mad as f32,
        ..PointFeature::default()
    };

    if used < config.min_neighbors {
        return base;
    }

    let mut sum_x = 0.0;
    let mut sum_y = 0.0;
    let mut sum_z = 0.0;
    let mut sum_xx = 0.0;
    let mut sum_yy = 0.0;
    let mut sum_zz = 0.0;
    let mut sum_xy = 0.0;
    let mut sum_xz = 0.0;
    let mut sum_yz = 0.0;

    for neighbor in &neighbors[..used] {
        let candidate = index.position(neighbor.index as usize);
        let x = candidate[0] - point[0];
        let y = candidate[1] - point[1];
        let z = candidate[2] - point[2];
        sum_x += x;
        sum_y += y;
        sum_z += z;
        sum_xx += x * x;
        sum_yy += y * y;
        sum_zz += z * z;
        sum_xy += x * y;
        sum_xz += x * z;
        sum_yz += y * z;
    }

    let inverse = 1.0 / used as f64;
    let mean_x = sum_x * inverse;
    let mean_y = sum_y * inverse;
    let mean_z = sum_z * inverse;
    let cov_xx = (sum_xx * inverse - mean_x * mean_x).max(0.0);
    let cov_yy = (sum_yy * inverse - mean_y * mean_y).max(0.0);
    let cov_zz = (sum_zz * inverse - mean_z * mean_z).max(0.0);
    let cov_xy = sum_xy * inverse - mean_x * mean_y;
    let cov_xz = sum_xz * inverse - mean_x * mean_z;
    let cov_yz = sum_yz * inverse - mean_y * mean_z;
    let trace = cov_xx + cov_yy + cov_zz;

    if !trace.is_finite() || trace <= 1.0e-24 {
        return base;
    }

    let (eigenvalues, eigenvectors) = symmetric_eigen_3x3([
        [cov_xx, cov_xy, cov_xz],
        [cov_xy, cov_yy, cov_yz],
        [cov_xz, cov_yz, cov_zz],
    ]);
    let lambda0 = eigenvalues[0].max(0.0);
    let lambda1 = eigenvalues[1].max(0.0);
    let lambda2 = eigenvalues[2].max(0.0);

    if lambda1 <= 1.0e-12 * trace || lambda2 <= 1.0e-12 * trace {
        return base;
    }

    let Some(normal) = normalize(eigenvectors[0]) else {
        return base;
    };

    let curvature = (lambda0 / trace).clamp(0.0, 1.0);
    PointFeature {
        normal: [normal[0] as f32, normal[1] as f32, normal[2] as f32],
        curvature: curvature as f32,
        valid: true,
        ..base
    }
}

fn local_z_stats(values: &mut [f64]) -> (f64, f64) {
    if values.is_empty() {
        return (0.0, 0.0);
    }
    values.sort_unstable_by(|left, right| left.total_cmp(right));
    let median = median_of_sorted(values);
    for value in values.iter_mut() {
        *value = (*value - median).abs();
    }
    values.sort_unstable_by(|left, right| left.total_cmp(right));
    (median, median_of_sorted(values))
}

fn median_of_sorted(values: &[f64]) -> f64 {
    let middle = values.len() / 2;
    if values.len() % 2 == 0 {
        0.5 * (values[middle - 1] + values[middle])
    } else {
        values[middle]
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct Neighbor {
    distance_sq: f64,
    index: u32,
}

fn better(left: Neighbor, right: Neighbor) -> bool {
    left.distance_sq < right.distance_sq
        || (left.distance_sq == right.distance_sq && left.index < right.index)
}

fn normalize(vector: [f64; 3]) -> Option<[f64; 3]> {
    let length_sq = vector[0] * vector[0] + vector[1] * vector[1] + vector[2] * vector[2];
    if !length_sq.is_finite() || length_sq <= 1.0e-30 {
        return None;
    }
    let inverse = 1.0 / length_sq.sqrt();
    Some([
        vector[0] * inverse,
        vector[1] * inverse,
        vector[2] * inverse,
    ])
}

fn largest_off_diagonal(matrix: &[[f64; 3]; 3]) -> (usize, usize, f64) {
    let mut p = 0;
    let mut q = 1;
    let mut maximum = matrix[0][1].abs();
    if matrix[0][2].abs() > maximum {
        p = 0;
        q = 2;
        maximum = matrix[0][2].abs();
    }
    if matrix[1][2].abs() > maximum {
        p = 1;
        q = 2;
        maximum = matrix[1][2].abs();
    }
    (p, q, maximum)
}

fn symmetric_eigen_3x3(mut matrix: [[f64; 3]; 3]) -> ([f64; 3], [[f64; 3]; 3]) {
    let mut vectors = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];

    for _ in 0..16 {
        let (p, q, off_diagonal) = largest_off_diagonal(&matrix);
        let scale = matrix[0][0].abs() + matrix[1][1].abs() + matrix[2][2].abs() + 1.0e-300;
        if off_diagonal <= 1.0e-14 * scale {
            break;
        }

        let app = matrix[p][p];
        let aqq = matrix[q][q];
        let apq = matrix[p][q];
        if apq == 0.0 {
            break;
        }

        let theta = (aqq - app) / (2.0 * apq);
        let t = if theta >= 0.0 {
            1.0 / (theta + (theta * theta + 1.0).sqrt())
        } else {
            -1.0 / (-theta + (theta * theta + 1.0).sqrt())
        };
        let c = 1.0 / (1.0 + t * t).sqrt();
        let s = t * c;

        matrix[p][p] = c * c * app - 2.0 * s * c * apq + s * s * aqq;
        matrix[q][q] = s * s * app + 2.0 * s * c * apq + c * c * aqq;
        matrix[p][q] = 0.0;
        matrix[q][p] = 0.0;

        for r in 0..3 {
            if r != p && r != q {
                let arp = matrix[r][p];
                let arq = matrix[r][q];
                matrix[r][p] = c * arp - s * arq;
                matrix[p][r] = matrix[r][p];
                matrix[r][q] = s * arp + c * arq;
                matrix[q][r] = matrix[r][q];
            }
        }

        for row in &mut vectors {
            let vp = row[p];
            let vq = row[q];
            row[p] = c * vp - s * vq;
            row[q] = s * vp + c * vq;
        }
    }

    let mut order = [0usize, 1, 2];
    order.sort_unstable_by(|&left, &right| matrix[left][left].total_cmp(&matrix[right][right]));
    let eigenvalues = [
        matrix[order[0]][order[0]],
        matrix[order[1]][order[1]],
        matrix[order[2]][order[2]],
    ];
    let eigenvectors = [
        [
            vectors[0][order[0]],
            vectors[1][order[0]],
            vectors[2][order[0]],
        ],
        [
            vectors[0][order[1]],
            vectors[1][order[1]],
            vectors[2][order[1]],
        ],
        [
            vectors[0][order[2]],
            vectors[1][order[2]],
            vectors[2][order[2]],
        ],
    ];
    (eigenvalues, eigenvectors)
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn wasm_memory_bytes() -> f64 {
    core::arch::wasm32::memory_size(0) as f64 * 65_536.0
}

#[wasm_bindgen]
pub struct WasmFeatureExtractor {
    inner: FeatureExtractor,
}

#[wasm_bindgen]
impl WasmFeatureExtractor {
    #[wasm_bindgen(constructor)]
    pub fn new(
        positions: &[f32],
        core_count: u32,
        k: u32,
        max_radius: f64,
        density_radius: f64,
        min_neighbors: u32,
    ) -> Result<WasmFeatureExtractor, JsValue> {
        let config = FeatureConfig {
            k: k as usize,
            max_radius,
            density_radius,
            min_neighbors: min_neighbors as usize,
        };
        FeatureExtractor::new(positions, core_count as usize, config)
            .map(|inner| Self { inner })
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    #[wasm_bindgen]
    pub fn core_count(&self) -> u32 {
        self.inner.core_count() as u32
    }

    #[wasm_bindgen]
    pub fn remaining(&self) -> u32 {
        self.inner.remaining() as u32
    }

    #[wasm_bindgen]
    pub fn process(&mut self, max_points: u32) -> Result<WasmFeatureChunk, JsValue> {
        if max_points == 0 {
            return Err(JsValue::from_str("max_points must be greater than zero"));
        }
        Ok(WasmFeatureChunk {
            inner: self.inner.process_chunk(max_points as usize),
        })
    }
}

#[wasm_bindgen]
pub struct WasmFeatureChunk {
    inner: FeatureChunk,
}

#[wasm_bindgen]
impl WasmFeatureChunk {
    #[wasm_bindgen]
    pub fn start(&self) -> u32 {
        self.inner.start as u32
    }

    #[wasm_bindgen]
    pub fn count(&self) -> u32 {
        self.inner.count as u32
    }

    #[wasm_bindgen]
    pub fn valid_count(&self) -> u32 {
        self.inner.valid_count as u32
    }

    #[wasm_bindgen]
    pub fn normals(&self) -> Vec<f32> {
        self.inner.normals.clone()
    }

    #[wasm_bindgen]
    pub fn curvature(&self) -> Vec<f32> {
        self.inner.curvature.clone()
    }

    #[wasm_bindgen]
    pub fn density(&self) -> Vec<f32> {
        self.inner.density.clone()
    }

    #[wasm_bindgen]
    pub fn neighbor_counts(&self) -> Vec<u32> {
        self.inner.neighbor_counts.clone()
    }

    #[wasm_bindgen]
    pub fn mean_distances(&self) -> Vec<f32> {
        self.inner.mean_distances.clone()
    }

    #[wasm_bindgen]
    pub fn local_z_medians(&self) -> Vec<f32> {
        self.inner.local_z_medians.clone()
    }

    #[wasm_bindgen]
    pub fn local_z_mads(&self) -> Vec<f32> {
        self.inner.local_z_mads.clone()
    }

    #[wasm_bindgen]
    pub fn valid(&self) -> Vec<u8> {
        self.inner.valid.clone()
    }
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

    fn config() -> FeatureConfig {
        FeatureConfig {
            k: 16,
            max_radius: 3.0,
            density_radius: 3.0,
            min_neighbors: 3,
        }
    }

    fn median_of(values: &mut [f64]) -> f64 {
        values.sort_unstable_by(|left, right| left.total_cmp(right));
        let middle = values.len() / 2;
        if values.len() % 2 == 0 {
            0.5 * (values[middle - 1] + values[middle])
        } else {
            values[middle]
        }
    }

    fn plane_points() -> Vec<f32> {
        let mut positions = Vec::new();
        for ix in -40..=40 {
            for iy in -40..=40 {
                positions.push(ix as f32 * 0.05);
                positions.push(iy as f32 * 0.05);
                positions.push(0.0);
            }
        }
        positions
    }

    #[test]
    fn plane_normal_and_zero_curvature() {
        let positions = plane_points();
        let count = positions.len() / 3;
        let extractor = FeatureExtractor::new(&positions, count, config()).unwrap();
        let feature = extractor.feature_at(0).unwrap();
        assert!(feature.valid);
        assert!(feature.normal[2].abs() > 0.999);
        assert!(feature.curvature < 1.0e-6);
    }

    #[test]
    fn sphere_normal_is_radial() {
        let mut positions = Vec::new();
        let radius = 5.0;
        for i in 0..80 {
            let theta = i as f64 / 80.0 * std::f64::consts::PI;
            for j in 0..120 {
                let phi = j as f64 / 120.0 * std::f64::consts::TAU;
                positions.push((radius * theta.sin() * phi.cos()) as f32);
                positions.push((radius * theta.sin() * phi.sin()) as f32);
                positions.push((radius * theta.cos()) as f32);
            }
        }
        let count = positions.len() / 3;
        let extractor = FeatureExtractor::new(&positions, count, config()).unwrap();
        let feature = extractor.feature_at(40 * 120).unwrap();
        assert!(feature.valid);
        let expected = [1.0, 0.0, 0.0];
        let dot = feature.normal[0] as f64 * expected[0]
            + feature.normal[1] as f64 * expected[1]
            + feature.normal[2] as f64 * expected[2];
        assert!(dot.abs() > 0.99, "normal dot {dot}");
        assert!(feature.curvature > 0.0);
    }

    #[test]
    fn rotation_preserves_plane_normal() {
        let positions = plane_points();
        let angle: f64 = 0.7;
        let c = angle.cos();
        let s = angle.sin();
        let mut rotated = Vec::with_capacity(positions.len());
        for point in positions.chunks_exact(3) {
            let x = point[0] as f64;
            let z = point[2] as f64;
            rotated.push((c * x + s * z) as f32);
            rotated.push(point[1]);
            rotated.push((-s * x + c * z) as f32);
        }
        let count = rotated.len() / 3;
        let extractor = FeatureExtractor::new(&rotated, count, config()).unwrap();
        let feature = extractor.feature_at(0).unwrap();
        let expected = [s, 0.0, c];
        let dot = feature.normal[0] as f64 * expected[0]
            + feature.normal[1] as f64 * expected[1]
            + feature.normal[2] as f64 * expected[2];
        assert!(feature.valid);
        assert!(dot.abs() > 0.999, "rotated normal dot {dot}");
    }

    #[test]
    fn collinear_neighborhood_is_invalid() {
        let positions = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 2.0, 0.0, 0.0];
        let extractor = FeatureExtractor::new(&positions, 3, config()).unwrap();
        let feature = extractor.feature_at(0).unwrap();
        assert!(!feature.valid);
        assert_eq!(feature.normal, [0.0; 3]);
    }

    #[test]
    fn duplicate_neighborhood_is_invalid() {
        let positions = [1.0, 2.0, 3.0, 1.0, 2.0, 3.0, 1.0, 2.0, 3.0];
        let extractor = FeatureExtractor::new(&positions, 3, config()).unwrap();
        let feature = extractor.feature_at(0).unwrap();
        assert!(!feature.valid);
    }

    #[test]
    fn density_count_matches_bruteforce() {
        let mut positions = Vec::new();
        for x in -3..=3 {
            for y in -3..=3 {
                for z in -3..=3 {
                    positions.push(x as f32);
                    positions.push(y as f32);
                    positions.push(z as f32);
                }
            }
        }
        let count = positions.len() / 3;
        let extractor = FeatureExtractor::new(
            &positions,
            count,
            FeatureConfig {
                k: 16,
                max_radius: 2.5,
                density_radius: 2.5,
                min_neighbors: 3,
            },
        )
        .unwrap();
        let feature = extractor.feature_at(0).unwrap();
        let query = extractor.index().position(0);
        let mut expected = 0u32;
        for index in 1..count {
            let point = extractor.index().position(index);
            let dx = point[0] - query[0];
            let dy = point[1] - query[1];
            let dz = point[2] - query[2];
            if dx * dx + dy * dy + dz * dz <= 2.5 * 2.5 {
                expected += 1;
            }
        }
        assert_eq!(feature.neighbor_count, expected);
    }

    #[test]
    fn features_match_bruteforce_pca() {
        let mut rng = XorShift64::new(0x5eed_f00d);
        let mut positions = Vec::new();
        for _ in 0..5_000 {
            positions.push(rng.range(-10.0, 10.0) as f32);
            positions.push(rng.range(-10.0, 10.0) as f32);
            positions.push(rng.range(-10.0, 10.0) as f32);
        }
        let count = positions.len() / 3;
        let config = FeatureConfig {
            k: 16,
            max_radius: 2.0,
            density_radius: 2.0,
            min_neighbors: 3,
        };
        let extractor = FeatureExtractor::new(&positions, count, config).unwrap();
        let mut checked = 0;
        for query_index in (0..count).step_by(97).take(32) {
            let query = extractor.index().position(query_index);
            let mut neighbors: Vec<(f64, u32)> = Vec::new();
            for index in 0..count {
                if index == query_index {
                    continue;
                }
                let point = extractor.index().position(index);
                let dx = point[0] - query[0];
                let dy = point[1] - query[1];
                let dz = point[2] - query[2];
                let distance_sq = dx * dx + dy * dy + dz * dz;
                if distance_sq <= config.max_radius * config.max_radius {
                    neighbors.push((distance_sq, index as u32));
                }
            }
            neighbors.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
            neighbors.truncate(config.k);
            assert!(neighbors.len() >= config.min_neighbors);
            let expected_mean_distance = neighbors
                .iter()
                .map(|neighbor| neighbor.0.sqrt())
                .sum::<f64>()
                / neighbors.len() as f64;
            let mut zs: Vec<f64> = neighbors
                .iter()
                .map(|neighbor| extractor.index().position(neighbor.1 as usize)[2])
                .collect();
            let expected_z_median = median_of(&mut zs);
            let mut deviations: Vec<f64> = zs
                .iter()
                .map(|value| (value - expected_z_median).abs())
                .collect();
            let expected_z_mad = median_of(&mut deviations);

            let mut sum_x = 0.0;
            let mut sum_y = 0.0;
            let mut sum_z = 0.0;
            let mut sum_xx = 0.0;
            let mut sum_yy = 0.0;
            let mut sum_zz = 0.0;
            let mut sum_xy = 0.0;
            let mut sum_xz = 0.0;
            let mut sum_yz = 0.0;
            for (_, index) in &neighbors {
                let point = extractor.index().position(*index as usize);
                let x = point[0] - query[0];
                let y = point[1] - query[1];
                let z = point[2] - query[2];
                sum_x += x;
                sum_y += y;
                sum_z += z;
                sum_xx += x * x;
                sum_yy += y * y;
                sum_zz += z * z;
                sum_xy += x * y;
                sum_xz += x * z;
                sum_yz += y * z;
            }
            let inverse = 1.0 / neighbors.len() as f64;
            let mean_x = sum_x * inverse;
            let mean_y = sum_y * inverse;
            let mean_z = sum_z * inverse;
            let covariance = nalgebra::Matrix3::new(
                sum_xx * inverse - mean_x * mean_x,
                sum_xy * inverse - mean_x * mean_y,
                sum_xz * inverse - mean_x * mean_z,
                sum_xy * inverse - mean_x * mean_y,
                sum_yy * inverse - mean_y * mean_y,
                sum_yz * inverse - mean_y * mean_z,
                sum_xz * inverse - mean_x * mean_z,
                sum_yz * inverse - mean_y * mean_z,
                sum_zz * inverse - mean_z * mean_z,
            );
            let eigen = nalgebra::SymmetricEigen::new(covariance);
            let mut pairs: Vec<(f64, [f64; 3])> = (0..3)
                .map(|column| {
                    (
                        eigen.eigenvalues[column],
                        [
                            eigen.eigenvectors[(0, column)],
                            eigen.eigenvectors[(1, column)],
                            eigen.eigenvectors[(2, column)],
                        ],
                    )
                })
                .collect();
            pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
            let trace = pairs.iter().map(|pair| pair.0.max(0.0)).sum::<f64>();
            assert!(trace > 0.0);
            let expected_curvature = pairs[0].0.max(0.0) / trace;
            let expected_normal = normalize(pairs[0].1).unwrap();

            let feature = extractor.feature_at(query_index).unwrap();
            assert!(feature.valid);
            let dot = feature.normal[0] as f64 * expected_normal[0]
                + feature.normal[1] as f64 * expected_normal[1]
                + feature.normal[2] as f64 * expected_normal[2];
            assert!(dot.abs() > 0.999, "normal dot {dot}");
            assert!(
                (feature.curvature as f64 - expected_curvature).abs() < 1.0e-6,
                "curvature {} vs {}",
                feature.curvature,
                expected_curvature
            );
            assert!(
                (feature.mean_distance as f64 - expected_mean_distance).abs() < 1.0e-5,
                "mean distance {} vs {}",
                feature.mean_distance,
                expected_mean_distance
            );
            assert!(
                (feature.local_z_median as f64 - expected_z_median).abs() < 1.0e-4,
                "local z median {} vs {}",
                feature.local_z_median,
                expected_z_median
            );
            assert!(
                (feature.local_z_mad as f64 - expected_z_mad).abs() < 1.0e-4,
                "local z mad {} vs {}",
                feature.local_z_mad,
                expected_z_mad
            );
            checked += 1;
        }
        assert!(checked >= 32);
    }

    #[test]
    fn chunked_processing_matches_single_point() {
        let positions = plane_points();
        let count = positions.len() / 3;
        let mut extractor = FeatureExtractor::new(&positions, count, config()).unwrap();
        let chunk = extractor.process_chunk(17);
        assert_eq!(chunk.start, 0);
        assert_eq!(chunk.count, 17);
        let direct = extractor.feature_at(0).unwrap();
        assert_eq!(&chunk.normals[..3], &direct.normal[..]);
        assert_eq!(chunk.curvature[0], direct.curvature);
        assert_eq!(chunk.density[0], direct.density);
        assert_eq!(chunk.neighbor_counts[0], direct.neighbor_count);
        assert_eq!(chunk.mean_distances[0], direct.mean_distance);
        assert_eq!(chunk.local_z_medians[0], direct.local_z_median);
        assert_eq!(chunk.local_z_mads[0], direct.local_z_mad);
    }

    #[test]
    fn public_compute_matches_extractor() {
        let positions = plane_points();
        let count = positions.len() / 3;
        let config = config();
        let extractor = FeatureExtractor::new(&positions, count, config).unwrap();
        let direct = extractor.feature_at(123).unwrap();
        let shared = compute_feature_at(extractor.index(), 123, &config).unwrap();
        assert_eq!(direct.curvature, shared.curvature);
        assert_eq!(direct.normal, shared.normal);
        assert_eq!(direct.mean_distance, shared.mean_distance);
        assert_eq!(direct.local_z_median, shared.local_z_median);
        assert_eq!(direct.local_z_mad, shared.local_z_mad);
        assert!(compute_feature_at(extractor.index(), count, &config).is_err());
    }

    #[test]
    fn eigen_matches_nalgebra_on_random_psd() {
        let mut rng = XorShift64::new(0xe1_6e_0a);
        for case in 0..1_000 {
            let mut a = [[0.0f64; 3]; 3];
            for row in &mut a {
                for value in row {
                    *value = rng.range(-1.0, 1.0);
                }
            }
            let mut covariance = [[0.0f64; 3]; 3];
            for i in 0..3 {
                for j in 0..3 {
                    for k in 0..3 {
                        covariance[i][j] += a[i][k] * a[j][k];
                    }
                }
            }
            let (values, vectors) = symmetric_eigen_3x3(covariance);
            let matrix = nalgebra::Matrix3::new(
                covariance[0][0],
                covariance[0][1],
                covariance[0][2],
                covariance[1][0],
                covariance[1][1],
                covariance[1][2],
                covariance[2][0],
                covariance[2][1],
                covariance[2][2],
            );
            let eigen = nalgebra::SymmetricEigen::new(matrix);
            let mut pairs: Vec<(f64, [f64; 3])> = (0..3)
                .map(|column| {
                    (
                        eigen.eigenvalues[column],
                        [
                            eigen.eigenvectors[(0, column)],
                            eigen.eigenvectors[(1, column)],
                            eigen.eigenvectors[(2, column)],
                        ],
                    )
                })
                .collect();
            pairs.sort_by(|left, right| left.0.total_cmp(&right.0));
            for i in 0..3 {
                let tolerance = 1.0e-10 * (1.0 + pairs[i].0.abs());
                assert!(
                    (values[i] - pairs[i].0).abs() < tolerance,
                    "case {case} eigenvalue {i}: {} vs {}",
                    values[i],
                    pairs[i].0
                );
            }
            let gap = pairs[2].0 - pairs[0].0;
            if gap > 1.0e-6 * (1.0 + pairs[2].0.abs()) {
                let dot = vectors[0][0] * pairs[0].1[0]
                    + vectors[0][1] * pairs[0].1[1]
                    + vectors[0][2] * pairs[0].1[2];
                assert!(dot.abs() > 0.999, "case {case} eigenvector dot {dot}");
            }
            for i in 0..3 {
                let residual = [
                    covariance[0][0] * vectors[i][0]
                        + covariance[0][1] * vectors[i][1]
                        + covariance[0][2] * vectors[i][2]
                        - values[i] * vectors[i][0],
                    covariance[1][0] * vectors[i][0]
                        + covariance[1][1] * vectors[i][1]
                        + covariance[1][2] * vectors[i][2]
                        - values[i] * vectors[i][1],
                    covariance[2][0] * vectors[i][0]
                        + covariance[2][1] * vectors[i][1]
                        + covariance[2][2] * vectors[i][2]
                        - values[i] * vectors[i][2],
                ];
                let residual_norm = (residual[0] * residual[0]
                    + residual[1] * residual[1]
                    + residual[2] * residual[2])
                    .sqrt();
                assert!(
                    residual_norm < 1.0e-8 * (1.0 + pairs[2].0.abs()),
                    "case {case} residual {residual_norm}"
                );
            }
        }
    }
}
