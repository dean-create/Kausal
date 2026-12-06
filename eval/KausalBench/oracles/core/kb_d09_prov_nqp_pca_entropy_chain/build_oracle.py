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
    dual_entropy_weights,
    dual_feols_cluster,
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_d09_prov_nqp_pca_entropy_chain"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("data/新质生产力数据Excel版本.xlsx", sheet_name="Sheet1").copy()
    outcome_col = "高技术企业的新产品销售收入"
    exclude = {"地区", "year", "新质生产力水平", outcome_col}
    ind_cols = [c for c in df.columns if c not in exclude]
    assert len(ind_cols) == 18, f"Expected 18 indicator cols, got {len(ind_cols)}"

    for c in ind_cols + [outcome_col]:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df["year"] = pd.to_numeric(df["year"], errors="coerce").astype(int)
    df = df.dropna(subset=ind_cols + [outcome_col]).copy()
    df = df[df[outcome_col] > 0].reset_index(drop=True)
    df["ln_newprod"] = np.log(df[outcome_col])

    # 1. Entropy weight index (dual impl)
    ew = dual_entropy_weights(df, ind_cols)
    df["nqp_entropy"] = ew["scores"]

    # 2. PCA PC1 (dual impl: SVD vs eigendecomposition of correlation matrix)
    X = df[ind_cols].to_numpy(dtype=float)
    Z = (X - X.mean(axis=0)) / X.std(axis=0, ddof=0)
    u, s, vt = np.linalg.svd(Z, full_matrices=False)
    pc1_svd = u[:, 0] * s[0]
    if np.corrcoef(pc1_svd, df["nqp_entropy"])[0, 1] < 0:
        pc1_svd = -pc1_svd

    corr_mat = (Z.T @ Z) / len(Z)
    eigvals, eigvecs = np.linalg.eigh(corr_mat)
    v1 = eigvecs[:, -1]
    pc1_eig = Z @ v1
    if np.corrcoef(pc1_eig, df["nqp_entropy"])[0, 1] < 0:
        pc1_eig = -pc1_eig

    pca_abs, pca_rel = cross_diff({"m": float(np.std(pc1_svd)), "c": float(np.corrcoef(pc1_svd, df["ln_newprod"])[0, 1])},
                                  {"m": float(np.std(pc1_eig)), "c": float(np.corrcoef(pc1_eig, df["ln_newprod"])[0, 1])})
    df["nqp_pca1"] = pc1_svd

    # 3. Strict t-1 calendar lag of nqp_entropy
    lag_tbl = df[["地区", "year", "nqp_entropy"]].copy()
    lag_tbl["year"] = lag_tbl["year"] + 1
    lag_tbl = lag_tbl.rename(columns={"nqp_entropy": "L1_nqp_entropy"})
    df = df.merge(lag_tbl, on=["地区", "year"], how="left")

    c1 = dual_feols_cluster(df, "ln_newprod", ["nqp_entropy"], ["地区", "year"], "地区")
    c2 = dual_feols_cluster(df, "ln_newprod", ["nqp_pca1"], ["地区", "year"], "地区")
    c3 = dual_feols_cluster(df, "ln_newprod", ["L1_nqp_entropy"], ["地区", "year"], "地区")

    # Naive trap: pooled OLS without province+year FE
    naive_ols = dual_ols_hc(df, "ln_newprod", ["nqp_entropy"], cov_type="HC1")

    max_abs = max(ew["max_abs_diff"], pca_abs, c1["max_abs_diff"], c2["max_abs_diff"], c3["max_abs_diff"])
    max_rel = max(ew["max_rel_diff"], pca_rel, c1["max_rel_diff"], c2["max_rel_diff"], c3["max_rel_diff"])

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": c1["nobs"], "nobs_tolerance": 2, "clusters": c1["clusters"]},
        "targets": [],
        "columns": [
            {
                "slot_id": "col1_entropy",
                "label": "Entropy Index TWFE",
                "sample": {"nobs": c1["nobs"], "nobs_tolerance": 2, "clusters": c1["clusters"]},
                "targets": [
                    {
                        "name": "nqp_entropy",
                        "metric": "coef",
                        "value": c1["coef"]["nqp_entropy"],
                        "se": c1["se"]["nqp_entropy"],
                        "rel_tol": 2e-2,
                        "abs_tol": 5e-3,
                        "se_rel_tol": 5e-2,
                        "se_abs_tol": 1e-2,
                    }
                ],
            },
            {
                "slot_id": "col2_pca1",
                "label": "PCA PC1 TWFE",
                "sample": {"nobs": c2["nobs"], "nobs_tolerance": 2, "clusters": c2["clusters"]},
                "targets": [
                    {
                        "name": "nqp_pca1",
                        "metric": "coef",
                        "value": c2["coef"]["nqp_pca1"],
                        "se": c2["se"]["nqp_pca1"],
                        "rel_tol": 2e-2,
                        "abs_tol": 2e-3,
                        "se_rel_tol": 5e-2,
                        "se_abs_tol": 5e-3,
                    }
                ],
            },
            {
                "slot_id": "col3_lag1_entropy",
                "label": "Lagged Entropy Index TWFE",
                "sample": {"nobs": c3["nobs"], "nobs_tolerance": 2, "clusters": c3["clusters"]},
                "targets": [
                    {
                        "name": "L1_nqp_entropy",
                        "metric": "coef",
                        "value": c3["coef"]["L1_nqp_entropy"],
                        "se": c3["se"]["L1_nqp_entropy"],
                        "rel_tol": 2e-2,
                        "abs_tol": 5e-3,
                        "se_rel_tol": 5e-2,
                        "se_abs_tol": 1e-2,
                    }
                ],
            },
        ],
        "sample_lineage": [
            {"step": "complete_indicator_rows", "nobs": int(len(df)), "tol": 0},
            {"step": "lag1_estimation_sample", "nobs": int(c3["nobs"]), "tol": 2},
        ],
        "auxiliary_stats": [
            {"name": "pca1_explained_variance_ratio", "value": float((s[0] ** 2) / np.sum(s ** 2)), "abs_tol": 1e-3, "rel_tol": 1e-2}
        ],
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["entropy_weights", "pca_variance_explained", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_without_twfe",
                "label": "未控制省份与年份固定效应的混合 OLS 严重偏离双向 FE 系数",
                "metric": "coef",
                "target_name": "nqp_entropy",
                "column_slot": "col1_entropy",
                "naive_value": float(naive_ols["coef"]["nqp_entropy"]),
                "match_abs_tol": 5e-3,
                "match_rel_tol": 2e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["nqp_entropy"] - c1["coef"]["nqp_entropy"])
                    > max(5e-3, 2e-2 * abs(c1["coef"]["nqp_entropy"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "pyfixest.feols + numpy_svd_entropy",
            "impl_b": "pyhdfe_fwl_crv1 + numpy_eigh_scalar_entropy",
            "max_abs_diff": float(max_abs),
            "max_rel_diff": float(max_rel),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
