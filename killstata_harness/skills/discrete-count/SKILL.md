---
name: discrete-count
description: 离散选择与计数数据模型：二元 Logit、Probit、平均边际效应 AME、多项 Logit MNL、相对风险比 RRR、泊松 PPML 引力模型、负二项回归 NegBin 与 IRR。做二元/多分类/非负计数回归时使用。
---
# 离散选择与计数数据模型

## 1. 二元 Logit / Probit 与平均边际效应（AME）
严格区分原始对数几率/潜变量系数（`res.params`）与概率尺度上的平均边际效应（`res.get_margeff(at="overall")`），不要把原始系数误当概率变化：
```python
import json
import statsmodels.api as sm
from killstata_econometrics_engine.research import save_result
y_bin = (df["y"] > df["y"].median()).astype(int)
X = sm.add_constant(df[["x", "c1"]])
logit_res = sm.Logit(y_bin, X).fit(disp=False)
probit_res = sm.Probit(y_bin, X).fit(disp=False)
save_result(logit_res, "logit_result.json", data=df, label="Logit")
save_result(probit_res, "probit_result.json", data=df, label="Probit")
m_l, m_p = logit_res.get_margeff(at="overall"), probit_res.get_margeff(at="overall")
with open("margeff_summary.json", "w", encoding="utf-8") as fh:
    json.dump({
        "estimates": {
            "logit_ame_x": {"value": float(m_l.margeff[0]), "se": float(m_l.margeff_se[0])},
            "probit_ame_x": {"value": float(m_p.margeff[0]), "se": float(m_p.margeff_se[0])},
        }
    }, fh, indent=2)
```

## 2. 多项 Logit（MNL）与相对风险比（RRR）
- **长表检查**：若原始数据是“一人多备选方案”长表（含 `choice` 指示列），**必须先筛选 `choice == 1` 得到一人一行样本**再拟合 `sm.MNLogit`，严禁直接拿未筛选长表回归。
- `MNLogit` 默认以排序最小的类别为基准类；注意 `mnl.params` 与 `mnl.bse` 是**二维 DataFrame**（行为解释变量，列索引 `0, 1, ...` 按升序依次对应非基准类别，例如类别 `{1,2,3,4}` 时基准类为 `1`，列 `0` 为 `mode=2 vs 1`、列 `1` 为 `mode=3 vs 1`、列 `2` 为 `mode=4 vs 1`）。可直接用 `save_result(mnl, "mnl_result.json", data=df, label="MNLogit")` 保存展平后的原始 log-odds 系数与协方差（系数名为 `<非基准类>:<变量>`，如 `2:x`），并同时计算 `RRR = exp(beta)` 与 Delta 法 `SE(RRR) = RRR * SE(beta)` 写入结构化 JSON：
```python
import json
import numpy as np
import statsmodels.api as sm
from killstata_econometrics_engine.research import save_result
y_cat = np.where(df["y"] < -0.5, 1, np.where(df["y"] < 0.5, 2, 3))
mnl = sm.MNLogit(y_cat, sm.add_constant(df[["x", "c1"]])).fit(disp=False)
save_result(mnl, "mnl_result.json", data=df, label="MNLogit")
cats = sorted(np.unique(y_cat))
base_cat, alt_cats = int(cats[0]), [int(c) for c in cats[1:]]
rrr = np.exp(mnl.params); rrr_se = rrr * mnl.bse
mnl_out = {
    f"mnl_rrr_{v}_mode{alt}_vs_{base_cat}": {"value": float(rrr.loc[v, col_i]), "se": float(rrr_se.loc[v, col_i])}
    for col_i, alt in enumerate(alt_cats) for v in ["x", "c1"]
}
with open("mnl_rrr.json", "w", encoding="utf-8") as fh:
    json.dump({"nobs": int(mnl.nobs), "estimates": mnl_out, "diagnostics": {"choice_filter_check": True, "marginal_effect_scale": True}}, fh, indent=2)
```

## 3. 泊松伪极大似然（PPML）与负二项回归（NB2）
- **非负硬边界**：泊松 PPML 与负二项回归均要求因变量**严格非负**（负二项还要求非负整数计数）。**若因变量含负值（如企业亏损净利润），必须在预检阶段立即阻断并拒绝估计，严禁静默把负数截断为 0 或取绝对值**。
- 含大量零值且存在乘性异方差的连续非负结果（如双边贸易引力模型）使用 `pyfixest.fepois(..., vcov="hetero")` 或 `sm.GLM(..., family=sm.families.Poisson()).fit(cov_type="HC1")`，避免使用有偏的 `log(y + 1)` OLS；须报告零值占比。
- 计数数据先检验方差/均值过度离散，再拟合标准 NB2 MLE `sm.NegativeBinomial(y, X, loglike_method="nb2").fit(disp=False)`；发生率比 `IRR = exp(beta)`，Delta 法标准误 `SE(IRR) = IRR * SE(beta)`：
```python
import numpy as np
import pyfixest as pf
import statsmodels.api as sm
d_cnt = df.assign(y_nn=np.maximum(0.0, np.exp(0.2 * df["x"]) - 0.5), visits=np.maximum(0, np.round(np.exp(0.3 * df["x"] + 0.5))).astype(int))
m_ppml = pf.fepois("y_nn ~ x + c1", data=d_cnt, vcov="hetero")
nb = sm.NegativeBinomial(d_cnt["visits"], sm.add_constant(d_cnt[["x", "c1"]]), loglike_method="nb2").fit(disp=False)
irr = np.exp(nb.params.drop("alpha")); irr_se = irr * nb.bse.drop("alpha")
```

## 方法卡（交付时的 method.kind：other，并在报告/method 说明中写明 logit / probit / mnl / ppml / negbin）
- **适用条件**：二元结果用 Logit/Probit；无序多分类（一人一行）用 MNL；非负连续/计数结果用 PPML；过度离散非负整数计数用 NB2。
- **必做诊断**：二元结果需报告 `marginal_effect_scale` / `ame_or_ppml_check`（区分系数、AME 与 RRR）及 `choice_filter_check`（多项）；非负高零占比结果（零值占比 $\ge 20\%$ 或左截断/角点解）需报告 `zero_share_check` 与 `ame_or_ppml_check`（对比 PPML / Tobit / 边际效应尺度）；负二项报告 `overdispersion_test`。
- **推荐库与函数**：`statsmodels.api.Logit` / `Probit` / `MNLogit` / `NegativeBinomial`、`pyfixest.fepois`；多项 Logit 优先 `fit_discrete_count(..., model_type="mnlogit")`，可用 `sp.mlogit(formula, data, base=...)` 独立复算交叉核对；多模型结果除用 `save_result` 保存外，应将 AME / RRR / IRR 与诊断汇总写入结构化 JSON（如 `results_summary.json`）。
