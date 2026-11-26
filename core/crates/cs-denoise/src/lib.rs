//! Exact SOR/ROR denoising with elevation-mode and curvature evidence.
//!
//! SOR uses the exact kNN mean distance produced by `cs-features`. The
//! production variant is robust in log space (median/MAD); the classic
//! mean/sigma rule is kept for comparison. ROR uses exact physical-radius
//! counts with early exit. Both detectors are independent: curvature and
//! normals never create a flag by themselves, they rank and explain candidates.

use cs_features::{compute_feature_at, FeatureConfig, FeatureError, PointFeature};
use cs_index::{IndexError, PointIndex};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};
use std::fmt;
use wasm_bindgen::prelude::*;

pub const REASON_SOR: u8 = 1 << 0;
pub const REASON_ROR: u8 = 1 << 1;
pub const REASON_EMS: u8 = 1 << 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SorMode {
    RobustLog,
    Classic,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SorConfig {
    pub enabled: bool,
    pub mode: SorMode,
    pub sigma: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RorConfig {
    pub enabled: bool,
    pub radius: f64,
    pub min_neighbors: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EmsScope {
    /// One histogram over the whole cloud.
    Global,
    /// One histogram per physical tile, with a halo for mode estimation.
    Tile,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EmsConfig {
    pub enabled: bool,
    pub scope: EmsScope,
    pub bins: usize,
    pub min_points: usize,
    pub max_fraction: f64,
    /// Core tile edge length in metres for `EmsScope::Tile`.
    pub tile_size: f64,
    /// Extra context around a core tile in metres, used for the histogram only.
    pub tile_halo: f64,
    /// Fixed elevator bin size in metres for tile-local histograms.
    pub bin_size: f64,
    /// Empty elevation gap in metres that starts a new local component.
    pub component_gap: f64,
    /// Minimum core points for a tile to use its local histogram. Sparse tiles
    /// fall back to the global components, where a single flyer layer cannot
    /// masquerade as the local main mode.
    pub min_tile_points: usize,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DenoiseConfig {
    pub feature: FeatureConfig,
    pub sor: SorConfig,
    pub ror: RorConfig,
    pub ems: EmsConfig,
    /// Compute PCA for every point. When false, PCA is computed only for
    /// detection candidates, which is enough for ranking and explanation.
    pub full_features: bool,
}

impl DenoiseConfig {
    pub fn sparse_aerial() -> Self {
        Self {
            feature: FeatureConfig {
                k: 16,
                max_radius: 50.0,
                density_radius: 50.0,
                min_neighbors: 3,
            },
            sor: SorConfig {
                enabled: false,
                mode: SorMode::RobustLog,
                sigma: 8.0,
            },
            ror: RorConfig {
                enabled: false,
                radius: 17.46,
                min_neighbors: 3,
            },
            ems: EmsConfig {
                enabled: true,
                scope: EmsScope::Global,
                bins: 64,
                min_points: 8,
                max_fraction: 0.05,
                tile_size: 5.0,
                tile_halo: 1.0,
                bin_size: 0.1,
                component_gap: 0.3,
                min_tile_points: 2048,
            },
            full_features: true,
        }
    }

    pub fn dense_indoor() -> Self {
        Self {
            feature: FeatureConfig {
                k: 12,
                max_radius: 0.3,
                density_radius: 0.3,
                min_neighbors: 3,
            },
            sor: SorConfig {
                enabled: false,
                mode: SorMode::RobustLog,
                sigma: 6.0,
            },
            ror: RorConfig {
                enabled: true,
                radius: 0.5,
                min_neighbors: 3,
            },
            ems: EmsConfig {
                enabled: true,
                scope: EmsScope::Tile,
                bins: 64,
                min_points: 8,
                max_fraction: 0.05,
                tile_size: 5.0,
                tile_halo: 1.0,
                bin_size: 0.1,
                component_gap: 0.3,
                min_tile_points: 2048,
            },
            full_features: false,
        }
    }

    pub fn validate(&self) -> Result<(), DenoiseError> {
        self.feature.validate()?;
        if self.sor.sigma <= 0.0 || !self.sor.sigma.is_finite() {
            return Err(DenoiseError::InvalidConfig("sor.sigma"));
        }
        if self.ror.min_neighbors == 0 {
            return Err(DenoiseError::InvalidConfig("ror.min_neighbors"));
        }
        if !self.ror.radius.is_finite() || self.ror.radius <= 0.0 {
            return Err(DenoiseError::InvalidConfig("ror.radius"));
        }
        if self.ems.bins < 2 {
            return Err(DenoiseError::InvalidConfig("ems.bins"));
        }
        if self.ems.min_points == 0 {
            return Err(DenoiseError::InvalidConfig("ems.min_points"));
        }
        if !self.ems.max_fraction.is_finite()
            || self.ems.max_fraction <= 0.0
            || self.ems.max_fraction > 1.0
        {
            return Err(DenoiseError::InvalidConfig("ems.max_fraction"));
        }
        if self.ems.scope == EmsScope::Tile {
            if !self.ems.tile_size.is_finite() || self.ems.tile_size <= 0.0 {
                return Err(DenoiseError::InvalidConfig("ems.tile_size"));
            }
            if !self.ems.tile_halo.is_finite() || self.ems.tile_halo < 0.0 {
                return Err(DenoiseError::InvalidConfig("ems.tile_halo"));
            }
            if !self.ems.bin_size.is_finite() || self.ems.bin_size <= 0.0 {
                return Err(DenoiseError::InvalidConfig("ems.bin_size"));
            }
            if !self.ems.component_gap.is_finite() || self.ems.component_gap < 0.0 {
                return Err(DenoiseError::InvalidConfig("ems.component_gap"));
            }
            if self.ems.min_tile_points == 0 {
                return Err(DenoiseError::InvalidConfig("ems.min_tile_points"));
            }
        }
        Ok(())
    }
}

pub fn config_for_preset(name: &str) -> Result<DenoiseConfig, DenoiseError> {
    match name {
        "sparse_aerial" | "aerial" => Ok(DenoiseConfig::sparse_aerial()),
        "dense_indoor" | "indoor" => Ok(DenoiseConfig::dense_indoor()),
        other => Err(DenoiseError::UnknownPreset(other.to_string())),
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum DenoiseError {
    EmptyCloud,
    InvalidPositions,
    InvalidConfig(&'static str),
    UnknownPreset(String),
    Feature(FeatureError),
    Index(IndexError),
}

impl fmt::Display for DenoiseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyCloud => write!(f, "point cloud is empty"),
            Self::InvalidPositions => {
                write!(f, "positions length must be a non-zero multiple of 3")
            }
            Self::InvalidConfig(field) => write!(f, "invalid denoise config: {field}"),
            Self::UnknownPreset(name) => write!(f, "unknown denoise preset {name}"),
            Self::Feature(error) => write!(f, "feature error: {error}"),
            Self::Index(error) => write!(f, "index error: {error}"),
        }
    }
}

impl std::error::Error for DenoiseError {}

impl From<FeatureError> for DenoiseError {
    fn from(value: FeatureError) -> Self {
        Self::Feature(value)
    }
}

impl From<IndexError> for DenoiseError {
    fn from(value: IndexError) -> Self {
        Self::Index(value)
    }
}

#[derive(Clone, Debug, Default)]
pub struct DenoiseStats {
    pub count: usize,
    pub flagged: usize,
    pub sor_flagged: usize,
    pub ror_flagged: usize,
    pub ems_flagged: usize,
    pub feature_points: usize,
    pub invalid_features: usize,
    pub sor_center: f64,
    pub sor_spread: f64,
    pub ems_components: usize,
    pub ems_main_bins: usize,
    pub ems_tiles: usize,
    pub ems_flagged_tiles: usize,
}

#[derive(Clone, Debug)]
pub struct DenoiseResult {
    /// Final boolean flags. Only enabled detectors contribute.
    pub flags: Vec<u8>,
    /// All detector evidence, including detectors disabled for `flags`.
    pub reasons: Vec<u8>,
    pub scores: Vec<f32>,
    pub curvature: Vec<f32>,
    pub mean_distance: Vec<f32>,
    pub neighbor_counts: Vec<u32>,
    pub ror_neighbor_counts: Vec<u32>,
    pub local_z_median: Vec<f32>,
    pub local_z_mad: Vec<f32>,
    pub stats: DenoiseStats,
}

pub fn denoise(positions: &[f32], config: &DenoiseConfig) -> Result<DenoiseResult, DenoiseError> {
    validate_inputs(positions, config)?;
    let index = PointIndex::build(positions, config.feature.max_radius)?;
    denoise_with_index(positions, &index, config)
}

/// Same as [`denoise`], reusing a caller-owned index.
pub fn denoise_with_index(
    positions: &[f32],
    index: &PointIndex,
    config: &DenoiseConfig,
) -> Result<DenoiseResult, DenoiseError> {
    denoise_with_domain(positions, index, None, config)
}

/// Like [`denoise_with_index`], but tile-local EMS can operate on height above
/// ground instead of raw z. Global EMS always uses raw z.
pub fn denoise_with_index_and_hag(
    positions: &[f32],
    index: &PointIndex,
    hag: &[f32],
    config: &DenoiseConfig,
) -> Result<DenoiseResult, DenoiseError> {
    denoise_with_domain(positions, index, Some(hag), config)
}

/// One core tile plus its halo context, with global point ids for merging.
///
/// The local arrays put core points first so a worker can return flags for the
/// core prefix without sending ids back to the main thread.
#[derive(Clone, Debug)]
pub struct TileData {
    pub tile_id: u32,
    pub tx: u32,
    pub ty: u32,
    pub core_count: usize,
    pub positions: Vec<f32>,
    pub hag: Vec<f32>,
    pub core_ids: Vec<u32>,
    pub fallback_flags: Vec<u8>,
    pub fallback_scores: Vec<f32>,
}

/// Physical 5 m tile layout using the same origin and halo sampling as the
/// serial tile EMS path. Only non-empty tiles are materialised.
#[derive(Clone, Debug)]
pub struct TileGrid {
    min_x: f64,
    min_y: f64,
    tile_size: f64,
    tile_halo: f64,
    keys: Vec<(u32, u32)>,
    buckets: HashMap<u64, Vec<u32>>,
    core_counts: Vec<usize>,
    fallback_min: usize,
}

impl TileGrid {
    pub fn new(positions: &[f32], config: &EmsConfig) -> Result<Option<Self>, DenoiseError> {
        if positions.is_empty() {
            return Ok(None);
        }
        if positions.len() % 3 != 0 {
            return Err(DenoiseError::InvalidPositions);
        }
        if !config.tile_size.is_finite() || config.tile_size <= 0.0 {
            return Err(DenoiseError::InvalidConfig("tile_size"));
        }
        if !config.tile_halo.is_finite() || config.tile_halo < 0.0 {
            return Err(DenoiseError::InvalidConfig("tile_halo"));
        }

        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        for point in positions.chunks_exact(3) {
            let x = point[0] as f64;
            let y = point[1] as f64;
            if !x.is_finite() || !y.is_finite() {
                return Err(DenoiseError::InvalidPositions);
            }
            min_x = min_x.min(x);
            min_y = min_y.min(y);
        }

        let mut buckets: HashMap<u64, Vec<u32>> = HashMap::new();
        for (point_index, point) in positions.chunks_exact(3).enumerate() {
            let tx = ((point[0] as f64 - min_x) / config.tile_size)
                .floor()
                .max(0.0) as u32;
            let ty = ((point[1] as f64 - min_y) / config.tile_size)
                .floor()
                .max(0.0) as u32;
            buckets
                .entry((u64::from(ty) << 32) | u64::from(tx))
                .or_default()
                .push(point_index as u32);
        }

        let mut keys: Vec<(u32, u32)> = buckets
            .keys()
            .map(|key| ((key & 0xffff_ffff) as u32, (key >> 32) as u32))
            .collect();
        keys.sort_unstable();
        let core_counts = keys
            .iter()
            .map(|&(tx, ty)| {
                buckets
                    .get(&((u64::from(ty) << 32) | u64::from(tx)))
                    .map_or(0, Vec::len)
            })
            .collect();
        let fallback_min = config
            .min_tile_points
            .max(config.min_points.saturating_mul(2));

        Ok(Some(Self {
            min_x,
            min_y,
            tile_size: config.tile_size,
            tile_halo: config.tile_halo,
            keys,
            buckets,
            core_counts,
            fallback_min,
        }))
    }

    pub fn len(&self) -> usize {
        self.keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    pub fn needs_global_fallback(&self) -> bool {
        self.core_counts
            .iter()
            .any(|&count| count < self.fallback_min)
    }

    pub fn fallback_min(&self) -> usize {
        self.fallback_min
    }

    pub fn core_count(&self, ordinal: usize) -> Option<usize> {
        self.core_counts.get(ordinal).copied()
    }

    pub fn extract(
        &self,
        ordinal: usize,
        positions: &[f32],
        hag: &[f32],
        fallback_flags: Option<&[u8]>,
        fallback_scores: Option<&[f32]>,
    ) -> Result<TileData, DenoiseError> {
        let &(tx, ty) = self
            .keys
            .get(ordinal)
            .ok_or(DenoiseError::InvalidConfig("tile ordinal"))?;
        let count = positions.len() / 3;
        if positions.len() % 3 != 0 || hag.len() != count {
            return Err(DenoiseError::InvalidPositions);
        }
        let core = self
            .buckets
            .get(&((u64::from(ty) << 32) | u64::from(tx)))
            .ok_or(DenoiseError::InvalidConfig("tile bucket"))?;
        let core_count = core.len();
        let mut local_positions = Vec::with_capacity(core_count * 3);
        let mut local_hag = Vec::with_capacity(core_count);
        let mut core_ids = Vec::with_capacity(core_count);
        for &point_index in core {
            let offset = point_index as usize * 3;
            local_positions.extend_from_slice(&positions[offset..offset + 3]);
            local_hag.push(hag[point_index as usize]);
            core_ids.push(point_index);
        }

        let core_min_x = self.min_x + f64::from(tx) * self.tile_size;
        let core_min_y = self.min_y + f64::from(ty) * self.tile_size;
        let halo_min_x = core_min_x - self.tile_halo;
        let halo_min_y = core_min_y - self.tile_halo;
        let halo_max_x = core_min_x + self.tile_size + self.tile_halo;
        let halo_max_y = core_min_y + self.tile_size + self.tile_halo;
        let ring = (self.tile_halo / self.tile_size).ceil() as i64;

        for dy in -ring..=ring {
            for dx in -ring..=ring {
                if dx == 0 && dy == 0 {
                    continue;
                }
                let nx = i64::from(tx) + dx;
                let ny = i64::from(ty) + dy;
                if nx < 0 || ny < 0 {
                    continue;
                }
                let Some(indices) = self.buckets.get(&(((ny as u64) << 32) | nx as u64)) else {
                    continue;
                };
                for &point_index in indices {
                    let offset = point_index as usize * 3;
                    let x = positions[offset] as f64;
                    let y = positions[offset + 1] as f64;
                    if x >= halo_min_x && x <= halo_max_x && y >= halo_min_y && y <= halo_max_y {
                        local_positions.extend_from_slice(&positions[offset..offset + 3]);
                        local_hag.push(hag[point_index as usize]);
                    }
                }
            }
        }

        let mut tile = TileData {
            tile_id: ordinal as u32,
            tx,
            ty,
            core_count,
            positions: local_positions,
            hag: local_hag,
            core_ids,
            fallback_flags: Vec::new(),
            fallback_scores: Vec::new(),
        };
        if core_count < self.fallback_min {
            let flags = fallback_flags.ok_or(DenoiseError::InvalidConfig(
                "missing global EMS fallback flags",
            ))?;
            let scores = fallback_scores.ok_or(DenoiseError::InvalidConfig(
                "missing global EMS fallback scores",
            ))?;
            if flags.len() != count || scores.len() != count {
                return Err(DenoiseError::InvalidConfig("global EMS fallback size"));
            }
            tile.fallback_flags = tile
                .core_ids
                .iter()
                .map(|&point_index| flags[point_index as usize])
                .collect();
            tile.fallback_scores = tile
                .core_ids
                .iter()
                .map(|&point_index| scores[point_index as usize])
                .collect();
        }
        Ok(tile)
    }
}

/// One-tile denoise result. All arrays are core-prefix only; halo evidence is
/// used for neighbourhood/histogram computation and then discarded.
#[derive(Clone, Debug)]
pub struct TileDenoiseResult {
    pub flags: Vec<u8>,
    pub reasons: Vec<u8>,
    pub scores: Vec<f32>,
    pub stats: DenoiseStats,
}

/// Denoise one tile with an explicit core+halo local point set.
///
/// The local index includes the halo, so ROR and PCA are exact for core points
/// when the halo is at least their search radius. Tile EMS uses the same
/// histogram/component rules as the serial path, but with one known core tile.
#[allow(clippy::too_many_arguments)]
pub fn denoise_tile_owned(
    positions: Vec<f32>,
    hag: &[f32],
    core_count: usize,
    config: &DenoiseConfig,
    fallback_flags: Option<&[u8]>,
    fallback_scores: Option<&[f32]>,
) -> Result<TileDenoiseResult, DenoiseError> {
    validate_inputs(&positions, config)?;
    let count = positions.len() / 3;
    if core_count == 0 || core_count > count {
        return Err(DenoiseError::InvalidConfig("tile core_count"));
    }
    if hag.len() != count || hag.iter().any(|value| !value.is_finite()) {
        return Err(DenoiseError::InvalidConfig("hag"));
    }
    if config.sor.enabled {
        return Err(DenoiseError::InvalidConfig(
            "tile denoise does not support SOR",
        ));
    }

    let index = PointIndex::build_owned(positions, config.feature.max_radius)?;
    let local_positions = index.positions();
    let (_, ror_bit, ror_score) = ror_detect(local_positions, &index, config.ror);
    let (ems_bit, ems_score, ems_components, ems_main_bins, ems_tiles, ems_flagged_tiles) =
        ems_detect_tile_core(
            local_positions,
            Some(hag),
            core_count,
            config.ems,
            fallback_flags,
            fallback_scores,
        )?;

    let mut curvature = vec![0.0f32; core_count];
    let mut mean_distance = vec![0.0f32; core_count];
    let mut neighbor_counts = vec![0u32; core_count];
    let mut local_z_median = vec![0.0f32; core_count];
    let mut local_z_mad = vec![0.0f32; core_count];
    let mut feature_points = 0usize;
    let mut invalid_features = 0usize;

    let full_features = config.full_features;
    if full_features {
        for point_index in 0..core_count {
            let feature = compute_feature_at(&index, point_index, &config.feature)?;
            curvature[point_index] = feature.curvature;
            mean_distance[point_index] = feature.mean_distance;
            neighbor_counts[point_index] = feature.neighbor_count;
            local_z_median[point_index] = feature.local_z_median;
            local_z_mad[point_index] = feature.local_z_mad;
            feature_points += 1;
            invalid_features += usize::from(!feature.valid);
        }
    } else {
        for point_index in 0..core_count {
            if ror_bit[point_index] == 0 && ems_bit[point_index] == 0 {
                continue;
            }
            let feature = compute_feature_at(&index, point_index, &config.feature)?;
            curvature[point_index] = feature.curvature;
            mean_distance[point_index] = feature.mean_distance;
            neighbor_counts[point_index] = feature.neighbor_count;
            local_z_median[point_index] = feature.local_z_median;
            local_z_mad[point_index] = feature.local_z_mad;
            feature_points += 1;
            invalid_features += usize::from(!feature.valid);
        }
    }

    let mut flags = vec![0u8; core_count];
    let mut reasons = vec![0u8; core_count];
    let mut scores = vec![0.0f32; core_count];
    let mut stats = DenoiseStats {
        count: core_count,
        feature_points,
        invalid_features,
        ems_components,
        ems_main_bins,
        ems_tiles,
        ems_flagged_tiles,
        ..DenoiseStats::default()
    };
    let active = (if config.ror.enabled { REASON_ROR } else { 0 })
        | (if config.ems.enabled { REASON_EMS } else { 0 });

    for point_index in 0..core_count {
        let mut reason = 0u8;
        let mut score = 0.0f32;
        if ror_bit[point_index] != 0 {
            reason |= REASON_ROR;
            stats.ror_flagged += 1;
            if config.ror.enabled {
                score = score.max(ror_score[point_index]);
            }
        }
        if ems_bit[point_index] != 0 {
            reason |= REASON_EMS;
            stats.ems_flagged += 1;
            if config.ems.enabled {
                score = score.max(ems_score[point_index]);
            }
        }
        reasons[point_index] = reason;
        if reason & active != 0 {
            flags[point_index] = 1;
            stats.flagged += 1;
        }
        scores[point_index] = score;
    }

    Ok(TileDenoiseResult {
        flags,
        reasons,
        scores,
        stats,
    })
}

/// Global EMS evidence used only by sparse-tile fallback in the tiled path.
pub fn global_ems_evidence(positions: &[f32], config: &DenoiseConfig) -> (Vec<u8>, Vec<f32>) {
    let (flags, scores, _, _) = ems_detect_global(positions, config.ems);
    (flags, scores)
}

fn validate_inputs(positions: &[f32], config: &DenoiseConfig) -> Result<(), DenoiseError> {
    if positions.is_empty() {
        return Err(DenoiseError::EmptyCloud);
    }
    if positions.len() % 3 != 0 {
        return Err(DenoiseError::InvalidPositions);
    }
    config.validate()
}

fn denoise_with_domain(
    positions: &[f32],
    index: &PointIndex,
    hag: Option<&[f32]>,
    config: &DenoiseConfig,
) -> Result<DenoiseResult, DenoiseError> {
    validate_inputs(positions, config)?;
    let count = positions.len() / 3;
    if index.len() != count {
        return Err(DenoiseError::InvalidConfig("index.len"));
    }
    if let Some(values) = hag {
        if values.len() != count || values.iter().any(|value| !value.is_finite()) {
            return Err(DenoiseError::InvalidConfig("hag"));
        }
    }

    let (ror_neighbor_counts, ror_bit, ror_score) = ror_detect(positions, index, config.ror);
    let (ems_bit, ems_score, ems_components, ems_main_bins, ems_tiles, ems_flagged_tiles) =
        ems_detect(positions, hag, config.ems);

    let mut curvature = vec![0.0f32; count];
    let mut mean_distance = vec![0.0f32; count];
    let mut neighbor_counts = vec![0u32; count];
    let mut local_z_median = vec![0.0f32; count];
    let mut local_z_mad = vec![0.0f32; count];
    let mut feature_points = 0usize;
    let mut invalid_features = 0usize;

    let full_features = config.full_features || config.sor.enabled;
    if full_features {
        let features = feature_pass(index, count, config.feature)?;
        feature_points = count;
        for (point_index, feature) in features.iter().enumerate() {
            curvature[point_index] = feature.curvature;
            mean_distance[point_index] = feature.mean_distance;
            neighbor_counts[point_index] = feature.neighbor_count;
            local_z_median[point_index] = feature.local_z_median;
            local_z_mad[point_index] = feature.local_z_mad;
            invalid_features += usize::from(!feature.valid);
        }
    } else {
        for point_index in 0..count {
            if ror_bit[point_index] == 0 && ems_bit[point_index] == 0 {
                continue;
            }
            let feature = compute_feature_at(index, point_index, &config.feature)?;
            curvature[point_index] = feature.curvature;
            mean_distance[point_index] = feature.mean_distance;
            neighbor_counts[point_index] = feature.neighbor_count;
            local_z_median[point_index] = feature.local_z_median;
            local_z_mad[point_index] = feature.local_z_mad;
            feature_points += 1;
            invalid_features += usize::from(!feature.valid);
        }
    }

    let (sor_center, sor_spread, sor_bit, sor_score) = if config.sor.enabled {
        sor_detect(&mean_distance, config.sor)
    } else {
        (0.0, 0.0, vec![0u8; count], vec![0.0f32; count])
    };

    let mut flags = vec![0u8; count];
    let mut reasons = vec![0u8; count];
    let mut scores = vec![0.0f32; count];
    let mut stats = DenoiseStats {
        count,
        feature_points,
        invalid_features,
        sor_center,
        sor_spread,
        ems_components,
        ems_main_bins,
        ems_tiles,
        ems_flagged_tiles,
        ..DenoiseStats::default()
    };
    let active = (if config.sor.enabled { REASON_SOR } else { 0 })
        | (if config.ror.enabled { REASON_ROR } else { 0 })
        | (if config.ems.enabled { REASON_EMS } else { 0 });

    for point_index in 0..count {
        let mut reason = 0u8;
        let mut score = 0.0f32;
        if sor_bit[point_index] != 0 {
            reason |= REASON_SOR;
            stats.sor_flagged += 1;
            if config.sor.enabled {
                score = score.max(sor_score[point_index]);
            }
        }
        if ror_bit[point_index] != 0 {
            reason |= REASON_ROR;
            stats.ror_flagged += 1;
            if config.ror.enabled {
                score = score.max(ror_score[point_index]);
            }
        }
        if ems_bit[point_index] != 0 {
            reason |= REASON_EMS;
            stats.ems_flagged += 1;
            if config.ems.enabled {
                score = score.max(ems_score[point_index]);
            }
        }
        reasons[point_index] = reason;
        if reason & active != 0 {
            flags[point_index] = 1;
            stats.flagged += 1;
        }
        scores[point_index] = score;
    }

    Ok(DenoiseResult {
        flags,
        reasons,
        scores,
        curvature,
        mean_distance,
        neighbor_counts,
        ror_neighbor_counts,
        local_z_median,
        local_z_mad,
        stats,
    })
}

fn worker_count(count: usize) -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        let _ = count;
        1
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        if count < 4_096 {
            return 1;
        }
        std::thread::available_parallelism()
            .map(|threads| threads.get())
            .unwrap_or(1)
            .min(16)
    }
}

fn feature_pass(
    index: &PointIndex,
    count: usize,
    config: FeatureConfig,
) -> Result<Vec<PointFeature>, DenoiseError> {
    let mut features = vec![PointFeature::default(); count];
    let workers = worker_count(count);
    if workers <= 1 {
        for (point_index, slot) in features.iter_mut().enumerate() {
            *slot = compute_feature_at(index, point_index, &config)?;
        }
        return Ok(features);
    }

    #[cfg(not(target_arch = "wasm32"))]
    let chunk = count.div_ceil(workers);
    #[cfg(not(target_arch = "wasm32"))]
    std::thread::scope(|scope| -> Result<(), DenoiseError> {
        let mut handles = Vec::with_capacity(workers);
        for (chunk_index, slice) in features.chunks_mut(chunk).enumerate() {
            let start = chunk_index * chunk;
            handles.push(scope.spawn(move || -> Result<(), FeatureError> {
                for (offset, slot) in slice.iter_mut().enumerate() {
                    *slot = compute_feature_at(index, start + offset, &config)?;
                }
                Ok(())
            }));
        }
        for handle in handles {
            handle
                .join()
                .map_err(|_| DenoiseError::InvalidConfig("feature worker panicked"))??;
        }
        Ok(())
    })?;
    Ok(features)
}

fn sor_detect(mean_distance: &[f32], config: SorConfig) -> (f64, f64, Vec<u8>, Vec<f32>) {
    let mut flags = vec![0u8; mean_distance.len()];
    let mut scores = vec![0.0f32; mean_distance.len()];
    if mean_distance.is_empty() {
        return (0.0, 0.0, flags, scores);
    }

    let (center, spread) = match config.mode {
        SorMode::RobustLog => {
            let mut logs: Vec<f64> = mean_distance
                .iter()
                .filter(|value| **value > 0.0)
                .map(|value| (*value as f64).ln())
                .collect();
            if logs.is_empty() {
                return (0.0, 0.0, flags, scores);
            }
            let center = median(&mut logs);
            for value in logs.iter_mut() {
                *value = (*value - center).abs();
            }
            let mad = median(&mut logs);
            (center, 1.4826 * mad)
        }
        SorMode::Classic => {
            let mut sum = 0.0f64;
            let mut sum_sq = 0.0f64;
            let mut used = 0usize;
            for value in mean_distance {
                if *value > 0.0 {
                    let distance = *value as f64;
                    sum += distance;
                    sum_sq += distance * distance;
                    used += 1;
                }
            }
            if used == 0 {
                return (0.0, 0.0, flags, scores);
            }
            let mean = sum / used as f64;
            let variance = (sum_sq / used as f64 - mean * mean).max(0.0);
            (mean, variance.sqrt())
        }
    };

    let spread = spread.max(1.0e-9);
    for (point_index, distance) in mean_distance.iter().enumerate() {
        if *distance <= 0.0 {
            continue;
        }
        let z = match config.mode {
            SorMode::RobustLog => ((*distance as f64).ln() - center) / spread,
            SorMode::Classic => (*distance as f64 - center) / spread,
        };
        if z > config.sigma {
            flags[point_index] = 1;
            scores[point_index] = ((z / (config.sigma * 2.0)) * 100.0).clamp(0.0, 100.0) as f32;
        }
    }
    (center, spread, flags, scores)
}

fn ror_detect(
    positions: &[f32],
    index: &PointIndex,
    config: RorConfig,
) -> (Vec<u32>, Vec<u8>, Vec<f32>) {
    let count = positions.len() / 3;
    let mut neighbor_counts = vec![0u32; count];
    let mut flags = vec![0u8; count];
    let mut scores = vec![0.0f32; count];
    let limit = config.min_neighbors + 1;
    let workers = worker_count(count);

    let process = |start: usize,
                   neighbor_chunk: &mut [u32],
                   flag_chunk: &mut [u8],
                   score_chunk: &mut [f32]| {
        for (offset, neighbors) in neighbor_chunk.iter_mut().enumerate() {
            let point_index = start + offset;
            let point = index.position(point_index);
            let total = index.count_within_radius(point, config.radius, limit);
            let found = total.saturating_sub(1);
            *neighbors = found as u32;
            if found < config.min_neighbors {
                flag_chunk[offset] = 1;
                let strength = (config.min_neighbors - found) as f32 / config.min_neighbors as f32;
                score_chunk[offset] = (strength * 100.0).clamp(0.0, 100.0);
            }
        }
    };

    if workers <= 1 {
        process(0, &mut neighbor_counts, &mut flags, &mut scores);
    } else {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let chunk = count.div_ceil(workers);
            std::thread::scope(|scope| {
                let mut handles = Vec::with_capacity(workers);
                for (chunk_index, ((neighbor_chunk, flag_chunk), score_chunk)) in neighbor_counts
                    .chunks_mut(chunk)
                    .zip(flags.chunks_mut(chunk))
                    .zip(scores.chunks_mut(chunk))
                    .enumerate()
                {
                    let start = chunk_index * chunk;
                    let process = &process;
                    handles.push(scope.spawn(move || {
                        process(start, neighbor_chunk, flag_chunk, score_chunk);
                    }));
                }
                for handle in handles {
                    let _ = handle.join();
                }
            });
        }
    }
    (neighbor_counts, flags, scores)
}

fn ems_detect(
    positions: &[f32],
    hag: Option<&[f32]>,
    config: EmsConfig,
) -> (Vec<u8>, Vec<f32>, usize, usize, usize, usize) {
    if config.scope == EmsScope::Global {
        let (flags, scores, components, main_bins) = ems_detect_global(positions, config);
        return (flags, scores, components, main_bins, 0, 0);
    }
    let (global_flags, global_scores, _, _) = ems_detect_global(positions, config);
    ems_detect_tiles(positions, hag, config, &global_flags, &global_scores)
}

fn ems_detect_global(positions: &[f32], config: EmsConfig) -> (Vec<u8>, Vec<f32>, usize, usize) {
    let count = positions.len() / 3;
    let mut flags = vec![0u8; count];
    let mut scores = vec![0.0f32; count];
    if count == 0 {
        return (flags, scores, 0, 0);
    }

    let mut min_z = f64::INFINITY;
    let mut max_z = f64::NEG_INFINITY;
    for point_index in 0..count {
        let z = positions[point_index * 3 + 2] as f64;
        min_z = min_z.min(z);
        max_z = max_z.max(z);
    }
    let span = max_z - min_z;
    if !span.is_finite() || span <= 0.0 {
        return (flags, scores, 1, config.bins);
    }

    let bins = config.bins;
    let scale = bins as f64 / span;
    let mut counts = vec![0usize; bins];
    let mut point_bins = vec![0u16; count];
    for point_index in 0..count {
        let z = positions[point_index * 3 + 2] as f64;
        let bin = (((z - min_z) * scale) as usize).min(bins - 1);
        point_bins[point_index] = bin as u16;
        counts[bin] += 1;
    }

    let mut bin_component = vec![usize::MAX; bins];
    let mut components: Vec<(usize, usize, usize)> = Vec::new();
    for bin in 0..bins {
        if counts[bin] == 0 {
            continue;
        }
        if bin == 0 || counts[bin - 1] == 0 {
            components.push((bin, bin, 0));
        }
        let component = components.len() - 1;
        components[component].1 = bin;
        components[component].2 += counts[bin];
        bin_component[bin] = component;
    }
    if components.is_empty() {
        return (flags, scores, 0, 0);
    }

    let main = components
        .iter()
        .enumerate()
        .max_by_key(|(_, component)| component.2)
        .map(|(index, _)| index)
        .unwrap_or(0);
    let main_bins = components[main].1 - components[main].0 + 1;
    let fraction_limit = (config.max_fraction * count as f64).max(1.0);
    let mut flagged_component = vec![false; components.len()];
    let mut component_score = vec![0.0f32; components.len()];

    for (component_index, component) in components.iter().enumerate() {
        if component_index == main
            || component.2 < config.min_points
            || component.2 as f64 >= fraction_limit
        {
            continue;
        }
        flagged_component[component_index] = true;
        let strength = 100.0 * (1.0 - component.2 as f64 / fraction_limit).clamp(0.0, 1.0) as f32;
        component_score[component_index] = (50.0 + 0.5 * strength).clamp(50.0, 100.0);
    }

    for point_index in 0..count {
        let bin = point_bins[point_index] as usize;
        let component = bin_component[bin];
        if component < components.len() && flagged_component[component] {
            flags[point_index] = 1;
            scores[point_index] = component_score[component];
        }
    }

    (flags, scores, components.len(), main_bins)
}

#[derive(Clone, Copy, Debug)]
struct LocalComponent {
    start: usize,
    end: usize,
    count: usize,
}

fn build_local_components(
    counts: &[usize],
    bin_width: f64,
    component_gap: f64,
) -> Vec<LocalComponent> {
    let mut components: Vec<LocalComponent> = Vec::new();
    for (bin, &count) in counts.iter().enumerate() {
        if count == 0 {
            continue;
        }
        if let Some(last) = components.last_mut() {
            let empty_bins = bin - last.end - 1;
            if empty_bins == 0 || (empty_bins as f64) * bin_width < component_gap {
                last.end = bin;
                last.count += count;
                continue;
            }
        }
        components.push(LocalComponent {
            start: bin,
            end: bin,
            count,
        });
    }
    components
}

type TileEmsOutcome = (Vec<u8>, Vec<f32>, usize, usize, usize, usize);

fn ems_detect_tile_core(
    positions: &[f32],
    hag: Option<&[f32]>,
    core_count: usize,
    config: EmsConfig,
    fallback_flags: Option<&[u8]>,
    fallback_scores: Option<&[f32]>,
) -> Result<TileEmsOutcome, DenoiseError> {
    const MAX_LOCAL_BINS: usize = 16_384;
    let count = positions.len() / 3;
    let fallback_min = config
        .min_tile_points
        .max(config.min_points.saturating_mul(2));
    let mut flags = vec![0u8; core_count];
    let mut scores = vec![0.0f32; core_count];

    if core_count < fallback_min {
        let global_flags = fallback_flags.ok_or(DenoiseError::InvalidConfig(
            "missing global EMS fallback flags",
        ))?;
        let global_scores = fallback_scores.ok_or(DenoiseError::InvalidConfig(
            "missing global EMS fallback scores",
        ))?;
        if global_flags.len() != core_count || global_scores.len() != core_count {
            return Err(DenoiseError::InvalidConfig("global EMS fallback size"));
        }
        flags.copy_from_slice(global_flags);
        scores.copy_from_slice(global_scores);
        return Ok((flags, scores, 0, 0, 1, 0));
    }

    let mut min_z = f64::INFINITY;
    let mut max_z = f64::NEG_INFINITY;
    for point_index in 0..count {
        let value = match hag {
            Some(values) => values[point_index] as f64,
            None => positions[point_index * 3 + 2] as f64,
        };
        min_z = min_z.min(value);
        max_z = max_z.max(value);
    }
    let span = max_z - min_z;
    if !span.is_finite() || span <= 0.0 {
        return Ok((flags, scores, 0, 0, 1, 0));
    }

    let bins = (((span / config.bin_size).floor() as usize) + 1).min(MAX_LOCAL_BINS);
    let scale = bins as f64 / span;
    let bin_width = span / bins as f64;
    let mut counts = vec![0usize; bins];
    for point_index in 0..count {
        let value = match hag {
            Some(values) => values[point_index] as f64,
            None => positions[point_index * 3 + 2] as f64,
        };
        let bin = (((value - min_z) * scale) as usize).min(bins - 1);
        counts[bin] += 1;
    }
    let components = build_local_components(&counts, bin_width, config.component_gap);
    if components.is_empty() {
        return Ok((flags, scores, 0, 0, 1, 0));
    }
    let main = components
        .iter()
        .enumerate()
        .max_by_key(|(_, component)| component.count)
        .map(|(index, _)| index)
        .unwrap_or(0);
    let main_bins_max = components[main].end - components[main].start + 1;

    let fraction_limit = (config.max_fraction * core_count as f64).max(1.0);
    let mut flagged_component = vec![false; components.len()];
    let mut component_score = vec![0.0f32; components.len()];
    for (component_index, component) in components.iter().enumerate() {
        if component_index == main
            || component.count < config.min_points
            || component.count as f64 >= fraction_limit
        {
            continue;
        }
        flagged_component[component_index] = true;
        let strength =
            100.0 * (1.0 - component.count as f64 / fraction_limit).clamp(0.0, 1.0) as f32;
        component_score[component_index] = (50.0 + 0.5 * strength).clamp(50.0, 100.0);
    }

    let mut bin_component = vec![usize::MAX; bins];
    for (component_index, component) in components.iter().enumerate() {
        for slot in bin_component
            .iter_mut()
            .take(component.end + 1)
            .skip(component.start)
        {
            *slot = component_index;
        }
    }

    let mut tile_has_flag = false;
    for point_index in 0..core_count {
        let value = match hag {
            Some(values) => values[point_index] as f64,
            None => positions[point_index * 3 + 2] as f64,
        };
        let bin = (((value - min_z) * scale) as usize).min(bins - 1);
        let component = bin_component[bin];
        if component < components.len() && flagged_component[component] {
            flags[point_index] = 1;
            scores[point_index] = component_score[component];
            tile_has_flag = true;
        }
    }

    Ok((
        flags,
        scores,
        components.len(),
        main_bins_max,
        1,
        usize::from(tile_has_flag),
    ))
}

fn ems_detect_tiles(
    positions: &[f32],
    hag: Option<&[f32]>,
    config: EmsConfig,
    global_flags: &[u8],
    global_scores: &[f32],
) -> (Vec<u8>, Vec<f32>, usize, usize, usize, usize) {
    const MAX_LOCAL_BINS: usize = 16_384;
    let count = positions.len() / 3;
    let mut flags = vec![0u8; count];
    let mut scores = vec![0.0f32; count];
    if count == 0 {
        return (flags, scores, 0, 0, 0, 0);
    }

    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for point in positions.chunks_exact(3) {
        min_x = min_x.min(point[0] as f64);
        min_y = min_y.min(point[1] as f64);
        max_x = max_x.max(point[0] as f64);
        max_y = max_y.max(point[1] as f64);
    }
    if !min_x.is_finite() || !min_y.is_finite() {
        return (flags, scores, 0, 0, 0, 0);
    }
    let tile_size = config.tile_size;
    let mut tiles: HashMap<u64, Vec<u32>> = HashMap::new();
    for (point_index, point) in positions.chunks_exact(3).enumerate() {
        let tx = ((point[0] as f64 - min_x) / tile_size).floor().max(0.0) as u64;
        let ty = ((point[1] as f64 - min_y) / tile_size).floor().max(0.0) as u64;
        tiles
            .entry((ty << 32) | tx)
            .or_default()
            .push(point_index as u32);
    }

    let ring = (config.tile_halo / tile_size).ceil() as i64;
    // Sparse tiles can be made almost entirely of flyers; treating the flyer
    // layer as the local main mode would suppress the global evidence.
    let fallback_min = config
        .min_tile_points
        .max(config.min_points.saturating_mul(2));
    let mut gathered: Vec<u32> = Vec::new();
    let mut components_total = 0usize;
    let mut main_bins_max = 0usize;
    let mut tiles_processed = 0usize;
    let mut tiles_flagged = 0usize;

    for (&key, core_indices) in tiles.iter() {
        let tx = (key & 0xffff_ffff) as i64;
        let ty = (key >> 32) as i64;
        let core_min_x = min_x + tx as f64 * tile_size;
        let core_min_y = min_y + ty as f64 * tile_size;
        let halo_min_x = core_min_x - config.tile_halo;
        let halo_min_y = core_min_y - config.tile_halo;
        let halo_max_x = core_min_x + tile_size + config.tile_halo;
        let halo_max_y = core_min_y + tile_size + config.tile_halo;

        gathered.clear();
        for dy in -ring..=ring {
            for dx in -ring..=ring {
                let nx = tx + dx;
                let ny = ty + dy;
                if nx < 0 || ny < 0 {
                    continue;
                }
                let neighbor = ((ny as u64) << 32) | nx as u64;
                let Some(indices) = tiles.get(&neighbor) else {
                    continue;
                };
                for &point_index in indices {
                    let point = &positions[point_index as usize * 3..point_index as usize * 3 + 3];
                    let x = point[0] as f64;
                    let y = point[1] as f64;
                    if x >= halo_min_x && x <= halo_max_x && y >= halo_min_y && y <= halo_max_y {
                        gathered.push(point_index);
                    }
                }
            }
        }

        tiles_processed += 1;
        if gathered.len() < fallback_min || core_indices.len() < fallback_min {
            for &point_index in core_indices {
                flags[point_index as usize] = global_flags[point_index as usize];
                scores[point_index as usize] = global_scores[point_index as usize];
            }
            continue;
        }

        let mut min_z = f64::INFINITY;
        let mut max_z = f64::NEG_INFINITY;
        for &point_index in &gathered {
            let value = match hag {
                Some(values) => values[point_index as usize] as f64,
                None => positions[point_index as usize * 3 + 2] as f64,
            };
            min_z = min_z.min(value);
            max_z = max_z.max(value);
        }
        let span = max_z - min_z;
        if !span.is_finite() || span <= 0.0 {
            continue;
        }

        let bins = (((span / config.bin_size).floor() as usize) + 1).min(MAX_LOCAL_BINS);
        let scale = bins as f64 / span;
        let bin_width = span / bins as f64;
        let mut counts = vec![0usize; bins];
        for &point_index in &gathered {
            let value = match hag {
                Some(values) => values[point_index as usize] as f64,
                None => positions[point_index as usize * 3 + 2] as f64,
            };
            let bin = (((value - min_z) * scale) as usize).min(bins - 1);
            counts[bin] += 1;
        }
        let components = build_local_components(&counts, bin_width, config.component_gap);
        if components.is_empty() {
            continue;
        }
        let main = components
            .iter()
            .enumerate()
            .max_by_key(|(_, component)| component.count)
            .map(|(index, _)| index)
            .unwrap_or(0);
        main_bins_max = main_bins_max.max(components[main].end - components[main].start + 1);
        components_total += components.len();

        let fraction_limit = (config.max_fraction * core_indices.len() as f64).max(1.0);
        let mut flagged_component = vec![false; components.len()];
        let mut component_score = vec![0.0f32; components.len()];
        for (component_index, component) in components.iter().enumerate() {
            if component_index == main
                || component.count < config.min_points
                || component.count as f64 >= fraction_limit
            {
                continue;
            }
            flagged_component[component_index] = true;
            let strength =
                100.0 * (1.0 - component.count as f64 / fraction_limit).clamp(0.0, 1.0) as f32;
            component_score[component_index] = (50.0 + 0.5 * strength).clamp(50.0, 100.0);
        }

        let mut bin_component = vec![usize::MAX; bins];
        for (component_index, component) in components.iter().enumerate() {
            for slot in bin_component
                .iter_mut()
                .take(component.end + 1)
                .skip(component.start)
            {
                *slot = component_index;
            }
        }

        let mut tile_has_flag = false;
        for &point_index in core_indices {
            let value = match hag {
                Some(values) => values[point_index as usize] as f64,
                None => positions[point_index as usize * 3 + 2] as f64,
            };
            let bin = (((value - min_z) * scale) as usize).min(bins - 1);
            let component = bin_component[bin];
            if component < components.len() && flagged_component[component] {
                flags[point_index as usize] = 1;
                scores[point_index as usize] = component_score[component];
                tile_has_flag = true;
            }
        }
        tiles_flagged += usize::from(tile_has_flag);
    }

    (
        flags,
        scores,
        components_total,
        main_bins_max,
        tiles_processed,
        tiles_flagged,
    )
}

fn median(values: &mut [f64]) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_unstable_by(|left, right| left.total_cmp(right));
    let middle = values.len() / 2;
    if values.len() % 2 == 0 {
        0.5 * (values[middle - 1] + values[middle])
    } else {
        values[middle]
    }
}

#[derive(Clone, Copy, Debug)]
pub struct NoiseHit {
    pub index: usize,
    pub curvature: f32,
    pub score: f32,
    pub reasons: u8,
}

#[derive(Clone, Copy, Debug)]
struct HeapHit {
    curvature: f32,
    score: f32,
    index: usize,
    reasons: u8,
}

impl PartialEq for HeapHit {
    fn eq(&self, other: &Self) -> bool {
        self.index == other.index
    }
}

impl Eq for HeapHit {}

impl PartialOrd for HeapHit {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for HeapHit {
    fn cmp(&self, other: &Self) -> Ordering {
        self.curvature
            .total_cmp(&other.curvature)
            .then_with(|| self.score.total_cmp(&other.score))
            .then_with(|| self.index.cmp(&other.index))
    }
}

pub fn top_noise_in_box(
    positions: &[f32],
    result: &DenoiseResult,
    min: [f32; 3],
    max: [f32; 3],
    limit: usize,
) -> Vec<NoiseHit> {
    if limit == 0 || positions.len() / 3 != result.flags.len() {
        return Vec::new();
    }
    if (0..3).any(|axis| !min[axis].is_finite() || !max[axis].is_finite() || min[axis] > max[axis])
    {
        return Vec::new();
    }

    let mut heap: BinaryHeap<std::cmp::Reverse<HeapHit>> = BinaryHeap::with_capacity(limit + 1);
    for point_index in 0..result.flags.len() {
        if result.flags[point_index] == 0 {
            continue;
        }
        let base = point_index * 3;
        let x = positions[base];
        let y = positions[base + 1];
        let z = positions[base + 2];
        if x < min[0] || x > max[0] || y < min[1] || y > max[1] || z < min[2] || z > max[2] {
            continue;
        }
        let hit = HeapHit {
            curvature: result.curvature[point_index],
            score: result.scores[point_index],
            index: point_index,
            reasons: result.reasons[point_index],
        };
        if heap.len() < limit {
            heap.push(std::cmp::Reverse(hit));
        } else if let Some(worst) = heap.peek() {
            if hit > worst.0 {
                heap.pop();
                heap.push(std::cmp::Reverse(hit));
            }
        }
    }

    let mut hits: Vec<NoiseHit> = heap
        .into_iter()
        .map(|std::cmp::Reverse(hit)| NoiseHit {
            index: hit.index,
            curvature: hit.curvature,
            score: hit.score,
            reasons: hit.reasons,
        })
        .collect();
    hits.sort_unstable_by(|left, right| {
        right
            .curvature
            .total_cmp(&left.curvature)
            .then_with(|| right.score.total_cmp(&left.score))
            .then_with(|| left.index.cmp(&right.index))
    });
    hits
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn denoise_memory_bytes() -> f64 {
    core::arch::wasm32::memory_size(0) as f64 * 65_536.0
}

#[wasm_bindgen]
pub struct TileDenoiseOutputs {
    flags: Vec<u8>,
    reasons: Vec<u8>,
    stats: DenoiseStats,
}

#[wasm_bindgen]
impl TileDenoiseOutputs {
    #[wasm_bindgen]
    pub fn take_flags(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.flags)
    }

    #[wasm_bindgen]
    pub fn take_reasons(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.reasons)
    }

    #[wasm_bindgen]
    pub fn core_count(&self) -> u32 {
        self.stats.count as u32
    }

    #[wasm_bindgen]
    pub fn flagged(&self) -> u32 {
        self.stats.flagged as u32
    }

    #[wasm_bindgen]
    pub fn ror_flagged(&self) -> u32 {
        self.stats.ror_flagged as u32
    }

    #[wasm_bindgen]
    pub fn ems_flagged(&self) -> u32 {
        self.stats.ems_flagged as u32
    }

    #[wasm_bindgen]
    pub fn ems_tiles(&self) -> u32 {
        self.stats.ems_tiles as u32
    }

    #[wasm_bindgen]
    pub fn ems_flagged_tiles(&self) -> u32 {
        self.stats.ems_flagged_tiles as u32
    }
}

/// Worker-facing one-tile entry point. `positions` and `hag` contain the core
/// prefix followed by halo points; only core flags/reasons are returned.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn denoise_tile_wasm(
    positions: Vec<f32>,
    hag: Vec<f32>,
    core_count: u32,
    preset: &str,
    fallback_flags: Vec<u8>,
    fallback_scores: Vec<f32>,
) -> Result<TileDenoiseOutputs, JsValue> {
    let config = config_for_preset(preset).map_err(js_error)?;
    let (fallback_flags, fallback_scores) =
        match (fallback_flags.is_empty(), fallback_scores.is_empty()) {
            (true, true) => (None, None),
            (false, false) => (
                Some(fallback_flags.as_slice()),
                Some(fallback_scores.as_slice()),
            ),
            _ => {
                return Err(JsValue::from_str(
                    "fallback flags/scores must both be empty or both present",
                ))
            }
        };
    let result = denoise_tile_owned(
        positions,
        &hag,
        core_count as usize,
        &config,
        fallback_flags,
        fallback_scores,
    )
    .map_err(js_error)?;
    Ok(TileDenoiseOutputs {
        flags: result.flags,
        reasons: result.reasons,
        stats: result.stats,
    })
}

#[wasm_bindgen]
pub struct WasmDenoiser {
    positions: Vec<f32>,
    result: DenoiseResult,
}

#[wasm_bindgen]
impl WasmDenoiser {
    #[wasm_bindgen(constructor)]
    pub fn new(positions: &[f32], preset: &str) -> Result<WasmDenoiser, JsValue> {
        let config = config_for_preset(preset).map_err(js_error)?;
        let result = denoise(positions, &config).map_err(js_error)?;
        Ok(Self {
            positions: positions.to_vec(),
            result,
        })
    }

    #[wasm_bindgen]
    pub fn count(&self) -> u32 {
        self.result.stats.count as u32
    }

    #[wasm_bindgen]
    pub fn flagged(&self) -> u32 {
        self.result.stats.flagged as u32
    }

    #[wasm_bindgen]
    pub fn sor_flagged(&self) -> u32 {
        self.result.stats.sor_flagged as u32
    }

    #[wasm_bindgen]
    pub fn ror_flagged(&self) -> u32 {
        self.result.stats.ror_flagged as u32
    }

    #[wasm_bindgen]
    pub fn ems_flagged(&self) -> u32 {
        self.result.stats.ems_flagged as u32
    }

    #[wasm_bindgen]
    pub fn flags(&self) -> Vec<u8> {
        self.result.flags.clone()
    }

    #[wasm_bindgen]
    pub fn reasons(&self) -> Vec<u8> {
        self.result.reasons.clone()
    }

    #[wasm_bindgen]
    pub fn scores(&self) -> Vec<f32> {
        self.result.scores.clone()
    }

    #[wasm_bindgen]
    pub fn curvature(&self) -> Vec<f32> {
        self.result.curvature.clone()
    }

    #[wasm_bindgen]
    pub fn mean_distances(&self) -> Vec<f32> {
        self.result.mean_distance.clone()
    }

    #[wasm_bindgen]
    pub fn neighbor_counts(&self) -> Vec<u32> {
        self.result.neighbor_counts.clone()
    }

    #[wasm_bindgen]
    pub fn ror_neighbor_counts(&self) -> Vec<u32> {
        self.result.ror_neighbor_counts.clone()
    }

    #[wasm_bindgen]
    pub fn local_z_medians(&self) -> Vec<f32> {
        self.result.local_z_median.clone()
    }

    #[wasm_bindgen]
    pub fn local_z_mads(&self) -> Vec<f32> {
        self.result.local_z_mad.clone()
    }

    #[wasm_bindgen]
    #[allow(clippy::too_many_arguments)]
    pub fn top_noise_in_box(
        &self,
        min_x: f32,
        min_y: f32,
        min_z: f32,
        max_x: f32,
        max_y: f32,
        max_z: f32,
        limit: u32,
    ) -> WasmBoxHits {
        let hits = top_noise_in_box(
            &self.positions,
            &self.result,
            [min_x, min_y, min_z],
            [max_x, max_y, max_z],
            limit as usize,
        );
        WasmBoxHits {
            indices: hits.iter().map(|hit| hit.index as u32).collect(),
            curvatures: hits.iter().map(|hit| hit.curvature).collect(),
            scores: hits.iter().map(|hit| hit.score).collect(),
            reasons: hits.iter().map(|hit| hit.reasons).collect(),
        }
    }
}

#[wasm_bindgen]
pub struct WasmBoxHits {
    indices: Vec<u32>,
    curvatures: Vec<f32>,
    scores: Vec<f32>,
    reasons: Vec<u8>,
}

#[wasm_bindgen]
impl WasmBoxHits {
    #[wasm_bindgen]
    pub fn len(&self) -> u32 {
        self.indices.len() as u32
    }

    #[wasm_bindgen]
    pub fn is_empty(&self) -> bool {
        self.indices.is_empty()
    }

    #[wasm_bindgen]
    pub fn indices(&self) -> Vec<u32> {
        self.indices.clone()
    }

    #[wasm_bindgen]
    pub fn curvatures(&self) -> Vec<f32> {
        self.curvatures.clone()
    }

    #[wasm_bindgen]
    pub fn scores(&self) -> Vec<f32> {
        self.scores.clone()
    }

    #[wasm_bindgen]
    pub fn reasons(&self) -> Vec<u8> {
        self.reasons.clone()
    }
}

fn js_error(error: DenoiseError) -> JsValue {
    JsValue::from_str(&error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grid_with_outlier() -> Vec<f32> {
        let mut positions = Vec::new();
        for ix in 0..10 {
            for iy in 0..10 {
                positions.push(ix as f32 * 0.1);
                positions.push(iy as f32 * 0.1);
                positions.push(0.0);
            }
        }
        positions.push(0.5);
        positions.push(0.5);
        positions.push(1.5);
        positions
    }

    fn base_config() -> DenoiseConfig {
        DenoiseConfig {
            feature: FeatureConfig {
                k: 8,
                max_radius: 2.0,
                density_radius: 2.0,
                min_neighbors: 3,
            },
            sor: SorConfig {
                enabled: true,
                mode: SorMode::RobustLog,
                sigma: 3.0,
            },
            ror: RorConfig {
                enabled: true,
                radius: 0.25,
                min_neighbors: 3,
            },
            ems: EmsConfig {
                enabled: true,
                scope: EmsScope::Global,
                bins: 32,
                min_points: 2,
                max_fraction: 0.1,
                tile_size: 5.0,
                tile_halo: 1.0,
                bin_size: 0.1,
                component_gap: 0.3,
                min_tile_points: 32,
            },
            full_features: true,
        }
    }

    #[test]
    fn sor_and_ror_flag_the_far_point() {
        let positions = grid_with_outlier();
        let result = denoise(&positions, &base_config()).unwrap();
        let outlier = result.flags.len() - 1;
        assert_ne!(result.reasons[outlier] & REASON_SOR, 0);
        assert_ne!(result.reasons[outlier] & REASON_ROR, 0);
        assert_eq!(result.flags[outlier], 1);
        assert!(result.stats.sor_flagged >= 1);
        assert!(result.stats.ror_flagged >= 1);
        assert!(result.curvature[outlier].is_finite());
    }

    #[test]
    fn ror_count_includes_self_then_subtracts() {
        let mut positions = Vec::new();
        for index in 0..4 {
            positions.extend_from_slice(&[index as f32 * 0.01, 0.0, 0.0]);
        }
        positions.extend_from_slice(&[10.0, 10.0, 10.0]);
        let mut config = base_config();
        config.sor.enabled = false;
        config.ems.enabled = false;
        config.ror.radius = 0.1;
        config.ror.min_neighbors = 4;
        let result = denoise(&positions, &config).unwrap();
        assert_eq!(result.ror_neighbor_counts[0], 3);
        assert_eq!(result.flags[0], 1);
        assert_eq!(result.ror_neighbor_counts[4], 0);
        assert_eq!(result.flags[4], 1);
    }

    #[test]
    fn ems_flags_disconnected_layer_but_not_main_mode() {
        let mut positions = Vec::new();
        for index in 0..1_000 {
            positions.extend_from_slice(&[
                (index % 100) as f32 * 0.01,
                (index / 100) as f32 * 0.01,
                0.0,
            ]);
        }
        for index in 0..20 {
            positions.extend_from_slice(&[index as f32 * 0.01, 0.0, 5.0]);
        }
        let mut config = base_config();
        config.sor.enabled = false;
        config.ror.enabled = false;
        config.ems.enabled = true;
        config.ems.min_points = 8;
        config.ems.max_fraction = 0.1;
        let result = denoise(&positions, &config).unwrap();
        assert_eq!(result.flags[1000], 1);
        assert_eq!(result.flags[0], 0);
        assert_ne!(result.reasons[1000] & REASON_EMS, 0);
        assert_eq!(result.stats.ems_flagged, 20);
    }

    #[test]
    fn top_box_hits_are_flagged_and_sorted_by_curvature() {
        let positions = vec![0.0, 0.0, 0.0, 0.1, 0.0, 0.0, 0.2, 0.0, 0.0, 10.0, 0.0, 0.0];
        let result = DenoiseResult {
            flags: vec![1, 1, 1, 1],
            reasons: vec![REASON_SOR, REASON_SOR, REASON_ROR, REASON_SOR],
            scores: vec![10.0, 20.0, 30.0, 90.0],
            curvature: vec![0.1, 0.5, 0.9, 0.99],
            mean_distance: vec![0.1; 4],
            neighbor_counts: vec![3; 4],
            ror_neighbor_counts: vec![3; 4],
            local_z_median: vec![0.0; 4],
            local_z_mad: vec![0.0; 4],
            stats: DenoiseStats::default(),
        };
        let hits = top_noise_in_box(&positions, &result, [0.0; 3], [1.0, 1.0, 1.0], 2);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].index, 2);
        assert_eq!(hits[1].index, 1);
        assert!(hits[0].curvature >= hits[1].curvature);
        assert_eq!(hits[0].reasons, REASON_ROR);
        assert!(top_noise_in_box(&positions, &result, [9.0; 3], [11.0; 3], 10).is_empty());
    }

    #[test]
    fn tile_ems_preserves_a_large_local_mezzanine_that_global_ems_flags() {
        let mut positions = Vec::new();
        for ix in 0..100 {
            for iy in 0..100 {
                let x = ix as f32 * 0.2;
                let y = iy as f32 * 0.2;
                positions.extend_from_slice(&[x, y, 0.0]);
                if (5.0..10.0).contains(&x) && (5.0..10.0).contains(&y) {
                    positions.extend_from_slice(&[x, y, 3.0]);
                }
            }
        }
        let mut config = base_config();
        config.sor.enabled = false;
        config.ror.enabled = false;
        config.ems.enabled = true;
        config.ems.scope = EmsScope::Global;
        config.ems.min_points = 8;
        config.ems.max_fraction = 0.1;
        let global = denoise(&positions, &config).unwrap();
        assert!(global.stats.ems_flagged > 0);
        let upper = positions
            .chunks_exact(3)
            .filter(|point| point[2] == 3.0)
            .count();
        assert_eq!(global.stats.ems_flagged, upper);

        config.ems.scope = EmsScope::Tile;
        let local = denoise(&positions, &config).unwrap();
        assert_eq!(local.stats.ems_flagged, 0);
        assert!(local.stats.ems_tiles > 0);
        assert_eq!(local.stats.ems_flagged_tiles, 0);
        for (index, point) in positions.chunks_exact(3).enumerate() {
            if point[2] == 3.0 {
                assert_eq!(local.flags[index], 0, "mezzanine point {index} was flagged");
            }
        }
    }

    #[test]
    fn tile_ems_flags_a_small_local_layer_and_uses_hag() {
        let mut positions = Vec::new();
        for ix in 0..100 {
            for iy in 0..100 {
                positions.extend_from_slice(&[ix as f32 * 0.2, iy as f32 * 0.2, 0.0]);
            }
        }
        for index in 0..20 {
            positions.extend_from_slice(&[5.0 + index as f32 * 0.05, 5.0, 2.0]);
        }
        let count = positions.len() / 3;
        let hag = vec![0.0f32; count - 20]
            .into_iter()
            .chain(std::iter::repeat(2.0).take(20))
            .collect::<Vec<f32>>();
        let index = PointIndex::build(&positions, 2.0).unwrap();
        let mut config = base_config();
        config.sor.enabled = false;
        config.ror.enabled = false;
        config.ems.scope = EmsScope::Tile;
        config.ems.min_points = 8;
        config.ems.max_fraction = 0.05;
        let result = denoise_with_index_and_hag(&positions, &index, &hag, &config).unwrap();
        assert_eq!(result.stats.ems_flagged, 20);
        assert_eq!(result.stats.ems_tiles, 16);
        assert_eq!(result.stats.ems_flagged_tiles, 1);
        for flag in result.flags.iter().skip(count - 20) {
            assert_eq!(*flag, 1);
        }
        let reused = denoise_with_index(&positions, &index, &config).unwrap();
        assert_eq!(reused.stats.ems_flagged, 20);
    }

    #[test]
    fn presets_are_valid_and_stable() {
        let aerial = DenoiseConfig::sparse_aerial();
        aerial.validate().unwrap();
        assert_eq!(aerial.ror.radius, 17.46);
        assert!(!aerial.ror.enabled);
        assert!(!aerial.sor.enabled);
        assert!(aerial.ems.enabled);
        let indoor = DenoiseConfig::dense_indoor();
        indoor.validate().unwrap();
        assert!(indoor.ems.enabled);
        assert!(indoor.ror.enabled);
        assert!(!indoor.sor.enabled);
        assert!(config_for_preset("aerial").is_ok());
        assert!(config_for_preset("unknown").is_err());
    }

    #[test]
    fn tile_denoise_matches_serial_with_core_and_halo() {
        let mut positions = Vec::new();
        for ix in 0..240 {
            for iy in 0..240 {
                positions.extend_from_slice(&[ix as f32 * 0.05, iy as f32 * 0.05, 0.0]);
            }
        }
        for ix in 0..40 {
            for iy in 0..40 {
                positions.extend_from_slice(&[3.0 + ix as f32 * 0.05, 3.0 + iy as f32 * 0.05, 3.0]);
            }
        }
        let count = positions.len() / 3;
        let hag = positions
            .chunks_exact(3)
            .map(|point| point[2])
            .collect::<Vec<f32>>();
        let mut config = base_config();
        config.sor.enabled = false;
        config.feature.max_radius = 0.3;
        config.feature.density_radius = 0.3;
        config.ror.radius = 0.5;
        config.ems.scope = EmsScope::Tile;
        config.ems.min_points = 4;
        config.ems.max_fraction = 0.1;
        config.ems.min_tile_points = 512;
        config.full_features = false;

        let index = PointIndex::build(&positions, config.feature.max_radius).unwrap();
        let serial = denoise_with_index_and_hag(&positions, &index, &hag, &config).unwrap();
        let grid = TileGrid::new(&positions, &config.ems).unwrap().unwrap();
        assert!(grid.len() > 1);
        assert!(!grid.needs_global_fallback());

        let mut tiled_flags = vec![0u8; count];
        let mut tiled_reasons = vec![0u8; count];
        for ordinal in 0..grid.len() {
            let tile = grid.extract(ordinal, &positions, &hag, None, None).unwrap();
            let result = denoise_tile_owned(
                tile.positions,
                &tile.hag,
                tile.core_count,
                &config,
                None,
                None,
            )
            .unwrap();
            assert_eq!(result.flags.len(), tile.core_ids.len());
            for (offset, &point_index) in tile.core_ids.iter().enumerate() {
                tiled_flags[point_index as usize] = result.flags[offset];
                tiled_reasons[point_index as usize] = result.reasons[offset];
            }
        }
        assert_eq!(tiled_flags, serial.flags);
        assert_eq!(tiled_reasons, serial.reasons);
    }

    #[test]
    fn sparse_tile_uses_global_ems_fallback_and_matches_serial() {
        let mut positions = Vec::new();
        for ix in 0..240 {
            for iy in 0..240 {
                positions.extend_from_slice(&[ix as f32 * 0.05, iy as f32 * 0.05, 0.0]);
            }
        }
        for ix in 0..40 {
            for iy in 0..25 {
                positions.extend_from_slice(&[ix as f32 * 0.05, iy as f32 * 0.05, 3.0]);
            }
        }
        for ix in 0..20 {
            for iy in 0..20 {
                positions.extend_from_slice(&[20.0 + ix as f32 * 0.05, iy as f32 * 0.05, 0.0]);
            }
        }
        for ix in 0..20 {
            positions.extend_from_slice(&[20.0 + ix as f32 * 0.05, 0.0, 5.0]);
        }
        let count = positions.len() / 3;
        let hag = positions
            .chunks_exact(3)
            .map(|point| point[2])
            .collect::<Vec<f32>>();
        let mut config = base_config();
        config.sor.enabled = false;
        config.ror.enabled = false;
        config.feature.max_radius = 0.3;
        config.feature.density_radius = 0.3;
        config.ems.scope = EmsScope::Tile;
        config.ems.min_points = 4;
        config.ems.max_fraction = 0.05;
        config.ems.min_tile_points = 512;
        config.full_features = false;

        let index = PointIndex::build(&positions, config.feature.max_radius).unwrap();
        let serial = denoise_with_index_and_hag(&positions, &index, &hag, &config).unwrap();
        let (global_flags, global_scores) = global_ems_evidence(&positions, &config);
        let grid = TileGrid::new(&positions, &config.ems).unwrap().unwrap();
        assert!(grid.len() > 1);
        assert!(grid.needs_global_fallback());

        let mut tiled_flags = vec![0u8; count];
        let mut tiled_reasons = vec![0u8; count];
        let mut fallback_tiles = 0usize;
        let mut fallback_flagged = 0usize;
        for ordinal in 0..grid.len() {
            let tile = grid
                .extract(
                    ordinal,
                    &positions,
                    &hag,
                    Some(&global_flags),
                    Some(&global_scores),
                )
                .unwrap();
            let uses_fallback = !tile.fallback_flags.is_empty();
            if uses_fallback {
                fallback_tiles += 1;
                fallback_flagged += tile
                    .fallback_flags
                    .iter()
                    .filter(|&&flag| flag != 0)
                    .count();
            }
            let fallback_flags = uses_fallback.then_some(tile.fallback_flags.as_slice());
            let fallback_scores = uses_fallback.then_some(tile.fallback_scores.as_slice());
            let result = denoise_tile_owned(
                tile.positions,
                &tile.hag,
                tile.core_count,
                &config,
                fallback_flags,
                fallback_scores,
            )
            .unwrap();
            for (offset, &point_index) in tile.core_ids.iter().enumerate() {
                tiled_flags[point_index as usize] = result.flags[offset];
                tiled_reasons[point_index as usize] = result.reasons[offset];
            }
        }
        assert_eq!(fallback_tiles, 1);
        assert_eq!(fallback_flagged, 20);
        assert_eq!(tiled_flags, serial.flags);
        assert_eq!(tiled_reasons, serial.reasons);
    }
}
