import { useState } from "react";
import { Activity, ChevronDown, Cpu, Database, MemoryStick, Timer } from "lucide-react";
import type { EvidenceStats } from "../lib/types";
import { formatNumber } from "../lib/loadCloud";

export function ProfilerPanel({
  evidence,
  rawPoints,
  displayCount,
}: {
  evidence: EvidenceStats;
  rawPoints: number;
  displayCount: number;
}) {
  const [open, setOpen] = useState(true);
  const wall = evidence.timings.denoiseWallMs ?? evidence.timings.denoiseMs;
  const pool = evidence.timings.poolSize ?? 1;
  const memory = evidence.memoryPeakMiB.toFixed(1);
  const total = Math.round(evidence.timings.totalMs);

  const segments = [
    { tag: "IDX", label: "索引", value: evidence.timings.indexMs, color: "#38bdf8" },
    { tag: "GND", label: "地面", value: evidence.timings.groundMs, color: "#2dd4bf" },
    { tag: "TILE", label: "分片", value: evidence.timings.prepareMs ?? 0, color: "#a78bfa" },
    { tag: "DEN", label: "去噪", value: wall, color: "#fbbf24" },
    { tag: "FIN", label: "收尾", value: evidence.timings.finishMs, color: "#fb7185" },
  ];

  return (
    <section className={`profiler${open ? " is-open" : ""}`} aria-label="性能战报">
      <button
        type="button"
        className="profiler-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={open ? "收起性能战报" : "展开性能战报"}
      >
        <span className="profiler-glyph"><Activity size={14} /></span>
        <span className="profiler-head-copy">
          <span className="profiler-kicker">PERF · LOCAL WASM</span>
          <span className="profiler-title">性能战报</span>
        </span>
        <span className="profiler-teaser">{wall.toFixed(1)} ms · {pool}W · {memory} MiB</span>
        <ChevronDown className="profiler-chevron" size={14} />
      </button>

      {open && (
        <div className="profiler-body">
          <div className="profiler-metrics">
            <div className="profiler-metric" title="WASM 并发去噪墙钟耗时">
              <Timer size={13} />
              <span>WASM 去噪</span>
              <b>{wall.toFixed(1)}<i>ms</i></b>
            </div>
            <div className="profiler-metric" title="本次初筛实际启动的 Worker 数量">
              <Cpu size={13} />
              <span>并发线程</span>
              <b>{pool}<i>{pool === 1 ? "Worker" : "Workers"}</i></b>
            </div>
            <div className="profiler-metric" title="初筛阶段 WASM 线性内存峰值">
              <MemoryStick size={13} />
              <span>峰值内存</span>
              <b>{memory}<i>MiB</i></b>
            </div>
            <div className="profiler-metric" title="原始点云总数；导出保持全分辨率">
              <Database size={13} />
              <span>点云总数</span>
              <b>{formatNumber(rawPoints)}</b>
            </div>
          </div>

          <div className="profiler-split-head">
            <span>PIPELINE BREAKDOWN</span>
            <b>{total} ms</b>
          </div>
          <div className="profiler-split" aria-hidden="true">
            {segments.map((s) => (
              <span
                key={s.tag}
                style={{ flexGrow: Math.max(s.value, 1), background: s.color }}
                title={`${s.label} ${s.value.toFixed(1)} ms`}
              />
            ))}
          </div>
          <div className="profiler-split-labels">
            {segments.map((s) => (
              <span key={s.tag} title={`${s.label} ${s.value.toFixed(1)} ms`}>
                <i style={{ background: s.color }} />
                {s.tag}
                <b>{Math.round(s.value)}</b>
              </span>
            ))}
          </div>

          <div className="profiler-foot">
            <span>
              {evidence.timings.tileCount ? `${evidence.timings.tileCount} Tiles` : "单 Worker"} · 展示{" "}
              {formatNumber(displayCount)} 点
            </span>
            <span className="profiler-foot-ok">LOCAL</span>
          </div>
        </div>
      )}
    </section>
  );
}