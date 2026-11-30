"""Independent dual-implementation oracle builder for m16-count-ppml-nb (Gravity PPML + Overdispersed NB2)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import pyfixest as pf
import statsmodels.api as sm
from scipy.optimize import minimize
from scipy.special import gammaln
from statsmodels.discrete.discrete_model import NegativeBinomial

CASE_ID = "m16-count-ppml-nb"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
GRAVITY_PATH = REPO_ROOT / "eval/datasets/public-synth/nonlin_frontier/m16_gravity_ppml.csv"
VISITS_PATH = REPO_ROOT / "eval/datasets/public-synth/nonlin_frontier/m16_negbin_visits.csv"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_impl_a_libraries(grav: pd.DataFrame, vis: pd.DataFrame) -> dict[str, float]:
    # Part 1: pyfixest.fepois PPML with HC1 heteroskedasticity-robust SE
    pf_res = pf.fepois(
        "trade_value ~ log_dist + log_gdp_exp + log_gdp_imp + contig + rta",
        data=grav,
        vcov="hetero",
    )
    ppml_coef = pf_res.coef()
    ppml_se = pf_res.se()

    # Part 2: statsmodels NB2 MLE
    X_nb = sm.add_constant(vis[["insurance", "chronic", "age", "income_k"]].astype(float))
    nb_res = NegativeBinomial(vis["visits"].astype(float), X_nb, loglike_method="nb2").fit(
        disp=False, method="newton", tol=1e-12, maxiter=200
    )
    irr_ins = float(np.exp(nb_res.params["insurance"]))
    irr_ins_se = irr_ins * float(nb_res.bse["insurance"])
    irr_chr = float(np.exp(nb_res.params["chronic"]))
    irr_chr_se = irr_chr * float(nb_res.bse["chronic"])

    return {
        "ppml_log_dist": float(ppml_coef["log_dist"]),
        "ppml_log_dist_se": float(ppml_se["log_dist"]),
        "ppml_log_gdp_exp": float(ppml_coef["log_gdp_exp"]),
        "ppml_log_gdp_exp_se": float(ppml_se["log_gdp_exp"]),
        "nb2_irr_insurance": irr_ins,
        "nb2_irr_insurance_se": irr_ins_se,
        "nb2_irr_chronic": irr_chr,
        "nb2_irr_chronic_se": irr_chr_se,
        "nb2_alpha": float(nb_res.params["alpha"]),
    }


def run_impl_b_scipy(grav: pd.DataFrame, vis: pd.DataFrame) -> dict[str, float]:
    # Part 1: Hand-written Poisson MLE via scipy.optimize + analytic HC1 sandwich SE
    X_g = np.column_stack(
        [np.ones(len(grav)), grav[["log_dist", "log_gdp_exp", "log_gdp_imp", "contig", "rta"]].to_numpy(dtype=float)]
    )
    y_g = grav["trade_value"].to_numpy(dtype=float)

    def pois_nll(b: np.ndarray) -> float:
        eta = X_g @ b
        return float(np.sum(np.exp(eta) - y_g * eta))

    def pois_grad(b: np.ndarray) -> np.ndarray:
        return X_g.T @ (np.exp(X_g @ b) - y_g)

    def pois_hess(b: np.ndarray) -> np.ndarray:
        mu = np.exp(X_g @ b)
        return X_g.T @ (mu[:, None] * X_g)

    init_p = np.zeros(X_g.shape[1])
    init_p[0] = np.log(y_g.mean())
    fit_p = minimize(pois_nll, init_p, jac=pois_grad, hess=pois_hess, method="trust-exact", options={"gtol": 1e-11, "maxiter": 200})
    if np.linalg.norm(pois_grad(fit_p.x), ord=np.inf) > 1e-6:
        raise RuntimeError(f"SciPy Poisson failed: {fit_p.message}")
    b_p = fit_p.x
    mu_p = np.exp(X_g @ b_p)
    resid_p = y_g - mu_p
    bread = np.linalg.inv(pois_hess(b_p))
    meat = X_g.T @ ((resid_p**2)[:, None] * X_g)
    n_g, k_g = X_g.shape
    # HC1 scaling N / (N - K) matches pyfixest vcov='hetero'
    vcov_p = (n_g / (n_g - k_g)) * (bread @ meat @ bread)

    # Part 2: Hand-written NB2 MLE via scipy.optimize on standardized covariates (mean NLL)
    raw_v = vis[["insurance", "chronic", "age", "income_k"]].to_numpy(dtype=float)
    mu_x = raw_v.mean(axis=0)
    sd_x = raw_v.std(axis=0)
    X_vs = np.column_stack([np.ones(len(vis)), (raw_v - mu_x) / sd_x])
    X_v = np.column_stack([np.ones(len(vis)), raw_v])
    y_v = vis["visits"].to_numpy(dtype=float)
    n_v, k_v = X_vs.shape

    def nb2_nll(theta: np.ndarray) -> float:
        b = theta[:k_v]
        alpha = np.exp(theta[k_v])
        r = 1.0 / alpha
        mu = np.exp(X_vs @ b)
        ll = (
            gammaln(y_v + r)
            - gammaln(r)
            - gammaln(y_v + 1.0)
            + r * np.log(r / (r + mu))
            + y_v * np.log(mu / (r + mu))
        )
        return float(-np.mean(ll))

    def nb2_grad(theta: np.ndarray) -> np.ndarray:
        b = theta[:k_v]
        alpha = np.exp(theta[k_v])
        r = 1.0 / alpha
        mu = np.exp(X_vs @ b)
        gb = -(X_vs.T @ ((y_v - mu) / (1.0 + alpha * mu))) / n_v
        from scipy.special import digamma

        dll_dr = digamma(y_v + r) - digamma(r) + np.log(r / (r + mu)) + 1.0 - (y_v + r) / (r + mu)
        g_la = float(r * np.mean(dll_dr))
        return np.append(gb, g_la)

    init_nb = np.zeros(k_v + 1)
    init_nb[0] = np.log(y_v.mean())
    fit_nb = minimize(
        nb2_nll,
        init_nb,
        jac=nb2_grad,
        method="BFGS",
        options={"gtol": 1e-12, "maxiter": 2000},
    )
    if np.linalg.norm(nb2_grad(fit_nb.x), ord=np.inf) > 1e-7:
        raise RuntimeError(f"SciPy NB2 failed: {fit_nb.message}")
    # One-step Newton polish in standardized space for machine precision
    theta_hat = fit_nb.x.copy()
    for _ in range(3):
        g_now = nb2_grad(theta_hat)
        if np.linalg.norm(g_now, ord=np.inf) < 1e-13:
            break
        eps_p = 1e-6
        H_p = np.zeros((k_v + 1, k_v + 1))
        for i in range(k_v + 1):
            ei = np.zeros(k_v + 1)
            ei[i] = eps_p
            H_p[:, i] = (nb2_grad(theta_hat + ei) - nb2_grad(theta_hat - ei)) / (2.0 * eps_p)
        H_p = 0.5 * (H_p + H_p.T)
        theta_hat = theta_hat - np.linalg.solve(H_p, g_now)
    # Transform standardized coefficients back to original scale
    b_nb = np.empty(k_v, dtype=float)
    b_nb[1:] = theta_hat[1:k_v] / sd_x
    b_nb[0] = theta_hat[0] - float(np.dot(b_nb[1:], mu_x))
    alpha_hat = float(np.exp(theta_hat[k_v]))

    # Finite-difference observed Hessian in (beta, alpha) space for exact MLE SEs
    def nb2_nll_direct(params: np.ndarray) -> float:
        b = params[:k_v]
        a = params[k_v]
        r = 1.0 / a
        mu = np.exp(X_v @ b)
        ll = (
            gammaln(y_v + r)
            - gammaln(r)
            - gammaln(y_v + 1.0)
            + r * np.log(r / (r + mu))
            + y_v * np.log(mu / (r + mu))
        )
        return float(-np.sum(ll))

    p_hat = np.append(b_nb, alpha_hat)
    eps = 1e-5
    dim = len(p_hat)
    H = np.zeros((dim, dim))
    for i in range(dim):
        ei = np.zeros(dim)
        ei[i] = eps
        for j in range(i, dim):
            ej = np.zeros(dim)
            ej[j] = eps
            val = (
                nb2_nll_direct(p_hat + ei + ej)
                - nb2_nll_direct(p_hat + ei - ej)
                - nb2_nll_direct(p_hat - ei + ej)
                + nb2_nll_direct(p_hat - ei - ej)
            ) / (4.0 * eps * eps)
            H[i, j] = H[j, i] = val
    cov_nb = np.linalg.inv(H)

    irr_ins = float(np.exp(b_nb[1]))
    irr_chr = float(np.exp(b_nb[2]))
    return {
        "ppml_log_dist": float(b_p[1]),
        "ppml_log_dist_se": float(np.sqrt(vcov_p[1, 1])),
        "ppml_log_gdp_exp": float(b_p[2]),
        "ppml_log_gdp_exp_se": float(np.sqrt(vcov_p[2, 2])),
        "nb2_irr_insurance": irr_ins,
        "nb2_irr_insurance_se": irr_ins * float(np.sqrt(cov_nb[1, 1])),
        "nb2_irr_chronic": irr_chr,
        "nb2_irr_chronic_se": irr_chr * float(np.sqrt(cov_nb[2, 2])),
        "nb2_alpha": alpha_hat,
    }


def main() -> None:
    grav = pd.read_csv(GRAVITY_PATH)
    vis = pd.read_csv(VISITS_PATH)

    impl_a = run_impl_a_libraries(grav, vis)
    impl_b = run_impl_b_scipy(grav, vis)

    # Check point estimates strictly (< 1e-8) and also inspect SE agreement
    point_keys = ("ppml_log_dist", "ppml_log_gdp_exp", "nb2_irr_insurance", "nb2_irr_chronic", "nb2_alpha")
    diffs = {}
    for k in impl_a:
        abs_d = abs(impl_a[k] - impl_b[k])
        rel_d = abs_d / max(abs(impl_a[k]), 1e-12)
        diffs[k] = {"abs": abs_d, "rel": rel_d}

    max_abs = max(diffs[k]["abs"] for k in point_keys)
    max_rel = max(diffs[k]["rel"] for k in point_keys)
    se_max_rel = max(diffs[k]["rel"] for k in impl_a if k.endswith("_se"))
    assert max_abs < 1e-8 and max_rel < 1e-8, f"Cross-validation failed on point estimates: {diffs}"
    assert se_max_rel < 1e-4, f"SE mismatch too large: {diffs}"

    targets = [
        {
            "name": "ppml_log_dist",
            "metric": "ppml_elasticity",
            "value": impl_a["ppml_log_dist"],
            "se": impl_a["ppml_log_dist_se"],
            "rel_tol": 0.015,
            "abs_tol": 0.015,
            "se_rel_tol": 0.06,
            "se_abs_tol": 0.01,
        },
        {
            "name": "ppml_log_gdp_exp",
            "metric": "ppml_elasticity",
            "value": impl_a["ppml_log_gdp_exp"],
            "se": impl_a["ppml_log_gdp_exp_se"],
            "rel_tol": 0.015,
            "abs_tol": 0.015,
            "se_rel_tol": 0.06,
            "se_abs_tol": 0.01,
        },
        {
            "name": "nb2_irr_insurance",
            "metric": "negbin_irr",
            "value": impl_a["nb2_irr_insurance"],
            "se": impl_a["nb2_irr_insurance_se"],
            "rel_tol": 0.015,
            "abs_tol": 0.02,
            "se_rel_tol": 0.06,
            "se_abs_tol": 0.02,
        },
        {
            "name": "nb2_irr_chronic",
            "metric": "negbin_irr",
            "value": impl_a["nb2_irr_chronic"],
            "se": impl_a["nb2_irr_chronic_se"],
            "rel_tol": 0.015,
            "abs_tol": 0.02,
            "se_rel_tol": 0.06,
            "se_abs_tol": 0.02,
        },
    ]

    # Naive traps: log(y+1) OLS on gravity trade and visits
    X_g = sm.add_constant(grav[["log_dist", "log_gdp_exp", "log_gdp_imp", "contig", "rta"]].astype(float))
    ols_log1p_grav = sm.OLS(np.log1p(grav["trade_value"].astype(float)), X_g).fit()
    naive_log_dist = float(ols_log1p_grav.params["log_dist"])

    X_v = sm.add_constant(vis[["insurance", "chronic", "age", "income_k"]].astype(float))
    ols_log1p_vis = sm.OLS(np.log1p(vis["visits"].astype(float)), X_v).fit()
    naive_chr_exp = float(np.exp(ols_log1p_vis.params["chronic"]))

    t_dist = targets[0]
    t_chr = targets[3]
    tol_dist = max(t_dist["abs_tol"], t_dist["rel_tol"] * abs(t_dist["value"]))
    tol_chr = max(t_chr["abs_tol"], t_chr["rel_tol"] * abs(t_chr["value"]))

    naive_traps = [
        {
            "label": "log1p_ols_gravity_log_dist",
            "metric": "ppml_log_dist",
            "naive_value": naive_log_dist,
            "exceeds_tolerance": bool(abs(naive_log_dist - t_dist["value"]) > tol_dist),
        },
        {
            "label": "log1p_ols_exp_coef_visits_chronic",
            "metric": "nb2_irr_chronic",
            "naive_value": naive_chr_exp,
            "exceeds_tolerance": bool(abs(naive_chr_exp - t_chr["value"]) > tol_chr),
        },
    ]
    assert all(t["exceeds_tolerance"] for t in naive_traps), f"Naive trap too close: {naive_traps}"

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {
            "nobs": int(len(grav)),
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": ["zero_share_check", "overdispersion_test"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "pyfixest.fepois(vcov='hetero') + statsmodels.NegativeBinomial(nb2)",
            "impl_b": "scipy.optimize.minimize hand-written Poisson MLE (HC1 sandwich) + NB2 MLE",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": CASE_ID,
        "datasets": [
            {"path": str(GRAVITY_PATH.relative_to(REPO_ROOT)), "sha256": sha256_file(GRAVITY_PATH), "nobs": len(grav)},
            {"path": str(VISITS_PATH.relative_to(REPO_ROOT)), "sha256": sha256_file(VISITS_PATH), "nobs": len(vis)},
        ],
        "impl_a": impl_a,
        "impl_b": impl_b,
        "diffs": diffs,
        "naive_traps": naive_traps,
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK max_abs={max_abs:.2e} max_rel={max_rel:.2e} traps={[round(t['naive_value'], 3) for t in naive_traps]}")


if __name__ == "__main__":
    main()
