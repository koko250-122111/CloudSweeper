import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(TOOL_DIR, "..");
const REPO_DIR = path.resolve(APP_DIR, "..");
const OUT_DIR = path.join(REPO_DIR, "docs", "screenshots");
const DEMO_URL = process.env.DEMO_URL ?? "http://127.0.0.1:5199/";
const PORT = 5199;
const WIDTH = 1440;
const HEIGHT = 900;
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
  console.log(`[demo] ${message}`);
}

async function serverAlive(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1200) });
    return response.ok;
  } catch {
    return false;
  }
}

async function ensureServer() {
  if (await serverAlive(DEMO_URL)) {
    log(`using existing dev server at ${DEMO_URL}`);
    return null;
  }
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const child = spawn(npm, ["run", "dev", "--", "--port", String(PORT)], {
    cwd: APP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.on("data", (chunk) => {
    const text = String(chunk).trim();
    if (text) log(`vite: ${text.split("\n").at(-1)}`);
  });
  child.stderr.on("data", (chunk) => {
    const text = String(chunk).trim();
    if (text) log(`vite stderr: ${text.split("\n").at(-1)}`);
  });
  for (let i = 0; i < 120; i++) {
    if (await serverAlive(DEMO_URL)) {
      log(`started dev server at ${DEMO_URL}`);
      return child;
    }
    await sleep(250);
  }
  child.kill();
  throw new Error("Vite dev server did not become ready");
}

function resolveEdge() {
  const found = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error("Microsoft Edge not found");
  return found;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result;
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.errors = [];
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) {
        if (message.method === "Runtime.exceptionThrown") {
          this.errors.push(message.params.exceptionDetails?.text ?? "runtime exception");
        }
        if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
          const text = message.params.args
            .map((arg) => arg.value ?? arg.description ?? "")
            .join(" ")
            .trim();
          if (text) this.errors.push(text);
        }
        const handler = this.handlers.get(message.method);
        if (handler) handler(message.params);
        return;
      }
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result);
    };
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, handler) {
    this.handlers.set(method, handler);
  }
}

const OVERLAY_SOURCE = `
(() => {
  if (window.__csDemo) return;

  function install() {
    if (window.__csDemo) return;
    if (!document.body) {
      setTimeout(install, 16);
      return;
    }

    const style = document.createElement("style");
    style.id = "cs-demo-style";
    style.textContent = \`
      html { background: #05070d; }
      #cs-demo-progress {
        position: fixed; left: 0; top: 0; height: 2px; width: 0%;
        z-index: 2147483647; pointer-events: none;
        background: linear-gradient(90deg, #2dd4bf, #38bdf8 58%, #fbbf24);
        box-shadow: 0 0 14px rgba(45, 212, 191, 0.55);
        transition: width 650ms cubic-bezier(0.22, 0.8, 0.24, 1);
      }
      #cs-demo-cursor {
        position: fixed; left: 860px; top: 680px; width: 26px; height: 26px;
        z-index: 2147483646; pointer-events: none; opacity: 0;
        transition: left 90ms linear, top 90ms linear, opacity 240ms ease;
        filter: drop-shadow(0 2px 7px rgba(0, 0, 0, 0.75));
      }
      #cs-demo-cursor.is-visible { opacity: 1; }
      #cs-demo-cursor .cs-ring {
        position: absolute; inset: 3px; border-radius: 999px;
        border: 1.6px solid rgba(255, 255, 255, 0.95);
        background: rgba(13, 30, 42, 0.38);
        box-shadow: 0 0 0 2px rgba(3, 10, 18, 0.55), inset 0 0 8px rgba(94, 234, 212, 0.32);
      }
      #cs-demo-cursor .cs-dot {
        position: absolute; left: 11px; top: 11px; width: 4px; height: 4px;
        border-radius: 999px; background: #5eead4;
        box-shadow: 0 0 7px rgba(94, 234, 212, 0.9);
      }
      .cs-ripple {
        position: fixed; width: 22px; height: 22px; margin-left: -11px; margin-top: -11px;
        z-index: 2147483645; pointer-events: none; border-radius: 999px;
        border: 2px solid rgba(94, 234, 212, 0.9);
        animation: csDemoRipple 560ms cubic-bezier(0.16, 0.8, 0.3, 1) forwards;
      }
      @keyframes csDemoRipple {
        0% { opacity: 1; transform: scale(0.55); }
        100% { opacity: 0; transform: scale(2.35); }
      }
      #cs-demo-caption {
        --cs-accent: #2dd4bf;
        position: fixed; left: 50%; top: 86px; width: 690px;
        z-index: 2147483644; pointer-events: none;
        padding: 15px 22px 15px 25px; border-radius: 14px;
        color: #eef7fc;
        background: linear-gradient(135deg, rgba(5, 12, 22, 0.94), rgba(8, 21, 32, 0.88));
        border: 1px solid color-mix(in srgb, var(--cs-accent) 28%, transparent);
        box-shadow: 0 24px 70px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.055);
        backdrop-filter: blur(18px);
        opacity: 0; transform: translate(-50%, 12px) scale(0.988);
        transition: opacity 360ms ease, transform 460ms cubic-bezier(0.18, 0.82, 0.22, 1);
        font-family: "Inter", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        overflow: hidden;
      }
      #cs-demo-caption::before {
        content: ""; position: absolute; left: 0; top: 13px; bottom: 13px; width: 3px;
        border-radius: 0 3px 3px 0; background: var(--cs-accent);
        box-shadow: 0 0 18px color-mix(in srgb, var(--cs-accent) 60%, transparent);
      }
      #cs-demo-caption::after {
        content: ""; position: absolute; inset: 0; pointer-events: none;
        background: radial-gradient(120% 140% at 0% 0%, color-mix(in srgb, var(--cs-accent) 8%, transparent), transparent 55%);
      }
      #cs-demo-caption.is-on { opacity: 1; transform: translate(-50%, 0) scale(1); }
      #cs-demo-caption .cs-kicker {
        position: relative; z-index: 1; display: flex; align-items: center; gap: 9px;
        font-family: "SF Mono", "JetBrains Mono", "Cascadia Mono", Consolas, monospace;
        font-size: 9.5px; font-weight: 700; letter-spacing: 0.18em; text-transform: uppercase;
        color: var(--cs-accent);
      }
      #cs-demo-caption .cs-kicker-dot {
        width: 5px; height: 5px; border-radius: 99px; background: var(--cs-accent);
        box-shadow: 0 0 10px color-mix(in srgb, var(--cs-accent) 80%, transparent);
      }
      #cs-demo-caption .cs-kicker-line {
        flex: 1; height: 1px; margin-left: 3px;
        background: linear-gradient(90deg, color-mix(in srgb, var(--cs-accent) 32%, transparent), transparent);
      }
      #cs-demo-caption .cs-kicker-badge {
        font-size: 8.5px; letter-spacing: 0.15em; color: rgba(189, 208, 221, 0.52);
      }
      #cs-demo-caption .cs-title {
        position: relative; z-index: 1; margin-top: 7px;
        font-size: 20px; line-height: 1.45; font-weight: 650; letter-spacing: 0.006em;
        color: #f2f9ff; text-wrap: balance;
      }
      #cs-demo-caption .cs-sub {
        position: relative; z-index: 1; margin-top: 5px;
        font-size: 11.5px; line-height: 1.65; font-weight: 400; color: #9eb4c6;
      }
    \`;
    document.documentElement.appendChild(style);

    const progress = document.createElement("div");
    progress.id = "cs-demo-progress";
    document.body.appendChild(progress);

    const cursor = document.createElement("div");
    cursor.id = "cs-demo-cursor";
    cursor.innerHTML = '<span class="cs-ring"></span><span class="cs-dot"></span>';
    document.body.appendChild(cursor);

    const caption = document.createElement("div");
    caption.id = "cs-demo-caption";
    caption.innerHTML =
      '<div class="cs-kicker"><span class="cs-kicker-dot"></span><span class="cs-kicker-label"></span>' +
      '<span class="cs-kicker-line"></span><span class="cs-kicker-badge">LOCAL · WASM</span></div>' +
      '<div class="cs-title"></div><div class="cs-sub"></div>';
    document.body.appendChild(caption);

    let hideTimer = null;
    window.__csDemo = {
      show() {
        cursor.classList.add("is-visible");
      },
      move(x, y, ms) {
        cursor.style.transitionDuration = String(ms || 0) + "ms, " + String(ms || 0) + "ms, 240ms";
        cursor.style.left = String(x) + "px";
        cursor.style.top = String(y) + "px";
      },
      ripple(x, y) {
        const ring = document.createElement("span");
        ring.className = "cs-ripple";
        ring.style.left = String(x) + "px";
        ring.style.top = String(y) + "px";
        document.body.appendChild(ring);
        setTimeout(() => ring.remove(), 650);
      },
      caption(data) {
        clearTimeout(hideTimer);
        caption.classList.remove("is-on");
        hideTimer = setTimeout(() => {
          caption.style.setProperty("--cs-accent", data.accent || "#2dd4bf");
          caption.querySelector(".cs-kicker-label").textContent = data.kicker || "";
          caption.querySelector(".cs-kicker-badge").textContent = data.badge || "LOCAL · WASM";
          caption.querySelector(".cs-title").textContent = data.title || "";
          caption.querySelector(".cs-sub").textContent = data.sub || "";
          caption.classList.add("is-on");
        }, 170);
      },
      hideCaption() {
        clearTimeout(hideTimer);
        caption.classList.remove("is-on");
      },
      progress(value) {
        progress.style.width = Math.max(0, Math.min(100, value)) + "%";
      },
      hide() {
        document.getElementById("cs-demo-style")?.setAttribute("media", "not all");
        cursor.style.display = "none";
      },
    };

    window.__csDemo.progress(1);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", install, { once: true });
  } else {
    install();
  }
})();
`;

async function waitForDebugger(port) {
  for (let i = 0; i < 160; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return;
    } catch {}
    await sleep(200);
  }
  throw new Error("Edge DevTools endpoint did not become ready");
}

async function connect(port) {
  const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
    method: "PUT",
  }).then((response) => response.json());
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  return new CDP(ws);
}

function createRecorder(cdp, frameDir) {
  const frames = [];
  let stopped = false;
  cdp.on("Page.screencastFrame", (params) => {
    const index = frames.length;
    const file = path.join(frameDir, `frame-${String(index).padStart(5, "0")}.jpg`);
    fs.writeFileSync(file, Buffer.from(params.data, "base64"));
    frames.push({ file, timestamp: params.metadata.timestamp });
    cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
  });
  return {
    async start() {
      await cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: 90,
        maxWidth: WIDTH,
        maxHeight: HEIGHT,
        everyNthFrame: 1,
      });
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await cdp.send("Page.stopScreencast").catch(() => {});
      await sleep(120);
      return { frames, stopTimestamp: Date.now() / 1000 };
    },
  };
}

function writeConcatFile(frames, stopTimestamp, listFile) {
  if (frames.length < 3) throw new Error(`Not enough screencast frames: ${frames.length}`);
  const lines = [];
  for (let i = 0; i < frames.length; i++) {
    const from = frames[i].timestamp;
    const to = i + 1 < frames.length ? frames[i + 1].timestamp : stopTimestamp;
    const duration = Math.max(0.004, to - from);
    const file = frames[i].file.replace(/\\/g, "/").replace(/'/g, "'\\''");
    lines.push(`file '${file}'`);
    lines.push(`duration ${duration.toFixed(6)}`);
  }
  fs.writeFileSync(listFile, `${lines.join("\n")}\n`, "utf8");
}

function encodeVideo(listFile, output, duration) {
  run("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listFile,
    "-t",
    duration.toFixed(3),
    "-vf",
    "fps=30,format=yuv420p",
    "-pix_fmt",
    "yuv420p",
    "-color_range",
    "tv",
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "20",
    "-profile:v",
    "high",
    "-level",
    "4.1",
    "-movflags",
    "+faststart",
    "-an",
    "-r",
    "30",
    output,
  ]);
}

function probeVideo(file) {
  const result = run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "format=duration,size:stream=width,height,codec_name,pix_fmt,r_frame_rate",
    "-of",
    "json",
    file,
  ]);
  return JSON.parse(result.stdout);
}

async function main() {
  const edge = resolveEdge();
  if (run("ffmpeg", ["-version"]).stdout.includes("not found")) throw new Error("ffmpeg missing");
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const serverProcess = await ensureServer();
  const frameDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloudsweeper-demo-frames-"));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloudsweeper-demo-profile-"));
  const debugPort = 9400 + Math.floor(Math.random() * 300);
  const edgeProcess = spawn(
    edge,
    [
      "--headless=new",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-extensions",
      "--disable-component-extensions-with-background-pages",
      "--disable-features=msEdgeSyncConfirmation,msEdgeSyncPromo,msEdgeFirstRunExperience",
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader",
      "--hide-scrollbars",
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdio: "ignore", windowsHide: true },
  );

  let cdp = null;
  let recorder = null;
  let exitCode = 0;

  try {
    await waitForDebugger(debugPort);
    cdp = await connect(debugPort);
    log(`Edge ready on CDP :${debugPort}`);

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Emulation.setEmulatedMedia", { features: [] });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: OVERLAY_SOURCE });

    const evalJs = async (expression) => {
      const result = await cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      }
      return result.result.value;
    };

    const EL = {
      enter: `[...document.querySelectorAll("button")].find((b) => b.textContent.includes("进入工作台"))`,
      profilerHead: `document.querySelector(".profiler-head")`,
      profilerMetric: `document.querySelectorAll(".profiler-metric")[1]`,
      profilerSplit: `document.querySelector(".profiler-split")`,
      hag: `[...document.querySelectorAll(".segmented button")].find((b) => b.textContent.trim() === "离地分层")`,
      height: `[...document.querySelectorAll(".segmented button")].find((b) => b.textContent.trim() === "高度")`,
      overview: `[...document.querySelectorAll(".preset-row button")].find((b) => b.textContent.trim() === "总览")`,
      hagLegend: `document.querySelector(".legend-wrap-hag")`,
      candidateClean: `(() => { const card = [...document.querySelectorAll(".candidate-card")].find((c) => c.textContent.includes("离地异常层")); return card?.querySelector(".mini-btn-danger"); })()`,
      undoToolbar: `document.querySelector('button[title^="撤销"]')`,
      candidateTab: `[...document.querySelectorAll(".panel-tab")].find((b) => b.textContent.includes("初审建议"))`,
      commandTab: `[...document.querySelectorAll(".panel-tab")].find((b) => b.textContent.includes("AI 指令"))`,
      commandInput: `document.querySelector(".command-input")`,
      commandSubmit: `document.querySelector('button[aria-label="生成清理方案"]')`,
      commandCancel: `[...document.querySelectorAll(".command-plan-actions button")].find((b) => b.textContent.trim() === "取消")`,
      exportButton: `document.querySelector(".export-btn")`,
      exportLas: `document.querySelectorAll(".export-option")[0]`,
      exportPly: `document.querySelectorAll(".export-option")[1]`,
      exportClose: `document.querySelector(".export-modal .modal-x")`,
    };

    const rectOf = async (expression) => {
      const rect = await evalJs(`(() => {
        const el = ${expression};
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
      })()`);
      if (!rect || rect.w <= 0 || rect.h <= 0) throw new Error(`Element not visible: ${expression}`);
      return rect;
    };

    let pointer = { x: 860, y: 680 };
    const movePointer = async (x, y, duration = 520) => {
      const from = { ...pointer };
      pointer = { x, y };
      await evalJs(`window.__csDemo.move(${x}, ${y}, ${duration})`);
      const steps = Math.max(5, Math.min(20, Math.round(duration / 34)));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        void cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: from.x + (x - from.x) * t,
          y: from.y + (y - from.y) * t,
          buttons: 0,
        }).catch(() => {});
        await sleep(duration / steps);
      }
    };

    const click = async (expression, { settle = 320, move = 460 } = {}) => {
      const rect = await rectOf(expression);
      await movePointer(rect.cx, rect.cy, move);
      await sleep(100);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: rect.cx,
        y: rect.cy,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      await evalJs(`window.__csDemo.ripple(${rect.cx}, ${rect.cy})`);
      await sleep(85);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: rect.cx,
        y: rect.cy,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
      await sleep(settle);
      return rect;
    };

    const wheel = async (deltaY) => {
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: 700,
        y: 480,
        deltaX: 0,
        deltaY,
      });
    };

    const drag = async (from, to, duration) => {
      await movePointer(from.x, from.y, 420);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: from.x,
        y: from.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      await evalJs(`window.__csDemo.move(${to.x}, ${to.y}, ${duration})`);
      const steps = Math.max(18, Math.min(90, Math.round(duration / 70)));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        void cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: from.x + (to.x - from.x) * t,
          y: from.y + (to.y - from.y) * t,
          buttons: 1,
        }).catch(() => {});
        await sleep(duration / steps);
      }
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: to.x,
        y: to.y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
      pointer = { ...to };
      await sleep(220);
    };

    const caption = async (kicker, title, sub, accent = "#2dd4bf", badge = "LOCAL · WASM") => {
      await evalJs(
        `window.__csDemo.caption(${JSON.stringify({ kicker, title, sub, accent, badge })})`,
      );
    };

    const progress = async (value) => {
      await evalJs(`window.__csDemo.progress(${value})`);
    };

    const readState = async () => {
      return evalJs(`(() => {
        const stats = document.querySelector(".stats-pill")?.innerText ?? "";
        const alive = Number((stats.match(/保留\\s*([\\d,]+)/)?.[1] ?? "0").replace(/,/g, ""));
        const deleted = Number((stats.match(/已清理\\s*([\\d,]+)/)?.[1] ?? "0").replace(/,/g, ""));
        const profiler = document.querySelector(".profiler");
        const card = [...document.querySelectorAll(".candidate-card")].find((c) => c.textContent.includes("离地异常层"));
        const plan = document.querySelector(".command-plan");
        return {
          alive,
          deleted,
          profilerOpen: profiler?.classList.contains("is-open") ?? false,
          candidate: card?.innerText ?? null,
          plan: plan?.innerText ?? null,
          input: document.querySelector(".command-input")?.value ?? null,
          toast: document.querySelector(".toast")?.innerText ?? null,
        };
      })()`);
    };

    await cdp.send("Page.navigate", { url: DEMO_URL });
    await sleep(420);
    recorder = createRecorder(cdp, frameDir);
    await recorder.start();
    log("screencast started");

    const introPollStart = Date.now();
    let introAt = null;
    while (Date.now() - introPollStart < 30000) {
      const status = await evalJs(`(() => ({
        intro: !!document.querySelector(".intro-modal"),
        error: document.querySelector(".loading-screen")?.innerText ?? "",
      }))()`);
      if (status.intro) {
        introAt = Date.now();
        break;
      }
      if (status.error && (status.error.includes("失败") || status.error.includes("无法"))) {
        throw new Error(`App load failed: ${status.error.slice(0, 220)}`);
      }
      await sleep(180);
    }
    if (!introAt) throw new Error("Intro modal did not appear");
    log(`intro ready; recording timeline starts now (${((introAt - introPollStart) / 1000).toFixed(1)}s after navigation)`);

    const at = (seconds) => introAt + seconds * 1000;
    const waitUntil = async (seconds) => {
      const remaining = at(seconds) - Date.now();
      if (remaining > 0) await sleep(remaining);
    };
    const mark = (label) => {
      log(`timeline +${((Date.now() - introAt) / 1000).toFixed(1)}s · ${label}`);
    };

    await evalJs(`window.__csDemo.show()`);
    await progress(3);
    await waitUntil(7.0);
    const enterRect = await rectOf(EL.enter);
    await movePointer(enterRect.cx, enterRect.cy, 850);
    await waitUntil(8.8);
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: enterRect.cx,
      y: enterRect.cy,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await evalJs(`window.__csDemo.ripple(${enterRect.cx}, ${enterRect.cy})`);
    await sleep(90);
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: enterRect.cx,
      y: enterRect.cy,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await sleep(900);
    mark("workbench opened");

    await waitUntil(10.6);
    await progress(8);
    await caption(
      "01 · WORKBENCH",
      "浏览器里的点云清理工作台",
      "公开 LA Downtown 演示数据 · 126,971 原始点 · 本地 WASM 初筛完成",
      "#2dd4bf",
    );
    await waitUntil(11.8);
    await click(EL.overview, { settle: 700, move: 350 });
    await wheel(-220);
    await sleep(420);
    await wheel(-180);
    await sleep(600);
    await waitUntil(13.4);
    await drag({ x: 760, y: 480 }, { x: 858, y: 420 }, 5200);
    await waitUntil(20.2);

    await progress(20);
    await caption(
      "02 · PERFORMANCE",
      "全流程耗时，一屏尽览",
      "WASM 去噪墙钟、并发线程、峰值内存与分阶段耗时实时可见。",
      "#38bdf8",
    );
    await waitUntil(21.4);
    await click(EL.profilerHead, { settle: 620 });
    await waitUntil(23.6);
    await click(EL.profilerHead, { settle: 620 });
    await waitUntil(25.6);
    await click(EL.profilerMetric, { settle: 260, move: 520 });
    await waitUntil(26.7);
    await click(EL.profilerSplit, { settle: 260, move: 480 });
    await waitUntil(28.4);
    await movePointer(710, 390, 700);
    await waitUntil(29.6);
    mark("profiler chapter done");

    await progress(34);
    await click(EL.overview, { settle: 900, move: 500 });
    await caption(
      "03 · HAG EVIDENCE",
      "逐点离地高度，看清分层结构",
      "以局部地面为基准计算 HAG；切到离地分层，异常高度一眼可见。",
      "#fbbf24",
    );
    await waitUntil(31.6);
    await click(EL.hag, { settle: 1000 });
    await waitUntil(33.2);
    await drag({ x: 720, y: 500 }, { x: 610, y: 440 }, 6200);
    await waitUntil(40.0);
    await click(EL.hagLegend, { settle: 500, move: 600 });
    await waitUntil(44.0);
    mark("HAG orbit done");

    await progress(48);
    await click(EL.overview, { settle: 900, move: 500 });
    await caption(
      "03 · HAG EVIDENCE",
      "基于局部 HAG 模态，精准识别 460 点离地异常噪点",
      "定位确认后清理；所有删除与恢复都可撤销。",
      "#fbbf24",
    );
    await waitUntil(46.5);
    const beforeClean = await readState();
    if (!beforeClean.candidate?.includes("460")) {
      throw new Error(`Unexpected candidate card: ${beforeClean.candidate}`);
    }
    await click(EL.candidateClean, { settle: 1000, move: 620 });
    const afterClean = await readState();
    if (afterClean.deleted !== 460 || afterClean.alive !== beforeClean.alive - 460) {
      throw new Error(`Clean verification failed: ${JSON.stringify({ beforeClean, afterClean })}`);
    }
    log(`cleaned 460 points; alive ${afterClean.alive}`);
    mark("candidate cleaned");
    await waitUntil(50.2);
    await movePointer(1100, 40, 700);
    await waitUntil(56.6);

    await progress(58);
    await click(EL.undoToolbar, { settle: 800, move: 780 });
    const afterUndo = await readState();
    if (afterUndo.deleted !== 0 || afterUndo.alive !== beforeClean.alive) {
      throw new Error(`Undo verification failed: ${JSON.stringify(afterUndo)}`);
    }
    await caption(
      "03 · REVERSIBLE",
      "清理可逆，460 点完整恢复",
      "一次撤销回到初始状态；没有不可逆的自动删除。",
      "#2dd4bf",
    );
    mark("undo verified");
    await waitUntil(63.4);

    await progress(66);
    await caption(
      "04 · NATURAL LANGUAGE",
      "一句话，把清理意图说清楚",
      "输入「清理离地异常层」，本地规则即时生成方案，不调用云端模型。",
      "#a78bfa",
    );
    await waitUntil(64.9);
    await click(EL.commandTab, { settle: 650, move: 450 });
    await waitUntil(66.8);
    await click(EL.commandInput, { settle: 360, move: 520 });
    const command = "清理离地异常层";
    for (const char of command) {
      await cdp.send("Input.insertText", { text: char });
      await sleep(118);
    }
    const inputValue = await evalJs(`document.querySelector(".command-input")?.value ?? null`);
    if (inputValue !== command) {
      await evalJs(`(() => {
        const input = document.querySelector(".command-input");
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, ${JSON.stringify(command)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    }
    await waitUntil(70.6);
    await click(EL.commandSubmit, { settle: 900, move: 500 });
    const planState = await readState();
    if (!planState.plan?.includes("460")) {
      throw new Error(`Command plan verification failed: ${JSON.stringify(planState)}`);
    }
    log("command plan generated: 460 points");
    mark("command plan ready");
    await waitUntil(72.4);

    await progress(74);
    await caption(
      "05 · SAFETY GUARDRAIL",
      "先看方案，再决定执行",
      "定位预览、执行或取消；取消即零改动，不会偷偷删点。",
      "#fb7185",
    );
    await waitUntil(81.8);
    await click(EL.commandCancel, { settle: 900, move: 720 });
    const afterCancel = await readState();
    if (afterCancel.deleted !== 0 || afterCancel.plan !== null) {
      throw new Error(`Cancel verification failed: ${JSON.stringify(afterCancel)}`);
    }
    log("plan cancelled with zero changes");
    mark("plan cancelled");
    await waitUntil(85.2);

    await progress(84);
    await caption(
      "06 · DELIVERY",
      "全分辨率导出，直接交付",
      "LAS 1.2 / 二进制 PLY · 坐标、强度与 RGB 完整保留 · 浏览器本地生成",
      "#38bdf8",
    );
    await waitUntil(86.4);
    await click(EL.exportButton, { settle: 850, move: 620 });
    const modalText = await evalJs(`document.querySelector(".export-modal")?.innerText ?? null`);
    if (!modalText?.includes("29,925") || !modalText?.includes("浏览器本地生成文件")) {
      throw new Error(`Export modal verification failed: ${modalText}`);
    }
    await waitUntil(88.7);
    const lasRect = await rectOf(EL.exportLas);
    await movePointer(lasRect.cx, lasRect.cy, 520);
    await waitUntil(90.3);
    const plyRect = await rectOf(EL.exportPly);
    await movePointer(plyRect.cx, plyRect.cy, 520);
    await waitUntil(91.8);
    await movePointer(650, 520, 650);
    await waitUntil(93.5);
    await click(EL.exportClose, { settle: 750, move: 600 });
    await waitUntil(95.7);
    mark("export chapter done");

    await progress(93);
    await click(EL.overview, { settle: 900, move: 520 });
    await caption(
      "LOCAL-FIRST",
      "所有点云处理，都留在浏览器里",
      "Rust/WASM 并发内核 · 全分辨率 LAS / PLY 导出 · 文件不上传",
      "#2dd4bf",
      "CLOUDSWEEPER · 2026",
    );
    await waitUntil(98.4);
    await drag({ x: 690, y: 460 }, { x: 800, y: 520 }, 9200);
    await waitUntil(111.6);
    await evalJs(`window.__csDemo.hideCaption()`);
    await progress(100);
    await movePointer(860, 430, 900);
    await waitUntil(115.4);

    const recording = await recorder.stop();
    log(`screencast stopped; ${recording.frames.length} timestamped frames`);

    await evalJs(`window.__csDemo.hide()`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 800, y: 730, buttons: 0 });
    await sleep(400);

    const stillProfiler = path.join(OUT_DIR, "demo-01-profiler.png");
    const stillHag = path.join(OUT_DIR, "demo-02-hag.png");
    const stillRestored = path.join(OUT_DIR, "demo-03-restored.png");

    const directClick = async (expression) => {
      const ok = await evalJs(`(() => { const el = ${expression}; if (!el) return false; el.click(); return true; })()`);
      if (!ok) throw new Error(`Cannot click hidden element: ${expression}`);
      await sleep(700);
    };

    await evalJs(`(() => {
      const profiler = document.querySelector(".profiler");
      if (!profiler?.classList.contains("is-open")) document.querySelector(".profiler-head")?.click();
      const candidates = [...document.querySelectorAll(".panel-tab")].find((b) => b.textContent.includes("初审建议"));
      candidates?.click();
      const height = [...document.querySelectorAll(".segmented button")].find((b) => b.textContent.trim() === "高度");
      height?.click();
      [...document.querySelectorAll(".preset-row button")].find((b) => b.textContent.trim() === "总览")?.click();
    })()`);
    await sleep(1400);
    const stillShot = async (file, settle = 500) => {
      await sleep(settle);
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      fs.writeFileSync(file, Buffer.from(data, "base64"));
      log(`saved ${path.relative(REPO_DIR, file)}`);
    };
    await stillShot(stillProfiler);

    await directClick(EL.hag);
    await sleep(900);
    await stillShot(stillHag);

    await directClick(EL.candidateTab);
    await directClick(EL.candidateClean);
    await sleep(350);
    await directClick(EL.undoToolbar);
    await sleep(420);
    await stillShot(stillRestored, 0);

    const finalState = await readState();
    if (finalState.deleted !== 0) throw new Error("Restored screenshot state is not clean");

    const listFile = path.join(frameDir, "frames.txt");
    writeConcatFile(recording.frames, recording.stopTimestamp, listFile);
    const videoFile = path.join(OUT_DIR, "demo.mp4");
    const recordedDuration = Math.max(
      1,
      recording.stopTimestamp - recording.frames[0].timestamp,
    );
    log(`encoding H.264 MP4 with ffmpeg · ${recordedDuration.toFixed(2)} s…`);
    encodeVideo(listFile, videoFile, recordedDuration);
    const probe = probeVideo(videoFile);
    const sizeMb = (Number(probe.format.size) / 1024 / 1024).toFixed(2);
    const duration = Number(probe.format.duration);
    log("");
    log("========== DEMO READY ==========");
    log(`video      ${path.relative(REPO_DIR, videoFile)}`);
    log(`size       ${sizeMb} MiB (${probe.format.size} bytes)`);
    log(`duration   ${duration.toFixed(2)} s`);
    log(`video      ${probe.streams[0].codec_name} ${probe.streams[0].width}x${probe.streams[0].height} @ ${probe.streams[0].r_frame_rate} · ${probe.streams[0].pix_fmt}`);
    log(`keyframes  ${path.relative(REPO_DIR, stillProfiler)}`);
    log(`           ${path.relative(REPO_DIR, stillHag)}`);
    log(`           ${path.relative(REPO_DIR, stillRestored)}`);
    log(`before     alive ${beforeClean.alive} / deleted ${beforeClean.deleted}`);
    log(`after clean alive ${afterClean.alive} / deleted ${afterClean.deleted}`);
    log(`after undo alive ${afterUndo.alive} / deleted ${afterUndo.deleted}`);
    log(`console    ${cdp.errors.length ? `${cdp.errors.length} error(s)` : "no runtime errors"}`);
    if (cdp.errors.length) {
      for (const error of cdp.errors.slice(0, 8)) log(`  ! ${error}`);
    }

    if (!process.env.KEEP_DEMO_FRAMES) {
      fs.rmSync(frameDir, { recursive: true, force: true });
    } else {
      log(`frames kept at ${frameDir}`);
    }
  } catch (error) {
    exitCode = 1;
    console.error(`[demo] FAILED: ${error.stack ?? error.message}`);
    console.error(`[demo] frames retained at ${frameDir}`);
    throw error;
  } finally {
    try { cdp?.ws.close(); } catch {}
    killTree(edgeProcess.pid);
    killTree(serverProcess?.pid);
    await sleep(800);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
    process.exitCode = exitCode;
  }
}

main().catch(() => {
  process.exitCode = 1;
});