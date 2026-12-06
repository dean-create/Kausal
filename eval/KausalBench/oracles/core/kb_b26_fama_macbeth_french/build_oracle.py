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

CASE_ID = "kb_b26_fama_macbeth_french"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/french_factors.csv").copy()
    ind_cols = ["NoDur", "Durbl", "Manuf", "Enrgy", "Chems", "BusEq", "Telcm", "Utils", "Shops", "Hlth", "Money", "Other"]
    fac_cols = ["MktRF", "SMB", "HML"]
    sub = df[["RF", *fac_cols, *ind_cols]].dropna().reset_index(drop=True)
    T = len(sub)
    N = len(ind_cols)

    R_ex = sub[ind_cols].to_numpy(dtype=float) - sub["RF"].to_numpy(dtype=float)[:, None]  # T x N
    F_mat = np.column_stack([np.ones(T), sub[fac_cols].to_numpy(dtype=float)])  # T x 4

    # Impl A: Explicit statsmodels.OLS loop (Stage 1 per asset, Stage 2 per month)
    betas_a = np.zeros((N, 3), dtype=float)
    for i in range(N):
        fit1 = sm.OLS(R_ex[:, i], F_mat).fit()
        betas_a[i, :] = fit1.params[1:]
    X_cs_a = np.column_stack([np.ones(N), betas_a])
    lam_a = np.zeros((T, 4), dtype=float)
    for t in range(T):
        fit2 = sm.OLS(R_ex[t, :], X_cs_a).fit()
        lam_a[t, :] = fit2.params
    mean_a = lam_a.mean(axis=0)
    se_a = lam_a.std(axis=0, ddof=1) / np.sqrt(T)

    # Impl B: Vectorized NumPy matrix algebra
    B_all = np.linalg.lstsq(F_mat, R_ex, rcond=None)[0]  # 4 x N
    betas_b = B_all[1:, :].T  # N x 3
    X_cs_b = np.column_stack([np.ones(N), betas_b])
    proj = np.linalg.inv(X_cs_b.T @ X_cs_b) @ X_cs_b.T  # 4 x N
    lam_b = (proj @ R_ex.T).T  # T x 4
    mean_b = lam_b.mean(axis=0)
    se_b = lam_b.std(axis=0, ddof=1) / np.sqrt(T)

    da = {f"m{j}": float(mean_a[j]) for j in range(1, 4)} | {f"s{j}": float(se_a[j]) for j in range(1, 4)}
    db = {f"m{j}": float(mean_b[j]) for j in range(1, 4)} | {f"s{j}": float(se_b[j]) for j in range(1, 4)}
    max_abs, max_rel = cross_diff(da, db)

    # Naive trap: pooled panel OLS across all N*T rows ignoring cross-sectional correlation -> severely understated SE!
    long_df = pd.DataFrame({
        "ret": R_ex.ravel(),
        "b_mkt": np.tile(betas_a[:, 0], T),
        "b_smb": np.tile(betas_a[:, 1], T),
        "b_hml": np.tile(betas_a[:, 2], T),
    })
    naive_pool = dual_ols_hc(long_df, "ret", ["b_mkt", "b_smb", "b_hml"], cov_type="HC1")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": int(T), "nobs_tolerance": 0, "clusters": int(N)},
        "targets": [
            {
                "name": "lambda_MktRF",
                "metric": "risk_premium",
                "value": float(mean_a[1]),
                "se": float(se_a[1]),
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-4,
            },
            {
                "name": "lambda_SMB",
                "metric": "risk_premium",
                "value": float(mean_a[2]),
                "se": float(se_a[2]),
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-4,
            },
            {
                "name": "lambda_HML",
                "metric": "risk_premium",
                "value": float(mean_a[3]),
                "se": float(se_a[3]),
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-4,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "monthly_periods", "nobs": int(T), "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["fama_macbeth_se_vs_pooled"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_se_ignores_cross_sectional_corr",
                "label": "将 12×819 面板直接混合 OLS 计算 HC1 标准误（忽略同期横截面相关导致 SE 严重偏小）",
                "metric": "se",
                "target_name": "lambda_MktRF",
                "column_slot": None,
                "naive_value": float(naive_pool["se"]["b_mkt"]),
                "match_abs_tol": 5e-4,
                "match_rel_tol": 5e-2,
                "exceeds_tolerance": bool(
                    abs(naive_pool["se"]["b_mkt"] - float(se_a[1])) > max(5e-4, 5e-2 * float(se_a[1]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.OLS_two_pass_loop",
            "impl_b": "numpy_vectorized_fama_macbeth",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
