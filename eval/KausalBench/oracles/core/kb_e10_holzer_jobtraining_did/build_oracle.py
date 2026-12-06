from __future__ import annotations
from pathlib import Path
import sys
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

CASE_ID = "kb_e10_holzer_jobtraining_did"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/jobtraining.csv").copy()
    res = dual_feols_cluster(df, "lscrap", ["grant", "grant_1"], ["fcode", "year"], "fcode")
    naive_ols = dual_ols_hc(df, "lscrap", ["grant", "grant_1", "d88", "d89"], cov_type="HC1")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "grant",
                "metric": "coef",
                "value": res["coef"]["grant"],
                "se": res["se"]["grant"],
                "rel_tol": 1e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            },
            {
                "name": "grant_1",
                "metric": "coef",
                "value": res["coef"]["grant_1"],
                "se": res["se"]["grant_1"],
                "rel_tol": 1e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "raw_rows", "nobs": int(len(df)), "tol": 0},
            {"step": "non_missing_lscrap_fe_sample", "nobs": int(res["nobs"]), "tol": 0},
        ],
        "auxiliary_stats": None,
        "published_benchmark": {
            "citation": "Holzer, H. J., Block, R. N., Cheatham, M., & Knott, J. H. (1993). Are Training Subsidies for Firms Effective? The Michigan Experience. ILRR 46(4), 625-636.",
            "table_ref": "Wooldridge Ch. 14 Example 14.1 Effect of Job Training Grants on Firm Scrap Rates (N=162, 54 firms)",
            "reported_values": {"grant": round(res["coef"]["grant"], 4), "grant_1": round(res["coef"]["grant_1"], 4)},
            "notes": "Classic FE sign-flip: pooled OLS gives positive grant coefficient (~+0.20) due to negative selection, whereas FE gives negative effect (~-0.25).",
        },
        "confidence_set": None,
        "required_diagnostics": ["cluster_count", "sample_lineage"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_selection_sign_flip",
                "label": "忽略企业固定效应直接跑混合 OLS 导致补贴效应符号完全反转（正向选择偏误）",
                "metric": "coef",
                "target_name": "grant",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["grant"]),
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["grant"] - res["coef"]["grant"])
                    > max(2e-3, 1e-2 * abs(res["coef"]["grant"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": res["impl_a"],
            "impl_b": res["impl_b"],
            "max_abs_diff": res["max_abs_diff"],
            "max_rel_diff": res["max_rel_diff"],
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
