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
    dual_fe_iv_2sls,
    dual_feols_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_b19_city_bartik_2sls"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    de = load_readonly_table("data/数字经济测算指标（1990-2021年）.xlsx", sheet_name="sheet1")
    yb = load_readonly_table("data/中国城市统计年鉴面板数据1990-2022年.xlsx", sheet_name="面板数据")

    de = de[["行政区划代码", "年份", "邮电业务总量(亿元)", "电信业务总量(亿元)", "移动电话年末用户(万户)"]].copy()
    de["prov_code"] = pd.to_numeric(de["行政区划代码"], errors="coerce").astype("Int64")
    de["year"] = pd.to_numeric(de["年份"], errors="coerce").astype("Int64")
    for c in ["邮电业务总量(亿元)", "电信业务总量(亿元)", "移动电话年末用户(万户)"]:
        de[c] = pd.to_numeric(de[c], errors="coerce")

    base = de[de["year"] == 1990][["prov_code", "邮电业务总量(亿元)"]].dropna().copy()
    base = base[base["邮电业务总量(亿元)"] > 0].drop_duplicates("prov_code")
    base["base_1990"] = np.log(base["邮电业务总量(亿元)"])

    nat = de[(de["year"] >= 2001) & (de["year"] <= 2015)].groupby("year", as_index=False)["移动电话年末用户(万户)"].sum()
    nat["nat_mobile_t"] = np.log(nat["移动电话年末用户(万户)"])

    de_win = de[(de["year"] >= 2001) & (de["year"] <= 2015) & (de["电信业务总量(亿元)"] > 0)].copy()
    de_win["ln_telecom"] = np.log(de_win["电信业务总量(亿元)"])
    de_win = de_win.merge(base[["prov_code", "base_1990"]], on="prov_code", how="inner")
    de_win = de_win.merge(nat[["year", "nat_mobile_t"]], on="year", how="inner")
    de_win["bartik_iv"] = de_win["base_1990"] * de_win["nat_mobile_t"]

    yb_s = yb[["年份", "行政区划代码", "人均地区生产总值(元)", "户籍人口(万人)"]].copy()
    yb_s["city_code"] = pd.to_numeric(yb_s["行政区划代码"], errors="coerce").astype("Int64")
    yb_s["year"] = pd.to_numeric(yb_s["年份"], errors="coerce").astype("Int64")
    yb_s["prov_code"] = (yb_s["city_code"] // 10000) * 10000
    for c in ["人均地区生产总值(元)", "户籍人口(万人)"]:
        yb_s[c] = pd.to_numeric(yb_s[c], errors="coerce")
    yb_s = yb_s[(yb_s["year"] >= 2001) & (yb_s["year"] <= 2015) & (yb_s["人均地区生产总值(元)"] > 0) & (yb_s["户籍人口(万人)"] > 0)].copy()
    yb_s["ln_pgdp"] = np.log(yb_s["人均地区生产总值(元)"])
    yb_s["ln_pop"] = np.log(yb_s["户籍人口(万人)"])

    merged = pd.merge(
        yb_s.drop_duplicates(["city_code", "year"]),
        de_win[["prov_code", "year", "ln_telecom", "bartik_iv"]].drop_duplicates(["prov_code", "year"]),
        on=["prov_code", "year"],
        how="inner",
    )

    iv = dual_fe_iv_2sls(merged, "ln_pgdp", "ln_telecom", "bartik_iv", ["ln_pop"], ["city_code", "year"], "prov_code")
    naive_ols = dual_feols_cluster(merged, "ln_pgdp", ["ln_telecom", "ln_pop"], ["city_code", "year"], "prov_code")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": iv["nobs"], "nobs_tolerance": 5, "clusters": iv["clusters"]},
        "targets": [
            {
                "name": "ln_telecom",
                "metric": "coef",
                "value": iv["coef"]["ln_telecom"],
                "se": iv["se"]["ln_telecom"],
                "rel_tol": 2e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            }
        ],
        "columns": None,
        "sample_lineage": [{"step": "iv_estimation_sample", "nobs": int(iv["nobs"]), "tol": 5}],
        "auxiliary_stats": [
            {"name": "first_stage_f", "value": float(iv["first_stage_f"]), "abs_tol": 0.5, "rel_tol": 0.05}
        ],
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["first_stage_f", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "twfe_ols_endogeneity",
                "label": "直接使用 TWFE OLS 替代 Bartik 2SLS 估计",
                "metric": "coef",
                "target_name": "ln_telecom",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["ln_telecom"]),
                "match_abs_tol": 2e-3,
                "match_rel_tol": 2e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["ln_telecom"] - iv["coef"]["ln_telecom"])
                    > max(2e-3, 2e-2 * abs(iv["coef"]["ln_telecom"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": iv["impl_a"],
            "impl_b": iv["impl_b"],
            "max_abs_diff": iv["max_abs_diff"],
            "max_rel_diff": iv["max_rel_diff"],
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
