// cache-probe 2026-12-12
//! Browser-facing vertical slice: one index, local ground/HAG, tile-local EMS.
//!
//! The individual kernel crates also ship their own `pkg-web` packages. This
//! crate composes them without rebuilding the index, which is the path the
//! Day 6 Worker uses.

use cs_denoise::{
    config_for_preset, denoise_with_index_and_hag, global_ems_evidence, DenoiseConfig,
    DenoiseResult, TileGrid,
};
use cs_ground::{fit_ground, hag_histogram, GroundConfig, GroundStats};
use cs_index::PointIndex;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct Day6Pipeline {
    config: DenoiseConfig,
    ground_config: GroundConfig,
    point_count: u32,
    positions: Option<Vec<f32>>,
    index: Option<PointIndex>,
    hag: Vec<f32>,
    ground_stats: Option<GroundStats>,
    denoise: Option<DenoiseResult>,
}

#[wasm_bindgen]
impl Day6Pipeline {
    #[wasm_bindgen(constructor)]
    pub fn new(positions: Vec<f32>, preset: &str) -> Result<Day6Pipeline, JsValue> {
        let config = config_for_preset(preset).map_err(js_error)?;
        config.validate().map_err(js_error)?;
        let ground_config = ground_config_for(&positions, preset);
        let point_count = (positions.len() / 3) as u32;
        Ok(Self {
            config,
            ground_config,
            point_count,
            positions: Some(positions),
            index: None,
            hag: Vec::new(),
            ground_stats: None,
            denoise: None,
        })
    }

    #[wasm_bindgen]
    pub fn build_index(&mut self) -> Result<(), JsValue> {
        if self.index.is_some() {
            return Err(JsValue::from_str("index already built"));
        }
        let positions = self
            .positions
            .take()
            .ok_or_else(|| JsValue::from_str("positions already consumed"))?;
        let index =
            PointIndex::build_owned(positions, self.config.feature.max_radius).map_err(js_error)?;
        self.index = Some(index);
        Ok(())
    }

    #[wasm_bindgen]
    pub fn fit_ground(&mut self) -> Result<(), JsValue> {
        let positions = self
            .index
            .as_ref()
            .ok_or_else(|| JsValue::from_str("index not built"))?
            .positions();
        let result = fit_ground(positions, &self.ground_config).map_err(js_error)?;
        self.hag = result.hag;
        self.ground_stats = Some(result.stats);
        Ok(())
    }

    #[wasm_bindgen]
    pub fn denoise(&mut self) -> Result<(), JsValue> {
        let index = self
            .index
            .as_ref()
            .ok_or_else(|| JsValue::from_str("index not built"))?;
        if self.hag.len() != index.len() {
            return Err(JsValue::from_str("ground/HAG not fitted for this cloud"));
        }
        let result = denoise_with_index_and_hag(index.positions(), index, &self.hag, &self.config)
            .map_err(js_error)?;
        self.denoise = Some(result);
        self.index = None;
        Ok(())
    }

    /// Moves the compact browser outputs out of WASM; other evidence arrays
    /// are dropped before the result is sent to the main thread.
    #[wasm_bindgen]
    pub fn finish(&mut self) -> Result<Day6Outputs, JsValue> {
        let mut result = self
            .denoise
            .take()
            .ok_or_else(|| JsValue::from_str("denoise not run"))?;
        let histogram = hag_histogram(&self.hag, 128);
        let flags = std::mem::take(&mut result.flags);
        let reasons = std::mem::take(&mut result.reasons);
        let hag = std::mem::take(&mut self.hag);
        Ok(Day6Outputs {
            flags,
            reasons,
            hag,
            histogram: histogram.counts,
            hist_min: histogram.min,
            hist_max: histogram.max,
        })
    }

    #[wasm_bindgen]
    pub fn point_count(&self) -> u32 {
        self.point_count
    }

    #[wasm_bindgen]
    pub fn flagged(&self) -> u32 {
        self.denoise
            .as_ref()
            .map(|result| result.stats.flagged as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn ror_flagged(&self) -> u32 {
        self.denoise
            .as_ref()
            .map(|result| result.stats.ror_flagged as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn ems_flagged(&self) -> u32 {
        self.denoise
            .as_ref()
            .map(|result| result.stats.ems_flagged as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn ems_tiles(&self) -> u32 {
        self.denoise
            .as_ref()
            .map(|result| result.stats.ems_tiles as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn ems_flagged_tiles(&self) -> u32 {
        self.denoise
            .as_ref()
            .map(|result| result.stats.ems_flagged_tiles as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn ground_width(&self) -> u32 {
        self.ground_stats
            .map(|stats| stats.width as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn ground_height(&self) -> u32 {
        self.ground_stats
            .map(|stats| stats.height as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn occupied_cells(&self) -> u32 {
        self.ground_stats
            .map(|stats| stats.occupied_cells as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn filled_cells(&self) -> u32 {
        self.ground_stats
            .map(|stats| stats.filled_cells as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn rejected_low_cells(&self) -> u32 {
        self.ground_stats
            .map(|stats| stats.rejected_low_cells as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn ground_points(&self) -> u32 {
        self.ground_stats
            .map(|stats| stats.ground_points as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn below_ground_points(&self) -> u32 {
        self.ground_stats
            .map(|stats| stats.below_ground_points as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn mean_hag(&self) -> f64 {
        self.ground_stats.map(|stats| stats.mean_hag).unwrap_or(0.0)
    }

    #[wasm_bindgen]
    pub fn min_hag(&self) -> f32 {
        self.ground_stats.map(|stats| stats.min_hag).unwrap_or(0.0)
    }

    #[wasm_bindgen]
    pub fn max_hag(&self) -> f32 {
        self.ground_stats.map(|stats| stats.max_hag).unwrap_or(0.0)
    }
}

#[wasm_bindgen]
pub struct Day6Outputs {
    flags: Vec<u8>,
    reasons: Vec<u8>,
    hag: Vec<f32>,
    histogram: Vec<u32>,
    hist_min: f32,
    hist_max: f32,
}

#[wasm_bindgen]
impl Day6Outputs {
    #[wasm_bindgen]
    pub fn take_flags(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.flags)
    }

    #[wasm_bindgen]
    pub fn take_reasons(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.reasons)
    }

    #[wasm_bindgen]
    pub fn take_hag(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.hag)
    }

    #[wasm_bindgen]
    pub fn histogram(&self) -> Vec<u32> {
        self.histogram.clone()
    }

    #[wasm_bindgen]
    pub fn hist_min(&self) -> f32 {
        self.hist_min
    }

    #[wasm_bindgen]
    pub fn hist_max(&self) -> f32 {
        self.hist_max
    }
}

#[wasm_bindgen]
pub struct Day7Coordinator {
    config: DenoiseConfig,
    ground_config: GroundConfig,
    positions: Option<Vec<f32>>,
    index: Option<PointIndex>,
    hag: Vec<f32>,
    ground_stats: Option<GroundStats>,
    grid: Option<TileGrid>,
    global_flags: Option<Vec<u8>>,
    global_scores: Option<Vec<f32>>,
}

#[wasm_bindgen]
impl Day7Coordinator {
    #[wasm_bindgen(constructor)]
    pub fn new(positions: Vec<f32>, preset: &str) -> Result<Day7Coordinator, JsValue> {
        let config = config_for_preset(preset).map_err(js_error)?;
        config.validate().map_err(js_error)?;
        let ground_config = ground_config_for(&positions, preset);
        Ok(Self {
            config,
            ground_config,
            positions: Some(positions),
            index: None,
            hag: Vec::new(),
            ground_stats: None,
            grid: None,
            global_flags: None,
            global_scores: None,
        })
    }

    #[wasm_bindgen]
    pub fn build_index(&mut self) -> Result<(), JsValue> {
        if self.index.is_some() {
            return Err(JsValue::from_str("index already built"));
        }
        let positions = self
            .positions
            .take()
            .ok_or_else(|| JsValue::from_str("positions already consumed"))?;
        let index =
            PointIndex::build_owned(positions, self.config.feature.max_radius).map_err(js_error)?;
        self.index = Some(index);
        Ok(())
    }

    #[wasm_bindgen]
    pub fn fit_ground(&mut self) -> Result<(), JsValue> {
        let positions = self
            .index
            .as_ref()
            .ok_or_else(|| JsValue::from_str("index not built"))?
            .positions();
        let result = fit_ground(positions, &self.ground_config).map_err(js_error)?;
        self.hag = result.hag;
        self.ground_stats = Some(result.stats);
        Ok(())
    }

    /// Build the physical tile plan and, only when a tile is too sparse to own
    /// a local mode, the global EMS evidence needed for exact fallback.
    #[wasm_bindgen]
    pub fn prepare_tiles(&mut self) -> Result<u32, JsValue> {
        let index = self
            .index
            .as_ref()
            .ok_or_else(|| JsValue::from_str("index not built"))?;
        if self.hag.len() != index.len() {
            return Err(JsValue::from_str("ground/HAG not fitted for this cloud"));
        }
        let grid = TileGrid::new(index.positions(), &self.config.ems)
            .map_err(js_error)?
            .ok_or_else(|| JsValue::from_str("empty tile grid"))?;
        if grid.needs_global_fallback() {
            let (flags, scores) = global_ems_evidence(index.positions(), &self.config);
            self.global_flags = Some(flags);
            self.global_scores = Some(scores);
        }
        let count = grid.len() as u32;
        self.grid = Some(grid);
        Ok(count)
    }

    #[wasm_bindgen]
    pub fn tile_count(&self) -> u32 {
        self.grid
            .as_ref()
            .map(|grid| grid.len() as u32)
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn uses_global_fallback(&self) -> bool {
        self.global_flags.is_some()
    }

    #[wasm_bindgen]
    pub fn tile(&mut self, ordinal: u32) -> Result<Day7TileTask, JsValue> {
        let index = self
            .index
            .as_ref()
            .ok_or_else(|| JsValue::from_str("index not built"))?;
        let grid = self
            .grid
            .as_ref()
            .ok_or_else(|| JsValue::from_str("tiles not prepared"))?;
        let tile = grid
            .extract(
                ordinal as usize,
                index.positions(),
                &self.hag,
                self.global_flags.as_deref(),
                self.global_scores.as_deref(),
            )
            .map_err(js_error)?;
        Ok(Day7TileTask {
            tile_id: tile.tile_id,
            tx: tile.tx,
            ty: tile.ty,
            core_count: tile.core_count as u32,
            positions: tile.positions,
            hag: tile.hag,
            core_ids: tile.core_ids,
            fallback_flags: tile.fallback_flags,
            fallback_scores: tile.fallback_scores,
        })
    }

    #[wasm_bindgen]
    pub fn point_count(&self) -> u32 {
        self.index
            .as_ref()
            .map(|index| index.len() as u32)
            .or_else(|| {
                self.positions
                    .as_ref()
                    .map(|positions| (positions.len() / 3) as u32)
            })
            .unwrap_or(0)
    }

    #[wasm_bindgen]
    pub fn finish(&mut self) -> Result<Day7Summary, JsValue> {
        if self.grid.is_none() {
            return Err(JsValue::from_str("tiles not prepared"));
        }
        let histogram = hag_histogram(&self.hag, 128);
        let stats = self.ground_stats.unwrap_or_default();
        let point_count = self.point_count();
        let hag = std::mem::take(&mut self.hag);
        self.index = None;
        self.grid = None;
        self.global_flags = None;
        self.global_scores = None;
        Ok(Day7Summary {
            point_count,
            hag,
            histogram: histogram.counts,
            hist_min: histogram.min,
            hist_max: histogram.max,
            ground_stats: stats,
        })
    }
}

#[wasm_bindgen]
pub struct Day7TileTask {
    tile_id: u32,
    tx: u32,
    ty: u32,
    core_count: u32,
    positions: Vec<f32>,
    hag: Vec<f32>,
    core_ids: Vec<u32>,
    fallback_flags: Vec<u8>,
    fallback_scores: Vec<f32>,
}

#[wasm_bindgen]
impl Day7TileTask {
    #[wasm_bindgen]
    pub fn tile_id(&self) -> u32 {
        self.tile_id
    }

    #[wasm_bindgen]
    pub fn tx(&self) -> u32 {
        self.tx
    }

    #[wasm_bindgen]
    pub fn ty(&self) -> u32 {
        self.ty
    }

    #[wasm_bindgen]
    pub fn core_count(&self) -> u32 {
        self.core_count
    }

    #[wasm_bindgen]
    pub fn take_positions(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.positions)
    }

    #[wasm_bindgen]
    pub fn take_hag(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.hag)
    }

    #[wasm_bindgen]
    pub fn take_core_ids(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.core_ids)
    }

    #[wasm_bindgen]
    pub fn take_fallback_flags(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.fallback_flags)
    }

    #[wasm_bindgen]
    pub fn take_fallback_scores(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.fallback_scores)
    }
}

#[wasm_bindgen]
pub struct Day7Summary {
    point_count: u32,
    hag: Vec<f32>,
    histogram: Vec<u32>,
    hist_min: f32,
    hist_max: f32,
    ground_stats: GroundStats,
}

#[wasm_bindgen]
impl Day7Summary {
    #[wasm_bindgen]
    pub fn point_count(&self) -> u32 {
        self.point_count
    }

    #[wasm_bindgen]
    pub fn take_hag(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.hag)
    }

    #[wasm_bindgen]
    pub fn histogram(&self) -> Vec<u32> {
        self.histogram.clone()
    }

    #[wasm_bindgen]
    pub fn hist_min(&self) -> f32 {
        self.hist_min
    }

    #[wasm_bindgen]
    pub fn hist_max(&self) -> f32 {
        self.hist_max
    }

    #[wasm_bindgen]
    pub fn ground_width(&self) -> u32 {
        self.ground_stats.width as u32
    }

    #[wasm_bindgen]
    pub fn ground_height(&self) -> u32 {
        self.ground_stats.height as u32
    }

    #[wasm_bindgen]
    pub fn occupied_cells(&self) -> u32 {
        self.ground_stats.occupied_cells as u32
    }

    #[wasm_bindgen]
    pub fn filled_cells(&self) -> u32 {
        self.ground_stats.filled_cells as u32
    }

    #[wasm_bindgen]
    pub fn rejected_low_cells(&self) -> u32 {
        self.ground_stats.rejected_low_cells as u32
    }

    #[wasm_bindgen]
    pub fn ground_points(&self) -> u32 {
        self.ground_stats.ground_points as u32
    }

    #[wasm_bindgen]
    pub fn below_ground_points(&self) -> u32 {
        self.ground_stats.below_ground_points as u32
    }

    #[wasm_bindgen]
    pub fn mean_hag(&self) -> f64 {
        self.ground_stats.mean_hag
    }

    #[wasm_bindgen]
    pub fn min_hag(&self) -> f32 {
        self.ground_stats.min_hag
    }

    #[wasm_bindgen]
    pub fn max_hag(&self) -> f32 {
        self.ground_stats.max_hag
    }
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn cs_browser_memory_bytes() -> f64 {
    core::arch::wasm32::memory_size(0) as f64 * 65_536.0
}

/// Sparse aerial scans cover kilometres with very few points per square metre.
/// The indoor 0.5 m / 32-point raster would leave almost every cell empty and
/// produce non-finite HAG, so pick a coarser raster for those presets.
fn ground_config_for(positions: &[f32], preset: &str) -> GroundConfig {
    let mut config = GroundConfig::default();
    if !matches!(preset, "sparse_aerial" | "aerial") {
        return config;
    }
    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for point in positions.chunks_exact(3) {
        let x = point[0] as f64;
        let y = point[1] as f64;
        if !x.is_finite() || !y.is_finite() {
            continue;
        }
        min_x = min_x.min(x);
        max_x = max_x.max(x);
        min_y = min_y.min(y);
        max_y = max_y.max(y);
    }
    let extent = (max_x - min_x).max(max_y - min_y).max(1.0);
    config.cell_size = (extent / 512.0).clamp(1.0, 4.0);
    config.min_cell_points = 1;
    config.max_window = 32;
    config
}

fn js_error(error: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_cloud() -> Vec<f32> {
        let mut positions = Vec::new();
        for ix in 0..80 {
            for iy in 0..80 {
                positions.extend_from_slice(&[ix as f32 * 0.05, iy as f32 * 0.05, 0.0]);
            }
        }
        for index in 0..12 {
            positions.extend_from_slice(&[0.5 + index as f32 * 0.21, 2.0, 5.0]);
        }
        positions
    }

    #[test]
    fn sparse_preset_uses_coarse_ground_raster_with_finite_hag() {
        let mut positions = Vec::new();
        for ix in 0..100 {
            for iy in 0..100 {
                positions.extend_from_slice(&[ix as f32 * 1.5, iy as f32 * 1.5, 0.0]);
            }
        }
        for index in 0..16 {
            positions.extend_from_slice(&[30.0 + index as f32, 40.0, 12.0]);
        }
        let mut pipeline = Day6Pipeline::new(positions, "sparse_aerial").unwrap();
        pipeline.build_index().unwrap();
        pipeline.fit_ground().unwrap();
        assert!(pipeline.min_hag().is_finite());
        assert!(pipeline.max_hag().is_finite());
        assert!(pipeline.max_hag() > 1.0);
        pipeline.denoise().unwrap();
        assert_eq!(pipeline.point_count(), 10_016);
    }

    #[test]
    fn pipeline_stages_run_and_finish_moves_outputs() {
        let positions = synthetic_cloud();
        let count = positions.len() / 3;
        let mut pipeline = Day6Pipeline::new(positions, "dense_indoor").unwrap();
        assert_eq!(pipeline.point_count(), count as u32);
        pipeline.build_index().unwrap();
        assert_eq!(pipeline.point_count(), count as u32);
        pipeline.fit_ground().unwrap();
        assert!(pipeline.ground_points() > 0);
        pipeline.denoise().unwrap();
        assert_eq!(pipeline.point_count(), count as u32);
        let mut outputs = pipeline.finish().unwrap();
        assert_eq!(outputs.take_flags().len(), count);
        assert_eq!(outputs.take_reasons().len(), count);
        assert_eq!(outputs.take_hag().len(), count);
        assert_eq!(outputs.histogram().len(), 128);
    }

    #[test]
    fn day7_summary_returns_per_point_hag() {
        let positions = synthetic_cloud();
        let count = positions.len() / 3;
        let mut coordinator = Day7Coordinator::new(positions, "dense_indoor").unwrap();
        coordinator.build_index().unwrap();
        coordinator.fit_ground().unwrap();
        assert!(coordinator.prepare_tiles().unwrap() > 0);
        let mut summary = coordinator.finish().unwrap();
        assert_eq!(summary.point_count(), count as u32);
        let hag = summary.take_hag();
        assert_eq!(hag.len(), count);
        assert!(hag.iter().all(|value| value.is_finite()));
        assert_eq!(summary.histogram().len(), 128);
    }
}
