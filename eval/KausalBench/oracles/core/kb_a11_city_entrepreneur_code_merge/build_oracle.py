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
    write_oracle_pair,
)

CASE_ID = "kb_a11_city_entrepreneur_code_merge"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    yb = load_readonly_table("data/中国城市统计年鉴面板数据1990-2022年.xlsx", sheet_name="面板数据")
    ent = load_readonly_table("data/每百人新创企业数2000-2021.xlsx", sheet_name="Sheet1")

    yb_s = yb[["年份", "行政区划代码", "地区", "人均地区生产总值(元)", "第二产业增加值占GDP比重(%)"]].copy()
    ent_s = ent[["年份", "行政代码", "地区", "每百人新创企业数"]].copy()

    yb_s["city_code"] = pd.to_numeric(yb_s["行政区划代码"], errors="coerce").astype("Int64")
    yb_s["year"] = pd.to_numeric(yb_s["年份"], errors="coerce").astype("Int64")
    ent_s["city_code"] = pd.to_numeric(ent_s["行政代码"], errors="coerce").astype("Int64")
    ent_s["year"] = pd.to_numeric(ent_s["年份"], errors="coerce").astype("Int64")

    merged = pd.merge(
        yb_s.dropna(subset=["city_code", "year"]).drop_duplicates(["city_code", "year"]),
        ent_s.dropna(subset=["city_code", "year"]).drop_duplicates(["city_code", "year"]),
        on=["city_code", "year"],
        how="inner",
    )
    for col in ["人均地区生产总值(元)", "第二产业增加值占GDP比重(%)", "每百人新创企业数"]:
        merged[col] = pd.to_numeric(merged[col], errors="coerce")
    clean = merged[(merged["人均地区生产总值(元)"] > 0) & (merged["每百人新创企业数"] >= 0)].copy()
    clean["ln_pgdp"] = np.log(clean["人均地区生产总值(元)"])
    clean["ln_ent"] = np.log1p(clean["每百人新创企业数"])
    clean["sec_share"] = clean["第二产业增加值占GDP比重(%)"]

    res = dual_feols_cluster(clean, "ln_pgdp", ["ln_ent", "sec_share"], ["city_code", "year"], "city_code")

    # Naive trap: merge on raw string `地区` ("北京" vs "北京市")
    yb_n = yb_s.dropna(subset=["地区", "year"]).copy()
    yb_n["d_str"] = yb_n["地区"].astype(str).str.strip()
    ent_n = ent_s.dropna(subset=["地区", "year"]).copy()
    ent_n["d_str"] = ent_n["地区"].astype(str).str.strip()
    naive_m = pd.merge(
        yb_n.drop_duplicates(["d_str", "year"]),
        ent_n.drop_duplicates(["d_str", "year"]),
        on=["d_str", "year"],
        how="inner",
    )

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
                "name": "sec_share",
                "metric": "coef",
                "value": res["coef"]["sec_share"],
                "se": res["se"]["sec_share"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 2e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "yearbook_rows", "nobs": int(len(yb_s)), "tol": 0},
            {"step": "entrepreneur_rows", "nobs": int(len(ent_s)), "tol": 0},
            {"step": "code_merged_rows", "nobs": int(len(merged)), "tol": 5},
            {"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 5},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["sample_lineage", "cluster_count", "merge_key_alignment"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "raw_region_name_merge",
                "label": "未按异名行政区划代码合并而直接按地区名称字符串合并",
                "metric": "nobs",
                "target_name": "ln_ent",
                "column_slot": None,
                "naive_value": int(len(naive_m)),
                "match_abs_tol": 50.0,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(len(naive_m) - res["nobs"]) > 100),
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
