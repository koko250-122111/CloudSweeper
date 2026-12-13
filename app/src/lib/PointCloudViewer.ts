/*!
 * CloudSweeper · 点云清道夫 — 2026 Qoder 高校创造力大赛参赛作品
 * © 2026 CloudSweeper. All rights reserved.
 * 本代码包含本项目特有的算法逻辑，未经作者书面授权，禁止用于任何比赛、商业产品或参赛作品抄袭。
 * Build mark: CS-2026-QODER-ORIGINAL-V1
 */
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type {
  CloudData,
  ColorMode,
  CropMode,
  CropNoiseResult,
  CropState,
  CropViewMode,
  DemoMeta,
  FlagDisplayMode,
  Vec3,
  ViewerState,
} from "./types";

THREE.ColorManagement.enabled = false;

const BASE_VERT = /* glsl */ `
  attribute float aHeight;
  attribute float aIntensity;
  attribute float aAlive;
  attribute float aFlag;
  attribute float aHag;
  attribute vec3 aColor;
  uniform float uSize;
  uniform float uPixelRatio;
  uniform float uViewScale;
  varying float vHeight;
  varying float vIntensity;
  varying float vAlive;
  varying float vFlag;
  varying float vHag;
  varying vec3 vColor;
  void main() {
    vHeight = aHeight;
    vIntensity = aIntensity;
    vAlive = aAlive;
    vFlag = aFlag;
    vHag = aHag;
    vColor = aColor;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float s = uSize * uPixelRatio * uViewScale * (90.0 / max(-mv.z, 1.0));
    gl_PointSize = clamp(s, 1.0, 7.0);
    gl_Position = projectionMatrix * mv;
  }
`;

const BASE_FRAG = /* glsl */ `
  uniform float uColorMode;
  uniform float uFlagMode;
  uniform float uDim;
  varying float vHeight;
  varying float vIntensity;
  varying float vAlive;
  varying float vFlag;
  varying float vHag;
  varying vec3 vColor;
  vec3 ramp(float t) {
    t = clamp(t, 0.0, 1.0);
    vec3 c0 = vec3(0.07, 0.15, 0.36);
    vec3 c1 = vec3(0.04, 0.52, 0.68);
    vec3 c2 = vec3(0.27, 0.78, 0.44);
    vec3 c3 = vec3(1.00, 0.80, 0.22);
    vec3 c4 = vec3(1.00, 0.33, 0.20);
    if (t < 0.25) return mix(c0, c1, t / 0.25);
    if (t < 0.50) return mix(c1, c2, (t - 0.25) / 0.25);
    if (t < 0.75) return mix(c2, c3, (t - 0.50) / 0.25);
    return mix(c3, c4, (t - 0.75) / 0.25);
  }
  vec3 hagBand(float h) {
    if (h < -0.05) return vec3(0.55, 0.25, 0.78);
    if (h < 0.20) return vec3(0.12, 0.37, 0.68);
    if (h < 0.60) return vec3(0.07, 0.62, 0.76);
    if (h < 1.50) return vec3(0.25, 0.80, 0.45);
    if (h < 3.00) return vec3(0.98, 0.78, 0.22);
    if (h < 6.00) return vec3(0.98, 0.46, 0.16);
    return vec3(0.92, 0.22, 0.36);
  }
  vec3 flagColor(float flag) {
    if (flag < 1.5) return vec3(0.96, 0.62, 0.04);
    if (flag < 2.5) return vec3(0.13, 0.83, 0.93);
    return vec3(0.96, 0.45, 0.71);
  }
  void main() {
    if (vAlive < 0.5) discard;
    if (uFlagMode > 1.5 && vFlag > 0.5) discard;
    vec2 c = gl_PointCoord - 0.5;
    if (dot(c, c) > 0.25) discard;
    vec3 col;
    if (uColorMode < 0.5) {
      col = ramp(vHeight);
    } else if (uColorMode < 1.5) {
      col = mix(vec3(0.10, 0.13, 0.18), vec3(1.0, 0.86, 0.55), pow(vIntensity, 0.75));
    } else if (uColorMode < 2.5) {
      col = vColor;
    } else {
      col = hagBand(vHag);
    }
    if (uFlagMode > 0.5 && uFlagMode < 1.5) {
      col = vFlag > 0.5 ? flagColor(vFlag) : col * 0.32;
    }
    gl_FragColor = vec4(col * uDim, 1.0);
  }
`;

const POINT_VERT = /* glsl */ `
  uniform float uSize;
  uniform float uPixelRatio;
  uniform float uViewScale;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = uSize * uPixelRatio * uViewScale;
    gl_Position = projectionMatrix * mv;
  }
`;

const POINT_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    if (dot(c, c) > 0.25) discard;
    gl_FragColor = vec4(uColor, uOpacity);
  }
`;

type CameraPose = { position: Vec3; target: Vec3 };
// Region coordinates are device-normalized (-1..1) from the camera that drew them.
type RectRegion = { kind: "rect"; minX: number; maxX: number; minY: number; maxY: number };
type PolyRegion = { kind: "poly"; points: { x: number; y: number }[] };
type CropRegion = RectRegion | PolyRegion;

export interface ViewerCallbacks {
  onState: (state: ViewerState) => void;
  onCrop: (state: CropState | null) => void;
  onFirstFrame?: () => void;
}

function easeInOutCubic(t: number) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function clearGroup(group: THREE.Group) {
  for (const child of [...group.children]) {
    group.remove(child);
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
  }
}

export class PointCloudViewer {
  private canvas: HTMLCanvasElement;
  private data: CloudData;
  private meta: DemoMeta;
  private callbacks: ViewerCallbacks;

  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private activeCamera: THREE.Camera;
  private controls: OrbitControls;

  private baseGeo: THREE.BufferGeometry;
  private baseMaterial: THREE.ShaderMaterial;
  private basePoints: THREE.Points;
  private highlight: THREE.Points | null = null;
  private highlightMat: THREE.ShaderMaterial | null = null;
  private ghost: THREE.Points | null = null;
  private ghostMat: THREE.ShaderMaterial | null = null;
  private ghostVisible = false;
  private selectedId: number | null = null;

  private aliveCount: number;
  private deletedCount = 0;
  private firstFrameSent = false;
  private memoryBytesCache: number | null = null;
  private candidateAlive: Record<number, number> = {};

  private cropMode: CropMode | null = null;
  private cropViewMode: CropViewMode = "move";
  private shiftDown = false;
  private cropRegion: CropRegion | null = null;
  private cropFinalized = false;
  private cropVertices: { x: number; y: number }[] = [];
  private cropGroup: THREE.Group;
  private cropFillMat: THREE.MeshBasicMaterial;
  private cropLineMat: THREE.LineBasicMaterial;
  private cropInside = 0;
  private cropOutside = 0;
  private cropInsideMask: Uint8Array | null = null;
  private isDragging = false;
  private dragStart: { x: number; y: number } | null = null;
  private dragCurrent: { x: number; y: number } | null = null;
  private pointerDownScreen: { x: number; y: number } | null = null;
  private pointerMoved = false;
  private hoverPoint: { x: number; y: number } | null = null;

  private anim: {
    startPos: THREE.Vector3;
    endPos: THREE.Vector3;
    startTarget: THREE.Vector3;
    endTarget: THREE.Vector3;
    t0: number;
    duration: number;
  } | null = null;

  private disposed = false;

  constructor(canvas: HTMLCanvasElement, data: CloudData, callbacks: ViewerCallbacks) {
    this.canvas = canvas;
    this.data = data;
    this.meta = data.meta;
    this.callbacks = callbacks;
    this.aliveCount = data.count;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      alpha: true,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(58, 1, 0.05, 400);
    this.camera.up.set(0, 0, 1);
    this.activeCamera = this.camera;

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.075;
    this.controls.rotateSpeed = 0.6;
    this.controls.zoomSpeed = 0.9;
    this.controls.panSpeed = 0.8;
    this.controls.screenSpacePanning = true;
    this.controls.minDistance = 1.2;
    this.controls.maxDistance = 160;
    this.controls.minPolarAngle = 0.006;
    this.controls.maxPolarAngle = Math.PI - 0.006;

    const b = this.meta.bounds;
    const diag = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
    this.controls.minDistance = Math.max(0.08, diag * 0.004);
    this.controls.maxDistance = Math.max(160, diag * 4);
    this.camera.far = Math.max(400, diag * 10);
    this.camera.updateProjectionMatrix();

    for (const c of this.meta.candidates) this.candidateAlive[c.id] = c.count;

    this.baseGeo = new THREE.BufferGeometry();
    this.baseGeo.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
    this.baseGeo.setAttribute("aHeight", new THREE.BufferAttribute(data.heightT, 1));
    this.baseGeo.setAttribute("aIntensity", new THREE.BufferAttribute(data.intensity, 1, true));
    const colors = data.colors ?? new Uint8Array(data.count * 3).fill(200);
    this.baseGeo.setAttribute("aColor", new THREE.BufferAttribute(colors, 3, true));
    this.baseGeo.setAttribute("aAlive", new THREE.BufferAttribute(data.alive, 1, false));
    const flags = data.flags ?? new Uint8Array(data.count);
    this.baseGeo.setAttribute("aFlag", new THREE.BufferAttribute(flags, 1, false));
    const hag = data.hag ?? new Float32Array(data.count);
    this.baseGeo.setAttribute("aHag", new THREE.BufferAttribute(hag, 1, false));
    this.baseGeo.computeBoundingSphere();

    this.baseMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uSize: { value: 1.0 },
        uPixelRatio: { value: this.renderer.getPixelRatio() },
        uViewScale: { value: 1 },
        uColorMode: { value: 0 },
        uFlagMode: { value: 0 },
        uDim: { value: 1 },
      },
      vertexShader: BASE_VERT,
      fragmentShader: BASE_FRAG,
      transparent: false,
      depthWrite: true,
      depthTest: true,
    });
    this.basePoints = new THREE.Points(this.baseGeo, this.baseMaterial);
    this.basePoints.frustumCulled = true;
    this.scene.add(this.basePoints);

    this.cropFillMat = new THREE.MeshBasicMaterial({
      color: 0x22d3ee,
      transparent: true,
      opacity: 0.14,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    });
    this.cropLineMat = new THREE.LineBasicMaterial({
      color: 0x9df9ff,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
    });
    this.cropGroup = new THREE.Group();
    this.cropGroup.renderOrder = 30;
    this.scene.add(this.cropGroup);

    if (this.meta.sourceKind !== "import") this.addBoundary();

    window.addEventListener("resize", this.handleResize);
    window.addEventListener("keydown", this.onModifierKey);
    window.addEventListener("keyup", this.onModifierKey);
    canvas.addEventListener("contextmenu", this.onCanvasContextMenu);
    this.handleResize();
    this.setOverview(false);
    this.renderer.setAnimationLoop(this.tick);
    this.emitState();
  }

  private onModifierKey = (e: KeyboardEvent) => {
    if (e.shiftKey === this.shiftDown) return;
    this.shiftDown = e.shiftKey;
    if (!this.cropMode || this.cropViewMode !== "move") return;
    this.controls.mouseButtons.LEFT = this.shiftDown ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE;
    this.canvas.style.cursor = this.shiftDown ? "move" : "grab";
  };

  private onCanvasContextMenu = (e: Event) => {
    e.preventDefault();
  };

  private addBoundary() {
    const mat = new THREE.LineDashedMaterial({
      color: 0x2dd4bf,
      dashSize: 0.9,
      gapSize: 0.7,
      transparent: true,
      opacity: 0.32,
      depthTest: false,
    });
    const z = this.meta.floorZ + 0.02;
    const b = this.meta.bounds;
    const pts = [
      new THREE.Vector3(b.min[0], b.min[1], z),
      new THREE.Vector3(b.max[0], b.min[1], z),
      new THREE.Vector3(b.max[0], b.max[1], z),
      new THREE.Vector3(b.min[0], b.max[1], z),
      new THREE.Vector3(b.min[0], b.min[1], z),
    ];
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const line = new THREE.Line(geo, mat);
    line.computeLineDistances();
    line.renderOrder = 1;
    this.scene.add(line);
  }

  private tick = () => {
    if (this.disposed) return;
    const now = performance.now();

    if (this.anim) {
      const a = this.anim;
      const t = Math.min(1, (now - a.t0) / a.duration);
      const e = easeInOutCubic(t);
      this.camera.position.lerpVectors(a.startPos, a.endPos, e);
      this.controls.target.lerpVectors(a.startTarget, a.endTarget, e);
      this.camera.lookAt(this.controls.target);
      if (t >= 1) {
        this.anim = null;
        this.controls.enabled = true;
      }
    }

    if (this.highlightMat) {
      this.highlightMat.uniforms.uSize.value = 2.15 + Math.sin(now * 0.0026) * 0.28;
    }

    this.controls.update();
    this.renderer.render(this.scene, this.activeCamera);
    if (!this.firstFrameSent) {
      this.firstFrameSent = true;
      this.callbacks.onFirstFrame?.();
    }
  };

  private handleResize = () => {
    if (this.disposed) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio, 2);
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    const viewScale = Math.max(h, 600) / 900;
    this.baseMaterial.uniforms.uPixelRatio.value = dpr;
    this.baseMaterial.uniforms.uViewScale.value = viewScale;
    if (this.highlightMat) {
      this.highlightMat.uniforms.uPixelRatio.value = dpr;
      this.highlightMat.uniforms.uViewScale.value = viewScale;
    }
    if (this.ghostMat) {
      this.ghostMat.uniforms.uPixelRatio.value = dpr;
      this.ghostMat.uniforms.uViewScale.value = viewScale;
    }
    this.updateLensShift(w, h);
  };

  private updateLensShift(w: number, h: number) {
    if (window.innerWidth <= 820) {
      this.camera.setViewOffset(w, h, 0, Math.round(h * 0.19), w, h);
    } else {
      this.camera.clearViewOffset();
    }
  }

  private emitState() {
    this.callbacks.onState({
      aliveTotal: this.aliveCount,
      deletedTotal: this.deletedCount,
      candidateAlive: { ...this.candidateAlive },
    });
  }

  private emitCrop() {
    if (!this.cropMode) {
      this.callbacks.onCrop(null);
      return;
    }
    this.callbacks.onCrop({
      mode: this.cropMode,
      viewMode: this.cropViewMode,
      hasRegion: this.cropFinalized,
      vertices: this.cropMode === "poly" ? this.cropVertices.length : 4,
      inside: this.cropInside,
      outside: this.cropOutside,
    });
  }

  private get boundsDiag() {
    const b = this.meta.bounds;
    return Math.max(Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]), 1);
  }

  private get boundsCenter(): Vec3 {
    const b = this.meta.bounds;
    return [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
  }

  setOverview(fly = true) {
    const [cx, cy, cz] = this.boundsCenter;
    const d = this.boundsDiag;
    this.flyTo({ position: [cx + d * 0.62, cy - d * 0.92, cz + d * 0.62], target: [cx, cy, cz] }, fly);
  }

  setInside(fly = true) {
    const [cx, cy] = this.boundsCenter;
    const d = this.boundsDiag;
    const z = this.meta.bounds.min[2] + d * 0.12;
    this.flyTo({ position: [cx + d * 0.22, cy - d * 0.38, z + d * 0.12], target: [cx, cy, z] }, fly);
  }

  setTop(fly = true) {
    const [cx, cy, cz] = this.boundsCenter;
    const d = this.boundsDiag;
    this.flyTo({ position: [cx, cy - d * 0.14, cz + d * 0.95], target: [cx, cy, cz] }, fly);
  }

  setUnder(fly = true) {
    const [cx, cy, cz] = this.boundsCenter;
    const d = this.boundsDiag;
    this.flyTo({ position: [cx + d * 0.2, cy - d * 0.34, cz - d * 0.86], target: [cx, cy, cz] }, fly);
  }

  flyTo(pose: CameraPose, animate = true, duration = 900) {
    this.anim = null;
    const fitted = this.fitPose(pose);
    if (!animate) {
      this.camera.position.set(...fitted.position);
      this.controls.target.set(...fitted.target);
      this.camera.lookAt(this.controls.target);
      this.controls.update();
      return;
    }
    this.controls.enabled = false;
    this.anim = {
      startPos: this.camera.position.clone(),
      endPos: new THREE.Vector3(...fitted.position),
      startTarget: this.controls.target.clone(),
      endTarget: new THREE.Vector3(...fitted.target),
      t0: performance.now(),
      duration,
    };
  }

  private fitPose(pose: CameraPose): CameraPose {
    if (window.innerWidth > 820) return pose;
    const aspect = window.innerWidth / Math.max(1, window.innerHeight);
    const k = Math.min(1.55, Math.max(1.15, Math.sqrt(1.05 / aspect)));
    const [px, py, pz] = pose.position;
    const [tx, ty, tz] = pose.target;
    return {
      position: [tx + (px - tx) * k, ty + (py - ty) * k, tz + (pz - tz) * k],
      target: pose.target,
    };
  }

  setColorMode(mode: ColorMode) {
    this.baseMaterial.uniforms.uColorMode.value =
      mode === "height" ? 0 : mode === "intensity" ? 1 : mode === "rgb" ? 2 : 3;
  }

  setFlagMode(mode: FlagDisplayMode) {
    this.baseMaterial.uniforms.uFlagMode.value = mode === "off" ? 0 : mode === "mark" ? 1 : 2;
  }

  refreshCandidates() {
    this.recomputeCandidateAlive();
    this.baseGeo.getAttribute("aFlag").needsUpdate = true;
    this.baseGeo.getAttribute("aHag").needsUpdate = true;
    this.emitState();
  }

  private recomputeCandidateAlive() {
    this.candidateAlive = {};
    for (const c of this.meta.candidates) {
      const arr = this.data.candidateIndices.get(c.id);
      let alive = 0;
      if (arr) for (let k = 0; k < arr.length; k++) if (this.data.alive[arr[k]]) alive++;
      this.candidateAlive[c.id] = alive;
    }
  }

  previewIndices(indices: ArrayLike<number>, color = "#fb7185") {
    this.selectedId = null;
    this.disposeHighlight();
    const built = this.buildHighlight(indices, color);
    if (!built) return 0;
    this.baseMaterial.uniforms.uDim.value = 0.24;
    const center: Vec3 = [
      (built.min[0] + built.max[0]) / 2,
      (built.min[1] + built.max[1]) / 2,
      (built.min[2] + built.max[2]) / 2,
    ];
    const diag = Math.max(
      Math.hypot(
        built.max[0] - built.min[0],
        built.max[1] - built.min[1],
        built.max[2] - built.min[2],
      ),
      1,
    );
    const distance = Math.min(Math.max(diag * 1.4, 3), 120);
    this.flyTo({
      position: [center[0] + distance * 0.6, center[1] - distance * 0.8, center[2] + distance * 0.35],
      target: center,
    });
    return built.n;
  }

  clearPreview() {
    if (this.selectedId !== null) return;
    this.disposeHighlight();
    this.baseMaterial.uniforms.uDim.value = 1;
  }

  selectCandidate(id: number | null, fly = true) {
    if (id !== null) {
      const meta = this.meta.candidates.find((c) => c.id === id);
      if (!meta) return;
      this.selectedId = id;
      this.rebuildHighlight(meta.color);
      this.baseMaterial.uniforms.uDim.value = 0.24;
      if (fly) this.flyTo(meta.view);
    } else {
      this.selectedId = null;
      this.disposeHighlight();
      this.baseMaterial.uniforms.uDim.value = 1;
    }
  }

  private disposeHighlight() {
    if (this.highlight) {
      this.scene.remove(this.highlight);
      this.highlight.geometry.dispose();
      (this.highlight.material as THREE.Material).dispose();
      this.highlight = null;
      this.highlightMat = null;
    }
  }

  private buildHighlight(
    indices: ArrayLike<number>,
    color: string,
  ): { n: number; min: Vec3; max: Vec3 } | null {
    const alive = this.data.alive;
    const src = this.data.positions;
    let n = 0;
    for (let k = 0; k < indices.length; k++) if (alive[indices[k]]) n++;
    if (n === 0) return null;
    const pos = new Float32Array(n * 3);
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    let j = 0;
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      if (!alive[i]) continue;
      const x = src[i * 3];
      const y = src[i * 3 + 1];
      const z = src[i * 3 + 2];
      pos[j * 3] = x;
      pos[j * 3 + 1] = y;
      pos[j * 3 + 2] = z;
      if (x < min[0]) min[0] = x;
      if (y < min[1]) min[1] = y;
      if (z < min[2]) min[2] = z;
      if (x > max[0]) max[0] = x;
      if (y > max[1]) max[1] = y;
      if (z > max[2]) max[2] = z;
      j++;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.computeBoundingSphere();
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(color) },
        uOpacity: { value: 0.92 },
        uSize: { value: 2.2 },
        uPixelRatio: { value: this.renderer.getPixelRatio() },
        uViewScale: { value: this.baseMaterial.uniforms.uViewScale.value },
      },
      vertexShader: POINT_VERT,
      fragmentShader: POINT_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
    });
    this.highlight = new THREE.Points(geo, mat);
    this.highlight.renderOrder = 3;
    this.highlight.frustumCulled = false;
    this.highlightMat = mat;
    this.scene.add(this.highlight);
    return { n, min, max };
  }

  private rebuildHighlight(color: string) {
    this.disposeHighlight();
    if (this.selectedId === null) return;
    const indices = this.data.candidateIndices.get(this.selectedId);
    if (!indices) return;
    const built = this.buildHighlight(indices, color);
    if (!built) {
      this.selectedId = null;
      this.baseMaterial.uniforms.uDim.value = 1;
    }
  }

  setGhostVisible(visible: boolean) {
    this.ghostVisible = visible;
    this.rebuildGhost();
  }

  private rebuildGhost() {
    if (this.ghost) {
      this.scene.remove(this.ghost);
      this.ghost.geometry.dispose();
      (this.ghost.material as THREE.Material).dispose();
      this.ghost = null;
      this.ghostMat = null;
    }
    if (!this.ghostVisible || this.deletedCount === 0) return;
    const pos = new Float32Array(this.deletedCount * 3);
    const src = this.data.positions;
    let j = 0;
    for (let i = 0; i < this.data.count; i++) {
      if (this.data.alive[i]) continue;
      pos[j * 3] = src[i * 3];
      pos[j * 3 + 1] = src[i * 3 + 1];
      pos[j * 3 + 2] = src[i * 3 + 2];
      j++;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.computeBoundingSphere();
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color("#fb7185") },
        uOpacity: { value: 0.32 },
        uSize: { value: 1.6 },
        uPixelRatio: { value: this.renderer.getPixelRatio() },
        uViewScale: { value: this.baseMaterial.uniforms.uViewScale.value },
      },
      vertexShader: POINT_VERT,
      fragmentShader: POINT_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
    });
    this.ghost = new THREE.Points(geo, mat);
    this.ghost.renderOrder = 2;
    this.ghost.frustumCulled = false;
    this.ghostMat = mat;
    this.scene.add(this.ghost);
  }

  setDeleted(indices: ArrayLike<number>, deleted: boolean) {
    const alive = this.data.alive;
    let changed = 0;
    if (deleted) {
      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        if (!alive[i]) continue;
        alive[i] = 0;
        changed++;
        this.aliveCount--;
        this.deletedCount++;
      }
    } else {
      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        if (alive[i]) continue;
        alive[i] = 1;
        changed++;
        this.aliveCount++;
        this.deletedCount--;
      }
    }
    if (changed > 0) {
      this.recomputeCandidateAlive();
      this.baseGeo.getAttribute("aAlive").needsUpdate = true;
      if (this.selectedId !== null) {
        const meta = this.meta.candidates.find((c) => c.id === this.selectedId);
        if (meta) this.rebuildHighlight(meta.color);
      }
      if (this.ghostVisible) this.rebuildGhost();
      this.emitState();
    }
    return changed;
  }

  getAliveCandidateIndices(ids: number[]): Uint32Array {
    let n = 0;
    for (const id of ids) {
      const arr = this.data.candidateIndices.get(id);
      if (!arr) continue;
      for (let k = 0; k < arr.length; k++) if (this.data.alive[arr[k]]) n++;
    }
    const out = new Uint32Array(n);
    let j = 0;
    for (const id of ids) {
      const arr = this.data.candidateIndices.get(id);
      if (!arr) continue;
      for (let k = 0; k < arr.length; k++) {
        const i = arr[k];
        if (this.data.alive[i]) out[j++] = i;
      }
    }
    return out;
  }

  getDeletedCandidateIndices(id: number): Uint32Array {
    const arr = this.data.candidateIndices.get(id);
    if (!arr) return new Uint32Array(0);
    let n = 0;
    for (let k = 0; k < arr.length; k++) if (!this.data.alive[arr[k]]) n++;
    const out = new Uint32Array(n);
    let j = 0;
    for (let k = 0; k < arr.length; k++) {
      const i = arr[k];
      if (!this.data.alive[i]) out[j++] = i;
    }
    return out;
  }

  getDeletedIndices(): Uint32Array {
    const out = new Uint32Array(this.deletedCount);
    let j = 0;
    for (let i = 0; i < this.data.count; i++) if (!this.data.alive[i]) out[j++] = i;
    return out;
  }

  /** GPU buffer 估算：按 scene 内所有 attribute 的字节数累加（three.js 不统计 attribute 字节）。结果缓存，避免高频轮询拖慢主线程。 */
  memoryBytes(): number {
    if (this.memoryBytesCache !== null) return this.memoryBytesCache;
    let bytes = 0;
    this.scene.traverse((obj) => {
      const geometry = (obj as THREE.Mesh).geometry;
      if (!geometry) return;
      for (const name of Object.keys(geometry.attributes)) {
        const attribute = geometry.attributes[name];
        if (attribute?.array?.byteLength) bytes += attribute.array.byteLength;
      }
    });
    this.memoryBytesCache = bytes;
    return bytes;
  }

  getStats(): ViewerState {
    return {
      aliveTotal: this.aliveCount,
      deletedTotal: this.deletedCount,
      candidateAlive: { ...this.candidateAlive },
    };
  }

  enterCrop(mode: CropMode) {
    this.selectCandidate(null, false);
    this.cropMode = mode;
    this.cropRegion = null;
    this.cropFinalized = false;
    this.cropVertices = [];
    this.cropInside = 0;
    this.cropOutside = 0;
    this.cropInsideMask = null;
    this.isDragging = false;
    this.dragStart = null;
    this.dragCurrent = null;
    this.anim = null;
    this.activeCamera = this.camera;
    this.setTop(false);
    this.controls.enabled = true;
    this.setCropViewMode("move", false);
    this.clearCropOverlay();
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointercancel", this.onPointerCancel);
    this.emitCrop();
  }

  exitCrop() {
    if (!this.cropMode) return;
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    this.canvas.removeEventListener("pointermove", this.onPointerMove);
    this.canvas.removeEventListener("pointerup", this.onPointerUp);
    this.canvas.removeEventListener("pointercancel", this.onPointerCancel);
    this.cropMode = null;
    this.cropViewMode = "move";
    this.cropRegion = null;
    this.cropFinalized = false;
    this.cropVertices = [];
    this.cropInsideMask = null;
    this.clearCropOverlay();
    this.activeCamera = this.camera;
    this.controls.enabled = true;
    this.controls.mouseButtons.LEFT = THREE.MOUSE.ROTATE;
    this.controls.mouseButtons.MIDDLE = THREE.MOUSE.DOLLY;
    this.controls.mouseButtons.RIGHT = THREE.MOUSE.PAN;
    this.canvas.style.cursor = "";
    this.callbacks.onCrop(null);
  }

  setCropViewMode(mode: CropViewMode, emit = true) {
    if (!this.cropMode) return;
    this.cropViewMode = mode;
    if (mode === "move") {
      this.controls.mouseButtons.LEFT = this.shiftDown ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE;
      this.controls.mouseButtons.MIDDLE = THREE.MOUSE.PAN;
      this.controls.mouseButtons.RIGHT = -1 as THREE.MOUSE;
      this.canvas.style.cursor = this.shiftDown ? "move" : "grab";
    } else {
      this.controls.mouseButtons.LEFT = -1 as THREE.MOUSE;
      this.controls.mouseButtons.MIDDLE = -1 as THREE.MOUSE;
      this.controls.mouseButtons.RIGHT = -1 as THREE.MOUSE;
      this.canvas.style.cursor = "crosshair";
    }
    if (emit) this.emitCrop();
  }

  closePolygon() {
    if (this.cropMode !== "poly" || this.cropVertices.length < 3) return;
    this.cropRegion = { kind: "poly", points: [...this.cropVertices] };
    this.finalizeCropRegion();
  }

  clearCropRegion() {
    this.cropRegion = null;
    this.cropFinalized = false;
    this.cropVertices = [];
    this.cropInside = 0;
    this.cropOutside = 0;
    this.cropInsideMask = null;
    this.setCropViewMode("crop", false);
    this.clearCropOverlay();
    this.emitCrop();
  }

  getCropSelection(inside: boolean): Uint32Array {
    const mask = this.cropInsideMask;
    if (!this.cropFinalized || !this.cropRegion || !mask) return new Uint32Array(0);
    const out = new Uint32Array(this.aliveCount);
    const alive = this.data.alive;
    let j = 0;
    for (let i = 0; i < this.data.count; i++) {
      if (!alive[i]) continue;
      const hit = mask[i] === 1;
      if (hit === inside) out[j++] = i;
    }
    return out.subarray(0, j);
  }

  private isInsideRegion(x: number, y: number): boolean {
    const r = this.cropRegion;
    if (!r) return false;
    if (r.kind === "rect") return x >= r.minX && x <= r.maxX && y >= r.minY && y <= r.maxY;
    let inside = false;
    const pts = r.points;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i].x;
      const yi = pts[i].y;
      const xj = pts[j].x;
      const yj = pts[j].y;
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  private finalizeCropRegion() {
    const region = this.cropRegion;
    if (!region) return;
    this.cropFinalized = true;
    const mask = new Uint8Array(this.data.count);
    this.camera.updateMatrixWorld();
    const ve = this.camera.matrixWorldInverse.elements;
    const pe = this.camera.projectionMatrix.elements;
    const p = this.data.positions;
    const alive = this.data.alive;
    let inside = 0;
    for (let i = 0; i < this.data.count; i++) {
      if (!alive[i]) continue;
      const x = p[i * 3];
      const y = p[i * 3 + 1];
      const z = p[i * 3 + 2];
      const vx = ve[0] * x + ve[4] * y + ve[8] * z + ve[12];
      const vy = ve[1] * x + ve[5] * y + ve[9] * z + ve[13];
      const vz = ve[2] * x + ve[6] * y + ve[10] * z + ve[14];
      const w = -vz;
      if (w <= 1e-6) continue;
      const ndcX = (pe[0] * vx + pe[4] * vy + pe[8] * vz + pe[12]) / w;
      const ndcY = (pe[1] * vx + pe[5] * vy + pe[9] * vz + pe[13]) / w;
      if (this.isInsideRegion(ndcX, ndcY)) {
        mask[i] = 1;
        inside++;
      }
    }
    this.cropInsideMask = mask;
    this.cropInside = inside;
    this.cropOutside = this.aliveCount - inside;
    this.setCropViewMode("move", false);
    this.updateCropOverlay();
    this.emitCrop();
  }

  private chooseLocalCell(dx: number, dy: number, dz: number, base: number, cap: number) {
    let cell = base;
    for (let guard = 0; guard < 32; guard++) {
      const nx = Math.floor(dx / cell) + 1;
      const ny = Math.floor(dy / cell) + 1;
      const nz = Math.floor(dz / cell) + 1;
      if (nx * ny * nz <= cap) return { cell, nx, ny, nz };
      cell *= 1.25;
    }
    return { cell, nx: Math.floor(dx / cell) + 1, ny: Math.floor(dy / cell) + 1, nz: Math.floor(dz / cell) + 1 };
  }

  getCropNoiseSelection(): CropNoiseResult {
    const empty: CropNoiseResult = {
      indices: new Uint32Array(0),
      inside: 0,
      candidate: 0,
      flyer: 0,
      fragment: 0,
    };
    if (!this.cropFinalized || !this.cropRegion || !this.cropInsideMask) return empty;
    const alive = this.data.alive;
    const candidate = this.data.candidate;
    const count = this.data.count;
    const mask = this.cropInsideMask;
    const insideBuf = new Uint32Array(this.aliveCount);
    let insideN = 0;
    for (let i = 0; i < count; i++) {
      if (!alive[i] || mask[i] !== 1) continue;
      insideBuf[insideN++] = i;
    }
    if (!insideN) return empty;
    const inside = insideBuf.subarray(0, insideN);
    const noise = new Uint8Array(count);
    const noiseCandidateIds = new Set(
      this.meta.candidates.filter((c) => c.key === "flyer" || c.key.startsWith("object-")).map((c) => c.id),
    );
    let candidateN = 0;
    for (let k = 0; k < insideN; k++) {
      const i = inside[k];
      if (noiseCandidateIds.has(candidate[i])) {
        noise[i] = 1;
        candidateN++;
      }
    }
    const flyerN = this.markCropFlyers(inside, insideN, noise);
    const fragmentN = this.markCropFragments(inside, insideN, noise);
    let total = 0;
    for (let k = 0; k < insideN; k++) if (noise[inside[k]]) total++;
    const indices = new Uint32Array(total);
    let w = 0;
    for (let k = 0; k < insideN; k++) {
      const i = inside[k];
      if (noise[i]) indices[w++] = i;
    }
    return { indices, inside: insideN, candidate: candidateN, flyer: flyerN, fragment: fragmentN };
  }

  private markCropFlyers(inside: Uint32Array, insideN: number, noise: Uint8Array): number {
    const b = this.getInsideBounds(inside, insideN);
    if (!b) return 0;
    const positions = this.data.positions;
    const alive = this.data.alive;
    const count = this.data.count;
    const r = Math.max(0.2, this.meta.voxelSize * 1.5);
    const minX = b.minX - r;
    const maxX = b.maxX + r;
    const minY = b.minY - r;
    const maxY = b.maxY + r;
    const minZ = this.meta.bounds.min[2];
    const maxZ = this.meta.bounds.max[2];
    const { cell, nx, ny, nz } = this.chooseLocalCell(maxX - minX, maxY - minY, maxZ - minZ, r, 2_000_000);
    const cellN = nx * ny * nz;
    if (!cellN || cellN > 4_000_000) return 0;
    const counts = new Uint32Array(cellN);
    const cellOf = new Int32Array(count).fill(-1);
    let gridN = 0;
    for (let i = 0; i < count; i++) {
      if (!alive[i]) continue;
      const x = positions[i * 3];
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2];
      if (x < minX || x > maxX || y < minY || y > maxY || z < minZ || z > maxZ) continue;
      const ix = Math.min(nx - 1, Math.max(0, Math.floor((x - minX) / cell)));
      const iy = Math.min(ny - 1, Math.max(0, Math.floor((y - minY) / cell)));
      const iz = Math.min(nz - 1, Math.max(0, Math.floor((z - minZ) / cell)));
      const at = (ix * ny + iy) * nz + iz;
      cellOf[i] = at;
      counts[at]++;
      gridN++;
    }
    if (!gridN) return 0;
    const starts = new Int32Array(cellN + 1);
    for (let c = 0; c < cellN; c++) starts[c + 1] = starts[c] + counts[c];
    const cursor = new Int32Array(cellN);
    cursor.set(starts.subarray(0, cellN));
    const order = new Uint32Array(gridN);
    for (let i = 0; i < count; i++) {
      const at = cellOf[i];
      if (at < 0) continue;
      order[cursor[at]++] = i;
    }
    const r2 = r * r;
    const strideY = nz;
    const strideX = ny * nz;
    let flyerN = 0;
    for (let k = 0; k < insideN; k++) {
      const i = inside[k];
      if (noise[i]) continue;
      const x = positions[i * 3];
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2];
      const ix = Math.min(nx - 1, Math.max(0, Math.floor((x - minX) / cell)));
      const iy = Math.min(ny - 1, Math.max(0, Math.floor((y - minY) / cell)));
      const iz = Math.min(nz - 1, Math.max(0, Math.floor((z - minZ) / cell)));
      let neighbours = 0;
      for (let oz = -1; oz <= 1 && neighbours < 3; oz++) {
        const jz = iz + oz;
        if (jz < 0 || jz >= nz) continue;
        for (let oy = -1; oy <= 1 && neighbours < 3; oy++) {
          const jy = iy + oy;
          if (jy < 0 || jy >= ny) continue;
          for (let ox = -1; ox <= 1 && neighbours < 3; ox++) {
            const jx = ix + ox;
            if (jx < 0 || jx >= nx) continue;
            const at = jx * strideX + jy * strideY + jz;
            for (let q = starts[at]; q < starts[at + 1]; q++) {
              const j = order[q];
              if (j === i) continue;
              const ax = positions[j * 3] - x;
              const ay = positions[j * 3 + 1] - y;
              const az = positions[j * 3 + 2] - z;
              if (ax * ax + ay * ay + az * az <= r2) {
                neighbours++;
                if (neighbours >= 3) break;
              }
            }
          }
        }
      }
      if (neighbours < 3) {
        noise[i] = 1;
        flyerN++;
      }
    }
    return flyerN;
  }

  private markCropFragments(inside: Uint32Array, insideN: number, noise: Uint8Array): number {
    const b = this.getInsideBounds(inside, insideN);
    if (!b) return 0;
    const positions = this.data.positions;
    const count = this.data.count;
    const cellBase = Math.max(0.22, this.meta.voxelSize * 4);
    const minX = b.minX - 0.01;
    const maxX = b.maxX + 0.01;
    const minY = b.minY - 0.01;
    const maxY = b.maxY + 0.01;
    const minZ = this.meta.bounds.min[2];
    const maxZ = this.meta.bounds.max[2];
    const { cell, nx, ny, nz } = this.chooseLocalCell(maxX - minX, maxY - minY, maxZ - minZ, cellBase, 1_500_000);
    const cellN = nx * ny * nz;
    if (!cellN || cellN > 3_000_000) return 0;
    const parent = new Int32Array(cellN).fill(-1);
    const cellOf = new Int32Array(count).fill(-1);
    const strideY = nz;
    const strideX = ny * nz;
    for (let k = 0; k < insideN; k++) {
      const i = inside[k];
      const x = positions[i * 3];
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2];
      const ix = Math.min(nx - 1, Math.max(0, Math.floor((x - minX) / cell)));
      const iy = Math.min(ny - 1, Math.max(0, Math.floor((y - minY) / cell)));
      const iz = Math.min(nz - 1, Math.max(0, Math.floor((z - minZ) / cell)));
      const at = (ix * ny + iy) * nz + iz;
      cellOf[i] = at;
      if (parent[at] < 0) parent[at] = at;
    }
    const find = (x: number): number => {
      let root = x;
      while (parent[root] !== root) root = parent[root];
      while (parent[x] !== x) {
        const next = parent[x];
        parent[x] = root;
        x = next;
      }
      return root;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };
    const offsets: [number, number, number][] = [
      [1, 0, 0], [0, 1, 0], [0, 0, 1],
      [1, 1, 0], [1, -1, 0], [1, 0, 1], [1, 0, -1],
      [0, 1, 1], [0, 1, -1],
      [1, 1, 1], [1, 1, -1], [1, -1, 1], [1, -1, -1],
    ];
    for (let k = 0; k < insideN; k++) {
      const i = inside[k];
      const at = cellOf[i];
      const ix = Math.floor(at / strideX);
      const rem = at - ix * strideX;
      const iy = Math.floor(rem / strideY);
      const iz = rem - iy * strideY;
      for (const [ox, oy, oz] of offsets) {
        const jx = ix + ox;
        const jy = iy + oy;
        const jz = iz + oz;
        if (jx < 0 || jx >= nx || jy < 0 || jy >= ny || jz < 0 || jz >= nz) continue;
        const nat = jx * strideX + jy * strideY + jz;
        if (parent[nat] >= 0) union(at, nat);
      }
    }
    const compSizes = new Int32Array(cellN);
    let largest = 0;
    for (let k = 0; k < insideN; k++) {
      const root = find(cellOf[inside[k]]);
      compSizes[root]++;
      if (compSizes[root] > largest) largest = compSizes[root];
    }
    if (largest <= 0) return 0;
    const threshold = Math.max(12, Math.floor(largest * 0.02));
    let fragmentN = 0;
    for (let k = 0; k < insideN; k++) {
      const i = inside[k];
      if (noise[i]) continue;
      const root = find(cellOf[i]);
      if (compSizes[root] < threshold) {
        noise[i] = 1;
        fragmentN++;
      }
    }
    return fragmentN;
  }

  private clearCropOverlay() {
    clearGroup(this.cropGroup);
  }

  private getInsideBounds(inside: Uint32Array, insideN: number) {
    if (!insideN) return null;
    const p = this.data.positions;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let k = 0; k < insideN; k++) {
      const i = inside[k];
      const x = p[i * 3];
      const y = p[i * 3 + 1];
      const z = p[i * 3 + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    return { minX, maxX, minY, maxY, minZ, maxZ };
  }

  private ndcToWorld(x: number, y: number, out: THREE.Vector3) {
    const d = Math.max(1e-3, this.camera.position.distanceTo(this.controls.target));
    const pe = this.camera.projectionMatrix.elements;
    const zNdc = (pe[10] * -d + pe[14]) / d;
    return out.set(x, y, zNdc).unproject(this.camera);
  }

  private addCropVolume() {
    const r = this.cropRegion;
    if (!r) return;
    this.camera.updateMatrixWorld();
    const d = this.camera.position.distanceTo(this.controls.target);
    const halfH = Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5)) * d;
    const halfW = halfH * this.camera.aspect;
    if (r.kind === "rect") {
      const w = (r.maxX - r.minX) * halfW;
      const h = (r.maxY - r.minY) * halfH;
      if (w < 0.005 || h < 0.005) return;
      const center = this.ndcToWorld((r.minX + r.maxX) / 2, (r.minY + r.maxY) / 2, new THREE.Vector3());
      const fill = new THREE.Mesh(new THREE.PlaneGeometry(w, h), this.cropFillMat);
      fill.position.copy(center);
      fill.quaternion.copy(this.camera.quaternion);
      fill.renderOrder = 30;
      fill.frustumCulled = false;
      this.cropGroup.add(fill);
      const v = new THREE.Vector3();
      const pts = [
        this.ndcToWorld(r.minX, r.minY, v).clone(),
        this.ndcToWorld(r.maxX, r.minY, v).clone(),
        this.ndcToWorld(r.maxX, r.maxY, v).clone(),
        this.ndcToWorld(r.minX, r.maxY, v).clone(),
      ];
      const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), this.cropLineMat);
      line.renderOrder = 31;
      line.frustumCulled = false;
      this.cropGroup.add(line);
      return;
    }
    let cx = 0;
    let cy = 0;
    for (const p of r.points) {
      cx += p.x;
      cy += p.y;
    }
    cx /= r.points.length;
    cy /= r.points.length;
    const center = this.ndcToWorld(cx, cy, new THREE.Vector3());
    const shape = new THREE.Shape(r.points.map((v) => new THREE.Vector2((v.x - cx) * halfW, (v.y - cy) * halfH)));
    const fill = new THREE.Mesh(new THREE.ShapeGeometry(shape), this.cropFillMat);
    fill.position.copy(center);
    fill.quaternion.copy(this.camera.quaternion);
    fill.renderOrder = 30;
    fill.frustumCulled = false;
    this.cropGroup.add(fill);
    const v = new THREE.Vector3();
    const pts = r.points.map((p) => this.ndcToWorld(p.x, p.y, v).clone());
    const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), this.cropLineMat);
    line.renderOrder = 31;
    line.frustumCulled = false;
    this.cropGroup.add(line);
  }

  private updateCropOverlay() {
    clearGroup(this.cropGroup);
    this.camera.updateMatrixWorld();
    if (this.cropMode === "rect" && this.isDragging && this.dragStart && this.dragCurrent) {
      const minX = Math.min(this.dragStart.x, this.dragCurrent.x);
      const maxX = Math.max(this.dragStart.x, this.dragCurrent.x);
      const minY = Math.min(this.dragStart.y, this.dragCurrent.y);
      const maxY = Math.max(this.dragStart.y, this.dragCurrent.y);
      const d = this.camera.position.distanceTo(this.controls.target);
      const halfH = Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5)) * d;
      const halfW = halfH * this.camera.aspect;
      const w = (maxX - minX) * halfW;
      const h = (maxY - minY) * halfH;
      if (w < 0.005 || h < 0.005) return;
      const center = this.ndcToWorld((minX + maxX) / 2, (minY + maxY) / 2, new THREE.Vector3());
      const fill = new THREE.Mesh(new THREE.PlaneGeometry(w, h), this.cropFillMat);
      fill.position.copy(center);
      fill.quaternion.copy(this.camera.quaternion);
      fill.renderOrder = 30;
      fill.frustumCulled = false;
      this.cropGroup.add(fill);
      const v = new THREE.Vector3();
      const pts = [
        this.ndcToWorld(minX, minY, v).clone(),
        this.ndcToWorld(maxX, minY, v).clone(),
        this.ndcToWorld(maxX, maxY, v).clone(),
        this.ndcToWorld(minX, maxY, v).clone(),
      ];
      const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), this.cropLineMat);
      line.renderOrder = 31;
      line.frustumCulled = false;
      this.cropGroup.add(line);
      return;
    }
    if (this.cropFinalized) {
      this.addCropVolume();
      return;
    }
    if (this.cropMode === "poly" && this.cropVertices.length > 0) {
      const v = new THREE.Vector3();
      const pts: THREE.Vector3[] = this.cropVertices.map((p) => this.ndcToWorld(p.x, p.y, v).clone());
      if (this.hoverPoint) pts.push(this.ndcToWorld(this.hoverPoint.x, this.hoverPoint.y, v).clone());
      if (pts.length < 2) return;
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), this.cropLineMat);
      line.renderOrder = 31;
      line.frustumCulled = false;
      this.cropGroup.add(line);
    }
  }

  private screenToNdc(e: PointerEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width) * 2 - 1,
      y: -((e.clientY - r.top) / r.height) * 2 + 1,
    };
  }

  private onPointerDown = (e: PointerEvent) => {
    if (!this.cropMode || this.cropViewMode !== "crop") return;
    if (e.button !== 0) return;
    e.preventDefault();
    this.canvas.setPointerCapture(e.pointerId);
    this.pointerDownScreen = { x: e.clientX, y: e.clientY };
    this.pointerMoved = false;
    const p = this.screenToNdc(e);
    if (this.cropMode === "rect") {
      this.isDragging = true;
      this.dragStart = p;
      this.dragCurrent = p;
      this.cropRegion = null;
      this.cropFinalized = false;
      this.cropInside = 0;
      this.cropOutside = 0;
      this.cropInsideMask = null;
      this.clearCropOverlay();
      this.emitCrop();
    }
    this.hoverPoint = p;
  };

  private onPointerMove = (e: PointerEvent) => {
    if (!this.cropMode || this.cropViewMode !== "crop") return;
    if (e.buttons !== 0 && e.buttons !== 1) return;
    if (this.pointerDownScreen) {
      const dx = e.clientX - this.pointerDownScreen.x;
      const dy = e.clientY - this.pointerDownScreen.y;
      if (dx * dx + dy * dy > 16) this.pointerMoved = true;
    }
    const p = this.screenToNdc(e);
    this.hoverPoint = p;
    if (this.cropMode === "rect" && this.isDragging) {
      this.dragCurrent = p;
      this.updateCropOverlay();
    } else if (this.cropMode === "poly" && this.cropVertices.length > 0 && !this.cropFinalized) {
      this.updateCropOverlay();
    }
  };

  private onPointerUp = (e: PointerEvent) => {
    if (!this.cropMode) return;
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    if (this.cropViewMode !== "crop") return;
    if (this.cropMode === "rect" && this.isDragging) {
      this.isDragging = false;
      const s = this.dragStart;
      const c = this.dragCurrent;
      const pxW = s && c ? (Math.abs(c.x - s.x) * this.canvas.clientWidth) / 2 : 0;
      const pxH = s && c ? (Math.abs(c.y - s.y) * this.canvas.clientHeight) / 2 : 0;
      if (s && c && pxW > 6 && pxH > 6) {
        this.cropRegion = {
          kind: "rect",
          minX: Math.min(s.x, c.x),
          maxX: Math.max(s.x, c.x),
          minY: Math.min(s.y, c.y),
          maxY: Math.max(s.y, c.y),
        };
        this.finalizeCropRegion();
      } else {
        this.clearCropRegion();
      }
      this.pointerDownScreen = null;
      return;
    }
    if (this.cropMode === "poly" && !this.pointerMoved) {
      const p = this.screenToNdc(e);
      const pxX = (p.x * this.canvas.clientWidth) / 2;
      const pxY = (p.y * this.canvas.clientHeight) / 2;
      if (this.cropVertices.length >= 3) {
        const first = this.cropVertices[0];
        const fx = (first.x * this.canvas.clientWidth) / 2;
        const fy = (first.y * this.canvas.clientHeight) / 2;
        if ((pxX - fx) ** 2 + (pxY - fy) ** 2 < 12 * 12) {
          this.closePolygon();
          this.pointerDownScreen = null;
          return;
        }
      }
      this.cropVertices.push(p);
      this.cropRegion = null;
      this.cropFinalized = false;
      this.cropInsideMask = null;
      this.updateCropOverlay();
      this.emitCrop();
    }
    this.pointerDownScreen = null;
  };

  private onPointerCancel = () => {
    this.isDragging = false;
    this.pointerDownScreen = null;
    this.canvas.style.cursor = this.cropViewMode === "crop" ? "crosshair" : this.shiftDown ? "move" : "grab";
  };

  dispose() {
    this.disposed = true;
    window.removeEventListener("resize", this.handleResize);
    window.removeEventListener("keydown", this.onModifierKey);
    window.removeEventListener("keyup", this.onModifierKey);
    this.canvas.removeEventListener("contextmenu", this.onCanvasContextMenu);
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    this.canvas.removeEventListener("pointermove", this.onPointerMove);
    this.canvas.removeEventListener("pointerup", this.onPointerUp);
    this.canvas.removeEventListener("pointercancel", this.onPointerCancel);
    this.renderer.setAnimationLoop(null);
    this.disposeHighlight();
    if (this.ghost) {
      this.ghost.geometry.dispose();
      (this.ghost.material as THREE.Material).dispose();
    }
    this.clearCropOverlay();
    this.cropFillMat.dispose();
    this.cropLineMat.dispose();
    this.baseGeo.dispose();
    this.baseMaterial.dispose();
    this.controls.dispose();
    this.scene.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
      if (m.material) {
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        mats.forEach((mm) => mm.dispose());
      }
    });
    this.renderer.dispose();
  }
}