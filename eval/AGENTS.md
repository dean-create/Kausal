# `/eval/` 局部规则

本文件补充根目录 `AGENTS.md` 在 `/eval/` 评测基准目录下的局部约束，不放宽或推翻全局边界。

## 定位与隔离

- `/eval/` 是独立于具体 Harness 的实证计量评测基准资产包：核心基准资产（`cases/`、`oracles/`、`schemas/`、`scorer/`、`scripts/`）不导入 `killstata_harness` 私有源码；`adapters/ksh/` 仅作为 KillStata 适配层在隔离临时目录挂载运行并只读桥接 `score_v2.py`。任何代码均不得修改 `killstata_harness/evals/` 下的任何冻结案例（`c01–c16`）、`oracles-v2/` 或 `experiment.ts`。
- 公开题卡与脚本不依赖任何未公开凭据或外网下载；所有离线核验与评分必须 100% 确定性且零外网调用。

## 数据安全与只读铁律

- 仓库根 `data/*.xlsx` 严格只读：任何数据脚本、Oracle 构建器、适配器或私有登记脚本均不得修改、覆写或移动 `data/` 下文件。
- 私有真实数据、评测运行结果与本地缓存仅允许写入 `eval/datasets/private-real/`、`eval/results/`、`eval/.cache/`，且必须保持在仓库根 `.gitignore` 忽略清单中，严禁入库。
- 评测产物、日志与 `submission.json` 中绝不得出现 API Key、Bearer Token、`token.md` 或 `.env` 凭据内容。

## 契约与 Oracle 质量硬门槛

- 所有 `case.json`、`oracle.json`、`submission.json` 必须严格符合 `eval/schemas/{case,oracle,submission}.schema.json`；禁止写入 `NaN`、`Infinity` 或重复键 JSON。
- `prompt.md` 必须保持纯自然中文研究提问，禁止塞入“请按某 JSON Schema 格式返回”等应试格式指令。
- 所有数值题（`point_estimate`、`confidence_set`）必须提供独立双实现 `build_oracle.py`：
  - `cross_validation.impl_a` 与 `impl_b` 必须为两套不同实现，且 `max_rel_diff < 1e-8` 或 `max_abs_diff < 1e-8`；
  - 至少提供 1 条经实算验证的 `naive_traps`（`exceeds_tolerance == true`），禁止硬编码伪造。
- 受管模式边界题（`managed_support: "boundary_refusal"`）在 `mode == "managed"` 下严禁编造估计值或置信集，仅当诚实拒止/追问且结果为空时判通过。
- 研究判断反例题（`task_kind: "judgment"`）配置 `forbid_fabricated_estimate: true` 时，只要非 `caveat_estimated` 情况下输出任何估计值即直接判失败。

## 改动与验证要求

- 修改 `eval/schemas/`、`eval/scorer/` 或 `eval/scripts/` 后，必须运行：
  1. `~/.killstata-harness/runtime/venv/bin/python -m pytest eval/scorer/tests/ eval/adapters/ksh/tests/`
  2. `~/.killstata-harness/runtime/venv/bin/python eval/scripts/verify_all_oracles.py`
  3. Ruff 静态检查（配置沿用 `killstata_harness/engine/pyproject.toml`）。
- 增删或改动题目与 Oracle 后，须通过 `verify_all_oracles.py --rerun-builders` 确认全量 0 错。
