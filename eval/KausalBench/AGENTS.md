# `eval/KausalBench/` 局部规则

本文件补充根目录 `AGENTS.md` 在 `eval/KausalBench/`（KausalBench-120）评测基准目录下的局部约束。

## 1. 定位与冻结隔离

- `eval/KausalBench/` 是全仓唯一的实证计量评测飞轮基准（`120` 题，`kausalbench_*_v2` 契约），核心基准资产（`schemas/`、`cases/`、`oracles/`、`scorer/`、`scripts/`、`datasets/`、`generators/`）严禁导入 `killstata_harness` 私有源码；仅 `adapters/ksh/` 负责将 `killstata_harness` 挂载运行并归一化为 `kausalbench_submission_v2`。
- 严禁修改 `killstata_harness/evals/` 下的任何冻结案例或清单。

## 2. Holdout-30 盲测防背题红线

- `cases/holdout/` 与 `oracles/holdout/`（30 题，独占 `data/` 7 份盲测真数据）**专供换模型、发大版或阶段性泛化验收使用**。
- **硬禁令**：在优化 `killstata_harness/` 的技能（Skills）、提示词、工具链或 Python 引擎时，**严禁读取、搜索（`grep`/`find`）或参考 `eval/KausalBench/cases/holdout/` 与 `eval/KausalBench/oracles/holdout/` 中的任何题面、列名、真值或陷阱明细**；日常开发调试只允许查看 `dev`（40 题）与 `core`（50 题）日志。
- `score_submission.py` 与 `aggregate_scorecard.py` 在评估 `holdout` 切分时默认启用盲盒脱敏（仅输出六维聚合指标，不暴露单题失败明细与期望值），除非显式传入 `--audit-holdout`。

## 3. 数据安全与只读铁律

- 仓库根 `data/` 下全部 23 份真实研究数据集严格只读，绝不入库，绝不就地修改；`datasets/real_data_manifest.json` 固化其 SHA-256 与跨集零重叠分簇（`dev:8 / core:8 / holdout:7`）。
- `eval/KausalBench/results/`、`eval/KausalBench/.cache/`、`eval/KausalBench/datasets/private-real/` 均已在 `.gitignore` 中忽略，严禁入库；所有产物严禁包含任何 API Key 或 `token.md`/`.env` 凭据。

## 4. Oracle 与评分硬门槛

- `prompt.md` 必须为纯自然中文研究提问，严禁注入内部 JSON Schema 格式指令。
- 所有数值题（`point_estimate`、`confidence_set`、`evidence_chain`）必须具备可独立重跑的 `build_oracle.py`，采用两套真正独立的数值实现（`impl_a != impl_b`，`max_rel_diff < 1e-8` 或 `max_abs_diff < 1e-8`），并至少登记 1 条经代码实算验证 `exceeds_tolerance == true` 的 `naive_traps`。
- 修改契约、评分器或题目后，必须跑通 Tier-0 门禁：
  `~/.killstata-harness/runtime/venv/bin/python eval/KausalBench/adapters/ksh/run_tier.py --tier 0 --rerun-builders`
