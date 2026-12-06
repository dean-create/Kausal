"""Build dual-implementation oracle for kb_a07_unit_jump_sentinel_cpi."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, write_oracle_pair

CASE_ID = "kb_a07_unit_jump_sentinel_cpi"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/dirty_unit_sentinel_cpi.xlsx", sheet_name="Sheet1").copy()
    df["x_num"] = pd.to_numeric(df["x_nominal"], errors="coerce")
    df.loc[df["x_num"] == -9999, "x_num"] = np.nan

    df["x_wan"] = np.where(df["unit_note"].astype(str).str.strip() == "元", df["x_num"] / 10000.0, df["x_num"])
    df["x_real"] = df["x_wan"] / (pd.to_numeric(df["cpi_base2014"], errors="coerce") / 100.0)

    clean = df.dropna(subset=["city_id", "year", "y", "x_real"]).copy()
    res = dual_feols_cluster(clean, "y", ["x_real"], fe_cols=["city_id", "year"], cluster_col="city_id")

    res_no_cpi = dual_feols_cluster(clean, "y", ["x_wan"], fe_cols=["city_id", "year"], cluster_col="city_id")
    res_no_unit = dual_feols_cluster(clean, "y", ["x_num"], fe_cols=["city_id", "year"], cluster_col="city_id")

    coef = res["coef"]["x_real"]
    se = res["se"]["x_real"]
    c_no_cpi = res_no_cpi["coef"]["x_wan"]
    c_no_unit = res_no_unit["coef"]["x_num"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 2, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "x_real",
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
        "required_diagnostics": ["sentinel_cleaning", "unit_jump_correction", "cpi_deflation"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "no_cpi_deflation",
                "label": "统一万元口径但未做 CPI 价格平减",
                "metric": "coef",
                "target_name": "x_real",
                "column_slot": None,
                "naive_value": c_no_cpi,
                "match_abs_tol": 0.01,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(c_no_cpi - coef) > max(1e-3, 0.01 * abs(coef))),
            },
            {
                "trap_id": "no_unit_conversion",
                "label": "未将元转换为万元直接回归",
                "metric": "coef",
                "target_name": "x_real",
                "column_slot": None,
                "naive_value": c_no_unit,
                "match_abs_tol": 0.01,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(c_no_unit - coef) > max(1e-3, 0.01 * abs(coef))),
            },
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
        {"case_id": CASE_ID, "nobs": res["nobs"], "clusters": res["clusters"]},
    )


if __name__ == "__main__":
    main()
