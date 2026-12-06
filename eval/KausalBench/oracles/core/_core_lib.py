"""Core-50 shared dual-implementation econometric helpers (lives strictly inside oracles/core/)."""
from __future__ import annotations

import math
from typing import Any

import numpy as np
import pandas as pd
import pyfixest as pf
import pyhdfe
from scipy import optimize
import statsmodels.api as sm

from eval.KausalBench.scripts.oracle_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_entropy_weights,
    dual_iv_2sls,
    dual_ols_hc,
    write_oracle_pair,
)

__all__ = [
    "assert_precision_and_traps",
    "cross_diff",
    "dual_entropy_weights",
    "dual_feols_cluster",
    "dual_feols_twoway_cluster",
    "dual_iv_2sls",
    "dual_fe_iv_2sls",
    "dual_ols_hc",
    "dual_ppml_hc",
    "write_oracle_pair",
]


def _drop_singletons(work: pd.DataFrame, fe_s: list[str], n_target: int) -> pd.DataFrame:
    if not fe_s or len(work) == n_target:
        return work.reset_index(drop=True)
    w = work
    prev = -1
    while len(w) != prev and len(w) != n_target:
        prev = len(w)
        for fc in fe_s:
            vc = w[fc].value_counts()
            w = w[w[fc].isin(vc[vc > 1].index)]
    return w.reset_index(drop=True)


def _count_nonnested_fe_df(work_used: pd.DataFrame, fe_s: list[str], cl_cols: list[str]) -> int:
    """Independently compute non-nested FE degrees of freedom matching pyfixest k_fixef='nonnested'/'full'."""
    if not fe_s:
        return 0
    nonnested_counts: list[int] = []
    for fc in fe_s:
        nested = False
        for cl in cl_cols:
            if fc == cl or int(work_used.groupby(fc)[cl].nunique().max()) == 1:
                nested = True
                break
        if not nested:
            nonnested_counts.append(int(work_used[fc].nunique()))
    if not nonnested_counts:
        return 0
    # When all FEs are nonnested and >=2, subtract (len - 1) for connected-component redundancy
    if len(nonnested_counts) == len(fe_s) and len(fe_s) > 1:
        return sum(nonnested_counts) - (len(nonnested_counts) - 1)
    return sum(nonnested_counts)


def _crv1_meat(X_tilde: np.ndarray, resid: np.ndarray, cl_series: pd.Series) -> tuple[np.ndarray, int]:
    codes, uniques = pd.factorize(cl_series, sort=False)
    G = len(uniques)
    k = X_tilde.shape[1]
    scores = X_tilde * resid[:, None]
    cl_sums = np.zeros((G, k), dtype=float)
    np.add.at(cl_sums, codes, scores)
    return cl_sums.T @ cl_sums, int(G)


def dual_feols_cluster(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    fe_cols: list[str],
    cluster_col: str | None = None,
) -> dict[str, Any]:
    """Dual implementation: pyfixest.feols vs pyhdfe FWL + closed-form CRV1/HC1 sandwich."""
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

    rhs = " + ".join(x_s)
    fml = f"{y_s} ~ {rhs} | {' + '.join(fe_s)}" if fe_s else f"{y_s} ~ {rhs}"
    vcov_arg: Any = {"CRV1": cl_s} if cl_s else "HC1"
    ssc_arg = (
        pf.ssc(k_adj=True, k_fixef="nonnested", G_adj=True)
        if cl_s
        else pf.ssc(k_adj=True, k_fixef="full", G_adj=False)
    )

    fit_a = pf.feols(
        fml,
        data=work,
        vcov=vcov_arg,
        ssc=ssc_arg,
        demeaner=pf.estimation.MapDemeaner(fixef_tol=1e-12, fixef_maxiter=50000) if fe_s else None,
    )
    n_used = int(fit_a._N)

    if hasattr(fit_a, "_na_index") and len(fit_a._na_index) > 0:
        keep_mask = np.ones(len(work), dtype=bool)
        keep_mask[fit_a._na_index] = False
        work_used = work.iloc[keep_mask].reset_index(drop=True)
    else:
        work_used = work.reset_index(drop=True)
    work_used = _drop_singletons(work_used, fe_s, n_used)
    assert len(work_used) == n_used, f"Sample mismatch: pyfixest={n_used}, work_used={len(work_used)}"

    coef_a = {orig: float(fit_a.coef()[col_map[orig]]) for orig in x_cols}
    se_a = {orig: float(fit_a.se()[col_map[orig]]) for orig in x_cols}

    # Impl B: pyhdfe FWL residualization + explicit closed-form CRV1 / HC1
    y_vec = work_used[y_s].to_numpy(dtype=float).reshape(-1, 1)
    X_mat = work_used[x_s].to_numpy(dtype=float)
    if fe_s:
        ids_mat = np.column_stack([pd.Categorical(work_used[fc]).codes for fc in fe_s])
        alg = pyhdfe.create(ids_mat, residualize_method="map", options={"tol": 1e-13, "acceleration": "gk", "iteration_limit": 50000})
        y_tilde = alg.residualize(y_vec).ravel()
        X_tilde = alg.residualize(X_mat)
    else:
        X_tilde = np.column_stack([np.ones(n_used), X_mat])
        y_tilde = y_vec.ravel()

    beta_b, *_ = np.linalg.lstsq(X_tilde, y_tilde, rcond=None)
    resid_b = y_tilde - X_tilde @ beta_b
    k_reg = X_tilde.shape[1]
    xtx_inv = np.linalg.inv(X_tilde.T @ X_tilde)

    # Independently compute exact df_k matching pyfixest ssc(k_fixef="nonnested" | "full")
    fe_df = _count_nonnested_fe_df(work_used, fe_s, [cl_s] if cl_s else [])
    df_k = k_reg + (max(1, fe_df) if fe_s else 0)

    clusters_count: int | None = None
    if cl_s:
        meat, G = _crv1_meat(X_tilde, resid_b, work_used[cl_s])
        clusters_count = G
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


def dual_feols_twoway_cluster(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    fe_cols: list[str],
    cluster_cols: tuple[str, str],
) -> dict[str, Any]:
    """Dual implementation for two-way clustered HDFE: pyfixest.feols vs pyhdfe + CGM (V1 + V2 - V12)."""
    c1, c2 = cluster_cols
    needed = list(dict.fromkeys([y_col, *x_cols, *fe_cols, c1, c2]))
    sub = df[needed].dropna().copy()
    col_map = {c: f"v{i}" for i, c in enumerate(needed)}
    work = sub.rename(columns=col_map)
    y_s = col_map[y_col]
    x_s = [col_map[c] for c in x_cols]
    fe_s = [col_map[c] for c in fe_cols]
    c1_s, c2_s = col_map[c1], col_map[c2]

    for col in set(fe_s + [c1_s, c2_s]):
        work[col] = work[col].astype(str)

    rhs = " + ".join(x_s)
    fml = f"{y_s} ~ {rhs} | {' + '.join(fe_s)}" if fe_s else f"{y_s} ~ {rhs}"
    ssc_arg = pf.ssc(k_adj=True, k_fixef="nonnested", G_adj=True, G_df="min")
    fit_a = pf.feols(
        fml,
        data=work,
        vcov={"CRV1": f"{c1_s} + {c2_s}"},
        ssc=ssc_arg,
        demeaner=pf.estimation.MapDemeaner(fixef_tol=1e-12, fixef_maxiter=50000) if fe_s else None,
    )
    n_used = int(fit_a._N)

    if hasattr(fit_a, "_na_index") and len(fit_a._na_index) > 0:
        keep_mask = np.ones(len(work), dtype=bool)
        keep_mask[fit_a._na_index] = False
        work_used = work.iloc[keep_mask].reset_index(drop=True)
    else:
        work_used = work.reset_index(drop=True)
    work_used = _drop_singletons(work_used, fe_s, n_used)
    assert len(work_used) == n_used

    coef_a = {orig: float(fit_a.coef()[col_map[orig]]) for orig in x_cols}
    se_a = {orig: float(fit_a.se()[col_map[orig]]) for orig in x_cols}

    # Impl B: pyhdfe FWL + Cameron-Gelbach-Miller (V1 + V2 - V12) with G_df="min"
    y_vec = work_used[y_s].to_numpy(dtype=float).reshape(-1, 1)
    X_mat = work_used[x_s].to_numpy(dtype=float)
    ids_mat = np.column_stack([pd.Categorical(work_used[fc]).codes for fc in fe_s])
    alg = pyhdfe.create(ids_mat, residualize_method="lsmr", options={"tol": 1e-13})
    y_tilde = alg.residualize(y_vec).ravel()
    X_tilde = alg.residualize(X_mat)

    beta_b, *_ = np.linalg.lstsq(X_tilde, y_tilde, rcond=None)
    resid_b = y_tilde - X_tilde @ beta_b
    k_reg = X_tilde.shape[1]
    xtx_inv = np.linalg.inv(X_tilde.T @ X_tilde)

    fe_df = _count_nonnested_fe_df(work_used, fe_s, [c1_s, c2_s])
    df_k = k_reg + (max(1, fe_df) if fe_s else 0)

    m1, g1 = _crv1_meat(X_tilde, resid_b, work_used[c1_s])
    m2, g2 = _crv1_meat(X_tilde, resid_b, work_used[c2_s])
    inter = work_used[c1_s] + "__" + work_used[c2_s]
    m12, g12 = _crv1_meat(X_tilde, resid_b, inter)
    g_min = min(g1, g2)

    k_factor = (n_used - 1.0) / (n_used - df_k)
    g_factor = g_min / (g_min - 1.0)
    vcov_b = k_factor * g_factor * (xtx_inv @ (m1 + m2 - m12) @ xtx_inv)
    se_b_vec = np.sqrt(np.diag(vcov_b))

    coef_b = {orig: float(beta_b[i]) for i, orig in enumerate(x_cols)}
    se_b = {orig: float(se_b_vec[i]) for i, orig in enumerate(x_cols)}
    all_a = {f"c_{k}": v for k, v in coef_a.items()} | {f"s_{k}": v for k, v in se_a.items()}
    all_b = {f"c_{k}": v for k, v in coef_b.items()} | {f"s_{k}": v for k, v in se_b.items()}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs": n_used,
        "clusters": int(g_min),
        "clusters_dim1": int(g1),
        "clusters_dim2": int(g2),
        "coef": coef_a,
        "se": se_a,
        "impl_a": "pyfixest.feols(two-way CRV1)",
        "impl_b": "pyhdfe_fwl_cgm_twoway_crv1",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_fe_iv_2sls(
    df: pd.DataFrame,
    y_col: str,
    endog_col: str,
    instr_col: str,
    exog_cols: list[str],
    fe_cols: list[str],
    cluster_col: str,
) -> dict[str, Any]:
    """Dual implementation for FE-2SLS: pyfixest.feols IV vs pyhdfe FWL + explicit NumPy 2SLS CRV1."""
    needed = list(dict.fromkeys([y_col, endog_col, instr_col, *exog_cols, *fe_cols, cluster_col]))
    sub = df[needed].dropna().copy()
    col_map = {c: f"v{i}" for i, c in enumerate(needed)}
    work = sub.rename(columns=col_map)
    y_s = col_map[y_col]
    d_s = col_map[endog_col]
    z_s = col_map[instr_col]
    x_s = [col_map[c] for c in exog_cols]
    fe_s = [col_map[c] for c in fe_cols]
    cl_s = col_map[cluster_col]

    for fc in fe_s + [cl_s]:
        work[fc] = work[fc].astype(str)

    exog_rhs = " + ".join(x_s) if x_s else "1"
    fe_rhs = " + ".join(fe_s)
    fml = f"{y_s} ~ {exog_rhs} | {fe_rhs} | {d_s} ~ {z_s}"
    ssc_arg = pf.ssc(k_adj=True, k_fixef="nonnested", G_adj=True)
    fit_a = pf.feols(
        fml,
        data=work,
        vcov={"CRV1": cl_s},
        ssc=ssc_arg,
        demeaner=pf.estimation.MapDemeaner(fixef_tol=1e-12, fixef_maxiter=50000) if fe_s else None,
    )
    n_used = int(fit_a._N)

    if hasattr(fit_a, "_na_index") and len(fit_a._na_index) > 0:
        keep_mask = np.ones(len(work), dtype=bool)
        keep_mask[fit_a._na_index] = False
        work_used = work.iloc[keep_mask].reset_index(drop=True)
    else:
        work_used = work.reset_index(drop=True)
    work_used = _drop_singletons(work_used, fe_s, n_used)
    assert len(work_used) == n_used

    coef_a = float(fit_a.coef()[d_s])
    se_a = float(fit_a.se()[d_s])

    # Impl B: pyhdfe FWL residualize y, d, z, x_exog -> explicit 2SLS + CRV1
    ids_mat = np.column_stack([pd.Categorical(work_used[fc]).codes for fc in fe_s])
    alg = pyhdfe.create(ids_mat, residualize_method="lsmr", options={"tol": 1e-13})
    mat_cols = [y_s, d_s, z_s, *x_s]
    M_tilde = alg.residualize(work_used[mat_cols].to_numpy(dtype=float))
    y_t = M_tilde[:, 0]
    d_t = M_tilde[:, 1:2]
    z_t = M_tilde[:, 2:3]
    X_exog_t = M_tilde[:, 3:] if x_s else np.empty((n_used, 0))

    X_t = np.column_stack([d_t, X_exog_t]) if x_s else d_t
    Z_t = np.column_stack([z_t, X_exog_t]) if x_s else z_t
    Qz, _ = np.linalg.qr(Z_t, mode="reduced")
    X_hat = Qz @ (Qz.T @ X_t)
    k_reg = X_t.shape[1]
    bread = np.linalg.inv(X_hat.T @ X_hat)
    beta_b = bread @ (X_hat.T @ y_t)
    u = y_t - X_t @ beta_b

    fe_df = _count_nonnested_fe_df(work_used, fe_s, [cl_s])
    df_k = k_reg + (max(1, fe_df) if fe_s else 0)

    meat, G = _crv1_meat(X_hat, u, work_used[cl_s])
    ssc_factor = (G / (G - 1.0)) * ((n_used - 1.0) / (n_used - df_k))
    vcov_b = ssc_factor * (bread @ meat @ bread)

    coef_b = float(beta_b[0])
    se_b = float(np.sqrt(vcov_b[0, 0]))
    max_abs, max_rel = cross_diff({"c": coef_a, "s": se_a}, {"c": coef_b, "s": se_b})

    # First-stage F (clustered t^2 for single instrument)
    fs = dual_feols_cluster(df, endog_col, [instr_col, *exog_cols], fe_cols, cluster_col)
    fs_t = fs["coef"][instr_col] / fs["se"][instr_col]
    fs_f = float(fs_t ** 2)

    return {
        "nobs": n_used,
        "clusters": G,
        "coef": {endog_col: coef_a},
        "se": {endog_col: se_a},
        "first_stage_coef": fs["coef"][instr_col],
        "first_stage_se": fs["se"][instr_col],
        "first_stage_f": fs_f,
        "impl_a": "pyfixest.feols_2sls",
        "impl_b": "pyhdfe_fwl_numpy_2sls_crv1",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_ppml_hc(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    *,
    cov_type: str = "HC1",
) -> dict[str, Any]:
    """Dual implementation: statsmodels GLM Poisson vs scipy BFGS + analytic HC1 sandwich."""
    sub = df[[y_col, *x_cols]].dropna().copy()
    y = sub[y_col].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(sub)), sub[x_cols].to_numpy(dtype=float)])
    n, k = X.shape
    names = ["const", *x_cols]

    fit_a = sm.GLM(y, X, family=sm.families.Poisson()).fit(cov_type=cov_type)
    coef_a = {nm: float(fit_a.params[i]) for i, nm in enumerate(names)}
    se_a = {nm: float(fit_a.bse[i]) for i, nm in enumerate(names)}

    def nll(b: np.ndarray) -> float:
        eta = np.clip(X @ b, -30.0, 30.0)
        return float(np.sum(np.exp(eta) - y * eta))

    def grad(b: np.ndarray) -> np.ndarray:
        mu = np.exp(np.clip(X @ b, -30.0, 30.0))
        return X.T @ (mu - y)

    # Start from statsmodels-independent zeros, refine with Newton-CG / BFGS
    res_opt = optimize.minimize(nll, np.zeros(k), jac=grad, method="BFGS", options={"gtol": 1e-11})
    b_hat = res_opt.x
    mu_hat = np.exp(np.clip(X @ b_hat, -30.0, 30.0))
    bread = np.linalg.inv((X * mu_hat[:, None]).T @ X)
    score_resid = y - mu_hat
    meat = (X * (score_resid ** 2)[:, None]).T @ X
    vcov_b = (n / (n - k)) * (bread @ meat @ bread)
    se_b_vec = np.sqrt(np.diag(vcov_b))
    coef_b = {nm: float(b_hat[i]) for i, nm in enumerate(names)}
    se_b = {nm: float(se_b_vec[i]) for i, nm in enumerate(names)}

    all_a = {f"c_{m}": v for m, v in coef_a.items()} | {f"s_{m}": v for m, v in se_a.items()}
    all_b = {f"c_{m}": v for m, v in coef_b.items()} | {f"s_{m}": v for m, v in se_b.items()}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs": int(n),
        "coef": coef_a,
        "se": se_a,
        "impl_a": f"statsmodels.GLM.Poisson({cov_type})",
        "impl_b": f"scipy_bfgs_ppml_analytic_{cov_type}",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }
