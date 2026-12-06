from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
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

CASE_ID = "kb_b20_city_entrepreneur_fe"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    ent = load_readonly_table("data/每百人新创企业数2000-2021.xlsx", sheet_name="Sheet1")
    yb = load_readonly_table("data/中国城市统计年鉴面板数据1990-2022年.xlsx", sheet_name="面板数据")

    ent_s = ent[["年份", "行政代码", "每百人新创企业数"]].copy()
    yb_s = yb[["年份", "行政区划代码", "地区生产总值(万元)", "户籍人口(万人)"]].copy()
    ent_s["city_code"] = pd.to_numeric(ent_s["行政代码"], errors="coerce").astype("Int64")
    ent_s["year"] = pd.to_numeric(ent_s["年份"], errors="coerce").astype("Int64")
    yb_s["city_code"] = pd.to_numeric(yb_s["行政区划代码"], errors="coerce").astype("Int64")
    yb_s["year"] = pd.to_numeric(yb_s["年份"], errors="coerce").astype("Int64")

    merged = pd.merge(
        yb_s.dropna(subset=["city_code", "year"]).drop_duplicates(["city_code", "year"]),
        ent_s.dropna(subset=["city_code", "year"]).drop_duplicates(["city_code", "year"]),
        on=["city_code", "year"],
        how="inner",
    )
    for c in ["地区生产总值(万元)", "户籍人口(万人)", "每百人新创企业数"]:
        merged[c] = pd.to_numeric(merged[c], errors="coerce")
    clean = merged[(merged["地区生产总值(万元)"] > 0) & (merged["户籍人口(万人)"] > 0) & (merged["每百人新创企业数"] >= 0)].copy()
    clean["ln_gdp"] = np.log(clean["地区生产总值(万元)"])
    clean["ln_ent"] = np.log1p(clean["每百人新创企业数"])
    clean["ln_pop"] = np.log(clean["户籍人口(万人)"])

    res = dual_feols_cluster(clean, "ln_gdp", ["ln_ent", "ln_pop"], ["city_code", "year"], "city_code")
    naive_ols = dual_ols_hc(clean, "ln_gdp", ["ln_ent", "ln_pop"], cov_type="HC1")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "ln_ent",
                "metric": "coef",
                "value": res["coef"]["ln_ent"],
                "se": res["se"]["ln_ent"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
            {
                "name": "ln_pop",
                "metric": "coef",
                "value": res["coef"]["ln_pop"],
                "se": res["se"]["ln_pop"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 5}],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["cluster_count", "sample_lineage"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_entrepreneur",
                "label": "未控制城市与年份固定效应的混合 OLS 严重高估创业活跃度系数",
                "metric": "coef",
                "target_name": "ln_ent",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["ln_ent"]),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["ln_ent"] - res["coef"]["ln_ent"])
                    > max(1e-3, 1e-2 * abs(res["coef"]["ln_ent"]))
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
