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
- **有序 Logit**：优先调用引擎高层 SDK `fit_discrete_count(..., model_type="ordered_logit", cross_check=True)` 并通过 `.save(...)` 落盘（自动检验截点有序性并报告斜率 log-odds 与比例优势假设说明）：
```python
from killstata_econometrics_engine.research import fit_discrete_count
df_ord = df.assign(y_ord=pd.qcut(df["y"], 3, labels=[0, 1, 2]).astype(int))
ol = fit_discrete_count(df_ord, "y_ord", ["x", "c1"], model_type="ordered_logit", cross_check=True)
ol.save("ordered_logit.json", data=df_ord, label="Ordered Logit")
```
- **左删失 Tobit（零值左删失 MLE）**：先报告零值删失占比，明确区分潜变量系数 $\beta$ 与截断观测边际效应；以 OLS 系数与残差对数标准差为初值，用 `scipy.optimize.minimize(..., method="L-BFGS-B")` 直接最小化负对数似然（**不要手写解析梯度 `jac` 或信息矩阵**，逆 Mills 比导数极易写反符号导致收敛到错误驻点），再用中心差分数值 Hessian 求逆计算 $\beta$ 与 $\sigma$ 标准误（$\text{SE}(\sigma) = \sigma \cdot \text{SE}(\log\sigma)$），最后经 `save_structured_result(..., converged=bool(opt.success), extra={"smoke_check": smoke_check(...), ...})` 落盘（严禁裸写 `json.dump`）：
```python
import numpy as np
from scipy import optimize, stats
from killstata_econometrics_engine.research import save_structured_result, smoke_check
def _fit_tobit_mle(X_in, y_in):
    pos = y_in > 0
    b0, *_ = np.linalg.lstsq(X_in, y_in, rcond=None)
    theta0 = np.append(b0, np.log(max(float(np.std(y_in - X_in @ b0)), 1e-3)))
    def _nll(theta):
        beta, log_s = theta[:-1], theta[-1]
        s = np.exp(log_s); xb = X_in @ beta
        ll_pos = stats.norm.logpdf(y_in[pos], loc=xb[pos], scale=s).sum()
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
    return opt, se_theta, pos
X_t = np.column_stack([np.ones(len(df)), df[["x", "c1"]].to_numpy(float)])
y_t = np.maximum(0.0, df["y"].to_numpy(float))
opt, se_theta, pos = _fit_tobit_mle(X_t, y_t)
sigma_hat = float(np.exp(opt.x[-1])); sigma_se = float(sigma_hat * se_theta[-1])
smoke = smoke_check(
    lambda d: float(_fit_tobit_mle(np.column_stack([np.ones(len(d)), d[["x", "c1"]].to_numpy(float)]), d["y"].to_numpy(float))[0].x[1]),
    lambda rng: (lambda x, c: pd.DataFrame({"x": x, "c1": c, "y": np.maximum(0.0, 0.5 + 1.5 * x + 0.3 * c + rng.normal(0, 0.8, 300))}))(rng.normal(size=300), rng.normal(size=300)),
    truth=1.5,
    name="tobit_mle",
)
save_structured_result(
    "tobit_results.json",
    terms=["const", "x", "c1", "sigma"],
    estimates=[float(opt.x[0]), float(opt.x[1]), float(opt.x[2]), sigma_hat],
    std_errors=[float(se_theta[0]), float(se_theta[1]), float(se_theta[2]), sigma_se],
    nobs=int(len(y_t)),
    converged=bool(opt.success),
    library="scipy",
    method="tobit_mle",
    estimand="Latent Coefficient",
    dependent="y",
    label="Left-censored Tobit MLE",
    extra={"censoring_share_check": float((~pos).mean()), "latent_vs_observed_scale": True, "smoke_check": smoke},
)
```
- **Heckman 样本选择两步法**：第一阶段用 `sm.Probit(selected, Z)`（含排他性约束变量）计算线性预测 $\hat{\gamma}'z$ 与逆 Mills 比 $\lambda = \phi(\hat{\gamma}'z)/\Phi(\hat{\gamma}'z)$；第二阶段在观测子样本上将 `imr` 放入结果方程 OLS 并做两步渐近方差校正，报告主方程系数、`imr` 系数及排他性强度，并经 `save_structured_result(..., converged=..., extra={"smoke_check": smoke_check(...), "imr_check": ..., "exclusion_restriction": ...})` 落盘，交付时 `method.kind` 使用 `sample_selection` 并附 `imr_check` 诊断文件。
- **合成控制（SCM）**：用 `scipy.optimize.minimize(..., method="SLSQP", bounds=[(0,1)]*J, constraints={"type":"eq","fun": lambda w: w.sum()-1})` 最小化处理前均方预测误差，报告 `pre_rmspe`、单纯形权重与处理后平均处理效应 `post_att`，并经 `save_structured_result(..., converged=..., extra={"smoke_check": smoke_check(...), "pre_fit": {"pre_rmspe": ...}, "donor_weights": ...})` 落盘，交付时 `method.kind` 使用 `synth` 并附 `pre_fit` 诊断文件。

## 方法卡与 `method.kind` 对齐（严格对应 `config/method-requirements.json`）
- **专属 `method.kind` 映射（优先使用）**：
  - `synth`（合成控制 SCM / SDID）：必做 `pre_fit`（含 `pre_rmspe`/`rmspe`）；建议 `placebo_inference`、`donor_weights`、`factor_selection`。
  - `sample_selection`（Heckman 样本选择）：必做 `imr_check`（含 `imr`/`lambda`/`p`）；建议 `exclusion_restriction`。
  - `quantile`（分位数回归 QuantReg / 分解）：必做无；建议 `quantile_slope`。
  - `other`（WLS / Huber RLM / 左删失 Tobit / 有序 Logit）：在报告与 `method.summary` 中写明具体模型，并分别报告对应诊断（Tobit 报告 `censoring_share_check` 与 `latent_vs_observed_scale`；有序 Logit 报告 `threshold_ordering_check` 与 `proportional_odds_awareness`）。
- **StatsPAI 已准入扩展**：Tobit / Heckman 优先调用 `sp.tobit(data, y, x, ll=0)` / `sp.heckman(data, y, x, select=..., z=...)` 经 `save_result` 落盘；分位数回归优先 `sp.qreg(data=df, y=..., x=[...], quantile=0.5, vce="nid")`；少聚类稳健推断优先自研 `wild_cluster_bootstrap`（可用 `sp.wild_cluster_bootstrap` 复核）；有序 Logit 优先 `fit_discrete_count(..., model_type="ordered_logit")`，可用 `sp.ologit` 交叉复核（注意 `OrderedModel` 第 2+ 截点为对数增量）；合成控制（`sp.sdid`/`sp.gsynth`/`sp.synth`）详见 `research_inspect methods`。

## 其余扩展高级方法族 `method.kind` 与必做/建议诊断键名速查
- `spatial`（空间计量 SDM/SAR/SEM）：必做 `spatial_autocorrelation`；建议 `model_selection_lm`。
- `dynamic_panel`（动态面板 GMM）：必做 `ar_test`、`hansen_j`；建议 `instrument_count`。
- `threshold`（面板门槛模型）：必做 `threshold_lr`；建议 `threshold_ci`。
- `mediation`（因果中介）：建议 `mediation_sensitivity`。
- `dml`（双重机器学习 / 因果森林）：建议 `cross_fit_check`。
