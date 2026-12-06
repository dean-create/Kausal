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

CASE_ID = "kb_b16_firm_energy_tfp_fe"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    tfp = load_readonly_table("data/上市公司-全要素生产率1999-2023年.xlsx", sheet_name="Sheet1", dtype={"证券代码": str})
    ene = load_readonly_table("data/上市公司能源消耗数据（2007-2022）.xlsx", sheet_name="Sheet1")

    tfp = tfp[["证券代码", "年份", "Y", "K", "L", "TFP_LP"]].copy()
    ene = ene[["证券代码", "year", "折算成统一标准煤"]].copy()
    tfp["stkcd"] = tfp["证券代码"].astype(str).str.strip().str.replace(r"\.0$", "", regex=True).str.zfill(6)
    tfp["year"] = pd.to_numeric(tfp["年份"], errors="coerce").astype("Int64")
    ene["stkcd"] = pd.to_numeric(ene["证券代码"], errors="coerce").astype("Int64").astype(str).str.zfill(6)
    ene["year"] = pd.to_numeric(ene["year"], errors="coerce").astype("Int64")

    merged = pd.merge(
        tfp.dropna(subset=["stkcd", "year"]).drop_duplicates(["stkcd", "year"]),
        ene.dropna(subset=["stkcd", "year"]).drop_duplicates(["stkcd", "year"]),
        on=["stkcd", "year"],
        how="inner",
    )
    for c in ["Y", "K", "L", "TFP_LP", "折算成统一标准煤"]:
        merged[c] = pd.to_numeric(merged[c], errors="coerce")
    clean = merged[(merged["Y"] > 0) & (merged["K"] > 0) & (merged["L"] > 0) & (merged["折算成统一标准煤"] > 0)].copy()
    clean["ln_eint"] = np.log(clean["折算成统一标准煤"] / clean["Y"])
    clean["ln_K"] = np.log(clean["K"])
    clean["ln_L"] = np.log(clean["L"])

    res = dual_feols_cluster(clean, "TFP_LP", ["ln_eint", "ln_K", "ln_L"], ["stkcd", "year"], "stkcd")
    naive_ols = dual_ols_hc(clean, "TFP_LP", ["ln_eint", "ln_K", "ln_L"], cov_type="HC1")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "ln_eint",
                "metric": "coef",
                "value": res["coef"]["ln_eint"],
                "se": res["se"]["ln_eint"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 2e-3,
            }
        ],
        "columns": None,
        "sample_lineage": [{"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 5}],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["cluster_count", "sample_lineage"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_energy_intensity",
                "label": "未控制企业与年份固定效应的混合 OLS 估计",
                "metric": "coef",
                "target_name": "ln_eint",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["ln_eint"]),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["ln_eint"] - res["coef"]["ln_eint"])
                    > max(1e-3, 1e-2 * abs(res["coef"]["ln_eint"]))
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
