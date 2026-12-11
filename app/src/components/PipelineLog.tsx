const STEPS = [
  { tag: "PARSE", label: "流式解析 LAS / PLY" },
  { tag: "WORKER", label: "初始化 WASM 内核与并发池" },
  { tag: "INDEX", label: "构建空间索引（Morton 排序）" },
  { tag: "GROUND", label: "提取局部地面与逐点 HAG" },
  { tag: "DENOISE", label: "并发执行 ROR / EMS 证据" },
  { tag: "FINISH", label: "汇总证据 · 生成候选" },
];

function stageStep(stage: string): number {
  if (stage.includes("构建三维视图")) return STEPS.length;
  if (stage.includes("生成 HAG 与候选")) return 5;
  if (stage.includes("ROR + EMS 去噪") || stage.includes("规划并发 Tile")) return 4;
  if (stage.includes("拟合局部地面")) return 3;
  if (stage.includes("构建物理索引")) return 2;
  if (stage.includes("启动 WASM")) return 1;
  if (stage.includes("WASM")) return 2;
  return 0;
}

export function PipelineLog({
  stage,
  ratio,
  done,
  firstTag = "PARSE",
  firstLabel = "流式解析 LAS / PLY",
}: {
  stage: string;
  ratio: number;
  done: boolean;
  firstTag?: string;
  firstLabel?: string;
}) {
  const finished = done || stage.includes("构建三维视图");
  const current = finished ? STEPS.length : stageStep(stage);
  const percent = Math.max(2, Math.min(100, Math.round(ratio * 100)));
  const steps = STEPS.map((step, i) =>
    i === 0 ? { tag: firstTag, label: firstLabel } : step,
  );

  return (
    <div className="pipeline-log" aria-live="polite">
      <div className="pipeline-log-head">
        <span className={`pipeline-led${finished ? " is-done" : ""}`} />
        <span className="pipeline-log-title">WASM PIPELINE</span>
        <span className="pipeline-log-state">{finished ? "COMPLETE" : "LOCAL · RUNNING"}</span>
        <span className="pipeline-log-pct">{percent}%</span>
      </div>
      <div className="pipeline-progress">
        <span style={{ width: `${finished ? 100 : percent}%` }} />
      </div>
      <div className="pipeline-log-body">
        {steps.map((step, i) => {
          const isDone =
            current > i ||
            (current === i && /完成/.test(stage) && !(i === 4 && stage.includes("规划并发 Tile")));
          const isActive = !finished && current === i && !isDone;
          const status = isDone ? "done" : isActive ? "active" : "pending";
          return (
            <div
              key={step.tag}
              className={`pipeline-line is-${status}`}
              aria-current={isActive ? "step" : undefined}
            >
              <span className="pipeline-line-no">{String(i + 1).padStart(2, "0")}</span>
              <span className="pipeline-line-tag">[{step.tag}]</span>
              <span className="pipeline-line-text">{step.label}</span>
              <span className="pipeline-line-status">
                {status === "done" ? "OK" : status === "active" ? "RUN" : "··"}
              </span>
            </div>
          );
        })}
      </div>
      <div className="pipeline-cursor-line">
        <span className="pipeline-prompt">&gt;</span>
        <span className="pipeline-current">{stage}</span>
        <span className="pipeline-caret" />
      </div>
    </div>
  );
}