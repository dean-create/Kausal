"""Build dual-implementation oracle for kb_a03_sal_wide_to_long."""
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
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_a03_sal_wide_to_long"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    sal_w = load_readonly_table("data/原始SAL.xlsx", sheet_name="Sheet0")
    sal_l = load_readonly_table("data/市场潜力指数（2000-2022）(SAL).xls", sheet_name="Sheet1")

    sal_w = sal_w.rename(columns={sal_w.columns[0]: "城市"}).copy()
    sal_w = sal_w[sal_w["城市"].notna() & (sal_w["城市"].astype(str).str.strip() != "中国")].copy()
    val_cols = [c for c in sal_w.columns if str(c).startswith("SAL")]
    melted = sal_w.melt(id_vars=["城市"], value_vars=val_cols, var_name="ycol", value_name="sal_raw")
    melted["year"] = melted["ycol"].str.replace("SAL", "", regex=False).astype(int)
    melted["sal_raw"] = pd.to_numeric(melted["sal_raw"], errors="coerce")

    sal_l = sal_l.copy()
    sal_l["year"] = pd.to_numeric(sal_l["year"], errors="coerce").astype("Int64")
    sal_l["市场潜力"] = pd.to_numeric(sal_l["市场潜力"], errors="coerce")

    merged = sal_l.merge(melted[["城市", "year", "sal_raw"]], on=["城市", "year"], how="inner")
    merged = merged.dropna(subset=["城市", "year", "市场潜力", "sal_raw"])
    merged = merged[(merged["市场潜力"] > 0) & (merged["sal_raw"] > 0)].copy()
    merged["ln_mp"] = np.log(merged["市场潜力"])
    merged["ln_sal"] = np.log(merged["sal_raw"])

    res = dual_feols_cluster(merged, "ln_mp", ["ln_sal"], fe_cols=["year"], cluster_col="城市")
    naive_ols = dual_ols_hc(merged, "ln_mp", ["ln_sal"], cov_type="HC1")

    coef = res["coef"]["ln_sal"]
    se = res["se"]["ln_sal"]
    naive_c = naive_ols["coef"]["ln_sal"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "ln_sal",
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
        "required_diagnostics": ["wide_to_long_reshape_audit", "merge_key_audit", "cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_no_year_fe",
                "label": "未控制年份固定效应直接运行混池 OLS",
                "metric": "coef",
                "target_name": "ln_sal",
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
    write_oracle_pair(
        ORACLE_DIR,
        oracle,
        {"case_id": CASE_ID, "nobs": res["nobs"], "clusters": res["clusters"]},
    )


if __name__ == "__main__":
    main()
