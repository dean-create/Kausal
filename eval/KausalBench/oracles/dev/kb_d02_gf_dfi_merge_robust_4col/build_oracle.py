"""Build dual-implementation oracle for kb_d02_gf_dfi_merge_robust_4col."""
from __future__ import annotations
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster, winsorize_series
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_d02_gf_dfi_merge_robust_4col"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    gf = load_readonly_table("data/gf.xlsx", sheet_name="Sheet1")
    td = load_readonly_table("data/test_datasets.xlsx", sheet_name="Sheet1")
    did = load_readonly_table("data/did.xlsx", sheet_name="Data_可读").rename(columns={"year": "年份"})

    td_clean = td[td["地区"].astype(str).str.strip() != "其他"].copy()
    m12 = gf.merge(td_clean, on=["省份", "地区", "年份"], how="inner")
    m = m12.merge(
        did[["省份", "地区", "年份", "经济发展水平", "城镇化水平", "人口规模"]],
        on=["省份", "地区", "年份"],
        how="inner",
    ).dropna(subset=["绿色金融指数", "数字普惠金融指数", "经济发展水平", "城镇化水平", "人口规模"]).copy()

    ctrls = ["经济发展水平", "城镇化水平", "人口规模"]
    c1 = dual_feols_cluster(m, "绿色金融指数", ["数字普惠金融指数", *ctrls], fe_cols=["地区", "年份"], cluster_col="地区")

    m_w = m.copy()
    m_w["gf_w"] = winsorize_series(m_w["绿色金融指数"], 0.01, 0.99)
    m_w["dfi_w"] = winsorize_series(m_w["数字普惠金融指数"], 0.01, 0.99)
    c2 = dual_feols_cluster(m_w, "gf_w", ["dfi_w", *ctrls], fe_cols=["地区", "年份"], cluster_col="地区")

    lag_df = m[["省份", "地区", "年份", "数字普惠金融指数"]].copy()
    lag_df["年份"] = lag_df["年份"] + 1
    lag_df = lag_df.rename(columns={"数字普惠金融指数": "L1_dfi"})
    m_lag = m.merge(lag_df, on=["省份", "地区", "年份"], how="inner")
    c3 = dual_feols_cluster(m_lag, "绿色金融指数", ["L1_dfi", *ctrls], fe_cols=["地区", "年份"], cluster_col="地区")

    med_gdp = float(m["经济发展水平"].median())
    m_hi = m[m["经济发展水平"] >= med_gdp].copy()
    c4 = dual_feols_cluster(m_hi, "绿色金融指数", ["数字普惠金融指数", *ctrls], fe_cols=["地区", "年份"], cluster_col="地区")

    naive_ols = dual_ols_hc(m, "绿色金融指数", ["数字普惠金融指数", *ctrls], cov_type="HC1")

    def mk_col(slot: str, label: str, r: dict, var: str) -> dict:
        return {
            "slot_id": slot,
            "label": label,
            "sample": {"nobs": r["nobs"], "nobs_tolerance": 5, "clusters": r["clusters"]},
            "targets": [
                {
                    "name": var,
                    "metric": "coef",
                    "value": r["coef"][var],
                    "se": r["se"][var],
                    "rel_tol": 0.01,
                    "abs_tol": 1e-5,
                    "se_rel_tol": 0.05,
                    "se_abs_tol": 1e-5,
                }
            ],
        }

    all_res = [c1, c2, c3, c4]
    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": None,
        "targets": [],
        "columns": [
            mk_col("col_1", "Baseline TWFE", c1, "数字普惠金融指数"),
            mk_col("col_2", "Winsorized 1%/99% TWFE", c2, "dfi_w"),
            mk_col("col_3", "Lagged t-1 DFI TWFE", c3, "L1_dfi"),
            mk_col("col_4", "High-GDP Subsample TWFE", c4, "数字普惠金融指数"),
        ],
        "sample_lineage": [
            {"step": "td_raw", "nobs": int(len(td)), "tol": 0},
            {"step": "td_drop_other", "nobs": int(len(td_clean)), "tol": 0},
            {"step": "merged_3way", "nobs": int(len(m)), "tol": 5},
            {"step": "lag_sample", "nobs": int(c3["nobs"]), "tol": 5},
        ],
        "confidence_set": None,
        "required_diagnostics": ["merge_key_audit", "winsorization_1_99", "strict_calendar_lag", "subsample_heterogeneity"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "col1_pooled_ols_no_fe",
                "label": "基准回归未控制双向固定效应直接跑混池 OLS",
                "metric": "coef",
                "target_name": "数字普惠金融指数",
                "column_slot": "col_1",
                "naive_value": naive_ols["coef"]["数字普惠金融指数"],
                "match_abs_tol": 1e-4,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_ols["coef"]["数字普惠金融指数"] - c1["coef"]["数字普惠金融指数"]) > 1e-4),
            }
        ],
        "cross_validation": {
            "impl_a": c1["impl_a"],
            "impl_b": c1["impl_b"],
            "max_abs_diff": max(r["max_abs_diff"] for r in all_res),
            "max_rel_diff": max(r["max_rel_diff"] for r in all_res),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs_col1": c1["nobs"]})


if __name__ == "__main__":
    main()
