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
    dual_iv_2sls,
    write_oracle_pair,
)

CASE_ID = "kb_b28_dynamic_panel_ah_gmm"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/dynamic_panel_ab.csv").sort_values(["firm_id", "year"]).copy()
    g = df.groupby("firm_id")
    df["L1_y"] = g["y"].shift(1)
    df["L2_y"] = g["y"].shift(2)
    df["L1_x"] = g["x"].shift(1)
    df["dy"] = df["y"] - df["L1_y"]
    df["d_L1_y"] = df["L1_y"] - df["L2_y"]
    df["dx"] = df["x"] - df["L1_x"]

    ah_df = df.dropna(subset=["dy", "d_L1_y", "dx", "L2_y"]).reset_index(drop=True)
    iv = dual_iv_2sls(ah_df, "dy", "d_L1_y", ["L2_y"], ["dx"], cluster_col="firm_id")

    # Naive trap: static Within-FE dynamic panel -> severe Nickell downward bias on rho!
    fe_naive = dual_feols_cluster(df, "y", ["L1_y", "x"], ["firm_id"], "firm_id")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": iv["nobs"], "nobs_tolerance": 0, "clusters": iv["clusters"]},
        "targets": [
            {
                "name": "d_L1_y",
                "metric": "coef",
                "value": iv["coef"]["d_L1_y"],
                "se": iv["se"]["d_L1_y"],
                "rel_tol": 1.5e-2,
                "abs_tol": 5e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 1e-2,
            }
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "raw_panel_rows", "nobs": int(len(df)), "tol": 0},
            {"step": "first_diff_iv_rows", "nobs": int(iv["nobs"]), "tol": 0},
        ],
        "auxiliary_stats": [
            {"name": "first_stage_f", "value": float(iv["first_stage_f"]), "abs_tol": 0.5, "rel_tol": 0.05}
        ],
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["nickell_bias_check", "first_stage_f"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "within_fe_nickell_bias",
                "label": "短面板动态模型直接用静态 Within-FE 导致严重 Nickell 向下偏误",
                "metric": "coef",
                "target_name": "d_L1_y",
                "column_slot": None,
                "naive_value": float(fe_naive["coef"]["L1_y"]),
                "match_abs_tol": 5e-3,
                "match_rel_tol": 1.5e-2,
                "exceeds_tolerance": bool(
                    abs(fe_naive["coef"]["L1_y"] - iv["coef"]["d_L1_y"])
                    > max(5e-3, 1.5e-2 * abs(iv["coef"]["d_L1_y"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": iv["impl_a"],
            "impl_b": iv["impl_b"],
            "max_abs_diff": iv["max_abs_diff"],
            "max_rel_diff": iv["max_rel_diff"],
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
