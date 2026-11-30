---
name: limited-robust
description: 加权最小二乘 WLS、分位数回归 QuantReg、稳健回归 Huber RLM、有序 Logit、左删失 Tobit、样本选择 Heckman 逆 Mills 比、合成控制法 SCM。做稳健/加权/受限因变量与前沿因果扩展时使用。
---
# 加权、稳健与受限因变量模型

## 1. WLS 权重边界（严格阻断无效权重）
WLS 权重必须是有来源依据、与误差方差倒数成比例的**严格正有限数列**。若指定列含 0、负值、缺失，或只是无方差依据的人口规模/增长率列，**必须停下拒绝或向用户澄清，严禁自行取绝对值、加常数平移或构造权重**。

## 2. 分位数回归（QuantReg）与 Huber 稳健回归（RLM）
重尾异常值样本下分别用 `sm.QuantReg(y, X).fit(q=0.5)` 与 `sm.RLM(y, X, M=sm.robust.norms.HuberT()).fit()`，两者均可直接用 `save_result` 保存（用清晰文件名与 `label` 区分，不要互相覆盖）：
```python
import statsmodels.api as sm
from killstata_econometrics_engine.research import save_result
X = sm.add_constant(df[["x", "c1"]])
q50 = sm.QuantReg(df["y"], X).fit(q=0.5)
rlm = sm.RLM(df["y"], X, M=sm.robust.norms.HuberT()).fit()
save_result(q50, "quantreg_q50.json", data=df, label="QuantReg q50")
save_result(rlm, "rlm_huber.json", data=df, label="RLM Huber")
```

## 3. 有序 Logit、左删失 Tobit、Heckman 两步法与合成控制
- **有序 Logit**：`from statsmodels.miscmodels.ordinal_model import OrderedModel; res = OrderedModel(y_ord, X, distr="logit").fit(method="bfgs", disp=False)`（不加常数项，报告斜率 log-odds、截点有序性与比例优势假设说明）。
- **左删失 Tobit（零值左删失 MLE）**：先报告零值删失占比，明确区分潜变量系数 $\beta$ 与截断观测边际效应；以 OLS 系数与残差对数标准差为初值，用 `scipy.optimize.minimize(..., method="L-BFGS-B")` 直接最小化负对数似然（**不要手写解析梯度 `jac` 或信息矩阵**，逆 Mills 比导数极易写反符号导致收敛到错误驻点），再用中心差分数值 Hessian 求逆计算 $\beta$ 与 $\sigma$ 标准误（$\text{SE}(\sigma) = \sigma \cdot \text{SE}(\log\sigma)$），将结果写入 `tobit_results.json`：
```python
import json
import numpy as np
from scipy import optimize, stats
X_t = np.column_stack([np.ones(len(df)), df[["x", "c1"]].to_numpy(float)])
y_t = np.maximum(0.0, df["y"].to_numpy(float))
pos = y_t > 0
b0, *_ = np.linalg.lstsq(X_t, y_t, rcond=None)
theta0 = np.append(b0, np.log(max(float(np.std(y_t - X_t @ b0)), 1e-3)))
def _nll(theta):
    beta, log_s = theta[:-1], theta[-1]
    s = np.exp(log_s); xb = X_t @ beta
    ll_pos = stats.norm.logpdf(y_t[pos], loc=xb[pos], scale=s).sum()
    ll_zero = stats.norm.logcdf(-xb[~pos] / s).sum() if (~pos).any() else 0.0
    return -(ll_pos + ll_zero)
opt = optimize.minimize(_nll, theta0, method="L-BFGS-B")
eps, k = 1e-5, len(opt.x)
H = np.zeros((k, k))
for i in range(k):
    for j in range(i, k):
        ei = np.zeros(k); ej = np.zeros(k); ei[i] = eps; ej[j] = eps
        H[i, j] = H[j, i] = (_nll(opt.x + ei + ej) - _nll(opt.x + ei - ej) - _nll(opt.x - ei + ej) + _nll(opt.x - ei - ej)) / (4 * eps * eps)
se_theta = np.sqrt(np.diag(np.linalg.inv(H)))
sigma_hat = float(np.exp(opt.x[-1])); sigma_se = float(sigma_hat * se_theta[-1])
with open("tobit_results.json", "w", encoding="utf-8") as fh:
    json.dump({
        "nobs": int(len(y_t)),
        "estimates": {"tobit_x": {"value": float(opt.x[1]), "se": float(se_theta[1])}, "tobit_sigma": {"value": sigma_hat, "se": sigma_se}},
        "diagnostics": {"censoring_share_check": float((~pos).mean()), "latent_vs_observed_scale": True},
    }, fh, indent=2)
```
- **Heckman 样本选择两步法**：第一阶段用 `sm.Probit(selected, Z)`（含排他性约束变量）计算线性预测 $\hat{\gamma}'z$ 与逆 Mills 比 $\lambda = \phi(\hat{\gamma}'z)/\Phi(\hat{\gamma}'z)$；第二阶段在观测子样本上将 `imr` 放入结果方程 OLS 并做两步渐近方差校正，报告主方程系数、`imr` 系数及排他性强度。
- **合成控制（SCM）**：用 `scipy.optimize.minimize(..., method="SLSQP", bounds=[(0,1)]*J, constraints={"type":"eq","fun": lambda w: w.sum()-1})` 最小化处理前均方预测误差，报告 `pre_rmspe`、单纯形权重与处理后平均处理效应 `post_att`。

## 方法卡（交付时的 method.kind：other，并在报告/method 说明中写明 wls / quantile / rlm / tobit / heckman / ordered_logit / scm）
- **必做诊断**：Tobit 报告 `censoring_share_check` 与 `latent_vs_observed_scale`；Heckman 报告 `exclusion_restriction_strength` 与 `imr_significance`；有序 Logit 报告 `threshold_ordering_check` 与 `proportional_odds_awareness`；SCM 报告 `donor_weights_simplex` 与 `pre_treatment_fit_rmspe`。
