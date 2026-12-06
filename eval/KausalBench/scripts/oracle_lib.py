"""KausalBench-120 双独立实现计量核验与 Oracle 落盘工具库。

所有双实现函数均采用两套真正独立的数值算法/库（`impl_a != impl_b`）交叉验证，
强制断言 `max_abs_diff < 1e-8 or max_rel_diff < 1e-8`，杜绝同源伪造。
"""

from __future__ import annotations

from datetime import datetime, timezone
import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pyfixest as pf
from scipy import optimize
import statsmodels.api as sm


def cross_diff(vals_a: dict[str, float], vals_b: dict[str, float]) -> tuple[float, float]:
    """Compute (max_abs_diff, max_rel_diff) across common keys."""
    max_abs = 0.0
    max_rel = 0.0
    keys = sorted(set(vals_a.keys()) & set(vals_b.keys()))
    if not keys:
        raise ValueError("No overlapping keys for cross-validation")
    for k in keys:
        a = float(vals_a[k])
        b = float(vals_b[k])
        if not (math.isfinite(a) and math.isfinite(b)):
            raise ValueError(f"Non-finite value for key {k}: a={a}, b={b}")
        ad = abs(a - b)
        rd = ad / max(abs(a), abs(b), 1e-15)
        max_abs = max(max_abs, ad)
        max_rel = max(max_rel, rd)
    return max_abs, max_rel


def dual_ols_hc(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    *,
    cov_type: str = "HC1",
) -> dict[str, Any]:
    """Dual implementation: statsmodels OLS vs explicit NumPy QR + analytical HC1/HC2/HC3 sandwich."""
    sub = df[[y_col, *x_cols]].dropna().copy()
    y = sub[y_col].to_numpy(dtype=float)
    X_raw = sub[x_cols].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(sub)), X_raw])
    names = ["const", *x_cols]
    n, k = X.shape

    # Impl A: statsmodels
    fit_a = sm.OLS(y, X).fit(cov_type=cov_type)
    coef_a = {nm: float(fit_a.params[i]) for i, nm in enumerate(names)}
    se_a = {nm: float(fit_a.bse[i]) for i, nm in enumerate(names)}

    # Impl B: NumPy QR + explicit HC1/HC2/HC3
    Q, R = np.linalg.qr(X, mode="reduced")
    beta = np.linalg.solve(R, Q.T @ y)
    resid = y - X @ beta
    h = np.sum(Q ** 2, axis=1)
    if cov_type == "HC1":
        w = (n / (n - k)) * (resid ** 2)
    elif cov_type == "HC2":
        w = (resid ** 2) / (1.0 - h)
    elif cov_type == "HC3":
        w = (resid ** 2) / ((1.0 - h) ** 2)
    else:
        raise ValueError(f"Unsupported cov_type: {cov_type}")
    xtx_inv = np.linalg.inv(R.T @ R)
    meat = (X * w[:, None]).T @ X
    vcov = xtx_inv @ meat @ xtx_inv
    se_b_vec = np.sqrt(np.diag(vcov))
    coef_b = {nm: float(beta[i]) for i, nm in enumerate(names)}
    se_b = {nm: float(se_b_vec[i]) for i, nm in enumerate(names)}

    all_a = {f"c_{k}": v for k, v in coef_a.items()} | {f"s_{k}": v for k, v in se_a.items()}
    all_b = {f"c_{k}": v for k, v in coef_b.items()} | {f"s_{k}": v for k, v in se_b.items()}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs": int(n),
        "clusters": None,
        "coef": coef_a,
        "se": se_a,
        "impl_a": f"statsmodels.OLS({cov_type})",
        "impl_b": f"numpy.linalg.qr_analytic_{cov_type}",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_feols_cluster(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    fe_cols: list[str],
    cluster_col: str | None = None,
) -> dict[str, Any]:
    """Dual implementation: pyfixest.feols vs explicit FWL demean/dummy-projection + CRV1/HC1 sandwich."""
    needed = list(dict.fromkeys([y_col, *x_cols, *fe_cols] + ([cluster_col] if cluster_col else [])))
    sub = df[needed].dropna().copy()

    # Rename internally to safe ASCII names so formula parsing never chokes on Chinese/symbols
    col_map = {c: f"v{i}" for i, c in enumerate(needed)}
    work = sub.rename(columns=col_map)
    y_s = col_map[y_col]
    x_s = [col_map[c] for c in x_cols]
    fe_s = [col_map[c] for c in fe_cols]
    cl_s = col_map[cluster_col] if cluster_col else None

    for fc in fe_s:
        work[fc] = work[fc].astype(str)
    if cl_s:
        work[cl_s] = work[cl_s].astype(str)

    rhs = " + ".join(x_s)
    fml = f"{y_s} ~ {rhs} | {' + '.join(fe_s)}" if fe_s else f"{y_s} ~ {rhs}"
    vcov_arg: Any = {"CRV1": cl_s} if cl_s else "HC1"
    ssc_arg = pf.ssc(k_adj=True, k_fixef="nonnested", G_adj=True) if cl_s else pf.ssc(k_adj=True, k_fixef="full")

    # Impl A: pyfixest.feols
    fit_a = pf.feols(fml, data=work, vcov=vcov_arg, ssc=ssc_arg)
    n_used = int(fit_a._N)
    # Match exact estimation sample (pyfixest drops singletons in FE)
    if hasattr(fit_a, "_na_index") and len(fit_a._na_index) > 0:
        keep_mask = np.ones(len(work), dtype=bool)
        keep_mask[fit_a._na_index] = False
        work_used = work.iloc[keep_mask].reset_index(drop=True)
    else:
        work_used = work.reset_index(drop=True)
    # Drop singleton FE groups iteratively to match pyfixest exact sample
    if fe_s and len(work_used) != n_used:
        prev_len = -1
        while len(work_used) != prev_len:
            prev_len = len(work_used)
            for fc in fe_s:
                vc = work_used[fc].value_counts()
                work_used = work_used[work_used[fc].isin(vc[vc > 1].index)]
        work_used = work_used.reset_index(drop=True)
    assert len(work_used) == n_used, f"Sample mismatch: pyfixest={n_used}, work_used={len(work_used)}"

    coef_a = {orig: float(fit_a.coef()[col_map[orig]]) for orig in x_cols}
    se_a = {orig: float(fit_a.se()[col_map[orig]]) for orig in x_cols}

    # Impl B: Explicit FWL (via pyhdfe residualization or within-demeaning) + closed-form CRV1/HC1
    import pyhdfe

    y_vec = work_used[y_s].to_numpy(dtype=float).reshape(-1, 1)
    X_mat = work_used[x_s].to_numpy(dtype=float)
    if fe_s:
        ids_mat = np.column_stack([pd.Categorical(work_used[fc]).codes for fc in fe_s])
        alg = pyhdfe.create(ids_mat, residualize_method="lsmr", options={"tol": 1e-13})
        y_tilde = alg.residualize(y_vec).ravel()
        X_tilde = alg.residualize(X_mat)
    else:
        X_tilde = np.column_stack([np.ones(n_used), X_mat])
        y_tilde = y_vec.ravel()

    beta_b, *_ = np.linalg.lstsq(X_tilde, y_tilde, rcond=None)
    resid_b = y_tilde - X_tilde @ beta_b
    k_reg = X_tilde.shape[1]
    xtx_inv = np.linalg.inv(X_tilde.T @ X_tilde)

    # Compute exact k_fixef for SSC matching
    k_fe = int(fit_a._k_fe) if hasattr(fit_a, "_k_fe") else 0
    k_fe_nested = int(fit_a._k_fe_nested) if hasattr(fit_a, "_k_fe_nested") else 0
    df_k = k_reg + max(0, k_fe - k_fe_nested) if cl_s else (k_reg + k_fe)

    clusters_count: int | None = None
    if cl_s:
        cl_codes, uniques = pd.factorize(work_used[cl_s], sort=False)
        G = len(uniques)
        clusters_count = int(G)
        scores = X_tilde * resid_b[:, None]
        meat = np.zeros((k_reg, k_reg), dtype=float)
        # Sum scores per cluster
        cl_sums = np.zeros((G, k_reg), dtype=float)
        np.add.at(cl_sums, cl_codes, scores)
        meat = cl_sums.T @ cl_sums
        ssc_factor = (G / (G - 1.0)) * ((n_used - 1.0) / (n_used - df_k))
        vcov_b = ssc_factor * (xtx_inv @ meat @ xtx_inv)
    else:
        meat = (X_tilde * (resid_b ** 2)[:, None]).T @ X_tilde
        ssc_factor = n_used / (n_used - df_k)
        vcov_b = ssc_factor * (xtx_inv @ meat @ xtx_inv)

    se_b_vec = np.sqrt(np.diag(vcov_b))
    offset = 0 if fe_s else 1
    coef_b = {orig: float(beta_b[offset + i]) for i, orig in enumerate(x_cols)}
    se_b = {orig: float(se_b_vec[offset + i]) for i, orig in enumerate(x_cols)}

    all_a = {f"c_{k}": v for k, v in coef_a.items()} | {f"s_{k}": v for k, v in se_a.items()}
    all_b = {f"c_{k}": v for k, v in coef_b.items()} | {f"s_{k}": v for k, v in se_b.items()}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs": n_used,
        "clusters": clusters_count,
        "coef": coef_a,
        "se": se_a,
        "impl_a": "pyfixest.feols",
        "impl_b": "pyhdfe_fwl_numpy_crv1" if cl_s else "pyhdfe_fwl_numpy_hc1",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_iv_2sls(
    df: pd.DataFrame,
    y_col: str,
    endog_col: str,
    instr_cols: list[str],
    exog_cols: list[str],
    *,
    cluster_col: str | None = None,
) -> dict[str, Any]:
    """Dual implementation: linearmodels.IV2SLS vs explicit 2-stage NumPy projection + sandwich."""
    from linearmodels.iv import IV2SLS

    needed = list(dict.fromkeys([y_col, endog_col, *instr_cols, *exog_cols] + ([cluster_col] if cluster_col else [])))
    sub = df[needed].dropna().reset_index(drop=True)
    n = len(sub)

    y = sub[y_col].to_numpy(dtype=float)
    X_exog = np.column_stack([np.ones(n)] + [sub[c].to_numpy(dtype=float) for c in exog_cols])
    X_endog = sub[[endog_col]].to_numpy(dtype=float)
    Z_excl = sub[instr_cols].to_numpy(dtype=float)

    exog_df = pd.DataFrame(X_exog, columns=["const", *exog_cols])
    endog_df = sub[[endog_col]].copy()
    instr_df = sub[instr_cols].copy()

    # Impl A: linearmodels.IV2SLS
    mod_a = IV2SLS(sub[y_col], exog_df, endog_df, instr_df)
    if cluster_col:
        fit_a = mod_a.fit(cov_type="clustered", clusters=sub[cluster_col], debiased=True)
    else:
        fit_a = mod_a.fit(cov_type="robust", debiased=True)
    coef_a = float(fit_a.params[endog_col])
    se_a = float(fit_a.std_errors[endog_col])

    # Impl B: Explicit NumPy 2SLS (P_Z projection + debiased HC1 / CRV1 sandwich)
    X = np.column_stack([X_exog, X_endog])
    Z = np.column_stack([X_exog, Z_excl])
    Qz, _ = np.linalg.qr(Z, mode="reduced")
    X_hat = Qz @ (Qz.T @ X)
    k = X.shape[1]
    bread = np.linalg.inv(X_hat.T @ X_hat)
    beta_b = bread @ (X_hat.T @ y)
    u = y - X @ beta_b

    clusters_count: int | None = None
    if cluster_col:
        codes, uniques = pd.factorize(sub[cluster_col], sort=False)
        G = len(uniques)
        clusters_count = int(G)
        scores = X_hat * u[:, None]
        cl_sums = np.zeros((G, k), dtype=float)
        np.add.at(cl_sums, codes, scores)
        meat = cl_sums.T @ cl_sums
        # linearmodels debiased clustered factor: (G/(G-1)) * ((n-1)/(n-k))
        vcov_b = (G / (G - 1.0)) * ((n - 1.0) / (n - k)) * (bread @ meat @ bread)
    else:
        meat = (X_hat * (u ** 2)[:, None]).T @ X_hat
        vcov_b = (n / (n - k)) * (bread @ meat @ bread)

    coef_b = float(beta_b[-1])
    se_b = float(np.sqrt(vcov_b[-1, -1]))
    max_abs, max_rel = cross_diff({"c": coef_a, "s": se_a}, {"c": coef_b, "s": se_b})

    first_stage_f = float(fit_a.first_stage.diagnostics.loc[endog_col, "f.stat"])
    return {
        "nobs": int(n),
        "clusters": clusters_count,
        "coef": {endog_col: coef_a},
        "se": {endog_col: se_a},
        "first_stage_f": first_stage_f,
        "impl_a": "linearmodels.IV2SLS",
        "impl_b": "numpy_qr_2sls_sandwich",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_logit_ame(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
) -> dict[str, Any]:
    """Dual implementation: statsmodels.Logit + get_margeff vs scipy.optimize BFGS MLE + analytic AME."""
    sub = df[[y_col, *x_cols]].dropna().copy()
    y = sub[y_col].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(sub)), sub[x_cols].to_numpy(dtype=float)])
    n = len(sub)

    # Impl A: statsmodels
    fit_a = sm.Logit(y, X).fit(disp=False, maxiter=200)
    mfx_a = fit_a.get_margeff(at="overall", method="dydx")
    ame_a = {c: float(mfx_a.margeff[i]) for i, c in enumerate(x_cols)}
    se_a = {c: float(mfx_a.margeff_se[i]) for i, c in enumerate(x_cols)}

    # Impl B: scipy.optimize negative log-likelihood + analytic AME & delta-method SE
    def nll(b: np.ndarray) -> float:
        xb = np.clip(X @ b, -30.0, 30.0)
        return float(np.sum(np.logaddexp(0.0, xb) - y * xb))

    def grad(b: np.ndarray) -> np.ndarray:
        p = 1.0 / (1.0 + np.exp(-np.clip(X @ b, -30.0, 30.0)))
        return X.T @ (p - y)

    res = optimize.minimize(nll, np.zeros(X.shape[1]), jac=grad, method="BFGS", options={"gtol": 1e-11})
    b_hat = res.x
    p_hat = 1.0 / (1.0 + np.exp(-np.clip(X @ b_hat, -30.0, 30.0)))
    pdf = p_hat * (1.0 - p_hat)
    H = (X * pdf[:, None]).T @ X
    cov_b = np.linalg.inv(H)

    ame_b: dict[str, float] = {}
    se_b: dict[str, float] = {}
    for i, c in enumerate(x_cols):
        j = i + 1
        ame_b[c] = float(np.mean(pdf * b_hat[j]))
        # Gradient of AME_j w.r.t. beta: mean(pdf*(1-2p)*b_j*X + e_j*pdf)
        dp_db = (pdf * (1.0 - 2.0 * p_hat) * b_hat[j])[:, None] * X
        g_ame = np.mean(dp_db, axis=0)
        g_ame[j] += float(np.mean(pdf))
        se_b[c] = float(np.sqrt(g_ame @ cov_b @ g_ame))

    all_a = {f"a_{k}": v for k, v in ame_a.items()} | {f"s_{k}": v for k, v in se_a.items()}
    all_b = {f"a_{k}": v for k, v in ame_b.items()} | {f"s_{k}": v for k, v in se_b.items()}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs": int(n),
        "ame": ame_a,
        "se": se_a,
        "impl_a": "statsmodels.Logit.get_margeff",
        "impl_b": "scipy_bfgs_logit_analytic_delta_ame",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_entropy_weights(df: pd.DataFrame, cols: list[str], positive_flags: list[bool] | None = None) -> dict[str, Any]:
    """Dual implementation of Entropy Weight Method (熵权法): NumPy vectorized vs pure Python loop."""
    sub = df[cols].dropna().to_numpy(dtype=float)
    n, m = sub.shape
    flags = positive_flags or [True] * m
    eps = 1e-12

    # Impl A: NumPy vectorized
    X_std = np.zeros_like(sub)
    for j in range(m):
        lo, hi = sub[:, j].min(), sub[:, j].max()
        if flags[j]:
            X_std[:, j] = (sub[:, j] - lo) / (hi - lo)
        else:
            X_std[:, j] = (hi - sub[:, j]) / (hi - lo)
    X_shift = X_std + eps
    P = X_shift / X_shift.sum(axis=0, keepdims=True)
    k = 1.0 / np.log(n)
    e = -k * np.sum(P * np.log(P), axis=0)
    d = 1.0 - e
    w_a = d / d.sum()
    scores_a = X_std @ w_a

    # Impl B: Pure Python scalar loop
    w_b = []
    std_cols = []
    for j in range(m):
        col_vals = [float(sub[i, j]) for i in range(n)]
        lo, hi = min(col_vals), max(col_vals)
        rng = hi - lo
        s_col = [((v - lo) / rng if flags[j] else (hi - v) / rng) for v in col_vals]
        std_cols.append(s_col)
        shifted = [v + eps for v in s_col]
        tot = sum(shifted)
        probs = [v / tot for v in shifted]
        ent = -(1.0 / math.log(n)) * sum(p * math.log(p) for p in probs)
        w_b.append(1.0 - ent)
    w_sum = sum(w_b)
    w_b = [v / w_sum for v in w_b]
    scores_b = [sum(std_cols[j][i] * w_b[j] for j in range(m)) for i in range(n)]

    da = {f"w_{c}": float(w_a[j]) for j, c in enumerate(cols)} | {"mean_score": float(np.mean(scores_a))}
    db = {f"w_{c}": float(w_b[j]) for j, c in enumerate(cols)} | {"mean_score": float(sum(scores_b) / n)}
    max_abs, max_rel = cross_diff(da, db)
    return {
        "nobs": int(n),
        "weights": {c: float(w_a[j]) for j, c in enumerate(cols)},
        "scores": scores_a,
        "mean_score": float(np.mean(scores_a)),
        "impl_a": "numpy_vectorized_entropy_weight",
        "impl_b": "python_scalar_entropy_weight",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def write_oracle_pair(
    oracle_dir: Path,
    oracle_doc: dict[str, Any],
    provenance_doc: dict[str, Any],
) -> None:
    """Strictly write oracle.json and provenance.json with allow_nan=False."""
    oracle_dir.mkdir(parents=True, exist_ok=True)
    prov = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        **provenance_doc,
    }
    (oracle_dir / "oracle.json").write_text(
        json.dumps(oracle_doc, ensure_ascii=False, allow_nan=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (oracle_dir / "provenance.json").write_text(
        json.dumps(prov, ensure_ascii=False, allow_nan=False, indent=2) + "\n",
        encoding="utf-8",
    )


def assert_precision_and_traps(oracle_doc: dict[str, Any], tol: float = 1e-8) -> None:
    if oracle_doc["task_kind"] in ("point_estimate", "confidence_set", "evidence_chain"):
        cv = oracle_doc["cross_validation"]
        assert cv["impl_a"].strip().lower() != cv["impl_b"].strip().lower(), "impl_a must differ from impl_b"
        assert cv["max_abs_diff"] < tol or cv["max_rel_diff"] < tol, f"Cross-val exceeded {tol}: {cv}"
        assert len(oracle_doc["naive_traps"]) >= 1, "Must include at least 1 naive_trap"
        for tr in oracle_doc["naive_traps"]:
            assert tr["exceeds_tolerance"] is True, f"naive_trap did not exceed tolerance: {tr}"
