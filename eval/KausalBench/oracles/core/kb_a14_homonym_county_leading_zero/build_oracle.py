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

CASE_ID = "kb_a14_homonym_county_leading_zero"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    left = load_readonly_table("datasets/public-synth/merge_homonym_left.xlsx", sheet_name="Sheet1")
    right = load_readonly_table("datasets/public-synth/merge_homonym_right.xlsx", sheet_name="Sheet1")

    left = left.copy()
    right = right.copy()
    left["code_key"] = left["code_str"].astype(str).str.strip().str.replace(r"\.0$", "", regex=True).str.zfill(6)
    right["code_key"] = pd.to_numeric(right["code_int"], errors="coerce").astype("Int64").astype(str).str.zfill(6)
    left["year"] = pd.to_numeric(left["year"], errors="coerce").astype(int)
    right["year"] = pd.to_numeric(right["year"], errors="coerce").astype(int)

    merged = pd.merge(left, right[["code_key", "year", "x"]], on=["code_key", "year"], how="inner")
    res = dual_feols_cluster(merged, "y", ["x", "z"], ["code_key", "year"], "code_key")

    # Naive trap: merge by (county, year) causing Cartesian explosion across homonym counties
    naive_m = pd.merge(left, right[["county", "year", "x"]], on=["county", "year"], how="inner")
    naive_res = dual_feols_cluster(naive_m, "y", ["x", "z"], ["code_key", "year"], "code_key")

    b_true = res["coef"]["x"]
    b_naive = naive_res["coef"]["x"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "x",
                "metric": "coef",
                "value": b_true,
                "se": res["se"]["x"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
            {
                "name": "z",
                "metric": "coef",
                "value": res["coef"]["z"],
                "se": res["se"]["z"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "left_rows", "nobs": int(len(left)), "tol": 0},
            {"step": "right_rows", "nobs": int(len(right)), "tol": 0},
            {"step": "exact_code_merge_rows", "nobs": int(len(merged)), "tol": 0},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["sample_lineage", "merge_uniqueness", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "homonym_county_cartesian_merge",
                "label": "按重名区县 (county, year) 多对多合并导致样本膨胀与系数衰减偏误",
                "metric": "coef",
                "target_name": "x",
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
