import { AlertTriangle, CheckCircle2, ChevronRight, MapPin, ShieldCheck, WandSparkles, X } from "lucide-react";
import type { CommandPlan, CommandResult } from "../lib/commandParser";
import { formatNumber } from "../lib/loadCloud";

interface CommandPanelProps {
  text: string;
  onText: (v: string) => void;
  onParse: () => void;
  onExample: (v: string) => void;
  plan: CommandPlan | null;
  onLocate: () => void;
  onExecute: () => void;
  onCancel: () => void;
  result: CommandResult | null;
  alive: number;
  busy?: boolean;
}

const EXAMPLES = [
  "清理稀疏离群点",
  "清理离地异常层",
  "清理复合证据",
  "删掉高于地面 4 米",
  "只保留主体",
  "重新初筛",
];

const POINT_KINDS = new Set(["clean", "locate", "keep", "cleanAll", "keepMain", "height"]);

export function CommandPanel({
  text,
  onText,
  onParse,
  onExample,
  plan,
  onLocate,
  onExecute,
  onCancel,
  result,
  alive,
  busy = false,
}: CommandPanelProps) {
  const kind = plan?.action.kind ?? null;
  const isPointAction = kind !== null && POINT_KINDS.has(kind);
  const executeLabel =
    kind === "undo"
      ? "撤销上一步"
      : kind === "reset"
        ? "全部还原"
        : kind === "rescan"
          ? "重新初筛"
          : "执行清理";
  const remaining = plan ? Math.max(plan.currentAlive - plan.count, 0) : 0;

  return (
    <div className="command-panel">
      <div className="command-scroll">
        <div className="command-hero">
          <span className="command-hero-icon"><WandSparkles size={16} /></span>
          <div>
            <strong>用一句话清理</strong>
            <p>支持稀疏离群、离地异常、复合证据、HAG 高度层与高于 / 低于地面 N 米；无法对应证据的指令会明确拦截，不猜测删除。</p>
          </div>
        </div>

        <form
          className="command-input-row"
          onSubmit={(e) => {
            e.preventDefault();
            onParse();
          }}
        >
          <input
            className="command-input"
            value={text}
            onChange={(e) => onText(e.target.value)}
            placeholder="例如：删掉高于地面 4 米的点"
            aria-label="清理指令"
            disabled={busy}
          />
          <button
            type="submit"
            className="command-send"
            disabled={!text.trim() || busy}
            title="生成清理方案"
            aria-label="生成清理方案"
          >
            <ChevronRight size={17} />
          </button>
        </form>

        <div className="command-examples" aria-label="指令示例">
          {EXAMPLES.map((example) => (
            <button
              key={example}
              type="button"
              className="command-example"
              onClick={() => onExample(example)}
              disabled={busy}
            >
              {example}
            </button>
          ))}
        </div>

        {plan && (
          <div className={`command-plan${plan.canExecute || kind === "locate" ? "" : " is-blocked"}`}>
            <div className="command-plan-head">
              <span className="command-plan-badge">{kind === "unknown" ? "提示" : "方案"}</span>
              <strong>{plan.label}</strong>
            </div>
            <p className="command-plan-detail">{plan.detail}</p>

            {kind === "locate" ? (
              <div className="command-count">
                <span>将高亮</span>
                <b>{formatNumber(plan.count)}</b>
                <span>点 · 不删除任何点</span>
              </div>
            ) : isPointAction ? (
              <div className="command-count">
                <span>处理</span>
                <b>{formatNumber(plan.count)}</b>
                <span>点 · 处理后保留 {formatNumber(remaining)} 点</span>
              </div>
            ) : kind !== "unknown" && kind !== null ? (
              <div className="command-count">
                <span>当前保留</span>
                <b>{formatNumber(alive)}</b>
                <span>点</span>
              </div>
            ) : null}

            {plan.warning && (
              <p className="command-warning">
                <AlertTriangle size={12} /> {plan.warning}
              </p>
            )}

            <div className="command-plan-actions">
              {isPointAction && plan.count > 0 && kind !== "locate" && (
                <button type="button" className="btn btn-ghost" onClick={onLocate} disabled={busy}>
                  <MapPin size={14} /> 定位预览
                </button>
              )}
              {kind === "locate" && plan.count > 0 && (
                <button type="button" className="btn btn-primary" onClick={onLocate} disabled={busy}>
                  <MapPin size={14} /> 定位并高亮
                </button>
              )}
              {kind !== null && kind !== "locate" && kind !== "unknown" && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={onExecute}
                  disabled={!plan.canExecute || busy}
                >
                  {executeLabel}
                </button>
              )}
              <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
                <X size={14} /> 取消
              </button>
            </div>
          </div>
        )}

        {result && (
          <div className="command-result">
            <CheckCircle2 size={16} />
            <div>
              <strong>{result.label}</strong>
              <span>已处理 {formatNumber(result.count)} 点，可在顶部撤销或说“撤销”。</span>
            </div>
          </div>
        )}

        <p className="command-foot">
          <ShieldCheck size={12} /> 指令只在浏览器本地执行 · 不上传点云 · 大比例操作会二次确认
        </p>
      </div>
    </div>
  );
}