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

CASE_ID = "kb_a10_city_yearbook_infra_merge"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    yb = load_readonly_table("data/中国城市统计年鉴面板数据1990-2022年.xlsx", sheet_name="面板数据")
    inf = load_readonly_table("data/全国地级市-数字基础设施测算+.xlsx", sheet_name="数字基础设施")

    yb_s = yb[["年份", "行政区划代码", "地区", "人均地区生产总值(元)", "户籍人口(万人)"]].copy()
    inf_s = inf[["年份", "城市", "行政区代码", "数字基础设施指数"]].copy()

    yb_s["city_code"] = pd.to_numeric(yb_s["行政区划代码"], errors="coerce").astype("Int64")
    yb_s["year"] = pd.to_numeric(yb_s["年份"], errors="coerce").astype("Int64")
    inf_s["city_code"] = pd.to_numeric(inf_s["行政区代码"], errors="coerce").astype("Int64")
    inf_s["year"] = pd.to_numeric(inf_s["年份"], errors="coerce").astype("Int64")

    merged = pd.merge(
        yb_s.dropna(subset=["city_code", "year"]).drop_duplicates(["city_code", "year"]),
        inf_s.dropna(subset=["city_code", "year"]).drop_duplicates(["city_code", "year"]),
        on=["city_code", "year"],
        how="inner",
    )
    for col in ["人均地区生产总值(元)", "户籍人口(万人)", "数字基础设施指数"]:
        merged[col] = pd.to_numeric(merged[col], errors="coerce")
    clean = merged[(merged["人均地区生产总值(元)"] > 0) & (merged["户籍人口(万人)"] > 0)].copy()
    clean["ln_pgdp"] = np.log(clean["人均地区生产总值(元)"])
    clean["ln_pop"] = np.log(clean["户籍人口(万人)"])

    res = dual_feols_cluster(clean, "ln_pgdp", ["数字基础设施指数", "ln_pop"], ["city_code", "year"], "city_code")

    # Naive trap: merge by raw city name ("北京" vs "北京市") -> loses almost all rows!
    yb_n = yb_s.dropna(subset=["地区", "year"]).copy()
    yb_n["city_name"] = yb_n["地区"].astype(str).str.strip()
    inf_n = inf_s.dropna(subset=["城市", "year"]).copy()
    inf_n["city_name"] = inf_n["城市"].astype(str).str.strip()
    naive_m = pd.merge(
        yb_n.drop_duplicates(["city_name", "year"]),
        inf_n.drop_duplicates(["city_name", "year"]),
        on=["city_name", "year"],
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
                "name": "数字基础设施指数",
                "metric": "coef",
                "value": res["coef"]["数字基础设施指数"],
                "se": res["se"]["数字基础设施指数"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            },
            {
                "name": "ln_pop",
                "metric": "coef",
                "value": res["coef"]["ln_pop"],
                "se": res["se"]["ln_pop"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "yearbook_rows", "nobs": int(len(yb_s)), "tol": 0},
            {"step": "infra_rows", "nobs": int(len(inf_s)), "tol": 0},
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
                "trap_id": "raw_city_name_merge",
                "label": "未按行政区划代码对齐而直接按原始城市名称字符串合并（‘北京’与‘北京市’失配）",
                "metric": "nobs",
                "target_name": "数字基础设施指数",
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
