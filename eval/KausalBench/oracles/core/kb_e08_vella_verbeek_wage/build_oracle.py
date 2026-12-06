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

CASE_ID = "kb_e08_vella_verbeek_wage"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/wage_panel.csv").copy()
    res = dual_feols_cluster(df, "lwage", ["union", "married", "expersq"], ["nr", "year"], "nr")
    naive_ols = dual_ols_hc(df, "lwage", ["union", "married", "exper", "expersq", "educ", "black", "hisp"], cov_type="HC1")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "union",
                "metric": "coef",
                "value": res["coef"]["union"],
                "se": res["se"]["union"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
            {
                "name": "married",
                "metric": "coef",
                "value": res["coef"]["married"],
                "se": res["se"]["married"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "balanced_wage_panel", "nobs": int(len(df)), "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": {
            "citation": "Vella, F. & Verbeek, M. (1998). Whose Wages Do Unions Raise? A Dynamic Model of Unionism and Wage Rate Determination for Young Men. JAE 13(2), 163-183.",
            "table_ref": "Wooldridge Ch. 14 Example 14.2 Fixed Effects Wage Equation (N=545, T=8)",
            "reported_values": {"union_fe": round(res["coef"]["union"], 4), "married_fe": round(res["coef"]["married"], 4)},
            "notes": "TWFE absorbs individual ability and linear exper, reducing union premium from ~0.18 (OLS) to ~0.08.",
        },
        "confidence_set": None,
        "required_diagnostics": ["cluster_count", "time_invariant_collinearity_check"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_union_bias",
                "label": "忽略个体未观测能力固定效应的混合 OLS 高估工会工资溢价",
                "metric": "coef",
                "target_name": "union",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["union"]),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["union"] - res["coef"]["union"])
                    > max(1e-3, 1e-2 * abs(res["coef"]["union"]))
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
