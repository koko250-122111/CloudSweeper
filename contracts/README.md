# contracts/ · v3.0 接口冻结草案

`CONTRACT_VERSION = 1`（定义在 `errors.ts`）。草案状态，M1 冻结。
标注 `[M1 冻结]` 的语义在 M1 之后**只增不改**；标注 `[M2 可扩展]` 允许新增字段/类型，不允许改既有语义。

## 冻结级别

| 文件 | 级别 | 约束 |
| --- | --- | --- |
| `errors.ts` | M1 冻结 | 错误码字符串永不复用、永不改名；只允许新增 |
| `edit-store.ts` | M1 冻结 | 索引空间、掩码语义、`version` 语义、预算淘汰语义 |
| `point-store.ts` | 接口 M1 冻结 / 实现 M2 可扩展 | MVP 单节点退化实现；M2 换多节点，**接口签名不变** |
| `ingest.ts` | 消息协议 M1 冻结 / 格式集 M2 可扩展 | 新增格式只能加 `IngestFormat` 成员 |
| `export.ts` | M1 冻结 | 快照语义、计数校验、header 回填规则 |
| `semantic.ts` | M2 可扩展 | M1 只有几何候选，`model: "geometric"` |
| `intent.ts` | 拒绝码 M1 冻结 / 目标类型 M2 可扩展 | 新增 `Target` 成员不得改变既有拒绝优先级 |

## 序列化约定（写错会 detach 主线程数据或静默拷贝 GB 级数组）

| 消息 | 方向 | 方式 | 原因 |
| --- | --- | --- | --- |
| `IngestNodeMessage`（负载 `IngestNodePayload`） | worker → main | **Transferable**：`positions` / `intensity` / `rgb` / `voxelCounts` | 大数组零拷贝 |
| `IngestStartMessage` | main → worker | structured clone（`File` / `FileSystemFileHandle`） | `File` 不可 transfer |
| `EditSnapshot` | main → export worker | **先 copy 再 Transferable**（`bits`） | 主线程仍需保留 bitset |
| `SemanticInput` | main → semantic worker | **structured clone（拷贝），禁止 transfer** | transfer 会 detach 主线程点数据 |
| `Evidence*` | 双向 | 维持现状（Transferable） | 不在 v3 改造范围 |

## 取消语义（所有 worker 协议统一，不得各自实现）

1. 主线程 `AbortController.abort()` → `postMessage({ type: "cancel", runId })`。
2. worker 每处理 `CANCEL_CHECK_RECORDS`（= 4096，定义在 `errors.ts`）条记录检查一次取消标志，抛出 `CsError(CANCELLED)`。
3. worker 必须在 `CANCEL_GRACE_MS`（= 2000，定义在 `errors.ts`）内自行退出；超时主线程 `terminate()`。
4. 所有跨线程消息带 `runId` 与 `v`；主线程丢弃 `runId !== current` 的消息并计入 `STALE_RUN`。
5. 取消不留半成品：ingest 丢弃未提交 node；export 调用 `abort()`（Chrome 内部临时文件被丢弃）；semantic 丢弃未完成 batch。

## 版本字段

- 每个跨线程消息带 `v: CONTRACT_VERSION` 与 `runId: number`。
- 收到 `v !== CONTRACT_VERSION` → 直接拒绝并报 `CS_CONTRACT_MISMATCH`，**不做静默兼容**。
- `EditStore.version` / `PointStore.version` 是本地单调递增版本号，与协议版本无关，禁止混用。

## 索引空间（三个模块共用，最容易不一致的地方）

- 全局展示点索引 `0 .. count-1`，**按 Morton 键升序排列**（M1 起）。
- Node `i` 覆盖连续区间 `[nodeRange(i)[0], nodeRange(i)[1])`，区间不重叠、覆盖全域。
- `EditStore` / `CandidateStore` / `ExportWorker` / `SemanticWorker` 全部使用**全局索引**，不得使用 node 局部索引。
- 预览节点（level 0）**不在索引空间内**，只用于渲染，禁止被编辑/导出/语义引用。
