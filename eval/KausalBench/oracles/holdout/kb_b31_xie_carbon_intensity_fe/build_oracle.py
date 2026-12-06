from __future__ import annotations

from pathlib import Path
import sys

import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_feols_cluster,
    dual_ols_hc,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_b31_xie_carbon_intensity_fe"
DATA_PATH = REPO_ROOT / "data" / "数字经济对区域碳排放强度的影响效应及作用机制_谢云飞.dta"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    df = df.dropna(subset=["所属省份", "年份", "碳排放总量_百万吨", "地区生产总值_亿元"]).copy()
    df = df[df["地区生产总值_亿元"] > 0].copy()
    df["年份"] = df["年份"].astype(int)
    df["carbon_intensity"] = df["碳排放总量_百万吨"] / df["地区生产总值_亿元"]

    controls = [
        "城镇人口占总人口之比",
        "外商直接投资占GDP之比_回归填补",
        "进出口总额占GDP之比",
        "市场化指数",
    ]
    x_cols = ["数字经济水平_熵值法", *controls]
    res = dual_feols_cluster(df, "carbon_intensity", x_cols, ["所属省份", "年份"], cluster_col="所属省份")

    # Trap 1: using raw carbon total instead of carbon intensity
    trap_total = dual_feols_cluster(df, "碳排放总量_百万吨", x_cols, ["所属省份", "年份"], cluster_col="所属省份")
    # Trap 2: pooled OLS without province/year FE
    trap_ols = dual_ols_hc(df, "carbon_intensity", x_cols, cov_type="HC1")

    coef = res["coef"]["数字经济水平_熵值法"]
    se = res["se"]["数字经济水平_熵值法"]
    rel_tol, abs_tol = 1e-4, 1e-4

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {
            "nobs": res["nobs"],
            "nobs_tolerance": 0,
            "clusters": res["clusters"],
        },
        "targets": [
            {
                "name": "数字经济水平_熵值法",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["twfe_absorbed", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "raw_carbon_total_instead_of_intensity",
                "label": "直接使用碳排放总量而非除以GDP后的碳排放强度",
                "metric": "coef",
                "target_name": "数字经济水平_熵值法",
                "naive_value": trap_total["coef"]["数字经济水平_熵值法"],
                "exceeds_tolerance": bool(abs(trap_total["coef"]["数字经济水平_熵值法"] - coef) > max(abs_tol, rel_tol * abs(coef))),
            },
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "未控制省份与年份双向固定效应直接做混合 OLS",
                "metric": "coef",
                "target_name": "数字经济水平_熵值法",
                "naive_value": trap_ols["coef"]["数字经济水平_熵值法"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["数字经济水平_熵值法"] - coef) > max(abs_tol, rel_tol * abs(coef))),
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
