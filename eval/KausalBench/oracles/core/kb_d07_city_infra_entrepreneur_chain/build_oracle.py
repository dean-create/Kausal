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

CASE_ID = "kb_d07_city_infra_entrepreneur_chain"
ORACLE_DIR = Path(__file__).resolve().parent


def _col(slot_id: str, label: str, res: dict) -> dict:
    return {
        "slot_id": slot_id,
        "label": label,
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "infra",
                "metric": "coef",
                "value": res["coef"]["infra"],
                "se": res["se"]["infra"],
                "rel_tol": 1e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            }
        ],
    }


def main() -> None:
    yb = load_readonly_table("data/中国城市统计年鉴面板数据1990-2022年.xlsx", sheet_name="面板数据")
    inf = load_readonly_table("data/全国地级市-数字基础设施测算+.xlsx", sheet_name="数字基础设施")
    ent = load_readonly_table("data/每百人新创企业数2000-2021.xlsx", sheet_name="Sheet1")

    yb_s = yb[["年份", "行政区划代码", "人均地区生产总值(元)", "第二产业增加值占GDP比重(%)"]].copy()
    inf_s = inf[["年份", "行政区代码", "数字基础设施指数"]].copy()
    ent_s = ent[["年份", "行政代码", "每百人新创企业数"]].copy()

    for df_i, ccol in ((yb_s, "行政区划代码"), (inf_s, "行政区代码"), (ent_s, "行政代码")):
        df_i["city_code"] = pd.to_numeric(df_i[ccol], errors="coerce").astype("Int64")
        df_i["year"] = pd.to_numeric(df_i["年份"], errors="coerce").astype("Int64")

    m = (
        yb_s.dropna(subset=["city_code", "year"]).drop_duplicates(["city_code", "year"])
        .merge(inf_s.dropna(subset=["city_code", "year"]).drop_duplicates(["city_code", "year"])[["city_code", "year", "数字基础设施指数"]], on=["city_code", "year"], how="inner")
        .merge(ent_s.dropna(subset=["city_code", "year"]).drop_duplicates(["city_code", "year"])[["city_code", "year", "每百人新创企业数"]], on=["city_code", "year"], how="inner")
    )
    for c in ["人均地区生产总值(元)", "第二产业增加值占GDP比重(%)", "数字基础设施指数", "每百人新创企业数"]:
        m[c] = pd.to_numeric(m[c], errors="coerce")
    clean = m[(m["人均地区生产总值(元)"] > 0) & (m["每百人新创企业数"] >= 0)].copy()
    clean["ln_ent"] = np.log1p(clean["每百人新创企业数"])
    clean["infra"] = clean["数字基础设施指数"]
    clean["ln_pgdp"] = np.log(clean["人均地区生产总值(元)"])
    clean["sec_share"] = clean["第二产业增加值占GDP比重(%)"]

    c1 = dual_ols_hc(clean, "ln_ent", ["infra"], cov_type="HC1")
    c2 = dual_ols_hc(clean, "ln_ent", ["infra", "ln_pgdp", "sec_share"], cov_type="HC1")
    c3 = dual_feols_cluster(clean, "ln_ent", ["infra", "ln_pgdp", "sec_share"], ["city_code"], "city_code")
    c4 = dual_feols_cluster(clean, "ln_ent", ["infra", "ln_pgdp", "sec_share"], ["city_code", "year"], "city_code")

    max_abs = max(c["max_abs_diff"] for c in (c1, c2, c3, c4))
    max_rel = max(c["max_rel_diff"] for c in (c1, c2, c3, c4))

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": c4["nobs"], "nobs_tolerance": 5, "clusters": c4["clusters"]},
        "targets": [],
        "columns": [
            _col("col1_ols_bivariate", "Bivariate OLS", c1),
            _col("col2_ols_ctrl", "OLS + Controls", c2),
            _col("col3_city_fe", "City FE + Controls", c3),
            _col("col4_twfe", "City + Year TWFE", c4),
        ],
        "sample_lineage": [
            {"step": "three_way_merged_rows", "nobs": int(len(m)), "tol": 5},
            {"step": "twfe_estimation_sample", "nobs": int(c4["nobs"]), "tol": 5},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["sample_lineage", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "bivariate_ols_confounded",
                "label": "未控制城市与年份固定效应的简单 OLS 严重高估/偏离双向 FE 效应",
                "metric": "coef",
                "target_name": "infra",
                "column_slot": "col4_twfe",
                "naive_value": float(c1["coef"]["infra"]),
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(c1["coef"]["infra"] - c4["coef"]["infra"]) > max(2e-3, 1e-2 * abs(c4["coef"]["infra"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.OLS + pyfixest.feols",
            "impl_b": "numpy_qr_hc1 + pyhdfe_fwl_crv1",
            "max_abs_diff": float(max_abs),
            "max_rel_diff": float(max_rel),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
