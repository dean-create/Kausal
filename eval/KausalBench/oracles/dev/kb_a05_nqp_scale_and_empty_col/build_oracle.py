"""Build dual-implementation oracle for kb_a05_nqp_scale_and_empty_col."""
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

CASE_ID = "kb_a05_nqp_scale_and_empty_col"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    nqp = load_readonly_table("data/企业新质生产力数据.xlsx", sheet_name="Sheet1")
    idx = load_readonly_table("data/新质生产力指数指标构建体系05-21年.xlsx", sheet_name="Sheet1")

    idx_clean = idx.dropna(axis=1, how="all").copy()
    for c in ["战略新兴行业从业人数", "在岗职工平均工资元", "人均GDP", "年份"]:
        idx_clean[c] = pd.to_numeric(idx_clean[c], errors="coerce")
    idx_clean = idx_clean.dropna(subset=["地区", "年份", "战略新兴行业从业人数", "在岗职工平均工资元", "人均GDP"])
    idx_clean = idx_clean[
        (idx_clean["战略新兴行业从业人数"] > 0)
        & (idx_clean["在岗职工平均工资元"] > 0)
        & (idx_clean["人均GDP"] > 0)
    ].copy()
    idx_clean["ln_gdp"] = np.log(idx_clean["人均GDP"])
    idx_clean["ln_wage"] = np.log(idx_clean["在岗职工平均工资元"])
    idx_clean["ln_emp"] = np.log(idx_clean["战略新兴行业从业人数"])

    yr_agg = (
        nqp.groupby("年份", as_index=False)
        .agg(yr_nqp_1000=("新质生产力*1000", "mean"), yr_nqp_raw=("新质生产力", "mean"))
    )
    merged = idx_clean.merge(yr_agg, on="年份", how="inner")

    res = dual_feols_cluster(
        merged, "ln_gdp", ["yr_nqp_1000", "ln_wage", "ln_emp"], fe_cols=["地区"], cluster_col="地区"
    )
    res_raw = dual_feols_cluster(
        merged, "ln_gdp", ["yr_nqp_raw", "ln_wage", "ln_emp"], fe_cols=["地区"], cluster_col="地区"
    )

    coef = res["coef"]["yr_nqp_1000"]
    se = res["se"]["yr_nqp_1000"]
    naive_c = res_raw["coef"]["yr_nqp_raw"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "yr_nqp_1000",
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
        "required_diagnostics": ["empty_column_cleanup", "scale_caliber_audit", "cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "wrong_scale_raw_nqp",
                "label": "误用原始新质生产力列替代千倍放大列导致系数放大1000倍",
                "metric": "coef",
                "target_name": "yr_nqp_1000",
                "column_slot": None,
                "naive_value": naive_c,
                "match_abs_tol": 1.0,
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
        {"case_id": CASE_ID, "nobs": res["nobs"], "clusters": res["clusters"]},
    )


if __name__ == "__main__":
    main()
