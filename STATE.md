# STATE
- 里程碑: B0 本地完成（865ffcd / ce3d25c / b895546，分支 release/baseline-demo-switcher）；CS-310a 本地完成（916a787，分支 ci/wasm-pack-gate）
- 阻塞: 推送无凭据（credential.helper=helper-selector 交互挂起；无 GITHUB_TOKEN/GH_TOKEN；无 gh）→ 规则 B，需用户提供
- 本地验证: wasm-pack 0.15.1 构建两 crate exit 0；cargo test exit 0；npm ci + npm run build exit 0；app/src/wasm 重建后无差异
- 待 CI 证据: wasm-pack 0.15.1 的 Install step 是否绿（绿保留 0.15.1，红回退 0.13.1）
- 下一步: 拿到凭据后 push B0 开 PR -> push ci/wasm-pack-gate 开 PR 看 CI -> contracts -> CS-310
- 未提交: contracts/, docs/adr/, V2_ARCHITECTURE_HANDOVER.md, .qoder.site 描述
- 注意: main 上 4 个 demo JSON 因 B0 的 .gitignore 未合入而显示未跟踪，切分支时勿提交
- 待办: dist 行尾差异已在 verify 中忽略，仓库仍缺 .gitattributes；CI 加 fmt/clippy；100M 合成器
