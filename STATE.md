# STATE
- 里程碑: main 已含 #1/#2/#3/#4/#5（CS-310 合并点 6f420ea）；CS-301 进行中
- 基线（ADR-001 已写入）: first-frame ≈3.05 s > 3.0 s 失败阈值 = 当前不达标；CS-305 定位改为“修缺陷”，优先级不低于 CS-301
- CS-301 验收补充: 展示点预算改动后必须重跑 PR #5 的测量脚本（node scripts/bench/m0-memory.mjs --mode browser），first-frame 与 reviewable 退化不得超过 5%；若预算规则让 first-frame 变差，立即停下讨论，不硬推
- 凭据: PAT cloudsweeper-push（Contents RW / PR RW / Actions R / Workflows RW，2027-03-12 到期），已 setx 到 GITHUB_TOKEN
- 下一步: CS-301 展示点预算（chooseVoxelSize 预算驱动 + 超预算重试/拒绝 + UI 显示原始/展示/体素）-> 复测 -> CS-302
- 未提交: V2_ARCHITECTURE_HANDOVER.md, .qoder.site 描述
- 待办: CI 加 fmt/clippy；100M 合成器；10M/28.76M 基准脚本
