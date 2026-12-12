import { AlertTriangle, ScanLine } from "lucide-react";
import { DEFAULT_DEMO_ID, type DemoDataset } from "../lib/datasets";
import { formatNumber } from "../lib/loadCloud";
import { PipelineLog } from "./PipelineLog";

export function LoadingScreen({
  dataset,
  progress,
  stage,
  error,
  onRetry,
  onFallback,
}: {
  dataset: DemoDataset;
  progress: number;
  stage?: string;
  error: string | null;
  onRetry: () => void;
  onFallback?: () => void;
}) {
  const pct = Math.round(progress * 100);
  const canFallback = dataset.id !== DEFAULT_DEMO_ID && !!onFallback;

  return (
    <div className="loading-screen">
      <div className="loading-grid" />
      <div className="loading-content">
        <span className="brand-tile brand-tile-lg"><ScanLine size={26} /></span>
        <span className="loading-kicker">CLOUDSWEEPER · 点云清道夫</span>
        {error ? (
          <>
            <h1>数据集装载失败</h1>
            <p className="loading-error"><AlertTriangle size={15} /> {error}</p>
            <div className="loading-error-actions">
              <button className="btn btn-primary btn-lg" onClick={onRetry}>重试加载</button>
              {canFallback && (
                <button className="btn btn-ghost" onClick={onFallback}>切回 LA 公开演示</button>
              )}
            </div>
            <p className="loading-tip">
              {dataset.featured
                ? "千万级数据首次加载约 10.4 MB；若多次失败，可能是网络中断或设备内存不足，可先切回 LA。"
                : "若多次失败，请检查网络或浏览器内存后重试。"}
            </p>
          </>
        ) : (
          <>
            <h1>{dataset.loadingTitle}</h1>
            <p className="loading-sub">{dataset.loadingSub}</p>
            <PipelineLog
              stage={stage ?? dataset.loadingSub}
              ratio={progress}
              done={pct >= 100}
              firstTag="LOAD"
              firstLabel={dataset.id === DEFAULT_DEMO_ID ? "加载公开演示点云" : "加载脱敏演示点云"}
            />
            <div className="loading-stats">
              <div><span>{dataset.rawLabel}</span><b>{formatNumber(dataset.rawPoints)}</b></div>
              <div><span>网页展示</span><b>{formatNumber(dataset.displayPoints)}</b></div>
              <div><span>数据来源</span><b>{dataset.sourceLabel}</b></div>
            </div>
            {dataset.featured && (
              <div className="loading-chips">
                <span>8 线程 WASM</span>
                <span>坐标已脱敏</span>
                <span>强度 / HAG · 无 RGB</span>
              </div>
            )}
            <p className="loading-tip">{dataset.tip}</p>
          </>
        )}
      </div>
    </div>
  );
}