# STATE
- 里程碑: B0 本地完成（分支 release/baseline-demo-switcher，7 commits）；CS-310a 本地完成（916a787，分支 ci/wasm-pack-gate）
- 阻塞: 推送无凭据（GITHUB_TOKEN/GH_TOKEN absent；gh 未安装；无 SSH 私钥；remote 为 HTTPS）→ 规则 B，需用户提供
- 本地验证: wasm-pack 0.15.1 两 crate exit 0；cargo test exit 0；npm ci + npm run build exit 0；app/src/wasm 重建无差异
- 根因修复: .gitattributes(app/dist/** -text) + dist blob 归一为 LF；重建后 git status app/dist 严格为空（无需 ignore）
- 待 CI 证据: wasm-pack 0.15.1 Install step 是否绿（绿保留，红回退 0.13.1）；cache-miss 两次 push 验证
- 下一步: 拿到凭据后 push B0 开 PR -> push ci/wasm-pack-gate 开 PR 看 CI -> contracts -> CS-310
- 未提交: contracts/, docs/adr/, V2_ARCHITECTURE_HANDOVER.md, .qoder.site 描述
- 注意: main/ci 分支上 4 个 demo JSON 显示未跟踪（B0 的 .gitignore 未合入），切分支时勿提交
- 待办: CI 加 fmt/clippy；100M 合成器；10M/28.76M 基准脚本
