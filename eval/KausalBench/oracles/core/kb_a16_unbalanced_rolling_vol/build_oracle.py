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

CASE_ID = "kb_a16_unbalanced_rolling_vol"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/unbalanced_gap_panel.csv")
    df = df.sort_values(["firm_id", "year"]).reset_index(drop=True)

    # Strict calendar (t-2, t-1, t) 3-year rolling mean
    l1 = df[["firm_id", "year", "x"]].copy()
    l1["year"] = l1["year"] + 1
    l1 = l1.rename(columns={"x": "x_l1"})

    l2 = df[["firm_id", "year", "x"]].copy()
    l2["year"] = l2["year"] + 2
    l2 = l2.rename(columns={"x": "x_l2"})

    strict_df = df.merge(l1, on=["firm_id", "year"], how="left").merge(l2, on=["firm_id", "year"], how="left")
    strict_df["x_roll3"] = (strict_df["x"] + strict_df["x_l1"] + strict_df["x_l2"]) / 3.0

    res = dual_feols_cluster(strict_df, "y", ["x_roll3"], ["firm_id", "year"], "firm_id")

    # Naive trap: row-based rolling(3) ignoring missing years
    naive_df = df.copy()
    naive_df["x_roll3"] = naive_df.groupby("firm_id")["x"].transform(lambda s: s.rolling(3).mean())
    naive_res = dual_feols_cluster(naive_df, "y", ["x_roll3"], ["firm_id", "year"], "firm_id")

    b_true = res["coef"]["x_roll3"]
    b_naive = naive_res["coef"]["x_roll3"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "x_roll3",
                "metric": "coef",
                "value": b_true,
                "se": res["se"]["x_roll3"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            }
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "raw_panel_rows", "nobs": int(len(df)), "tol": 0},
            {"step": "strict_3yr_consecutive_sample", "nobs": int(res["nobs"]), "tol": 0},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["calendar_gap_check", "sample_lineage"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "row_based_rolling3_across_gaps",
                "label": "直接使用按行 rolling(3) 跨越缺失年份计算滚动均值",
                "metric": "nobs",
                "target_name": "x_roll3",
                "column_slot": None,
                "naive_value": int(naive_res["nobs"]),
                "match_abs_tol": 10.0,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_res["nobs"] - res["nobs"]) > 20),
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
