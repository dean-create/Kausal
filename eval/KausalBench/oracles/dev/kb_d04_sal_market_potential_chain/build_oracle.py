"""Build dual-implementation oracle for kb_d04_sal_market_potential_chain."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
from scipy import stats

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_d04_sal_market_potential_chain"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    sal_w = load_readonly_table("data/原始SAL.xlsx", sheet_name="Sheet0")
    did = load_readonly_table("data/did.xlsx", sheet_name="Data_可读")

    sal_w = sal_w.rename(columns={sal_w.columns[0]: "地区"}).copy()
    sal_w = sal_w[sal_w["地区"].notna() & (sal_w["地区"].astype(str).str.strip() != "中国")].copy()
    val_cols = [c for c in sal_w.columns if str(c).startswith("SAL")]
    melted = sal_w.melt(id_vars=["地区"], value_vars=val_cols, var_name="ycol", value_name="sal_raw")
    melted["year"] = melted["ycol"].str.replace("SAL", "", regex=False).astype(int)
    melted["sal_raw"] = pd.to_numeric(melted["sal_raw"], errors="coerce")
    melted = melted.dropna(subset=["地区", "year", "sal_raw"])
    melted = melted[melted["sal_raw"] > 0].copy()
    melted["ln_sal"] = np.log(melted["sal_raw"])

    m = did.merge(melted[["地区", "year", "ln_sal"]], on=["地区", "year"], how="inner")
    m = m.dropna(subset=["创新指数", "ln_sal", "经济发展水平", "城镇化水平"]).copy()

    c1 = dual_feols_cluster(m, "创新指数", ["ln_sal", "经济发展水平", "城镇化水平"], fe_cols=["地区", "year"], cluster_col="地区")

    lag_df = melted[["地区", "year", "ln_sal"]].copy()
    lag_df["year"] = lag_df["year"] + 1
    lag_df = lag_df.rename(columns={"ln_sal": "L1_ln_sal"})
    m_lag = m.merge(lag_df, on=["地区", "year"], how="inner")
    c2 = dual_feols_cluster(m_lag, "创新指数", ["L1_ln_sal", "经济发展水平", "城镇化水平"], fe_cols=["地区", "year"], cluster_col="地区")

    med_urb = float(m["城镇化水平"].median())
    m["high_urb"] = (m["城镇化水平"] >= med_urb).astype(float)
    m["ln_sal_x_high"] = m["ln_sal"] * m["high_urb"]
    m_hi = m[m["high_urb"] == 1.0].copy()
    c3 = dual_feols_cluster(m_hi, "创新指数", ["ln_sal", "经济发展水平", "城镇化水平"], fe_cols=["地区", "year"], cluster_col="地区")

    c_int = dual_feols_cluster(
        m, "创新指数", ["ln_sal", "high_urb", "ln_sal_x_high", "经济发展水平", "城镇化水平"], fe_cols=["地区", "year"], cluster_col="地区"
    )
    t_int = c_int["coef"]["ln_sal_x_high"] / c_int["se"]["ln_sal_x_high"]
    p_int = float(2.0 * (1.0 - stats.norm.cdf(abs(t_int))))

    naive_ols = dual_ols_hc(m, "创新指数", ["ln_sal", "经济发展水平", "城镇化水平"], cov_type="HC1")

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
                    "abs_tol": 1e-3,
                    "se_rel_tol": 0.05,
                    "se_abs_tol": 1e-3,
                }
            ],
        }

    all_res = [c1, c2, c3, c_int]
    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": None,
        "targets": [],
        "columns": [
            mk_col("col_1", "Baseline Market Potential TWFE", c1, "ln_sal"),
            mk_col("col_2", "Lagged t-1 Market Potential TWFE", c2, "L1_ln_sal"),
            mk_col("col_3", "High-Urbanization Subsample TWFE", c3, "ln_sal"),
        ],
        "sample_lineage": [
            {"step": "sal_long_positive", "nobs": int(len(melted)), "tol": 0},
            {"step": "merged_baseline", "nobs": int(c1["nobs"]), "tol": 5},
            {"step": "high_urb_subsample", "nobs": int(c3["nobs"]), "tol": 5},
        ],
        "auxiliary_stats": [
            {"name": "group_diff_interaction_p", "value": p_int, "abs_tol": 0.02, "rel_tol": 0.1},
        ],
        "confidence_set": None,
        "required_diagnostics": ["wide_to_long_reshape_audit", "strict_calendar_lag", "group_diff_interaction_test"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "col1_pooled_ols",
                "label": "未控制地区和年份固定效应直接跑混池 OLS",
                "metric": "coef",
                "target_name": "ln_sal",
                "column_slot": "col_1",
                "naive_value": naive_ols["coef"]["ln_sal"],
                "match_abs_tol": 0.01,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_ols["coef"]["ln_sal"] - c1["coef"]["ln_sal"]) > 1e-3),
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
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs_col1": c1["nobs"], "p_int": p_int})


if __name__ == "__main__":
    main()
