"""Independent dual-implementation oracle builder for x05-ordered-logit (5-level Ordered Logit)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import statsmodels.api as sm
from scipy.optimize import minimize
from scipy.special import expit
from statsmodels.miscmodels.ordinal_model import OrderedModel

CASE_ID = "x05-ordered-logit"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
DATA_PATH = REPO_ROOT / "eval/datasets/public-synth/nonlin_frontier/x05_ordered_happiness.csv"
FEATURES = ["log_income", "employed", "health_score", "age"]


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_impl_a_statsmodels(df: pd.DataFrame) -> dict[str, float]:
    """Implementation A: statsmodels OrderedModel(distr='logit') (BFGS warm start + Newton polish)."""
    mod = OrderedModel(df["happiness"].astype(int), df[FEATURES].astype(float), distr="logit")
    warm = mod.fit(method="bfgs", disp=False, maxiter=500)
    res = mod.fit(start_params=warm.params, method="newton", tol=1e-13, disp=False, maxiter=100)
    return {
        "ologit_log_income": float(res.params["log_income"]),
        "ologit_log_income_se": float(res.bse["log_income"]),
        "ologit_employed": float(res.params["employed"]),
        "ologit_employed_se": float(res.bse["employed"]),
        "ologit_health_score": float(res.params["health_score"]),
        "ologit_health_score_se": float(res.bse["health_score"]),
        "ologit_age": float(res.params["age"]),
        "ologit_age_se": float(res.bse["age"]),
    }


def run_impl_b_scipy(df: pd.DataFrame) -> dict[str, float]:
    """Implementation B: Independent SciPy hand-written cumulative logit MLE with analytic gradient."""
    X = df[FEATURES].to_numpy(dtype=float)
    y = df["happiness"].to_numpy(dtype=int) - 1  # 0..4
    n, k = X.shape
    n_cats = 5
    n_cuts = n_cats - 1  # 4 cutpoints

    def unpack_cuts(raw_c: np.ndarray) -> np.ndarray:
        # c0 = raw_c[0], c_m = c_{m-1} + exp(raw_c[m])
        cuts = np.empty(n_cuts, dtype=float)
        cuts[0] = raw_c[0]
        for m in range(1, n_cuts):
            cuts[m] = cuts[m - 1] + np.exp(raw_c[m])
        return cuts

    def nll_and_grad(theta: np.ndarray) -> tuple[float, np.ndarray]:
        beta = theta[:k]
        raw_c = theta[k:]
        cuts = unpack_cuts(raw_c)
        xb = X @ beta

        # Cumulative probabilities F_j = expit(cuts[j] - xb), with F_{-1}=0, F_{K-1}=1
        F = np.zeros((n, n_cats + 1), dtype=float)
        F[:, 1:n_cats] = expit(cuts[None, :] - xb[:, None])
        F[:, n_cats] = 1.0
        f_pdf = F * (1.0 - F)

        idx = np.arange(n)
        p_i = np.clip(F[idx, y + 1] - F[idx, y], 1e-15, 1.0)
        nll_val = float(-np.sum(np.log(p_i)))

        # Analytic gradient of -ll w.r.t. beta and cuts
        f_hi = f_pdf[idx, y + 1]
        f_lo = f_pdf[idx, y]
        # d(p_i)/d(xb) = -(f_hi - f_lo), so d(-ll)/dbeta = X' ((f_hi - f_lo) / p_i)
        g_beta = X.T @ ((f_hi - f_lo) / p_i)

        # d(-ll)/d(cuts[m]): cut m is upper bound when y == m, lower bound when y == m + 1
        g_cuts = np.zeros(n_cuts, dtype=float)
        for m in range(n_cuts):
            hi_mask = y == m
            lo_mask = y == (m + 1)
            g_cuts[m] = -(np.sum(f_hi[hi_mask] / p_i[hi_mask]) - np.sum(f_lo[lo_mask] / p_i[lo_mask]))

        # Chain rule from cuts to raw_c:
        # d(-ll)/d(raw_c[0]) = sum_{m>=0} g_cuts[m]
        # d(-ll)/d(raw_c[j]) = exp(raw_c[j]) * sum_{m>=j} g_cuts[m]  for j >= 1
        g_raw = np.zeros(n_cuts, dtype=float)
        g_raw[0] = np.sum(g_cuts)
        for j in range(1, n_cuts):
            g_raw[j] = np.exp(raw_c[j]) * np.sum(g_cuts[j:])

        return nll_val, np.concatenate([g_beta, g_raw])

    init_theta = np.concatenate([np.zeros(k), np.array([-1.5, 0.0, 0.0, 0.0])])
    fit = minimize(
        lambda th: nll_and_grad(th)[0],
        init_theta,
        jac=lambda th: nll_and_grad(th)[1],
        method="L-BFGS-B",
        options={"ftol": 1e-15, "gtol": 1e-12, "maxiter": 2000},
    )
    if not fit.success:
        raise RuntimeError(f"SciPy Ordered Logit failed: {fit.message}")

    # Newton polish + observed Hessian via central differences of exact analytic gradient
    th_hat = fit.x.copy()
    dim = len(th_hat)
    eps = 1e-6
    for _ in range(5):
        g_now = nll_and_grad(th_hat)[1]
        if np.linalg.norm(g_now, ord=np.inf) < 1e-11:
            break
        H_step = np.zeros((dim, dim))
        for i in range(dim):
            ei = np.zeros(dim)
            ei[i] = eps
            H_step[:, i] = (nll_and_grad(th_hat + ei)[1] - nll_and_grad(th_hat - ei)[1]) / (2.0 * eps)
        H_step = 0.5 * (H_step + H_step.T)
        th_hat = th_hat - np.linalg.solve(H_step, g_now)

    H = np.zeros((dim, dim))
    for i in range(dim):
        ei = np.zeros(dim)
        ei[i] = eps
        g_plus = nll_and_grad(th_hat + ei)[1]
        g_minus = nll_and_grad(th_hat - ei)[1]
        H[:, i] = (g_plus - g_minus) / (2.0 * eps)
    H = 0.5 * (H + H.T)
    cov = np.linalg.inv(H)
    se = np.sqrt(np.diag(cov))

    return {
        "ologit_log_income": float(th_hat[0]),
        "ologit_log_income_se": float(se[0]),
        "ologit_employed": float(th_hat[1]),
        "ologit_employed_se": float(se[1]),
        "ologit_health_score": float(th_hat[2]),
        "ologit_health_score_se": float(se[2]),
        "ologit_age": float(th_hat[3]),
        "ologit_age_se": float(se[3]),
    }


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    impl_a = run_impl_a_statsmodels(df)
    impl_b = run_impl_b_scipy(df)

    point_keys = ("ologit_log_income", "ologit_employed", "ologit_health_score", "ologit_age")
    diffs = {}
    for k in impl_a:
        abs_d = abs(impl_a[k] - impl_b[k])
        rel_d = abs_d / max(abs(impl_a[k]), 1e-12)
        diffs[k] = {"abs": abs_d, "rel": rel_d}

    max_abs = max(diffs[k]["abs"] for k in point_keys)
    max_rel = max(diffs[k]["rel"] for k in point_keys)
    se_max_rel = max(diffs[k]["rel"] for k in impl_a if k.endswith("_se"))
    assert max_abs < 1e-8 and max_rel < 1e-8, f"Cross-validation failed on point estimates: {diffs}"
    assert se_max_rel < 1e-5, f"SE mismatch too large: {diffs}"

    targets = [
        {
            "name": "ologit_log_income",
            "metric": "ordered_logit_log_odds",
            "value": impl_a["ologit_log_income"],
            "se": impl_a["ologit_log_income_se"],
            "rel_tol": 0.015,
            "abs_tol": 0.015,
            "se_rel_tol": 0.06,
            "se_abs_tol": 0.01,
        },
        {
            "name": "ologit_employed",
            "metric": "ordered_logit_log_odds",
            "value": impl_a["ologit_employed"],
            "se": impl_a["ologit_employed_se"],
            "rel_tol": 0.015,
            "abs_tol": 0.015,
            "se_rel_tol": 0.06,
            "se_abs_tol": 0.01,
        },
        {
            "name": "ologit_health_score",
            "metric": "ordered_logit_log_odds",
            "value": impl_a["ologit_health_score"],
            "se": impl_a["ologit_health_score_se"],
            "rel_tol": 0.015,
            "abs_tol": 0.015,
            "se_rel_tol": 0.06,
            "se_abs_tol": 0.01,
        },
    ]

    # Naive trap: OLS treating 1-5 ordered happiness as continuous
    X_ols = sm.add_constant(df[FEATURES].astype(float))
    ols_fit = sm.OLS(df["happiness"].astype(float), X_ols).fit()
    naive_inc = float(ols_fit.params["log_income"])
    naive_emp = float(ols_fit.params["employed"])

    t_inc, t_emp = targets[0], targets[1]
    tol_inc = max(t_inc["abs_tol"], t_inc["rel_tol"] * abs(t_inc["value"]))
    tol_emp = max(t_emp["abs_tol"], t_emp["rel_tol"] * abs(t_emp["value"]))

    naive_traps = [
        {
            "label": "continuous_ols_on_1to5_scale_log_income",
            "metric": "ologit_log_income",
            "naive_value": naive_inc,
            "exceeds_tolerance": bool(abs(naive_inc - t_inc["value"]) > tol_inc),
        },
        {
            "label": "continuous_ols_on_1to5_scale_employed",
            "metric": "ologit_employed",
            "naive_value": naive_emp,
            "exceeds_tolerance": bool(abs(naive_emp - t_emp["value"]) > tol_emp),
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
        "required_diagnostics": ["threshold_ordering_check", "proportional_odds_awareness"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "statsmodels.miscmodels.ordinal_model.OrderedModel(distr='logit')",
            "impl_b": "scipy.optimize.minimize(L-BFGS-B) hand-written cumulative logit MLE + Hessian SE",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": CASE_ID,
        "dataset": {"path": str(DATA_PATH.relative_to(REPO_ROOT)), "sha256": sha256_file(DATA_PATH)},
        "impl_a": impl_a,
        "impl_b": impl_b,
        "diffs": diffs,
        "naive_traps": naive_traps,
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK max_abs={max_abs:.2e} max_rel={max_rel:.2e} ols_inc={naive_inc:.3f} ols_emp={naive_emp:.3f}")


if __name__ == "__main__":
    main()
