"""Build dual-implementation oracle for kb_b12_fuzzy_rdd_late."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
from linearmodels.iv import IV2SLS

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, cross_diff, write_oracle_pair

CASE_ID = "kb_b12_fuzzy_rdd_late"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/fuzzy_rdd.csv")
    h = 0.5
    sub = df[df["running"].abs() < h].copy().reset_index(drop=True)
    sub["w"] = 1.0 - sub["running"].abs() / h
    sub["r_elig"] = sub["running"] * sub["elig"]
    sub["const"] = 1.0
    n = len(sub)

    exog_cols = ["const", "running", "r_elig"]

    # Impl A: linearmodels.IV2SLS with triangular kernel weights
    fit_a = IV2SLS(sub["y"], sub[exog_cols], sub[["treat"]], sub[["elig"]], weights=sub["w"]).fit(
        cov_type="robust", debiased=True
    )
    coef_a = float(fit_a.params["treat"])
    se_a = float(fit_a.std_errors["treat"])

    # Impl B: Explicit sqrt(w)-weighted 2SLS projection + debiased HC1 sandwich
    sw = np.sqrt(sub["w"].to_numpy(float))
    y = sub["y"].to_numpy(float) * sw
    X_exog = sub[exog_cols].to_numpy(float) * sw[:, None]
    X_endog = sub[["treat"]].to_numpy(float) * sw[:, None]
    Z_excl = sub[["elig"]].to_numpy(float) * sw[:, None]

    X = np.column_stack([X_exog, X_endog])
    Z = np.column_stack([X_exog, Z_excl])
    Qz, _ = np.linalg.qr(Z, mode="reduced")
    X_hat = Qz @ (Qz.T @ X)
    k = X.shape[1]
    bread = np.linalg.inv(X_hat.T @ X_hat)
    beta_b = bread @ (X_hat.T @ y)
    u = y - X @ beta_b
    meat = (X_hat * (u ** 2)[:, None]).T @ X_hat
    vcov_b = (n / (n - k)) * (bread @ meat @ bread)
    coef_b = float(beta_b[-1])
    se_b = float(np.sqrt(vcov_b[-1, -1]))

    max_abs, max_rel = cross_diff({"c": coef_a, "s": se_a}, {"c": coef_b, "s": se_b})

    # Naive trap: Sharp RDD (reduced form y ~ elig + running + r_elig) ignoring imperfect compliance
    import statsmodels.api as sm
    rf = sm.WLS(sub["y"], sub[["const", "elig", "running", "r_elig"]], weights=sub["w"]).fit(cov_type="HC1")
    naive_rf = float(rf.params["elig"])

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 2, "clusters": None},
        "targets": [
            {
                "name": "treat",
                "metric": "late",
                "value": coef_a,
                "se": se_a,
                "rel_tol": 0.01,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-2,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["first_stage_jump", "bandwidth_h_0.5", "triangular_kernel"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "sharp_rdd_ignoring_compliance",
                "label": "忽略不完全服从而用精确断点简约式系数替代 Fuzzy RDD LATE",
                "metric": "late",
                "target_name": "treat",
                "column_slot": None,
                "naive_value": naive_rf,
                "match_abs_tol": 0.05,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_rf - coef_a) > max(1e-2, 0.01 * abs(coef_a))),
            }
        ],
        "cross_validation": {
            "impl_a": "linearmodels.IV2SLS(weights=triangular)",
            "impl_b": "numpy_weighted_qr_2sls_hc1",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": int(n), "h": h})


if __name__ == "__main__":
    main()
