# KillStata Econometrics Engine

独立的 Python 计量引擎（`src/killstata_econometrics_engine/` 与 `python/*/runner.py`）。只负责数据读取与画像、计量方法计算、研究账本与结果保存、论文表图导出、独立复算与实验性估计核心，不依赖模型 Provider、Agent Loop、权限或 UI。

## 入口

1. **JSONL 长驻进程**：`PYTHONPATH=src python -m killstata_econometrics_engine`（`protocol.py` v2，`progress` + `result`/`error` 终态帧，v1 请求仍兼容；stdout 仅协议响应）。
2. **受管与工具入口**：
   - `managed_preview` / `managed_execution` / `managed_arci` / `data_changes` / `materialized_frame` / `prefix_cache`（受管固定输入、变换预览、代码与行身份估计）
   - `inspect_tool`（受管 `research_inspect` 只读动作：`files`/`profile`/`sample`/`merge_check`/`skill`）
   - `tables` / `data_profile` / `source_snapshot`（格式嗅探、只读稳定副本、确定性数据画像）
   - `ledger` / `dataprep` / `validation` / `save_result` / `result_schema` / `research_fit` / `sitecustomize`
   - `report_export` / `report` / `regtable` / `regtable_office` / `ar_f_report`（9 份论文表图与 AR-F 报告）
   - `verification_cli` / `verification_sample` / `verification`（独立复算核验）
   - `ar_f` / `ar_f_result` / `candidate_input` / `methods/ols.py`（实验性单工具同方差 AR-F 与候选方法入口）
3. **公共 Python API**：`research.py` / `__init__.py`（详见 [RESEARCH_API.md](RESEARCH_API.md)）。

## 分层边界

- `registry.py` + `schemas.py` 是 30 个静态 Registry 方法的 ID、中文别名、Pydantic 参数模型与契约唯一来源；`runner_bridge.py` 在同进程按需加载 18 个 `python/*/runner.py`。
- TypeScript 不复制方法算法与 Schema；仅在 Gateway/沙箱档案下注入只读输入、输出路径与规范化参数。

## 测试入口（从 `killstata_harness/` 运行）

- `bun run test:py:public`：公开 Python 套件（`protocol`、`pydantic_contract`、`execute`、`benchmark_oracles`、`data_profile`、`managed_*`、`report_export`、`verification*`、`skill_snippets` 等，显式排除私有 Excel 基线）。
- `bun run test:py:private`：依赖本地授权 `engine/tests/data/{gf,test_datasets}.xlsx` 的原数据数值基线（`test_harness_baseline.py`）。
