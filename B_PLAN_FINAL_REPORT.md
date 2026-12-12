# B 计划 · 最终回归报告（v2.0 封板）

**日期：2026-11-26**
**对象：CloudSweeper 浏览器工作台 · Day 8 Phase 2（8 Worker 并发 + 逐点 HAG 指令 + Worker 重筛 + HAG 高度层）**

---

## 0. 结论

Phase 2 的四项任务全部完成，并用 10M 级真实扫描做了端到端回归：

| 项目 | 结果 |
| --- | --- |
| 8 Worker 并发池 | 73 Tile / 8 Worker，去噪墙钟 **127.7 ms**（单 Worker 基线 763 ms） |
| 10M 导入端到端 | **3,167 ms**（解析 2,491 ms + 初筛 676 ms），WASM 峰值 **166.6 MiB** |
| HAG 高度指令 | 4 m / 0.25 m 精准执行；6 m 边界命中 0 点且禁用执行；0.5 m（77%）被二次确认拦截 |
| 危险指令拦截 | “删除全部点”“删除地面”在解析层直接拒绝，不生成执行按钮 |
| 重筛 | 只扫描未归类存活点，真实扫描 816,876 / 命中 54 / 493 ms |
| HAG 高度层 | 自动识别 0.05 / 3.15 / 5.45 m 三层，清理第二层精确命中 122,935 点 |
| 生产构建 | `tsc --noEmit && vite build` 通过；`new URL` 警告已消除 |

---

## 1. 测试环境与数据

- 操作系统：Windows 11（10.0.26200，x64）
- 浏览器：Chromium 150（QoderCN 桌面内置，Electron 43.8.4），桌面端
- 逻辑核心：32；Worker 池按设计上限取 **8**
- 数据：真实私有扫描（仅本机），LAS 1.2 / point format 3（RGB）/ **10,003,383 点** / 334 MB / scale 0.0001
- 网页展示：**1,301,044 点**（体素降采样），预设 `dense_indoor`
- 隐私：原始 LAS 仅本机使用；本报告只包含聚合指标，不含原始点、坐标或截图
- README 截图使用公开 LA Downtown 演示瓦片

---

## 2. 并发池回归

### 2.1 最终一次 10M 导入的原始日志

```text
[CloudSweeper] import · dense_indoor · {
  "points": 1301044, "flagged": 179, "ror": 162, "ems": 18,
  "ground": 223080, "belowGround": 25136,
  "hag": [-4.2499, 2.5637, 5.4848],
  "timings": {
    "indexMs": 257.4, "groundMs": 148.2, "prepareMs": 52.8,
    "denoiseMs": 127.7, "denoiseWallMs": 127.7,
    "finishMs": 12.5, "totalMs": 598.6,
    "poolSize": 8, "tileCount": 73
  },
  "memoryPeakMiB": 166.625
}
[CloudSweeper] import wall · parse 2491 ms · evidence 676 ms · total 3167 ms
```

### 2.2 口径说明

- `denoiseWallMs`：主线程收到 `prepared` 后，到 73 个 Tile 全部完成的时间（含调度与合并）。
- `totalMs`：index + ground + prepare + denoise + finish，不含 Worker 启动与 WASM 初始化。
- `evidence` 墙钟 676 ms：包含 8 个 Worker 的启动与包初始化，因此大于 `totalMs`。
- `memoryPeakMiB`：Coordinator + 8 个 Tile Worker 的 WASM 内存合计峰值。

### 2.3 Phase 1 / Phase 2 对比

| 指标 | Phase 1（单 Worker） | Phase 2（8 Worker） | 变化 |
| --- | ---: | ---: | ---: |
| 去噪 WASM 墙钟 | 763 ms | **127.7 ms** | 约 6.0× |
| 初筛端到端（含 Worker 启动） | 822 ms | **642–676 ms** | 约 18–22% |
| 导入端到端 | 3,701 ms | **2,935–3,249 ms** | 约 12–21% |
| WASM 峰值内存 | 103.4 MiB | 163.8–166.6 MiB | +60.4–63.2 MiB |
| Tile 数 / Worker 数 | 1 / 1 | 73 / 8 | — |

说明：Phase 2 的多次运行受 CPU 状态与后台负载影响：本轮去噪墙钟 127.7 ms，早期同配置运行的管线 `totalMs` 为 561–599 ms；`evidence` 墙钟稳定在 642–676 ms，导入端到端稳定在 2.9–3.2 s。

### 2.4 成本结构

- 解析 + 降采样：**2,491 ms，占导入总时长 78.7%**，当前最大单项，已冻结。
- 初筛：676 ms，其中 index 257 ms、ground 148 ms、prepare 53 ms、denoise 128 ms、finish 13 ms。
- 内存：多出的约 63 MiB 来自 8 份 WASM 实例，换取近线性去噪加速。

---

## 3. HAG 高度指令

### 3.1 HAG 基础数据

| 指标 | 数值 |
| --- | ---: |
| 最小 HAG | −4.25 m |
| 平均 HAG | 2.56 m |
| 最大 HAG | **5.48 m** |
| 地面点 / 地下点 | 223,080 / 25,136 |

### 3.2 精度与边界测试

| 指令 | 计划点数 | 结果 |
| --- | ---: | --- |
| 删掉高于地面 4 米 | 335,584 | 执行成功；EMS 层 17→0、复合 1→0、稀疏 161→140（清掉 21 个低于地面的异常点）；撤销全部恢复 |
| 删掉低于地面 0.25 米 | 27,691 | 执行 + 撤销正常 |
| 删掉高于地面 6 米 | **0** | 提示“当前保留点中没有满足该 HAG 条件的点”，执行按钮禁用；与 max HAG 5.48 m 精确吻合 |
| 删掉高于地面 0.5 米 | 1,007,203（77%） | 内联警告 + 二次确认；取消后 0 点被删 |

### 3.3 二次确认原文

```text
这次将清理 1,007,203 点，约占当前可见点的 77%，可能包含主体结构。

建议先「定位」确认范围。仍要继续吗？
```

确认阈值：单次操作 **> 35% 且 > 100,000 点**。返回“取消”后，撤销栈保持为空，未发生任何删除。

---

## 4. 指令安全拦截

| 指令 | 拦截结果 |
| --- | --- |
| 删除全部点 | “这条指令会删除全部点，已拦截。请说清楚要删哪一类，或用‘只保留主体’。” |
| 删除地面 | “‘删除地面’容易误删主体，已拦截。可以改用‘删掉地下 0.2 米以下的点’。” |
| 轨迹 / 人影等无法对应证据的描述 | 明确说明当前无轨迹类候选，建议手动裁剪，不猜测删除 |

拦截发生在 `parseCommand` 阶段，不生成 `CommandPlan`，UI 不显示执行入口。

---

## 5. Worker 重筛

| 数据 | 扫描点 | 跳过（已归类） | 命中 | 新候选 | 耗时 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 真实扫描 10M 展示点 | 816,876 | 484,168 | 54 | 1 组 | 493 ms |
| LA Downtown 演示 | 29,459 | 0 | 0 | 0 | 235 ms |

设计说明：`rescanAlive` 只处理“存活且尚未归类”的点。已归类的 ROR / EMS / 高度层点会被跳过，保证重复重筛的幂等性，避免同一批点反复生成候选。

---

## 6. HAG 众数高度层

### 6.1 自动拆层结果

| UI 名称 | 众数 HAG | ±0.18 m 带内点数 | 备注 |
| --- | ---: | ---: | --- |
| 高度层（HAG）1 | 0.05 m | 208,387 | 疑似首层地坪 |
| 高度层（HAG）2 | 3.15 m | 122,935 | 疑似二层地坪 / 平台 |
| 高度层（HAG）3 | 5.45 m | 152,691 | 可能是顶棚或屋面 |

### 6.2 语义修正

原 UI 统称“第一/二/三层地坪”，但 5.45 m 层很可能是顶棚。v2.0 已统一改为 **高度层（HAG）1–3**，卡片说明明确标注“可能为地坪 / 平台 / 顶棚”。指令层保留“第 N 层地坪”与“高度层 N”两种说法。

### 6.3 清理回归

- “清理第二层地坪”精确计划 **122,935** 点。
- “清理全部建议”只统计非高度层候选（179 点）；重筛新增 1 组 54 点后，共执行删除 **233** 点。
- 高度层只损失与证据候选重叠的点：第一层 208,387→208,376（−11），第二层 122,935→122,922（−13）。
- 撤销后所有计数完整恢复。

---

## 7. 构建与发布检查

```text
> cloudsweeper@2.0.0 build
> tsc --noEmit && vite build

✓ 1597 modules transformed.
✓ built in 7.69s
```

- `new URL("../", import.meta.url)` 构建警告已修复：`loadCloud.ts` 改用 `import.meta.env.BASE_URL`。
- 剩余警告仅为 chunk 体积提示（`index-*.js` 956 kB / gzip 249 kB），不影响运行。
- 产物：
  - `denoise-coordinator.worker` 15.02 kB
  - `denoise-tile.worker` 7.80 kB
  - `evidence.worker` 12.05 kB
  - `cs_browser_bg.wasm` 229.01 kB（gzip 79.75 kB）
  - `cs_denoise_bg.wasm` 169.34 kB（gzip 61.19 kB）
- `package.json` 版本已升至 **2.0.0**。

> 说明：当前工作目录已是 git 仓库并发布到 GitHub；`main` @ `dcd51be`（代码基线 `9bab05a`，README 直达链接提交 `dcd51be`）。仍未创建 `v2.0` tag/release，版本由 `app/package.json` 2.0.0 + 提交固化；如需要真实 tag，另行确认。

---

## 8. 已知边界

1. 解析 10M / 334 MB LAS 约 2.5 s，是导入主要成本；本轮不再优化。
2. 8 Worker 是设计上限，32 核机器也不会超过 8，以控制内存。
3. 高度层是水平 HAG 带，可能是地坪、平台或顶棚，不保证可步行。
4. 重筛只覆盖存活且未归类的点，已归类点不会重复生成候选。
5. LAZ 不支持，需先解压；ASCII PLY 不支持导入。
6. 目标平台为 Chrome / Edge 桌面版。

---

## 9. 封板结论

- Phase 2 四项任务（并发池、HAG 高度指令、Worker 重筛、HAG 众数高度层）全部完成并通过真实 10M 数据回归。
- 引擎具备商业级演示水准：10M 数据 3.2 s 可用、8 核并发去噪 127.7 ms、指令可拦截、删除可撤销、导出全分辨率。
- 文档与引导语已同步到 v2.0 语义：README、ARCHITECTURE、产品介绍与帮助页。

**B 计划 v2.0 · 封板。**

---

## 附录：发布与分发状态（2026-11-26 晚）

前 9 节是 B 内核回归口径；线上发布与外部状态以本节为准。

| 项目 | 状态 |
| --- | --- |
| Qoder Sites | https://cloudsweeper-2moe6xg7942.qoder.zone/ 已发布三数据集版本：LA 城市航测（默认）/ 脱敏 10M 实扫 / 50K 切片 |
| 10M 直达 | https://cloudsweeper-2moe6xg7942.qoder.zone/?dataset=indoor-10m 已上线：1,301,044 展示点，6 处候选，HAG 0.05 / 3.15 / 5.45 m，无 RGB |
| 50K 直达 | https://cloudsweeper-2moe6xg7942.qoder.zone/?dataset=slice-50k 已上线：50,000 展示点（D0 局部切片） |
| GitHub | `main` @ `dcd51be`（v2.0 代码基线 `9bab05a`；无 tag/release） |
| 天池帖子 | https://tianchi.aliyun.com/forum/post/1108966 已补入 10M 直达链接并修正旧 USGS 文案；服务端 `gmtModified=2026-11-26 21:12:43` |
| 数据边界 | 10M / 50K 脱敏资源只存在于本地与 Qoder Sites，被 `.gitignore` 排除；GitHub 不含私有扫描或脱敏资源 |

验证口令：Qoder Sites 发布 `published=true`；GitHub 推送 `9bab05a..dcd51be` 且远端与本地一致；天池改动经服务端回读与公开页复核。