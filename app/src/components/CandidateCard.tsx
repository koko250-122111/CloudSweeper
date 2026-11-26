import type { CSSProperties, KeyboardEvent } from "react";
import { CheckCircle2, Crosshair, Eraser, RotateCcw, Sparkles } from "lucide-react";
import type { CandidateMeta } from "../lib/types";
import { formatNumber } from "../lib/loadCloud";

interface Props {
  meta: CandidateMeta;
  alive: number;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
  onClean: () => void;
  onRestore: () => void;
  onLocate: () => void;
}

export function CandidateCard({ meta, alive, selected, disabled, onSelect, onClean, onRestore, onLocate }: Props) {
  const cleaned = alive === 0;
  const partial = alive > 0 && alive < meta.count;
  const style = { "--accent": meta.color } as CSSProperties;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!cleaned) onSelect();
    }
  };

  return (
    <div
      className={`candidate-card${selected ? " is-selected" : ""}${cleaned ? " is-cleaned" : ""}`}
      style={style}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-disabled={cleaned || disabled}
      onClick={() => { if (!cleaned && !disabled) onSelect(); }}
      onKeyDown={onKeyDown}
    >
      <div className="candidate-top">
        <span className="candidate-dot" />
        <div className="candidate-title">
          <span className="candidate-name">{meta.name}</span>
          <span className="candidate-sub">{meta.subtitle}</span>
        </div>
        <span
          className={`confidence${meta.evidence ? " confidence-evidence" : ""}`}
          title={meta.evidence ? `WASM 证据：${meta.evidence}` : `启发式置信度 ${Math.round(meta.confidence * 100)}%`}
        >
          {meta.evidence ?? `${Math.round(meta.confidence * 100)}%`}
        </span>
      </div>

      <p className="candidate-reason">{meta.reason}</p>

      <div className="candidate-bottom">
        <span className="candidate-count">
          {cleaned ? (
            <>
              <CheckCircle2 size={13} /> 已清理
            </>
          ) : partial ? (
            <>剩余 {formatNumber(alive)} 点</>
          ) : (
            <>{formatNumber(meta.count)} 点</>
          )}
        </span>
        <div className="candidate-actions">
          <button
            className="mini-btn"
            onClick={(e) => { e.stopPropagation(); onLocate(); }}
            disabled={cleaned}
            title="飞到该区域"
          >
            <Crosshair size={13} /> 定位
          </button>
          {cleaned ? (
            <button className="mini-btn mini-btn-restore" onClick={(e) => { e.stopPropagation(); onRestore(); }}>
              <RotateCcw size={13} /> 撤销
            </button>
          ) : (
            <button className="mini-btn mini-btn-danger" onClick={(e) => { e.stopPropagation(); onClean(); }}>
              <Eraser size={13} /> {partial ? "清理剩余" : "清理"}
            </button>
          )}
        </div>
      </div>

      {selected && !cleaned && (
        <span className="candidate-selected-tag">
          <Sparkles size={11} /> 已在三维视图中高亮
        </span>
      )}
    </div>
  );
}