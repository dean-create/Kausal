# Python 研究 API

本入口复用已登记方法；Registry 不是自由研究脚本的能力上限，脚本可直接使用 numpy、pandas 及已安装库。

```python
from killstata_econometrics_engine import describe_method, execute_method
from killstata_econometrics_engine.errors import EngineError

schema = describe_method("ols_regression")
result = execute_method(
    "ols_regression",
    data_path="data.csv",
    output_dir="results/ols",
    arguments={"dependentVar": "y", "treatmentVar": "x", "covariates": []},
)
print(result["rowsUsed"], result["primary"])
```

- `describe_method(method_id)` 返回现有 Registry 完整说明，包括 input/output Schema 和 runtime 字段。
- `execute_method(method_id, *, data_path, output_dir, arguments)` 接受文本或 PathLike 路径、dict 参数，返回原方法 payload dict，不返回 JSONL/CapabilityResult envelope。输出路径转为绝对路径；目录由原执行器创建。
- 直接适配 `protocol.handle_request`，复用统一参数、preflight、稳定快照及产物/结果校验。估计器和诊断方法沿用协议的稳定快照；其它方法沿用各自原契约，不额外宣称快照保证。
- 失败抛出 `EngineError`，保留协议的 code、field、details、retryable、method_id。context 方法另附说明；`METHOD_OUTPUT_INVALID` 表示结果不可接受，已写入的产物不保证回滚。调用方应使用新的专属输出目录，避免覆盖已有结果。
- 原 runner 有完整案例删行逻辑，但当前统一 preflight 会拒绝缺失模型变量，返回 `details["preflight"]` 中的 `requires_user_decision`、issues 和 repair_plan；本 API 无授权绕过开关。取得用户对具体变量、样本规则和行数的确认后，脚本可用 pandas 显式处理并另存输入，再执行；不自动执行修复建议，不另建研究会话状态机。
- 本 API 不接受或伪造 runtime context。是否必需由原 input 模型和 handler 的实际校验决定，不维护固定方法名单，也不因声明了可选 runtime 字段而一律禁用。`data_import(action="import")` 的 input 模型实际要求 inputPath；`heterogeneity_runner` 的 handler 实际要求 expectedDataFingerprint（Schema 中虽可选），缺失会原样拒绝。datasetId/stageId/outputPath 等必填项同理。需走已有 context 入口，或按技能指导直接用 pandas 完成读取、转换等操作；不通过假 ID 绕过旧准入。
- 本地可信 Python 执行，无 OS 文件/网络隔离；结果契约校验不证明研究识别成立，不保证所有登记方法的数值实现均已验收。

`tests/test_research_api.py`、`tests/test_sdk_features.py` 与 `tests/test_sdk_econometrics.py` 包含实际 fixture、双重核验 `< 1e-6` 与拒绝路径验收（随 `bun run test:py:public` 运行）。除下方行身份函数外，`__init__.py` 与 `research.py` 同时导出：
- **研究工作区、行身份与底层保存/拟合绑定**：`ResearchWorkspace`、`match_rows_one_to_one`、`make_read_identity`、`hash_row_identities`、`fit_statsmodels_ols`、`fit_linearmodels_panel`、`save_result`、`save_structured_result`、`load_result`、`smoke_check`。
- **高内聚特征工程 SDK（`sdk_features.py`，Copy-on-Write、行序守恒且原生接入 `SampleFlow`）**：`lag`、`lead`、`diff`、`pct_change`、`within_demean`、`standardize`、`winsorize`、`interact`、`industry_year_fe`、`bin_quantiles`、`rolling_stat`。
- **高内聚双验证计量 SDK（`sdk_types.py` / `sdk_econometrics.py`）**：`EconometricResult`（含 `.tidy()` / `.sanity()` / `.save()` / `.save_summary()` / `.cross_check()`）、`check_result_sanity`、`fit_ols`、`fit_fe`、`fit_iv_2sls`、`fit_did_twfe`、`fit_staggered_did`、`fit_rdd`、`fit_psm_aipw`、`fit_discrete_count`、`fit_panel`、`cluster_wald_f`、`wild_cluster_bootstrap`、`dual_verify`（保持 `numpy`/`pandas` 延迟导入）。

## 行身份与配对核验（2026-10-28，已纳入 `test_research_identity.py`）

`create_row_identity` 和 `compare_pairings` 可从包根、`killstata_econometrics_engine.research` 或独立 `research_identity` 模块导入。它们不注册 Registry、不调用估计器、不读写文件、不增加权限或状态机。包导入仍保持科学计算依赖延迟加载，相关测试已随 `tests/test_research_identity.py` 纳入 `bun run test:py:public`。

```python
from killstata_econometrics_engine.research import create_row_identity, compare_pairings

# 在原表刚读取时建立；两个来源分别提供原输入身份及实际工作表名。
units = create_row_identity(raw_units, "original-input-A", "Sheet1", column="unit_row_id")
partners = create_row_identity(raw_partners, "original-input-B", "Sheet1", column="partner_row_id")
# 后续两种已获授权的配对方案都须保留 unit_row_id / partner_row_id。
# left_pairs / right_pairs 为调用方显式构造的两套配对表，包含这两列及 sales。
comparison = compare_pairings(
    left_pairs, right_pairs,
    unit_columns=["unit_row_id"],
    partner_columns=["partner_row_id"],
    outcome_columns=["sales"],
)
```

- `create_row_identity(frame, source_id, sheet, *, column)` 接受非空 pandas DataFrame，返回添加一列的深复制表，保留原行顺序、index 和原列。新列为 `row:v1:<sha256>:<position>`：摘要绑定无歧义 JSON 数组 `[source_id, sheet]`，位置从 0 起；不读 pandas index 或结果单元格，不对原表赋值。同一来源、工作表与读取位置产生相同 ID；列名不参与 ID。`source_id` 必须由调用方显式提供稳定的原输入身份，不能仅用可能同名的文件名；不同输入版本也应使用不同身份。本 API 不验证调用方声称的来源真实性或原读取顺序，不是 Core receipt。
- `source_id`、`sheet` 均须非空文本，不含控制字符/无效 Unicode 代理字符，各最多 1024 UTF-8 字节；不裁剪、规范化或补猜。目标 `column` 和声明列名各最多 256 UTF-8 字节，同样不接受纯空白文本或控制字符。已有目标列、重复表列、多层表列名、非 DataFrame、空表及超出有符号 64 位行数范围均拒绝。
- `compare_pairings(left, right, *, unit_columns, partner_columns, outcome_columns)` 的声明必须是列名 list/tuple；单位/伙伴声明各非空且内部不重复，结果声明可显式为空（无结果列时）。两表必须存在所有声明列。单位及伙伴列均不能与结果列重叠；结果值不参与连接或变化计算，也不根据列名、数值相关性猜测变量语义。未声明的结果字段仍无法由程序识别，调用方应完整声明。
- 单位和伙伴的每个单元格只接受非空有界文本（最多 1024 UTF-8 字节，字符限制同上）或有符号 64 位整数（包括 numpy 整数）。布尔、任何浮点数（包括 `1.0`/NaN/Inf）、日期、容器和缺失值均拒绝；不将任意 dtype 隐式转成字符串。同列内及两侧对应列的类型必须一致，`"1"` 与 `1` 不等价；文本按原值比较，不 trim。读取为浮点数的身份需先核对原输入和研究含义，不能为使比较通过而盲目转换。
- 单位复合身份必须在各侧唯一，伙伴复合身份可以重复但不可缺失。内部只复制声明身份列，以新位置索引构表；先拒绝重复单位，再做 `how="outer", validate="one_to_one"` 对齐并核对两侧单位集合和基数。集合不一致即抛错，绝不 inner join 丢行、填补、去重、自动聚合或选择业务键。每个单位的任一伙伴分量改变，仅计一次变化。
- 成功返回 `{"counts": {"leftUnits": N, "rightUnits": N, "matchedUnits": N, "leftOnlyUnits": 0, "rightOnlyUnits": 0, "changedPairings": C, "unchangedPairings": N-C}}`，计数为 Python `int`，可直接 JSON 序列化。身份集合不一致时抛 `EngineError(code="INVALID_ARGUMENT", field="unit_columns", details={"counts": ...})`，其中 counts 含两侧、匹配及未匹配数量，不返回部分变化结果。其它坏输入也抛带具体 `field` 的 `INVALID_ARGUMENT`；缺列使用 `DATA_COLUMN_MISSING`。异常只报字段/位置或数量，不回显身份单元格。

应保留原读取时建立的源行身份跨越排序和合并；也可显式使用用户已确认语义的唯一业务复合键。禁止用结果值（如重复的 sales）、去重后序号或排序后临时行号重新构造比较身份，否则可能产生 56/48 一类膨胀。本 API 只能确定结构/配对是否一致，不能证明单位语义、因果识别或样本选择正确；有语义歧义仍须交给真实 question。

（上述原“待运行验收”用例已在 `tests/test_research_identity.py` 实现并随 `bun run test:py:public` 常规运行；`make_read_identity`、`hash_row_identities`、`fit_statsmodels_ols`、`fit_linearmodels_panel` 与 v2/v3 `save_result`/`save_structured_result`/`load_result` 说明另见 `../docs/row-identity.md` 与 `../docs/result-v2.md`。）
