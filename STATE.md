# STATE
- 里程碑: B0 已提交（分支 release/baseline-demo-switcher，commit 865ffcd + 本 commit），尚未推送
- 已做: 切换器 + datasets.ts + dist 重建入库；STATE.md 与 scripts/verify/b0.sh 入库
- 验证: bash scripts/verify/b0.sh -> B0 VERIFY PASS
- 卡在: 规则 C，push 与开 PR 需批准；B0 合并前 main 上看不到 STATE.md
- 下一步: push B0 并开 PR -> CS-310a workflow（wasm-pack pin 以 CI 实测为准）-> contracts -> CS-310
- 未提交: contracts/, docs/adr/, V2_ARCHITECTURE_HANDOVER.md, .qoder.site 描述
- 待办: CI 加 fmt/clippy；100M 合成器；10M/28.76M 基准脚本
