"""Independent dual-implementation oracle builder for m14-psm-ra-aipw (NSW PSM RA & AIPW ATE)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import statsmodels.api as sm
from scipy.optimize import minimize
from scipy.special import expit

CASE_ID = "m14-psm-ra-aipw"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
DATA_PATH = REPO_ROOT / "eval/datasets/public-classic/nsw_dw_analysis.csv"
COVARIATES = ["age", "age_squared", "education", "black", "hispanic", "nodegree"]


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_impl_a_statsmodels(frame: pd.DataFrame) -> dict[str, float]:
    X_ps = sm.add_constant(frame[COVARIATES].astype(float))
    t = frame["treat"].astype(float)
    y = frame["re78"].astype(float)

    ps_fit = sm.Logit(t, X_ps).fit(disp=False, method="newton", maxiter=200)
    e = ps_fit.predict(X_ps).to_numpy(dtype=float)

    # PSM regression adjustment: OLS of re78 on [1, treat, propensity_score] (HC1 SE)
    X_ra = pd.DataFrame({"const": 1.0, "treat": t.to_numpy(), "ps": e})
    ra_fit = sm.OLS(y.to_numpy(), X_ra).fit(cov_type="HC1")
    ra_ate = float(ra_fit.params["treat"])
    ra_se = float(ra_fit.bse["treat"])

    # AIPW: separate linear outcome models by treatment arm + augmentation term
    t_mask = t.to_numpy() == 1.0
    c_mask = t.to_numpy() == 0.0
    X_out = X_ps.to_numpy(dtype=float)
    fit_1 = sm.OLS(y.to_numpy()[t_mask], X_out[t_mask]).fit()
    fit_0 = sm.OLS(y.to_numpy()[c_mask], X_out[c_mask]).fit()
    m1 = X_out @ fit_1.params
    m0 = X_out @ fit_0.params
    t_arr = t.to_numpy()
    y_arr = y.to_numpy()
    psi = m1 - m0 + (t_arr / e) * (y_arr - m1) - ((1.0 - t_arr) / (1.0 - e)) * (y_arr - m0)
    aipw_ate = float(np.mean(psi))
    aipw_se = float(np.sqrt(np.var(psi, ddof=1) / len(psi)))
    return {
        "ra_ate": ra_ate,
        "ra_ate_se": ra_se,
        "aipw_ate": aipw_ate,
        "aipw_ate_se": aipw_se,
    }


def run_impl_b_scipy_numpy(frame: pd.DataFrame) -> dict[str, float]:
    t = frame["treat"].to_numpy(dtype=float)
    y = frame["re78"].to_numpy(dtype=float)
    raw = frame[COVARIATES].to_numpy(dtype=float)
    n = len(y)

    std_x = (raw - raw.mean(axis=0)) / raw.std(axis=0)
    design = np.column_stack([np.ones(n), std_x])

    def nll(beta: np.ndarray) -> float:
        eta = design @ beta
        return float(np.logaddexp(0.0, eta).sum() - t @ eta)

    def grad(beta: np.ndarray) -> np.ndarray:
        return design.T @ (expit(design @ beta) - t)

    def hess(beta: np.ndarray) -> np.ndarray:
        p = expit(design @ beta)
        w = p * (1.0 - p)
        return design.T @ (w[:, None] * design)

    fit = minimize(
        nll,
        np.zeros(design.shape[1]),
        jac=grad,
        hess=hess,
        method="trust-ncg",
        options={"gtol": 1e-12, "maxiter": 200},
    )
    if np.linalg.norm(grad(fit.x), ord=np.inf) > 1e-8:
        raise RuntimeError(f"SciPy Logit did not converge: {fit.message}")
    e = expit(design @ fit.x)

    # Analytic OLS + HC1 SE for RA
    X_ra = np.column_stack([np.ones(n), t, e])
    beta_ra = np.linalg.lstsq(X_ra, y, rcond=None)[0]
    resid_ra = y - X_ra @ beta_ra
    xtx_inv = np.linalg.inv(X_ra.T @ X_ra)
    k_ra = X_ra.shape[1]
    meat = X_ra.T @ ((resid_ra**2)[:, None] * X_ra)
    vcov_hc1 = (n / (n - k_ra)) * (xtx_inv @ meat @ xtx_inv)
    ra_ate = float(beta_ra[1])
    ra_se = float(np.sqrt(vcov_hc1[1, 1]))

    # Analytic NumPy AIPW
    X_out = np.column_stack([np.ones(n), raw])
    t_mask = t == 1.0
    c_mask = t == 0.0
    b1 = np.linalg.lstsq(X_out[t_mask], y[t_mask], rcond=None)[0]
    b0 = np.linalg.lstsq(X_out[c_mask], y[c_mask], rcond=None)[0]
    m1 = X_out @ b1
    m0 = X_out @ b0
    psi = m1 - m0 + (t / e) * (y - m1) - ((1.0 - t) / (1.0 - e)) * (y - m0)
    aipw_ate = float(psi.mean())
    aipw_se = float(np.sqrt(np.var(psi, ddof=1) / n))
    return {
        "ra_ate": ra_ate,
        "ra_ate_se": ra_se,
        "aipw_ate": aipw_ate,
        "aipw_ate_se": aipw_se,
        "propensity_scores": e,
    }


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    nobs = int(len(df))

    impl_a = run_impl_a_statsmodels(df)
    impl_b_full = run_impl_b_scipy_numpy(df)
    e = impl_b_full.pop("propensity_scores")
    impl_b = impl_b_full

    diffs = {}
    for k in ("ra_ate", "ra_ate_se", "aipw_ate", "aipw_ate_se"):
        abs_d = abs(impl_a[k] - impl_b[k])
        rel_d = abs_d / max(abs(impl_a[k]), 1e-12)
        diffs[k] = {"abs": abs_d, "rel": rel_d}

    max_abs = max(d["abs"] for d in diffs.values())
    max_rel = max(d["rel"] for d in diffs.values())
    assert max_abs < 1e-8 and max_rel < 1e-8, f"Cross-validation failed: {diffs}"

    targets = [
        {
            "name": "ra_ate",
            "metric": "psm_regression_adjustment_ate",
            "value": impl_a["ra_ate"],
            "se": impl_a["ra_ate_se"],
            "rel_tol": 0.015,
            "abs_tol": 20.0,
            "se_rel_tol": 0.08,
            "se_abs_tol": 40.0,
        },
        {
            "name": "aipw_ate",
            "metric": "psm_aipw_ate",
            "value": impl_a["aipw_ate"],
            "se": impl_a["aipw_ate_se"],
            "rel_tol": 0.015,
            "abs_tol": 20.0,
            "se_rel_tol": 0.08,
            "se_abs_tol": 40.0,
        },
    ]

    # Naive traps: wrong sqrt(IPW) WLS and unadjusted raw mean difference
    t_arr = df["treat"].to_numpy(dtype=float)
    y_arr = df["re78"].to_numpy(dtype=float)
    ipw_w = np.where(t_arr == 1.0, 1.0 / e, 1.0 / (1.0 - e))
    wrong_sqrt_wls = float(
        sm.WLS(y_arr, np.column_stack([np.ones(nobs), t_arr]), weights=np.sqrt(ipw_w)).fit().params[1]
    )
    raw_diff = float(y_arr[t_arr == 1.0].mean() - y_arr[t_arr == 0.0].mean())

    t_ra = targets[0]
    t_aipw = targets[1]
    tol_ra = max(t_ra["abs_tol"], t_ra["rel_tol"] * abs(t_ra["value"]))
    tol_aipw = max(t_aipw["abs_tol"], t_aipw["rel_tol"] * abs(t_aipw["value"]))

    naive_traps = [
        {
            "label": "wrong_sqrt_ipw_weighted_wls_vs_aipw",
            "metric": "aipw_ate",
            "naive_value": wrong_sqrt_wls,
            "exceeds_tolerance": bool(abs(wrong_sqrt_wls - t_aipw["value"]) > tol_aipw),
        },
        {
            "label": "raw_unadjusted_mean_diff_vs_ra",
            "metric": "ra_ate",
            "naive_value": raw_diff,
            "exceeds_tolerance": bool(abs(raw_diff - t_ra["value"]) > tol_ra),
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
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": ["common_support", "balance_smd"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "statsmodels.Logit + statsmodels.OLS (RA HC1 + separate arm models AIPW)",
            "impl_b": "scipy.optimize.minimize(L-BFGS-B) Logit + independent NumPy analytic lstsq RA & AIPW",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": CASE_ID,
        "dataset": {"path": str(DATA_PATH.relative_to(REPO_ROOT)), "sha256": sha256_file(DATA_PATH)},
        "covariates": COVARIATES,
        "impl_a": impl_a,
        "impl_b": impl_b,
        "diffs": diffs,
        "naive_traps": naive_traps,
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK max_abs={max_abs:.2e} max_rel={max_rel:.2e} sqrt_wls={wrong_sqrt_wls:.2f}")


if __name__ == "__main__":
    main()
