# 计量引擎
自旧项目迁入。改任何方法的数值口径必须先过 oracle/golden 测试。新增方法须同步更新仓库根 `e.md`（计量方法合计表）；真实数据与独立证据验收前标为实验实现。

## save_result
一次保存系数、协方差、自由度、样本掩码、聚类数与库版本；输出不含时间戳（保证可复现）；取不到的信息写 null 并说明，不猜测；numpy/pandas 必须延迟导入（公共入口不加载科学计算库，有测试约束）。已兼容 `RLMResults`（缺 `cov_type` 时回退 `cov`）、`MNLogitResults`（二维 `params` 列优先展平并与 `cov_params()` 对齐）与 `pf.did2s` 聚类元信息（保留 `feols` 严格溯源边界）。

## 读取层（tables.py）
- 按文件头识别格式（xlsx / 真 xls / Excel 2003 XML / CSV、TSV，含 GBK）；伪装成 xls 的 HTML 明确报错。
- `profile_workbook` 只陈述事实（工作表、隐藏、合并、表头猜测、尾注、文本型数字、前导零、缺失符号、公式无缓存值），不改数据。
- `read_table` 必须服从 `inputs/.ks-meta/<文件>.read.json`（用户确认），冲突参数报错；无法解析的单元格保留为文本并报告，不静默变缺失；公式无缓存值直接报错。parquet 只是缓存（键含文件哈希、读取方式、库版本），不是数据阶段。
- 旧项目迁来的 `python/data_import`（datasetId/stageId 阶段）新研究链不主动选用，但仍由 `runner_bridge.py` 绑定、受引擎测试检查并打入发行包，勿直接删除。
- 现役核心子系统：受管执行/变更预览/前缀缓存（`managed_*.py`、`managed_data.py` 含 `coerce_numeric`/`pad_code`/`deduplicate`/`dropna` 算子、多表合并 `suffixes` 与 `validate` 合并前重复键提示及 `evaluate_quality_gate`/`enforce_quality_gate`/`check_composite_key_uniqueness`、`managed_execution.py` 回传 `resultSummary`/`droppedCollinear` 并在含清洗步骤时导出 `prepared_panel.csv`、`data_changes.py` 含 `units_by_frame`、`materialized_frame.py`、`prefix_cache.py`）、交错 DID 辅助核心（`staggered_did.py` 提供 `sun_abraham_es` 与 `cluster_wald_f`）、跨平台文件安全原语（`fs_safety.py` 仅依赖标准库适配 Windows/POSIX 权限与打开标志，配 `tests/test_fs_safety.py`；`verification_cli.py`、`config/method-run.py`、`config/portable-repro.py` 保留内联 stdlib 守卫）、数据读取画像与只读探查（`tables.py`、`data_profile.py` `PROFILER_VERSION = "2.0.0"` 与 `6dim-v1`、`inspect_tool.py`）、论文表图与独立复算（`report_export.py`、`regtable*.py` 含 `_clean_managed_label` `library_extracted` 支持并剥离受管变量名外层双引号/美化统计行 `display`、`regtable_office.py` 文档作者/创建者为 `"Kausal"`、`report.py` 放行行内数字负号/小数点不转义、`verification*.py` 含 `verification.py` FWL/稀疏双向 FE + `ssc` 对齐与 `verification_oracles.py` 6 类运行时 oracle 家族零目标实现库导入，含 `verify_free_ols` listwise `dropna` 与 `verify_did2s` `schema_version == 2`）、实验 AR-F 与候选入口（`ar_f*.py`、`candidate_input.py`）。

## 研究决定与证据（ledger.py、dataprep.py、validation.py）
- `SampleFlow`：筛选必须经 `flow.keep`（在流转之外改行数会报错）；合并用 `rebase` 显式记账；`save()` 写 `sample_flow.json`（无时间戳）。`record_decision` 幂等；`user_quote` 只是声明，Gateway 逐字核对。
- `checked_merge`：按声明的关系检查键唯一（违反就报错并给例子，不悄悄去重）；`DataChecks` 记录变量校验（量级跨度能暴露单位混用）与报告期构成。
- `validation`：手写估计量的 `recovery_check`（已知真值的模拟）与 `crosscheck`（对照实现）；`check_validation` 校验 passed 与数字自洽。
- `sitecustomize.py`：仅当 `KILLSTATA_PROCESS_CPU_S` 设置时给沙箱里的 Python 加 CPU 时间上限。
- 方法卡在 `skills/*/SKILL.md` 的“方法卡”一节，参考数字由 `tests/test_method_cards.py` 在标准数据集上现算核对；卡里写“没装/不可用”的库一旦装上，测试会提醒更新。
- 结果可复现：`tests/test_result_determinism.py` 用真实 pyfixest + `save_result` 守住“固定 `PYTHONHASHSEED=0` 后同一脚本逐字节一致”；库升级后行为变了会在这里暴露。引擎自身不设置哈希种子，由 Gateway 在沙箱环境里固定。

## research_inspect 入口（inspect_tool.py）
受管线程确认前唯一的数据检查入口：`files`/`profile`/`sample`/`merge_check`/`collinearity`/`missing_audit`/`panel_coverage`/`skill` 八种只读动作，在 repro 沙箱内运行，不写文件、不拟合（`collinearity` 仅输出相关矩阵、VIF 与 thin-SVD 零空间精确恒等式，严禁返回回归 t/p 值）；改动须同步 `tests/test_inspect_tool.py`。

## 数据与测试边界
仓库根 `data/` 下真实 Excel（`did.xlsx`、`gf.xlsx`、`test_datasets.xlsx`）保持只读，供真实模型与实证业务测试使用；引擎离线单测运行 `bun run test:py:public`（公开夹具，含 `tests/test_verification_oracles.py` 与 `tests/test_e2e_upgrade_oracles.py` 60 项门禁），原数据基线测试运行 `bun run test:py:private`（`engine/tests/data/`）。
