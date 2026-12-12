# STATE
- 里程碑: main 已含 #1/#2/#3/#4；CS-310 PR #5 已开，CI 全绿（typecheck + 条件 step 双目录测试 + build）
- CI 结论: wasm-pack 0.15.1 保留；cache-miss 已验证；contracts typecheck 门禁已自检；PR #5 条件 step 实跑 bench(9 例) 与 contracts(5 例)
- 实测（已写入 PR #5 描述）: parse 1879-1918 ms；reviewable +2472~2522 ms；首帧 +2497~2548 ms；峰值 JS 287-378 MiB / WASM 166-167 MiB / GPU 32 MiB / 合计 370-391 MiB
- 凭据: PAT cloudsweeper-push（Contents RW / PR RW / Actions R / Workflows RW，2027-03-12 到期），已 setx 到 GITHUB_TOKEN
- 卡在: 规则 C，CS-310 PR #5 待合并审批
- 下一步: 合并 PR #5 -> CS-301 展示点预算 -> CS-302 整数量化 -> CS-303 EditStore
- 未提交: V2_ARCHITECTURE_HANDOVER.md, .qoder.site 描述
- 待办: bench CLI 默认 out 仍是 docs/bench/（含私有文件名，勿入库，建议改默认到 app/.test_bundles/bench/）；CI 加 fmt/clippy；100M 合成器
