---
name: iv
description: 工具变量与两阶段最小二乘：第一阶段强度、过度识别检验、排他性论证。处理内生性时使用。
---
# 工具变量

```python
from linearmodels.iv import IV2SLS
res = IV2SLS.from_formula("y ~ 1 + c1 + [x ~ z1 + z2]", df).fit(cov_type="robust")
print(res.summary, res.first_stage)
```
含固定效应时：
```python
import pyfixest as pf
m = pf.feols("y ~ c1 | entity | x ~ z1", df, vcov={"CRV1": "entity"})
print(m.tidy())
```

必须检查并报告：
- 第一阶段系数和 F 统计量；弱工具时写明，不换工具追显著。
- 过度识别时报告 Sargan/Hansen；未拒绝不证明工具有效。
- 排他性是设计假设，只能论证不能检验；工具来源要由用户确认。
- 明确估计的是局部效应（LATE）。

## 方法卡（交付时的 method.kind：iv）
- **适用条件**：核心解释变量内生，且有至少一个工具变量。
- **识别假设**：工具变量与内生变量相关（相关性）；只通过内生变量影响结果（排他性）；多个工具变量时可做过度识别检验，但它检验不了排他性本身。
- **必做诊断**：`first_stage_f`（第一阶段 F，推荐用有效 F，不是只看 F>10）。建议：`weak_iv_robust_inference`（Anderson–Rubin 置信集或 tF 调整）、`overid_test`。
- **推荐库与函数**：`linearmodels.iv.IV2SLS(...).fit(cov_type="robust")`，第一阶段统计量在 `res.first_stage.diagnostics["f.stat"]`；引擎的 `iv_test`。**有效 F（Montiel Olea–Pflueger）和 Anderson–Rubin 置信集当前没有现成实现**，需要时先告诉用户；手写必须声明并附验证文件。
- **参考结果（card1995 数据，lwage 对 educ，内生变量 educ，工具变量 nearc4，控制 exper、expersq、black、south、smsa，稳健标准误）**：educ 系数 0.132289（稳健标准误 0.048521），观测数 3010，第一阶段稳健统计量 17.55414（chi2(1)）。与引擎 `iv_test` 的独立 statsmodels 参照一致（`test_benchmark_oracles.py::test_iv_diagnostics_match_independent_statsmodels_oracle`）。
- **出处**：Andrews–Stock–Sun 2019（Annual Review of Economics）；Lee–McCrary–Moreira–Porter 2022（AER）：用 F>10 作筛选会扭曲推断，应使用 tF 调整或 Anderson–Rubin 置信集。
