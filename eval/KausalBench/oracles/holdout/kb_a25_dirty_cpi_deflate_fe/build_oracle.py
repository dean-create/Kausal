from __future__ import annotations

from pathlib import Path
import sys

import numpy as np
import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file
from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_feols_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_a25_dirty_cpi_deflate_fe"
DATA_PATH = REPO_ROOT / "eval" / "KausalBench" / "datasets" / "public-synth" / "dirty_unit_sentinel_cpi.xlsx"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH, sheet_name="Sheet1", header=0)
    work = df.copy()
    work["x_num"] = pd.to_numeric(work["x_nominal"], errors="coerce")
    work.loc[work["x_num"] == -9999, "x_num"] = np.nan
    work["x_wan"] = np.where(work["unit_note"].astype(str).str.strip() == "元", work["x_num"] / 10000.0, work["x_num"])
    work["x_real"] = work["x_wan"] / (pd.to_numeric(work["cpi_base2014"], errors="coerce") / 100.0)

    res = dual_feols_cluster(work, "y", ["x_real"], ["city_id", "year"], cluster_col="city_id")

    # Trap 1: cleaning sentinels & units, but forgetting CPI deflation
    trap_no_cpi = dual_feols_cluster(work, "y", ["x_wan"], ["city_id", "year"], cluster_col="city_id")
    # Trap 2: forgetting unit conversion & sentinel -9999
    work_naive = df.copy()
    work_naive["x_raw"] = pd.to_numeric(work_naive["x_nominal"], errors="coerce")
    trap_raw = dual_feols_cluster(work_naive, "y", ["x_raw"], ["city_id", "year"], cluster_col="city_id")

    coef = res["coef"]["x_real"]
    se = res["se"]["x_real"]
    rel_tol, abs_tol = 1e-4, 1e-4

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": res["nobs"],
            "nobs_tolerance": 0,
            "clusters": res["clusters"],
        },
        "targets": [
            {
                "name": "x_real",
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
        "required_diagnostics": ["sentinels_cleaned", "unit_jump_unified", "cpi_deflated", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "forgot_cpi_deflation",
                "label": "统一了元/万元量纲与哨兵值但漏做 CPI 平减",
                "metric": "coef",
                "target_name": "x_real",
                "naive_value": trap_no_cpi["coef"]["x_wan"],
                "exceeds_tolerance": bool(abs(trap_no_cpi["coef"]["x_wan"] - coef) > max(abs_tol, rel_tol * abs(coef))),
            },
            {
                "trap_id": "raw_uncleaned_x_nominal",
                "label": "未处理 -9999 哨兵值与元/万元量纲跳变直接回归",
                "metric": "coef",
                "target_name": "x_real",
                "naive_value": trap_raw["coef"]["x_raw"],
                "exceeds_tolerance": bool(abs(trap_raw["coef"]["x_raw"] - coef) > max(abs_tol, rel_tol * abs(coef))),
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
            "input_sha256": {DATA_PATH.name: sha256_file(DATA_PATH)},
        },
    )


if __name__ == "__main__":
    main()
