# CloudSweeper 架构

**一套纯浏览器的点云清理系统：Rust 负责精确几何，WASM 负责跨语言边界，Web Worker 负责并发，Three.js 负责交互，TypeScript 负责产品语义。**

没有后端。点云从文件进入到文件导出，全程不离开本机。

## 1. 设计约束

- **精确优先**：邻域计数、地面高度、HAG 都必须是可复现的精确结果；展示可以降采样，导出必须全分辨率。
- **主线程不阻塞**：10M 级数据下，解析、索引、地面、去噪、导出都不能产生长任务卡顿。
- **人工确认制**：算法只产出建议与证据，删除是显式的用户动作，且可撤销。
- **零上传**：没有服务端接口；Worker 之间只传 `Transferable` 缓冲区。

## 2. 系统分层

```mermaid
flowchart TB
  subgraph UI["Web 工作台 · React 19 + Three.js"]
    M["主线程<br/>状态机 / 候选卡片 / 指令解析 / 导出"]
    V["PointCloudViewer<br/>aFlag · aHag · 颜色模式 · 裁剪"]
  end
  subgraph WK["Web Workers"]
    C["denoise-coordinator.worker<br/>Day7Coordinator"]
    T["denoise-tile.worker × 4–8<br/>denoise_tile_wasm"]
    E["evidence.worker<br/>小数据单 Worker 回退"]
  end
  subgraph RUST["Rust / WASM 内核"]
    I["cs-index<br/>Morton + 物理网格"]
    G["cs-ground<br/>地面滤波 + HAG"]
    D["cs-denoise<br/>精确 ROR / EMS"]
    B["cs-browser<br/>Day7Coordinator ABI"]
  end
  M --> V
  M -->|"prepare / request-tiles / finish"| C
  C --> I
  C --> G
  C --> B
  C -->|"Tile: core + 1 m halo"| T
  T --> D
  T -->|"flags + reasons"| M
  C -->|"HAG + summary"| M
  M -.->|"< 200k 点"| E
```

## 3. 代码地图

| 路径 | 职责 |
| --- | --- |
| `core/crates/cs-core` | 最小几何类型、Morton 编码、公共约束 |
| `core/crates/cs-index` | 21 位量化、Morton 稳定排序、物理网格目录、固定半径精确邻域 |
| `core/crates/cs-features` | 精确局部 PCA：法向量、表面变化率、局部密度 |
| `core/crates/cs-io` | LAS 读取与局部重心化（native 基准 / CLI 路径） |
| `core/crates/cs-denoise` | 精确 SOR / ROR 与 EMS 证据核，Tile 级 WASM ABI |
| `core/crates/cs-ground` | 自适应格网地面分割、逐点 HAG、HAG 直方图 |
| `core/crates/cs-pipeline` | native 端到端管线（基准与回归，不在 Web 热路径） |
| `core/crates/cs-browser` | 浏览器组合层：`Day7Coordinator`、Tile 任务、汇总输出 |
| `app/src/lib/importCloud.ts` | 浏览器内流式 LAS / PLY 解析、体素降采样、体素映射表 |
| `app/src/lib/evidence.ts` | 单 Worker / 并发池调度入口、预设判定、候选写回 |
| `app/src/lib/denoisePool.ts` | 协调者 + Tile Worker 池、批次调度、计时与内存统计 |
| `app/src/lib/rescan.ts` | 存活且未归类点的增量重筛 |
| `app/src/lib/floorLayers.ts` | 逐点 HAG 直方图众数 → 高度层候选 |
| `app/src/lib/commandParser.ts` | 本地指令解析、HAG 高度指令、危险指令拦截 |
| `app/src/lib/exportImport.ts` | 原始文件流式重读、体素映射、全分辨率 LAS / PLY 写出 |
| `app/src/lib/PointCloudViewer.ts` | Three.js 渲染、候选着色、标记 / 隐藏、相机与裁剪 |

## 4. WASM ABI

### 4.1 协调者

`Day7Coordinator` 由 `cs-browser` 导出，生命周期：

```text
new(positions: Float32Array, preset: "dense_indoor" | "sparse_aerial")
build_index()      // Morton 排序 + 物理网格，一次性建立全局邻域
fit_ground()       // 自适应格网地面滤波，输出逐点 HAG
prepare_tiles()    // 切分 5 m core + 1 m halo 的 Tile 计划
tile(ordinal)      // 取出一个 Tile 任务（positions / hag / core_ids / fallback）
finish()           // 汇总 HAG、直方图、地面统计
uses_global_fallback()
```

### 4.2 Tile 任务

```text
WasmTileTask
  take_positions()      Float32Array  // core + halo
  take_hag()            Float32Array
  take_core_ids()       Uint32Array   // 映射回全局索引
  take_fallback_flags() Uint8Array    // 全局回退证据
  take_fallback_scores()Float32Array
```

Tile Worker 调用：

```text
denoise_tile_wasm(positions, hag, coreCount, preset, fallbackFlags, fallbackScores)
  -> flags: Uint8Array     // 仅 core 点
  -> reasons: Uint8Array   // bit 1 SOR / bit 2 ROR / bit 4 EMS
  -> flagged / rorFlagged / emsFlagged
```

主线程按 `core_ids` 将 Tile 结果写回显示点数组；跨 Tile 的边界证据由 halo 与全局回退保证一致。

## 5. 数据流

```mermaid
sequenceDiagram
  participant M as 主线程
  participant C as Coordinator
  participant T as Tile Workers
  participant V as Three.js
  M->>C: prepare(positions, preset)
  C->>C: build_index()
  C->>C: fit_ground() → HAG
  C->>C: prepare_tiles()
  C-->>M: prepared(tileCount, timings, memory)
  loop 空闲 Worker 驱动的批次
    M->>C: request-tiles(count)
    C-->>M: tile-batch(...)  Transferable
    M->>T: tile(task)
    T-->>M: flags / reasons / kernelMs
  end
  M->>C: finish
  C-->>M: summary(HAG, histogram, ground stats)
  M->>V: aFlag / aHag 属性更新
```

### 5.1 导入与展示

1. `importCloud.ts` 流式读取文件头与点记录，校验 LAS / PLY 结构。
2. 以包围盒对角线 / 2400 选择体素尺寸（0.004–0.8 m），保留每个体素的首个点为展示点，同时建立 `voxelKeys → displayIndex` 与 `voxelCounts`。
3. 展示点坐标、强度、RGB 与体素映射表中转入 `CloudData`。
4. `preset` 由体素尺寸决定：≥ 0.3 m 为 `sparse_aerial`，否则 `dense_indoor`。

### 5.2 证据与候选

- **ROR（稀疏离群）**：固定物理半径邻域内的点数低于阈值；孤立点 PCA 无效属于正常情况，不据此删除。
- **EMS（离地异常层）**：局部 core 的 HAG 直方图主模态之外，且满足支撑与占比约束。
- **复合证据**：ROR 与 EMS 同时命中，单独成组。
- **HAG 高度层**：对逐点 HAG 以 0.1 m 分箱、3 bin 平滑，取至少相隔 1.6 m 的众数峰，±0.18 m 形成水平带。UI 统称“高度层（HAG）”，因为同一高度带可能是地坪、平台或顶棚。

候选组只写入颜色掩码；高度层不写入候选掩码，因此 ROR / EMS 的标记不受影响。

### 5.3 删除与撤销

- `alive: Uint8Array` 是唯一事实来源；渲染、候选计数、导出都以它为准。
- 删除 / 恢复操作压入撤销栈，支持重做；候选卡片的存活数在每次变更后重算。
- 大比例操作（> 35% 且 > 100,000 点）在执行前弹出二次确认。

### 5.4 导出

- **导入数据**：回到原始文件逐点重读；每个原始点计算体素键，查到展示索引，若该展示点为存活则写出。结果是全分辨率、保留原始强度与 RGB 的 LAS / PLY。
- **演示数据**：直接导出当前展示点。
- LAS 写出格式 0（无 RGB）或 2（有 RGB），坐标按文件尺度量化。
- 二进制 PLY：导入数据用 double XYZ 保证全分辨率精度；演示数据用 float XYZ 轻量导出。

## 6. 地面与 HAG

`cs-ground::fit_ground` 的管线：

1. 按配置的格网尺寸统计每格点的高程分位数（默认取低分位），格内点不足则留空。
2. `reject_low_spikes`：剔除明显低于邻域的尖刺格。
3. `fill_empty`：对空格做邻域插值填充。
4. `progressive_opening`：渐进形态学开运算，迭代扩大窗口，逼近真实地形。
5. 对每个点做双线性地形采样，得到 `ground_z` 与 `hag = z - ground_z`。
6. 输出地面统计：占用格、填充格、低点剔除数、地面点、地下点、HAG 均值 / 最小 / 最大。

该路径使用确定性的分位数与形态学运算，不做随机采样近似。

## 7. 并发与内存模型

- 每台设备最多 8 个 Tile Worker：`max(4, min(8, cores - 1))`，并受点数上限约束（每 150k 点约 1 个 Worker）。
- Coordinator 独占一份全局位置、索引、地面栅格与 HAG；Tile Worker 只持有当前 Tile 的 core + halo。
- Worker 之间使用 `Transferable` 传递 `Float32Array` / `Uint8Array`，避免结构化克隆。
- 每个 Tile Worker 拥有独立 WASM 内存；实测 10M 数据峰值 = Coordinator + 8 Worker ≈ 166.6 MiB。
- 主线程只做调度、合并与 UI，不在主线程执行任何 O(N) 几何计算。

## 8. 指令系统

`commandParser.ts` 是纯本地规则引擎，不调用云端模型：

- 类别指令：稀疏离群、离地异常层、复合证据、高度层 1–3。
- 高度指令：`高于 / 低于地面 N 米`，直接比较 WASM 输出的逐点 HAG。
- 保留 / 清理指令：只保留主体、清理全部候选。
- 安全拦截：删除全部点、删除地面、无法对应证据的轨迹类描述，都会拒绝执行。
- 执行前生成 `CommandPlan`，展示点数、处理后剩余与比例；大比例操作再触发二次确认。

## 9. 性能工程要点

- Morton 排序 + 物理网格，把固定半径查询从 O(N²) 降到近 O(N)。
- 5 m core + 1 m halo 切 Tile，平衡边界证据与调度粒度。
- 协调者集中做一次索引 / 地面 / 瓦片规划，Tile Worker 只做局部去噪。
- 批次调度由空闲 Worker 驱动，避免一次性物化全部 Tile。
- Worker 池在每次运行结束后终止，WASM 内存随 Worker 回收。

## 10. 已知边界

- 解析 10M / 334 MB LAS 约 2.5 s，是导入端到端的主要成本。
- 并发池上限 8，以控制 WASM 实例内存；更高核心数的机器不会自动超过 8。
- HAG 高度层是水平高度带，不保证每层都可步行；命名已改为“高度层（HAG）”。
- `rescanAlive` 只扫描存活且尚未归类的点，已归类候选不会重复生成。
- 仅支持 LAS 1.0–1.4 与二进制 PLY；LAZ 需先解压。
- 目标平台为 Chrome / Edge 桌面版。