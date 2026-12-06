from __future__ import annotations

from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_ols_hc,
    dual_tobit_left0,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_b36_tobit_fringe_benefits"
DATA_PATH = REPO_ROOT / "eval" / "KausalBench" / "datasets" / "public-classic" / "fringe.csv"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    x_cols = ["annearn", "exper", "tenure", "educ", "union", "married", "male"]
    res = dual_tobit_left0(df, "annbens", x_cols)

    # Trap 1: OLS on all observations (ignores left censoring at 0)
    trap_ols_all = dual_ols_hc(df, "annbens", x_cols, cov_type="HC1")
    # Trap 2: OLS on uncensored positive observations only (truncation bias)
    trap_ols_pos = dual_ols_hc(df[df["annbens"] > 0], "annbens", x_cols, cov_type="HC1")

    c_union = res["coef"]["union"]
    rel_tol, abs_tol = 1e-3, 1e-3

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": res["nobs"],
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": [
            {
                "name": "annearn",
                "metric": "coef",
                "value": res["coef"]["annearn"],
                "se": res["se"]["annearn"],
                "rel_tol": rel_tol,
                "abs_tol": 1e-4,
                "se_rel_tol": 5e-3,
                "se_abs_tol": 1e-4,
            },
            {
                "name": "union",
                "metric": "coef",
                "value": c_union,
                "se": res["se"]["union"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 5e-3,
                "se_abs_tol": 1e-2,
            },
            {
                "name": "educ",
                "metric": "coef",
                "value": res["coef"]["educ"],
                "se": res["se"]["educ"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 5e-3,
                "se_abs_tol": 1e-2,
            },
        ],
        "auxiliary_stats": [
            {"name": "censored_share", "value": res["censored_share"], "abs_tol": 1e-4, "rel_tol": 1e-3},
            {"name": "sigma", "value": res["sigma"], "abs_tol": 1e-2, "rel_tol": 1e-3},
        ],
        "confidence_set": None,
        "required_diagnostics": ["left_censored_share_reported", "tobit_mle_converged"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_all_ignores_censoring",
                "label": "忽略左删失直接对全样本做 OLS 导致系数向零衰减",
                "metric": "coef",
                "target_name": "union",
                "naive_value": trap_ols_all["coef"]["union"],
                "exceeds_tolerance": bool(abs(trap_ols_all["coef"]["union"] - c_union) > max(abs_tol, rel_tol * abs(c_union))),
            },
            {
                "trap_id": "ols_positive_only_truncation_bias",
                "label": "仅保留 annbens > 0 样本做 OLS 造成截断偏误",
                "metric": "coef",
                "target_name": "union",
                "naive_value": trap_ols_pos["coef"]["union"],
                "exceeds_tolerance": bool(abs(trap_ols_pos["coef"]["union"] - c_union) > max(abs_tol, rel_tol * abs(c_union))),
            },
        ],
        "cross_validation": {
            "impl_a": res["impl_a"],
            "impl_b": res["impl_b"],
            "max_abs_diff": res["max_abs_diff"],
            "max_rel_diff": res["max_rel_diff"],
        },
    }
    assert_precision_and_traps(oracle_doc)
    write_oracle_pair(
        ORACLE_DIR,
        oracle_doc,
        {"case_id": CASE_ID, "input_sha256": {DATA_PATH.name: sha256_file(DATA_PATH)}},
    )


if __name__ == "__main__":
    main()
