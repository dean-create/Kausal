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

CASE_ID = "kb_b24_count_ppml_nb2_meps"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/meps.csv").copy()
    x_cols = ["totchr", "age", "educyr", "female", "private"]
    sub = df[["drugexp", *x_cols]].dropna().reset_index(drop=True)
    y = sub["drugexp"].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(sub)), sub[x_cols].to_numpy(dtype=float)])
    n, k = X.shape

    # Impl A: statsmodels GLM Poisson with HC0
    fit_a = sm.GLM(y, X, family=sm.families.Poisson()).fit(cov_type="HC0")
    coef_a = float(fit_a.params[1])
    se_a = float(fit_a.bse[1])
    irr_a = float(np.exp(coef_a))

    # Impl B: Explicit Newton-Raphson (IRLS) Poisson pseudo-MLE + analytic HC0 sandwich
    b = np.zeros(k, dtype=float)
    b[0] = np.log(np.mean(y))
    for _ in range(50):
        mu = np.exp(np.clip(X @ b, -30.0, 30.0))
        grad = X.T @ (y - mu)
        H = (X * mu[:, None]).T @ X
        step = np.linalg.solve(H, grad)
        b = b + step
        if np.max(np.abs(step)) < 1e-13:
            break
    mu_hat = np.exp(X @ b)
    bread = np.linalg.inv((X * mu_hat[:, None]).T @ X)
    meat = (X * ((y - mu_hat) ** 2)[:, None]).T @ X
    vcov_b = bread @ meat @ bread
    coef_b = float(b[1])
    se_b = float(np.sqrt(vcov_b[1, 1]))
    irr_b = float(np.exp(coef_b))

    max_abs, max_rel = cross_diff(
        {"c": coef_a, "s": se_a, "irr": irr_a},
        {"c": coef_b, "s": se_b, "irr": irr_b},
    )

    # Naive trap: OLS on ln(drugexp) dropping zero expenditures
    pos = sub[sub["drugexp"] > 0].copy()
    pos["ln_drugexp"] = np.log(pos["drugexp"])
    naive_ols = dual_ols_hc(pos, "ln_drugexp", x_cols, cov_type="HC1")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "totchr",
                "metric": "coef",
                "value": coef_a,
                "se": se_a,
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 2e-3,
            },
            {
                "name": "irr_totchr",
                "metric": "irr",
                "value": irr_a,
                "se": None,
                "rel_tol": 1e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "full_meps_sample", "nobs": int(n), "tol": 0},
            {"step": "zero_drugexp_rows", "nobs": int((sub["drugexp"] == 0).sum()), "tol": 0},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["overdispersion_check", "zero_share_check"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "log_ols_drop_zero_drugexp",
                "label": "对 drugexp 取对数并删除零支出观测做 OLS 导致系数显著偏离 PPML",
                "metric": "coef",
                "target_name": "totchr",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["totchr"]),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["totchr"] - coef_a) > max(1e-3, 1e-2 * abs(coef_a))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.GLM.Poisson(HC0)",
            "impl_b": "numpy_newton_raphson_ppml_hc0",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
