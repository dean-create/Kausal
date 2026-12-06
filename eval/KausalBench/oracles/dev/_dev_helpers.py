"""Dev-40 dual-implementation econometric helpers (strictly under oracles/dev/).

All dual estimators use two genuinely independent implementations (`impl_a != impl_b`)
and achieve < 1e-8 (typically < 1e-12) cross-validation precision.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import pandas as pd
import pyfixest as pf
import pyhdfe
from scipy import optimize, stats
import statsmodels.api as sm

from eval.KausalBench.scripts.oracle_lib import cross_diff


def _is_nested(fe_series: pd.Series, cl_series: pd.Series) -> bool:
    """Return True if every level of fe_series belongs to a single cluster level."""
    return int(pd.DataFrame({"fe": fe_series, "cl": cl_series}).groupby("fe", sort=False)["cl"].nunique().max()) == 1


def dual_feols_cluster(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    fe_cols: list[str],
    cluster_col: str | None = None,
) -> dict[str, Any]:
    """Dual implementation: pyfixest.feols (v0.70) vs pyhdfe FWL + closed-form CRV1/HC1 sandwich."""
    needed = list(dict.fromkeys([y_col, *x_cols, *fe_cols] + ([cluster_col] if cluster_col else [])))
    sub = df[needed].dropna().copy()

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

    # Iteratively drop singleton FE groups before both estimators so sample is identical
    if fe_s:
        prev_len = -1
        while len(work) != prev_len:
            prev_len = len(work)
            for fc in fe_s:
                vc = work[fc].value_counts()
                work = work[work[fc].isin(vc[vc > 1].index)]
    work = work.reset_index(drop=True)
    n_used = len(work)

    rhs = " + ".join(x_s)
    fml = f"{y_s} ~ {rhs} | {' + '.join(fe_s)}" if fe_s else f"{y_s} ~ {rhs}"
    vcov_arg: Any = {"CRV1": cl_s} if cl_s else "HC1"
    ssc_arg = (
        pf.ssc(k_adj=True, k_fixef="nonnested", G_adj=True)
        if cl_s
        else pf.ssc(k_adj=True, k_fixef="full")
    )

    # Impl A: pyfixest.feols
    fit_a = pf.feols(fml, data=work, vcov=vcov_arg, ssc=ssc_arg)
    assert int(fit_a._N) == n_used, f"Sample mismatch: pyfixest={fit_a._N}, work={n_used}"
    coef_a = {orig: float(fit_a.coef()[col_map[orig]]) for orig in x_cols}
    se_a = {orig: float(fit_a.se()[col_map[orig]]) for orig in x_cols}

    # Impl B: pyhdfe FWL residualization + explicit analytical sandwich
    y_vec = work[y_s].to_numpy(dtype=float).reshape(-1, 1)
    X_mat = work[x_s].to_numpy(dtype=float)
    if fe_s:
        ids_mat = np.column_stack([pd.Categorical(work[fc]).codes for fc in fe_s])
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

    # Count non-nested FE degrees of freedom matching pyfixest ssc(k_fixef="nonnested")
    clusters_count: int | None = None
    if cl_s:
        cl_codes, uniques = pd.factorize(work[cl_s], sort=False)
        G = len(uniques)
        clusters_count = int(G)
        nonnested_fe = [fc for fc in fe_s if not _is_nested(work[fc], work[cl_s])]
        if len(nonnested_fe) == 0:
            k_fe_eff = 1 if fe_s else 0
        elif len(nonnested_fe) == len(fe_s):
            k_fe_eff = sum(int(work[fc].nunique()) for fc in nonnested_fe) - (len(nonnested_fe) - 1)
        else:
            k_fe_eff = sum(int(work[fc].nunique()) for fc in nonnested_fe)
        df_k = k_reg + k_fe_eff
        scores = X_tilde * resid_b[:, None]
        cl_sums = np.zeros((G, k_reg), dtype=float)
        np.add.at(cl_sums, cl_codes, scores)
        meat = cl_sums.T @ cl_sums
        ssc_factor = (G / (G - 1.0)) * ((n_used - 1.0) / (n_used - df_k))
        vcov_b = ssc_factor * (xtx_inv @ meat @ xtx_inv)
    else:
        k_fe_eff = (sum(int(work[fc].nunique()) for fc in fe_s) - max(0, len(fe_s) - 1)) if fe_s else 0
        df_k = k_reg + k_fe_eff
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
        "nobs": int(n_used),
        "clusters": clusters_count,
        "coef": coef_a,
        "se": se_a,
        "impl_a": "pyfixest.feols",
        "impl_b": "pyhdfe_fwl_numpy_crv1" if cl_s else "pyhdfe_fwl_numpy_hc1",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_wls(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    w_col: str,
    *,
    cov_type: str = "nonrobust",
) -> dict[str, Any]:
    """Dual implementation: statsmodels.WLS vs explicit sqrt(w) transformed NumPy QR OLS."""
    sub = df[[y_col, *x_cols, w_col]].dropna().copy()
    y = sub[y_col].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(sub)), sub[x_cols].to_numpy(dtype=float)])
    w = sub[w_col].to_numpy(dtype=float)
    assert np.all(w > 0), "WLS weights must be strictly positive"
    names = ["const", *x_cols]
    n, k = X.shape

    fit_a = sm.WLS(y, X, weights=w).fit(cov_type=cov_type)
    coef_a = {nm: float(fit_a.params[i]) for i, nm in enumerate(names)}
    se_a = {nm: float(fit_a.bse[i]) for i, nm in enumerate(names)}

    sw = np.sqrt(w)
    Xw = X * sw[:, None]
    yw = y * sw
    Q, R = np.linalg.qr(Xw, mode="reduced")
    beta_b = np.linalg.solve(R, Q.T @ yw)
    rw = yw - Xw @ beta_b
    xtwx_inv = np.linalg.inv(R.T @ R)
    if cov_type == "nonrobust":
        s2 = float(np.sum(rw ** 2) / (n - k))
        vcov_b = s2 * xtwx_inv
    elif cov_type == "HC1":
        meat = (Xw * ((n / (n - k)) * (rw ** 2))[:, None]).T @ Xw
        vcov_b = xtwx_inv @ meat @ xtwx_inv
    else:
        raise ValueError(f"Unsupported cov_type: {cov_type}")
    se_b_vec = np.sqrt(np.diag(vcov_b))
    coef_b = {nm: float(beta_b[i]) for i, nm in enumerate(names)}
    se_b = {nm: float(se_b_vec[i]) for i, nm in enumerate(names)}

    all_a = {f"c_{k}": v for k, v in coef_a.items()} | {f"s_{k}": v for k, v in se_a.items()}
    all_b = {f"c_{k}": v for k, v in coef_b.items()} | {f"s_{k}": v for k, v in se_b.items()}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs": int(n),
        "clusters": None,
        "coef": coef_a,
        "se": se_a,
        "impl_a": f"statsmodels.WLS({cov_type})",
        "impl_b": f"numpy_sqrtw_qr_wls({cov_type})",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_probit_ame(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
) -> dict[str, Any]:
    """Dual implementation: statsmodels.Probit.get_margeff vs scipy BFGS MLE + analytic delta-method AME."""
    sub = df[[y_col, *x_cols]].dropna().copy()
    y = sub[y_col].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(sub)), sub[x_cols].to_numpy(dtype=float)])
    n = len(sub)

    fit_a = sm.Probit(y, X).fit(disp=False, maxiter=200)
    mfx_a = fit_a.get_margeff(at="overall", method="dydx")
    ame_a = {c: float(mfx_a.margeff[i]) for i, c in enumerate(x_cols)}
    se_a = {c: float(mfx_a.margeff_se[i]) for i, c in enumerate(x_cols)}

    def nll(b: np.ndarray) -> float:
        xb = X @ b
        lp1 = stats.norm.logcdf(xb)
        lp0 = stats.norm.logsf(xb)
        return float(-np.sum(y * lp1 + (1.0 - y) * lp0))

    def grad(b: np.ndarray) -> np.ndarray:
        xb = X @ b
        phi = stats.norm.pdf(xb)
        Phi = np.clip(stats.norm.cdf(xb), 1e-15, 1.0 - 1e-15)
        r = y * (phi / Phi) - (1.0 - y) * (phi / (1.0 - Phi))
        return -(X.T @ r)

    res = optimize.minimize(nll, np.zeros(X.shape[1]), jac=grad, method="BFGS", options={"gtol": 1e-11})
    b_hat = res.x
    xb = X @ b_hat
    phi = stats.norm.pdf(xb)
    Phi = np.clip(stats.norm.cdf(xb), 1e-15, 1.0 - 1e-15)
    # Observed Hessian of negative log-likelihood
    w1 = phi * (xb * Phi + phi) / (Phi ** 2)
    w0 = phi * (phi - xb * (1.0 - Phi)) / ((1.0 - Phi) ** 2)
    w_h = y * w1 + (1.0 - y) * w0
    H = (X * w_h[:, None]).T @ X
    cov_b = np.linalg.inv(H)

    ame_b: dict[str, float] = {}
    se_b: dict[str, float] = {}
    for i, c in enumerate(x_cols):
        j = i + 1
        ame_b[c] = float(np.mean(phi * b_hat[j]))
        # d(phi(xb)*b_j)/db = -xb*phi(xb)*b_j*X + phi(xb)*e_j
        g_ame = np.mean((-xb * phi * b_hat[j])[:, None] * X, axis=0)
        g_ame[j] += float(np.mean(phi))
        se_b[c] = float(np.sqrt(g_ame @ cov_b @ g_ame))

    all_a = {f"a_{k}": v for k, v in ame_a.items()} | {f"s_{k}": v for k, v in se_a.items()}
    all_b = {f"a_{k}": v for k, v in ame_b.items()} | {f"s_{k}": v for k, v in se_b.items()}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs": int(n),
        "ame": ame_a,
        "se": se_a,
        "impl_a": "statsmodels.Probit.get_margeff",
        "impl_b": "scipy_bfgs_probit_analytic_delta_ame",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def winsorize_series(s: pd.Series, lo_q: float = 0.01, hi_q: float = 0.99) -> pd.Series:
    lo = float(s.quantile(lo_q))
    hi = float(s.quantile(hi_q))
    return s.clip(lower=lo, upper=hi)
