---
name: psm
description: 倾向得分匹配与加权 PSM、最近邻匹配 NN Matching、逆概率加权 IPW、回归调整 RA、双重稳健 AIPW、共同支撑、平衡性 SMD。观察数据处理效应分析时使用。
---
# 倾向得分方法

**前置数据结构硬边界**：PSM 要求一行一个独立分析单位（横截面）。如果数据是实体×年份长面板（同一实体出现多期重复行），**严禁直接把多年份观测当作独立个体做匹配或加权**——必须先停下，用 `request_user_input` 向用户确认切期截面方案、处理前基期协变量聚合方式或改用面板 DID。

步骤：检查一行一单位 → 估计倾向得分（只用处理前协变量）→ 检查共同支撑 → 匹配或加权 → 检查平衡性（`max|SMD|`）→ 估计 ATT / ATE，并将核心估计与诊断写入结构化 `psm_results.json`。

在自由 Python 中可直接用 `statsmodels.api.Logit` + `scipy.spatial.distance.cdist` 完成 1:1 有放回最近邻匹配 ATT、匹配后最大绝对标准化均值差（`matched_max_abs_smd`）以及 Hajek 逆概率加权 ATE（等价于以 `w = np.where(d==1, 1/ps, 1/(1-ps))` 做 `sm.WLS(y, sm.add_constant(d), weights=w).fit(cov_type="HC1")`，绝不用 `sqrt(w)`），也可调用引擎已注册方法 `psm_matching`、`psm_ipw`、`psm_regression`、`psm_double_robust`（参数名 `dependentVar`/`treatmentVar`/`analysisUnitVar`/`preTreatmentAggregation`/`covariates`）：
```python
import json
import numpy as np
import statsmodels.api as sm
from scipy.spatial.distance import cdist
cs = df.groupby("entity", as_index=False).first()
covs = ["x", "c1"]
d = cs["treat"].astype(float).to_numpy()
y = cs["y"].astype(float).to_numpy()
X = sm.add_constant(cs[covs].astype(float))
ps = np.clip(sm.Logit(d, X).fit(disp=False).predict(X).to_numpy(), 1e-6, 1 - 1e-6)
t_idx, c_idx = np.where(d == 1)[0], np.where(d == 0)[0]
nn_c = c_idx[np.argmin(cdist(ps[t_idx, None], ps[c_idx, None]), axis=1)]
nn_att = float(np.mean(y[t_idx] - y[nn_c]))
smds = [abs(cs[c].to_numpy()[t_idx].mean() - cs[c].to_numpy()[nn_c].mean()) /
        np.sqrt(0.5 * (cs[c].to_numpy()[t_idx].var(ddof=1) + cs[c].to_numpy()[c_idx].var(ddof=1))) for c in covs]
w_ipw = np.where(d == 1, 1.0 / ps, 1.0 / (1.0 - ps))
ipw_res = sm.WLS(y, sm.add_constant(d), weights=w_ipw).fit(cov_type="HC1")
with open("psm_results.json", "w", encoding="utf-8") as fh:
    json.dump({
        "nobs": int(len(cs)),
        "estimates": {
            "psm_nn_att": {"value": nn_att, "se": None},
            "psm_ipw_ate": {"value": float(ipw_res.params[1]), "se": float(ipw_res.bse[1])},
            "matched_max_abs_smd": {"value": float(max(smds)), "se": None},
        },
        "diagnostics": {"common_support": [float(ps.min()), float(ps.max())], "balance_smd": float(max(smds))},
    }, fh, indent=2)
```

必须报告：协变量及选择理由（只用处理前变量）、卡尺与匹配比例、匹配前后最大绝对标准化均值差（`max|SMD|`）、被丢弃的样本。

匹配只处理可观测选择；不可观测混杂仍是局限。不要为了平衡反复调整直到显著。

## 方法卡（交付时的 method.kind：psm）
- **适用条件**：处理不是随机分配，一行一个独立分析单位，且在可观测协变量之后可以认为“可比”（条件独立），处理组与对照组在协变量上有重叠。
- **识别假设**：给定协变量，处理分配与潜在结果独立；共同支撑成立。匹配不能处理不可观测的混杂。
- **必做诊断**：`common_support`（倾向得分的重叠范围，剔除了多少样本）、`balance`（匹配前后协变量的标准化差异）。建议：`sensitivity_to_unobservables`（对不可观测混杂的敏感性分析，当前没有现成实现）。
- **推荐库与函数**：引擎的 `psm_matching` / `psm_ipw` / `psm_regression` / `psm_double_robust`（经 `execute_method` 调用）；`statsmodels.api.Logit` 或 `scikit-learn` 估计倾向得分。
- **参考结果**：引擎各 PSM 方法在 NSW-DW 数据上与独立的 scipy 参照一致（`engine/tests/test_benchmark_oracles.py` 中 `test_psm_*`），数值不在卡里重复。
- **出处**：Caliendo–Kopeinig 2008（Journal of Economic Surveys 22(1)；IZA DP 1588）：估计倾向得分、选匹配算法、检查共同支撑、评估匹配质量、敏感性分析。
