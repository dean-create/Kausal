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
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_a22_city_energy_std_coal_calc"
DATA_PATH = REPO_ROOT / "data" / "地级市能源消耗（电、煤气天然气、液化石油）能源效率测算2006-2021年.xlsx"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH, sheet_name="Sheet1", header=0)
    c_elec = "全社会用电量万千瓦时"
    c_gas = "人工煤气和天然气供气总量万立方米市辖区"
    c_lpg = "液化石油气供气总量吨市辖区"
    work = pd.DataFrame({
        "city": df["城市"].astype(str).str.strip(),
        "year": pd.to_numeric(df["年度"], errors="coerce"),
        "elec": pd.to_numeric(df[c_elec], errors="coerce"),
        "gas": pd.to_numeric(df[c_gas], errors="coerce"),
        "lpg": pd.to_numeric(df[c_lpg], errors="coerce"),
        "gdp": pd.to_numeric(df["实际GDP"], errors="coerce"),
    }).dropna()
    work["std_coal"] = 1.229 * work["elec"] + 13.3 * work["gas"] + 1.7143 * work["lpg"]
    work["raw_sum"] = work["elec"] + work["gas"] + work["lpg"]
    work = work[(work["std_coal"] > 0) & (work["raw_sum"] > 0) & (work["gdp"] > 0)].copy()
    work["year"] = work["year"].astype(int)
    work["ln_coal"] = np.log(work["std_coal"])
    work["ln_raw_sum"] = np.log(work["raw_sum"])
    work["ln_gdp"] = np.log(work["gdp"])

    res = dual_feols_cluster(work, "ln_coal", ["ln_gdp"], ["city", "year"], cluster_col="city")

    # Trap 1: summing raw physical quantities without standard-coal conversion factors
    trap_raw = dual_feols_cluster(work, "ln_raw_sum", ["ln_gdp"], ["city", "year"], cluster_col="city")
    # Trap 2: pooled OLS without city/year FE
    trap_ols = dual_ols_hc(work, "ln_coal", ["ln_gdp"], cov_type="HC1")

    coef = res["coef"]["ln_gdp"]
    se = res["se"]["ln_gdp"]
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
                "name": "ln_gdp",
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
        "required_diagnostics": ["std_coal_conversion_verified", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "raw_physical_sum_no_std_coal",
                "label": "未乘折标准煤物理系数直接将电/气/液化石油气实物量相加",
                "metric": "coef",
                "target_name": "ln_gdp",
                "naive_value": trap_raw["coef"]["ln_gdp"],
                "exceeds_tolerance": bool(abs(trap_raw["coef"]["ln_gdp"] - coef) > max(abs_tol, rel_tol * abs(coef))),
            },
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "未控制城市与年度双向固定效应直接做混合 OLS",
                "metric": "coef",
                "target_name": "ln_gdp",
                "naive_value": trap_ols["coef"]["ln_gdp"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["ln_gdp"] - coef) > max(abs_tol, rel_tol * abs(coef))),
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
