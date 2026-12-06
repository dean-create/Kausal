"""Build dual-implementation oracle for kb_b04_lag_panel_internet."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, write_oracle_pair

CASE_ID = "kb_b04_lag_panel_internet"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("data/地级市-互联网普及率.xlsx", sheet_name="原始数据")
    y_col = "每百人互联网宽带用户_常住人口口径"
    df = df[["地区", "年份", "常住人口数_千人", y_col]].copy()
    df["年份"] = pd.to_numeric(df["年份"], errors="coerce")
    df["常住人口数_千人"] = pd.to_numeric(df["常住人口数_千人"], errors="coerce")
    df[y_col] = pd.to_numeric(df[y_col], errors="coerce")
    df = df.dropna(subset=["地区", "年份"]).copy()
    df["年份"] = df["年份"].astype(int)
    df["ln_pop"] = np.where(df["常住人口数_千人"] > 0, np.log(df["常住人口数_千人"]), np.nan)

    # Strict calendar t-1 lag via self-merge
    lag_df = df[["地区", "年份", "ln_pop"]].copy()
    lag_df["年份"] = lag_df["年份"] + 1
    lag_df = lag_df.rename(columns={"ln_pop": "L1_ln_pop"})
    merged = df.merge(lag_df, on=["地区", "年份"], how="inner")

    res = dual_feols_cluster(merged, y_col, ["L1_ln_pop"], fe_cols=["地区", "年份"], cluster_col="地区")

    # Naive trap: contemporaneous ln_pop instead of lagged L1_ln_pop
    res_contemp = dual_feols_cluster(df, y_col, ["ln_pop"], fe_cols=["地区", "年份"], cluster_col="地区")

    coef = res["coef"]["L1_ln_pop"]
    se = res["se"]["L1_ln_pop"]
    naive_c = res_contemp["coef"]["ln_pop"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "L1_ln_pop",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": 0.01,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-2,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["strict_calendar_lag", "cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "contemporaneous_instead_of_lag",
                "label": "未构造滞后一期而直接使用当期 ln_pop 回归",
                "metric": "coef",
                "target_name": "L1_ln_pop",
                "column_slot": None,
                "naive_value": naive_c,
                "match_abs_tol": 0.1,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_c - coef) > max(1e-2, 0.01 * abs(coef))),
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
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": res["nobs"], "clusters": res["clusters"]})


if __name__ == "__main__":
    main()
