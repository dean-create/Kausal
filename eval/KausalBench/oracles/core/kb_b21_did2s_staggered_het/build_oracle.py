from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
import pyfixest as pf

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_feols_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_b21_did2s_staggered_het"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/df_het.csv").copy()
    df["treat"] = df["treat"].astype(float)

    # Impl A: scipy.sparse.linalg.lsqr exact two-way FE estimation on untreated sample (+ pyfixest.did2s for SE)
    from scipy import sparse
    from scipy.sparse.linalg import lsqr

    fit_pf = pf.did2s(
        df,
        yname="dep_var",
        first_stage="~ 0 | unit + year",
        second_stage="~ treat",
        treatment="treat",
        cluster="state",
    )
    se_a = float(fit_pf.se()["treat"])

    u_codes, u_uniques = pd.factorize(df["unit"], sort=False)
    t_codes, t_uniques = pd.factorize(df["year"], sort=False)
    n_u, n_t = len(u_uniques), len(t_uniques)
    untreated = (df["treat"].to_numpy() == 0.0)
    treated = ~untreated
    y_all = df["dep_var"].to_numpy(dtype=float)

    u_ut = u_codes[untreated]
    t_ut = t_codes[untreated]
    y_ut = y_all[untreated]
    n_ut = len(y_ut)
    rows = np.concatenate([np.arange(n_ut), np.arange(n_ut)])
    cols = np.concatenate([u_ut, n_u + t_ut])
    A_ut = sparse.csr_matrix((np.ones(2 * n_ut), (rows, cols)), shape=(n_ut, n_u + n_t))
    sol_a = lsqr(A_ut, y_ut, atol=1e-14, btol=1e-14)[0]
    a_sp, b_sp = sol_a[:n_u], sol_a[n_u:]
    att_a = float(np.mean((y_all - a_sp[u_codes] - b_sp[t_codes])[treated]))

    # Impl B: Explicit Gardner 2-stage Gauss-Seidel alternating projections on untreated sample
    cnt_u = np.bincount(u_ut, minlength=n_u).astype(float)
    cnt_t = np.bincount(t_ut, minlength=n_t).astype(float)

    a_hat = np.zeros(n_u, dtype=float)
    b_hat = np.zeros(n_t, dtype=float)
    for _ in range(5000):
        prev_a = a_hat.copy()
        num_u = np.bincount(u_ut, weights=y_ut - b_hat[t_ut], minlength=n_u)
        a_hat = num_u / cnt_u
        num_t = np.bincount(t_ut, weights=y_ut - a_hat[u_ut], minlength=n_t)
        b_hat = num_t / cnt_t
        if np.max(np.abs(a_hat - prev_a)) < 1e-13:
            break

    y_tilde = y_all - a_hat[u_codes] - b_hat[t_codes]
    att_b = float(np.mean(y_tilde[treated]))

    max_abs, max_rel = cross_diff({"att": att_a}, {"att": att_b})

    # Naive trap: static TWFE on df_het
    twfe = dual_feols_cluster(df, "dep_var", ["treat"], ["unit", "year"], "state")
    naive_val = twfe["coef"]["treat"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(len(df)), "nobs_tolerance": 0, "clusters": int(df["state"].nunique())},
        "targets": [
            {
                "name": "treat",
                "metric": "att",
                "value": att_a,
                "se": se_a,
                "rel_tol": 1e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": 1e-1,
                "se_abs_tol": 1e-2,
            }
        ],
        "columns": None,
        "sample_lineage": [{"step": "balanced_panel", "nobs": int(len(df)), "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["staggered_did_check", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "static_twfe_het_bias",
                "label": "对存在动态异质处理效应的交错面板直接跑静态 TWFE 导致严重偏误",
                "metric": "att",
                "target_name": "treat",
                "column_slot": None,
                "naive_value": float(naive_val),
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(naive_val - att_a) > max(2e-3, 1e-2 * abs(att_a))),
            }
        ],
        "cross_validation": {
            "impl_a": "scipy_sparse_lsqr_did2s_imputation",
            "impl_b": "gauss_seidel_untreated_fe_imputation",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
