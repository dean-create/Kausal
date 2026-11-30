# 评测
每个任务有标准答案与数值容差，同任务多次运行、多个模型，并保留“不加 Skills”对照。记录成功率、请求数、读回次数。

- 题目 c01–c16：c10/c11 Excel，c12–c14 脏数据（报告期混杂、合并键重复、单位混用），c15 泊松+高维固定效应，c16 手写 Anderson–Rubin 区间。生成器各自独立（`gen_*_cases.py`），每题两种独立实现互相印证，并保证朴素做法与标准答案差异明显。
- 评分：`pass_all_auto` 不含 `ledger_` 前缀的项（与改动前可比）；`ledger_pass` 单独看账本相关项。v1 评分器自测（`test_score.py`）81 项，`score-selftest/` 合计 118 项（含 `score_v2.py` 严格四区评分与 AR-F `arci`、对照标准 `oracles-v2/` c01–c04），新增项都做过变异检查。
- `evals/evolve/` 中的 `evolution_snippet.py`（`plan_snippet`、`verify_observation`）已实现，原 3 例缺模块基线失败已解决，`test_evolution_snippet.py` 当前 **6/6 通过**；`collect_diagnostics.py` 提供离线脱敏聚合供 `mine_v2.py --collect-diagnostics` 消费（强制 `proposalEligible: False`），对应回归与 `KILLSTATA_E2E_UPGRADE_STRICT=1` 门禁在 `test_collect_diagnostics.py` 与 `test_e2e_evolve_upgrade.py`（20 项）。
- `dispersion.py`：同题多次运行的核心估计离散度相对标准误；只读已有运行产物。
- 评测运行器扮演用户处理主规格卡（`mainSpec` 在 case.json）；余额不足（402）时必须停止，不重试。
- 应答规则 `answers[].match` 由运行器用 JS 的 `RegExp(…, "s")` 编译：不要写 Python 风格的 `(?s)`（语法错误，提问无人应答，整题超时）；`runner.test.ts` 里有自检。密钥扫描器不跟随符号链接。批次崩溃时只重跑未完成的题，已完成的结果保留。
- 真实评测在 `git archive` 的干净导出里跑：导出里没有被 git 忽略的 `.cache/npm-codex`（Codex 运行时），需要链接进去，否则 3 次都会 `timeout initialize`。
- 自进化操作见 [受控实验说明](../docs/evolution-trials.md)。`mine.py` 只读归因，受控候选通过冻结离线检查、独立评测批准和独立应用批准后发布快照。旧 `gate.py check` 仅静态检查，`apply --ack-warnings` 不再授权写入。
- 区分日常联调与正式评测：前后端联调与真实 Excel 端到端测试按根 `AGENTS.md` 执行；正式 `evals/` 真实 DeepSeek 批次（`evals/runner/run-all.ts`）必须冻结 `experiment.ts:260` `sourcePaths`、核对 `~/.killstata-harness/eval-control/` 账本、限定请求数、遇 `unknown` 即停；`token.md` 与 `.env` 密钥绝不打印或入产物。

