---
name: iv
description: 工具变量与两阶段最小二乘 2SLS、第一阶段强度与 Wald 检验、DWH 内生性检验、过度识别 Hansen J、弱工具 Anderson-Rubin AR-F 置信集。处理内生性时使用。
---
# 工具变量

```python
from linearmodels.iv import IV2SLS
from killstata_econometrics_engine.research import save_result
res = IV2SLS.from_formula("y ~ 1 + c1 + [x ~ z1 + z2]", df).fit(cov_type="robust")
save_result(res, "iv_2sls.json", data=df, label="2SLS 主规格")
print(res.summary, res.first_stage)
```
含固定效应时：
```python
import pyfixest as pf
m = pf.feols("y ~ c1 | entity | x ~ z1", df, vcov={"CRV1": "entity"})
print(m.tidy())
```
完整工具变量诊断（第一阶段稳健 Wald χ²、Wooldridge DWH 内生性检验、过度识别 Hansen J / Wooldridge score 检验）可直接读取 `res.first_stage.diagnostics`、`res.wooldridge_regression`、`res.wooldridge_overid`（或调用引擎 `execute_method("iv_test", ...)`）并将数值写入 `diagnostics.json`：
```python
import json
from linearmodels.iv import IV2SLS
res = IV2SLS.from_formula("y ~ 1 + c1 + [x ~ z1 + z2]", df).fit(cov_type="robust")
diag = {
    "first_stage_wald": float(res.first_stage.diagnostics.loc["x", "f.stat"]),
    "endogeneity_dwh": float(res.wooldridge_regression.stat),
    "overid_j": float(res.wooldridge_overid.stat),
}
with open("diagnostics.json", "w", encoding="utf-8") as fh:
    json.dump({"diagnostics": diag}, fh, indent=2)
```
- **弱工具 Anderson–Rubin（AR-F）95% 置信集**：引擎已内置同方差经典单内生单工具单控制 AR-F 实现 `ar_f_confidence_set` 与标准结果写入器 `save_ar_f_result`（无需手工蒙特卡洛；受管模式可直接在 `research_spec.execution.model` 指定 `{"engine": "killstata.ar_f@1", "endogenous": "x", "instrument": "z", "alpha": 0.05}`）：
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
- 明确估计的是局部效应（LATE）。若同时跑 OLS 对照，先保存主规格 `iv_2sls.json`，再另存对照 `ols_comparison.json`。

## 方法卡（交付时的 method.kind：iv）
- **适用条件**：核心解释变量内生，且有至少一个工具变量。
- **识别假设**：工具变量与内生变量相关（相关性）；只通过内生变量影响结果（排他性）；多个工具变量时可做过度识别检验，但它检验不了排他性本身。
- **必做诊断**：`first_stage_f`（第一阶段相关性检验，报告稳健 Wald/有效 F，不盲套 F>10）。建议：`weak_iv_robust_inference`（Anderson–Rubin 置信集或 tF 调整）、`overid_test`。
- **推荐库与函数**：`linearmodels.iv.IV2SLS(...).fit(cov_type="robust")`，第一阶段统计量在 `res.first_stage.diagnostics["f.stat"]`；引擎的 `iv_test` 与 `ar_f_confidence_set`。**Montiel Olea–Pflueger 异方差有效 F 与多工具/聚类 AR 置信集当前没有现成实现**，需要时先告诉用户；手写必须声明并附验证文件。
- **参考结果（card1995 数据，lwage 对 educ，内生变量 educ，工具变量 nearc4，控制 exper、expersq、black、south、smsa，稳健标准误）**：educ 系数 0.132289（稳健标准误 0.048521），观测数 3010，第一阶段稳健统计量 17.55414（chi2(1)）。与引擎 `iv_test` 的独立 statsmodels 参照一致（`test_benchmark_oracles.py::test_iv_diagnostics_match_independent_statsmodels_oracle`）。
- **出处**：Andrews–Stock–Sun 2019（Annual Review of Economics）；Lee–McCrary–Moreira–Porter 2022（AER）：用 F>10 作筛选会扭曲推断，应使用 tF 调整或 Anderson–Rubin 置信集。
