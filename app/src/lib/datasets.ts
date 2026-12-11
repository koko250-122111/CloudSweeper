import type { ColorMode } from "./types";

export type DemoId = "la-public" | "indoor-10m" | "slice-50k";

export interface DemoDataset {
  id: DemoId;
  name: string;
  shortName: string;
  metaFile: string;
  cloudFile: string;
  rawPoints: number;
  displayPoints: number;
  bytes: number;
  badge: string;
  description: string;
  note: string;
  sourceLabel: string;
  rawLabel: string;
  loadingTitle: string;
  loadingSub: string;
  tip: string;
  defaultColorMode: ColorMode;
  featured?: boolean;
}

export const DEFAULT_DEMO_ID: DemoId = "la-public";

export const PUBLIC_DEMO_DISCLOSURE =
  "公网演示包含 USGS 公开数据及作者私有的 1000 万点实扫数据（坐标已做脱敏偏移，无真实坐标与个人身份信息）。";

export const DEMO_DATASETS: DemoDataset[] = [
  {
    id: "la-public",
    name: "LA 城市航测",
    shortName: "LA 126K",
    metaFile: "demo-public-v1.json",
    cloudFile: "demo-public-v1.cloud",
    rawPoints: 126_971,
    displayPoints: 29_925,
    bytes: 239_400,
    badge: "USGS 公开数据 · 默认",
    description: "城市航测 · 建筑与街区",
    note: "公开数据 · 轻量首屏",
    sourceLabel: "LA Downtown 公开数据",
    rawLabel: "原始点云",
    loadingTitle: "正在装载城市航测样例",
    loadingSub: "USGS 公开点云 · 浏览器本地处理",
    tip: "首次加载约 239 KB，之后会使用浏览器缓存。",
    defaultColorMode: "height",
  },
  {
    id: "indoor-10m",
    name: "室内实扫 · 10M",
    shortName: "实扫 10M",
    metaFile: "demo-indoor-10m-v1.json",
    cloudFile: "demo-indoor-10m-v1.cloud",
    rawPoints: 10_003_383,
    displayPoints: 1_301_044,
    bytes: 10_408_352,
    badge: "千万级实扫数据演示",
    description: "室内实扫 · 强度 / HAG 分层 · 无 RGB",
    note: "坐标已脱敏 · 千万级原始点",
    sourceLabel: "私有实扫 · 坐标脱敏",
    rawLabel: "原始点云",
    loadingTitle: "正在装载千万级实扫场景",
    loadingSub: "正在加载千万级真实实扫数据，展示 8 线程并发去噪...",
    tip: "首次加载约 10.4 MB，之后会缓存；坐标已脱敏，处理全程在本地完成。",
    defaultColorMode: "hag",
    featured: true,
  },
  {
    id: "slice-50k",
    name: "D0 局部切片 · 50K",
    shortName: "切片 50K",
    metaFile: "demo-slice-50k-v1.json",
    cloudFile: "demo-slice-50k-v1.cloud",
    rawPoints: 50_000,
    displayPoints: 50_000,
    bytes: 400_000,
    badge: "D0 局部切片 · 快速测试",
    description: "局部切片 · 快速验证交互与着色",
    note: "D0 局部切片 · 不是独立设备件",
    sourceLabel: "D0 局部切片",
    rawLabel: "切片点",
    loadingTitle: "正在装载 50K 快速切片",
    loadingSub: "D0 局部切片 · 快速验证交互与着色",
    tip: "首次加载约 400 KB，适合低带宽或低内存设备。",
    defaultColorMode: "hag",
  },
];

const QUERY_VALUE: Record<DemoId, string> = {
  "la-public": "la",
  "indoor-10m": "indoor-10m",
  "slice-50k": "slice-50k",
};

const QUERY_ID: Record<string, DemoId> = {
  la: "la-public",
  "la-public": "la-public",
  "indoor-10m": "indoor-10m",
  "slice-50k": "slice-50k",
};

export function demoById(id: DemoId): DemoDataset {
  return DEMO_DATASETS.find((d) => d.id === id) ?? DEMO_DATASETS[0];
}

export function datasetFromQuery(search = window.location.search): DemoId | null {
  const value = new URLSearchParams(search).get("dataset");
  return value ? QUERY_ID[value] ?? null : null;
}

export function datasetUrl(id: DemoId): string {
  const url = new URL(window.location.href);
  if (id === DEFAULT_DEMO_ID) {
    url.searchParams.delete("dataset");
  } else {
    url.searchParams.set("dataset", QUERY_VALUE[id]);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

export function formatBytes(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
  if (n >= 1_000) return `${Math.round(n / 1_000)} KB`;
  return `${n} B`;
}