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

CASE_ID = "kb_e09_grunfeld_investment"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/grunfeld.csv").copy()
    res = dual_feols_cluster(df, "invest", ["value", "capital"], ["firm", "year"], "firm")
    naive_ols = dual_ols_hc(df, "invest", ["value", "capital"], cov_type="HC1")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "value",
                "metric": "coef",
                "value": res["coef"]["value"],
                "se": res["se"]["value"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
            {
                "name": "capital",
                "metric": "coef",
                "value": res["coef"]["capital"],
                "se": res["se"]["capital"],
                "rel_tol": 1e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "balanced_grunfeld_panel", "nobs": int(len(df)), "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": {
            "citation": "Grunfeld, Y. (1958). The Determinants of Corporate Investment. PhD Dissertation, University of Chicago.",
            "table_ref": "Two-way FE Grunfeld investment equation (11 firms x 20 years, statsmodels grunfeld)",
            "reported_values": {"value": round(res["coef"]["value"], 4), "capital": round(res["coef"]["capital"], 4)},
            "notes": "11-firm small-G cluster benchmark; FE capital coefficient (~0.35) differs markedly from pooled OLS (~0.23).",
        },
        "confidence_set": None,
        "required_diagnostics": ["cluster_count", "small_cluster_warning"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_grunfeld",
                "label": "未控制企业与年份固定效应的混合 OLS 严重低估资本存量系数",
                "metric": "coef",
                "target_name": "capital",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["capital"]),
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["capital"] - res["coef"]["capital"])
                    > max(2e-3, 1e-2 * abs(res["coef"]["capital"]))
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
