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

CASE_ID = "kb_d08_city_bartik_iv_chain"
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

    c1 = dual_feols_cluster(merged, "ln_pgdp", ["ln_telecom", "ln_pop"], ["city_code", "year"], "prov_code")
    c2 = dual_feols_cluster(merged, "ln_telecom", ["bartik_iv", "ln_pop"], ["city_code", "year"], "prov_code")
    c3 = dual_fe_iv_2sls(merged, "ln_pgdp", "ln_telecom", "bartik_iv", ["ln_pop"], ["city_code", "year"], "prov_code")

    max_abs = max(c1["max_abs_diff"], c2["max_abs_diff"], c3["max_abs_diff"])
    max_rel = max(c1["max_rel_diff"], c2["max_rel_diff"], c3["max_rel_diff"])

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": c3["nobs"], "nobs_tolerance": 5, "clusters": c3["clusters"]},
        "targets": [],
        "columns": [
            {
                "slot_id": "col1_ols_twfe",
                "label": "TWFE OLS",
                "sample": {"nobs": c1["nobs"], "nobs_tolerance": 5, "clusters": c1["clusters"]},
                "targets": [
                    {
                        "name": "ln_telecom",
                        "metric": "coef",
                        "value": c1["coef"]["ln_telecom"],
                        "se": c1["se"]["ln_telecom"],
                        "rel_tol": 1e-2,
                        "abs_tol": 1e-3,
                        "se_rel_tol": 5e-2,
                        "se_abs_tol": 5e-3,
                    }
                ],
            },
            {
                "slot_id": "col2_iv_first_stage",
                "label": "2SLS First Stage",
                "sample": {"nobs": c2["nobs"], "nobs_tolerance": 5, "clusters": c2["clusters"]},
                "targets": [
                    {
                        "name": "bartik_iv",
                        "metric": "coef",
                        "value": c2["coef"]["bartik_iv"],
                        "se": c2["se"]["bartik_iv"],
                        "rel_tol": 1e-2,
                        "abs_tol": 1e-3,
                        "se_rel_tol": 5e-2,
                        "se_abs_tol": 5e-3,
                    }
                ],
            },
            {
                "slot_id": "col3_iv_second_stage",
                "label": "2SLS Second Stage",
                "sample": {"nobs": c3["nobs"], "nobs_tolerance": 5, "clusters": c3["clusters"]},
                "targets": [
                    {
                        "name": "ln_telecom",
                        "metric": "coef",
                        "value": c3["coef"]["ln_telecom"],
                        "se": c3["se"]["ln_telecom"],
                        "rel_tol": 2e-2,
                        "abs_tol": 2e-3,
                        "se_rel_tol": 5e-2,
                        "se_abs_tol": 5e-3,
                    }
                ],
            },
        ],
        "sample_lineage": [
            {"step": "merged_city_prov_rows", "nobs": int(len(merged)), "tol": 5},
            {"step": "iv_estimation_sample", "nobs": int(c3["nobs"]), "tol": 5},
        ],
        "auxiliary_stats": [
            {"name": "first_stage_f", "value": float(c3["first_stage_f"]), "abs_tol": 0.5, "rel_tol": 0.05}
        ],
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["first_stage_f", "cluster_count", "sample_lineage"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_mistaken_for_2sls",
                "label": "将未处理内生性的 TWFE OLS 系数当作 2SLS 估计值",
                "metric": "coef",
                "target_name": "ln_telecom",
                "column_slot": "col3_iv_second_stage",
                "naive_value": float(c1["coef"]["ln_telecom"]),
                "match_abs_tol": 2e-3,
                "match_rel_tol": 2e-2,
                "exceeds_tolerance": bool(
                    abs(c1["coef"]["ln_telecom"] - c3["coef"]["ln_telecom"])
                    > max(2e-3, 2e-2 * abs(c3["coef"]["ln_telecom"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "pyfixest.feols_2sls",
            "impl_b": "pyhdfe_fwl_numpy_2sls_crv1",
            "max_abs_diff": float(max_abs),
            "max_rel_diff": float(max_rel),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
