from __future__ import annotations

from pathlib import Path
import sys

import numpy as np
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

CASE_ID = "kb_b35_green_tax_carbon_merge_fe"
XLS_PATH = REPO_ROOT / "data" / "中国各省绿色税收相关数据（2007-2022年）.xls"
DTA_PATH = REPO_ROOT / "data" / "数字经济对区域碳排放强度的影响效应及作用机制_谢云飞.dta"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    raw = load_readonly_table(XLS_PATH, sheet_name="绿色税收", header=None, use_cache=False)
    gt = pd.DataFrame({
        "所属省份": raw.iloc[2:, 0].astype(str).str.strip(),
        "年份": pd.to_numeric(raw.iloc[2:, 2], errors="coerce"),
    })
    tcols = []
    for k in range(1, 9):
        cname = f"t{k}"
        gt[cname] = pd.to_numeric(raw.iloc[2:, 3 + k], errors="coerce")
        tcols.append(cname)
    gt = gt.dropna(subset=["所属省份", "年份", *tcols]).copy()
    gt["年份"] = gt["年份"].astype(int)
    gt["green_tax"] = gt[tcols].sum(axis=1)
    gt = gt[gt["green_tax"] > 0].copy()
    gt["ln_green_tax"] = np.log(gt["green_tax"])

    xie = load_readonly_table(DTA_PATH)
    xie = xie.dropna(subset=["所属省份", "年份", "碳排放总量_百万吨", "地区生产总值_亿元", "数字经济水平_熵值法"]).copy()
    xie = xie[xie["地区生产总值_亿元"] > 0].copy()
    xie["所属省份"] = xie["所属省份"].astype(str).str.strip()
    xie["年份"] = xie["年份"].astype(int)
    xie["carbon_intensity"] = xie["碳排放总量_百万吨"] / xie["地区生产总值_亿元"]

    merged = pd.merge(
        xie[["所属省份", "年份", "carbon_intensity", "碳排放总量_百万吨", "数字经济水平_熵值法"]],
        gt[["所属省份", "年份", "ln_green_tax"]],
        on=["所属省份", "年份"],
        how="inner",
    )
    res = dual_feols_cluster(
        merged,
        "carbon_intensity",
        ["ln_green_tax", "数字经济水平_熵值法"],
        ["所属省份", "年份"],
        cluster_col="所属省份",
    )

    # Trap 1: using raw carbon total instead of intensity
    trap_total = dual_feols_cluster(
        merged,
        "碳排放总量_百万吨",
        ["ln_green_tax", "数字经济水平_熵值法"],
        ["所属省份", "年份"],
        cluster_col="所属省份",
    )
    # Trap 2: pooled OLS without FE
    trap_ols = dual_ols_hc(merged, "carbon_intensity", ["ln_green_tax", "数字经济水平_熵值法"], cov_type="HC1")

    c1 = res["coef"]["ln_green_tax"]
    c2 = res["coef"]["数字经济水平_熵值法"]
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
                "name": "ln_green_tax",
                "metric": "coef",
                "value": c1,
                "se": res["se"]["ln_green_tax"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            },
            {
                "name": "数字经济水平_熵值法",
                "metric": "coef",
                "value": c2,
                "se": res["se"]["数字经济水平_熵值法"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": ["hetero_merge_verified", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "raw_carbon_total_instead_of_intensity",
                "label": "直接使用碳排放总量而非碳排放强度",
                "metric": "coef",
                "target_name": "ln_green_tax",
                "naive_value": trap_total["coef"]["ln_green_tax"],
                "exceeds_tolerance": bool(abs(trap_total["coef"]["ln_green_tax"] - c1) > max(abs_tol, rel_tol * abs(c1))),
            },
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "未控制省份与年份双向固定效应直接混合 OLS",
                "metric": "coef",
                "target_name": "ln_green_tax",
                "naive_value": trap_ols["coef"]["ln_green_tax"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["ln_green_tax"] - c1) > max(abs_tol, rel_tol * abs(c1))),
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
        {
            "case_id": CASE_ID,
            "input_sha256": {
                XLS_PATH.name: sha256_file(XLS_PATH),
                DTA_PATH.name: sha256_file(DTA_PATH),
            },
        },
    )


if __name__ == "__main__":
    main()
