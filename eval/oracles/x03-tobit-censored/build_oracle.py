"""Independent dual-implementation oracle builder for x03-tobit-censored (Left-censored Tobit MLE)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import statsmodels.api as sm
from scipy.optimize import minimize
from scipy.special import log_ndtr
from scipy.stats import norm

CASE_ID = "x03-tobit-censored"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
DATA_PATH = REPO_ROOT / "eval/datasets/public-synth/nonlin_frontier/x03_tobit_rd.csv"
FEATURES = ["subsidy", "log_assets", "patent_stock", "export_share"]


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _mills_neg(z: np.ndarray) -> np.ndarray:
    """Compute phi(z) / Phi(-z) = phi(-z) / Phi(-z) stably."""
    return np.exp(norm.logpdf(z) - log_ndtr(-z))


def _tobit_observed_hessian_beta_sigma(X: np.ndarray, y: np.ndarray, beta: np.ndarray, sigma: float) -> np.ndarray:
    """Exact analytic negative Hessian of Tobit log-likelihood w.r.t. (beta, sigma)."""
    k = X.shape[1]
    pos = y > 0.0
    cen = ~pos
    X1, y1 = X[pos], y[pos]
    X0 = X[cen]

    u1 = (y1 - X1 @ beta) / sigma
    z0 = (X0 @ beta) / sigma
    lam = _mills_neg(z0)  # phi(z0) / Phi(-z0)
    # d(lam)/dz0 = lam * (lam - z0)
    dlam = lam * (lam - z0)

    # Second derivatives of -ll:
    # Uncensored: -ll_1 = log(sigma) + 0.5*u1^2
    # Censored:   -ll_0 = -log Phi(-z0)
    inv_s2 = 1.0 / (sigma**2)
    H_bb = inv_s2 * (X1.T @ X1 + X0.T @ (dlam[:, None] * X0))
    # d^2(-ll)/dbeta dsigma
    g_bs_1 = (2.0 / (sigma**2)) * (X1.T @ u1)
    g_bs_0 = (-1.0 / (sigma**2)) * (X0.T @ (lam + z0 * dlam))
    H_bs = g_bs_1 + g_bs_0
    # d^2(-ll)/dsigma^2
    h_ss_1 = np.sum((-1.0 + 3.0 * (u1**2)) * inv_s2)
    h_ss_0 = np.sum((2.0 * z0 * lam + (z0**2) * dlam) * inv_s2)
    H_ss = float(h_ss_1 + h_ss_0)

    H = np.zeros((k + 1, k + 1))
    H[:k, :k] = H_bb
    H[:k, k] = H_bs
    H[k, :k] = H_bs
    H[k, k] = H_ss
    return H


def run_impl_a_bfgs(X: np.ndarray, y: np.ndarray) -> dict[str, float]:
    """Implementation A: BFGS in (beta, log_sigma) parameterization + analytic Hessian SE."""
    k = X.shape[1]
    pos = y > 0.0
    cen = ~pos
    X1, y1 = X[pos], y[pos]
    X0 = X[cen]
    n1 = int(pos.sum())

    n_total = len(y)

    def nll(theta: np.ndarray) -> float:
        b = theta[:k]
        ls = theta[k]
        s = np.exp(ls)
        u1 = (y1 - X1 @ b) / s
        z0 = (X0 @ b) / s
        ll1 = -n1 * (ls + 0.5 * np.log(2.0 * np.pi)) - 0.5 * np.sum(u1**2)
        ll0 = float(np.sum(log_ndtr(-z0)))
        return float(-(ll1 + ll0) / n_total)

    def grad(theta: np.ndarray) -> np.ndarray:
        b = theta[:k]
        ls = theta[k]
        s = np.exp(ls)
        u1 = (y1 - X1 @ b) / s
        z0 = (X0 @ b) / s
        lam = _mills_neg(z0)
        gb = -(X1.T @ u1) / s + (X0.T @ lam) / s
        gls = float(n1 - np.sum(u1**2) - np.sum(z0 * lam))
        return np.append(gb, gls) / n_total

    init_b = np.linalg.lstsq(X, y, rcond=None)[0]
    init_s = np.std(y - X @ init_b)
    fit = minimize(nll, np.append(init_b, np.log(init_s)), jac=grad, method="BFGS", options={"gtol": 1e-11, "maxiter": 1000})
    if np.linalg.norm(grad(fit.x), ord=np.inf) > 1e-8:
        raise RuntimeError(f"Tobit BFGS failed: {fit.message}")
    beta = fit.x[:k]
    sigma = float(np.exp(fit.x[k]))
    cov = np.linalg.inv(_tobit_observed_hessian_beta_sigma(X, y, beta, sigma))
    se = np.sqrt(np.diag(cov))

    return {
        "tobit_subsidy": float(beta[1]),
        "tobit_subsidy_se": float(se[1]),
        "tobit_log_assets": float(beta[2]),
        "tobit_log_assets_se": float(se[2]),
        "tobit_sigma": sigma,
        "tobit_sigma_se": float(se[k]),
    }


def run_impl_b_olsen_newton(X: np.ndarray, y: np.ndarray) -> dict[str, float]:
    """Implementation B: Olsen (1978) globally concave (gamma=beta/sigma, h=1/sigma) Newton-CG MLE."""
    k = X.shape[1]
    pos = y > 0.0
    cen = ~pos
    X1, y1 = X[pos], y[pos]
    X0 = X[cen]
    n1 = int(pos.sum())

    def nll(psi: np.ndarray) -> float:
        g = psi[:k]
        h = psi[k]
        if h <= 1e-12:
            return 1e12
        r1 = h * y1 - X1 @ g
        z0 = X0 @ g
        ll1 = n1 * np.log(h) - 0.5 * n1 * np.log(2.0 * np.pi) - 0.5 * np.sum(r1**2)
        ll0 = float(np.sum(log_ndtr(-z0)))
        return float(-(ll1 + ll0))

    def grad(psi: np.ndarray) -> np.ndarray:
        g = psi[:k]
        h = psi[k]
        r1 = h * y1 - X1 @ g
        z0 = X0 @ g
        lam = _mills_neg(z0)
        gg = -(X1.T @ r1) + (X0.T @ lam)
        gh = float(-n1 / h + np.sum(y1 * r1))
        return np.append(gg, gh)

    def hess(psi: np.ndarray) -> np.ndarray:
        g = psi[:k]
        h = psi[k]
        z0 = X0 @ g
        lam = _mills_neg(z0)
        dlam = lam * (lam - z0)
        H = np.zeros((k + 1, k + 1))
        H[:k, :k] = X1.T @ X1 + X0.T @ (dlam[:, None] * X0)
        H_gh = -(X1.T @ y1)
        H[:k, k] = H_gh
        H[k, :k] = H_gh
        H[k, k] = float(n1 / (h**2) + np.sum(y1**2))
        return H

    init_b = np.linalg.lstsq(X, y, rcond=None)[0]
    init_h = 1.0 / np.std(y - X @ init_b)
    fit = minimize(
        nll,
        np.append(init_b * init_h, init_h),
        jac=grad,
        hess=hess,
        method="trust-ncg",
        options={"gtol": 1e-12, "maxiter": 500},
    )
    if np.linalg.norm(grad(fit.x), ord=np.inf) > 1e-8:
        raise RuntimeError(f"Tobit Olsen trust-ncg failed: {fit.message}")

    g_hat = fit.x[:k]
    h_hat = float(fit.x[k])
    beta = g_hat / h_hat
    sigma = 1.0 / h_hat

    # Delta method from Olsen (gamma, h) covariance to (beta = gamma/h, sigma = 1/h)
    cov_olsen = np.linalg.inv(hess(fit.x))
    J = np.zeros((k + 1, k + 1))
    J[:k, :k] = np.eye(k) / h_hat
    J[:k, k] = -g_hat / (h_hat**2)
    J[k, k] = -1.0 / (h_hat**2)
    cov_bs = J @ cov_olsen @ J.T
    se = np.sqrt(np.diag(cov_bs))

    return {
        "tobit_subsidy": float(beta[1]),
        "tobit_subsidy_se": float(se[1]),
        "tobit_log_assets": float(beta[2]),
        "tobit_log_assets_se": float(se[2]),
        "tobit_sigma": sigma,
        "tobit_sigma_se": float(se[k]),
    }


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    X = np.column_stack([np.ones(len(df)), df[FEATURES].to_numpy(dtype=float)])
    y = df["rd_spend"].to_numpy(dtype=float)

    impl_a = run_impl_a_bfgs(X, y)
    impl_b = run_impl_b_olsen_newton(X, y)

    diffs = {}
    for k in impl_a:
        abs_d = abs(impl_a[k] - impl_b[k])
        rel_d = abs_d / max(abs(impl_a[k]), 1e-12)
        diffs[k] = {"abs": abs_d, "rel": rel_d}

    max_abs = max(d["abs"] for d in diffs.values())
    max_rel = max(d["rel"] for d in diffs.values())
    assert max_abs < 1e-8 and max_rel < 1e-8, f"Cross-validation failed: {diffs}"

    targets = [
        {
            "name": "tobit_subsidy",
            "metric": "tobit_latent_coef",
            "value": impl_a["tobit_subsidy"],
            "se": impl_a["tobit_subsidy_se"],
            "rel_tol": 0.015,
            "abs_tol": 0.03,
            "se_rel_tol": 0.06,
            "se_abs_tol": 0.02,
        },
        {
            "name": "tobit_log_assets",
            "metric": "tobit_latent_coef",
            "value": impl_a["tobit_log_assets"],
            "se": impl_a["tobit_log_assets_se"],
            "rel_tol": 0.015,
            "abs_tol": 0.02,
            "se_rel_tol": 0.06,
            "se_abs_tol": 0.02,
        },
        {
            "name": "tobit_sigma",
            "metric": "tobit_scale_sigma",
            "value": impl_a["tobit_sigma"],
            "se": impl_a["tobit_sigma_se"],
            "rel_tol": 0.015,
            "abs_tol": 0.03,
            "se_rel_tol": 0.06,
            "se_abs_tol": 0.02,
        },
    ]

    # Naive traps: full-sample OLS and truncated OLS (rd_spend > 0)
    ols_full = sm.OLS(y, X).fit()
    pos = y > 0.0
    ols_trunc = sm.OLS(y[pos], X[pos]).fit()
    naive_full = float(ols_full.params[1])
    naive_trunc = float(ols_trunc.params[1])

    t0 = targets[0]
    tol0 = max(t0["abs_tol"], t0["rel_tol"] * abs(t0["value"]))
    naive_traps = [
        {
            "label": "full_sample_ols_ignoring_left_censoring",
            "metric": "tobit_subsidy",
            "naive_value": naive_full,
            "exceeds_tolerance": bool(abs(naive_full - t0["value"]) > tol0),
        },
        {
            "label": "truncated_positive_only_ols",
            "metric": "tobit_subsidy",
            "naive_value": naive_trunc,
            "exceeds_tolerance": bool(abs(naive_trunc - t0["value"]) > tol0),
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
            "nobs": int(len(df)),
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": ["censoring_share_check", "latent_vs_observed_scale"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "scipy.optimize.minimize(BFGS) in (beta, log_sigma) + analytic observed Hessian",
            "impl_b": "scipy.optimize.minimize(Newton-CG) in Olsen (1978) globally concave (gamma, 1/sigma) + delta-method Hessian",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": CASE_ID,
        "dataset": {
            "path": str(DATA_PATH.relative_to(REPO_ROOT)),
            "sha256": sha256_file(DATA_PATH),
            "left_censored_share": float(np.mean(y == 0.0)),
        },
        "impl_a": impl_a,
        "impl_b": impl_b,
        "diffs": diffs,
        "naive_traps": naive_traps,
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK max_abs={max_abs:.2e} max_rel={max_rel:.2e} full_ols={naive_full:.3f} trunc_ols={naive_trunc:.3f}")


if __name__ == "__main__":
    main()
