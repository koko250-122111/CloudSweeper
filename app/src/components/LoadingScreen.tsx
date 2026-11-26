import { AlertTriangle, ScanLine } from "lucide-react";
import { PipelineLog } from "./PipelineLog";

export function LoadingScreen({
  progress,
  stage,
  error,
  onRetry,
}: {
  progress: number;
  stage?: string;
  error: string | null;
  onRetry: () => void;
}) {
  const pct = Math.round(progress * 100);
  return (
    <div className="loading-screen">
      <div className="loading-grid" />
      <div className="loading-content">
        <span className="brand-tile brand-tile-lg"><ScanLine size={26} /></span>
        <span className="loading-kicker">CLOUDSWEEPER · 点云清道夫</span>
        {error ? (
          <>
            <h1>点云装载失败</h1>
            <p className="loading-error"><AlertTriangle size={15} /> {error}</p>
            <button className="btn btn-primary btn-lg" onClick={onRetry}>重新加载</button>
          </>
        ) : (
          <>
            <h1>正在装载场地点云</h1>
            <p className="loading-sub">读取二进制点云 · WASM 精确初筛 · 浏览器本地处理</p>
            <PipelineLog stage={stage ?? "读取公开演示数据"} ratio={progress} done={pct >= 100} />
            <div className="loading-stats">
              <div><span>原始点云</span><b>126,971</b></div>
              <div><span>网页展示</span><b>29,925</b></div>
              <div><span>数据来源</span><b>LA Downtown 公开数据</b></div>
            </div>
            <p className="loading-tip">首次加载稍慢，之后会使用浏览器缓存。</p>
          </>
        )}
      </div>
    </div>
  );
}