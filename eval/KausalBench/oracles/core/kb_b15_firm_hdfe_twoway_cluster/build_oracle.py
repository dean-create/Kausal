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
    dual_feols_twoway_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_b15_firm_hdfe_twoway_cluster"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("data/上市公司-全要素生产率1999-2023年.xlsx", sheet_name="Sheet1")
    df = df[["行业代码", "年份", "K", "L", "TFP_OP"]].copy()
    for c in ["K", "L", "TFP_OP"]:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df["year"] = pd.to_numeric(df["年份"], errors="coerce").astype("Int64")
    df["ind"] = df["行业代码"].astype(str).str.strip()
    clean = df[(df["K"] > 0) & (df["L"] > 0) & (df["ind"] != "") & (df["ind"] != "nan")].copy()
    clean["ln_K"] = np.log(clean["K"])
    clean["ln_L"] = np.log(clean["L"])

    res = dual_feols_twoway_cluster(clean, "TFP_OP", ["ln_K", "ln_L"], ["ind", "year"], ("ind", "year"))
    naive_hc1 = dual_feols_cluster(clean, "TFP_OP", ["ln_K", "ln_L"], ["ind", "year"], None)

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "ln_K",
                "metric": "coef",
                "value": res["coef"]["ln_K"],
                "se": res["se"]["ln_K"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
            {
                "name": "ln_L",
                "metric": "coef",
                "value": res["coef"]["ln_L"],
                "se": res["se"]["ln_L"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 5}],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["twoway_cluster_counts"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "hc1_se_underestimates_twoway_cluster",
                "label": "使用普通 HC1 异方差标准误替代行业+年份双向聚类标准误（严重低估标准误）",
                "metric": "se",
                "target_name": "ln_K",
                "column_slot": None,
                "naive_value": float(naive_hc1["se"]["ln_K"]),
                "match_abs_tol": 3e-3,
                "match_rel_tol": 5e-2,
                "exceeds_tolerance": bool(
                    abs(naive_hc1["se"]["ln_K"] - res["se"]["ln_K"])
                    > max(3e-3, 5e-2 * abs(res["se"]["ln_K"]))
                ),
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
