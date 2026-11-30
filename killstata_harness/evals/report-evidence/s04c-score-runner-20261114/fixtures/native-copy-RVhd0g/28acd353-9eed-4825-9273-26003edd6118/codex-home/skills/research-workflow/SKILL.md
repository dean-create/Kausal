---
name: research-workflow
description: 完整实证研究的通用流程：目标确认、数据检查、主规格优先、稳健性、结果保存与交付。开始任何估计任务时使用。
---
# 研究流程

1. **确认目标**：被解释变量、核心解释变量、单位、时期、固定效应、推断方式。会改变研究含义的歧义，先用 `request_user_input` 问；检查完数据后，用 `research_spec` 提交主规格卡让用户确认（用户在问题里已写明的设定也要提交，成本很低）。推断口径用户或研究约定没说，就在卡里写出你的默认让用户确认。用户没说清被解释变量或核心解释变量时，先用 `request_user_input` 问清，不要靠探索性回归去猜；主规格确认之前不运行任何估计。
2. **检查数据**：见 data-check。
3. **先做主规格**：先跑通用户确认的主规格，保存结果，再做稳健性。不要一开始铺开大量规格。**每筛一次样本、处理一次缺失或极端值、构造一个变量，都要记账**：
```python
from killstata_econometrics_engine.ledger import SampleFlow, record_decision
flow = SampleFlow(df, "原始数据", key=["entity", "year"])   # 键重复会被记录，不会被悄悄去重
df = flow.keep(df, df["c1"].notna(), "删除 c1 缺失", kind="missing_handling")   # 记下前后行数与原因
record_decision("outliers", "x 在 1%/99% 分位缩尾", "文献惯例", impact="影响约 2% 的观测")
flow.save()   # 写出 sample_flow.json；交付估计结果时必须把它放进 files
```
   所有筛选都要经过 `flow.keep`，在流转之外改行数会报错。`record_decision` 的 `user_quote` 只填用户确实说过的原话（后端逐字核对，对不上就记为“模型默认”）。
4. **保存程序**：写成输出目录内的脚本（如 `analysis.py`），能从原始输入重跑。出错时改文件再运行。
5. **保存结果**：每个模型用 `save_result` 一次保存系数、协方差、自由度、样本掩码、聚类数和库版本（同时写出系数表 CSV）。支持 pyfixest、linearmodels、statsmodels；输出不含时间戳，重跑得到逐字节相同的文件。
```python
import pyfixest as pf
from killstata_econometrics_engine.research import save_result, load_result
m = pf.feols("y ~ x + c1 | entity + year", df, vcov={"CRV1": "entity"})
save_result(m, "main_result.json", data=df, label="主规格")   # data：估计时用的同一份 DataFrame
rec = load_result("main_result.json"); print(rec["nobs"], rec["clusters"]["counts"])
```
   linearmodels 的面板结果取不到聚类变量，要传 `cluster=列名或数组`，否则聚类数记为 null 并说明原因。
6. **写入口脚本**：`analysis.py`（或同名）能从原始输入一次性重新生成全部结果文件：用相对路径 `../inputs/文件名` 读输入目录（复现时同样位于 `../inputs`），**只用相对路径写输出**（写到当前目录），不依赖输出目录里已有的文件，不联网，随机过程固定种子。**交付的每一个文件都要由它生成，包括 `report.md`、`sample_ledger.md` 这类文字说明**：在脚本里用字符串模板写出，报告里的数字从结果文件或模型对象里读取，不要手敲。手写的文字在复现时会显示“重跑没有生成这个文件”，被判为不一致，还要多交付一轮。
7. **交付**：写简短中文报告（`report.md`），列实际样本、设定、结果、诊断、局限，然后调用 `research_deliver`：`files` 含报告、表图和结果数据，`entrypoint` 填入口脚本，`support` 填它依赖的其他程序文件。系统会在干净目录里重跑并比较结果文件的哈希；结果若是 `mismatch` 或 `failed`，先修入口脚本再重新交付，不要声称已复现。图片等格式无法逐字节比较，会标为“未比较”。

必须区分：已运行 / 失败 / 未执行 / 未验证。程序成功不等于结论成立；“已复现”只说明程序能重跑得到相同文件。
