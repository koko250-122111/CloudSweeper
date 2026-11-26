use cs_denoise::{
    config_for_preset, denoise_with_index, denoise_with_index_and_hag, DenoiseConfig,
    DenoiseResult, EmsScope,
};
use cs_ground::{fit_ground, hag_histogram, GroundConfig, HagHistogram};
use cs_index::PointIndex;
use cs_io::read_las;
use std::alloc::{GlobalAlloc, Layout, System};
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

struct TrackingAllocator;

static ALLOCATED: AtomicUsize = AtomicUsize::new(0);
static PEAK_ALLOCATED: AtomicUsize = AtomicUsize::new(0);

fn track_delta(delta: isize) {
    let mut current = ALLOCATED.load(Ordering::Relaxed);
    loop {
        let next = (current as isize + delta).max(0) as usize;
        match ALLOCATED.compare_exchange_weak(current, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => {
                current = next;
                break;
            }
            Err(observed) => current = observed,
        }
    }
    PEAK_ALLOCATED.fetch_max(current, Ordering::Relaxed);
}

unsafe impl GlobalAlloc for TrackingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let pointer = System.alloc(layout);
        if !pointer.is_null() {
            track_delta(layout.size() as isize);
        }
        pointer
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let pointer = System.alloc_zeroed(layout);
        if !pointer.is_null() {
            track_delta(layout.size() as isize);
        }
        pointer
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        System.dealloc(pointer, layout);
        track_delta(-(layout.size() as isize));
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_pointer = System.realloc(pointer, layout, new_size);
        if !new_pointer.is_null() {
            track_delta(new_size as isize - layout.size() as isize);
        }
        new_pointer
    }
}

#[global_allocator]
static GLOBAL: TrackingAllocator = TrackingAllocator;

fn peak_heap_bytes() -> usize {
    PEAK_ALLOCATED.load(Ordering::Relaxed)
}

#[cfg(windows)]
#[repr(C)]
struct ProcessMemoryCounters {
    cb: u32,
    page_fault_count: u32,
    peak_working_set_size: usize,
    working_set_size: usize,
    quota_peak_paged_pool_usage: usize,
    quota_paged_pool_usage: usize,
    quota_peak_non_paged_pool_usage: usize,
    quota_non_paged_pool_usage: usize,
    pagefile_usage: usize,
    peak_pagefile_usage: usize,
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> *mut core::ffi::c_void;
    fn K32GetProcessMemoryInfo(
        process: *mut core::ffi::c_void,
        counters: *mut ProcessMemoryCounters,
        size: u32,
    ) -> i32;
}

#[cfg(windows)]
fn peak_working_set_bytes() -> Option<u64> {
    let mut counters = ProcessMemoryCounters {
        cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
        page_fault_count: 0,
        peak_working_set_size: 0,
        working_set_size: 0,
        quota_peak_paged_pool_usage: 0,
        quota_paged_pool_usage: 0,
        quota_peak_non_paged_pool_usage: 0,
        quota_non_paged_pool_usage: 0,
        pagefile_usage: 0,
        peak_pagefile_usage: 0,
    };
    let ok = unsafe {
        K32GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut counters,
            std::mem::size_of::<ProcessMemoryCounters>() as u32,
        )
    };
    (ok != 0).then_some(counters.peak_working_set_size as u64)
}

#[cfg(not(windows))]
fn peak_working_set_bytes() -> Option<u64> {
    None
}

#[derive(Default)]
struct Args {
    las: Option<String>,
    out_dir: Option<String>,
    preset: String,
    stride: usize,
    limit: Option<usize>,
    inject: usize,
    seed: u64,
    eval_classes: Vec<u8>,
    ground_cell: f64,
    ground_quantile: f64,
    ground_initial_window: usize,
    ground_max_window: usize,
    ground_threshold: f64,
    ground_min_cell_points: usize,
    ground_max_low_drop: f64,
    tile_size: f64,
    tile_halo: f64,
    ems_bin_size: f64,
    ems_gap: f64,
    ems_min_points: usize,
    ems_max_fraction: f64,
    ems_min_tile_points: usize,
    mask_cell: f64,
    hag_bins: usize,
    hag_min: f64,
    hag_max: f64,
    raise_box: Option<RaiseBoxSpec>,
    sor_sigma: Option<f64>,
    ror_radius: Option<f64>,
    ror_min: Option<usize>,
    no_ror: bool,
}

#[derive(Clone, Copy, Debug)]
struct RaiseBoxSpec {
    min: [f64; 3],
    max: [f64; 3],
    dz: f64,
}

#[derive(Clone, Copy, Debug)]
struct RaiseBox {
    min: [f32; 3],
    max: [f32; 3],
    dz: f32,
}

#[derive(Clone, Copy, Debug, Default)]
struct Metrics {
    total: usize,
    flagged: usize,
    tp: usize,
    fp: usize,
    fn_count: usize,
    precision: f64,
    recall: f64,
    f1: f64,
    false_positive_fraction: f64,
}

#[derive(Clone, Debug)]
struct CaseSummary {
    name: &'static str,
    denoise_ms: f64,
    flagged: usize,
    ror_flagged: usize,
    ems_flagged: usize,
    ems_components: usize,
    ems_tiles: usize,
    ems_flagged_tiles: usize,
    raised_flagged: usize,
    metrics: Metrics,
}

struct FocusHistogram {
    min: f64,
    max: f64,
    under: u64,
    over: u64,
    counts: Vec<u64>,
}

fn main() {
    if let Err(error) = run() {
        eprintln!("error: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let args = parse_args()?;
    let path = args.las.clone().ok_or_else(usage)?;
    let out_dir = PathBuf::from(args.out_dir.clone().ok_or_else(usage)?);
    fs::create_dir_all(&out_dir).map_err(|error| format!("cannot create out dir: {error}"))?;
    let started = Instant::now();

    let read_started = Instant::now();
    let bytes = fs::read(&path).map_err(|error| format!("cannot read {path}: {error}"))?;
    let read_io_ms = read_started.elapsed().as_secs_f64() * 1_000.0;
    let parse_started = Instant::now();
    let cloud = read_las(&bytes).map_err(|error| format!("{path}: {error}"))?;
    let parse_ms = parse_started.elapsed().as_secs_f64() * 1_000.0;
    drop(bytes);
    let source_points = cloud.count;
    let origin = cloud.origin;
    let source_bounds_min = cloud.bounds_min;
    let source_bounds_max = cloud.bounds_max;

    let sample_started = Instant::now();
    let stride = args.stride.max(1);
    let limit = args.limit.unwrap_or(usize::MAX);
    let mut positions: Vec<f32> = Vec::new();
    let mut labels: Vec<u8> = Vec::new();
    for (index, point) in cloud.positions.chunks_exact(3).enumerate() {
        if index % stride != 0 {
            continue;
        }
        if labels.len() >= limit {
            break;
        }
        positions.extend_from_slice(point);
        let label = if args.eval_classes.is_empty() {
            0u8
        } else {
            u8::from(args.eval_classes.contains(&cloud.classifications[index]))
        };
        labels.push(label);
    }
    let sample_ms = sample_started.elapsed().as_secs_f64() * 1_000.0;
    drop(cloud);

    if args.inject > 0 {
        if !args.eval_classes.is_empty() {
            return Err("--inject and --eval-classes are mutually exclusive".to_string());
        }
        inject_flyers(&mut positions, &mut labels, args.inject, args.seed);
    }
    let mut raised_indices: Vec<usize> = Vec::new();
    if let Some(spec) = args.raise_box {
        let local = RaiseBox {
            min: [
                (spec.min[0] - origin[0]) as f32,
                (spec.min[1] - origin[1]) as f32,
                (spec.min[2] - origin[2]) as f32,
            ],
            max: [
                (spec.max[0] - origin[0]) as f32,
                (spec.max[1] - origin[1]) as f32,
                (spec.max[2] - origin[2]) as f32,
            ],
            dz: spec.dz as f32,
        };
        raised_indices = raise_box(&mut positions, &local);
    }
    let raised_points = raised_indices.len();
    let point_count = positions.len() / 3;
    let labelled = labels.iter().filter(|label| **label != 0).count();

    let mut config = config_for_preset(&args.preset).map_err(|error| error.to_string())?;
    apply_overrides(&mut config, &args);
    config.validate().map_err(|error| error.to_string())?;

    let index_started = Instant::now();
    let index = PointIndex::build(&positions, config.feature.max_radius)
        .map_err(|error| error.to_string())?;
    let index_ms = index_started.elapsed().as_secs_f64() * 1_000.0;

    let ground_config = GroundConfig {
        cell_size: args.ground_cell,
        cell_quantile: args.ground_quantile,
        initial_window: args.ground_initial_window,
        max_window: args.ground_max_window,
        ground_threshold: args.ground_threshold,
        min_cell_points: args.ground_min_cell_points,
        max_low_drop: args.ground_max_low_drop,
    };
    let ground_started = Instant::now();
    let ground = fit_ground(&positions, &ground_config).map_err(|error| error.to_string())?;
    let ground_ms = ground_started.elapsed().as_secs_f64() * 1_000.0;
    let ground_stats = ground.stats;
    let full_histogram = hag_histogram(&ground.hag, args.hag_bins);
    let focus_histogram = focus_histogram(&ground.hag, args.hag_bins, args.hag_min, args.hag_max);
    let cs_ground::GroundResult {
        hag,
        ground_z: _,
        is_ground,
        stats: _,
    } = ground;

    let mut global_config = config;
    global_config.ems.scope = EmsScope::Global;
    let global_started = Instant::now();
    let global_result = denoise_with_index(&positions, &index, &global_config)
        .map_err(|error| error.to_string())?;
    let global_ms = global_started.elapsed().as_secs_f64() * 1_000.0;
    let global_summary = summarize(
        "global_ems_raw_z",
        global_ms,
        &global_result,
        &labels,
        &raised_indices,
    );
    let global_flags = global_result.flags.clone();
    drop(global_result);

    let mut local_config = config;
    local_config.ems.scope = EmsScope::Tile;
    let local_raw_started = Instant::now();
    let local_raw_result =
        denoise_with_index(&positions, &index, &local_config).map_err(|error| error.to_string())?;
    let local_raw_ms = local_raw_started.elapsed().as_secs_f64() * 1_000.0;
    let local_raw_summary = summarize(
        "tile_ems_raw_z",
        local_raw_ms,
        &local_raw_result,
        &labels,
        &raised_indices,
    );
    let local_raw_flags = local_raw_result.flags.clone();
    drop(local_raw_result);

    let local_hag_started = Instant::now();
    let local_hag_result = denoise_with_index_and_hag(&positions, &index, &hag, &local_config)
        .map_err(|error| error.to_string())?;
    let local_hag_ms = local_hag_started.elapsed().as_secs_f64() * 1_000.0;
    let local_hag_summary = summarize(
        "tile_ems_hag",
        local_hag_ms,
        &local_hag_result,
        &labels,
        &raised_indices,
    );
    let final_stats = local_hag_result.stats.clone();
    let DenoiseResult {
        flags: final_flags,
        reasons: final_reasons,
        ..
    } = local_hag_result;

    let differences = Differences::between(&global_flags, &local_raw_flags, &final_flags);

    let export_started = Instant::now();
    write_histogram_json(&out_dir.join("hag_histogram.json"), &full_histogram)?;
    write_focus_histogram_json(&out_dir.join("hag_focus.json"), &focus_histogram)?;
    write_hag_svg(&out_dir.join("hag_histogram.svg"), &focus_histogram)?;
    let (bmp_width, bmp_height) = write_mask_bmp(
        &out_dir.join("denoise_mask.bmp"),
        &positions,
        &final_flags,
        &is_ground,
        args.mask_cell,
    )?;
    write_packed_mask(&out_dir.join("global_flags.bin"), &global_flags)?;
    write_packed_mask(&out_dir.join("tile_raw_flags.bin"), &local_raw_flags)?;
    write_packed_mask(&out_dir.join("flags_mask.bin"), &final_flags)?;
    fs::write(out_dir.join("reasons.bin"), &final_reasons)
        .map_err(|error| format!("cannot write reasons: {error}"))?;
    write_f32_bin(&out_dir.join("hag.bin"), &hag)?;
    let export_ms = export_started.elapsed().as_secs_f64() * 1_000.0;

    let total_ms = started.elapsed().as_secs_f64() * 1_000.0;
    let peak_heap = peak_heap_bytes();
    let peak_rss = peak_working_set_bytes();
    let rss_ok = peak_rss.map_or(true, |value| value < 2_500_000_000);
    let summary = RunSummary {
        path: path.clone(),
        source_points,
        point_count,
        stride,
        labelled,
        injected: args.inject,
        raised_points,
        preset: args.preset.clone(),
        read_io_ms,
        parse_ms,
        sample_ms,
        index_ms,
        ground_ms,
        export_ms,
        total_ms,
        peak_heap,
        peak_rss,
        rss_ok,
        ground_stats,
        full_histogram: &full_histogram,
        focus_histogram: &focus_histogram,
        global: &global_summary,
        local_raw: &local_raw_summary,
        local_hag: &local_hag_summary,
        final_stats: &final_stats,
        differences: &differences,
        bmp_width,
        bmp_height,
        ground_config: &ground_config,
        config: &local_config,
        origin,
        source_bounds_min,
        source_bounds_max,
        out_dir: out_dir.clone(),
        focus_min: args.hag_min,
        focus_max: args.hag_max,
    };
    let json = build_json(&summary);
    let json_path = out_dir.join("day5_metrics.json");
    fs::write(&json_path, &json).map_err(|error| format!("cannot write metrics: {error}"))?;
    let log = build_log(&summary);
    fs::write(out_dir.join("run.log"), &log)
        .map_err(|error| format!("cannot write log: {error}"))?;
    println!("{log}");
    println!("outputs: {}", out_dir.display());

    if !rss_ok {
        return Err(format!(
            "peak working set exceeded 2.5GB: {:.1}MB",
            peak_rss.unwrap_or(0) as f64 / 1024.0 / 1024.0
        ));
    }
    Ok(())
}

fn apply_overrides(config: &mut DenoiseConfig, args: &Args) {
    config.ems.tile_size = args.tile_size;
    config.ems.tile_halo = args.tile_halo;
    config.ems.bin_size = args.ems_bin_size;
    config.ems.component_gap = args.ems_gap;
    config.ems.min_points = args.ems_min_points;
    config.ems.max_fraction = args.ems_max_fraction;
    config.ems.min_tile_points = args.ems_min_tile_points;
    if let Some(sigma) = args.sor_sigma {
        config.sor.sigma = sigma;
    }
    if let Some(radius) = args.ror_radius {
        config.ror.radius = radius;
    }
    if let Some(min) = args.ror_min {
        config.ror.min_neighbors = min;
    }
    if args.no_ror {
        config.ror.enabled = false;
    }
}

fn summarize(
    name: &'static str,
    ms: f64,
    result: &DenoiseResult,
    labels: &[u8],
    raised_indices: &[usize],
) -> CaseSummary {
    let raised_flagged = raised_indices
        .iter()
        .filter(|index| result.flags.get(**index).copied().unwrap_or(0) != 0)
        .count();
    CaseSummary {
        name,
        denoise_ms: ms,
        flagged: result.stats.flagged,
        ror_flagged: result.stats.ror_flagged,
        ems_flagged: result.stats.ems_flagged,
        ems_components: result.stats.ems_components,
        ems_tiles: result.stats.ems_tiles,
        ems_flagged_tiles: result.stats.ems_flagged_tiles,
        raised_flagged,
        metrics: evaluate(&result.flags, labels),
    }
}

fn evaluate(flags: &[u8], labels: &[u8]) -> Metrics {
    let mut metrics = Metrics {
        total: labels.len(),
        ..Metrics::default()
    };
    let mut negatives = 0usize;
    for (index, label) in labels.iter().enumerate() {
        let flagged = flags.get(index).copied().unwrap_or(0) != 0;
        metrics.flagged += usize::from(flagged);
        if *label != 0 {
            if flagged {
                metrics.tp += 1;
            } else {
                metrics.fn_count += 1;
            }
        } else {
            negatives += 1;
            if flagged {
                metrics.fp += 1;
            }
        }
    }
    let positives = metrics.tp + metrics.fn_count;
    metrics.precision = if metrics.tp + metrics.fp == 0 {
        0.0
    } else {
        metrics.tp as f64 / (metrics.tp + metrics.fp) as f64
    };
    metrics.recall = if positives == 0 {
        0.0
    } else {
        metrics.tp as f64 / positives as f64
    };
    metrics.f1 = if metrics.precision + metrics.recall == 0.0 {
        0.0
    } else {
        2.0 * metrics.precision * metrics.recall / (metrics.precision + metrics.recall)
    };
    metrics.false_positive_fraction = metrics.fp as f64 / negatives.max(1) as f64;
    metrics
}

struct Differences {
    global_only: usize,
    local_raw_only: usize,
    global_to_hag_new: usize,
    global_to_hag_missing: usize,
    local_raw_to_hag_new: usize,
    local_raw_to_hag_missing: usize,
}

impl Differences {
    fn between(global: &[u8], local_raw: &[u8], local_hag: &[u8]) -> Self {
        let mut value = Self {
            global_only: 0,
            local_raw_only: 0,
            global_to_hag_new: 0,
            global_to_hag_missing: 0,
            local_raw_to_hag_new: 0,
            local_raw_to_hag_missing: 0,
        };
        for (index, global_flag) in global.iter().enumerate() {
            let g = *global_flag != 0;
            let raw = local_raw.get(index).copied().unwrap_or(0) != 0;
            let hag = local_hag.get(index).copied().unwrap_or(0) != 0;
            value.global_only += usize::from(g && !raw);
            value.local_raw_only += usize::from(raw && !g);
            value.global_to_hag_new += usize::from(hag && !g);
            value.global_to_hag_missing += usize::from(g && !hag);
            value.local_raw_to_hag_new += usize::from(hag && !raw);
            value.local_raw_to_hag_missing += usize::from(raw && !hag);
        }
        value
    }
}

struct RunSummary<'a> {
    path: String,
    source_points: usize,
    point_count: usize,
    stride: usize,
    labelled: usize,
    injected: usize,
    raised_points: usize,
    preset: String,
    read_io_ms: f64,
    parse_ms: f64,
    sample_ms: f64,
    index_ms: f64,
    ground_ms: f64,
    export_ms: f64,
    total_ms: f64,
    peak_heap: usize,
    peak_rss: Option<u64>,
    rss_ok: bool,
    ground_stats: cs_ground::GroundStats,
    full_histogram: &'a HagHistogram,
    focus_histogram: &'a FocusHistogram,
    global: &'a CaseSummary,
    local_raw: &'a CaseSummary,
    local_hag: &'a CaseSummary,
    final_stats: &'a cs_denoise::DenoiseStats,
    differences: &'a Differences,
    bmp_width: usize,
    bmp_height: usize,
    ground_config: &'a GroundConfig,
    config: &'a DenoiseConfig,
    origin: [f64; 3],
    source_bounds_min: [f64; 3],
    source_bounds_max: [f64; 3],
    out_dir: PathBuf,
    focus_min: f64,
    focus_max: f64,
}

fn build_json(run: &RunSummary) -> String {
    let mut json = String::new();
    let _ = writeln!(json, "{{");
    let _ = writeln!(json, "  \"file\": \"{}\",", escape(&run.path));
    let _ = writeln!(
        json,
        "  \"source_points\": {}, \"points\": {}, \"stride\": {}, \"labelled\": {}, \"injected\": {}, \"raised_mezzanine_points\": {},",
        run.source_points, run.point_count, run.stride, run.labelled, run.injected, run.raised_points
    );
    let _ = writeln!(
        json,
        "  \"source_origin\": [{:.4}, {:.4}, {:.4}], \"source_bounds_min\": [{:.4}, {:.4}, {:.4}], \"source_bounds_max\": [{:.4}, {:.4}, {:.4}],",
        run.origin[0], run.origin[1], run.origin[2],
        run.source_bounds_min[0], run.source_bounds_min[1], run.source_bounds_min[2],
        run.source_bounds_max[0], run.source_bounds_max[1], run.source_bounds_max[2]
    );
    let _ = writeln!(
        json,
        "  \"stages_ms\": {{\"read_io\": {:.1}, \"parse\": {:.1}, \"sample\": {:.1}, \"index\": {:.1}, \"ground\": {:.1}, \"export\": {:.1}, \"total\": {:.1}}},",
        run.read_io_ms, run.parse_ms, run.sample_ms, run.index_ms, run.ground_ms, run.export_ms, run.total_ms
    );
    let _ = writeln!(
        json,
        "  \"memory\": {{\"peak_heap_bytes\": {}, \"peak_rss_bytes\": {}, \"under_2_5gb\": {}}},",
        run.peak_heap,
        run.peak_rss.unwrap_or(0),
        run.rss_ok
    );
    let _ = writeln!(
        json,
        "  \"preset\": \"{}\", \"ems\": {{\"scope\": \"tile\", \"tile_size\": {}, \"tile_halo\": {}, \"bin_size\": {}, \"component_gap\": {}, \"min_points\": {}, \"max_fraction\": {}, \"min_tile_points\": {}}},",
        escape(&run.preset),
        run.config.ems.tile_size,
        run.config.ems.tile_halo,
        run.config.ems.bin_size,
        run.config.ems.component_gap,
        run.config.ems.min_points,
        run.config.ems.max_fraction,
        run.config.ems.min_tile_points
    );
    let _ = writeln!(
        json,
        "  \"ground\": {{\"cell_size\": {}, \"cell_quantile\": {}, \"initial_window\": {}, \"max_window\": {}, \"threshold\": {}, \"min_cell_points\": {}, \"max_low_drop\": {}, \"width\": {}, \"height\": {}, \"cells\": {}, \"occupied_cells\": {}, \"filled_cells\": {}, \"rejected_low_cells\": {}, \"iterations\": {}, \"ground_points\": {}, \"below_ground_points\": {}, \"mean_hag\": {:.6}, \"min_hag\": {:.6}, \"max_hag\": {:.6}}},",
        run.ground_config.cell_size,
        run.ground_config.cell_quantile,
        run.ground_config.initial_window,
        run.ground_config.max_window,
        run.ground_config.ground_threshold,
        run.ground_config.min_cell_points,
        run.ground_config.max_low_drop,
        run.ground_stats.width,
        run.ground_stats.height,
        run.ground_stats.cells,
        run.ground_stats.occupied_cells,
        run.ground_stats.filled_cells,
        run.ground_stats.rejected_low_cells,
        run.ground_stats.iterations,
        run.ground_stats.ground_points,
        run.ground_stats.below_ground_points,
        run.ground_stats.mean_hag,
        run.ground_stats.min_hag,
        run.ground_stats.max_hag
    );
    let _ = writeln!(json, "  \"compare\": {{");
    write_case_json(&mut json, "global_ems_raw_z", run.global, true);
    write_case_json(&mut json, "tile_ems_raw_z", run.local_raw, true);
    write_case_json(&mut json, "tile_ems_hag", run.local_hag, false);
    let _ = writeln!(json, "  }},");
    let _ = writeln!(
        json,
        "  \"raised_structure\": {{\"total\": {}, \"global_flagged\": {}, \"tile_raw_flagged\": {}, \"tile_hag_flagged\": {}}},",
        run.raised_points,
        run.global.raised_flagged,
        run.local_raw.raised_flagged,
        run.local_hag.raised_flagged
    );
    let _ = writeln!(
        json,
        "  \"final_stats\": {{\"flagged\": {}, \"ror_flagged\": {}, \"ems_flagged\": {}, \"ems_components\": {}, \"ems_tiles\": {}, \"ems_flagged_tiles\": {}, \"feature_points\": {}, \"invalid_features\": {}}},",
        run.final_stats.flagged,
        run.final_stats.ror_flagged,
        run.final_stats.ems_flagged,
        run.final_stats.ems_components,
        run.final_stats.ems_tiles,
        run.final_stats.ems_flagged_tiles,
        run.final_stats.feature_points,
        run.final_stats.invalid_features
    );
    let _ = writeln!(
        json,
        "  \"differences\": {{\"global_only\": {}, \"local_raw_only\": {}, \"global_to_hag_new\": {}, \"global_to_hag_missing\": {}, \"local_raw_to_hag_new\": {}, \"local_raw_to_hag_missing\": {}}},",
        run.differences.global_only,
        run.differences.local_raw_only,
        run.differences.global_to_hag_new,
        run.differences.global_to_hag_missing,
        run.differences.local_raw_to_hag_new,
        run.differences.local_raw_to_hag_missing
    );
    let _ = writeln!(
        json,
        "  \"hag_histogram\": {{\"min\": {:.6}, \"max\": {:.6}, \"bins\": {}, \"counts\": [{}]}},",
        run.full_histogram.min,
        run.full_histogram.max,
        run.full_histogram.bins,
        join_counts(&run.full_histogram.counts)
    );
    let _ = writeln!(
        json,
        "  \"hag_focus\": {{\"min\": {}, \"max\": {}, \"under\": {}, \"over\": {}, \"counts\": [{}]}},",
        run.focus_min,
        run.focus_max,
        run.focus_histogram.under,
        run.focus_histogram.over,
        join_counts(&run.focus_histogram.counts)
    );
    let _ = writeln!(
        json,
        "  \"outputs\": {{\"metrics\": \"day5_metrics.json\", \"histogram_svg\": \"hag_histogram.svg\", \"histogram_json\": \"hag_histogram.json\", \"focus_json\": \"hag_focus.json\", \"mask_bmp\": \"denoise_mask.bmp\", \"mask_bmp_width\": {}, \"mask_bmp_height\": {}, \"flags_bitmask\": \"flags_mask.bin\", \"global_bitmask\": \"global_flags.bin\", \"tile_raw_bitmask\": \"tile_raw_flags.bin\", \"reasons\": \"reasons.bin\", \"hag\": \"hag.bin\"}}",
        run.bmp_width, run.bmp_height
    );
    let _ = writeln!(json, "}}");
    json
}

fn write_case_json(json: &mut String, name: &str, case: &CaseSummary, comma: bool) {
    let _ = writeln!(
        json,
        "    \"{name}\": {{\"denoise_ms\": {:.1}, \"flagged\": {}, \"ror_flagged\": {}, \"ems_flagged\": {}, \"ems_components\": {}, \"ems_tiles\": {}, \"ems_flagged_tiles\": {}, \"raised_flagged\": {}, \"tp\": {}, \"fp\": {}, \"fn\": {}, \"precision\": {:.6}, \"recall\": {:.6}, \"f1\": {:.6}, \"flag_fraction\": {:.6}, \"false_positive_fraction\": {:.6}}}{}",
        case.denoise_ms,
        case.flagged,
        case.ror_flagged,
        case.ems_flagged,
        case.ems_components,
        case.ems_tiles,
        case.ems_flagged_tiles,
        case.raised_flagged,
        case.metrics.tp,
        case.metrics.fp,
        case.metrics.fn_count,
        case.metrics.precision,
        case.metrics.recall,
        case.metrics.f1,
        case.metrics.flagged as f64 / case.metrics.total.max(1) as f64,
        case.metrics.false_positive_fraction,
        if comma { "," } else { "" }
    );
}

fn build_log(run: &RunSummary) -> String {
    let mut log = String::new();
    let _ = writeln!(log, "=== CloudSweeper Day5 end-to-end pipeline ===");
    let _ = writeln!(log, "file: {}", run.path);
    let _ = writeln!(
        log,
        "points: {} sampled / {} source | labels {} | injected {} | mezzanine stress points {}",
        run.point_count, run.source_points, run.labelled, run.injected, run.raised_points
    );
    let _ = writeln!(
        log,
        "stages: read {:.1} ms (io {:.1}) | index {:.1} ms | ground {:.1} ms | export {:.1} ms | total {:.1} ms",
        run.read_io_ms + run.parse_ms,
        run.read_io_ms,
        run.index_ms,
        run.ground_ms,
        run.export_ms,
        run.total_ms
    );
    let _ = writeln!(
        log,
        "ground: {}x{} raster, occupied {}, filled {}, rejected lows {}, ground points {} ({:.2}%), below-ground {}, mean HAG {:.3} m, range [{:.3}, {:.3}]",
        run.ground_stats.width,
        run.ground_stats.height,
        run.ground_stats.occupied_cells,
        run.ground_stats.filled_cells,
        run.ground_stats.rejected_low_cells,
        run.ground_stats.ground_points,
        run.ground_stats.ground_points as f64 / run.point_count.max(1) as f64 * 100.0,
        run.ground_stats.below_ground_points,
        run.ground_stats.mean_hag,
        run.ground_stats.min_hag,
        run.ground_stats.max_hag
    );
    let _ = writeln!(
        log,
        "memory: peak heap {:.1}MB | peak working set {:.1}MB | under 2.5GB: {}",
        run.peak_heap as f64 / 1024.0 / 1024.0,
        run.peak_rss.unwrap_or(0) as f64 / 1024.0 / 1024.0,
        run.rss_ok
    );
    let _ = writeln!(log, "\nablation (exact labels):");
    let _ = writeln!(
        log,
        "{:<20} {:>8} {:>7} {:>7} {:>7} {:>8} {:>10} {:>10} {:>8}",
        "case", "flagged", "TP", "FP", "FN", "prec", "recall", "F1", "ms"
    );
    for case in [run.global, run.local_raw, run.local_hag] {
        let _ = writeln!(
            log,
            "{:<20} {:>8} {:>7} {:>7} {:>7} {:>8.2}% {:>9.2}% {:>8.4} {:>8.1}",
            case.name,
            case.flagged,
            case.metrics.tp,
            case.metrics.fp,
            case.metrics.fn_count,
            case.metrics.precision * 100.0,
            case.metrics.recall * 100.0,
            case.metrics.f1,
            case.denoise_ms
        );
    }
    if run.raised_points > 0 {
        let _ = writeln!(
            log,
            "protected raised structure: {} points | global {} | tile-z {} | tile-HAG {}",
            run.raised_points,
            run.global.raised_flagged,
            run.local_raw.raised_flagged,
            run.local_hag.raised_flagged
        );
    }
    let _ = writeln!(
        log,
        "\ndifference: global-only {} | tile-only {} | global->HAG missing {} new {} | tile-z->HAG missing {} new {}",
        run.differences.global_only,
        run.differences.local_raw_only,
        run.differences.global_to_hag_missing,
        run.differences.global_to_hag_new,
        run.differences.local_raw_to_hag_missing,
        run.differences.local_raw_to_hag_new
    );
    let _ = writeln!(
        log,
        "EMS: {} tiles processed, {} tiles with flags, {} components; ROR {} | EMS {} | final {}",
        run.final_stats.ems_tiles,
        run.final_stats.ems_flagged_tiles,
        run.final_stats.ems_components,
        run.final_stats.ror_flagged,
        run.final_stats.ems_flagged,
        run.final_stats.flagged
    );
    let _ = writeln!(
        log,
        "mask: {}x{} BMP, flags bitmask and reasons exported to {}",
        run.bmp_width,
        run.bmp_height,
        run.out_dir.display()
    );
    log
}

fn write_histogram_json(path: &Path, histogram: &HagHistogram) -> Result<(), String> {
    let mut json = String::new();
    let _ = writeln!(json, "{{");
    let _ = writeln!(json, "  \"min\": {},", histogram.min);
    let _ = writeln!(json, "  \"max\": {},", histogram.max);
    let _ = writeln!(json, "  \"bins\": {},", histogram.bins);
    let _ = writeln!(json, "  \"counts\": [{}]", join_counts(&histogram.counts));
    let _ = writeln!(json, "}}");
    fs::write(path, json).map_err(|error| format!("cannot write {}: {error}", path.display()))
}

fn write_focus_histogram_json(path: &Path, histogram: &FocusHistogram) -> Result<(), String> {
    let mut json = String::new();
    let _ = writeln!(json, "{{");
    let _ = writeln!(json, "  \"min\": {},", histogram.min);
    let _ = writeln!(json, "  \"max\": {},", histogram.max);
    let _ = writeln!(json, "  \"under\": {},", histogram.under);
    let _ = writeln!(json, "  \"over\": {},", histogram.over);
    let _ = writeln!(json, "  \"counts\": [{}]", join_counts(&histogram.counts));
    let _ = writeln!(json, "}}");
    fs::write(path, json).map_err(|error| format!("cannot write {}: {error}", path.display()))
}

fn join_counts<T: std::fmt::Display>(counts: &[T]) -> String {
    let mut value = String::new();
    for (index, count) in counts.iter().enumerate() {
        if index > 0 {
            value.push(',');
        }
        let _ = write!(value, "{count}");
    }
    value
}

fn focus_histogram(hag: &[f32], bins: usize, min: f64, max: f64) -> FocusHistogram {
    let bins = bins.max(1);
    let mut histogram = FocusHistogram {
        min,
        max,
        under: 0,
        over: 0,
        counts: vec![0u64; bins],
    };
    if !(min.is_finite() && max.is_finite()) || max <= min {
        return histogram;
    }
    let scale = bins as f64 / (max - min);
    for value in hag {
        let value = *value as f64;
        if !value.is_finite() || value < min {
            histogram.under += 1;
            continue;
        }
        if value >= max {
            histogram.over += 1;
            continue;
        }
        let bin = ((value - min) * scale) as usize;
        histogram.counts[bin.min(bins - 1)] += 1;
    }
    histogram
}

fn select_histogram_modes(histogram: &FocusHistogram, max_modes: usize) -> Vec<(usize, u64)> {
    let bins = histogram.counts.len();
    if bins == 0 || max_modes == 0 {
        return Vec::new();
    }
    let bin_width = (histogram.max - histogram.min) / bins as f64;
    let min_separation = if bin_width > 0.0 {
        (1.5 / bin_width).ceil() as usize
    } else {
        1
    };
    let max_count = histogram.counts.iter().copied().max().unwrap_or(0);
    if max_count == 0 {
        return Vec::new();
    }
    let min_count = ((max_count as f64 * 0.005).ceil() as u64).max(1);
    let mut candidates: Vec<(usize, u64)> = histogram
        .counts
        .iter()
        .enumerate()
        .filter(|(bin, count)| {
            let bin = *bin;
            let count = **count;
            count >= min_count
                && (bin == 0 || count >= histogram.counts[bin - 1])
                && (bin + 1 == bins || count >= histogram.counts[bin + 1])
        })
        .map(|(bin, count)| (bin, *count))
        .collect();
    candidates.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    let mut modes: Vec<(usize, u64)> = Vec::new();
    for candidate in candidates {
        if modes
            .iter()
            .all(|(bin, _)| bin.abs_diff(candidate.0) >= min_separation)
        {
            modes.push(candidate);
            if modes.len() == max_modes {
                break;
            }
        }
    }
    modes.sort_by_key(|(bin, _)| *bin);
    modes
}

fn write_hag_svg(path: &Path, histogram: &FocusHistogram) -> Result<(), String> {
    let width = 1000usize;
    let height = 460usize;
    let left = 70.0f64;
    let right = 30.0f64;
    let top = 92.0f64;
    let bottom = 60.0f64;
    let plot_width = width as f64 - left - right;
    let plot_height = height as f64 - top - bottom;
    let max_count = histogram.counts.iter().copied().max().unwrap_or(0).max(1) as f64;
    let log_max = (max_count + 1.0).ln();
    let mut svg = String::new();
    let _ = writeln!(
        svg,
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"{height}\" viewBox=\"0 0 {width} {height}\">"
    );
    let _ = writeln!(
        svg,
        "<rect width=\"100%\" height=\"100%\" fill=\"#0f172a\"/>"
    );
    let _ = writeln!(
        svg,
        "<text x=\"{left}\" y=\"26\" fill=\"#e2e8f0\" font-family=\"Segoe UI, sans-serif\" font-size=\"18\">Height above local ground (HAG) distribution</text>"
    );
    let _ = writeln!(
        svg,
        "<text x=\"{left}\" y=\"44\" fill=\"#94a3b8\" font-family=\"Segoe UI, sans-serif\" font-size=\"11\">log-scaled bars | focus [{:.1}, {:.1}] m | under {:.0}, over {:.0} points</text>",
        histogram.min, histogram.max, histogram.under, histogram.over
    );
    let _ = writeln!(
        svg,
        "<text x=\"{left}\" y=\"60\" fill=\"#64748b\" font-family=\"Segoe UI, sans-serif\" font-size=\"10\">orange = local ground (HAG 0) | pink dashed = separated HAG modes</text>"
    );
    for tick in 0..=4 {
        let ratio = tick as f64 / 4.0;
        let y = top + plot_height * (1.0 - ratio);
        let value = (log_max * ratio).exp() - 1.0;
        let _ = writeln!(
            svg,
            "<line x1=\"{left}\" y1=\"{y:.1}\" x2=\"{:.1}\" y2=\"{y:.1}\" stroke=\"#1e293b\" stroke-width=\"1\"/>",
            left + plot_width
        );
        let _ = writeln!(
            svg,
            "<text x=\"{:.1}\" y=\"{:.1}\" fill=\"#64748b\" font-family=\"Consolas, monospace\" font-size=\"10\" text-anchor=\"end\">{}</text>",
            left - 6.0,
            y + 3.0,
            format_count(value)
        );
    }
    let bins = histogram.counts.len();
    let bar_width = plot_width / bins as f64;
    for (bin, count) in histogram.counts.iter().enumerate() {
        if *count == 0 {
            continue;
        }
        let normalized = (*count as f64 + 1.0).ln() / log_max;
        let bar_height = plot_height * normalized;
        let x = left + bin as f64 * bar_width;
        let y = top + plot_height - bar_height;
        let _ = writeln!(
            svg,
            "<rect x=\"{x:.2}\" y=\"{y:.2}\" width=\"{:.2}\" height=\"{bar_height:.2}\" fill=\"#38bdf8\"/>",
            (bar_width - 0.5).max(0.5)
        );
    }
    let range = histogram.max - histogram.min;
    for (bin, count) in select_histogram_modes(histogram, 3) {
        let x = left + (bin as f64 + 0.5) * bar_width;
        let value = histogram.min + (bin as f64 + 0.5) * (range / bins as f64);
        let anchor = if x < left + plot_width * 0.15 {
            "start"
        } else if x > left + plot_width * 0.85 {
            "end"
        } else {
            "middle"
        };
        let label_x = match anchor {
            "start" => x + 3.0,
            "end" => x - 3.0,
            _ => x,
        };
        let _ = writeln!(
            svg,
            "<line x1=\"{x:.1}\" y1=\"{top}\" x2=\"{x:.1}\" y2=\"{:.1}\" stroke=\"#f472b6\" stroke-width=\"1\" stroke-dasharray=\"4 5\" opacity=\"0.55\"/>",
            top + plot_height
        );
        let _ = writeln!(
            svg,
            "<circle cx=\"{x:.1}\" cy=\"{top}\" r=\"2.5\" fill=\"#f472b6\"/>"
        );
        let _ = writeln!(
            svg,
            "<text x=\"{label_x:.1}\" y=\"{:.1}\" fill=\"#f9a8d4\" font-family=\"Consolas, monospace\" font-size=\"10\" text-anchor=\"{anchor}\">{value:.2} m | {} pts</text>",
            top - 10.0,
            format_count(count as f64)
        );
    }
    let _ = writeln!(
        svg,
        "<line x1=\"{left}\" y1=\"{:.1}\" x2=\"{:.1}\" y2=\"{:.1}\" stroke=\"#475569\"/>",
        top + plot_height,
        left + plot_width,
        top + plot_height
    );
    let _ = writeln!(
        svg,
        "<line x1=\"{left}\" y1=\"{top}\" x2=\"{left}\" y2=\"{:.1}\" stroke=\"#475569\"/>",
        top + plot_height
    );
    for tick in 0..=4 {
        let ratio = tick as f64 / 4.0;
        let x = left + plot_width * ratio;
        let value = histogram.min + range * ratio;
        let _ = writeln!(
            svg,
            "<line x1=\"{x:.1}\" y1=\"{:.1}\" x2=\"{x:.1}\" y2=\"{:.1}\" stroke=\"#475569\"/>",
            top + plot_height,
            top + plot_height + 5.0
        );
        let _ = writeln!(
            svg,
            "<text x=\"{x:.1}\" y=\"{:.1}\" fill=\"#94a3b8\" font-family=\"Consolas, monospace\" font-size=\"11\" text-anchor=\"middle\">{value:.1}</text>",
            top + plot_height + 20.0
        );
    }
    if histogram.min <= 0.0 && histogram.max > 0.0 {
        let x = left + (0.0 - histogram.min) / range * plot_width;
        let _ = writeln!(
            svg,
            "<line x1=\"{x:.1}\" y1=\"{top}\" x2=\"{x:.1}\" y2=\"{:.1}\" stroke=\"#f97316\" stroke-dasharray=\"4 4\"/>",
            top + plot_height
        );
    }
    let _ = writeln!(
        svg,
        "<text x=\"{:.1}\" y=\"{}\" fill=\"#94a3b8\" font-family=\"Segoe UI, sans-serif\" font-size=\"11\" text-anchor=\"middle\">HAG (m)</text>",
        left + plot_width / 2.0,
        height - 15
    );
    let _ = writeln!(svg, "</svg>");
    fs::write(path, svg).map_err(|error| format!("cannot write {}: {error}", path.display()))
}

fn format_count(value: f64) -> String {
    if value >= 1_000_000.0 {
        format!("{:.1}M", value / 1_000_000.0)
    } else if value >= 1_000.0 {
        format!("{:.1}k", value / 1_000.0)
    } else {
        format!("{value:.0}")
    }
}

fn write_mask_bmp(
    path: &Path,
    positions: &[f32],
    flags: &[u8],
    is_ground: &[u8],
    requested_cell: f64,
) -> Result<(usize, usize), String> {
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for point in positions.chunks_exact(3) {
        min_x = min_x.min(point[0]);
        min_y = min_y.min(point[1]);
        max_x = max_x.max(point[0]);
        max_y = max_y.max(point[1]);
    }
    let span_x = (max_x - min_x).max(0.001) as f64;
    let span_y = (max_y - min_y).max(0.001) as f64;
    let cell = requested_cell
        .max(0.01)
        .max(span_x / 4096.0)
        .max(span_y / 4096.0);
    let width = (((span_x / cell).ceil() as usize) + 1).clamp(1, 4096);
    let height = (((span_y / cell).ceil() as usize) + 1).clamp(1, 4096);
    let mut categories = vec![0u8; width * height];
    for (index, point) in positions.chunks_exact(3).enumerate() {
        let x = (((point[0] - min_x) as f64 / cell).floor() as usize).min(width - 1);
        let y = (((point[1] - min_y) as f64 / cell).floor() as usize).min(height - 1);
        let category = if flags.get(index).copied().unwrap_or(0) != 0 {
            3
        } else if is_ground.get(index).copied().unwrap_or(0) != 0 {
            1
        } else {
            2
        };
        let slot = &mut categories[y * width + x];
        if category > *slot {
            *slot = category;
        }
    }
    let row_stride = (width * 3).div_ceil(4) * 4;
    let pixel_bytes = row_stride * height;
    let file_size = 54 + pixel_bytes;
    let mut file = Vec::with_capacity(file_size);
    file.extend_from_slice(b"BM");
    file.extend_from_slice(&(file_size as u32).to_le_bytes());
    file.extend_from_slice(&0u32.to_le_bytes());
    file.extend_from_slice(&(54u32).to_le_bytes());
    file.extend_from_slice(&(40u32).to_le_bytes());
    file.extend_from_slice(&(width as i32).to_le_bytes());
    file.extend_from_slice(&(height as i32).to_le_bytes());
    file.extend_from_slice(&1u16.to_le_bytes());
    file.extend_from_slice(&24u16.to_le_bytes());
    file.extend_from_slice(&0u32.to_le_bytes());
    file.extend_from_slice(&(pixel_bytes as u32).to_le_bytes());
    file.extend_from_slice(&[0u8; 16]);

    let mut row = vec![0u8; row_stride];
    for y in (0..height).rev() {
        row.fill(0);
        for x in 0..width {
            let color = match categories[y * width + x] {
                3 => [230u8, 50, 45],
                2 => [80, 150, 220],
                1 => [120, 130, 140],
                _ => [245, 245, 245],
            };
            let offset = x * 3;
            row[offset] = color[2];
            row[offset + 1] = color[1];
            row[offset + 2] = color[0];
        }
        file.extend_from_slice(&row);
    }
    fs::write(path, file).map_err(|error| format!("cannot write {}: {error}", path.display()))?;
    Ok((width, height))
}

fn write_f32_bin(path: &Path, values: &[f32]) -> Result<(), String> {
    let mut bytes = Vec::with_capacity(values.len() * 4);
    for value in values {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    fs::write(path, bytes).map_err(|error| format!("cannot write {}: {error}", path.display()))
}

fn write_packed_mask(path: &Path, flags: &[u8]) -> Result<(), String> {
    let mut packed = vec![0u8; flags.len().div_ceil(8)];
    for (index, flag) in flags.iter().enumerate() {
        if *flag != 0 {
            packed[index / 8] |= 1 << (index % 8);
        }
    }
    fs::write(path, packed).map_err(|error| format!("cannot write {}: {error}", path.display()))
}

fn inject_flyers(positions: &mut Vec<f32>, labels: &mut Vec<u8>, count: usize, seed: u64) {
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];
    for point in positions.chunks_exact(3) {
        for axis in 0..3 {
            min[axis] = min[axis].min(point[axis]);
            max[axis] = max[axis].max(point[axis]);
        }
    }
    let span = [
        (max[0] - min[0]).max(0.001),
        (max[1] - min[1]).max(0.001),
        (max[2] - min[2]).max(0.001),
    ];
    let mut rng = XorShift64::new(seed);
    let vertical_margin = (span[2] * 0.5).max(1.0);
    labels.resize(labels.len() + count, 1);
    for index in 0..count {
        let x = min[0] + span[0] * rng.unit() as f32;
        let y = min[1] + span[1] * rng.unit() as f32;
        let z = match index % 3 {
            0 => max[2] + vertical_margin + span[2] * rng.unit() as f32,
            1 => min[2] - vertical_margin - span[2] * rng.unit() as f32,
            _ => min[2] + span[2] * rng.unit() as f32,
        };
        positions.extend_from_slice(&[x, y, z]);
    }
}

fn raise_box(positions: &mut [f32], spec: &RaiseBox) -> Vec<usize> {
    let mut raised = Vec::new();
    for (index, point) in positions.chunks_exact_mut(3).enumerate() {
        if point[0] >= spec.min[0]
            && point[0] <= spec.max[0]
            && point[1] >= spec.min[1]
            && point[1] <= spec.max[1]
            && point[2] >= spec.min[2]
            && point[2] <= spec.max[2]
        {
            point[2] += spec.dz;
            raised.push(index);
        }
    }
    raised
}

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
}

fn parse_args() -> Result<Args, String> {
    let mut args = Args {
        preset: "dense_indoor".to_string(),
        stride: 1,
        seed: 64010,
        ground_cell: 0.5,
        ground_quantile: 0.05,
        ground_initial_window: 1,
        ground_max_window: 32,
        ground_threshold: 0.3,
        ground_min_cell_points: 32,
        ground_max_low_drop: 2.0,
        tile_size: 5.0,
        tile_halo: 1.0,
        ems_bin_size: 0.1,
        ems_gap: 0.3,
        ems_min_points: 8,
        ems_max_fraction: 0.05,
        ems_min_tile_points: 2048,
        mask_cell: 0.25,
        hag_bins: 256,
        hag_min: -2.0,
        hag_max: 8.0,
        ..Args::default()
    };
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let mut index = 0usize;
    while index < argv.len() {
        let flag = argv[index].clone();
        let mut value = || -> Result<String, String> {
            index += 1;
            argv.get(index)
                .cloned()
                .ok_or_else(|| format!("missing value for {flag}"))
        };
        match flag.as_str() {
            "--las" => args.las = Some(value()?),
            "--out-dir" => args.out_dir = Some(value()?),
            "--preset" => args.preset = value()?,
            "--stride" => args.stride = parse_usize(&value()?, "--stride")?,
            "--limit" => args.limit = Some(parse_usize(&value()?, "--limit")?),
            "--inject" => args.inject = parse_usize(&value()?, "--inject")?,
            "--seed" => args.seed = value()?.parse().map_err(|_| "bad --seed")?,
            "--eval-classes" => {
                args.eval_classes = value()?
                    .split(',')
                    .map(|part| part.parse::<u8>())
                    .collect::<Result<Vec<u8>, _>>()
                    .map_err(|_| "bad --eval-classes".to_string())?;
            }
            "--ground-cell" => args.ground_cell = parse_f64(&value()?, "--ground-cell")?,
            "--ground-quantile" => {
                args.ground_quantile = parse_f64(&value()?, "--ground-quantile")?
            }
            "--ground-initial-window" => {
                args.ground_initial_window = parse_usize(&value()?, "--ground-initial-window")?
            }
            "--ground-max-window" => {
                args.ground_max_window = parse_usize(&value()?, "--ground-max-window")?
            }
            "--ground-threshold" => {
                args.ground_threshold = parse_f64(&value()?, "--ground-threshold")?
            }
            "--ground-min-cell-points" => {
                args.ground_min_cell_points = parse_usize(&value()?, "--ground-min-cell-points")?
            }
            "--ground-max-low-drop" => {
                args.ground_max_low_drop = parse_f64(&value()?, "--ground-max-low-drop")?
            }
            "--tile-size" => args.tile_size = parse_f64(&value()?, "--tile-size")?,
            "--tile-halo" => args.tile_halo = parse_f64(&value()?, "--tile-halo")?,
            "--ems-bin" => args.ems_bin_size = parse_f64(&value()?, "--ems-bin")?,
            "--ems-gap" => args.ems_gap = parse_f64(&value()?, "--ems-gap")?,
            "--ems-min-points" => args.ems_min_points = parse_usize(&value()?, "--ems-min-points")?,
            "--ems-min-tile-points" => {
                args.ems_min_tile_points = parse_usize(&value()?, "--ems-min-tile-points")?
            }
            "--ems-max-fraction" => {
                args.ems_max_fraction = parse_f64(&value()?, "--ems-max-fraction")?
            }
            "--mask-cell" => args.mask_cell = parse_f64(&value()?, "--mask-cell")?,
            "--hag-bins" => args.hag_bins = parse_usize(&value()?, "--hag-bins")?,
            "--hag-min" => args.hag_min = parse_f64(&value()?, "--hag-min")?,
            "--hag-max" => args.hag_max = parse_f64(&value()?, "--hag-max")?,
            "--raise-box" => args.raise_box = Some(parse_raise_box(&value()?)?),
            "--sor-sigma" => args.sor_sigma = Some(parse_f64(&value()?, "--sor-sigma")?),
            "--ror-radius" => args.ror_radius = Some(parse_f64(&value()?, "--ror-radius")?),
            "--ror-min" => args.ror_min = Some(parse_usize(&value()?, "--ror-min")?),
            "--no-ror" => args.no_ror = true,
            "--help" | "-h" => {
                println!("{}", usage());
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument {other}\n\n{}", usage())),
        }
        index += 1;
    }
    Ok(args)
}

fn parse_usize(value: &str, flag: &str) -> Result<usize, String> {
    value.parse().map_err(|_| format!("bad {flag}: {value}"))
}

fn parse_f64(value: &str, flag: &str) -> Result<f64, String> {
    value.parse().map_err(|_| format!("bad {flag}: {value}"))
}

fn parse_raise_box(value: &str) -> Result<RaiseBoxSpec, String> {
    let parts: Vec<f64> = value
        .split(',')
        .map(|part| part.trim().parse::<f64>())
        .collect::<Result<Vec<f64>, _>>()
        .map_err(|_| "bad --raise-box".to_string())?;
    if parts.len() != 7 {
        return Err("--raise-box needs x0,x1,y0,y1,z0,z1,dz".to_string());
    }
    let min = [parts[0], parts[2], parts[4]];
    let max = [parts[1], parts[3], parts[5]];
    if (0..3).any(|axis| min[axis] > max[axis]) {
        return Err("--raise-box min must be <= max".to_string());
    }
    Ok(RaiseBoxSpec {
        min,
        max,
        dz: parts[6],
    })
}

fn escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

fn usage() -> &'static str {
    "CloudSweeper Day5 pipeline

USAGE:
  day5_pipeline --las <file.las> --out-dir <dir> [options]

CORE:
  --las PATH                 LAS 1.2/1.4 point format 0-3
  --out-dir DIR              metrics, HAG histogram, mask outputs
  --preset NAME              dense_indoor (default) or sparse_aerial
  --stride N                 sample every Nth point (default 1)
  --limit N                  cap sampled points
  --inject N                 append N exact-label flyers (default 0)
  --seed N                   flyer seed (default 64010)
  --eval-classes 7,18        use LAS classification labels

GROUND:
  --ground-cell M            raster cell (default 0.5)
  --ground-quantile Q        per-cell low quantile (default 0.05)
  --ground-initial-window N  first opening radius in cells (default 1)
  --ground-max-window N      largest opening radius in cells (default 32)
  --ground-threshold M       ground mask threshold (default 0.3)
  --ground-min-cell-points N cells below N points are filled (default 32)
  --ground-max-low-drop M    clamp cells M below 5x5 median (default 2.0)

TILE EMS:
  --tile-size M              core tile (default 5.0)
  --tile-halo M              histogram halo (default 1.0)
  --ems-bin M                local bin size (default 0.1)
  --ems-gap M                component gap (default 0.3)
  --ems-min-points N         minimum component points (default 8)
  --ems-max-fraction F       maximum local component fraction (default 0.05)
  --ems-min-tile-points N    fall back to global below N core points (default 2048)

EXPORT:
  --mask-cell M              top-down mask cell (default 0.25)
  --hag-bins N               histogram bins (default 256)
  --hag-min M                focus histogram min (default -2)
  --hag-max M                focus histogram max (default 8)

STRESS:
  --raise-box x0,x1,y0,y1,z0,z1,dz
                             raise an absolute-coordinate box before denoise

DETECTOR OVERRIDES:
  --sor-sigma S --ror-radius M --ror-min N --no-ror"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_histogram(counts: Vec<u64>) -> FocusHistogram {
        FocusHistogram {
            min: 0.0,
            max: 10.0,
            under: 0,
            over: 0,
            counts,
        }
    }

    #[test]
    fn histogram_modes_merge_adjacent_bins_and_skip_tiny_peaks() {
        let mut counts = vec![0u64; 100];
        counts[10] = 500;
        counts[11] = 800;
        counts[20] = 3;
        counts[40] = 300;
        counts[60] = 600;
        counts[61] = 100;
        let modes = select_histogram_modes(&test_histogram(counts), 3);
        assert_eq!(modes, vec![(11, 800), (40, 300), (60, 600)]);
    }

    #[test]
    fn histogram_modes_limit_count() {
        let mut counts = vec![0u64; 100];
        counts[10] = 900;
        counts[40] = 300;
        counts[70] = 600;
        let modes = select_histogram_modes(&test_histogram(counts), 2);
        assert_eq!(modes, vec![(10, 900), (70, 600)]);
    }
}
