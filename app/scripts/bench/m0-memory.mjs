/**
 * app/scripts/bench/m0-memory.mjs · M0 测量 CLI
 *
 * 用法：
 *   node scripts/bench/m0-memory.mjs --mode node    --las <file.las> --out docs/bench/m0-node.json
 *   node scripts/bench/m0-memory.mjs --mode browser --las <file.las> --out docs/bench/m0-browser.json \
 *        --url http://127.0.0.1:4173/ --port 9333
 *
 * browser 模式前置：
 *   1) cd app && npm run build && npm run preview -- --port 4173
 *   2) 启动带调试端口的浏览器，例如：
 *      msedge --headless=new --remote-debugging-port=9333 --enable-precise-memory-info \
 *        --user-data-dir=<tmp> http://127.0.0.1:4173/?bench=1
 *
 * node 模式依赖：globalThis.window.setTimeout shim（见下方 installNodeShims）。
 * 若 importCloud.ts 引入的浏览器 API 缺失，打印缺失清单并以退出码 2 结束，
 * 此时改用 --mode browser，不阻塞本 PR。
 */
import fs from "node:fs";
import path from "node:path";
import { openDiskFile } from "./diskFile.mjs";

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const mode = arg("mode", "node");
const lasPath = arg("las");
const outPath = arg("out", "app/.test_bundles/bench/m0-memory.json");
const url = arg("url", "http://127.0.0.1:4173/");
const port = Number(arg("port", "9333"));
const runs = Number(arg("runs", "1"));

if (!lasPath) {
  console.error("missing --las <file.las>");
  process.exit(1);
}

function installNodeShims() {
  const missing = [];
  if (typeof globalThis.window === "undefined") {
    globalThis.window = { setTimeout: (fn, ms) => setTimeout(fn, ms) };
  }
  for (const name of ["DOMException", "TextDecoder", "URLSearchParams", "performance"]) {
    if (typeof globalThis[name] === "undefined") missing.push(name);
  }
  return missing;
}

async function runNodeOnce() {
  const missing = installNodeShims();
  if (missing.length) {
    console.error(`node mode unavailable, missing browser APIs: ${missing.join(", ")}`);
    console.error("fall back to --mode browser");
    process.exit(2);
  }
  const { importPointCloud } = await import("../../src/lib/importCloud.ts");
  const file = openDiskFile(lasPath);
  let peakHeap = process.memoryUsage().heapUsed;
  const timer = setInterval(() => {
    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
  }, 50);
  const t0 = performance.now();
  const cloud = await importPointCloud(file);
  const parseMs = performance.now() - t0;
  clearInterval(timer);
  peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
  file.close();
  return {
    parseMs: Math.round(parseMs),
    peakHeapBytes: peakHeap,
    displayPoints: cloud.count,
    rawPoints: cloud.importInfo?.totalPoints ?? 0,
    voxelSize: cloud.meta.voxelSize,
  };
}

async function runBrowserOnce() {
  const { connect } = await import("./cdp.mjs");
  const s = await connect(port);
  try {
    await s.send("Page.enable");
    await s.send("Runtime.enable");
    await s.send("Performance.enable");
    await s.send("DOM.enable");
    await s.send("Page.navigate", { url: `${url}?bench=1` });

    for (let i = 0; i < 100; i++) {
      const ready = await s.evaluate("document.readyState === 'complete' && !!window.__csBench");
      if (ready) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    // 等默认演示数据集加载完成，否则 reviewable 会被演示的加载抢先标记
    for (let i = 0; i < 300; i++) {
      const settled = await s.evaluate(
        "!!(window.__csBench && window.__csBench.marks.reviewable !== undefined)",
      );
      if (settled) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    await s.evaluate("window.__csBench.marks = {}");

    const { root } = await s.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await s.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: 'input[type="file"]',
    });
    if (!nodeId) throw new Error("file input not found");
    await s.send("DOM.setFileInputFiles", { nodeId, files: [path.resolve(lasPath)] });

    const peak = { jsHeapBytes: 0, wasmBytes: 0, gpuBytes: 0, totalBytes: 0 };
    const fixed = {};
    let marks = {};
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      const state = await s.evaluate(
        "JSON.stringify({ marks: window.__csBench.marks, mem: window.__csBench.memory() })",
      );
      const parsed = JSON.parse(state);
      marks = parsed.marks;
      const m = parsed.mem;
      const total = m.jsHeapBytes + m.wasmBytes + m.gpuBytes;
      peak.jsHeapBytes = Math.max(peak.jsHeapBytes, m.jsHeapBytes);
      peak.wasmBytes = Math.max(peak.wasmBytes, m.wasmBytes);
      peak.gpuBytes = Math.max(peak.gpuBytes, m.gpuBytes);
      peak.totalBytes = Math.max(peak.totalBytes, total);
      if (marks["ingest.done"] !== undefined && !fixed.atIngestDone) fixed.atIngestDone = m;
      if (marks["reviewable"] !== undefined && !fixed.atReviewable) fixed.atReviewable = m;
      if (
        marks["reviewable"] !== undefined &&
        marks["ingest.done"] !== undefined &&
        marks["first-frame"] !== undefined
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (
      marks["reviewable"] === undefined ||
      marks["ingest.done"] === undefined ||
      marks["first-frame"] === undefined
    ) {
      throw new Error(`marks incomplete; marks=${JSON.stringify(marks)}`);
    }

    const metrics = await s.send("Performance.getMetrics");
    const heap = metrics.metrics.find((m) => m.name === "JSHeapUsedSize");
    const final = JSON.parse(await s.evaluate("JSON.stringify(window.__csBench.memory())"));
    return { marks, peak, fixed, final, cdpJsHeapUsedSize: heap?.value ?? 0 };
  } finally {
    s.close();
  }
}

const results = [];
for (let i = 0; i < runs; i++) {
  results.push(mode === "browser" ? await runBrowserOnce() : await runNodeOnce());
}

const payload = { mode, las: path.basename(lasPath), runs: results };
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
console.log(JSON.stringify(payload, null, 2));
console.log(`written ${outPath}`);
