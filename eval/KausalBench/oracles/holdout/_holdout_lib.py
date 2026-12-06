"""Dual-implementation econometric oracle helpers strictly scoped to holdout/."""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pyfixest as pf
import pyhdfe
from scipy import optimize, stats
import statsmodels.api as sm

from eval.KausalBench.scripts.oracle_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_iv_2sls,
    dual_ols_hc,
    write_oracle_pair,
)

__all__ = [
    "assert_precision_and_traps",
    "cross_diff",
    "dual_feols_cluster",
    "dual_heckman_twostep",
    "dual_iv_2sls",
    "dual_ols_hac",
    "dual_ols_hc",
    "dual_ppml_cluster",
    "dual_tobit_left0",
    "write_oracle_pair",
]


def _drop_fe_singletons(df: pd.DataFrame, fe_cols: list[str]) -> pd.DataFrame:
    if not fe_cols:
        return df.reset_index(drop=True)
    work = df.copy()
    prev = -1
    while len(work) != prev:
        prev = len(work)
        for fc in fe_cols:
            vc = work[fc].value_counts()
            work = work[work[fc].isin(vc[vc > 1].index)]
    return work.reset_index(drop=True)


def dual_feols_cluster(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    fe_cols: list[str],
    cluster_col: str | None = None,
) -> dict[str, Any]:
    """Dual implementation: pyfixest.feols (0.70+) vs independent pyhdfe FWL + closed-form CRV1/HC1."""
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

    # Impl A: pyfixest.feols (LSMR demeaner vs Impl B's pyhdfe MAP)
    fit_a = pf.feols(
        fml,
        data=work,
        vcov=vcov_arg,
        ssc=ssc_arg,
        demeaner=pf.LsmrDemeaner(fixef_atol=1e-12, fixef_btol=1e-12),
    )
    n_used = int(fit_a._N)
    coef_a = {orig: float(fit_a.coef()[col_map[orig]]) for orig in x_cols}
    se_a = {orig: float(fit_a.se()[col_map[orig]]) for orig in x_cols}

    # Impl B: Independent pyhdfe FWL residualization + closed-form CRV1/HC1
    work_used = _drop_fe_singletons(work, fe_s)
    assert len(work_used) == n_used, f"Sample mismatch: pyfixest={n_used}, independent={len(work_used)}"

    y_vec = work_used[y_s].to_numpy(dtype=float).reshape(-1, 1)
    X_mat = work_used[x_s].to_numpy(dtype=float)
    if fe_s:
        ids_mat = np.column_stack([pd.Categorical(work_used[fc]).codes for fc in fe_s])
        alg = pyhdfe.create(ids_mat, residualize_method="map", options={"tol": 1e-13})
        y_s_norm = float(np.std(y_vec)) or 1.0
        x_s_norm = np.array([float(np.std(X_mat[:, j])) or 1.0 for j in range(X_mat.shape[1])], dtype=float)
        y_tilde = alg.residualize(y_vec / y_s_norm).ravel() * y_s_norm
        X_tilde = alg.residualize(X_mat / x_s_norm[None, :]) * x_s_norm[None, :]
    else:
        X_tilde = np.column_stack([np.ones(n_used), X_mat])
        y_tilde = y_vec.ravel()

    beta_b, *_ = np.linalg.lstsq(X_tilde, y_tilde, rcond=None)
    resid_b = y_tilde - X_tilde @ beta_b
    k_reg = X_tilde.shape[1]
    xtx_inv = np.linalg.inv(X_tilde.T @ X_tilde)

    # Compute k_fixef independently from FE structure (matching fixest/pyfixest k_fixef='nonnested' or 'full')
    if fe_s:
        if cl_s:
            # Check which FE columns are nested within cluster_col
            nonnested_levels = []
            for fc in fe_s:
                if fc == cl_s:
                    continue
                max_cl_per_fe = int(work_used.groupby(fc)[cl_s].nunique().max())
                if max_cl_per_fe > 1:
                    nonnested_levels.append(int(work_used[fc].nunique()))
            if not nonnested_levels:
                k_fe_eff = 0
            else:
                k_fe_eff = nonnested_levels[0] + sum(lvl - 1 for lvl in nonnested_levels[1:])
            df_k = k_reg + k_fe_eff
        else:
            levels = [int(work_used[fc].nunique()) for fc in fe_s]
            k_fe_eff = levels[0] + sum(lvl - 1 for lvl in levels[1:])
            df_k = k_reg + k_fe_eff
    else:
        df_k = k_reg

    clusters_count: int | None = None
    if cl_s:
        cl_codes, uniques = pd.factorize(work_used[cl_s], sort=False)
        G = len(uniques)
        clusters_count = int(G)
        scores = X_tilde * resid_b[:, None]
        cl_sums = np.zeros((G, k_reg), dtype=float)
        np.add.at(cl_sums, cl_codes, scores)
        meat = cl_sums.T @ cl_sums
        ssc_factor = (G / (G - 1.0)) * ((n_used - 1.0) / (n_used - df_k))
        vcov_b = ssc_factor * (xtx_inv @ meat @ xtx_inv)
    else:
        meat = (X_tilde * (resid_b**2)[:, None]).T @ X_tilde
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
        "vcov": vcov_b,
        "impl_a": "pyfixest.feols",
        "impl_b": "pyhdfe_fwl_numpy_crv1" if cl_s else "pyhdfe_fwl_numpy_hc1",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_ppml_cluster(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    fe_cols: list[str] | None = None,
    cluster_col: str | None = None,
) -> dict[str, Any]:
    """Dual implementation: statsmodels GLM(Poisson) vs scipy Newton/BFGS Poisson MLE + sandwich SE."""
    fe_cols = fe_cols or []
    needed = list(dict.fromkeys([y_col, *x_cols, *fe_cols] + ([cluster_col] if cluster_col else [])))
    sub = df[needed].dropna().copy().reset_index(drop=True)
    y = sub[y_col].to_numpy(dtype=float)
    if np.any(y < 0):
        raise ValueError("PPML requires non-negative dependent variable")

    # Build design matrix (intercept + x_cols + FE dummies if any)
    parts = [pd.DataFrame({"const": np.ones(len(sub))}), sub[x_cols].astype(float).reset_index(drop=True)]
    for fc in fe_cols:
        dum = pd.get_dummies(sub[fc].astype(str), prefix=fc, drop_first=True, dtype=float).reset_index(drop=True)
        parts.append(dum)
    X_df = pd.concat(parts, axis=1)
    X = X_df.to_numpy(dtype=float)
    n, k = X.shape

    # Impl A: statsmodels GLM Poisson with HC1 or cluster cov
    if cluster_col:
        fit_a = sm.GLM(y, X, family=sm.families.Poisson()).fit(
            cov_type="cluster",
            cov_kwds={"groups": sub[cluster_col].astype(str), "use_correction": True},
            maxiter=200,
            tol=1e-12,
        )
    else:
        fit_a = sm.GLM(y, X, family=sm.families.Poisson()).fit(cov_type="HC0", maxiter=200, tol=1e-12)

    coef_a = {c: float(fit_a.params[1 + i]) for i, c in enumerate(x_cols)}
    se_a = {c: float(fit_a.bse[1 + i]) for i, c in enumerate(x_cols)}

    # Impl B: Explicit Newton-Raphson IRLS Poisson MLE + analytic sandwich
    beta = np.zeros(k, dtype=float)
    beta[0] = math.log(max(float(np.mean(y)), 1e-6))
    for _ in range(100):
        eta = np.clip(X @ beta, -25.0, 25.0)
        mu = np.exp(eta)
        grad = X.T @ (y - mu)
        H = (X * mu[:, None]).T @ X
        step = np.linalg.solve(H, grad)
        beta = beta + step
        if float(np.max(np.abs(step))) < 1e-12:
            break

    eta = np.clip(X @ beta, -25.0, 25.0)
    mu = np.exp(eta)
    resid = y - mu
    bread = np.linalg.inv((X * mu[:, None]).T @ X)

    clusters_count: int | None = None
    if cluster_col:
        codes, uniques = pd.factorize(sub[cluster_col].astype(str), sort=False)
        G = len(uniques)
        clusters_count = int(G)
        scores = X * resid[:, None]
        cl_sums = np.zeros((G, k), dtype=float)
        np.add.at(cl_sums, codes, scores)
        meat = cl_sums.T @ cl_sums
        # statsmodels GLM cluster use_correction=True uses (G/(G-1)) * ((n-1)/(n-k))
        scale = (G / (G - 1.0)) * ((n - 1.0) / (n - k))
        vcov_b = scale * (bread @ meat @ bread)
    else:
        scores = X * resid[:, None]
        meat = scores.T @ scores
        vcov_b = bread @ meat @ bread

    se_b_vec = np.sqrt(np.diag(vcov_b))
    coef_b = {c: float(beta[1 + i]) for i, c in enumerate(x_cols)}
    se_b = {c: float(se_b_vec[1 + i]) for i, c in enumerate(x_cols)}

    all_a = {f"c_{c}": v for c, v in coef_a.items()} | {f"s_{c}": v for c, v in se_a.items()}
    all_b = {f"c_{c}": v for c, v in coef_b.items()} | {f"s_{c}": v for c, v in se_b.items()}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs": int(n),
        "clusters": clusters_count,
        "coef": coef_a,
        "se": se_a,
        "impl_a": "statsmodels.GLM(Poisson)",
        "impl_b": "numpy_newton_irls_poisson_sandwich",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_tobit_left0(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
) -> dict[str, Any]:
    """Dual implementation of left-censored Tobit (y >= 0):
    Impl A: Olsen (1978) globally concave reparameterization via exact analytical Newton-Raphson.
    Impl B: Direct (beta, log_sigma) MLE on standardized coordinates via scipy L-BFGS-B + FD Hessian.
    """
    sub = df[[y_col, *x_cols]].dropna().copy()
    y_raw = sub[y_col].to_numpy(dtype=float)
    X_raw = np.column_stack([np.ones(len(sub)), sub[x_cols].to_numpy(dtype=float)])
    n, k = X_raw.shape
    unc = y_raw > 0.0
    cen = ~unc
    n_cen = int(np.sum(cen))

    # Scale y and X (excluding intercept) for rock-solid numerical conditioning
    y_scale = float(np.std(y_raw))
    if y_scale <= 0.0:
        y_scale = 1.0
    x_scales = np.ones(k, dtype=float)
    for j in range(1, k):
        s = float(np.std(X_raw[:, j]))
        x_scales[j] = s if s > 0.0 else 1.0

    y = y_raw / y_scale
    X = X_raw / x_scales[None, :]

    # OLS warm start on scaled coordinates
    b0, *_ = np.linalg.lstsq(X, y, rcond=None)
    s0 = max(float(np.std(y - X @ b0)), 0.1)

    # Impl A: Olsen (1978) globally concave parameterization: h = 1/sigma, gamma = beta/sigma
    # Solved via damped analytical Newton-Raphson using exact gradient & Hessian
    theta = np.append(b0 / s0, 1.0 / s0)
    for _ in range(100):
        gamma = theta[:k]
        h = float(theta[k])
        xg = X @ gamma
        r_u = h * y[unc] - xg[unc]
        z_c = -xg[cen]
        mills_c = np.exp(stats.norm.logpdf(z_c) - stats.norm.logcdf(z_c))
        g_gamma = -(X[unc].T @ r_u) + (X[cen].T @ mills_c)
        g_h = -(np.sum(unc) / h - np.sum(r_u * y[unc]))
        grad = np.append(g_gamma, g_h)

        w_c = mills_c * (mills_c + z_c)
        H_gg = (X[unc].T @ X[unc]) + (X[cen] * w_c[:, None]).T @ X[cen]
        H_gh = -(X[unc].T @ y[unc])
        H_hh = float(np.sum(unc) / (h**2) + np.sum(y[unc] ** 2))
        H_olsen = np.zeros((k + 1, k + 1), dtype=float)
        H_olsen[:k, :k] = H_gg
        H_olsen[:k, k] = H_gh
        H_olsen[k, :k] = H_gh
        H_olsen[k, k] = H_hh

        step = np.linalg.solve(H_olsen, grad)
        # Backtracking to ensure h > 0
        alpha = 1.0
        while theta[k] - alpha * step[k] <= 1e-6:
            alpha *= 0.5
        theta = theta - alpha * step
        if float(np.max(np.abs(alpha * step))) < 1e-13:
            break

    gamma_a = theta[:k]
    h_a = float(theta[k])
    # Recompute exact Hessian at converged theta
    xg = X @ gamma_a
    z_c = -xg[cen]
    mills_c = np.exp(stats.norm.logpdf(z_c) - stats.norm.logcdf(z_c))
    w_c = mills_c * (mills_c + z_c)
    H_olsen = np.zeros((k + 1, k + 1), dtype=float)
    H_olsen[:k, :k] = (X[unc].T @ X[unc]) + (X[cen] * w_c[:, None]).T @ X[cen]
    H_olsen[:k, k] = -(X[unc].T @ y[unc])
    H_olsen[k, :k] = H_olsen[:k, k]
    H_olsen[k, k] = float(np.sum(unc) / (h_a**2) + np.sum(y[unc] ** 2))
    cov_olsen = np.linalg.inv(H_olsen)

    # Transform back to original (beta_raw, sigma_raw)
    beta_a_scaled = gamma_a / h_a
    sigma_a_scaled = 1.0 / h_a
    J = np.zeros((k + 1, k + 1), dtype=float)
    J[:k, :k] = np.eye(k) / h_a
    J[:k, k] = -gamma_a / (h_a**2)
    J[k, k] = -1.0 / (h_a**2)
    cov_a_scaled = J @ cov_olsen @ J.T

    scale_back = np.append(y_scale / x_scales, y_scale)
    beta_a = beta_a_scaled * scale_back[:k]
    sigma_a = float(sigma_a_scaled * scale_back[k])
    se_a_vec = np.sqrt(np.diag(cov_a_scaled)) * scale_back

    # Impl B: Direct (beta, log_sigma) parameterization via L-BFGS-B + central-diff Hessian on scaled coords
    def direct_nll(params: np.ndarray) -> float:
        b = params[:k]
        ls = params[k]
        sig = math.exp(ls)
        xb = X @ b
        r_u = (y[unc] - xb[unc]) / sig
        ll_u = np.sum(-ls - 0.5 * r_u**2 - 0.5 * math.log(2.0 * math.pi))
        z_c = -xb[cen] / sig
        ll_c = np.sum(stats.norm.logcdf(z_c))
        return float(-(ll_u + ll_c))

    def direct_grad(params: np.ndarray) -> np.ndarray:
        b = params[:k]
        ls = params[k]
        sig = math.exp(ls)
        xb = X @ b
        r_u = (y[unc] - xb[unc]) / sig
        z_c = -xb[cen] / sig
        mills_c = np.exp(stats.norm.logpdf(z_c) - stats.norm.logcdf(z_c))
        g_b = -(X[unc].T @ (r_u / sig)) + (X[cen].T @ (mills_c / sig))
        g_ls = float(np.sum(unc) - np.sum(r_u**2) + np.sum(mills_c * z_c))
        return np.append(g_b, g_ls)

    init_b = np.append(b0, math.log(s0))
    root_b = optimize.root(direct_grad, init_b, method="hybr", tol=1e-13)
    assert root_b.success, f"Tobit Impl B failed: {root_b.message}"
    x_b = root_b.x
    beta_b_scaled = x_b[:k]
    sigma_b_scaled = math.exp(float(x_b[k]))

    eps = 1e-4
    H_dir = np.zeros((k + 1, k + 1), dtype=float)
    for j in range(k + 1):
        e = np.zeros(k + 1)
        e[j] = eps
        H_dir[:, j] = (
            8.0 * (direct_grad(x_b + e) - direct_grad(x_b - e))
            - (direct_grad(x_b + 2.0 * e) - direct_grad(x_b - 2.0 * e))
        ) / (12.0 * eps)
    H_dir = 0.5 * (H_dir + H_dir.T)
    cov_dir = np.linalg.inv(H_dir)
    J_b = np.eye(k + 1)
    J_b[k, k] = sigma_b_scaled
    cov_b_scaled = J_b @ cov_dir @ J_b.T

    beta_b = beta_b_scaled * scale_back[:k]
    sigma_b = float(sigma_b_scaled * scale_back[k])
    se_b_vec = np.sqrt(np.diag(cov_b_scaled)) * scale_back

    names = ["const", *x_cols]
    coef_a = {nm: float(beta_a[i]) for i, nm in enumerate(names)}
    se_a = {nm: float(se_a_vec[i]) for i, nm in enumerate(names)}
    coef_b = {nm: float(beta_b[i]) for i, nm in enumerate(names)}
    se_b = {nm: float(se_b_vec[i]) for i, nm in enumerate(names)}

    all_a = {f"c_{nm}": coef_a[nm] for nm in names} | {f"s_{nm}": se_a[nm] for nm in names} | {"sigma": sigma_a}
    all_b = {f"c_{nm}": coef_b[nm] for nm in names} | {f"s_{nm}": se_b[nm] for nm in names} | {"sigma": sigma_b}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs": int(n),
        "n_left_censored": n_cen,
        "censored_share": float(n_cen / n),
        "sigma": float(sigma_a),
        "coef": coef_a,
        "se": se_a,
        "impl_a": "olsen_reparam_newton_raphson_tobit",
        "impl_b": "direct_logsigma_lbfgsb_fd_hessian_tobit",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_ols_hac(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    *,
    maxlags: int = 4,
) -> dict[str, Any]:
    """Dual implementation: statsmodels OLS(HAC, Bartlett) vs NumPy QR + explicit Newey-West HAC."""
    sub = df[[y_col, *x_cols]].dropna().reset_index(drop=True)
    y = sub[y_col].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(sub)), sub[x_cols].to_numpy(dtype=float)])
    names = ["const", *x_cols]
    n, k = X.shape

    fit_a = sm.OLS(y, X).fit(cov_type="HAC", cov_kwds={"maxlags": maxlags, "use_correction": True})
    coef_a = {nm: float(fit_a.params[i]) for i, nm in enumerate(names)}
    se_a = {nm: float(fit_a.bse[i]) for i, nm in enumerate(names)}

    Q, R = np.linalg.qr(X, mode="reduced")
    beta = np.linalg.solve(R, Q.T @ y)
    u = y - X @ beta
    S = X * u[:, None]
    omega = S.T @ S
    for lag in range(1, maxlags + 1):
        w = 1.0 - lag / (maxlags + 1.0)
        gamma_l = S[lag:].T @ S[:-lag]
        omega = omega + w * (gamma_l + gamma_l.T)
    bread = np.linalg.inv(R.T @ R)
    vcov_b = (n / (n - k)) * (bread @ omega @ bread)
    se_b_vec = np.sqrt(np.diag(vcov_b))

    coef_b = {nm: float(beta[i]) for i, nm in enumerate(names)}
    se_b = {nm: float(se_b_vec[i]) for i, nm in enumerate(names)}

    all_a = {f"c_{nm}": coef_a[nm] for nm in names} | {f"s_{nm}": se_a[nm] for nm in names}
    all_b = {f"c_{nm}": coef_b[nm] for nm in names} | {f"s_{nm}": se_b[nm] for nm in names}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs": int(n),
        "coef": coef_a,
        "se": se_a,
        "impl_a": f"statsmodels.OLS(HAC,maxlags={maxlags})",
        "impl_b": f"numpy_qr_bartlett_newey_west(L={maxlags})",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def dual_heckman_twostep(
    df: pd.DataFrame,
    select_col: str,
    y_col: str,
    x_cols: list[str],
    z_cols: list[str],
) -> dict[str, Any]:
    """Dual implementation of Heckman 2-step selection model (Probit + IMR + OLS HC1):
    Impl A: statsmodels Probit + statsmodels OLS(HC1).
    Impl B: scipy BFGS Probit MLE + NumPy QR OLS(HC1).
    """
    sel_cols = list(dict.fromkeys([select_col, *z_cols]))
    sub_sel = df[sel_cols].dropna().reset_index(drop=True)
    s_vec = sub_sel[select_col].to_numpy(dtype=float)
    Z = np.column_stack([np.ones(len(sub_sel)), sub_sel[z_cols].to_numpy(dtype=float)])

    # Stage 1 Impl A: statsmodels Probit
    probit_a = sm.Probit(s_vec, Z).fit(disp=False, maxiter=200)
    zg_a = Z @ probit_a.params
    imr_a = np.exp(stats.norm.logpdf(zg_a) - stats.norm.logcdf(zg_a))

    # Stage 1 Impl B: standardized scipy Powell-hybrid root-finding on Probit score
    z_scales = np.ones(Z.shape[1], dtype=float)
    for j in range(1, Z.shape[1]):
        s = float(np.std(Z[:, j]))
        z_scales[j] = s if s > 0.0 else 1.0
    Zs = Z / z_scales[None, :]

    def probit_grad(g: np.ndarray) -> np.ndarray:
        zg = np.clip(Zs @ g, -30.0, 30.0)
        lp1 = stats.norm.logcdf(zg)
        lp0 = stats.norm.logcdf(-zg)
        lam1 = np.exp(stats.norm.logpdf(zg) - lp1)
        lam0 = -np.exp(stats.norm.logpdf(zg) - lp0)
        return -(Zs.T @ (s_vec * lam1 + (1.0 - s_vec) * lam0))

    res_p = optimize.root(probit_grad, np.zeros(Zs.shape[1]), method="hybr", tol=1e-13)
    assert res_p.success, f"Probit Impl B failed: {res_p.message}"
    zg_b = Zs @ res_p.x
    imr_b = np.exp(stats.norm.logpdf(zg_b) - stats.norm.logcdf(zg_b))

    # Stage 2 on selected sample (select_col == 1 and y_col non-null)
    df_a = df.loc[sub_sel.index].copy()
    df_a["_imr"] = imr_a
    df_a = df_a[(df_a[select_col] == 1) & df_a[y_col].notna()].dropna(subset=[y_col, *x_cols, "_imr"])

    df_b = df.loc[sub_sel.index].copy()
    df_b["_imr"] = imr_b
    df_b = df_b[(df_b[select_col] == 1) & df_b[y_col].notna()].dropna(subset=[y_col, *x_cols, "_imr"])

    stage2_cols = [*x_cols, "_imr"]
    ols_a = dual_ols_hc(df_a, y_col, stage2_cols, cov_type="HC1")

    # Stage 2 Impl B pure NumPy QR HC1 on df_b
    y2 = df_b[y_col].to_numpy(dtype=float)
    X2 = np.column_stack([np.ones(len(df_b)), df_b[stage2_cols].to_numpy(dtype=float)])
    n2, k2 = X2.shape
    Q, R = np.linalg.qr(X2, mode="reduced")
    beta2 = np.linalg.solve(R, Q.T @ y2)
    u2 = y2 - X2 @ beta2
    xtx_inv = np.linalg.inv(R.T @ R)
    vcov2 = (n2 / (n2 - k2)) * (xtx_inv @ ((X2 * (u2**2)[:, None]).T @ X2) @ xtx_inv)
    se2 = np.sqrt(np.diag(vcov2))
    names2 = ["const", *stage2_cols]
    coef_b = {nm: float(beta2[i]) for i, nm in enumerate(names2)}
    se_b = {nm: float(se2[i]) for i, nm in enumerate(names2)}

    all_a = {f"c_{nm}": ols_a["coef"][nm] for nm in names2} | {f"s_{nm}": ols_a["se"][nm] for nm in names2}
    all_b = {f"c_{nm}": coef_b[nm] for nm in names2} | {f"s_{nm}": se_b[nm] for nm in names2}
    max_abs, max_rel = cross_diff(all_a, all_b)
    return {
        "nobs_selection": int(len(sub_sel)),
        "nobs": int(n2),
        "coef": ols_a["coef"],
        "se": ols_a["se"],
        "impl_a": "statsmodels.Probit+OLS(HC1)_heckman_2step",
        "impl_b": "scipy_bfgs_probit+numpy_qr_hc1_heckman_2step",
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }
