# CloudSweeper · 点云清道夫

**浏览器里的 10M 级点云清理工作台。**
Rust/WASM 精确证据初筛、8 Worker 多核并发、逐点 HAG 离地分层、人工确认后全分辨率导出。
原始点云全程留在本机，无后端、无上传。

两分钟完整演示：[demo.mp4](demo.mp4)（1440×900，无音频）

![CloudSweeper 工作台](docs/screenshots/02-workbench.png)

## 为什么是 CloudSweeper

- **10M 点，3 秒可用。** 10,003,383 点 / 334 MB 的 LAS 1.2，在 Chromium 桌面端从打开到可审阅 **3.17 秒**（解析 2.49 s + 初筛 0.68 s）。
- **8 Worker 并发去噪。** 73 个 Tile 的 ROR / EMS 证据核在 8 个 Worker 中并行完成，去噪墙钟 **127.7 ms**（单 Worker 基线 763 ms）。
- **精确几何，不是近似。** ROR 使用逐点物理半径邻域精确计数；地面滤波采用自适应格网分位数栅格 + 低点剔除 + 渐进形态学开运算，输出**逐点 HAG**，不依赖随机采样。
- **人工确认制。** 所有候选只是建议，不会自动删除；定位、标记、隐藏、清理、撤销、重做全程可逆，大比例操作二次确认。
- **本地交付。** LAS / PLY 在浏览器内流式解析，删除结果按体素映射回原始点，导出时以全分辨率逐点重写，RGB 原色随点保留。

## 实测性能

测试数据：10,003,383 点私有扫描（LAS 1.2 / point format 3 / 334 MB），仅公开聚合指标。
网页展示：1,301,044 点（体素降采样），预设 `dense_indoor`，73 个 Tile，8 个 Tile Worker。

| 指标 | 单 Worker（Phase 1） | 8 Worker 并发（Phase 2） |
| --- | ---: | ---: |
| 去噪 WASM 墙钟 | 763 ms | **127.7 ms** |
| 初筛端到端（含 Worker 启动） | 822 ms | **642–676 ms** |
| 导入端到端（解析 + 降采样 + 初筛） | 3,701 ms | **2,935–3,249 ms** |
| WASM 峰值内存 | 103.4 MiB | 163.8–166.6 MiB |
| Tile 数 / Worker 数 | 1 / 1 | 73 / 8 |

> 解析 2.5 秒是当前最大单项，已进入冻结范围；并发收益集中在去噪与证据合并阶段。
> 完整测试记录见 [B_PLAN_FINAL_REPORT.md](B_PLAN_FINAL_REPORT.md)。

## 核心能力

| 能力 | 实现 |
| --- | --- |
| 稀疏离群（ROR） | 物理半径邻域精确计数，低支撑点标记，PCA 无效点不误删 |
| 离地异常层（EMS） | 5 m core + 1 m halo 的局部 HAG 直方图，落在主模态外的点 |
| 复合证据 | ROR + EMS 双证据同时满足，置信度最高，建议优先复核 |
| HAG 高度层 | 逐点 HAG 直方图众数自动拆层（如 0.05 m / 3.15 m / 5.45 m），可能是地坪、平台或顶棚 |
| AI 指令 | 本地规则解析，按逐点 HAG 执行“高于 / 低于地面 N 米”，无法对应证据的指令明确拦截 |
| 重新初筛 | 只对当前存活且未归类的点重跑 ROR / EMS，结果映射回全局索引 |
| 手动裁剪 | 矩形 / 多边形，按屏幕投影范围生效；支持只清杂点或整片清理 |
| 导出 | LAS 1.2（format 0 / 2）与二进制 PLY；导入数据全分辨率重写，保留强度与 RGB |

## 界面

| 初次进入 | 指令方案 | 导出 |
| --- | --- | --- |
| ![介绍页](docs/screenshots/01-intro.png) | ![指令方案](docs/screenshots/03-command-plan.png) | ![导出](docs/screenshots/04-export.png) |

首屏可直接切换演示数据集：LA 城市航测（默认）、千万级室内实扫（1,301,044 展示点，坐标脱敏，无 RGB）与 50K 快速切片。评委可在体验地址后加 `?dataset=indoor-10m` 直达千万级场景。

公网演示包含 USGS 公开的 **LA Downtown** 城市点云，以及作者私有 1000 万点实扫数据的脱敏演示切片（坐标已做脱敏偏移，无真实坐标与个人身份信息）。仓库不提交私有扫描文件或 10M 脱敏资源。

## 在线体验

- 工作台首页：https://cloudsweeper-2moe6xg7942.qoder.zone/
- **千万级实扫场景一键直达**：https://cloudsweeper-2moe6xg7942.qoder.zone/?dataset=indoor-10m
  无需手动导入，直接加载 1,301,044 展示点与 HAG 离地分层演示。
- 50K 快速切片直达：https://cloudsweeper-2moe6xg7942.qoder.zone/?dataset=slice-50k

## 快速开始

环境要求：

- Node.js ≥ 20（开发使用 Node 24）
- Rust stable + `wasm32-unknown-unknown` toolchain
- [wasm-pack](https://rustwasm.github.io/wasm-pack/)
- Chrome / Edge 桌面版（当前目标平台）

构建 WASM 包（应用只依赖这两个）：

```bash
cd core/crates/cs-browser
wasm-pack build --release --no-opt --target web --out-dir pkg-web

cd ../cs-denoise
wasm-pack build --release --no-opt --target web --out-dir pkg-web
```

启动前端：

```bash
cd app
npm install
npm run dev          # http://127.0.0.1:5173
```

生产构建与预览：

```bash
cd app
npm run build        # 自动同步 pkg-web → src/wasm，然后 tsc --noEmit && vite build
npm run preview
```

运行 Rust 测试：

```bash
cd core
cargo test
cargo fmt --check
cargo clippy --all-targets -- -D warnings
```

## 使用流程

1. **导入**：拖入或选择 LAS 1.0–1.4 / 二进制 PLY。文件在浏览器内流式解析，原始文件不上传。
2. **审阅候选**：稀疏离群、离地异常层、复合证据、HAG 高度层。点“定位”飞过去，点“清理”删除；删除和恢复都能撤销。
3. **补充处理**：切到“AI 指令”按 HAG 指定高度，或用手动裁剪框选；也可以对剩余未归类点“重新初筛”。
4. **导出**：LAS 1.2 或二进制 PLY。导入数据会回到原始文件逐点重写，全分辨率导出。

常用指令：

```text
清理稀疏离群点
清理离地异常层
清理高度层 1
删掉高于地面 4 米
删掉低于地面 0.2 米
只保留主体
重新初筛
```

## 架构

```mermaid
flowchart LR
  A["LAS / PLY 文件"] -->|流式解析 + 体素降采样| B["Three.js 展示点云"]
  A -->|Transferable Float32Array| C["Coordinator Worker"]
  C -->|Morton 索引 / 地面滤波 / 逐点 HAG| C
  C -->|"73 Tile · 5 m core + 1 m halo"| D["8 × Tile Worker<br/>Rust/WASM ROR + EMS"]
  D -->|flags + reasons| C
  C -->|"HAG + summary"| B
  B -->|"存活掩码 · 体素映射"| E["全分辨率 LAS / PLY"]
```

- 系统分层、crate 职责、WASM ABI、并发与内存模型、显示 / 导出语义见 [ARCHITECTURE.md](ARCHITECTURE.md)。
- 内核 crates 位于 [`core/`](core/)，Web 工作台位于 [`app/`](app/)。

## 隐私与数据

- 点云只在本地浏览器内解析、计算和导出，**没有上传接口，也没有后端**。
- 原始扫描文件只读使用；仓库不提交私有 LAS / LAZ / PLY，也不提交 10M 脱敏 `.cloud` 资源。
- 公网演示包含 USGS 公开数据及作者私有的 1000 万点实扫数据（坐标已做脱敏偏移，无真实坐标与个人身份信息）。
- 10M 演示不包含 RGB，只保留强度与相对高程；所有性能数字均为本机聚合指标。
- 文字指令由本地规则解析，不调用云端模型。

## 验证

- Phase 1 / Phase 2 对比、HAG 指令精度、指令拦截、重筛与高度层回归：[B_PLAN_FINAL_REPORT.md](B_PLAN_FINAL_REPORT.md)
- 截图：[docs/screenshots](docs/screenshots)
- 内核源码、构建与测试：[core/README.md](core/README.md)

## 项目状态（2026-11-26）

- 线上工作台已发布 LA / 脱敏 10M / 50K 三数据集版本，直达链接见「在线体验」。
- 源码：GitHub `main` @ `dcd51be`（v2.0 代码基线 `9bab05a`；无 tag/release）。
- 参赛帖：天池 [1108966](https://tianchi.aliyun.com/forum/post/1108966) 已同步 10M 直达链接与最新隐私口径。

## 许可

- 几何与 WASM 内核（`core/crates/*`）：[Apache-2.0](core/LICENSE)
- Web 工作台、交互语义与产品代码（`app/`）：保留所有权利，未经作者书面授权不得用于商业产品或参赛作品抄袭。

© 2026 CloudSweeper · 2026 Qoder 高校创造力大赛参赛作品