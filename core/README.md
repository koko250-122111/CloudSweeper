# CloudSweeper 内核（Rust / WASM）

CloudSweeper 的几何与 WASM 内核，许可证为 [Apache-2.0](LICENSE)。

## Crate 职责

| Crate | 职责 |
| --- | --- |
| `cs-core` | 共享点类型、数学与错误定义 |
| `cs-io` | LAS 1.0–1.4 / 二进制 PLY 流式导入与导出 |
| `cs-index` | Morton 索引与精确半径邻域计数 |
| `cs-ground` | 自适应格网地面滤波与逐点 HAG |
| `cs-features` | ROR / EMS 证据核与局部特征 |
| `cs-denoise` | Tile 去噪管线与候选合并 |
| `cs-pipeline` | 原生端到端管线与 CLI |
| `cs-browser` | 浏览器侧 `wasm-bindgen` ABI |

## 构建浏览器包

前置条件：Rust stable、`wasm32-unknown-unknown`、`wasm-pack`。

```bash
cd core/crates/cs-browser
wasm-pack build --release --no-opt --target web --out-dir pkg-web

cd ../cs-denoise
wasm-pack build --release --no-opt --target web --out-dir pkg-web
```

前端通过 `app/scripts/sync-wasm.mjs` 同步这两个包；`app/src/wasm/` 已包含发布用的预构建副本。

## 测试

```bash
cd core
cargo test
cargo fmt --check
cargo clippy --all-targets -- -D warnings
```

## 说明

- 所有点云处理均在本地完成，没有上传接口，也没有后端。
- 公开演示数据位于 `app/public/data/`，为裁切后的 LA Downtown 公开城市点云瓦片。
- 性能与回归数字汇总见 [../B_PLAN_FINAL_REPORT.md](../B_PLAN_FINAL_REPORT.md)。