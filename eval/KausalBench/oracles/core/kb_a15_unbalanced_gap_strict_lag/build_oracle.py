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
    write_oracle_pair,
)

CASE_ID = "kb_a15_unbalanced_gap_strict_lag"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/unbalanced_gap_panel.csv")
    df = df.sort_values(["firm_id", "year"]).reset_index(drop=True)

    # Strict calendar t-1 lag via self-merge on (firm_id, year - 1)
    lag_tbl = df[["firm_id", "year", "x"]].copy()
    lag_tbl["year"] = lag_tbl["year"] + 1
    lag_tbl = lag_tbl.rename(columns={"x": "L1_x"})
    strict_df = pd.merge(df, lag_tbl, on=["firm_id", "year"], how="left")

    res = dual_feols_cluster(strict_df, "y", ["L1_x"], ["firm_id", "year"], "firm_id")

    # Naive trap: groupby shift(1) across calendar gaps
    naive_df = df.copy()
    naive_df["L1_x"] = naive_df.groupby("firm_id")["x"].shift(1)
    naive_res = dual_feols_cluster(naive_df, "y", ["L1_x"], ["firm_id", "year"], "firm_id")

    b_true = res["coef"]["L1_x"]
    b_naive = naive_res["coef"]["L1_x"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "L1_x",
                "metric": "coef",
                "value": b_true,
                "se": res["se"]["L1_x"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            }
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "raw_panel_rows", "nobs": int(len(df)), "tol": 0},
            {"step": "strict_t_minus_1_sample", "nobs": int(res["nobs"]), "tol": 0},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["calendar_gap_check", "sample_lineage", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "groupby_shift_across_gaps",
                "label": "直接使用 groupby.shift(1) 跨越缺失年份错位滞后",
                "metric": "coef",
                "target_name": "L1_x",
                "column_slot": None,
                "naive_value": float(b_naive),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(b_naive - b_true) > max(1e-3, 1e-2 * abs(b_true))),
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
