import { useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Box,
  Check,
  Download,
  FileUp,
  Layers,
  Loader2,
  MousePointer2,
  RotateCcw,
  ScanLine,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { formatBytes, PUBLIC_DEMO_DISCLOSURE, type DemoDataset, type DemoId } from "../lib/datasets";
import { formatNumber } from "../lib/loadCloud";
import { PipelineLog } from "./PipelineLog";

function Modal({
  children,
  onClose,
  className = "",
}: {
  children: ReactNode;
  onClose: () => void;
  className?: string;
}) {
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={`modal-card ${className}`} role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}

export function IntroModal({
  currentId,
  datasets,
  onStart,
  onHelp,
  onImport,
}: {
  currentId: DemoId;
  datasets: DemoDataset[];
  onStart: (id: DemoId) => void;
  onHelp: () => void;
  onImport: () => void;
}) {
  const [selectedId, setSelectedId] = useState<DemoId>(currentId);
  const selected = datasets.find((d) => d.id === selectedId) ?? datasets[0];
  const ordered = [...datasets].sort((a, b) => Number(!!b.featured) - Number(!!a.featured));
  const startLabel = selected.featured
    ? "加载千万级实扫数据"
    : selected.id === "slice-50k"
      ? "加载 50K 快速切片"
      : "进入工作台";

  return (
    <Modal onClose={() => onStart(selectedId)} className="intro-modal">
      <button className="modal-x" onClick={() => onStart(selectedId)} aria-label="关闭"><X size={18} /></button>
      <div className="intro-brand">
        <span className="brand-tile brand-tile-lg"><ScanLine size={26} /></span>
        <span className="intro-kicker">CloudSweeper · 点云清道夫</span>
      </div>
      <h1 className="intro-title">
        把点云清理，
        <br />
        <span>从一下午变成几分钟。</span>
      </h1>
      <p className="intro-lead">
        浏览器里直接打开三维扫描。Rust/WASM 多核并发初筛，10M 点从解析到初筛约 3 秒：
        精确 ROR 邻域、EMS 离地异常与逐点 HAG 高度层自动标出。所有候选都只是建议，不会自动删除。
      </p>

      <div className="intro-datasets-head">
        <span>选择演示数据集</span>
        <span className="intro-datasets-hint">默认轻量 LA；评委可直接进入千万级实扫</span>
      </div>
      <div className="intro-datasets">
        {ordered.map((dataset) => {
          const active = dataset.id === selectedId;
          return (
            <button
              key={dataset.id}
              type="button"
              aria-pressed={active}
              className={`dataset-card${dataset.featured ? " dataset-card-featured" : ""}${active ? " is-selected" : ""}`}
              onClick={() => setSelectedId(dataset.id)}
            >
              <span className="dataset-card-head">
                <span className="dataset-card-badge">{dataset.badge}</span>
                <span className="dataset-card-size">{formatBytes(dataset.bytes)}</span>
              </span>
              <strong className="dataset-card-name">{dataset.name}</strong>
              <span className="dataset-card-desc">{dataset.description}</span>
              <span className="dataset-card-stats">
                <b>{formatNumber(dataset.rawPoints)}</b>
                <span>{dataset.rawLabel}</span>
                <i />
                <b>{formatNumber(dataset.displayPoints)}</b>
                <span>展示点</span>
              </span>
              <span className="dataset-card-note">{dataset.note}</span>
              {active && <span className="dataset-card-check"><Check size={11} /> 已选择</span>}
            </button>
          );
        })}
      </div>
      <p className="intro-disclosure">
        <ShieldCheck size={13} /> {PUBLIC_DEMO_DISCLOSURE}
      </p>

      <div className="intro-actions">
        <button className="btn btn-primary btn-lg" onClick={() => onStart(selectedId)}>
          {startLabel} <ArrowRight size={16} />
        </button>
        <button className="btn btn-ghost" onClick={onImport}>
          <FileUp size={15} /> 导入我的 LAS / PLY
        </button>
        <button className="btn btn-ghost" onClick={onHelp}>查看使用说明</button>
      </div>

      <div className="intro-features">
        <div className="intro-feature">
          <span className="feature-icon"><Sparkles size={17} /></span>
          <div>
            <strong>多核智能初筛</strong>
            <p>最多 8 个 Tile Worker 并发；稀疏离群、离地异常、复合证据与 HAG 高度层自动标出。</p>
          </div>
        </div>
        <div className="intro-feature">
          <span className="feature-icon"><MousePointer2 size={17} /></span>
          <div>
            <strong>人工确认</strong>
            <p>一键定位、标记/隐藏、清理和撤销；按逐点 HAG 指定高度，全程不自动删点。</p>
          </div>
        </div>
        <div className="intro-feature">
          <span className="feature-icon"><Download size={17} /></span>
          <div>
            <strong>直接交付</strong>
            <p>浏览器本地导出全分辨率 LAS / PLY，原始点云不上传。</p>
          </div>
        </div>
      </div>
      <p className="modal-copyright">© 2026 CloudSweeper · 2026 Qoder 高校创造力大赛参赛作品</p>
    </Modal>
  );
}

export function HelpModal({
  isImport,
  onImport,
  onRestoreDemo,
  onClose,
}: {
  isImport: boolean;
  onImport: () => void;
  onRestoreDemo?: () => void;
  onClose: () => void;
}) {
  return (
    <Modal onClose={onClose} className="help-modal">
      <button className="modal-x" onClick={onClose} aria-label="关闭"><X size={18} /></button>
      <span className="modal-kicker">HOW IT WORKS</span>
      <h2>三步完成一次干净交付</h2>
      <div className="help-steps">
        <div className="help-step">
          <span className="step-num">01</span>
          <div>
            <strong>审阅智能候选</strong>
            <p>
              {isImport
                ? "导入后由 Rust/WASM 在浏览器内并发初筛：精确 ROR 稀疏邻域、EMS 离地异常、复合证据，以及逐点 HAG 直方图众数给出的高度层（可能是地坪、平台或顶棚）。点“定位”飞过去，点“清理”删除，删除和恢复都能撤销。"
                : "候选卡片会给出区域名称、点数与判定证据：ROR 稀疏、EMS 离地异常、复合证据，以及 HAG 高度层（可能是地坪、平台或顶棚）。点“定位”飞过去，点“清理”删除，删除和恢复都能撤销。"}
              清完一轮可对剩余未归类点重新初筛（Worker 池并发 ROR / EMS），也可以切到“AI 指令”按逐点 HAG 指定高度，或手动框选裁剪。
            </p>
          </div>
        </div>
        <div className="help-step">
          <span className="step-num">02</span>
          <div>
            <strong>手动补充裁剪</strong>
            <p>
              用矩形或多边形框出一个空间，按屏幕投影范围（包含被遮挡点）生效，不限高度和深度。裁剪栏内有「移动 / 裁剪」切换，都用左键：移动模式左键拖动旋转、Shift+左键平移、滚轮缩放；摆好视角后点「裁剪」，再用左键画框，松开后自动回到移动模式继续检查。
              “只清杂点”只删除框内的小团块 / 飞点候选、局部稀疏点和三维碎块，保留顶部与场外主体；也可以整片删除框内或框外。
            </p>
          </div>
        </div>
        <div className="help-step">
          <span className="step-num">03</span>
          <div>
            <strong>导出并检查</strong>
            <p>
              {isImport
                ? "导出时回到原始文件，逐点写出保留的完整分辨率 LAS / PLY，再在 CoPre、CloudCompare 中复核。"
                : "导出当前保留的点为 LAS 1.2 或二进制 PLY，用 CoPre、CloudCompare 等软件复核。"}
            </p>
          </div>
        </div>
      </div>

      <div className="help-note">
        <strong>实现说明</strong>
        <p>
          {isImport
            ? "导入的 LAS / PLY 在浏览器内流式解析，按体素降采样后展示；Rust/WASM 精确核在最多 8 个 Tile Worker 中并发执行 ROR / EMS，逐点 HAG 由自适应格网地面滤波输出（确定性形态学，不依赖 RANSAC 随机采样），原始文件始终留在本机。删除结果通过体素映射回原始点，全分辨率导出时再逐点写出，RGB 原色会随点保留。文字指令由本地规则解析，不调用云端模型，点云不会上传。"
            : "候选由逐点 HAG、精确 ROR 邻域、局部密度与 EMS 规则在浏览器内实时计算（HAG 来自确定性地面滤波，不做随机采样），HAG 高度层来自直方图众数；框内清杂点会在所选空间内重新统计邻域稀疏度和三维连通碎块，只动异常点。文字指令由本地规则解析，不调用云端模型。接口按点云分割模型的输出设计，后续可以无缝替换为训练好的语义去噪模型。公网演示包含 USGS 公开数据及作者私有的 1000 万点实扫数据（坐标已做脱敏偏移，无真实坐标与个人身份信息）。"}
        </p>
      </div>

      <div className="help-data">
        <div>
          <strong>数据</strong>
          <p>支持 LAS 1.0–1.4（含 RGB 真彩）与二进制 PLY；LAZ 请先解压。文件不会上传服务器。</p>
        </div>
        <div className="help-data-actions">
          <button className="btn btn-secondary btn-compact" onClick={onImport}>
            <FileUp size={14} /> 导入 LAS / PLY
          </button>
          {onRestoreDemo && (
            <button className="btn btn-ghost btn-compact" onClick={onRestoreDemo}>
              <RotateCcw size={14} /> 恢复示例扫描
            </button>
          )}
        </div>
      </div>

      <div className="help-shortcuts">
        <span><kbd>⌘/Ctrl</kbd> + <kbd>Z</kbd> 撤销</span>
        <span><kbd>⇧</kbd> + <kbd>⌘/Ctrl</kbd> + <kbd>Z</kbd> 重做</span>
        <span><kbd>Esc</kbd> 取消选择 / 退出裁剪</span>
      </div>

      <button className="btn btn-primary btn-lg" onClick={onClose}>开始清理 <ArrowRight size={16} /></button>
      <p className="modal-copyright">© 2026 CloudSweeper · 2026 Qoder 高校创造力大赛参赛作品</p>
    </Modal>
  );
}

export function ExportModal({
  count,
  displayCount,
  imported,
  hasColor,
  busy,
  progress,
  onExport,
  onCancel,
  onClose,
}: {
  count: number;
  displayCount: number;
  imported: boolean;
  hasColor: boolean;
  busy: "las" | "ply" | null;
  progress: { ratio: number; stage: string } | null;
  onExport: (format: "las" | "ply") => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  const lasSize = (count * (hasColor ? 26 : 20)) / 1e6;
  const plySize = (count * (imported ? (hasColor ? 28 : 25) : hasColor ? 16 : 13)) / 1e6;
  return (
    <Modal onClose={onClose} className="export-modal">
      <button className="modal-x" onClick={onClose} aria-label="关闭" disabled={busy !== null}><X size={18} /></button>
      <span className="modal-kicker">EXPORT</span>
      <h2>导出清理结果</h2>
      <p className="export-lead">
        {imported ? (
          <>
            将保留的 <b>{formatNumber(count)}</b> 个原始点全部导出（展示时为{" "}
            {formatNumber(displayCount)} 点）。坐标单位米，包含强度{hasColor ? "与 RGB 原色" : ""}字段；不做二次降采样。
          </>
        ) : (
          <>
            将保留的 <b>{formatNumber(count)}</b> 个点导出。坐标单位米，包含强度{hasColor ? "与 RGB 原色" : ""}字段；高度颜色只是显示效果，不写入文件。
          </>
        )}
      </p>
      <div className="export-options">
        <button className="export-option" onClick={() => onExport("las")} disabled={busy !== null || count === 0}>
          <span className="export-icon"><Box size={20} /></span>
          <span className="export-name">LAS 1.2</span>
          <span className="export-desc">{imported ? `全分辨率 · 格式 ${hasColor ? 2 : 0} · ${hasColor ? 26 : 20} 字节/点` : `格式 ${hasColor ? 2 : 0} · ${hasColor ? 26 : 20} 字节/点 · 通用点云格式`}</span>
          <span className="export-size">约 {lasSize.toFixed(1)} MB</span>
          {busy === "las" ? <Loader2 className="spin" size={16} /> : <Download size={16} />}
        </button>
        <button className="export-option" onClick={() => onExport("ply")} disabled={busy !== null || count === 0}>
          <span className="export-icon"><Layers size={20} /></span>
          <span className="export-name">PLY · 二进制</span>
          <span className="export-desc">
            {imported
              ? `全分辨率 · double XYZ + 强度${hasColor ? " + RGB" : ""} · ${hasColor ? 28 : 25} 字节/点`
              : `XYZ + 强度${hasColor ? " + RGB" : ""} · ${hasColor ? 16 : 13} 字节/点 · 轻量`}
          </span>
          <span className="export-size">约 {plySize.toFixed(1)} MB</span>
          {busy === "ply" ? <Loader2 className="spin" size={16} /> : <Download size={16} />}
        </button>
      </div>
      {busy && progress && (
        <div className="export-progress">
          <div className="export-progress-head">
            <span>{progress.stage}</span>
            <b>{Math.round(progress.ratio * 100)}%</b>
          </div>
          <div className="export-progress-track">
            <span style={{ width: `${Math.max(2, Math.min(100, progress.ratio * 100))}%` }} />
          </div>
          <div className="export-progress-foot">
            <span>{imported ? "正在逐点重写原始文件，请保持页面打开" : "正在生成文件…"}</span>
            {imported && <button className="btn btn-ghost btn-compact" onClick={onCancel}>取消</button>}
          </div>
        </div>
      )}
      <div className="export-note">
        <ShieldCheck size={13} /> 浏览器本地生成文件，不会上传点云
        {imported ? " · 原文件与导出文件都留在本机" : ""}
      </div>
    </Modal>
  );
}

export interface ImportOverlayState {
  fileName: string;
  ratio: number;
  stage: string;
  error: string | null;
  done: boolean;
}

export function ImportOverlay({
  state,
  onCancel,
  onClose,
  onPickAnother,
}: {
  state: ImportOverlayState;
  onCancel: () => void;
  onClose: () => void;
  onPickAnother: () => void;
}) {
  return (
    <div
      className="modal-backdrop import-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && (state.error || state.done)) onClose();
      }}
    >
      <div className="modal-card import-modal" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <span className="modal-kicker">IMPORT · LOCAL ONLY</span>
        <h2>
          {state.error ? "导入失败" : state.done ? "构建三维视图" : "正在导入点云"}
        </h2>
        <p className="import-file" title={state.fileName}>{state.fileName}</p>

        {state.error ? (
          <>
            <div className="import-error">
              <AlertTriangle size={16} />
              <span>{state.error}</span>
            </div>
            <div className="import-actions">
              <button className="btn btn-secondary" onClick={onPickAnother}>
                <FileUp size={14} /> 选择其他文件
              </button>
              <button className="btn btn-ghost" onClick={onClose}>关闭</button>
            </div>
          </>
        ) : (
          <>
            <PipelineLog stage={state.stage} ratio={state.ratio} done={state.done} />
            <div className="import-note">
              <ShieldCheck size={13} />
              {state.done ? "正在把降采样点云送入显卡…" : "文件只在浏览器内解析，不会上传；可随时取消。"}
            </div>
            <div className="import-actions">
              <button className="btn btn-ghost" onClick={onCancel} disabled={state.done}>
                {state.done ? <><Loader2 className="spin" size={14} /> 请稍候</> : "取消导入"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}