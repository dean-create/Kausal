# S10 protected score_v2 ARCI：Node 独立审查

结论：在本次冻结来源范围内，0 个有明确影响且待修复的发现。Python scorer 与 Root runner 接线尚未冻结，结论不覆盖它们。

## 来源与调用链

- Candidate `score-v2-source.ts`：`bbda81b18f4cb306670bb7683e69a1537203bfffa82705721ddb18f4d466b00d`。
- Candidate 新 `score-v2-source-arci.test.ts`：`d345488fbb3cf5888c976aedeec77c96718aa00eba9017351ad9dc4e36a1d620`。
- Main 原 `score-v2-source.ts`：`f2db0b0e134ebee82586a2d288295caf1d8d188e5fc85018181dbf360c3c57e6`。
- 完整协议、依赖和原 fixture 前后 inventory pin 见 `node-reviewed-pins.txt`。
- 实际读取调用链：`captureScoreV2Source → assessManagedDelivery → readCompletedManagedRun → verify/verifyPreparedData + readManagedInputs/readManagedCode + ledger/instruction/preview private anchors`；数值主文件再经 `parseArFResultText`。
- Candidate 仅把 arci 纳入原受管核验链，附加真实 v3/resultKind/engine、16 个唯一 D3 名称及原 raw parser。7 键 run 投影和 describe/OLS 原路径保留。

## 有限验证

命令：`bun --no-env-file test ./.cache/s10-arci-score-review-20261116/score-source.review.test.ts`。
实际结果：3 pass / 0 fail / 21 assertions，完整输出 `node-review.log`。未重跑作者 67 项绿色门禁。

1. **跨结果类型借证/兼容性回归**：真实 ARCI 捕获核 raw byte equality、16 唯一 matched D3、observations v3/arci、原 run 7 键；把同一私有 ARCI 标作 OLS 真拒 `score_v2_source_receipt_kind`，不发布 descriptor。真实旧 FE fixture 仍 14 项 matched、7 键不变。
2. **双 locator 或公开 authority 被伪造**：删除已发布 ledger 中显式 runId、保留 matched checks 并加 trusted，live output 再放 identity.run_id；捕获真拒 `score_v2_source_invalid`，不从 live/main.identity 推断 run，不发布 descriptor。mainResult 的显式与交叉相等 gate 已读源码，未额外重跑同类负控。
3. **语义相同的 raw 字节漂移被公开 hash 掩盖**：只在副本把首个换行改为空格，保证 JSON 同义、字节数相同；同步重签两个公开 manifest 的主文件 pin、伪 green 保留，仍真拒 `score_v2_source_managed`，不发布 descriptor。

原始两 fixture 的必要白名单（workspace/inputs/delivery/ledger/受管私有回执与产品指令）前后 inventory 完全相同，含 SHA、bytes、mode；不复制运行 home、credential/config/SQLite/session、owner。所有变异只在本 review cache 副本。

未运行 Native、Provider、Python scorer、拟合、replay、benchmark；未改主树、旧 fixture、密钥或 owner。原作者 before-red/首次失败日志保持原位未覆盖。来源工程确认不替代数值 oracle 或研究识别验收。

使用 skill：`verification-before-completion`。未使用 MCP；本报告由独立 subagent `arci_score_review` 编写，未再委派。
