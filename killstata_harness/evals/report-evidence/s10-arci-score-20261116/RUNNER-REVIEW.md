# S10 ARCI Root runner 独立静态核对

结论：0 个有明确实际影响的待修发现。本次只读静态差异与真实入口，不重跑已有绿色门禁；本报告不把 Root 的执行结果记作审查者新验证。

- `evals/runner/experiment.ts` 当前 SHA：`a18f40d0b86c584372f1617ab824aee49a158034c2d4c1a3a575350cb51d9cb6`；对照 Root before `2be9af8ef381e096551af9089aa0c471e85a3b82e18eb7408714f2ed97549211`。
- `evals/runner/score-v2-run.ts` 当前 SHA：`3b2143049d922db932a24e2f5100fad6c63c27c473e456d12130ec7afa3c9b00`；对照 Root before `6a979b6eab1cfb61e75578592a1498b3f5d0396e74ba31b5b723088be7635373`。
- `score-v2-source.ts` 主树 CAS 后 SHA 与已独审 candidate 完全相同：`bbda81b18f4cb306670bb7683e69a1537203bfffa82705721ddb18f4d466b00d`。新 source test 的 Root 默认输出目录调整不影响生产 pin；Root test pin 为 `8dba2b791e3efb749fb752465f0c26c02a15c865d7cb709f7508c17a91a73270`。

实际入口：`run-one.ts → captureRunScoreV2` 仍由 runner 实际 workspace/thread、同题事件与唯一 delivery 驱动，ARCI 新进入原完整 `deriveScoreV2Behavior`，缺覆盖/缺锚点保持 partial/unknown。`run-all.ts → scoreRunV2` 保留原批准重核、scorer/oracle SHA、descriptor/selection/report scope 与 wx 输出；ARCI 同 OLS 固定要求四区全部 required+matched。

准入只增 taskKind arci 与明确 estimator `killstata.ar_f@1`，原 describe/ols_fe/无 scorerV2 路径不变。实际 oracle bytes 仍按 caseId/taskKind、实际 SHA 与 sourcePins 绑定，不从 legacy reference.kind 推断。owner、usage/402、未知停排逻辑在 diff 中无改动；未运行任何 key/start/owner。

本轮无新运行负控：Root 新准入和缺 necessaryDecisions 用例已直接覆盖改动；独审已确认条件本身 fail closed，未发现需要额外执行来确认的边界。

使用 skill：`verification-before-completion`；未使用 MCP。独立 subagent：`arci_score_review`。
