import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  BoxSelect,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Database,
  Download,
  Eraser,
  Eye,
  EyeOff,
  FileUp,
  HelpCircle,
  ListChecks,
  MousePointer2,
  Orbit,
  Pentagon,
  Redo2,
  RotateCcw,
  ScanLine,
  ScanSearch,
  ShieldCheck,
  Sparkles,
  Undo2,
  WandSparkles,
  X,
} from "lucide-react";
import { CandidateCard } from "./components/CandidateCard";
import { CommandPanel } from "./components/CommandPanel";
import { ExportModal, HelpModal, ImportOverlay, IntroModal } from "./components/Modals";
import { LoadingScreen } from "./components/LoadingScreen";
import { ProfilerPanel } from "./components/ProfilerPanel";
import { isFloorCandidate } from "./lib/candidateMeta";
import { parseCommand, type CommandPlan, type CommandResult } from "./lib/commandParser";
import { downloadBlob, exportLas, exportPly, timestampName } from "./lib/exporters";
import { countAliveSourcePoints, exportImportedCloud } from "./lib/exportImport";
import {
  applyEvidence,
  evidencePresetFor,
  runEvidence,
  type EvidencePreset,
  type EvidenceProgress,
  type EvidenceResult,
} from "./lib/evidence";
import {
  DEFAULT_DEMO_ID,
  DEMO_DATASETS,
  datasetFromQuery,
  datasetUrl,
  demoById,
  formatBytes,
  PUBLIC_DEMO_DISCLOSURE,
  type DemoId,
} from "./lib/datasets";
import { importPointCloud } from "./lib/importCloud";
import { formatNumber, loadDemo } from "./lib/loadCloud";
import { PointCloudViewer } from "./lib/PointCloudViewer";
import { rescanAlive } from "./lib/rescan";
import { installBenchHooks, markBench } from "./lib/benchHooks";
import type {
  CandidateMeta,
  CloudData,
  ColorMode,
  CropMode,
  CropState,
  CropViewMode,
  FlagDisplayMode,
  ViewerState,
} from "./lib/types";

interface HistoryOp {
  label: string;
  indices: Uint32Array;
  kind: "delete" | "restore";
}

interface ToastMsg {
  id: number;
  message: string;
  tone: "ok" | "info" | "error";
  undoable: boolean;
}

type ViewKey = "overview" | "inside" | "top" | "under";
type PanelTab = "candidates" | "command";

const EVIDENCE_STAGE_LABEL: Record<EvidenceProgress["stage"], string> = {
  index: "构建物理索引",
  ground: "拟合局部地面",
  prepare: "规划并发 Tile",
  denoise: "ROR + EMS 去噪",
  finish: "生成 HAG 与候选",
};

function evidenceRatio(progress: EvidenceProgress): number {
  const done = progress.state === "done";
  if (progress.stage === "index") return done ? 0.78 : 0.7;
  if (progress.stage === "ground") return done ? 0.85 : 0.78;
  if (progress.stage === "prepare") return done ? 0.88 : 0.85;
  if (progress.stage === "denoise") return done ? 0.98 : 0.9;
  return done ? 0.995 : 0.98;
}

function evidenceStageLabel(progress: EvidenceProgress): string {
  const label = EVIDENCE_STAGE_LABEL[progress.stage];
  if (progress.state === "start") return `WASM · ${label}…`;
  return progress.ms === undefined
    ? `WASM · ${label}完成`
    : `WASM · ${label}完成 · ${Math.round(progress.ms)} ms`;
}

function logEvidence(source: string, preset: EvidencePreset, result: EvidenceResult) {
  if (!import.meta.env.DEV) return;
  const payload = {
    points: result.stats.pointCount,
    flagged: result.stats.flagged,
    ror: result.stats.rorFlagged,
    ems: result.stats.emsFlagged,
    ground: result.stats.groundPoints,
    belowGround: result.stats.belowGroundPoints,
    hag: [result.stats.minHag, result.stats.meanHag, result.stats.maxHag],
    timings: result.timings,
    memoryPeakMiB: result.memoryPeakMiB,
  };
  console.info(`[CloudSweeper] ${source} · ${preset} · ${JSON.stringify(payload)}`);
}

function collectAliveIndices(
  data: CloudData,
  predicate: (x: number, y: number, z: number, index: number) => boolean,
): Uint32Array {
  const alive = data.alive;
  const positions = data.positions;
  let n = 0;
  for (let i = 0; i < data.count; i++) {
    if (!alive[i]) continue;
    if (predicate(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2], i)) n++;
  }
  const out = new Uint32Array(n);
  let j = 0;
  for (let i = 0; i < data.count; i++) {
    if (!alive[i]) continue;
    if (predicate(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2], i)) out[j++] = i;
  }
  return out;
}

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewerRef = useRef<PointCloudViewer | null>(null);
  const dataRef = useRef<CloudData | null>(null);
  const selectedIdRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const importAbortRef = useRef<AbortController | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const initialQueryId = useRef<DemoId | null>(datasetFromQuery()).current;
  const suppressIntroRef = useRef(initialQueryId !== null);
  const datasetMenuRef = useRef<HTMLDivElement>(null);

  const [data, setData] = useState<CloudData | null>(null);
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadStage, setLoadStage] = useState("读取演示数据");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const loadRetryRef = useRef(0);
  const [demoId, setDemoId] = useState<DemoId>(initialQueryId ?? DEFAULT_DEMO_ID);
  const [activeDemoId, setActiveDemoId] = useState<DemoId | null>(null);
  const [datasetMenuOpen, setDatasetMenuOpen] = useState(false);
  const [viewerReady, setViewerReady] = useState(false);
  const [firstFrameSeen, setFirstFrameSeen] = useState(false);
  const [initError, setInitError] = useState<string | null>(null);

  const [viewerState, setViewerState] = useState<ViewerState | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [colorMode, setColorMode] = useState<ColorMode>("height");
  const [flagMode, setFlagMode] = useState<FlagDisplayMode>("off");
  const [ghost, setGhost] = useState(false);
  const [cropMode, setCropMode] = useState<CropMode | null>(null);
  const [cropState, setCropState] = useState<CropState | null>(null);
  const [cropBusy, setCropBusy] = useState(false);
  const [history, setHistory] = useState<HistoryOp[]>([]);
  const [redoStack, setRedoStack] = useState<HistoryOp[]>([]);
  const [toast, setToast] = useState<ToastMsg | null>(null);
  const [introOpen, setIntroOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportBusy, setExportBusy] = useState<"las" | "ply" | null>(null);
  const [exportProgress, setExportProgress] = useState<{ ratio: number; stage: string } | null>(null);
  const [scenePreset, setScenePreset] = useState<ViewKey>("overview");
  const [tourStep, setTourStep] = useState<number | null>(null);
  const [panelTab, setPanelTab] = useState<PanelTab>("candidates");
  const [commandText, setCommandText] = useState("");
  const [commandPlan, setCommandPlan] = useState<CommandPlan | null>(null);
  const [commandResult, setCommandResult] = useState<CommandResult | null>(null);
  const [rescanBusy, setRescanBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const [importState, setImportState] = useState<{
    fileName: string;
    ratio: number;
    stage: string;
    error: string | null;
    done: boolean;
  } | null>(null);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    const dataset = demoById(demoId);
    setLoadError(null);
    setInitError(null);
    setLoadProgress(0);
    setLoadStage(`读取 ${dataset.shortName}`);
    setData(null);
    setViewerState(null);
    setIntroOpen(false);
    setSelectedId(null);
    setHistory([]);
    setRedoStack([]);
    setCropMode(null);
    setCropState(null);
    setCropBusy(false);
    setGhost(false);
    setFlagMode("off");
    setScenePreset("overview");
    setColorMode("height");
    setImportState(null);
    setExportOpen(false);
    setExportProgress(null);
    setTourStep(null);
    setPanelTab("candidates");
    setCommandText("");
    setCommandPlan(null);
    setCommandResult(null);
    setRescanBusy(false);
    setDragActive(false);
    setDatasetMenuOpen(false);
    void (async () => {
      try {
        const d = await loadDemo(
          demoId,
          (ratio, loaded, total) => {
            if (!alive) return;
            setLoadProgress(ratio * 0.7);
            setLoadStage(`读取 ${dataset.shortName} · ${formatBytes(loaded)} / ${formatBytes(total)}`);
          },
          controller.signal,
          loadRetryRef.current,
        );
        if (!alive) return;
        const preset = d.meta.preset ?? evidencePresetFor(d.meta.voxelSize);
        const evidence = await runEvidence(
          d.positions,
          preset,
          (progress) => {
            if (!alive) return;
            setLoadProgress(evidenceRatio(progress));
            setLoadStage(evidenceStageLabel(progress));
          },
          controller.signal,
        );
        if (!alive) return;
        logEvidence(dataset.shortName, preset, evidence);
        applyEvidence(d, evidence, preset);
        setData(d);
        setLoadProgress(1);
        setViewerState({
          aliveTotal: d.count,
          deletedTotal: 0,
          candidateAlive: Object.fromEntries(d.meta.candidates.map((c) => [c.id, c.count])),
        });
        setActiveDemoId(demoId);
        const showIntro = !suppressIntroRef.current;
        suppressIntroRef.current = false;
        setIntroOpen(showIntro);
      } catch (e) {
        if (!alive) return;
        if (e instanceof DOMException && e.name === "AbortError") return;
        setLoadError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      alive = false;
      controller.abort();
    };
  }, [reloadKey, demoId]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!data || !canvas) return;
    setInitError(null);
    try {
      setFirstFrameSeen(false);
      const viewer = new PointCloudViewer(canvas, data, {
        onState: setViewerState,
        onCrop: setCropState,
        onFirstFrame: () => {
          markBench("first-frame");
          setFirstFrameSeen(true);
        },
      });
      viewerRef.current = viewer;
      setViewerReady(true);
      return () => {
        viewer.dispose();
        viewerRef.current = null;
        setViewerReady(false);
      };
    } catch (e) {
      setInitError(e instanceof Error ? e.message : "三维视图初始化失败");
      return;
    }
  }, [data]);

  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  useEffect(() => {
    installBenchHooks(() => ({
      jsHeapBytes:
        (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0,
      wasmBytes: Math.round((dataRef.current?.evidence?.memoryPeakMiB ?? 0) * 1024 * 1024),
      gpuBytes: viewerRef.current?.memoryBytes() ?? 0,
    }));
  }, []);

  useEffect(() => {
    if (viewerReady && data?.evidence && firstFrameSeen) markBench("reviewable");
  }, [viewerReady, data, firstFrameSeen]);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 5200);
    return () => window.clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    if (!datasetMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!datasetMenuRef.current?.contains(event.target as Node)) {
        setDatasetMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [datasetMenuOpen]);

  useEffect(() => {
    if (!viewerReady) return;
    const preferred = data?.meta.defaultColorMode;
    const next: ColorMode =
      preferred === "hag" && !data?.hag
        ? "height"
        : preferred === "rgb" && !data?.colors
          ? "height"
          : preferred ?? (data?.colors ? "rgb" : "height");
    viewerRef.current?.setColorMode(next);
    viewerRef.current?.setFlagMode("off");
    setColorMode(next);
    setFlagMode("off");
  }, [viewerReady, data]);

  const notify = useCallback((message: string, tone: ToastMsg["tone"] = "ok", undoable = false) => {
    setToast({ id: Date.now() + Math.random(), message, tone, undoable });
  }, []);

  useEffect(() => {
    if (!importState?.done || !viewerReady || !data?.importInfo) return;
    setImportState(null);
    notify(
      `已导入 ${data.meta.name} · 展示 ${formatNumber(data.count)} 点（原始 ${formatNumber(data.importInfo.totalPoints)}）`,
      "ok",
    );
  }, [importState?.done, viewerReady, data, notify]);

  const meta = data?.meta ?? null;
  const currentDataset = demoById(demoId);
  const activeDataset = activeDemoId ? demoById(activeDemoId) : null;
  const isImport = meta?.sourceKind === "import";
  const alive = viewerState?.aliveTotal ?? data?.count ?? 0;
  const deleted = viewerState?.deletedTotal ?? 0;
  const total = data?.count ?? 0;
  const fullAliveCount = useMemo(
    () => (data?.importInfo ? countAliveSourcePoints(data) : alive),
    [data, alive],
  );
  const sourceLabel = meta
    ? meta.name.length > 30
      ? `${meta.name.slice(0, 28)}…`
      : meta.name
    : "";
  const percent = total ? (deleted / total) * 100 : 0;
  const candidateAlive = viewerState?.candidateAlive ?? {};
  const candidateAliveTotal = meta
    ? meta.candidates.reduce((s, c) => s + (candidateAlive[c.id] ?? c.count), 0)
    : 0;
  const bulkCleanTotal = meta
    ? meta.candidates
        .filter((c) => !isFloorCandidate(c))
        .reduce((s, c) => s + (candidateAlive[c.id] ?? c.count), 0)
    : 0;
  const pendingCount = meta
    ? meta.candidates.filter((c) => (candidateAlive[c.id] ?? c.count) > 0).length
    : 0;

  const updateDatasetUrl = useCallback((id: DemoId) => {
    window.history.replaceState(null, "", datasetUrl(id));
  }, []);

  const retryLoad = useCallback(() => {
    loadRetryRef.current += 1;
    setReloadKey((k) => k + 1);
  }, []);

  const switchDataset = useCallback(
    (id: DemoId) => {
      if (id === demoId && data && !isImport) {
        setDatasetMenuOpen(false);
        setIntroOpen(false);
        return;
      }
      if (importState || exportBusy) {
        notify("当前有导入或导出任务，完成后再切换数据集", "info");
        return;
      }
      if (data && (isImport || deleted > 0)) {
        const message = isImport
          ? "切换演示数据集会放弃当前导入的点云和清理记录，继续吗？"
          : `当前已清理 ${formatNumber(deleted)} 点，切换数据集会重置清理记录，继续吗？`;
        if (!window.confirm(message)) return;
      }
      importAbortRef.current?.abort();
      importAbortRef.current = null;
      viewerRef.current?.exitCrop();
      setImportState(null);
      setHelpOpen(false);
      setExportOpen(false);
      setIntroOpen(false);
      setDatasetMenuOpen(false);
      setCropMode(null);
      setCropState(null);
      setCropBusy(false);
      setToast(null);
      suppressIntroRef.current = true;
      loadRetryRef.current = 0;
      setDemoId(id);
      updateDatasetUrl(id);
      setReloadKey((k) => k + 1);
    },
    [data, deleted, demoId, exportBusy, importState, isImport, notify, updateDatasetUrl],
  );

  const handleLoadFallback = useCallback(() => {
    suppressIntroRef.current = true;
    setLoadError(null);
    setInitError(null);
    loadRetryRef.current = 0;
    setDemoId(DEFAULT_DEMO_ID);
    updateDatasetUrl(DEFAULT_DEMO_ID);
    setReloadKey((k) => k + 1);
  }, [updateDatasetUrl]);

  const pushOp = useCallback((op: HistoryOp) => {
    setHistory((h) => [op, ...h].slice(0, 12));
    setRedoStack([]);
    setCommandPlan(null);
    setCommandResult(null);
    viewerRef.current?.clearPreview();
  }, []);

  const syncSelectionAfterMutation = useCallback(() => {
    const viewer = viewerRef.current;
    const sel = selectedIdRef.current;
    if (!viewer || sel === null) return;
    const st = viewer.getStats();
    if ((st.candidateAlive[sel] ?? 0) === 0) {
      viewer.selectCandidate(null, false);
      setSelectedId(null);
    }
  }, []);

  const handleSelect = useCallback(
    (id: number) => {
      const viewer = viewerRef.current;
      if (!viewer) return;
      const st = viewer.getStats();
      if ((st.candidateAlive[id] ?? 0) === 0) {
        notify("这个区域已经清理完了，可以在卡片上撤销", "info");
        return;
      }
      if (selectedIdRef.current === id) {
        viewer.selectCandidate(null, false);
        setSelectedId(null);
        return;
      }
      viewer.selectCandidate(id, true);
      setSelectedId(id);
    },
    [notify],
  );

  const handleLocate = useCallback((id: number) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const st = viewer.getStats();
    if ((st.candidateAlive[id] ?? 0) === 0) {
      notify("这个区域已经清理完了，可以在卡片上撤销", "info");
      return;
    }
    viewer.selectCandidate(id, true);
    setSelectedId(id);
  }, [notify]);

  const tourTotal = (meta?.candidates.length ?? 0) + 2;

  const endTour = useCallback(() => {
    setTourStep(null);
    viewerRef.current?.selectCandidate(null, false);
    setSelectedId(null);
  }, []);

  const goTourStep = useCallback(
    (step: number) => {
      const viewer = viewerRef.current;
      const cands = meta?.candidates ?? [];
      if (!viewer) return;
      if (step < 0 || step >= cands.length + 2) {
        endTour();
        return;
      }
      setTourStep(step);
      if (step === 0 || step === cands.length + 1) {
        viewer.selectCandidate(null, false);
        viewer.setOverview(true);
        setSelectedId(null);
        return;
      }
      const c = cands[step - 1];
      const st = viewer.getStats();
      if ((st.candidateAlive[c.id] ?? 0) > 0) {
        viewer.selectCandidate(c.id, true);
        setSelectedId(c.id);
      } else {
        viewer.selectCandidate(null, false);
        setSelectedId(null);
      }
    },
    [meta, endTour],
  );

  const startTour = () => {
    if (!meta) return;
    setHelpOpen(false);
    setExportOpen(false);
    setIntroOpen(false);
    setPanelTab("candidates");
    setCommandPlan(null);
    setCommandResult(null);
    viewerRef.current?.clearPreview();
    goTourStep(0);
  };

  const tourContent = useMemo(() => {
    if (tourStep === null || !meta) return null;
    const cands = meta.candidates;
    if (tourStep === 0) {
      return {
        title: "先看全局，再逐区确认",
        body: isImport
          ? `浏览器已在本地分析了 ${formatNumber(data?.importInfo?.totalPoints ?? 0)} 个原始点，并按高度、连通性与密度给出通用候选。下面依次定位确认。`
          : activeDataset?.featured
            ? "当前是作者私有的 1000 万点实扫数据脱敏演示：坐标已做偏移，无 RGB，仅保留强度与相对高程。候选列表全部由本地规则实时算出。下面依次定位确认。"
            : activeDataset?.id === "slice-50k"
              ? "当前是 D0 局部切片，用于快速验证交互与着色；候选列表由本地规则实时算出，不代表完整场地。下面依次定位确认。"
              : "样例是公开的 LA Downtown 城市点云，候选列表全部由本地规则实时算出，没有人工标注。下面依次定位确认。",
        note: null as string | null,
      };
    }
    if (tourStep <= cands.length) {
      const c = cands[tourStep - 1];
      return {
        title: c.name,
        body: c.subtitle ? `${c.subtitle}。${c.reason}` : c.reason,
        note: `剩余 ${formatNumber(candidateAlive[c.id] ?? c.count)} 点 · 占展示点 ${((c.count / Math.max(total, 1)) * 100).toFixed(1)}%`,
      };
    }
    return {
      title: "确认后导出完整分辨率",
      body: isImport
        ? "清理结果只记录在体素白名单里，原始文件不会改动。导出时回到原始 LAS / PLY 逐点重写，强度与 RGB 原色一并保留；所有处理都在本机浏览器完成。"
        : "导出时按当前保留点生成 LAS / PLY，坐标单位米并保留强度；所有处理都在本机浏览器完成，点云不会上传。",
      note: null as string | null,
    };
  }, [tourStep, meta, isImport, data, candidateAlive, total, activeDataset]);

  const applyDelete = useCallback(
    (indices: Uint32Array, label: string) => {
      const viewer = viewerRef.current;
      if (!viewer || indices.length === 0) return false;
      const aliveNow = viewer.getStats().aliveTotal;
      if (aliveNow > 0 && indices.length > aliveNow * 0.35 && indices.length > 100_000) {
        const pct = Math.round((indices.length / aliveNow) * 100);
        if (
          !window.confirm(
            `这次将清理 ${formatNumber(indices.length)} 点，约占当前可见点的 ${pct}%，可能包含主体结构。\n\n建议先「定位」确认范围。仍要继续吗？`,
          )
        ) {
          return false;
        }
      }
      const changed = viewer.setDeleted(indices, true);
      if (!changed) return false;
      pushOp({ label, indices, kind: "delete" });
      syncSelectionAfterMutation();
      notify(`${label} · 已清理 ${formatNumber(changed)} 点`, "ok", true);
      return true;
    },
    [notify, pushOp, syncSelectionAfterMutation],
  );

  const handleCleanCandidate = (c: CandidateMeta) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const indices = viewer.getAliveCandidateIndices([c.id]);
    if (!indices.length) {
      notify("没有剩余可清理的点", "info");
      return;
    }
    applyDelete(indices, `清理「${c.name}」`);
  };

  const handleCleanAll = () => {
    const viewer = viewerRef.current;
    if (!viewer || !meta) return;
    const indices = viewer.getAliveCandidateIndices(
      meta.candidates.filter((c) => !isFloorCandidate(c)).map((c) => c.id),
    );
    if (!indices.length) {
      notify("候选区域已经全部处理完", "info");
      return;
    }
    applyDelete(indices, "按建议清理全部候选");
  };

  const handleRescan = useCallback(async () => {
    const viewer = viewerRef.current;
    if (!viewer || !data || !meta || rescanBusy) return;
    setRescanBusy(true);
    viewer.selectCandidate(null, false);
    viewer.clearPreview();
    setSelectedId(null);
    setCommandPlan(null);
    setCommandResult(null);
    notify("正在对剩余未归类点重跑 WASM 初筛…", "info");
    const started = performance.now();
    try {
      const outcome = await rescanAlive(data, evidencePresetFor(meta.voxelSize));
      viewer.refreshCandidates();
      const elapsed = Math.round(performance.now() - started);
      if (import.meta.env.DEV) {
        console.info(
          `[CloudSweeper] rescan · scanned ${outcome.scanned} · skipped ${outcome.skipped} · flagged ${outcome.flagged} · candidates ${outcome.candidates.length} · ${elapsed} ms`,
        );
      }
      if (!outcome.candidates.length) {
        notify(
          `重新初筛完成 · 扫描 ${formatNumber(outcome.scanned)} 个剩余点，没有发现新候选 · ${elapsed} ms`,
          "info",
        );
      } else {
        notify(
          `重新初筛完成 · 新增 ${outcome.candidates.length} 个候选 / ${formatNumber(outcome.flagged)} 点 · ${elapsed} ms`,
          "ok",
        );
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      notify(e instanceof Error ? e.message : "重新初筛失败", "error");
    } finally {
      setRescanBusy(false);
    }
  }, [data, meta, notify, rescanBusy]);

  const handleRestoreCandidate = (c: CandidateMeta) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const indices = viewer.getDeletedCandidateIndices(c.id);
    if (!indices.length) {
      notify("这个候选没有已删除的点", "info");
      return;
    }
    viewer.setDeleted(indices, false);
    pushOp({ label: `恢复「${c.name}」`, indices, kind: "restore" });
    notify(`已恢复「${c.name}」· ${formatNumber(indices.length)} 点`, "ok", true);
  };

  const handleResetAll = () => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const indices = viewer.getDeletedIndices();
    if (!indices.length) {
      notify("当前没有已删除的点", "info");
      return;
    }
    viewer.setDeleted(indices, false);
    pushOp({ label: "全部还原", indices, kind: "restore" });
    viewer.selectCandidate(null, false);
    setSelectedId(null);
    notify(`已还原全部 · ${formatNumber(indices.length)} 点`, "ok", true);
  };

  const handleUndo = useCallback(() => {
    if (!history.length) return;
    const viewer = viewerRef.current;
    if (!viewer) return;
    const op = history[0];
    viewer.setDeleted(op.indices, op.kind === "restore");
    setHistory((h) => h.slice(1));
    setRedoStack((r) => [op, ...r].slice(0, 12));
    syncSelectionAfterMutation();
    notify(`已撤销 · ${op.label}`, "info");
  }, [history, notify, syncSelectionAfterMutation]);

  const handleRedo = useCallback(() => {
    if (!redoStack.length) return;
    const viewer = viewerRef.current;
    if (!viewer) return;
    const op = redoStack[0];
    viewer.setDeleted(op.indices, op.kind === "delete");
    setRedoStack((r) => r.slice(1));
    setHistory((h) => [op, ...h].slice(0, 12));
    syncSelectionAfterMutation();
    notify(`已重做 · ${op.label}`, "info");
  }, [redoStack, notify, syncSelectionAfterMutation]);

  const handlePanelTab = (tab: PanelTab) => {
    if (tab === panelTab) return;
    const viewer = viewerRef.current;
    if (tab === "command") {
      viewer?.selectCandidate(null, false);
    } else {
      viewer?.clearPreview();
    }
    setSelectedId(null);
    setPanelTab(tab);
  };

  const buildCommandPlan = useCallback(
    (text: string): CommandPlan => {
      const action = parseCommand(text);
      const viewer = viewerRef.current;
      let indices: Uint32Array | null = null;
      let count = 0;
      let canExecute = true;
      let warning: string | undefined;

      const tooLarge = (n: number) =>
        n > alive * 0.35 && n > 100_000
          ? `这次会处理当前保留点的大约 ${Math.round((n / Math.max(alive, 1)) * 100)}%，建议先定位确认。`
          : undefined;

      if (action.kind === "clean" || action.kind === "locate" || action.kind === "keep") {
        if (!meta || !viewer) {
          canExecute = false;
          warning = "点云还没有准备好。";
        } else {
          const matches = (c: CandidateMeta) =>
            action.keys.some((k) => (k === "object" ? c.key.startsWith("object-") : c.key === k));
          const matched = meta.candidates.filter(matches);
          if (action.kind === "keep" && matched.length === 0) {
            canExecute = false;
            warning = "当前没有这类候选可以保留。";
          } else {
            const ids =
              action.kind === "keep"
                ? meta.candidates
                    .filter((c) => !isFloorCandidate(c) && !matches(c))
                    .map((c) => c.id)
                : matched.map((c) => c.id);
            indices = viewer.getAliveCandidateIndices(ids);
            count = indices.length;
            if (!count) {
              canExecute = false;
              warning =
                matched.length === 0
                  ? "当前没有这类候选。WASM 证据初筛未发现该证据，可以换一种说法。"
                  : "匹配到的候选已经清理完了。";
            } else {
              warning = tooLarge(count);
            }
          }
        }
      } else if (action.kind === "cleanAll" || action.kind === "keepMain") {
        if (!meta || !viewer) {
          canExecute = false;
          warning = "点云还没有准备好。";
        } else {
          indices = viewer.getAliveCandidateIndices(
            meta.candidates.filter((c) => !isFloorCandidate(c)).map((c) => c.id),
          );
          count = indices.length;
          if (!count) {
            canExecute = false;
            warning = "当前没有还保留的候选。";
          } else {
            warning = tooLarge(count);
          }
        }
      } else if (action.kind === "height") {
        const hag = data?.hag;
        if (!data || !hag) {
          canExecute = false;
          warning = "点云还没有准备好。";
        } else {
          const meters = action.meters;
          indices = collectAliveIndices(data, (_x, _y, _z, i) =>
            action.above ? hag[i] >= meters : hag[i] <= -meters,
          );
          count = indices.length;
          if (!count) {
            canExecute = false;
            warning = "当前保留点中没有满足该 HAG 条件的点。";
          } else {
            warning = tooLarge(count);
          }
        }
      } else if (action.kind === "undo") {
        canExecute = history.length > 0;
        if (!canExecute) warning = "当前没有可撤销的操作。";
      } else if (action.kind === "reset") {
        canExecute = deleted > 0;
        if (!canExecute) warning = "当前没有已删除的点。";
      } else if (action.kind === "rescan") {
        canExecute = alive >= 200 && !rescanBusy;
        if (alive < 200) warning = "剩余点太少，建议直接手动裁剪或导出。";
        else if (rescanBusy) warning = "正在重新初筛，请稍候。";
      } else {
        canExecute = false;
      }

      return {
        action,
        label: action.label,
        detail: action.detail,
        indices,
        count,
        currentAlive: alive,
        canExecute,
        warning,
      };
    },
    [alive, data, deleted, history.length, meta, rescanBusy],
  );

  const handleParseCommand = useCallback(
    (value?: string) => {
      const text = (value ?? commandText).trim();
      if (!text) return;
      const plan = buildCommandPlan(text);
      setCommandText(text);
      setCommandPlan(plan);
      setCommandResult(null);
      setSelectedId(null);
      viewerRef.current?.clearPreview();
      setPanelTab("command");
    },
    [buildCommandPlan, commandText],
  );

  const handleCommandLocate = useCallback(() => {
    const viewer = viewerRef.current;
    if (!viewer || !commandPlan?.indices?.length) return;
    const n = viewer.previewIndices(commandPlan.indices, "#fb7185");
    if (n > 0) {
      setSelectedId(null);
      notify(`已在三维视图高亮 ${formatNumber(n)} 点，确认范围后再执行`, "info");
    } else {
      notify("这些点已经不在当前视图里", "info");
    }
  }, [commandPlan, notify]);

  const handleCommandExecute = useCallback(() => {
    if (!commandPlan || !commandPlan.canExecute) return;
    const action = commandPlan.action;
    if (action.kind === "unknown" || action.kind === "locate") return;
    viewerRef.current?.clearPreview();
    if (action.kind === "undo") {
      handleUndo();
      setCommandPlan(null);
      setCommandText("");
      return;
    }
    if (action.kind === "reset") {
      handleResetAll();
      setCommandPlan(null);
      setCommandText("");
      return;
    }
    if (action.kind === "rescan") {
      setCommandPlan(null);
      setCommandText("");
      handleRescan();
      return;
    }
    if (!commandPlan.indices?.length) return;
    const ok = applyDelete(commandPlan.indices, action.label);
    if (ok) {
      setCommandResult({ label: action.label, count: commandPlan.count });
      setCommandPlan(null);
      setCommandText("");
      setSelectedId(null);
    }
  }, [applyDelete, commandPlan, handleRescan, handleResetAll, handleUndo]);

  const handleCommandCancel = useCallback(() => {
    viewerRef.current?.clearPreview();
    setCommandPlan(null);
    setCommandResult(null);
    setSelectedId(null);
  }, []);

  const handleExitCrop = useCallback(() => {
    viewerRef.current?.exitCrop();
    setCropMode(null);
    setCropState(null);
    setCropBusy(false);
  }, []);

  const handleEnterCrop = (mode: CropMode) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    viewer.enterCrop(mode);
    setCropMode(mode);
    setSelectedId(null);
  };

  const handleApplyCrop = (side: "inside" | "outside") => {
    const viewer = viewerRef.current;
    if (!viewer || !cropState?.hasRegion) return;
    const indices = viewer.getCropSelection(side === "inside");
    if (!indices.length) {
      notify("这个区域里没有可删除的点", "info");
      return;
    }
    const insideKept = cropState.inside;
    const n = indices.length;
    const aliveNow = viewer.getStats().aliveTotal;
    if (aliveNow > 0 && n > aliveNow * 0.35 && n > 100_000) {
      const pct = Math.round((n / aliveNow) * 100);
      if (
        !window.confirm(
          `这次将删除 ${formatNumber(n)} 点，约占当前可见点的 ${pct}%，可能包含主体结构。\n\n建议先调整选区确认范围。仍要继续吗？`,
        )
      ) {
        return;
      }
    }
    viewer.setDeleted(indices, true);
    pushOp({
      label: side === "inside" ? "删除框内" : "删除框外（保留框内）",
      indices,
      kind: "delete",
    });
    viewer.clearCropRegion();
    viewer.exitCrop();
    setCropMode(null);
    setCropState(null);
    setCropBusy(false);
    setSelectedId(null);
    notify(
      side === "inside"
        ? `已删除框内 ${formatNumber(n)} 点`
        : `已保留框内 ${formatNumber(insideKept)} 点，删除框外 ${formatNumber(n)} 点`,
      "ok",
      true,
    );
  };

  const handleSetCropView = (mode: CropViewMode) => {
    const viewer = viewerRef.current;
    if (!viewer || !cropState || cropState.viewMode === mode) return;
    viewer.setCropViewMode(mode);
  };

  const handleCleanCropNoise = () => {
    const viewer = viewerRef.current;
    if (!viewer || !cropState?.hasRegion || cropBusy) return;
    setCropBusy(true);
    window.setTimeout(() => {
      try {
        const result = viewer.getCropNoiseSelection();
        if (!result.indices.length) {
          notify("框内没有发现小团块 / 飞点候选，也没有局部稀疏点或碎块；大范围结构候选请用右侧卡片处理，整片删除可用「删除框内」。", "info");
          return;
        }
        const detail = `小团块/飞点 ${formatNumber(result.candidate)} · 稀疏 ${formatNumber(result.flyer)} · 碎块 ${formatNumber(result.fragment)}`;
        const ok = applyDelete(result.indices, `清理框内杂点（${detail}）`);
        if (!ok) return;
        viewer.clearCropRegion();
        viewer.exitCrop();
        setCropMode(null);
        setCropState(null);
        setSelectedId(null);
      } finally {
        setCropBusy(false);
      }
    }, 30);
  };

  const handleGhost = () => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const next = !ghost;
    viewer.setGhostVisible(next);
    setGhost(next);
    if (next && deleted === 0) notify("还没有清理点，幽灵点暂时是空的", "info");
  };

  const handleView = (key: ViewKey) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    if (key === "overview") viewer.setOverview(true);
    if (key === "inside") viewer.setInside(true);
    if (key === "top") viewer.setTop(true);
    if (key === "under") viewer.setUnder(true);
    setScenePreset(key);
  };

  const handleColorMode = (mode: ColorMode) => {
    viewerRef.current?.setColorMode(mode);
    setColorMode(mode);
  };

  const handleFlagMode = (mode: FlagDisplayMode) => {
    viewerRef.current?.setFlagMode(mode);
    setFlagMode(mode);
  };

  const resetForNewData = useCallback(() => {
    setSelectedId(null);
    setHistory([]);
    setRedoStack([]);
    setCropMode(null);
    setCropState(null);
    setCropBusy(false);
    setGhost(false);
    setFlagMode("off");
    setScenePreset("overview");
    setColorMode("height");
    setExportOpen(false);
    setExportProgress(null);
    setTourStep(null);
    setToast(null);
    setPanelTab("candidates");
    setCommandText("");
    setCommandPlan(null);
    setCommandResult(null);
    setRescanBusy(false);
  }, []);

  const startImport = async (file: File) => {
    if (importState) return;
    if (exportBusy) {
      notify("导出进行中，完成后再导入新文件", "info");
      return;
    }
    const dirty = (viewerState?.deletedTotal ?? 0) > 0;
    if (dirty && !window.confirm("导入新文件会替换当前点云并清空清理记录，继续吗？")) return;

    importAbortRef.current?.abort();
    const controller = new AbortController();
    importAbortRef.current = controller;
    const importStartedAt = performance.now();
    setIntroOpen(false);
    setHelpOpen(false);
    setExportOpen(false);
    viewerRef.current?.exitCrop();
    setImportState({ fileName: file.name, ratio: 0, stage: "读取文件头…", error: null, done: false });
    markBench("ingest.start");

    try {
      const imported = await importPointCloud(
        file,
        (ratio, stage) => setImportState((prev) => (prev ? { ...prev, ratio: ratio * 0.7, stage } : prev)),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      markBench("ingest.done");
      const parseMs = performance.now() - importStartedAt;
      const preset = evidencePresetFor(imported.meta.voxelSize);
      setImportState((prev) =>
        prev ? { ...prev, ratio: 0.72, stage: "启动 WASM 初筛 Worker…" } : prev,
      );
      const evidence = await runEvidence(
        imported.positions,
        preset,
        (progress) => {
          setImportState((prev) =>
            prev
              ? { ...prev, ratio: evidenceRatio(progress), stage: evidenceStageLabel(progress) }
              : prev,
          );
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      logEvidence("import", preset, evidence);
      if (import.meta.env.DEV) {
        const totalMs = Math.round(performance.now() - importStartedAt);
        console.info(
          `[CloudSweeper] import wall · parse ${Math.round(parseMs)} ms · evidence ${totalMs - Math.round(parseMs)} ms · total ${totalMs} ms`,
        );
      }
      applyEvidence(imported, evidence, preset);
      importAbortRef.current = null;
      resetForNewData();
      setData(imported);
      setLoadError(null);
      setInitError(null);
      setViewerState({
        aliveTotal: imported.count,
        deletedTotal: 0,
        candidateAlive: Object.fromEntries(imported.meta.candidates.map((c) => [c.id, c.count])),
      });
      setImportState((prev) => (prev ? { ...prev, ratio: 1, stage: "构建三维视图…", done: true } : prev));
    } catch (e) {
      importAbortRef.current = null;
      if (e instanceof DOMException && e.name === "AbortError") {
        setImportState(null);
        notify("已取消导入", "info");
        return;
      }
      setImportState((prev) => (prev ? { ...prev, error: e instanceof Error ? e.message : "导入失败" } : prev));
    }
  };

  const handleImportFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) void startImport(file);
  };

  const handleCancelImport = () => {
    importAbortRef.current?.abort();
  };

  const startImportRef = useRef(startImport);
  startImportRef.current = startImport;

  useEffect(() => {
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current++;
      setDragActive(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (e: DragEvent) => {
      if (dragDepthRef.current === 0) return;
      e.preventDefault();
      dragDepthRef.current--;
      if (dragDepthRef.current === 0) setDragActive(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) void startImportRef.current(file);
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  const handleRestoreDemo = () => {
    if (!isImport && !importState) return;
    if (!window.confirm("恢复示例扫描会放弃当前导入的数据和清理记录，继续吗？")) return;
    const target = activeDemoId ?? DEFAULT_DEMO_ID;
    importAbortRef.current?.abort();
    importAbortRef.current = null;
    setImportState(null);
    setHelpOpen(false);
    setIntroOpen(false);
    setExportOpen(false);
    handleExitCrop();
    suppressIntroRef.current = true;
    loadRetryRef.current = 0;
    setDemoId(target);
    updateDatasetUrl(target);
    setReloadKey((k) => k + 1);
  };

  const handleExport = async (format: "las" | "ply") => {
    if (!data || exportBusy) return;
    markBench("export.start");
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportBusy(format);
    setExportProgress({ ratio: 0, stage: "准备导出…" });

    try {
      if (data.importInfo) {
        const result = await exportImportedCloud(
          data,
          format,
          (ratio, stage) => setExportProgress({ ratio, stage }),
          controller.signal,
        );
        if (result.cancelled) {
          notify("已取消导出", "info");
          return;
        }
        setExportOpen(false);
        notify(
          `已${result.streamed ? "保存" : "导出"} ${formatNumber(result.count)} 个原始点 · ${format.toUpperCase()}`,
          "ok",
        );
        return;
      }

      setExportProgress({ ratio: 0.4, stage: "生成 LAS / PLY…" });
      await new Promise<void>((resolve) => window.setTimeout(resolve, 60));
      const blob = format === "las" ? exportLas(data) : exportPly(data);
      const count = viewerRef.current?.getStats().aliveTotal ?? alive;
      downloadBlob(blob, `cloudsweeper_${timestampName()}.${format}`);
      setExportOpen(false);
      notify(`已导出 ${formatNumber(count)} 个点 · ${format.toUpperCase()}`, "ok");
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        notify("已取消导出", "info");
      } else {
        notify(e instanceof Error ? e.message : "导出失败", "error");
      }
    } finally {
      exportAbortRef.current = null;
      markBench("export.done");
      setExportBusy(null);
      setExportProgress(null);
    }
  };

  const handleCancelExport = () => {
    exportAbortRef.current?.abort();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (datasetMenuOpen) {
          setDatasetMenuOpen(false);
          return;
        }
        if (importState) {
          if (!importState.done) handleCancelImport();
          else setImportState(null);
          return;
        }
        if (exportOpen) {
          if (exportBusy) handleCancelExport();
          else setExportOpen(false);
          return;
        }
        if (helpOpen) {
          setHelpOpen(false);
          return;
        }
        if (introOpen) {
          setIntroOpen(false);
          return;
        }
        if (cropMode) {
          handleExitCrop();
          return;
        }
        if (selectedIdRef.current !== null) {
          viewerRef.current?.selectCandidate(null, false);
          setSelectedId(null);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [exportOpen, exportBusy, importState, helpOpen, introOpen, cropMode, datasetMenuOpen, handleUndo, handleRedo, handleExitCrop, handleCancelImport, handleCancelExport]);

  const error = loadError ?? initError;
  const showLoading = !error && (!data || (!viewerReady && !importState));
  const exportingImported = !!data?.importInfo;

  return (
    <div className={`app${cropMode ? " is-cropping" : ""}`}>
      <canvas ref={canvasRef} key={reloadKey} className="gl-canvas" />
      <input
        ref={fileInputRef}
        type="file"
        accept=".las,.ply"
        hidden
        onChange={handleImportFile}
      />
      <div className="vignette" />

      <div className="ui-layer">
        <header className="topbar">
          <div className="brand">
            <span className="brand-tile"><ScanLine size={20} /></span>
            <div className="brand-text">
              <span className="brand-name">点云清道夫</span>
              <span className="brand-sub">CloudSweeper</span>
            </div>
          </div>

          <div className="scene-tag">
            <span className="live-dot" />
            {isImport ? (
              <>
                <span>本地点云 · 浏览器内处理</span>
                <span className="scene-tag-divider">/</span>
                <span className="scene-tag-muted" title={meta?.name}>
                  {meta?.source.device.replace("本地文件 · ", "")} · {sourceLabel}
                </span>
              </>
            ) : (
              <>
                <span>{activeDataset?.id === "la-public" ? "公开演示数据" : "演示数据集"}</span>
                <span className="scene-tag-divider">/</span>
                <span className="scene-tag-muted" title={activeDataset?.name}>
                  {activeDataset?.name ?? currentDataset.name}
                </span>
              </>
            )}
          </div>

          <div className="topbar-spacer" />

          <div className="stats-pill" title="显示点与已清理点">
            <div className="stats-numbers">
              <span>保留 <b>{formatNumber(alive)}</b></span>
              <span className="stats-sep" />
              <span>已清理 <b className="accent">{formatNumber(deleted)}</b></span>
            </div>
            <div className="stats-track"><span style={{ width: `${Math.max(percent, 0)}%` }} /></div>
          </div>

          <div className="top-actions">
            <button className="icon-btn" onClick={handleUndo} disabled={!history.length} title="撤销 (Ctrl+Z)">
              <Undo2 size={17} />
            </button>
            <button className="icon-btn" onClick={handleRedo} disabled={!redoStack.length} title="重做 (Ctrl+Shift+Z)">
              <Redo2 size={17} />
            </button>
            <button className="icon-btn" onClick={handleResetAll} disabled={deleted === 0} title="全部还原">
              <RotateCcw size={17} />
            </button>
            <button
              className={`icon-btn${ghost ? " is-active" : ""}`}
              onClick={handleGhost}
              title={ghost ? "隐藏已删除点" : "显示已删除点"}
            >
              {ghost ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
            <button
              className="icon-btn"
              onClick={() => fileInputRef.current?.click()}
              disabled={!viewerReady || !!importState || exportBusy !== null}
              title="导入本地 LAS / PLY"
            >
              <FileUp size={17} />
            </button>
            <button className="icon-btn" onClick={() => setHelpOpen(true)} title="使用说明">
              <HelpCircle size={17} />
            </button>
            <button
              className="btn btn-primary export-btn"
              onClick={() => setExportOpen(true)}
              disabled={!viewerReady || alive === 0}
            >
              <Download size={15} /> 导出
            </button>
          </div>
        </header>

        {!cropMode && viewerReady && data?.evidence && (
          <ProfilerPanel
            evidence={data.evidence}
            rawPoints={meta?.source.rawPoints ?? data.count}
            displayCount={data.count}
          />
        )}

        {!cropMode && meta && (
          <aside className="side-panel">
            <div className="dataset-switch" ref={datasetMenuRef}>
              <button
                type="button"
                className="dataset-switch-btn"
                aria-haspopup="menu"
                aria-expanded={datasetMenuOpen}
                onClick={() => setDatasetMenuOpen((open) => !open)}
                title="切换演示数据集"
              >
                <Database size={14} />
                <span className="dataset-switch-key">数据集</span>
                <b>{isImport ? "本地点云" : activeDataset?.shortName ?? currentDataset.shortName}</b>
                <ChevronDown size={13} className={`dataset-switch-chevron${datasetMenuOpen ? " is-open" : ""}`} />
              </button>
              {datasetMenuOpen && (
                <div className="dataset-menu" role="menu" aria-label="演示数据集">
                  <div className="dataset-menu-head">切换演示数据集</div>
                  {DEMO_DATASETS.map((ds) => (
                    <button
                      key={ds.id}
                      type="button"
                      role="menuitem"
                      className={`dataset-menu-item${!isImport && activeDemoId === ds.id ? " is-active" : ""}`}
                      onClick={() => {
                        setDatasetMenuOpen(false);
                        switchDataset(ds.id);
                      }}
                    >
                      <span className="dataset-menu-top">
                        <span>{ds.name}</span>
                        {ds.featured && <em>千万级</em>}
                      </span>
                      <span className="dataset-menu-meta">
                        {formatNumber(ds.rawPoints)} {ds.rawLabel} · {formatNumber(ds.displayPoints)} 展示 · {formatBytes(ds.bytes)}
                      </span>
                    </button>
                  ))}
                  <div className="dataset-menu-foot">切换会重置当前清理记录</div>
                </div>
              )}
            </div>
            <div className="panel-head">
              <div className="panel-title-row">
                <span className="panel-icon"><Sparkles size={16} /></span>
                <h2>智能初审</h2>
                <span className="count-chip">{pendingCount} 处待审阅</span>
              </div>
              <p className="panel-sub">
                {panelTab === "command"
                  ? "用一句话说清要删什么、保留什么；先出方案，定位确认后再执行。点云不上传。"
                  : "候选由本地 WASM 的 ROR 稀疏证据、EMS 离地异常、复合证据与 HAG 众数高度层生成；只是建议，定位确认后再清理。"}
              </p>
              <div className="mobile-controls">
                <button className={`chip${scenePreset === "overview" ? " is-active" : ""}`} onClick={() => handleView("overview")}>总览</button>
                <button className={`chip${scenePreset === "inside" ? " is-active" : ""}`} onClick={() => handleView("inside")}>{isImport ? "贴近" : "场内"}</button>
                <button className={`chip${scenePreset === "top" ? " is-active" : ""}`} onClick={() => handleView("top")}>俯视</button>
                <button className={`chip${scenePreset === "under" ? " is-active" : ""}`} onClick={() => handleView("under")}>仰视</button>
                <span className="mobile-sep" />
                <button className={`chip${colorMode === "height" ? " is-active" : ""}`} onClick={() => handleColorMode("height")}>高度</button>
                <button className={`chip${colorMode === "intensity" ? " is-active" : ""}`} onClick={() => handleColorMode("intensity")}>强度</button>
                {data?.colors && (
                  <button className={`chip${colorMode === "rgb" ? " is-active" : ""}`} onClick={() => handleColorMode("rgb")}>真彩</button>
                )}
                {data?.hag && (
                  <button className={`chip${colorMode === "hag" ? " is-active" : ""}`} onClick={() => handleColorMode("hag")}>离地分层</button>
                )}
                <span className="mobile-sep" />
                <button className={`chip${flagMode === "off" ? " is-active" : ""}`} onClick={() => handleFlagMode("off")}>候选原色</button>
                <button className={`chip${flagMode === "mark" ? " is-active" : ""}`} onClick={() => handleFlagMode("mark")} disabled={!data?.flags}>标记候选</button>
                <button className={`chip${flagMode === "hide" ? " is-active" : ""}`} onClick={() => handleFlagMode("hide")} disabled={!data?.flags}>隐藏候选</button>
                <button className={`chip chip-tour${tourStep !== null ? " is-active" : ""}`} onClick={startTour}>
                  <Sparkles size={12} /> 引导
                </button>
              </div>
              <div className="panel-tabs" role="tablist" aria-label="清理方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={panelTab === "candidates"}
                  className={`panel-tab${panelTab === "candidates" ? " is-active" : ""}`}
                  onClick={() => handlePanelTab("candidates")}
                >
                  <ListChecks size={13} /> 初审建议
                  {pendingCount > 0 && <span className="panel-tab-count">{pendingCount}</span>}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={panelTab === "command"}
                  className={`panel-tab${panelTab === "command" ? " is-active" : ""}`}
                  onClick={() => handlePanelTab("command")}
                >
                  <WandSparkles size={13} /> AI 指令
                </button>
              </div>
            </div>

            {panelTab === "candidates" ? (
              <>
                <div className="candidates">
                  {meta.candidates.map((c) => (
                    <CandidateCard
                      key={c.id}
                      meta={c}
                      alive={candidateAlive[c.id] ?? c.count}
                      selected={selectedId === c.id}
                      onSelect={() => handleSelect(c.id)}
                      onLocate={() => handleLocate(c.id)}
                      onClean={() => handleCleanCandidate(c)}
                      onRestore={() => handleRestoreCandidate(c)}
                    />
                  ))}
                  {meta.candidates.length === 0 && (
                    <div className="all-clean">
                      <Sparkles size={16} />
                      <div>
                        <strong>未发现明显异常结构</strong>
                        <span>这份点云没有触发 ROR / EMS 通用规则，可以手动框选裁剪或直接导出。</span>
                      </div>
                    </div>
                  )}
                  {meta.candidates.length > 0 && candidateAliveTotal === 0 && (
                    <div className="all-clean">
                      <CheckCircle2 size={16} />
                      <div>
                        <strong>初审完成</strong>
                        <span>{meta.candidates.length} 个候选都已处理，可以继续手动裁剪或直接导出。</span>
                      </div>
                    </div>
                  )}
                </div>

                <div className="panel-foot">
                  <button
                    className="btn btn-rescan"
                    onClick={handleRescan}
                    disabled={rescanBusy || alive < 200}
                    title="只对当前存活且尚未归类的点重新运行 WASM 精确 ROR / EMS；已删除点不会恢复"
                  >
                    <ScanSearch size={15} />
                    {rescanBusy ? "正在重筛…" : "重新初筛剩余点"}
                    <span>仅扫描未归类存活点</span>
                  </button>
                  {meta.candidates.length > 0 && (
                    <button
                      className="btn btn-clean-all"
                      onClick={handleCleanAll}
                      disabled={bulkCleanTotal === 0}
                    >
                      <Eraser size={15} />
                      清理全部建议
                      <span>{formatNumber(bulkCleanTotal)} 点</span>
                    </button>
                  )}
                  <p className="panel-note">
                    <ShieldCheck size={12} /> Rust/WASM 本地证据初筛 · 标记/隐藏不删除 · 删除/恢复可撤销
                  </p>
                </div>
              </>
            ) : (
              <CommandPanel
                text={commandText}
                onText={(v) => {
                  setCommandText(v);
                  if (commandPlan) {
                    setCommandPlan(null);
                    viewerRef.current?.clearPreview();
                  }
                }}
                onParse={() => handleParseCommand()}
                onExample={(v) => handleParseCommand(v)}
                plan={commandPlan}
                onLocate={handleCommandLocate}
                onExecute={handleCommandExecute}
                onCancel={handleCommandCancel}
                result={commandResult}
                alive={alive}
                busy={rescanBusy}
              />
            )}
          </aside>
        )}

        {!cropMode && (
          <div className="bottom-left">
            <div className="preset-row">
              <span className="micro-label">视角</span>
              <button className={`chip${scenePreset === "overview" ? " is-active" : ""}`} onClick={() => handleView("overview")}>总览</button>
              <button className={`chip${scenePreset === "inside" ? " is-active" : ""}`} onClick={() => handleView("inside")}>{isImport ? "贴近" : "场内"}</button>
              <button className={`chip${scenePreset === "top" ? " is-active" : ""}`} onClick={() => handleView("top")}>俯视</button>
              <button className={`chip${scenePreset === "under" ? " is-active" : ""}`} onClick={() => handleView("under")}>仰视</button>
              <button className={`chip chip-tour${tourStep !== null ? " is-active" : ""}`} onClick={startTour} disabled={!meta}>
                <Sparkles size={12} /> 演示引导
              </button>
            </div>
            <div className="display-row">
              <div className="segmented" role="group" aria-label="着色方式">
                <button className={colorMode === "height" ? "is-active" : ""} onClick={() => handleColorMode("height")}>高度</button>
                <button className={colorMode === "intensity" ? "is-active" : ""} onClick={() => handleColorMode("intensity")}>强度</button>
                {data?.colors && (
                  <button className={colorMode === "rgb" ? "is-active" : ""} onClick={() => handleColorMode("rgb")}>真彩</button>
                )}
                {data?.hag && (
                  <button className={colorMode === "hag" ? "is-active" : ""} onClick={() => handleColorMode("hag")}>离地分层</button>
                )}
              </div>
              <div className="segmented" role="group" aria-label="候选显示">
                <button className={flagMode === "off" ? "is-active" : ""} onClick={() => handleFlagMode("off")} title="正常显示全部保留点">
                  原色
                </button>
                <button
                  className={flagMode === "mark" ? "is-active" : ""}
                  onClick={() => handleFlagMode("mark")}
                  disabled={!data?.flags}
                  title="用候选颜色标记，其他点压暗；只改显示，不删除"
                >
                  标记
                </button>
                <button
                  className={flagMode === "hide" ? "is-active" : ""}
                  onClick={() => handleFlagMode("hide")}
                  disabled={!data?.flags}
                  title="临时隐藏候选，便于检查场地；不删除，候选卡仍可恢复显示"
                >
                  隐藏
                </button>
              </div>
              {colorMode === "rgb" ? (
                <div className="legend-note">相机原色 · RGB</div>
              ) : colorMode === "hag" ? (
                <div className="legend-wrap legend-wrap-hag" title="逐点 HAG 离地高度着色">
                  <div className="legend-hag-head">
                    <span>HAG</span>
                    <span>逐点离地高度</span>
                  </div>
                  <div className="legend-bar legend-bar-hag" />
                  <div className="legend-labels legend-labels-hag">
                    <span>地下</span>
                    <span>0.2 m</span>
                    <span>1.5 m</span>
                    <span>6 m+</span>
                  </div>
                </div>
              ) : (
                <div className="legend-wrap">
                  <div className="legend-bar" />
                  <div className="legend-labels">
                    <span>{colorMode === "height" && meta ? `${(meta.bounds.min[2] + (meta.zOffset ?? 0)).toFixed(1)} m` : "弱"}</span>
                    <span>{colorMode === "height" && meta ? `${(meta.bounds.max[2] + (meta.zOffset ?? 0)).toFixed(1)} m` : "强"}</span>
                  </div>
                </div>
              )}
            </div>
            <div className="source-line" title={meta?.name}>
              {meta
                ? `${meta.source.device.replace("本地文件 · ", "")} · ${formatNumber(meta.source.rawPoints)} 原始点 · 展示 ${formatNumber(meta.count)}`
                : "公开演示数据"}
            </div>
            <div className="data-disclosure">{PUBLIC_DEMO_DISCLOSURE}</div>
            <div className="copyright-line">© 2026 CloudSweeper · 2026 Qoder 高校创造力大赛参赛作品</div>
          </div>
        )}

        {!cropMode && viewerReady && (
          <div className="crop-entry">
            <span className="crop-entry-label"><MousePointer2 size={14} /> 手动裁剪</span>
            <button className="crop-entry-btn" onClick={() => handleEnterCrop("rect")}>
              <BoxSelect size={15} /> 矩形
            </button>
            <button className="crop-entry-btn" onClick={() => handleEnterCrop("poly")}>
              <Pentagon size={15} /> 多边形
            </button>
          </div>
        )}

        {cropMode && (
          <div className="crop-bar">
            <div className="crop-bar-left">
              <span className="crop-icon">{cropMode === "rect" ? <BoxSelect size={18} /> : <Pentagon size={18} />}</span>
              <div>
                <div className="crop-title">
                  {cropMode === "rect" ? "矩形裁剪" : "多边形裁剪"}
                  <span className="crop-view-badge">屏幕投影框选（包含被遮挡点）</span>
                  <div className="crop-mode-switch" role="group" aria-label="鼠标模式">
                    <button
                      className={`crop-mode-opt${cropState?.viewMode !== "crop" ? " is-active" : ""}`}
                      onClick={() => handleSetCropView("move")}
                      title="左键拖动旋转视图，Shift+左键平移"
                    >
                      <Orbit size={12} /> 移动
                    </button>
                    <button
                      className={`crop-mode-opt${cropState?.viewMode === "crop" ? " is-active" : ""}`}
                      onClick={() => handleSetCropView("crop")}
                      title="左键在画面上框选裁剪区域"
                    >
                      <BoxSelect size={12} /> 裁剪
                    </button>
                  </div>
                </div>
                <div className="crop-hint">
                  {cropState?.viewMode === "crop"
                    ? cropMode === "rect"
                      ? `左键拖出矩形${cropState?.hasRegion ? "（会替换当前选区）" : ""} · 屏幕投影框选（包含被遮挡点） · 松开后自动回到移动`
                      : `左键单击添加顶点${cropState?.vertices ? ` · 已添加 ${cropState.vertices}` : ""} · 回到起点闭合 · 屏幕投影框选（包含被遮挡点）`
                    : "左键拖动旋转 · Shift+左键平移 · 滚轮缩放 · 点「裁剪」再框选"}
                </div>
              </div>
            </div>

            <div className="crop-actions">
              {cropState?.hasRegion ? (
                <>
                  <span className="crop-count">
                    区域内 <b>{formatNumber(cropState.inside)}</b>
                    <span className="stats-sep" />
                    区域外 <b>{formatNumber(cropState.outside)}</b>
                  </span>
                  <button
                    className="btn btn-primary btn-crop-noise"
                    onClick={handleCleanCropNoise}
                    disabled={cropBusy}
                    title="只删除框内的小团块/飞点候选、局部稀疏点和碎块，保留顶部与场外主体"
                  >
                    <WandSparkles size={14} /> {cropBusy ? "分析中…" : "只清杂点"}
                  </button>
                  <button className="btn btn-danger" onClick={() => handleApplyCrop("inside")}>
                    <Eraser size={14} /> 删除{cropMode === "rect" ? "框内" : "多边形内"}
                  </button>
                  <button className="btn btn-secondary" onClick={() => handleApplyCrop("outside")} title="只保留框内">
                    删除{cropMode === "rect" ? "框外" : "多边形外"}
                  </button>
                  <button className="btn btn-ghost btn-compact" onClick={() => viewerRef.current?.clearCropRegion()}>
                    重选
                  </button>
                </>
              ) : cropMode === "poly" ? (
                <>
                  <span className="crop-hint-inline">至少 3 个顶点 · 回到起点可闭合</span>
                  <button
                    className="btn btn-primary"
                    disabled={(cropState?.vertices ?? 0) < 3}
                    onClick={() => viewerRef.current?.closePolygon()}
                  >
                    <Check size={14} /> 完成选择
                  </button>
                </>
              ) : (
                <span className="crop-hint-inline">
                  {cropState?.viewMode === "crop" ? "左键拖出矩形后松开" : "先摆好视角，再点「裁剪」框选"}
                </span>
              )}
              <button className="crop-exit" onClick={handleExitCrop} title="退出裁剪 (Esc)">
                <X size={15} /> 退出
              </button>
            </div>
          </div>
        )}
      </div>

      {showLoading && (
        <LoadingScreen
          dataset={currentDataset}
          progress={data ? 1 : loadProgress}
          stage={loadStage}
          error={null}
          onRetry={retryLoad}
          onFallback={demoId !== DEFAULT_DEMO_ID ? handleLoadFallback : undefined}
        />
      )}
      {error && (
        <LoadingScreen
          dataset={currentDataset}
          progress={0}
          error={error}
          onRetry={retryLoad}
          onFallback={demoId !== DEFAULT_DEMO_ID ? handleLoadFallback : undefined}
        />
      )}

      {introOpen && meta && viewerReady && !importState && (
        <IntroModal
          currentId={activeDemoId ?? demoId}
          datasets={DEMO_DATASETS}
          onStart={switchDataset}
          onHelp={() => {
            setIntroOpen(false);
            setHelpOpen(true);
          }}
          onImport={() => fileInputRef.current?.click()}
        />
      )}
      {helpOpen && (
        <HelpModal
          isImport={isImport}
          onImport={() => fileInputRef.current?.click()}
          onRestoreDemo={isImport ? handleRestoreDemo : undefined}
          onClose={() => setHelpOpen(false)}
        />
      )}
      {exportOpen && (
        <ExportModal
          count={fullAliveCount}
          displayCount={alive}
          imported={exportingImported}
          hasColor={!!data?.colors}
          busy={exportBusy}
          progress={exportProgress}
          onExport={handleExport}
          onCancel={handleCancelExport}
          onClose={() => {
            if (!exportBusy) setExportOpen(false);
          }}
        />
      )}
      {importState && (
        <ImportOverlay
          state={importState}
          onCancel={handleCancelImport}
          onClose={() => setImportState(null)}
          onPickAnother={() => {
            setImportState(null);
            window.setTimeout(() => fileInputRef.current?.click(), 0);
          }}
        />
      )}

      {tourStep !== null && tourContent && (
        <div className="tour-card" role="dialog" aria-live="polite" aria-label="演示引导">
          <div className="tour-head">
            <span className="tour-kicker">GUIDED TOUR · {tourStep + 1} / {tourTotal}</span>
            <button className="tour-x" onClick={endTour} aria-label="结束演示引导"><X size={14} /></button>
          </div>
          <h3>{tourContent.title}</h3>
          <p>{tourContent.body}</p>
          {tourContent.note && <span className="tour-note">{tourContent.note}</span>}
          <div className="tour-actions">
            <button className="btn btn-ghost btn-compact" onClick={() => goTourStep(tourStep - 1)} disabled={tourStep === 0}>
              <ChevronLeft size={14} /> 上一步
            </button>
            <div className="tour-dots">
              {Array.from({ length: tourTotal }, (_, i) => (
                <span key={i} className={i === tourStep ? "is-active" : i < tourStep ? "is-done" : ""} />
              ))}
            </div>
            <button
              className="btn btn-primary btn-compact"
              onClick={() => (tourStep + 1 >= tourTotal ? endTour() : goTourStep(tourStep + 1))}
            >
              {tourStep + 1 >= tourTotal ? "完成" : "下一步"} <ChevronRight size={14} />
            </button>
          </div>
        </div>
      )}

      {dragActive && (
        <div className="drop-overlay">
          <div className="drop-card">
            <span className="drop-icon"><FileUp size={26} /></span>
            <strong>松开鼠标导入点云</strong>
            <span>LAS / PLY · 文件不上传，只在本机浏览器处理</span>
          </div>
        </div>
      )}

      {toast && (
        <div key={toast.id} className={`toast toast-${toast.tone}`}>
          {toast.tone === "error" ? <Eraser size={15} /> : <CheckCircle2 size={15} />}
          <span>{toast.message}</span>
          {toast.undoable && (
            <button className="toast-undo" onClick={() => { setToast(null); handleUndo(); }}>
              <Undo2 size={13} /> 撤销
            </button>
          )}
          <button className="toast-x" onClick={() => setToast(null)} aria-label="关闭提示">
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}