"""Build dual-implementation oracle for kb_a08_stata_value_label_trap."""
from __future__ import annotations
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_a08_stata_value_label_trap"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/stata_value_label_trap.dta", convert_categoricals=False).copy()
    clean = df[df["treat_code"].isin([1, 2])].copy()
    clean["treat"] = (clean["treat_code"] == 1).astype(float)

    res = dual_ols_hc(clean, "y", ["treat", "x"], cov_type="HC1")
    res_naive = dual_ols_hc(df, "y", ["treat_code", "x"], cov_type="HC1")

    coef = res["coef"]["treat"]
    se = res["se"]["treat"]
    naive_c = res_naive["coef"]["treat_code"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "treat",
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
        "required_diagnostics": ["stata_value_label_audit", "refusal_code_drop", "hc1_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "raw_treat_code_with_99",
                "label": "未读取 Stata 值标签直接将原始编码(1/2/99)作为连续变量回归",
                "metric": "coef",
                "target_name": "treat",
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
    write_oracle_pair(
        ORACLE_DIR,
        oracle,
        {"case_id": CASE_ID, "nobs": res["nobs"], "dropped_refused": int((df["treat_code"] == 99).sum())},
    )


if __name__ == "__main__":
    main()
