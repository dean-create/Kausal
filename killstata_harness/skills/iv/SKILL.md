---
name: iv
description: 工具变量与两阶段最小二乘 2SLS、第一阶段强度与 Wald 检验、DWH 内生性检验、过度识别 Hansen J、弱工具 Anderson-Rubin AR-F 置信集。处理内生性时使用。
---
# 工具变量

优先使用引擎高层 SDK `fit_iv_2sls`（目标估计量 `estimand="LATE"`，内置第一阶段稳健 Wald 统计量、Wooldridge DWH 内生性检验、过度识别检验与可选 AR-F 弱工具置信集，自动支持无固定效应与高维固定效应）：
```python
from killstata_econometrics_engine.research import fit_iv_2sls
res = fit_iv_2sls(df, "y", "x", ["z1", "z2"], controls=["c1"], vcov="robust", cross_check=True)
assert res.estimand == "LATE"
res.save("iv_2sls.json", data=df, label="2SLS 主规格")
print(res.tidy(), res.diagnostics)
```
含固定效应与聚类标准误时直接传入 `fe` 与 `cluster`：
```python
from killstata_econometrics_engine.research import fit_iv_2sls
res_fe = fit_iv_2sls(
    df, "y", "x", "z1", controls=["c1"], fe="entity", cluster="entity", vcov="clustered", cross_check=True,
)
res_fe.save("iv_fe.json", data=df, label="2SLS 实体固定效应")
print(res_fe.tidy())
```
- **弱工具 Anderson–Rubin（AR-F）95% 置信集**：在 `fit_iv_2sls(..., vcov="unadjusted", include_ar_f=True)` 中自动附带 `res.diagnostics["ar_f"]`，也可直接调用同方差经典单内生单工具单控制 AR-F 实现 `ar_f_confidence_set` 与标准结果写入器 `save_ar_f_result`（无需手工蒙特卡洛；受管模式可直接在 `research_spec.execution.model` 指定 `{"engine": "killstata.ar_f@1", "endogenous": "x", "instrument": "z", "alpha": 0.05}`）：
```python
from killstata_econometrics_engine.ar_f import ar_f_confidence_set
from killstata_econometrics_engine.ar_f_result import save_ar_f_result
ar = ar_f_confidence_set(df["y"].to_numpy(), df["x"].to_numpy(), df["z1"].to_numpy(), df["c1"].to_numpy(), alpha=0.05)
save_ar_f_result(ar, "ar_f_result.json")
```

必须检查并报告：
- 第一阶段系数与稳健统计量（注意区分联合 Wald χ² 统计量与单工具 F 统计量口径，不在稳健协方差下盲套 `F < 10` 经验阈值）；弱工具时写明，不换工具追显著。
- 过度识别时报告 Sargan/Hansen J 或 Wooldridge 过度识别检验；未拒绝不证明工具有效。
- 排他性是设计假设，只能论证不能检验；工具来源要由用户确认。
- 明确估计的是局部效应（`estimand="LATE"`）。若同时跑 OLS 对照，先保存主规格 `iv_2sls.json`，再另存对照 `ols_comparison.json`。

## 方法卡（交付时的 method.kind：iv）
- **适用条件**：核心解释变量内生，且有至少一个工具变量。
- **识别假设**：工具变量与内生变量相关（相关性）；只通过内生变量影响结果（排他性）；多个工具变量时可做过度识别检验，但它检验不了排他性本身。
- **必做诊断**：`first_stage_f`（第一阶段相关性检验，报告稳健 Wald/有效 F，不盲套 F>10）。建议：`weak_iv_robust_inference`（Anderson–Rubin 置信集或 tF 调整）、`overid_test`。
- **推荐库与函数**：引擎高层 SDK `fit_iv_2sls(..., cross_check=True)` + `.save(...)`（内置 `estimand="LATE"`、第一阶段统计量、DWH 内生性检验、过度识别检验与 `ar_f_confidence_set`）；**异方差/聚类有效 F 与多工具弱工具稳健推断**：内置 `statspai` 已原生提供 Montiel Olea–Pflueger (2013) 稳健有效 F 检验 `sp.effective_f_test(df, endog=..., instruments=[...], exog=[...], vcov="HC1", cluster=...)` 与统一弱工具稳健推断面板 `sp.weakrobust(df, y=..., endog=..., instruments=[...], exog=[...], vcov="HC1", cluster=...)`（含 Anderson–Rubin / CLR / K 检验与聚类支持），无需手写。
- **参考结果（card1995 数据，lwage 对 educ，内生变量 educ，工具变量 nearc4，控制 exper、expersq、black、south、smsa，稳健标准误）**：educ 系数 0.132289（稳健标准误 0.048521），观测数 3010，第一阶段稳健统计量 17.55414（chi2(1)）。与独立 statsmodels 参照一致（`test_benchmark_oracles.py::test_iv_diagnostics_match_independent_statsmodels_oracle`）。
- **出处**：Andrews–Stock–Sun 2019（Annual Review of Economics）；Lee–McCrary–Moreira–Porter 2022（AER）：用 F>10 作筛选会扭曲推断，应使用 tF 调整或 Anderson–Rubin 置信集。
- **StatsPAI 已准入扩展**：二元因变量含连续内生变量时用 `sp.ivprobit(data, y, x, endog=..., instruments=..., method="mle"|"twostep")`（注意 MLE 与 Newey 两步法存在 $1/\sqrt{1-\rho^2}$ 尺度差，必报一阶段强度与外生性 Wald 检验），详见 `research_inspect methods`。
