"""Build dual-implementation oracle for kb_a01_did_multisheet_readable."""
from __future__ import annotations
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_a01_did_multisheet_readable"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("data/did.xlsx", sheet_name="Data_可读")
    y_col = "创新指数"
    x_cols = ["did", "经济发展水平", "金融发展程度", "城镇化水平", "政府干预程度", "人口规模"]
    res = dual_feols_cluster(df, y_col, x_cols, fe_cols=["地区", "year"], cluster_col="地区")
    naive_ols = dual_ols_hc(df, y_col, x_cols, cov_type="HC1")

    coef = res["coef"]["did"]
    se = res["se"]["did"]
    naive_coef = naive_ols["coef"]["did"]
    exceeds = abs(naive_coef - coef) > max(1e-3, 0.01 * abs(coef))

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "did",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-3,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["sheet_selection_audit", "fe_absorption", "cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "未控制地区与年份双向固定效应直接跑混池 OLS",
                "metric": "coef",
                "target_name": "did",
                "column_slot": None,
                "naive_value": naive_coef,
                "match_abs_tol": 1e-2,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(exceeds),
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
    write_oracle_pair(
        ORACLE_DIR,
        oracle,
        {"case_id": CASE_ID, "sheet": "Data_可读", "nobs": res["nobs"], "clusters": res["clusters"]},
    )


if __name__ == "__main__":
    main()
