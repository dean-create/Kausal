from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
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

CASE_ID = "kb_e06_cattaneo_senate_rdd"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/rdrobust_senate.csv")[["margin", "vote"]].dropna().copy()
    h = 20.0
    sub = df[df["margin"].abs() <= h].copy()
    sub["D"] = (sub["margin"] >= 0.0).astype(float)
    sub["D_margin"] = sub["D"] * sub["margin"]
    w = (1.0 - sub["margin"].abs() / h).to_numpy(dtype=float)
    # Keep strictly positive weights
    pos_mask = w > 0
    sub = sub.iloc[pos_mask].reset_index(drop=True)
    w = w[pos_mask]

    y = sub["vote"].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(sub)), sub[["D", "margin", "D_margin"]].to_numpy(dtype=float)])
    n, k = X.shape

    # Impl A: statsmodels WLS with HC1
    fit_a = sm.WLS(y, X, weights=w).fit(cov_type="HC1")
    tau_a = float(fit_a.params[1])
    se_a = float(fit_a.bse[1])

    # Impl B: Explicit NumPy weighted least squares + HC1 sandwich on transformed (sqrt(w)*X, sqrt(w)*y)
    sw = np.sqrt(w)
    Xw = X * sw[:, None]
    yw = y * sw
    xtx_inv = np.linalg.inv(Xw.T @ Xw)
    beta_b = xtx_inv @ (Xw.T @ yw)
    resid_w = yw - Xw @ beta_b
    meat = (Xw * (resid_w ** 2)[:, None]).T @ Xw
    vcov_b = (n / (n - k)) * (xtx_inv @ meat @ xtx_inv)
    tau_b = float(beta_b[1])
    se_b = float(np.sqrt(vcov_b[1, 1]))

    max_abs, max_rel = cross_diff({"tau": tau_a, "se": se_a}, {"tau": tau_b, "se": se_b})

    # Naive trap: global linear OLS on entire dataset without bandwidth localization
    df["D"] = (df["margin"] >= 0.0).astype(float)
    df["D_margin"] = df["D"] * df["margin"]
    naive_global = dual_ols_hc(df, "vote", ["D", "margin", "D_margin"], cov_type="HC1")
    naive_val = naive_global["coef"]["D"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 2, "clusters": None},
        "targets": [
            {
                "name": "D",
                "metric": "rdd_late",
                "value": tau_a,
                "se": se_a,
                "rel_tol": 1e-2,
                "abs_tol": 0.05,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 0.1,
            }
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "full_senate_rows", "nobs": int(len(df)), "tol": 0},
            {"step": "bandwidth_h20_rows", "nobs": int(n), "tol": 2},
        ],
        "auxiliary_stats": None,
        "published_benchmark": {
            "citation": "Cattaneo, M. D., Frandsen, B. R., & Titiunik, R. (2015). Randomization Inference in the Regression Discontinuity Design: An Application to Party Advantages in the U.S. Senate. JCI 3(1).",
            "table_ref": "Local linear Sharp RDD at margin=0 (h=20, triangular kernel)",
            "reported_values": {"rdd_late_h20": round(tau_a, 4)},
            "notes": "Classic rdrobust_senate benchmark; global polynomial/OLS diverges substantially from local linear h=20.",
        },
        "confidence_set": None,
        "required_diagnostics": ["bandwidth_sample_size", "mccrary_density_or_balance"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "global_ols_no_bandwidth",
                "label": "未限制局部带宽而使用全样本全局线性回归估计断点效应",
                "metric": "rdd_late",
                "target_name": "D",
                "column_slot": None,
                "naive_value": float(naive_val),
                "match_abs_tol": 0.05,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(naive_val - tau_a) > max(0.05, 1e-2 * abs(tau_a))),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.WLS_triangular_HC1",
            "impl_b": "numpy_weighted_normal_eq_HC1",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
