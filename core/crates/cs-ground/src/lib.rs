//! Local raster ground segmentation with progressive morphological opening.
//!
//! The cloud is rasterised onto a 2D grid of robust low-quantile elevations.
//! A PMF-style opening with doubling windows removes objects while preserving
//! slopes; bilinear sampling of the opened surface yields height above ground.
//! Processing is local to the raster window, so no global plane is assumed.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use wasm_bindgen::prelude::*;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GroundConfig {
    /// Raster cell size in metres.
    pub cell_size: f64,
    /// Per-cell low quantile used as the initial terrain sample.
    pub cell_quantile: f64,
    /// First morphological window radius, in cells.
    pub initial_window: usize,
    /// Largest morphological window radius, in cells.
    pub max_window: usize,
    /// Positive HAG threshold for the ground mask.
    pub ground_threshold: f64,
    /// Cells with fewer points are treated as empty and filled from neighbors.
    ///
    /// The default is tuned for dense terrestrial scans (~32 points per 0.5 m
    /// cell). Sparse airborne scans can lower it, but low-support cells are the
    /// first place where isolated dust wins the per-cell low quantile.
    pub min_cell_points: usize,
    /// Reject finite cells this far below their 5x5 neighbour median.
    ///
    /// The default keeps sharp but plausible stairs/pits (up to 2 m) and clamps
    /// only deep low spikes that would otherwise drag the opening window down.
    pub max_low_drop: f64,
}

impl Default for GroundConfig {
    fn default() -> Self {
        Self {
            cell_size: 0.5,
            cell_quantile: 0.05,
            initial_window: 1,
            max_window: 32,
            ground_threshold: 0.3,
            min_cell_points: 32,
            max_low_drop: 2.0,
        }
    }
}

impl GroundConfig {
    pub fn validate(&self) -> Result<(), GroundError> {
        if !self.cell_size.is_finite() || self.cell_size <= 0.0 {
            return Err(GroundError::InvalidConfig("cell_size"));
        }
        if !self.cell_quantile.is_finite() || !(0.0..=1.0).contains(&self.cell_quantile) {
            return Err(GroundError::InvalidConfig("cell_quantile"));
        }
        if self.initial_window == 0 {
            return Err(GroundError::InvalidConfig("initial_window"));
        }
        if self.max_window < self.initial_window {
            return Err(GroundError::InvalidConfig("max_window"));
        }
        if !self.ground_threshold.is_finite() || self.ground_threshold <= 0.0 {
            return Err(GroundError::InvalidConfig("ground_threshold"));
        }
        if self.min_cell_points == 0 {
            return Err(GroundError::InvalidConfig("min_cell_points"));
        }
        if !self.max_low_drop.is_finite() || self.max_low_drop < 0.0 {
            return Err(GroundError::InvalidConfig("max_low_drop"));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct GroundStats {
    pub width: usize,
    pub height: usize,
    pub cells: usize,
    pub occupied_cells: usize,
    pub filled_cells: usize,
    pub iterations: usize,
    pub max_window_cells: usize,
    pub cell_size: f64,
    pub mean_hag: f64,
    pub min_hag: f32,
    pub max_hag: f32,
    pub ground_points: usize,
    pub below_ground_points: usize,
    pub rejected_low_cells: usize,
}

#[derive(Clone, Debug)]
pub struct GroundResult {
    /// Height above the locally fitted terrain, in metres.
    pub hag: Vec<f32>,
    /// Bilinearly sampled terrain elevation at each point.
    pub ground_z: Vec<f32>,
    /// 1 when the point is within the ground threshold of the surface.
    pub is_ground: Vec<u8>,
    pub stats: GroundStats,
}

#[derive(Clone, Debug, PartialEq)]
pub enum GroundError {
    EmptyCloud,
    InvalidPositions,
    InvalidConfig(&'static str),
    GridTooLarge { cells: usize },
}

impl fmt::Display for GroundError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyCloud => write!(f, "point cloud is empty"),
            Self::InvalidPositions => {
                write!(f, "positions length must be a non-zero multiple of 3")
            }
            Self::InvalidConfig(field) => write!(f, "invalid ground config: {field}"),
            Self::GridTooLarge { cells } => write!(f, "ground raster has too many cells: {cells}"),
        }
    }
}

impl std::error::Error for GroundError {}

const MAX_GRID_CELLS: usize = 64_000_000;

pub fn fit_ground(positions: &[f32], config: &GroundConfig) -> Result<GroundResult, GroundError> {
    if positions.is_empty() {
        return Err(GroundError::EmptyCloud);
    }
    if positions.len() % 3 != 0 {
        return Err(GroundError::InvalidPositions);
    }
    config.validate()?;

    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for point in positions.chunks_exact(3) {
        for axis in 0..3 {
            let value = point[axis] as f64;
            if !value.is_finite() {
                return Err(GroundError::InvalidPositions);
            }
            min[axis] = min[axis].min(value);
            max[axis] = max[axis].max(value);
        }
    }
    let cell = config.cell_size;
    let width = (((max[0] - min[0]) / cell).floor() as usize) + 1;
    let height = (((max[1] - min[1]) / cell).floor() as usize) + 1;
    let cells = width
        .checked_mul(height)
        .ok_or(GroundError::GridTooLarge { cells: usize::MAX })?;
    if cells > MAX_GRID_CELLS {
        return Err(GroundError::GridTooLarge { cells });
    }

    let mut buckets: HashMap<u32, Vec<f32>> = HashMap::new();
    for point in positions.chunks_exact(3) {
        let ix = (((point[0] as f64 - min[0]) / cell).floor() as isize).clamp(0, width as isize - 1)
            as usize;
        let iy = (((point[1] as f64 - min[1]) / cell).floor() as isize)
            .clamp(0, height as isize - 1) as usize;
        let key = (iy * width + ix) as u32;
        buckets.entry(key).or_default().push(point[2]);
    }

    let mut raster = vec![f32::NAN; cells];
    let mut occupied_cells = 0usize;
    for (key, values) in buckets.iter_mut() {
        if values.len() < config.min_cell_points {
            continue;
        }
        values.sort_unstable_by(|left, right| left.total_cmp(right));
        let rank = if values.len() == 1 {
            0
        } else {
            ((config.cell_quantile * values.len() as f64).ceil() as usize)
                .max(1)
                .min(values.len() - 1)
        };
        raster[*key as usize] = values[rank];
        occupied_cells += 1;
    }
    drop(buckets);

    let rejected_low_cells = reject_low_spikes(&mut raster, width, height, config.max_low_drop);
    let filled_cells = fill_empty(&mut raster, width, height);
    let (surface, iterations) = progressive_opening(&raster, width, height, config);

    let count = positions.len() / 3;
    let mut hag = Vec::with_capacity(count);
    let mut ground_z = Vec::with_capacity(count);
    let mut is_ground = Vec::with_capacity(count);
    let mut sum_hag = 0.0f64;
    let mut min_hag = f32::INFINITY;
    let mut max_hag = f32::NEG_INFINITY;
    let mut ground_points = 0usize;
    let mut below_ground_points = 0usize;
    for point in positions.chunks_exact(3) {
        let ground = sample_bilinear(
            &surface,
            width,
            height,
            min[0],
            min[1],
            cell,
            point[0] as f64,
            point[1] as f64,
        );
        let height_above = point[2] - ground;
        sum_hag += height_above as f64;
        min_hag = min_hag.min(height_above);
        max_hag = max_hag.max(height_above);
        let ground_flag = height_above >= -0.5 * config.ground_threshold as f32
            && height_above <= config.ground_threshold as f32;
        ground_points += usize::from(ground_flag);
        below_ground_points += usize::from(height_above < -config.ground_threshold as f32);
        hag.push(height_above);
        ground_z.push(ground);
        is_ground.push(u8::from(ground_flag));
    }

    let stats = GroundStats {
        width,
        height,
        cells,
        occupied_cells,
        filled_cells,
        iterations,
        max_window_cells: config.max_window,
        cell_size: config.cell_size,
        mean_hag: if count == 0 {
            0.0
        } else {
            sum_hag / count as f64
        },
        min_hag,
        max_hag,
        ground_points,
        below_ground_points,
        rejected_low_cells,
    };
    Ok(GroundResult {
        hag,
        ground_z,
        is_ground,
        stats,
    })
}

fn reject_low_spikes(raster: &mut [f32], width: usize, height: usize, max_drop: f64) -> usize {
    if max_drop <= 0.0 {
        return 0;
    }
    let snapshot = raster.to_vec();
    let mut neighbors: Vec<f32> = Vec::with_capacity(24);
    let mut rejected = 0usize;
    for y in 0..height {
        for x in 0..width {
            let index = y * width + x;
            let value = snapshot[index];
            if !value.is_finite() {
                continue;
            }
            neighbors.clear();
            for dy in -2isize..=2 {
                for dx in -2isize..=2 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = x as isize + dx;
                    let ny = y as isize + dy;
                    if nx < 0 || ny < 0 || nx >= width as isize || ny >= height as isize {
                        continue;
                    }
                    let neighbor = snapshot[ny as usize * width + nx as usize];
                    if neighbor.is_finite() {
                        neighbors.push(neighbor);
                    }
                }
            }
            if neighbors.len() < 8 {
                continue;
            }
            neighbors.sort_unstable_by(|left, right| left.total_cmp(right));
            let median = neighbors[neighbors.len() / 2] as f64;
            if (value as f64) < median - max_drop {
                raster[index] = median as f32;
                rejected += 1;
            }
        }
    }
    rejected
}

fn fill_empty(raster: &mut [f32], width: usize, height: usize) -> usize {
    let mut queue = VecDeque::new();
    for (index, value) in raster.iter().enumerate() {
        if value.is_finite() {
            queue.push_back(index);
        }
    }
    let mut filled = 0usize;
    while let Some(index) = queue.pop_front() {
        let value = raster[index];
        let x = index % width;
        let y = index / width;
        for dy in -1isize..=1 {
            for dx in -1isize..=1 {
                if dx == 0 && dy == 0 {
                    continue;
                }
                let nx = x as isize + dx;
                let ny = y as isize + dy;
                if nx < 0 || ny < 0 || nx >= width as isize || ny >= height as isize {
                    continue;
                }
                let neighbor = ny as usize * width + nx as usize;
                if !raster[neighbor].is_finite() {
                    raster[neighbor] = value;
                    filled += 1;
                    queue.push_back(neighbor);
                }
            }
        }
    }
    filled
}

fn progressive_opening(
    raster: &[f32],
    width: usize,
    height: usize,
    config: &GroundConfig,
) -> (Vec<f32>, usize) {
    let mut surface = raster.to_vec();
    let mut radius = config.initial_window;
    let mut iterations = 0usize;
    loop {
        let (padded, padded_width, padded_height) = pad_replicate(&surface, width, height, radius);
        let eroded = min_filter(&padded, padded_width, padded_height, radius);
        let opened = max_filter(&eroded, padded_width, padded_height, radius);
        surface = crop(&opened, padded_width, radius, width, height);
        iterations += 1;
        if radius >= config.max_window {
            break;
        }
        radius = (radius * 2).min(config.max_window);
    }
    (surface, iterations)
}

fn pad_replicate(
    src: &[f32],
    width: usize,
    height: usize,
    radius: usize,
) -> (Vec<f32>, usize, usize) {
    let padded_width = width + 2 * radius;
    let padded_height = height + 2 * radius;
    let mut out = vec![0.0f32; padded_width * padded_height];
    for y in 0..padded_height {
        let sy = y.saturating_sub(radius).min(height - 1);
        for x in 0..padded_width {
            let sx = x.saturating_sub(radius).min(width - 1);
            out[y * padded_width + x] = src[sy * width + sx];
        }
    }
    (out, padded_width, padded_height)
}

fn crop(src: &[f32], stride: usize, radius: usize, width: usize, height: usize) -> Vec<f32> {
    let mut out = vec![0.0f32; width * height];
    for y in 0..height {
        let source = (y + radius) * stride + radius;
        out[y * width..(y + 1) * width].copy_from_slice(&src[source..source + width]);
    }
    out
}

fn min_filter(src: &[f32], width: usize, height: usize, radius: usize) -> Vec<f32> {
    let temp = filter_rows(src, width, height, radius, true);
    filter_columns(&temp, width, height, radius, true)
}

fn max_filter(src: &[f32], width: usize, height: usize, radius: usize) -> Vec<f32> {
    let temp = filter_rows(src, width, height, radius, false);
    filter_columns(&temp, width, height, radius, false)
}

fn filter_rows(src: &[f32], width: usize, height: usize, radius: usize, minimum: bool) -> Vec<f32> {
    let mut out = vec![0.0f32; src.len()];
    let mut deque: VecDeque<usize> = VecDeque::new();
    for y in 0..height {
        deque.clear();
        let row = y * width;
        let mut next = 0usize;
        for x in 0..width {
            let upper = (x + radius).min(width - 1);
            while next <= upper {
                let candidate = src[row + next];
                while let Some(&back) = deque.back() {
                    let back_value = src[row + back];
                    let remove = if minimum {
                        back_value >= candidate
                    } else {
                        back_value <= candidate
                    };
                    if remove {
                        deque.pop_back();
                    } else {
                        break;
                    }
                }
                deque.push_back(next);
                next += 1;
            }
            let lower = x.saturating_sub(radius);
            while let Some(&front) = deque.front() {
                if front < lower {
                    deque.pop_front();
                } else {
                    break;
                }
            }
            out[row + x] = src[row + deque.front().copied().unwrap_or(x)];
        }
    }
    out
}

fn filter_columns(
    src: &[f32],
    width: usize,
    height: usize,
    radius: usize,
    minimum: bool,
) -> Vec<f32> {
    let mut out = vec![0.0f32; src.len()];
    let mut deque: VecDeque<usize> = VecDeque::new();
    for x in 0..width {
        deque.clear();
        let mut next = 0usize;
        for y in 0..height {
            let upper = (y + radius).min(height - 1);
            while next <= upper {
                let candidate = src[next * width + x];
                while let Some(&back) = deque.back() {
                    let back_value = src[back * width + x];
                    let remove = if minimum {
                        back_value >= candidate
                    } else {
                        back_value <= candidate
                    };
                    if remove {
                        deque.pop_back();
                    } else {
                        break;
                    }
                }
                deque.push_back(next);
                next += 1;
            }
            let lower = y.saturating_sub(radius);
            while let Some(&front) = deque.front() {
                if front < lower {
                    deque.pop_front();
                } else {
                    break;
                }
            }
            out[y * width + x] = src[deque.front().copied().unwrap_or(y) * width + x];
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn sample_bilinear(
    surface: &[f32],
    width: usize,
    height: usize,
    min_x: f64,
    min_y: f64,
    cell: f64,
    x: f64,
    y: f64,
) -> f32 {
    let fx = ((x - min_x) / cell).clamp(0.0, (width - 1) as f64);
    let fy = ((y - min_y) / cell).clamp(0.0, (height - 1) as f64);
    let x0 = fx.floor() as usize;
    let y0 = fy.floor() as usize;
    let x1 = (x0 + 1).min(width - 1);
    let y1 = (y0 + 1).min(height - 1);
    let tx = (fx - x0 as f64) as f32;
    let ty = (fy - y0 as f64) as f32;
    let top = surface[y0 * width + x0] * (1.0 - tx) + surface[y0 * width + x1] * tx;
    let bottom = surface[y1 * width + x0] * (1.0 - tx) + surface[y1 * width + x1] * tx;
    top * (1.0 - ty) + bottom * ty
}

#[derive(Clone, Debug)]
pub struct HagHistogram {
    pub min: f32,
    pub max: f32,
    pub bins: usize,
    pub counts: Vec<u32>,
}

pub fn hag_histogram(hag: &[f32], bins: usize) -> HagHistogram {
    let bins = bins.max(1);
    let mut min = f32::INFINITY;
    let mut max = f32::NEG_INFINITY;
    for value in hag {
        if value.is_finite() {
            min = min.min(*value);
            max = max.max(*value);
        }
    }
    if !min.is_finite() || !max.is_finite() || max <= min {
        return HagHistogram {
            min: 0.0,
            max: 0.0,
            bins,
            counts: vec![0; bins],
        };
    }
    let scale = bins as f32 / (max - min);
    let mut counts = vec![0u32; bins];
    for value in hag {
        if !value.is_finite() {
            continue;
        }
        let bin = (((*value - min) * scale) as usize).min(bins - 1);
        counts[bin] = counts[bin].saturating_add(1);
    }
    HagHistogram {
        min,
        max,
        bins,
        counts,
    }
}

#[wasm_bindgen]
pub struct WasmGroundResult {
    result: GroundResult,
}

#[wasm_bindgen]
impl WasmGroundResult {
    #[wasm_bindgen]
    pub fn hag(&self) -> Vec<f32> {
        self.result.hag.clone()
    }

    #[wasm_bindgen]
    pub fn ground_z(&self) -> Vec<f32> {
        self.result.ground_z.clone()
    }

    #[wasm_bindgen]
    pub fn is_ground(&self) -> Vec<u8> {
        self.result.is_ground.clone()
    }

    #[wasm_bindgen]
    pub fn width(&self) -> u32 {
        self.result.stats.width as u32
    }

    #[wasm_bindgen]
    pub fn height(&self) -> u32 {
        self.result.stats.height as u32
    }

    #[wasm_bindgen]
    pub fn occupied_cells(&self) -> u32 {
        self.result.stats.occupied_cells as u32
    }

    #[wasm_bindgen]
    pub fn filled_cells(&self) -> u32 {
        self.result.stats.filled_cells as u32
    }

    #[wasm_bindgen]
    pub fn ground_points(&self) -> u32 {
        self.result.stats.ground_points as u32
    }

    #[wasm_bindgen]
    pub fn below_ground_points(&self) -> u32 {
        self.result.stats.below_ground_points as u32
    }

    #[wasm_bindgen]
    pub fn mean_hag(&self) -> f64 {
        self.result.stats.mean_hag
    }

    #[wasm_bindgen]
    pub fn min_hag(&self) -> f32 {
        self.result.stats.min_hag
    }

    #[wasm_bindgen]
    pub fn max_hag(&self) -> f32 {
        self.result.stats.max_hag
    }
}

#[wasm_bindgen]
pub fn fit_ground_wasm(positions: &[f32]) -> Result<WasmGroundResult, JsValue> {
    fit_ground(positions, &GroundConfig::default())
        .map(|result| WasmGroundResult { result })
        .map_err(|error| JsValue::from_str(&error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flat_with_tower() -> Vec<f32> {
        let mut positions = Vec::new();
        for ix in 0..100 {
            for iy in 0..100 {
                positions.extend_from_slice(&[ix as f32 * 0.1, iy as f32 * 0.1, 0.0]);
            }
        }
        for ix in 0..20 {
            for iy in 0..20 {
                positions.extend_from_slice(&[2.0 + ix as f32 * 0.02, 2.0 + iy as f32 * 0.02, 3.0]);
            }
        }
        positions
    }

    fn config() -> GroundConfig {
        GroundConfig {
            cell_size: 0.5,
            cell_quantile: 0.05,
            initial_window: 1,
            max_window: 8,
            ground_threshold: 0.3,
            min_cell_points: 3,
            max_low_drop: 1.0,
        }
    }

    #[test]
    fn flat_ground_and_tower_height() {
        let positions = flat_with_tower();
        let result = fit_ground(&positions, &config()).unwrap();
        let plane_points = 100 * 100;
        for (index, hag) in result.hag.iter().take(plane_points).enumerate() {
            assert!(hag.abs() < 0.05, "plane HAG {hag} at {index}");
        }
        for (index, point) in positions[plane_points * 3..].chunks_exact(3).enumerate() {
            assert!(
                result.hag[plane_points + index] > 2.5,
                "tower HAG {} at ({}, {})",
                result.hag[plane_points + index],
                point[0],
                point[1]
            );
        }
        assert!(result.stats.ground_points >= plane_points);
    }

    #[test]
    fn slope_is_preserved_by_morphological_opening() {
        let mut positions = Vec::new();
        for ix in 0..200 {
            for iy in 0..100 {
                let x = ix as f32 * 0.1;
                positions.extend_from_slice(&[x, iy as f32 * 0.1, 0.2 * x]);
            }
        }
        let result = fit_ground(&positions, &config()).unwrap();
        let max_abs = result
            .hag
            .iter()
            .fold(0.0f32, |acc, value| acc.max(value.abs()));
        assert!(max_abs < 0.2, "slope HAG max {}", max_abs);
    }

    #[test]
    fn overlapping_floors_use_lower_surface() {
        let mut positions = Vec::new();
        for ix in 0..80 {
            for iy in 0..80 {
                let x = ix as f32 * 0.1;
                let y = iy as f32 * 0.1;
                positions.extend_from_slice(&[x, y, 0.0]);
                if ix >= 40 {
                    positions.extend_from_slice(&[x, y, 3.0]);
                }
            }
        }
        let result = fit_ground(&positions, &config()).unwrap();
        let mut lower = 0usize;
        let mut upper = 0usize;
        for (index, point) in positions.chunks_exact(3).enumerate() {
            if point[2] == 0.0 {
                assert!(
                    result.hag[index].abs() < 0.1,
                    "lower HAG {}",
                    result.hag[index]
                );
                lower += 1;
            } else {
                assert!(
                    (result.hag[index] - 3.0).abs() < 0.2,
                    "upper HAG {}",
                    result.hag[index]
                );
                upper += 1;
            }
        }
        assert!(lower > 0 && upper > 0);
    }

    #[test]
    fn low_outliers_do_not_lower_the_cell_quantile() {
        let mut positions = Vec::new();
        for ix in 0..40 {
            for iy in 0..40 {
                positions.extend_from_slice(&[ix as f32 * 0.25, iy as f32 * 0.25, 0.0]);
            }
        }
        positions.extend_from_slice(&[2.0, 2.0, -5.0]);
        let result = fit_ground(&positions, &config()).unwrap();
        let outlier = result.hag.len() - 1;
        assert!(result.hag[outlier] < -4.0);
        assert!(result.stats.ground_points > 1500);
    }

    #[test]
    fn sparse_low_cells_are_rejected_before_opening() {
        let holes = [(2.0f32, 2.0f32), (4.0, 4.0), (6.0, 6.0)];
        let mut positions = Vec::new();
        for ix in 0..100 {
            for iy in 0..100 {
                let x = ix as f32 * 0.1;
                let y = iy as f32 * 0.1;
                let in_hole = holes
                    .iter()
                    .any(|(hx, hy)| x >= *hx && x < *hx + 0.5 && y >= *hy && y < *hy + 0.5);
                if !in_hole {
                    positions.extend_from_slice(&[x, y, 0.0]);
                }
            }
        }
        for (hx, hy) in holes {
            for index in 0..3 {
                positions.extend_from_slice(&[hx + 0.1 + index as f32 * 0.1, hy + 0.1, -10.0]);
            }
        }
        let result = fit_ground(&positions, &config()).unwrap();
        for point in positions
            .chunks_exact(3)
            .skip_while(|point| point[2] == 0.0)
        {
            assert!(point[2] == -10.0);
        }
        let low_start = positions.len() / 3 - holes.len() * 3;
        for index in low_start..positions.len() / 3 {
            assert!(
                result.ground_z[index].abs() < 0.01,
                "filled ground {}",
                result.ground_z[index]
            );
            assert!(result.hag[index] < -9.0, "low HAG {}", result.hag[index]);
        }
        assert!(result.stats.ground_points > 9000);
    }

    #[test]
    fn dense_low_dust_does_not_drag_the_surface_down() {
        let mut positions = Vec::new();
        for ix in 0..=200 {
            for iy in 0..=200 {
                positions.extend_from_slice(&[ix as f32 * 0.05, iy as f32 * 0.05, 0.0]);
            }
        }
        let floor_points = positions.len() / 3;
        let mut state = 0x1234_5678_9abc_def0u64;
        let mut next_unit = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state >> 11) as f32 / (1u64 << 53) as f32
        };
        for _ in 0..3_000 {
            let x = -5.0 + 20.0 * next_unit();
            let y = -5.0 + 20.0 * next_unit();
            positions.extend_from_slice(&[x, y, -6.0]);
        }

        let mut config = config();
        config.min_cell_points = 32;
        let result = fit_ground(&positions, &config).unwrap();
        for hag in result.hag.iter().take(floor_points) {
            assert!(hag.abs() < 0.05, "floor HAG {hag}");
        }
        for hag in result.hag.iter().skip(floor_points) {
            assert!(*hag < -4.0, "dust HAG {hag}");
        }
    }

    #[test]
    fn histogram_counts_all_points() {
        let values = vec![-1.0f32, 0.0, 0.0, 1.0, 2.0];
        let histogram = hag_histogram(&values, 4);
        assert_eq!(histogram.counts.iter().sum::<u32>(), 5);
        assert_eq!(histogram.counts[0], 1);
    }
}
