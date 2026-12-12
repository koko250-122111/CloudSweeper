# STATE
- 里程碑: main 已含 #1/#2/#3/#4；CS-310 PR #5 已开（5 commit），最新 head 10e256a，CI 全绿
- 合并前修正（已写入 PR #5 描述）: reviewable 改为按 data 绑定首帧（first-frame < reviewable 三次成立）；parse 口径与 v2 一致但运行时不同不可直接比；JS 堆改为固定点强制 GC 读数
- 实测（修正后）: parse 2322-2375 ms；首帧 +3054~3119 ms；可审阅 +3057~3121 ms；GC 后 @reviewable JS 99 / WASM 165-167 / GPU 32 MiB（合计 ~296 MiB，不含 worker JS 堆与 File 缓冲，是下限）
- 凭据: PAT cloudsweeper-push（Contents RW / PR RW / Actions R / Workflows RW，2027-03-12 到期），已 setx 到 GITHUB_TOKEN
- 卡在: 规则 C，CS-310 PR #5 待合并审批
- 下一步: 合并 PR #5 -> CS-301 展示点预算 -> CS-302 整数量化 -> CS-303 EditStore
- 未提交: V2_ARCHITECTURE_HANDOVER.md, .qoder.site 描述
- 待办: CI 加 fmt/clippy；100M 合成器；10M/28.76M 基准脚本
