use cs_denoise::{
    config_for_preset, denoise, top_noise_in_box, DenoiseConfig, DenoiseResult, SorMode,
    REASON_EMS, REASON_ROR, REASON_SOR,
};
use cs_io::read_las;
use std::fmt::Write as _;
use std::fs;
use std::time::Instant;

#[derive(Default)]
struct Args {
    las: Option<String>,
    preset: String,
    stride: usize,
    limit: Option<usize>,
    inject: usize,
    seed: u64,
    feature_radius: Option<f64>,
    feature_k: Option<usize>,
    eval_classes: Vec<u8>,
    out: Option<String>,
    sor_sigma: Option<f64>,
    ror_radius: Option<f64>,
    ror_min: Option<usize>,
    classic_sor: bool,
    no_sor: bool,
    no_ror: bool,
    enable_ems: bool,
    with_sor: bool,
    full_features: bool,
    box_query: Option<([f32; 3], [f32; 3], usize)>,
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
    let started = Instant::now();
    let bytes = fs::read(&path).map_err(|error| format!("cannot read {path}: {error}"))?;
    let read_started = Instant::now();
    let cloud = read_las(&bytes).map_err(|error| format!("{path}: {error}"))?;
    let read_ms = read_started.elapsed().as_secs_f64() * 1_000.0;
    drop(bytes);

    let stride = args.stride.max(1);
    let mut sampled: Vec<usize> = (0..cloud.count).step_by(stride).collect();
    if let Some(limit) = args.limit {
        sampled.truncate(limit);
    }
    let mut positions = Vec::with_capacity(sampled.len() * 3);
    let mut labels = Vec::with_capacity(sampled.len());
    let eval_classes = args.eval_classes.clone();
    for &index in &sampled {
        positions.extend_from_slice(&cloud.positions[index * 3..index * 3 + 3]);
        labels.push(if eval_classes.contains(&cloud.classifications[index]) {
            1u8
        } else {
            0u8
        });
    }

    if args.inject > 0 {
        if !eval_classes.is_empty() {
            return Err("--inject and --eval-classes are mutually exclusive".to_string());
        }
        inject_flyers(&mut positions, &mut labels, args.inject, args.seed);
    }

    let mut config = config_for_preset(&args.preset).map_err(|error| error.to_string())?;
    apply_overrides(&mut config, &args);
    config.validate().map_err(|error| error.to_string())?;

    let denoise_started = Instant::now();
    let result = denoise(&positions, &config).map_err(|error| error.to_string())?;
    let denoise_ms = denoise_started.elapsed().as_secs_f64() * 1_000.0;

    let total_labels = labels.iter().filter(|label| **label != 0).count();
    let mut report = String::new();
    let _ = writeln!(report, "file: {path}");
    let _ = writeln!(
        report,
        "source: {} points, sampled: {}, stride: {}, labels: {}",
        cloud.count,
        positions.len() / 3,
        stride,
        total_labels
    );
    let _ = writeln!(
        report,
        "preset: {}  features=k{}/r{}m  sor={:?}/{} ({}), ror={}m/{} ({}), ems={} ({})",
        args.preset,
        config.feature.k,
        config.feature.max_radius,
        config.sor.mode,
        config.sor.sigma,
        if config.sor.enabled { "on" } else { "evidence" },
        config.ror.radius,
        config.ror.min_neighbors,
        if config.ror.enabled { "on" } else { "evidence" },
        config.ems.enabled,
        if config.ems.enabled { "on" } else { "evidence" }
    );
    let _ = writeln!(
        report,
        "timing: read {:.1} ms, denoise {:.1} ms, total {:.1} ms",
        read_ms,
        denoise_ms,
        started.elapsed().as_secs_f64() * 1_000.0
    );
    let _ = writeln!(
        report,
        "features: invalid {} / {} computed, sor center {:.6}, spread {:.6}",
        result.stats.invalid_features,
        result.stats.feature_points,
        result.stats.sor_center,
        result.stats.sor_spread
    );
    let _ = writeln!(
        report,
        "detectors: sor {}, ror {}, ems {}, final {}",
        result.stats.sor_flagged,
        result.stats.ror_flagged,
        result.stats.ems_flagged,
        result.stats.flagged
    );

    if !eval_classes.is_empty() {
        for class in &eval_classes {
            let mut total = 0usize;
            let mut flagged = 0usize;
            for (index, &source_index) in sampled.iter().enumerate() {
                if cloud.classifications[source_index] == *class {
                    total += 1;
                    flagged += usize::from(result.flags[index] != 0);
                }
            }
            let _ = writeln!(report, "class {class}: flagged {flagged}/{total}");
        }
    }

    let masks: [(&str, u8); 7] = [
        ("SOR", REASON_SOR),
        ("ROR", REASON_ROR),
        ("EMS", REASON_EMS),
        ("SOR+ROR", REASON_SOR | REASON_ROR),
        ("SOR+EMS", REASON_SOR | REASON_EMS),
        ("ROR+EMS", REASON_ROR | REASON_EMS),
        ("ALL", REASON_SOR | REASON_ROR | REASON_EMS),
    ];
    let _ = writeln!(report, "\nablation (exact labels):");
    let _ = writeln!(
        report,
        "{:<10} {:>8} {:>8} {:>8} {:>10} {:>10} {:>8}",
        "detector", "flagged", "TP", "FP", "precision", "recall", "F1"
    );
    let mut entries = Vec::new();
    for (name, mask) in masks {
        let metrics = evaluate(&result, &labels, mask);
        let _ = writeln!(
            report,
            "{:<10} {:>8} {:>8} {:>8} {:>9.2}% {:>9.2}% {:>8.4}",
            name,
            metrics.flagged,
            metrics.tp,
            metrics.fp,
            metrics.precision * 100.0,
            metrics.recall * 100.0,
            metrics.f1
        );
        entries.push((name.to_string(), metrics));
    }
    let final_metrics = evaluate_flags(&result.flags, &labels);
    let _ = writeln!(
        report,
        "{:<10} {:>8} {:>8} {:>8} {:>9.2}% {:>9.2}% {:>8.4}",
        "FINAL",
        final_metrics.flagged,
        final_metrics.tp,
        final_metrics.fp,
        final_metrics.precision * 100.0,
        final_metrics.recall * 100.0,
        final_metrics.f1
    );
    let _ = writeln!(
        report,
        "final flag fraction {:.4}%, FP fraction {:.4}%",
        final_metrics.flag_fraction * 100.0,
        final_metrics.false_positive_fraction * 100.0
    );

    if let Some((min, max, limit)) = args.box_query {
        let hits = top_noise_in_box(&positions, &result, min, max, limit);
        let _ = writeln!(
            report,
            "\nbox [{}, {}, {}]..[{}, {}, {}] top {}:",
            min[0],
            min[1],
            min[2],
            max[0],
            max[1],
            max[2],
            hits.len()
        );
        for hit in hits.iter().take(10) {
            let base = hit.index * 3;
            let _ = writeln!(
                report,
                "  #{} xyz=({:.3},{:.3},{:.3}) curvature={:.5} score={:.1} reasons=0x{:02x}",
                hit.index,
                positions[base],
                positions[base + 1],
                positions[base + 2],
                hit.curvature,
                hit.score,
                hit.reasons
            );
        }
    }

    print!("{report}");
    if let Some(ref path) = args.out {
        let json = build_json(
            path,
            &args,
            cloud.count,
            positions.len() / 3,
            read_ms,
            denoise_ms,
            started.elapsed().as_secs_f64() * 1_000.0,
            &result,
            &entries,
            &final_metrics,
        );
        fs::write(path, json).map_err(|error| format!("cannot write {path}: {error}"))?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Default)]
struct Metrics {
    flagged: usize,
    tp: usize,
    fp: usize,
    fn_: usize,
    precision: f64,
    recall: f64,
    f1: f64,
    flag_fraction: f64,
    false_positive_fraction: f64,
}

fn evaluate(result: &DenoiseResult, labels: &[u8], mask: u8) -> Metrics {
    let mut flags = vec![0u8; labels.len()];
    for (index, flag) in flags.iter_mut().enumerate() {
        *flag = u8::from(result.reasons[index] & mask != 0);
    }
    evaluate_flags(&flags, labels)
}

fn evaluate_flags(flags: &[u8], labels: &[u8]) -> Metrics {
    let mut metrics = Metrics::default();
    let mut negatives = 0usize;
    for (index, label) in labels.iter().enumerate() {
        let flagged = flags[index] != 0;
        metrics.flagged += usize::from(flagged);
        if *label != 0 {
            if flagged {
                metrics.tp += 1;
            } else {
                metrics.fn_ += 1;
            }
        } else {
            negatives += 1;
            if flagged {
                metrics.fp += 1;
            }
        }
    }
    let positives = metrics.tp + metrics.fn_;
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
    metrics.flag_fraction = metrics.flagged as f64 / flags.len().max(1) as f64;
    metrics.false_positive_fraction = metrics.fp as f64 / negatives.max(1) as f64;
    metrics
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
    let existing = labels.len();
    labels.resize(existing + count, 1);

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

fn apply_overrides(config: &mut DenoiseConfig, args: &Args) {
    if let Some(sigma) = args.sor_sigma {
        config.sor.sigma = sigma;
    }
    if let Some(radius) = args.ror_radius {
        config.ror.radius = radius;
    }
    if let Some(min) = args.ror_min {
        config.ror.min_neighbors = min;
    }
    if args.classic_sor {
        config.sor.mode = SorMode::Classic;
    }
    if args.no_sor {
        config.sor.enabled = false;
    }
    if args.no_ror {
        config.ror.enabled = false;
    }
    if args.enable_ems {
        config.ems.enabled = true;
    }
    if args.with_sor {
        config.sor.enabled = true;
    }
    if args.full_features {
        config.full_features = true;
    }
    if let Some(radius) = args.feature_radius {
        config.feature.max_radius = radius;
        config.feature.density_radius = radius;
    }
    if let Some(k) = args.feature_k {
        config.feature.k = k;
        config.feature.min_neighbors = config.feature.min_neighbors.min(k);
    }
}

fn parse_args() -> Result<Args, String> {
    let mut args = Args {
        preset: "sparse_aerial".to_string(),
        stride: 1,
        seed: 0x9a01_d0c0,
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
            "--preset" => args.preset = value()?,
            "--stride" => args.stride = parse_usize(&value()?, flag.as_str())?,
            "--limit" => args.limit = Some(parse_usize(&value()?, flag.as_str())?),
            "--inject" => args.inject = parse_usize(&value()?, flag.as_str())?,
            "--feature-radius" => {
                args.feature_radius = Some(
                    value()?
                        .parse()
                        .map_err(|_| "bad --feature-radius".to_string())?,
                )
            }
            "--feature-k" => args.feature_k = Some(parse_usize(&value()?, flag.as_str())?),
            "--seed" => args.seed = value()?.parse().map_err(|_| "bad --seed".to_string())?,
            "--eval-classes" => {
                args.eval_classes = value()?
                    .split(',')
                    .filter(|part| !part.is_empty())
                    .map(|part| {
                        part.parse::<u8>()
                            .map_err(|_| "bad --eval-classes".to_string())
                    })
                    .collect::<Result<Vec<_>, _>>()?;
            }
            "--out" => args.out = Some(value()?),
            "--sor-sigma" => {
                args.sor_sigma = Some(
                    value()?
                        .parse()
                        .map_err(|_| "bad --sor-sigma".to_string())?,
                )
            }
            "--ror-radius" => {
                args.ror_radius = Some(
                    value()?
                        .parse()
                        .map_err(|_| "bad --ror-radius".to_string())?,
                )
            }
            "--ror-min" => args.ror_min = Some(parse_usize(&value()?, flag.as_str())?),
            "--classic-sor" => args.classic_sor = true,
            "--no-sor" => args.no_sor = true,
            "--no-ror" => args.no_ror = true,
            "--enable-ems" => args.enable_ems = true,
            "--with-sor" => args.with_sor = true,
            "--full-features" => args.full_features = true,
            "--box" => {
                let parts: Vec<f32> = value()?
                    .split(',')
                    .map(|part| part.parse::<f32>().map_err(|_| "bad --box".to_string()))
                    .collect::<Result<Vec<_>, _>>()?;
                if parts.len() != 6 {
                    return Err("--box needs 6 comma-separated values".to_string());
                }
                args.box_query = Some((
                    [parts[0], parts[1], parts[2]],
                    [parts[3], parts[4], parts[5]],
                    100,
                ));
            }
            "--top" => {
                let limit = parse_usize(&value()?, flag.as_str())?;
                match &mut args.box_query {
                    Some((_, _, current)) => *current = limit,
                    None => return Err("--top requires --box".to_string()),
                }
            }
            "--help" | "-h" => {
                print!("{USAGE}");
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(args)
}

fn parse_usize(value: &str, flag: &str) -> Result<usize, String> {
    value
        .parse()
        .map_err(|_| format!("bad value for {flag}: {value}"))
}

fn usage() -> String {
    USAGE.to_string()
}

const USAGE: &str = "\
day4-eval --las FILE [options]
  --preset sparse_aerial|dense_indoor
  --stride N              deterministic sampling stride
  --limit N               cap the sampled point count
  --feature-radius F      override feature kNN radius
  --feature-k N           override k
  --inject N              append N exact-label flyers
  --seed N
  --eval-classes 7,18     use LAS classifications as labels
  --sor-sigma F           override SOR threshold
  --ror-radius F          override ROR radius (metres)
  --ror-min N             override ROR minimum neighbours
  --classic-sor           use mean/sigma instead of robust log SOR
  --no-sor / --no-ror     exclude a detector from the final flags
  --enable-ems            include EMS in the final flags
  --with-sor              enable SOR and the full feature pass
  --full-features         compute PCA for every point
  --box minx,miny,minz,maxx,maxy,maxz --top 100
  --out metrics.json
";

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

#[allow(clippy::too_many_arguments)]
fn build_json(
    path: &str,
    args: &Args,
    source_points: usize,
    sampled_points: usize,
    read_ms: f64,
    denoise_ms: f64,
    total_ms: f64,
    result: &DenoiseResult,
    entries: &[(String, Metrics)],
    final_metrics: &Metrics,
) -> String {
    let mut json = String::new();
    let _ = writeln!(json, "{{");
    let _ = writeln!(json, "  \"file\": \"{}\",", escape(path));
    let _ = writeln!(json, "  \"preset\": \"{}\",", escape(&args.preset));
    let _ = writeln!(json, "  \"source_points\": {source_points},");
    let _ = writeln!(json, "  \"sampled_points\": {sampled_points},");
    let _ = writeln!(json, "  \"stride\": {},", args.stride.max(1));
    let _ = writeln!(json, "  \"inject\": {},", args.inject);
    let _ = writeln!(json, "  \"read_ms\": {read_ms:.3},");
    let _ = writeln!(json, "  \"denoise_ms\": {denoise_ms:.3},");
    let _ = writeln!(json, "  \"total_ms\": {total_ms:.3},");
    let _ = writeln!(
        json,
        "  \"stats\": {{\"flagged\": {}, \"sor\": {}, \"ror\": {}, \"ems\": {}, \"invalid\": {}}},",
        result.stats.flagged,
        result.stats.sor_flagged,
        result.stats.ror_flagged,
        result.stats.ems_flagged,
        result.stats.invalid_features
    );
    let _ = writeln!(json, "  \"ablation\": {{");
    for (index, (name, metrics)) in entries.iter().enumerate() {
        let comma = if index + 1 == entries.len() { "" } else { "," };
        let _ = writeln!(
            json,
            "    \"{}\": {{\"flagged\": {}, \"tp\": {}, \"fp\": {}, \"precision\": {:.6}, \"recall\": {:.6}, \"f1\": {:.6}}}{comma}",
            escape(name),
            metrics.flagged,
            metrics.tp,
            metrics.fp,
            metrics.precision,
            metrics.recall,
            metrics.f1
        );
    }
    let _ = writeln!(json, "  }},");
    let _ = writeln!(
        json,
        "  \"final\": {{\"flagged\": {}, \"tp\": {}, \"fp\": {}, \"fn\": {}, \"precision\": {:.6}, \"recall\": {:.6}, \"f1\": {:.6}, \"flag_fraction\": {:.6}, \"false_positive_fraction\": {:.6}}}",
        final_metrics.flagged,
        final_metrics.tp,
        final_metrics.fp,
        final_metrics.fn_,
        final_metrics.precision,
        final_metrics.recall,
        final_metrics.f1,
        final_metrics.flag_fraction,
        final_metrics.false_positive_fraction
    );
    let _ = writeln!(json, "}}");
    json
}

fn escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}
