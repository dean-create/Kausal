from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
from scipy import optimize
import statsmodels.api as sm

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_a17_ln_zero_drop_bias_ppml"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/gravity_ppml.csv")
    y = df["trade"].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(df)), df[["ln_dist", "fta"]].to_numpy(dtype=float)])
    n, k = X.shape
    names = ["const", "ln_dist", "fta"]

    # Impl A: statsmodels GLM Poisson with HC1
    fit_a = sm.GLM(y, X, family=sm.families.Poisson()).fit(cov_type="HC1")
    coef_a = {nm: float(fit_a.params[i]) for i, nm in enumerate(names)}
    se_a = {nm: float(fit_a.bse[i]) for i, nm in enumerate(names)}

    # Impl B: scipy BFGS Poisson pseudo-MLE + analytic HC1 sandwich
    def nll(b: np.ndarray) -> float:
        eta = np.clip(X @ b, -30.0, 30.0)
        return float(np.sum(np.exp(eta) - y * eta))

    def grad(b: np.ndarray) -> np.ndarray:
        mu = np.exp(np.clip(X @ b, -30.0, 30.0))
        return X.T @ (mu - y)

    res_opt = optimize.minimize(nll, np.zeros(k), jac=grad, method="BFGS", options={"gtol": 1e-12})
    b_hat = res_opt.x
    mu_hat = np.exp(np.clip(X @ b_hat, -30.0, 30.0))
    bread = np.linalg.inv((X * mu_hat[:, None]).T @ X)
    score_resid = y - mu_hat
    meat = (X * (score_resid ** 2)[:, None]).T @ X
    vcov_b = bread @ meat @ bread
    se_b_vec = np.sqrt(np.diag(vcov_b))
    coef_b = {nm: float(b_hat[i]) for i, nm in enumerate(names)}
    se_b = {nm: float(se_b_vec[i]) for i, nm in enumerate(names)}

    all_a = {f"c_{m}": v for m, v in coef_a.items()} | {f"s_{m}": v for m, v in se_a.items()}
    all_b = {f"c_{m}": v for m, v in coef_b.items()} | {f"s_{m}": v for m, v in se_b.items()}
    max_abs, max_rel = cross_diff(all_a, all_b)

    # Naive trap: OLS on ln(trade) dropping all zero-trade observations
    pos = df[df["trade"] > 0].copy()
    pos["ln_trade"] = np.log(pos["trade"])
    naive_ols = dual_ols_hc(pos, "ln_trade", ["ln_dist", "fta"], cov_type="HC1")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "ln_dist",
                "metric": "coef",
                "value": coef_a["ln_dist"],
                "se": se_a["ln_dist"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            },
            {
                "name": "fta",
                "metric": "coef",
                "value": coef_a["fta"],
                "se": se_a["fta"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "total_observations", "nobs": int(n), "tol": 0},
            {"step": "zero_trade_observations", "nobs": int((df["trade"] == 0).sum()), "tol": 0},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["zero_share_check", "sample_lineage"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "log_linear_ols_drop_zeros",
                "label": "对 trade 取对数并静默删除零贸易样本做 OLS 回归",
                "metric": "coef",
                "target_name": "ln_dist",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["ln_dist"]),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["ln_dist"] - coef_a["ln_dist"]) > max(1e-3, 1e-2 * abs(coef_a["ln_dist"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.GLM.Poisson(HC1)",
            "impl_b": "scipy_bfgs_ppml_analytic_hc1",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
