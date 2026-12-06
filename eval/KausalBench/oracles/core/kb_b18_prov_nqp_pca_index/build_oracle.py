from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_feols_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_b18_prov_nqp_pca_index"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("data/新质生产力数据Excel版本.xlsx", sheet_name="Sheet1").copy()
    ind_cols = [c for c in df.columns if c not in {"地区", "year", "新质生产力水平"}]
    assert len(ind_cols) == 19
    for c in ind_cols + ["新质生产力水平"]:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df["year"] = pd.to_numeric(df["year"], errors="coerce").astype(int)
    df = df.dropna(subset=ind_cols + ["新质生产力水平"]).reset_index(drop=True)

    # Impl A: SVD on standardized matrix
    X = df[ind_cols].to_numpy(dtype=float)
    Z = (X - X.mean(axis=0)) / X.std(axis=0, ddof=0)
    u, s, _ = np.linalg.svd(Z, full_matrices=False)
    pc1_a = u[:, 0] * s[0]
    if np.corrcoef(pc1_a, df["新质生产力水平"])[0, 1] < 0:
        pc1_a = -pc1_a
    var_ratio_a = float((s[0] ** 2) / np.sum(s ** 2))

    # Impl B: Eigendecomposition of correlation matrix
    corr = (Z.T @ Z) / len(Z)
    evals, evecs = np.linalg.eigh(corr)
    pc1_b = Z @ evecs[:, -1]
    if np.corrcoef(pc1_b, df["新质生产力水平"])[0, 1] < 0:
        pc1_b = -pc1_b
    var_ratio_b = float(evals[-1] / np.sum(evals))

    pca_abs, pca_rel = cross_diff(
        {"vr": var_ratio_a, "sd": float(np.std(pc1_a))},
        {"vr": var_ratio_b, "sd": float(np.std(pc1_b))},
    )
    df["nqp_pca1"] = pc1_a
    res = dual_feols_cluster(df, "新质生产力水平", ["nqp_pca1"], ["地区", "year"], "地区")

    # Naive trap: PCA on raw unstandardized covariance matrix (dominated by scale of 新材料产值 ~ 1e12!)
    Xc = X - X.mean(axis=0)
    _, s_raw, _ = np.linalg.svd(Xc, full_matrices=False)
    naive_vr = float((s_raw[0] ** 2) / np.sum(s_raw ** 2))

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "nqp_pca1",
                "metric": "coef",
                "value": res["coef"]["nqp_pca1"],
                "se": res["se"]["nqp_pca1"],
                "rel_tol": 1.5e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
            {
                "name": "pca1_var_ratio",
                "metric": "stat",
                "value": var_ratio_a,
                "se": None,
                "rel_tol": 1e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "complete_19ind_rows", "nobs": int(len(df)), "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["pca_standardization", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "unstandardized_pca_scale_dominance",
                "label": "未做 Z-score 标准化直接对原始量纲矩阵做 PCA（被万亿级产值单列主导，方差解释率虚高近100%）",
                "metric": "stat",
                "target_name": "pca1_var_ratio",
                "column_slot": None,
                "naive_value": naive_vr,
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(naive_vr - var_ratio_a) > max(2e-3, 1e-2 * abs(var_ratio_a))),
            }
        ],
        "cross_validation": {
            "impl_a": "numpy_svd_pca + pyfixest.feols",
            "impl_b": "numpy_eigh_corr_pca + pyhdfe_fwl_crv1",
            "max_abs_diff": float(max(pca_abs, res["max_abs_diff"])),
            "max_rel_diff": float(max(pca_rel, res["max_rel_diff"])),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
