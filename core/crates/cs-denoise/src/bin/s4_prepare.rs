use cs_io::read_las;
use std::fs;
use std::time::Instant;

const USAGE: &str = "\
s4-prepare --las FILE [options]
  --stride N       deterministic sampling stride (default 10)
  --limit N        cap base point count (default 1000000)
  --dust N         dense dust points injected above the cloud (default 4000)
  --seed N
  --out-dir DIR    directory for s4_cloud.bin and s4_meta.json
";

#[derive(Default)]
struct Args {
    las: Option<String>,
    stride: usize,
    limit: Option<usize>,
    dust: usize,
    seed: u64,
    out_dir: Option<String>,
}

fn main() {
    if let Err(error) = run() {
        eprintln!("error: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let args = parse_args()?;
    let path = args.las.clone().ok_or_else(|| USAGE.to_string())?;
    let out_dir = args.out_dir.clone().ok_or_else(|| USAGE.to_string())?;
    let stride = args.stride.max(1);
    let dust_count = args.dust;
    if dust_count == 0 {
        return Err("--dust must be positive".to_string());
    }

    let started = Instant::now();
    let bytes = fs::read(&path).map_err(|error| format!("cannot read {path}: {error}"))?;
    let read_started = Instant::now();
    let cloud = read_las(&bytes).map_err(|error| format!("{path}: {error}"))?;
    let read_ms = read_started.elapsed().as_secs_f64() * 1_000.0;
    drop(bytes);

    let mut sampled: Vec<usize> = (0..cloud.count).step_by(stride).collect();
    let sampled_total = sampled.len();
    if let Some(limit) = args.limit {
        sampled.truncate(limit);
    }
    let base_points = sampled.len();
    let mut positions = Vec::with_capacity((base_points + dust_count) * 3);
    for &index in &sampled {
        positions.extend_from_slice(&cloud.positions[index * 3..index * 3 + 3]);
    }

    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];
    for point in positions.chunks_exact(3) {
        for axis in 0..3 {
            min[axis] = min[axis].min(point[axis]);
            max[axis] = max[axis].max(point[axis]);
        }
    }
    let span_z = (max[2] - min[2]).max(1.0);

    // Keep the dust at least three EMS bins above the main mode.
    let margin = (3.0 * span_z / 64.0 + 0.5).max(1.0);
    let center = [
        0.5 * (min[0] + max[0]),
        0.5 * (min[1] + max[1]),
        max[2] + margin,
    ];
    let dust_half = 0.2f32;
    let mut rng = XorShift64::new(args.seed.max(1));
    for _ in 0..dust_count {
        for coordinate in &center {
            let value = *coordinate as f64 + dust_half as f64 * (2.0 * rng.unit() - 1.0);
            positions.push(value as f32);
        }
    }

    let box_half = 0.25f32;
    let mut bin = Vec::with_capacity(positions.len() * 4);
    for value in &positions {
        bin.extend_from_slice(&value.to_le_bytes());
    }

    fs::create_dir_all(&out_dir).map_err(|error| format!("cannot create {out_dir}: {error}"))?;
    let bin_path = format!("{out_dir}/s4_cloud.bin");
    let meta_path = format!("{out_dir}/s4_meta.json");
    fs::write(&bin_path, &bin).map_err(|error| format!("cannot write {bin_path}: {error}"))?;

    let mut json = String::new();
    json.push_str("{\n");
    let _ = std::fmt::Write::write_fmt(
        &mut json,
        format_args!(
            "  \"source\": \"{}\",\n  \"source_points\": {},\n  \"stride\": {},\n",
            path.replace('\\', "/"),
            cloud.count,
            stride
        ),
    );
    let _ = std::fmt::Write::write_fmt(
        &mut json,
        format_args!(
            "  \"base_points\": {},\n  \"dust_points\": {},\n  \"total_points\": {},\n",
            base_points,
            dust_count,
            positions.len() / 3
        ),
    );
    let _ = std::fmt::Write::write_fmt(
        &mut json,
        format_args!(
            "  \"bounds_min\": [{:.4}, {:.4}, {:.4}],\n  \"bounds_max\": [{:.4}, {:.4}, {:.4}],\n",
            min[0], min[1], min[2], max[0], max[1], max[2]
        ),
    );
    let _ = std::fmt::Write::write_fmt(
        &mut json,
        format_args!(
            "  \"dust_center\": [{:.4}, {:.4}, {:.4}],\n  \"dust_half_extent\": {:.4},\n",
            center[0], center[1], center[2], dust_half
        ),
    );
    let _ = std::fmt::Write::write_fmt(
        &mut json,
        format_args!(
            "  \"box_min\": [{:.4}, {:.4}, {:.4}],\n  \"box_max\": [{:.4}, {:.4}, {:.4}],\n",
            center[0] - box_half,
            center[1] - box_half,
            center[2] - box_half,
            center[0] + box_half,
            center[1] + box_half,
            center[2] + box_half
        ),
    );
    let _ = std::fmt::Write::write_fmt(
        &mut json,
        format_args!(
            "  \"seed\": {},\n  \"seed_label_start_index\": {}\n}}\n",
            args.seed, base_points
        ),
    );
    fs::write(&meta_path, json).map_err(|error| format!("cannot write {meta_path}: {error}"))?;

    println!("file: {path}");
    println!(
        "source: {} points, sampled: {}, dropped by limit: {}, dust: {}",
        cloud.count,
        base_points,
        sampled_total - base_points,
        dust_count
    );
    println!(
        "bounds: [{:.3},{:.3},{:.3}]..[{:.3},{:.3},{:.3}]",
        min[0], min[1], min[2], max[0], max[1], max[2]
    );
    println!(
        "dust center ({:.3},{:.3},{:.3}) half {:.2} m, box +/-{:0.2} m",
        center[0], center[1], center[2], dust_half, box_half
    );
    println!(
        "wrote {bin_path} ({:.1} MB), {meta_path}",
        bin.len() as f64 / (1024.0 * 1024.0)
    );
    println!(
        "timing: read {:.1} ms, total {:.1} ms",
        read_ms,
        started.elapsed().as_secs_f64() * 1_000.0
    );
    Ok(())
}

fn parse_args() -> Result<Args, String> {
    let mut args = Args {
        stride: 10,
        dust: 4_000,
        seed: 0x6401_0000,
        ..Args::default()
    };
    let mut iter = std::env::args().skip(1);
    while let Some(flag) = iter.next() {
        let mut value = || {
            iter.next()
                .ok_or_else(|| format!("missing value for {flag}"))
        };
        match flag.as_str() {
            "--las" => args.las = Some(value()?),
            "--stride" => args.stride = parse_value(&value()?, flag.as_str())?,
            "--limit" => args.limit = Some(parse_value(&value()?, flag.as_str())?),
            "--dust" => args.dust = parse_value(&value()?, flag.as_str())?,
            "--seed" => args.seed = parse_value(&value()?, flag.as_str())?,
            "--out-dir" => args.out_dir = Some(value()?),
            "--help" | "-h" => {
                print!("{USAGE}");
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(args)
}

fn parse_value<T: std::str::FromStr>(value: &str, flag: &str) -> Result<T, String> {
    value
        .parse()
        .map_err(|_| format!("bad value for {flag}: {value}"))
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
        (self.next_u64() >> 11) as f64 * (1.0 / (1u64 << 53) as f64)
    }
}
