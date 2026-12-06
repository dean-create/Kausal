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
    dual_entropy_weights,
    dual_feols_cluster,
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_e12_china_city_infra_entropy_rep"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    inf = load_readonly_table("data/全国地级市-数字基础设施测算+.xlsx", sheet_name="数字基础设施").copy()
    yb = load_readonly_table("data/中国城市统计年鉴面板数据1990-2022年.xlsx", sheet_name="面板数据").copy()

    ind_cols = [
        "长途光缆线密度",
        "人均互联网宽带接入端口",
        "信息传输、计算机服务和软件业从业人员占比",
        "人均电信业务收入",
        "移动电话普及率",
        "互联网普及率",
    ]
    for c in ind_cols:
        inf[c] = pd.to_numeric(inf[c], errors="coerce")
    inf["city_code"] = pd.to_numeric(inf["行政区代码"], errors="coerce").astype("Int64")
    inf["year"] = pd.to_numeric(inf["年份"], errors="coerce").astype("Int64")
    inf_clean = inf.dropna(subset=["city_code", "year", *ind_cols]).drop_duplicates(["city_code", "year"]).reset_index(drop=True)

    ew = dual_entropy_weights(inf_clean, ind_cols)
    inf_clean["infra_entropy"] = ew["scores"]

    yb_s = yb[["年份", "行政区划代码", "人均地区生产总值(元)", "户籍人口(万人)"]].copy()
    yb_s["city_code"] = pd.to_numeric(yb_s["行政区划代码"], errors="coerce").astype("Int64")
    yb_s["year"] = pd.to_numeric(yb_s["年份"], errors="coerce").astype("Int64")
    for c in ["人均地区生产总值(元)", "户籍人口(万人)"]:
        yb_s[c] = pd.to_numeric(yb_s[c], errors="coerce")
    yb_s = yb_s.dropna(subset=["city_code", "year"]).drop_duplicates(["city_code", "year"])

    merged = pd.merge(
        yb_s,
        inf_clean[["city_code", "year", "infra_entropy"]],
        on=["city_code", "year"],
        how="inner",
    )
    clean = merged[(merged["人均地区生产总值(元)"] > 0) & (merged["户籍人口(万人)"] > 0)].copy()
    clean["ln_pgdp"] = np.log(clean["人均地区生产总值(元)"])
    clean["ln_pop"] = np.log(clean["户籍人口(万人)"])

    res = dual_feols_cluster(clean, "ln_pgdp", ["infra_entropy", "ln_pop"], ["city_code", "year"], "city_code")
    naive_ols = dual_ols_hc(clean, "ln_pgdp", ["infra_entropy", "ln_pop"], cov_type="HC1")

    max_abs = max(ew["max_abs_diff"], res["max_abs_diff"])
    max_rel = max(ew["max_rel_diff"], res["max_rel_diff"])

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "infra_entropy",
                "metric": "coef",
                "value": res["coef"]["infra_entropy"],
                "se": res["se"]["infra_entropy"],
                "rel_tol": 1.5e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            }
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "infra_complete_6ind_rows", "nobs": int(len(inf_clean)), "tol": 0},
            {"step": "merged_city_year_rows", "nobs": int(len(merged)), "tol": 5},
            {"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 5},
        ],
        "auxiliary_stats": [
            {
                "name": "weight_cable_density",
                "value": float(ew["weights"]["长途光缆线密度"]),
                "abs_tol": 1e-3,
                "rel_tol": 1e-2,
            }
        ],
        "published_benchmark": {
            "citation": "中国地级市数字基础设施综合测算与经济增长实证复现（6 项正向指标熵权法 + 城市统计年鉴双向 FE）",
            "table_ref": "6-indicator entropy weight reconstruction + TWFE ln(pgdp)",
            "reported_values": {
                "infra_entropy_coef": round(res["coef"]["infra_entropy"], 4),
                "weight_cable_density": round(float(ew["weights"]["长途光缆线密度"]), 4),
            },
            "notes": "Recomputes entropy weights from raw 6 indicators rather than trusting precomputed scores blindly.",
        },
        "confidence_set": None,
        "required_diagnostics": ["entropy_weights_sum_to_1", "sample_lineage", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_without_twfe",
                "label": "忽略城市与年份固定效应的混合 OLS 严重高估数字基建系数",
                "metric": "coef",
                "target_name": "infra_entropy",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["infra_entropy"]),
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1.5e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["infra_entropy"] - res["coef"]["infra_entropy"])
                    > max(2e-3, 1.5e-2 * abs(res["coef"]["infra_entropy"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "numpy_entropy + pyfixest.feols",
            "impl_b": "python_scalar_entropy + pyhdfe_fwl_crv1",
            "max_abs_diff": float(max_abs),
            "max_rel_diff": float(max_rel),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
