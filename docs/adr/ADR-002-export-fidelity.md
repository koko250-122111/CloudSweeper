# ADR-002 · 导出保真契约

- 状态：草案（待 M0 实验 3 通过后转正）
- 日期：2026-12-10
- 关联工单：CS-304（导出 Worker）、CS-310（M0 测量）
- 相关代码：`app/src/lib/exportImport.ts:194-322`（`writeSourceRecords`）、`:277-281`（字段清零）

## 背景

v2 导出是「回读原始文件 + 逐点查 `Map` + 逐字段重编码」，实测影响：

- 硬编码写入 return=1、classification=0、scan angle=0、user data=0、point source=0（`exportImport.ts:277-281`）。
- 输入 point format 3 时输出 format 2，**GPS time 被丢弃**。
- RGB 先降到 8 bit 再 `×257` 写回 16 bit 字段（`exportImport.ts:240-244, 282-286`）；宽色源（>255）会丢低位。
- LAS 强度实际保留 uint16（`:238, :276`）——交接文档 C6 写「强度 16→8」不准确，但 RGB/分类/GPS 的损失是真的。
- 没有 header/VLR 拷贝路径，CRS 只能靠 scale/offset 重建。
- 导出读的是 `data.alive` 活引用，导出期间若有编辑会产出混合快照。

对测绘/工程下游，「清理噪点」不应改变存活点的分类码、GPS 时间、点源 ID 与 CRS。删点工具一旦改数据，就不能进生产流程。

## 决策

1. 导出改为**只解码 xyz + 整条原始记录字节拷贝**：命中体素且 alive → 拷贝 `recordLength` 字节，不重编码任何字段。
2. **原样拷贝源 header + VLR**（`[0, pointOffset)`），保留 CRS、extra bytes、全局编码；仅回填点数与 bounds：
   - LAS 1.2：legacy count @107、points by return @111、bounds @179 起。
   - LAS 1.4：legacy count @107（>2^32-1 时写 0）、extended count @247、extended by return @255、bounds @179 起。
   - PLY：`element vertex N` 用定宽 + 空格填充，保证 header 字节长度不变。
3. 保留输入 point format；**不再**统一输出 format 0/2。需要统一格式时提供显式「兼容模式」，并在 UI 说明会降位。
4. 导出基于 `EditStore.snapshot()` 冻结；导出期间允许继续编辑，本次输出不受影响，UI 明示快照时间。
5. 计数校验：`written === Σ alive[i] × voxelCounts[i]`，不等即失败并 `abort()`，不产出文件。
6. 体素键必须用与 ingest 完全相同的整数规则（同一 `origin`/`units`），禁止两侧各写一份浮点实现。
7. M1 格式支持范围：LAS 1.2/1.4 point format 0–3。format 6–10 与 LAZ 显式拒绝并给转换建议，**不做静默降级**。

## 备选

| 备选 | 不选原因 |
| --- | --- |
| 继续重编码，但补齐 classification/GPS | 仍会引入位深与字段语义差异；且逐字段编码比字节拷贝慢 |
| 统一输出 LAS 1.2 format 2 | 丢掉 GPS time 与扩展字段，下游无法接受 |
| 导出为 LAZ | 需要引入压缩器，v3 不做；保真优先于体积 |
| 边导出边读活 `alive` | 无一致性保证；用户编辑即产生混合文件 |

## 后果

- 正面：存活点逐字节保真；CRS 保留；导出从「解码+编码」降为「过滤+拷贝」，接近磁盘吞吐。
- 负面：输出格式与输入绑定，用户可能期望统一格式；需要 `seek` 回填能力（不支持时需两遍扫描）。
- 依赖：`FileSystemWritableFileStream.seek()`；`showSaveFilePicker` 必须在主线程用户手势中调用，句柄可结构化克隆到 worker。

## 回退条件

- 触发信号：M0 实验 3 中 laspy/CloudCompare 读回失败、header count/bounds 不一致，或 `seek` 不可用。
- 回退动作：① 改两遍扫描（先统计 count/bounds，再顺序写）；② 若某格式无法保真，则对该格式显式拒绝并提示外部工具转换，**不允许**回退到「静默重编码」。

## 附：M0 验证范围与 fixture 现状（2026-12-10 核实）

### M0 验证的是机制，不是整数口径

M0 导出原型只验证两件事：

1. 「整条记录字节拷贝 + header/VLR 原样拷贝 + `seek` 回填」这套机制在浏览器 FSA/OPFS 上成立；
2. `written === expectedRawCount`，且 header count/bounds 正确。

`verify-export.py` 独立实现的是 **v2 浮点体素口径** `floor((x - gridMin) / voxelSize)`，与被测应用共用同一口径，
因此它能验证「过滤 + 拷贝」的正确性，**不能验证整数口径（`units` / `div_euclid`）的正确性**。
整数口径的等价性属于 CS-302（100 万点双口径逐点比对，差异 ≤0.1%），不在 M0 范围。

### fixture 字段现状（本机 `app/tools/rgb_fixtures/`，已逐个读 header 核实）

| fixture | 格式 | 点数 | classification | intensity | RGB | GPS time |
| --- | --- | ---: | --- | --- | --- | --- |
| `rgb_fmt2.las` | 2 | 200 | 全为 1 | 200 个不同值，max 7363 | max 255 | 无 |
| `rgb_fmt3_wide.las` | 3 | 200 | 全为 1 | 200 个不同值 | max 65535（宽色） | **仅 1 个取值** |
| `dup_rgb.las` | 2 | 400 | 全为 1 | 不同值 | max 255 | 无 |
| `rgb.ply` / `rgb_scene.ply` | PLY | 200 / 15400 | 无字段 | **无字段** | uchar | 无 |

据此，字段保留断言分三档：

| 断言 | 强度 | 判据 |
| --- | --- | --- |
| 强度（16-bit） | 强 | 输出逐点等于源（200 个不同值可检出截断/错位） |
| RGB（含 16-bit 宽色） | 强 | `rgb_fmt3_wide` 覆盖 65535，可检出降到 8 bit |
| classification | 中 | 值恒为 1，只能检出「被清零」，不能检出逐点错位 |
| GPS time | **弱** | 仅 1 个取值，只能断言「字段未被清零、记录长度不变」 |
| PLY 强度 / 分类 | 不可测 | fixture 无该字段 |

### 待补 fixture

1. `cls_multi.las`：classification 至少 3 个取值（如 2 / 6 / 7），用于逐点分类保真。
2. `gps_spread.las`：format 3，GPS time 逐点不同（如递增），用于 GPS 逐点保真。
3. `intensity.ply`：带 `property ushort intensity` 的二进制 PLY，用于 PLY 强度保真。
4. `recordlen35.las`：recordLength = 35 的最小 LAS（对应真实 `WhiteCloud.las` 的非标准 35；私有数据不能入库）。
5. `fmt6_min.las`：LAS 1.4 format 6 最小样例，M2 扩展用（M1 显式拒绝）。

在 1–3 补齐之前，M0 的字段保留结论只能表述为「RGB + 强度（+ 分类未被清零）保真，GPS 逐点保真待测」。
