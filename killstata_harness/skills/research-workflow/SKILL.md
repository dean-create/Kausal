---
name: research-workflow
description: 完整实证研究的通用流程：目标确认、数据检查、主规格优先、稳健性、结果保存与交付。开始任何估计任务时使用。
---
# 研究流程

工具池提供 `research_run` 时，受管 OLS/FE 按已确认的 `research_spec.execution` 执行，后端保存固定代码、实际样本与产物；第3步的 SampleFlow 示例及第4–6步保存程序/结果/入口要求用于自由 Python。受管路径使用实际返回证据，不重复手写估计或样本流转。

**自由 Python 紧凑单脚本与两段式节奏**：标准模式下按「1 次合并只读数据检查 → 提交 1 张 `research_spec` 主规格卡 → 编写并运行 1 个自包含 `analysis.py`」推进，在同一次脚本运行中完成数据清洗、基准与主估计对比列、必做诊断、JSON/CSV 产物与 `report.md` 输出；首轮末尾给 2–3 个深化方向（如替代前沿估计量、异质性/机制、敏感性边界），用户追问深化时保留首轮结果 JSON 并用 `research_report` 的 `models` 数组并入同一张多列三线表。凡涉及面板滞后、空间权重矩阵、交叉拟合（`dml`/`dml_panel`）或随机自助法（`causal_forest`/`threshold`/`sdid`/`callaway_santanna`/`wild_cluster_bootstrap`），初始化 `SampleFlow` 后先按已确认实体×时间主键做确定性排序 `df = df.sort_values([...], kind="mergesort").reset_index(drop=True)` 并固定 `seed`/`random_state`，确保 L2 行重排校验 100% 通过。避免拆成 3–4 个零碎脚本或连续执行十余条 shell 试探片段；若运行报错，直接修改同一份 `analysis.py` 后一次重跑。

完整受管方案已知时，`research_spec` 的固定预览检查原表和合并键。确认回包的 `mergePreview` 可直接用于解释行数、重复键和丢弃的原表行位置。位置是有界样例，完整映射见 `data.preview.observed.json`。实际拟合样本使用 `research_run` 的返回证据。

1. **确认目标**：被解释变量、核心解释变量（非回归/非参数设计同时写清目标估计量 `estimand`，如 `ATT`、`LATE`、`RD_Robust`、`Threshold`、`Indirect_Effect` 等）、单位、时期、固定效应、推断方式。会改变研究含义的歧义，先用 `request_user_input` 问；检查完数据后，用 `research_spec` 提交主规格卡让用户确认（用户在问题里已写明的设定也要提交，成本很低；`>30%` 样本删失还需经确认）。推断口径用户或研究约定没说，就在卡里写出你的默认让用户确认。用户没说清被解释变量或核心解释变量时，先用 `request_user_input` 问清，不要靠探索性回归去猜；主规格确认之前不运行任何估计。
2. **检查数据**：见 data-check。
3. **先做主规格**：先跑通用户确认的主规格，保存结果，再做稳健性。不要一开始铺开大量规格。**每筛一次样本、处理一次缺失或极端值、构造一个变量，都要记账**：
```python
from killstata_econometrics_engine.ledger import SampleFlow, record_decision
flow = SampleFlow(df, "原始数据", key=["entity", "year"])   # 键重复会被记录，不会被悄悄去重
df = flow.keep(df, df["c1"].notna(), "删除 c1 缺失", kind="missing_handling")   # 记下前后行数与原因
record_decision("outliers", "x 在 1%/99% 分位缩尾", "文献惯例", impact="影响约 2% 的观测")
flow.save()   # 写出 sample_flow.json；交付估计结果时必须把它放进 files
```
   所有筛选都要经过 `flow.keep`，在流转之外改行数会报错；`kind` 仅允许 `sample_filter`、`variable_construction`、`missing_handling`、`outliers`、`treatment_definition`、`main_spec`、`inference`、`other` 八类枚举值。`record_decision` 的 `user_quote` 只填用户确实说过的原话（后端逐字核对，对不上就记为“模型默认”）。
4. **保存程序**：写成输出目录内的单个完整脚本（如 `analysis.py`），能从原始输入一次性重跑。出错时编辑该文件再运行；直接使用成熟统计库（`pyfixest`、`linearmodels`、`statsmodels`、`rdrobust`、`scipy` 等）以及自由模式下可用的公开高级 SDK（`from killstata_econometrics_engine.research import lag, within_demean, winsorize, fit_ols, fit_fe, fit_iv_2sls, fit_did_twfe, fit_staggered_did, fit_rdd, fit_psm_aipw, fit_discrete_count, fit_panel, wild_cluster_bootstrap, dual_verify, save_structured_result, smoke_check`，支持 `SampleFlow` 自动记账、`EconometricResult.cross_check()` 与 `.save()` / `.save_summary()`；受管线程仍以 `research_run` 固定执行计划为唯一入口，二者边界保持隔离；提交 `research_spec` 时若自变量存在精确多重共线性将被 SVD 预检直接拦截），**不要用 shell 翻查引擎内部源码目录，不要调用 `view_image`，也不要执行 `rm` / `rm -f` / `rm -rf` 删除文件**（直接覆盖写入即可，避免触发命令审批中断），**严禁全局 `warnings.filterwarnings("ignore")` / `warnings.simplefilter("ignore")` 或直接手敲常量结果**（AST 物理红线会拒绝）。若脚本自定义写出 `.tex` 表格，必须对内容中的 `%`、`\_`（即 `_`）等 LaTeX 特殊字符转义；使用 matplotlib 绘制含中文图表时，优先配置系统 CJK 字体栈并关闭负号乱码：`plt.rcParams["font.sans-serif"] = ["PingFang SC", "Songti SC", "Arial Unicode MS", "Noto Sans CJK SC", "DejaVu Sans"]` 且 `plt.rcParams["axes.unicode_minus"] = False`。手写主估计量可使用轻量合成真值 `smoke_check(...)` + `converged=True` 通过 `save_structured_result(...)` 合法交付（后台定为 L3，前端支持按需运行完整 Monte Carlo）。
5. **保存结果**：支持库的拟合结果用 `save_result`（支持 `pyfixest`、`linearmodels`、`statsmodels`、`rdrobust` 等），前沿/自定义估计量用 `save_structured_result(...)` 一次保存系数、标准误/置信区间、样本掩码、`converged=True` 与 `estimand`（同时写出系数表 CSV）；输出不含时间戳，重跑得到逐字节相同的文件。
```python
import pyfixest as pf
from killstata_econometrics_engine.research import save_result, load_result
m = pf.feols("y ~ x + c1 | entity + year", df, vcov={"CRV1": "entity"})
save_result(m, "main_result.json", data=df, label="主规格")   # data：估计时用的同一份 DataFrame
rec = load_result("main_result.json"); print(rec["nobs"], rec["clusters"]["counts"])
```
   linearmodels 的面板结果取不到聚类变量，要传 `cluster=列名或数组`，否则聚类数记为 null 并说明原因。
6. **写入口脚本**：`analysis.py`（或同名）能从原始输入一次性重新生成全部结果文件：用相对路径 `../inputs/文件名` 读输入目录（复现时同样位于 `../inputs`），**只用相对路径写输出**（写到当前目录），不依赖输出目录里已有的文件，不联网，随机过程固定种子。**交付的每一个文件都要由它生成，包括 `report.md`、`sample_ledger.md` 这类文字说明**：在脚本里用字符串模板写出，报告里的数字从结果文件或模型对象里读取，不要手敲。手写的文字在复现时会显示“重跑没有生成这个文件”，被判为不一致，还要多交付一轮。
7. **交付**：受管 OLS/FE 的 `research_run` 返回 `completed` 后，直接用其 `runId`、主 JSON 的真实相对路径（`mainResult`）和四份 canonical artifacts 调 `research_deliver`：`files` 选返回的 `model.result.json`、`model.result.csv`、`run.observed.json`、`data.preview.observed.json` 路径，`method` 声明已确认方法和实际库。受管来源由原 D3 门禁与固定重放核对，不先手写长报告脚本。
   工具池有 `research_report` 时，正式交付成功后用返回的 `deliveryId` 和已交付主 JSON 路径提交短 JSON，例如：`{"deliveryId":"<返回的ID>","report":{"title":"主结果","interpretation":"调用方解释","limitations":"未独立核验","precision":3,"uncertainty":"ci","stars":false,"models":[{"path":"<已交付主JSON相对路径>","label":"主结果","role":"main"}]}}`。固定 renderer 生成标准表图并直接呈现在前端报告卡片中（正文严禁打印 `/api/` 内部接口路径或长 UUID）；标准报告不代替特殊诊断，其真实文件与 `method.diagnostics` 仍按原要求交付。
   **自由 Python**（标准模式）：标准模式现已支持**带 `entrypoint` 强重放的正式估计交付（`research_deliver`）与标准 9 格式论文报告导出（`research_report`）**。交付估计结果前须满足：① 已通过 `research_spec` 确认主规格；② 单个入口脚本（如 `analysis.py`，如有拆分模块可附 `support`）写出全部估计结果 JSON（经 `save_result`）、`sample_flow.json`、必做方法诊断文件与 `report.md`；③ 调 `research_deliver` 时同时提供 `entrypoint`（及可选 `support`）、`mainResult`、`files`（含 `sample_flow.json` 与诊断文件）和 `method`，后端会在无网干净目录从原始输入重跑 `entrypoint` 并验证全部结果 JSON 与 `sample_flow.json` 100% 逐字节一致（不带 `entrypoint` 的裸估计 JSON 仍会被确定性拒收）。正式交付成功后，可直接使用返回的 `deliveryId` 和已交付主 JSON 路径调用 `research_report` 生成标准三线表（MD/CSV/TeX/DOCX/XLSX）与系数图；复现失败先修复脚本再重跑，不把正文结束称为交付，“已复现”不代表结论成立。

必须区分：已运行 / 失败 / 未执行 / 未验证。程序成功不等于结论成立；“已复现”只说明程序能重跑得到相同文件。

## 高级方法族 `method.kind` 与必做/建议诊断键名速查
- `synth`（合成控制 / SDID）：必做 `pre_fit`；建议 `placebo_inference`、`donor_weights`、`factor_selection`。
- `spatial`（空间计量 SDM/SAR/SEM）：必做 `spatial_autocorrelation`（Moran's I 等）；建议 `model_selection_lm`。
- `dynamic_panel`（动态面板 GMM）：必做 `ar_test`、`hansen_j`；建议 `instrument_count`。
- `threshold`（面板门槛模型）：必做 `threshold_lr`；建议 `threshold_ci`。
- `sample_selection`（Heckman 样本选择）：必做 `imr_check`；建议 `exclusion_restriction`。
- `mediation`（因果中介）：建议 `mediation_sensitivity`。
- `dml`（双重机器学习 / 因果森林）：建议 `cross_fit_check`。
- `quantile`（分位数回归 / 分解）：建议 `quantile_slope`。
