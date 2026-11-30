"""Independent dual-implementation oracle builder for x04-heckman-selection (Heckman Two-Step)."""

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

CASE_ID = "x04-heckman-selection"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
DATA_PATH = REPO_ROOT / "eval/datasets/public-synth/nonlin_frontier/x04_heckman_wage.csv"
SEL_VARS = ["educ", "exper", "female", "children_u6", "nonlabor_inc"]
OUT_VARS = ["educ", "exper", "female"]


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _heckman_twostep_cov(
    W: np.ndarray,
    Z1: np.ndarray,
    resid: np.ndarray,
    imr: np.ndarray,
    zg1: np.ndarray,
    beta_imr: float,
    vcov_gamma: np.ndarray,
) -> np.ndarray:
    """Heckman (1979) / Greene (1981) consistent two-step asymptotic covariance matrix."""
    delta = imr * (imr + zg1)
    sigma2 = float(np.mean(resid**2) + (beta_imr**2) * np.mean(delta))
    rho2 = min((beta_imr**2) / sigma2, 1.0)
    wtw_inv = np.linalg.inv(W.T @ W)
    # W' (I - rho^2 * diag(delta)) W + rho^2 * (W' diag(delta) Z1) V_gamma (Z1' diag(delta) W)
    term1 = W.T @ ((1.0 - rho2 * delta)[:, None] * W)
    wdz = W.T @ (delta[:, None] * Z1)
    term2 = rho2 * (wdz @ vcov_gamma @ wdz.T)
    return sigma2 * (wtw_inv @ (term1 + term2) @ wtw_inv)


def run_impl_a_statsmodels(df: pd.DataFrame) -> dict[str, float]:
    """Implementation A: statsmodels.Probit + statsmodels.OLS with IMR + Greene two-step SE."""
    Z = sm.add_constant(df[SEL_VARS].astype(float))
    s = df["employed"].astype(float)
    probit_fit = sm.Probit(s, Z).fit(disp=False, method="newton", maxiter=200)
    gamma = probit_fit.params.to_numpy(dtype=float)
    vcov_gamma = probit_fit.cov_params().to_numpy(dtype=float)

    zg = Z.to_numpy(dtype=float) @ gamma
    sel = df["employed"] == 1
    zg1 = zg[sel]
    imr = np.exp(norm.logpdf(zg1) - log_ndtr(zg1))

    df_sel = df.loc[sel].copy()
    W = np.column_stack([np.ones(len(df_sel)), df_sel[OUT_VARS].to_numpy(dtype=float), imr])
    y1 = df_sel["log_wage"].to_numpy(dtype=float)
    ols_fit = sm.OLS(y1, W).fit()
    beta = ols_fit.params
    resid = y1 - W @ beta
    Z1 = Z.to_numpy(dtype=float)[sel]
    cov_2step = _heckman_twostep_cov(W, Z1, resid, imr, zg1, float(beta[-1]), vcov_gamma)
    se = np.sqrt(np.diag(cov_2step))

    return {
        "heckman_educ": float(beta[1]),
        "heckman_educ_se": float(se[1]),
        "heckman_exper": float(beta[2]),
        "heckman_exper_se": float(se[2]),
        "heckman_imr_lambda": float(beta[-1]),
        "heckman_imr_lambda_se": float(se[-1]),
    }


def run_impl_b_scipy_numpy(df: pd.DataFrame) -> dict[str, float]:
    """Implementation B: SciPy Probit MLE (Newton-CG) + NumPy lstsq IMR two-step regression."""
    Z = np.column_stack([np.ones(len(df)), df[SEL_VARS].to_numpy(dtype=float)])
    s = df["employed"].to_numpy(dtype=float)

    def nll(g: np.ndarray) -> float:
        eta = Z @ g
        return float(-(s * log_ndtr(eta) + (1.0 - s) * log_ndtr(-eta)).sum())

    def grad(g: np.ndarray) -> np.ndarray:
        eta = Z @ g
        r1 = np.exp(norm.logpdf(eta) - log_ndtr(eta))
        r0 = np.exp(norm.logpdf(eta) - log_ndtr(-eta))
        return -(Z.T @ (s * r1 - (1.0 - s) * r0))

    def hess(g: np.ndarray) -> np.ndarray:
        eta = Z @ g
        r1 = np.exp(norm.logpdf(eta) - log_ndtr(eta))
        r0 = np.exp(norm.logpdf(eta) - log_ndtr(-eta))
        w = s * r1 * (eta + r1) + (1.0 - s) * r0 * (r0 - eta)
        return Z.T @ (w[:, None] * Z)

    fit = minimize(nll, np.zeros(Z.shape[1]), jac=grad, hess=hess, method="Newton-CG", options={"xtol": 1e-13})
    if not fit.success:
        raise RuntimeError(f"SciPy Probit failed: {fit.message}")
    gamma = fit.x
    vcov_gamma = np.linalg.inv(hess(gamma))

    sel = df["employed"].to_numpy() == 1
    Z1 = Z[sel]
    zg1 = Z1 @ gamma
    imr = norm.pdf(zg1) / norm.cdf(zg1)

    X1 = np.column_stack([np.ones(int(sel.sum())), df.loc[sel, OUT_VARS].to_numpy(dtype=float)])
    W = np.column_stack([X1, imr])
    y1 = df.loc[sel, "log_wage"].to_numpy(dtype=float)
    beta = np.linalg.lstsq(W, y1, rcond=None)[0]
    resid = y1 - W @ beta
    cov_2step = _heckman_twostep_cov(W, Z1, resid, imr, zg1, float(beta[-1]), vcov_gamma)
    se = np.sqrt(np.diag(cov_2step))

    return {
        "heckman_educ": float(beta[1]),
        "heckman_educ_se": float(se[1]),
        "heckman_exper": float(beta[2]),
        "heckman_exper_se": float(se[2]),
        "heckman_imr_lambda": float(beta[-1]),
        "heckman_imr_lambda_se": float(se[-1]),
    }


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    impl_a = run_impl_a_statsmodels(df)
    impl_b = run_impl_b_scipy_numpy(df)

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
            "name": "heckman_educ",
            "metric": "heckman_outcome_coef",
            "value": impl_a["heckman_educ"],
            "se": impl_a["heckman_educ_se"],
            "rel_tol": 0.02,
            "abs_tol": 0.003,
            "se_rel_tol": 0.15,
            "se_abs_tol": 0.005,
        },
        {
            "name": "heckman_imr_lambda",
            "metric": "heckman_imr_coef",
            "value": impl_a["heckman_imr_lambda"],
            "se": impl_a["heckman_imr_lambda_se"],
            "rel_tol": 0.02,
            "abs_tol": 0.015,
            "se_rel_tol": 0.15,
            "se_abs_tol": 0.015,
        },
    ]

    # Naive trap: OLS on observed wages only (employed == 1), ignoring selection
    df_sel = df.loc[df["employed"] == 1]
    X_sel = sm.add_constant(df_sel[OUT_VARS].astype(float))
    ols_sel = sm.OLS(df_sel["log_wage"].astype(float), X_sel).fit()
    naive_educ = float(ols_sel.params["educ"])

    t0 = targets[0]
    tol0 = max(t0["abs_tol"], t0["rel_tol"] * abs(t0["value"]))
    naive_traps = [
        {
            "label": "observed_sample_ols_ignoring_selection",
            "metric": "heckman_educ",
            "naive_value": naive_educ,
            "exceeds_tolerance": bool(abs(naive_educ - t0["value"]) > tol0),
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
        "required_diagnostics": ["exclusion_restriction_strength", "imr_significance"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "statsmodels.Probit + statsmodels.OLS with IMR + Greene (1981) two-step SE",
            "impl_b": "scipy.optimize.minimize(Newton-CG) Probit MLE + NumPy lstsq IMR two-step + Greene SE",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": CASE_ID,
        "dataset": {
            "path": str(DATA_PATH.relative_to(REPO_ROOT)),
            "sha256": sha256_file(DATA_PATH),
            "nobs_total": int(len(df)),
            "nobs_selected": int(len(df_sel)),
        },
        "impl_a": impl_a,
        "impl_b": impl_b,
        "diffs": diffs,
        "naive_traps": naive_traps,
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK max_abs={max_abs:.2e} max_rel={max_rel:.2e} educ={impl_a['heckman_educ']:.4f} naive_ols={naive_educ:.4f} imr={impl_a['heckman_imr_lambda']:.4f}")


if __name__ == "__main__":
    main()
