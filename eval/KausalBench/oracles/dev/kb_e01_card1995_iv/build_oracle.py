"""Build dual-implementation oracle for kb_e01_card1995_iv."""
from __future__ import annotations
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_iv_2sls, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_e01_card1995_iv"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/card1995.csv")
    exog = [
        "exper", "expersq", "black", "smsa", "south", "smsa66",
        "reg662", "reg663", "reg664", "reg665", "reg666", "reg667", "reg668", "reg669",
    ]
    res = dual_iv_2sls(df, "lwage", "educ", ["nearc4"], exog)
    naive_ols = dual_ols_hc(df, "lwage", ["educ", *exog], cov_type="HC1")

    coef = res["coef"]["educ"]
    se = res["se"]["educ"]
    naive_c = naive_ols["coef"]["educ"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "educ",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 2e-3,
            }
        ],
        "auxiliary_stats": [
            {"name": "first_stage_f", "value": res["first_stage_f"], "abs_tol": 0.5, "rel_tol": 0.05},
        ],
        "published_benchmark": {
            "citation": "Card, D. (1995). Using Geographic Variation in College Proximity to Estimate the Return to Schooling. NBER Working Paper 4483.",
            "table_ref": "Table 3, Column (5)",
            "reported_values": {"educ_iv": 0.132, "se": 0.055, "nobs": 3010},
            "notes": "Classic 2SLS return to schooling using nearc4 as instrument for educ.",
        },
        "confidence_set": None,
        "required_diagnostics": ["first_stage_f", "ols_vs_iv_comparison"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_ignoring_endogeneity",
                "label": "忽略能力遗漏变量内生性直接汇报 OLS 教育回报率",
                "metric": "coef",
                "target_name": "educ",
                "column_slot": None,
                "naive_value": naive_c,
                "match_abs_tol": 0.01,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_c - coef) > max(1e-3, 0.01 * abs(coef))),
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
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": res["nobs"], "first_stage_f": res["first_stage_f"]})


if __name__ == "__main__":
    main()
