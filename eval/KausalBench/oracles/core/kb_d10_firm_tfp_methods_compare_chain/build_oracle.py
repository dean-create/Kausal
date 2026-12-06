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
    dual_feols_cluster,
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_d10_firm_tfp_methods_compare_chain"
ORACLE_DIR = Path(__file__).resolve().parent


def _col(slot_id: str, label: str, res: dict) -> dict:
    return {
        "slot_id": slot_id,
        "label": label,
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "ln_K",
                "metric": "coef",
                "value": res["coef"]["ln_K"],
                "se": res["se"]["ln_K"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 2e-3,
            },
            {
                "name": "ln_L",
                "metric": "coef",
                "value": res["coef"]["ln_L"],
                "se": res["se"]["ln_L"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 2e-3,
            },
        ],
    }


def main() -> None:
    df = load_readonly_table("data/上市公司-全要素生产率1999-2023年.xlsx", sheet_name="Sheet1")
    df = df[["证券代码", "年份", "K", "L", "TFP_OP", "TFP_LP", "TFP_OLS", "TFP_FE"]].copy()
    df["stkcd"] = df["证券代码"].astype(str).str.strip().str.replace(r"\.0$", "", regex=True).str.zfill(6)
    df["year"] = pd.to_numeric(df["年份"], errors="coerce").astype("Int64")
    for c in ["K", "L", "TFP_OP", "TFP_LP", "TFP_OLS", "TFP_FE"]:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    clean = df[(df["K"] > 0) & (df["L"] > 0)].copy()
    clean["ln_K"] = np.log(clean["K"])
    clean["ln_L"] = np.log(clean["L"])

    c1 = dual_feols_cluster(clean, "TFP_OP", ["ln_K", "ln_L"], ["stkcd", "year"], "stkcd")
    c2 = dual_feols_cluster(clean, "TFP_LP", ["ln_K", "ln_L"], ["stkcd", "year"], "stkcd")
    c3 = dual_feols_cluster(clean, "TFP_OLS", ["ln_K", "ln_L"], ["stkcd", "year"], "stkcd")
    c4 = dual_feols_cluster(clean, "TFP_FE", ["ln_K", "ln_L"], ["stkcd", "year"], "stkcd")
    naive_ols = dual_ols_hc(clean, "TFP_OP", ["ln_K", "ln_L"], cov_type="HC1")

    max_abs = max(c["max_abs_diff"] for c in (c1, c2, c3, c4))
    max_rel = max(c["max_rel_diff"] for c in (c1, c2, c3, c4))

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": c1["nobs"], "nobs_tolerance": 5, "clusters": c1["clusters"]},
        "targets": [],
        "columns": [
            _col("col1_tfp_op", "TFP_OP TWFE", c1),
            _col("col2_tfp_lp", "TFP_LP TWFE", c2),
            _col("col3_tfp_ols", "TFP_OLS TWFE", c3),
            _col("col4_tfp_fe", "TFP_FE TWFE", c4),
        ],
        "sample_lineage": [
            {"step": "raw_rows", "nobs": int(len(df)), "tol": 0},
            {"step": "twfe_estimation_sample", "nobs": int(c1["nobs"]), "tol": 5},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["cluster_count", "robustness_comparison"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_without_fe",
                "label": "忽略企业与年份固定效应的混合 OLS 估计",
                "metric": "coef",
                "target_name": "ln_K",
                "column_slot": "col1_tfp_op",
                "naive_value": float(naive_ols["coef"]["ln_K"]),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["ln_K"] - c1["coef"]["ln_K"])
                    > max(1e-3, 1e-2 * abs(c1["coef"]["ln_K"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "pyfixest.feols",
            "impl_b": "pyhdfe_fwl_numpy_crv1",
            "max_abs_diff": float(max_abs),
            "max_rel_diff": float(max_rel),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
