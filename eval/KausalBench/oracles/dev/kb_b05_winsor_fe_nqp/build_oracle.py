"""Build dual-implementation oracle for kb_b05_winsor_fe_nqp."""
from __future__ import annotations
from pathlib import Path
import sys
import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster, winsorize_series
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, write_oracle_pair

CASE_ID = "kb_b05_winsor_fe_nqp"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("data/企业新质生产力数据.xlsx", sheet_name="Sheet1").copy()
    df["年份"] = pd.to_numeric(df["年份"], errors="coerce").astype("Int64")
    df["nqp"] = pd.to_numeric(df["新质生产力*1000"], errors="coerce")
    df = df.dropna(subset=["证券代码", "年份", "nqp"]).drop_duplicates(subset=["证券代码", "年份"]).copy()

    lag_df = df[["证券代码", "年份", "nqp"]].copy()
    lag_df["年份"] = lag_df["年份"] + 1
    lag_df = lag_df.rename(columns={"nqp": "lag_nqp"})
    m = df.merge(lag_df, on=["证券代码", "年份"], how="inner")
    m["d_nqp"] = m["nqp"] - m["lag_nqp"]

    m["d_nqp_w"] = winsorize_series(m["d_nqp"], 0.01, 0.99)
    m["lag_nqp_w"] = winsorize_series(m["lag_nqp"], 0.01, 0.99)

    res = dual_feols_cluster(m, "d_nqp_w", ["lag_nqp_w"], fe_cols=["证券代码", "年份"], cluster_col="证券代码")
    res_unwin = dual_feols_cluster(m, "d_nqp", ["lag_nqp"], fe_cols=["证券代码", "年份"], cluster_col="证券代码")

    coef = res["coef"]["lag_nqp_w"]
    se = res["se"]["lag_nqp_w"]
    naive_c = res_unwin["coef"]["lag_nqp"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 10, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "lag_nqp_w",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-3,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["winsorization_1_99", "strict_calendar_lag", "cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "no_winsorization",
                "label": "未对 1%/99% 极值做缩尾处理直接回归",
                "metric": "coef",
                "target_name": "lag_nqp_w",
                "column_slot": None,
                "naive_value": naive_c,
                "match_abs_tol": 0.01,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_c - coef) > max(1e-3, 0.01 * abs(coef))),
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
