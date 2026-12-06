"""Build dual-implementation oracle for kb_b14_moderation_group_diff."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
from scipy import stats

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_b14_moderation_group_diff"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/moderation_het.csv").copy()
    df["x_c"] = df["x"] - df["x"].mean()
    df["mod_c"] = df["mod"] - df["mod"].mean()
    df["x_c_mod_c"] = df["x_c"] * df["mod_c"]
    df["x_group"] = df["x"] * df["group_high"]

    res_mod = dual_ols_hc(df, "y", ["x_c", "mod_c", "x_c_mod_c", "ctrl"], cov_type="HC1")
    res_grp = dual_ols_hc(df, "y", ["x", "group_high", "x_group", "ctrl"], cov_type="HC1")
    # Naive trap: uncentered regression main effect of x vs centered main effect of x_c
    res_uncent = dual_ols_hc(df, "y", ["x", "mod", "x_c_mod_c", "ctrl"], cov_type="HC1")
    res_no_int = dual_ols_hc(df, "y", ["x", "mod", "ctrl"], cov_type="HC1")

    t_grp = res_grp["coef"]["x_group"] / res_grp["se"]["x_group"]
    p_grp = float(2.0 * (1.0 - stats.norm.cdf(abs(t_grp))))

    c_int = res_mod["coef"]["x_c_mod_c"]
    se_int = res_mod["se"]["x_c_mod_c"]
    c_xc = res_mod["coef"]["x_c"]
    se_xc = res_mod["se"]["x_c"]
    # Uncentered interaction x*mod gives a totally different main effect of x!
    df["x_mod_raw"] = df["x"] * df["mod"]
    res_raw_int = dual_ols_hc(df, "y", ["x", "mod", "x_mod_raw", "ctrl"], cov_type="HC1")
    naive_x_raw = res_raw_int["coef"]["x"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res_mod["nobs"], "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "x_c_mod_c",
                "metric": "coef",
                "value": c_int,
                "se": se_int,
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-3,
            },
            {
                "name": "x_c",
                "metric": "coef",
                "value": c_xc,
                "se": se_xc,
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-3,
            },
        ],
        "auxiliary_stats": [
            {"name": "group_diff_coef", "value": res_grp["coef"]["x_group"], "abs_tol": 1e-3, "rel_tol": 0.01},
            {"name": "group_diff_p", "value": p_grp, "abs_tol": 0.01, "rel_tol": 0.1},
        ],
        "confidence_set": None,
        "required_diagnostics": ["mean_centering_check", "group_difference_wald_test"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "uncentered_main_effect",
                "label": "未对调节变量去均值中心化导致主效应 x 系数严重偏离均值处边际效应",
                "metric": "coef",
                "target_name": "x_c",
                "column_slot": None,
                "naive_value": naive_x_raw,
                "match_abs_tol": 0.05,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_x_raw - c_xc) > max(1e-3, 0.01 * abs(c_xc))),
            }
        ],
        "cross_validation": {
            "impl_a": res_mod["impl_a"],
            "impl_b": res_mod["impl_b"],
            "max_abs_diff": max(res_mod["max_abs_diff"], res_grp["max_abs_diff"]),
            "max_rel_diff": max(res_mod["max_rel_diff"], res_grp["max_rel_diff"]),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": res_mod["nobs"], "group_diff_p": p_grp})


if __name__ == "__main__":
    main()
