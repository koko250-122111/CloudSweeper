/* tslint:disable */
/* eslint-disable */

export class Day6Outputs {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    hist_max(): number;
    hist_min(): number;
    histogram(): Uint32Array;
    take_flags(): Uint8Array;
    take_hag(): Float32Array;
    take_reasons(): Uint8Array;
}

export class Day6Pipeline {
    free(): void;
    [Symbol.dispose](): void;
    below_ground_points(): number;
    build_index(): void;
    denoise(): void;
    ems_flagged(): number;
    ems_flagged_tiles(): number;
    ems_tiles(): number;
    filled_cells(): number;
    /**
     * Moves the compact browser outputs out of WASM; other evidence arrays
     * are dropped before the result is sent to the main thread.
     */
    finish(): Day6Outputs;
    fit_ground(): void;
    flagged(): number;
    ground_height(): number;
    ground_points(): number;
    ground_width(): number;
    max_hag(): number;
    mean_hag(): number;
    min_hag(): number;
    constructor(positions: Float32Array | number[], preset: string);
    occupied_cells(): number;
    point_count(): number;
    rejected_low_cells(): number;
    ror_flagged(): number;
}

export class Day7Coordinator {
    free(): void;
    [Symbol.dispose](): void;
    build_index(): void;
    finish(): Day7Summary;
    fit_ground(): void;
    constructor(positions: Float32Array | number[], preset: string);
    point_count(): number;
    /**
     * Build the physical tile plan and, only when a tile is too sparse to own
     * a local mode, the global EMS evidence needed for exact fallback.
     */
    prepare_tiles(): number;
    tile(ordinal: number): Day7TileTask;
    tile_count(): number;
    uses_global_fallback(): boolean;
}

export class Day7Summary {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    below_ground_points(): number;
    filled_cells(): number;
    ground_height(): number;
    ground_points(): number;
    ground_width(): number;
    hist_max(): number;
    hist_min(): number;
    histogram(): Uint32Array;
    max_hag(): number;
    mean_hag(): number;
    min_hag(): number;
    occupied_cells(): number;
    point_count(): number;
    rejected_low_cells(): number;
    take_hag(): Float32Array;
}

export class Day7TileTask {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    core_count(): number;
    take_core_ids(): Uint32Array;
    take_fallback_flags(): Uint8Array;
    take_fallback_scores(): Float32Array;
    take_hag(): Float32Array;
    take_positions(): Float32Array;
    tile_id(): number;
    tx(): number;
    ty(): number;
}

export class TileDenoiseOutputs {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    core_count(): number;
    ems_flagged(): number;
    ems_flagged_tiles(): number;
    ems_tiles(): number;
    flagged(): number;
    ror_flagged(): number;
    take_flags(): Uint8Array;
    take_reasons(): Uint8Array;
}

export class WasmBoxHits {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    curvatures(): Float32Array;
    indices(): Uint32Array;
    is_empty(): boolean;
    len(): number;
    reasons(): Uint8Array;
    scores(): Float32Array;
}

export class WasmDenoiser {
    free(): void;
    [Symbol.dispose](): void;
    count(): number;
    curvature(): Float32Array;
    ems_flagged(): number;
    flagged(): number;
    flags(): Uint8Array;
    local_z_mads(): Float32Array;
    local_z_medians(): Float32Array;
    mean_distances(): Float32Array;
    neighbor_counts(): Uint32Array;
    constructor(positions: Float32Array | number[], preset: string);
    reasons(): Uint8Array;
    ror_flagged(): number;
    ror_neighbor_counts(): Uint32Array;
    scores(): Float32Array;
    sor_flagged(): number;
    top_noise_in_box(min_x: number, min_y: number, min_z: number, max_x: number, max_y: number, max_z: number, limit: number): WasmBoxHits;
}

export class WasmFeatureChunk {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    count(): number;
    curvature(): Float32Array;
    density(): Float32Array;
    local_z_mads(): Float32Array;
    local_z_medians(): Float32Array;
    mean_distances(): Float32Array;
    neighbor_counts(): Uint32Array;
    normals(): Float32Array;
    start(): number;
    valid(): Uint8Array;
    valid_count(): number;
}

export class WasmFeatureExtractor {
    free(): void;
    [Symbol.dispose](): void;
    core_count(): number;
    constructor(positions: Float32Array | number[], core_count: number, k: number, max_radius: number, density_radius: number, min_neighbors: number);
    process(max_points: number): WasmFeatureChunk;
    remaining(): number;
}

export class WasmGroundResult {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    below_ground_points(): number;
    filled_cells(): number;
    ground_points(): number;
    ground_z(): Float32Array;
    hag(): Float32Array;
    height(): number;
    is_ground(): Uint8Array;
    max_hag(): number;
    mean_hag(): number;
    min_hag(): number;
    occupied_cells(): number;
    width(): number;
}

export class WasmIndex {
    free(): void;
    [Symbol.dispose](): void;
    brute_force_radius_search(x: number, y: number, z: number, radius: number): Uint32Array;
    cell_size(): number;
    count(): number;
    knn_search(x: number, y: number, z: number, k: number, radius: number): Uint32Array;
    constructor(positions: Float32Array | number[], cell_size: number);
    radius_search(x: number, y: number, z: number, radius: number): Uint32Array;
}

/**
 * Pipeline sanity check.
 */
export function add(a: number, b: number): number;

export function cs_browser_memory_bytes(): number;

export function denoise_memory_bytes(): number;

/**
 * Worker-facing one-tile entry point. `positions` and `hag` contain the core
 * prefix followed by halo points; only core flags/reasons are returned.
 */
export function denoise_tile_wasm(positions: Float32Array | number[], hag: Float32Array | number[], core_count: number, preset: string, fallback_flags: Uint8Array | number[], fallback_scores: Float32Array | number[]): TileDenoiseOutputs;

export function fit_ground_wasm(positions: Float32Array | number[]): WasmGroundResult;

/**
 * Interleaves three 21-bit coordinates into a 63-bit Morton code.
 * Inputs above 21 bits are masked; callers must quantize first.
 */
export function morton_encode_21(x: number, y: number, z: number): bigint;

export function wasm_memory_bytes(): number;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_day6outputs_free: (a: number, b: number) => void;
    readonly __wbg_day6pipeline_free: (a: number, b: number) => void;
    readonly __wbg_day7coordinator_free: (a: number, b: number) => void;
    readonly __wbg_day7summary_free: (a: number, b: number) => void;
    readonly __wbg_day7tiletask_free: (a: number, b: number) => void;
    readonly __wbg_tiledenoiseoutputs_free: (a: number, b: number) => void;
    readonly __wbg_wasmboxhits_free: (a: number, b: number) => void;
    readonly __wbg_wasmdenoiser_free: (a: number, b: number) => void;
    readonly __wbg_wasmfeaturechunk_free: (a: number, b: number) => void;
    readonly __wbg_wasmfeatureextractor_free: (a: number, b: number) => void;
    readonly __wbg_wasmgroundresult_free: (a: number, b: number) => void;
    readonly __wbg_wasmindex_free: (a: number, b: number) => void;
    readonly add: (a: number, b: number) => number;
    readonly cs_browser_memory_bytes: () => number;
    readonly day6outputs_hist_max: (a: number) => number;
    readonly day6outputs_hist_min: (a: number) => number;
    readonly day6outputs_histogram: (a: number, b: number) => void;
    readonly day6outputs_take_flags: (a: number, b: number) => void;
    readonly day6outputs_take_hag: (a: number, b: number) => void;
    readonly day6outputs_take_reasons: (a: number, b: number) => void;
    readonly day6pipeline_below_ground_points: (a: number) => number;
    readonly day6pipeline_build_index: (a: number, b: number) => void;
    readonly day6pipeline_denoise: (a: number, b: number) => void;
    readonly day6pipeline_ems_flagged: (a: number) => number;
    readonly day6pipeline_ems_flagged_tiles: (a: number) => number;
    readonly day6pipeline_ems_tiles: (a: number) => number;
    readonly day6pipeline_filled_cells: (a: number) => number;
    readonly day6pipeline_finish: (a: number, b: number) => void;
    readonly day6pipeline_fit_ground: (a: number, b: number) => void;
    readonly day6pipeline_flagged: (a: number) => number;
    readonly day6pipeline_ground_height: (a: number) => number;
    readonly day6pipeline_ground_points: (a: number) => number;
    readonly day6pipeline_ground_width: (a: number) => number;
    readonly day6pipeline_max_hag: (a: number) => number;
    readonly day6pipeline_mean_hag: (a: number) => number;
    readonly day6pipeline_min_hag: (a: number) => number;
    readonly day6pipeline_new: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly day6pipeline_occupied_cells: (a: number) => number;
    readonly day6pipeline_point_count: (a: number) => number;
    readonly day6pipeline_rejected_low_cells: (a: number) => number;
    readonly day6pipeline_ror_flagged: (a: number) => number;
    readonly day7coordinator_build_index: (a: number, b: number) => void;
    readonly day7coordinator_finish: (a: number, b: number) => void;
    readonly day7coordinator_fit_ground: (a: number, b: number) => void;
    readonly day7coordinator_new: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly day7coordinator_point_count: (a: number) => number;
    readonly day7coordinator_prepare_tiles: (a: number, b: number) => void;
    readonly day7coordinator_tile: (a: number, b: number, c: number) => void;
    readonly day7coordinator_tile_count: (a: number) => number;
    readonly day7coordinator_uses_global_fallback: (a: number) => number;
    readonly day7summary_below_ground_points: (a: number) => number;
    readonly day7summary_filled_cells: (a: number) => number;
    readonly day7summary_ground_height: (a: number) => number;
    readonly day7summary_ground_points: (a: number) => number;
    readonly day7summary_ground_width: (a: number) => number;
    readonly day7summary_hist_max: (a: number) => number;
    readonly day7summary_hist_min: (a: number) => number;
    readonly day7summary_histogram: (a: number, b: number) => void;
    readonly day7summary_max_hag: (a: number) => number;
    readonly day7summary_mean_hag: (a: number) => number;
    readonly day7summary_min_hag: (a: number) => number;
    readonly day7summary_occupied_cells: (a: number) => number;
    readonly day7summary_point_count: (a: number) => number;
    readonly day7summary_rejected_low_cells: (a: number) => number;
    readonly day7summary_take_hag: (a: number, b: number) => void;
    readonly day7tiletask_core_count: (a: number) => number;
    readonly day7tiletask_take_core_ids: (a: number, b: number) => void;
    readonly day7tiletask_take_fallback_flags: (a: number, b: number) => void;
    readonly day7tiletask_take_fallback_scores: (a: number, b: number) => void;
    readonly day7tiletask_take_hag: (a: number, b: number) => void;
    readonly day7tiletask_take_positions: (a: number, b: number) => void;
    readonly day7tiletask_tile_id: (a: number) => number;
    readonly day7tiletask_tx: (a: number) => number;
    readonly day7tiletask_ty: (a: number) => number;
    readonly denoise_memory_bytes: () => number;
    readonly denoise_tile_wasm: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => void;
    readonly fit_ground_wasm: (a: number, b: number, c: number) => void;
    readonly morton_encode_21: (a: number, b: number, c: number) => bigint;
    readonly tiledenoiseoutputs_core_count: (a: number) => number;
    readonly tiledenoiseoutputs_ems_flagged: (a: number) => number;
    readonly tiledenoiseoutputs_ems_flagged_tiles: (a: number) => number;
    readonly tiledenoiseoutputs_ems_tiles: (a: number) => number;
    readonly tiledenoiseoutputs_flagged: (a: number) => number;
    readonly tiledenoiseoutputs_ror_flagged: (a: number) => number;
    readonly tiledenoiseoutputs_take_flags: (a: number, b: number) => void;
    readonly tiledenoiseoutputs_take_reasons: (a: number, b: number) => void;
    readonly wasm_memory_bytes: () => number;
    readonly wasmboxhits_curvatures: (a: number, b: number) => void;
    readonly wasmboxhits_indices: (a: number, b: number) => void;
    readonly wasmboxhits_is_empty: (a: number) => number;
    readonly wasmboxhits_len: (a: number) => number;
    readonly wasmboxhits_reasons: (a: number, b: number) => void;
    readonly wasmboxhits_scores: (a: number, b: number) => void;
    readonly wasmdenoiser_count: (a: number) => number;
    readonly wasmdenoiser_curvature: (a: number, b: number) => void;
    readonly wasmdenoiser_ems_flagged: (a: number) => number;
    readonly wasmdenoiser_flagged: (a: number) => number;
    readonly wasmdenoiser_flags: (a: number, b: number) => void;
    readonly wasmdenoiser_local_z_mads: (a: number, b: number) => void;
    readonly wasmdenoiser_local_z_medians: (a: number, b: number) => void;
    readonly wasmdenoiser_mean_distances: (a: number, b: number) => void;
    readonly wasmdenoiser_neighbor_counts: (a: number, b: number) => void;
    readonly wasmdenoiser_new: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasmdenoiser_reasons: (a: number, b: number) => void;
    readonly wasmdenoiser_ror_flagged: (a: number) => number;
    readonly wasmdenoiser_ror_neighbor_counts: (a: number, b: number) => void;
    readonly wasmdenoiser_scores: (a: number, b: number) => void;
    readonly wasmdenoiser_sor_flagged: (a: number) => number;
    readonly wasmdenoiser_top_noise_in_box: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly wasmfeaturechunk_count: (a: number) => number;
    readonly wasmfeaturechunk_curvature: (a: number, b: number) => void;
    readonly wasmfeaturechunk_density: (a: number, b: number) => void;
    readonly wasmfeaturechunk_local_z_mads: (a: number, b: number) => void;
    readonly wasmfeaturechunk_local_z_medians: (a: number, b: number) => void;
    readonly wasmfeaturechunk_mean_distances: (a: number, b: number) => void;
    readonly wasmfeaturechunk_neighbor_counts: (a: number, b: number) => void;
    readonly wasmfeaturechunk_normals: (a: number, b: number) => void;
    readonly wasmfeaturechunk_start: (a: number) => number;
    readonly wasmfeaturechunk_valid: (a: number, b: number) => void;
    readonly wasmfeaturechunk_valid_count: (a: number) => number;
    readonly wasmfeatureextractor_core_count: (a: number) => number;
    readonly wasmfeatureextractor_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly wasmfeatureextractor_process: (a: number, b: number, c: number) => void;
    readonly wasmfeatureextractor_remaining: (a: number) => number;
    readonly wasmgroundresult_below_ground_points: (a: number) => number;
    readonly wasmgroundresult_filled_cells: (a: number) => number;
    readonly wasmgroundresult_ground_points: (a: number) => number;
    readonly wasmgroundresult_ground_z: (a: number, b: number) => void;
    readonly wasmgroundresult_hag: (a: number, b: number) => void;
    readonly wasmgroundresult_height: (a: number) => number;
    readonly wasmgroundresult_is_ground: (a: number, b: number) => void;
    readonly wasmgroundresult_max_hag: (a: number) => number;
    readonly wasmgroundresult_mean_hag: (a: number) => number;
    readonly wasmgroundresult_min_hag: (a: number) => number;
    readonly wasmgroundresult_occupied_cells: (a: number) => number;
    readonly wasmgroundresult_width: (a: number) => number;
    readonly wasmindex_brute_force_radius_search: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly wasmindex_cell_size: (a: number) => number;
    readonly wasmindex_count: (a: number) => number;
    readonly wasmindex_knn_search: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly wasmindex_new: (a: number, b: number, c: number, d: number) => void;
    readonly wasmindex_radius_search: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export2: (a: number) => void;
    readonly __wbindgen_export3: (a: number, b: number) => number;
    readonly __wbindgen_export4: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
