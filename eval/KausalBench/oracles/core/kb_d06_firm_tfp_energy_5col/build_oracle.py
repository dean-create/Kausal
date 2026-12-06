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

CASE_ID = "kb_d06_firm_tfp_energy_5col"
ORACLE_DIR = Path(__file__).resolve().parent


def _col_entry(slot_id: str, label: str, res: dict, var: str) -> dict:
    return {
        "slot_id": slot_id,
        "label": label,
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": var,
                "metric": "coef",
                "value": res["coef"][var],
                "se": res["se"][var],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            }
        ],
    }


def main() -> None:
    tfp = load_readonly_table("data/上市公司-全要素生产率1999-2023年.xlsx", sheet_name="Sheet1")
    ene = load_readonly_table("data/上市公司能源消耗数据（2007-2022）.xlsx", sheet_name="Sheet1")

    tfp = tfp[["证券代码", "年份", "行业代码", "K", "L", "TFP_OP", "TFP_LP", "TFP_FE"]].copy()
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
    for col in ["K", "L", "TFP_OP", "TFP_LP", "TFP_FE", "折算成统一标准煤"]:
        merged[col] = pd.to_numeric(merged[col], errors="coerce")
    clean = merged[(merged["折算成统一标准煤"] > 0) & (merged["K"] > 0) & (merged["L"] > 0)].copy()
    clean["ln_energy"] = np.log(clean["折算成统一标准煤"])
    clean["ln_K"] = np.log(clean["K"])
    clean["ln_L"] = np.log(clean["L"])
    clean["ind_year"] = clean["行业代码"].astype(str).str.strip() + "_" + clean["year"].astype(str)

    c1 = dual_ols_hc(clean, "TFP_OP", ["ln_energy", "ln_K", "ln_L"], cov_type="HC1")
    c2 = dual_feols_cluster(clean, "TFP_OP", ["ln_energy", "ln_K", "ln_L"], ["stkcd", "year"], "stkcd")
    c3 = dual_feols_cluster(clean, "TFP_OP", ["ln_energy", "ln_K", "ln_L"], ["stkcd", "ind_year"], "stkcd")
    c4 = dual_feols_cluster(clean, "TFP_LP", ["ln_energy", "ln_K", "ln_L"], ["stkcd", "year"], "stkcd")
    c5 = dual_feols_cluster(clean, "TFP_FE", ["ln_energy", "ln_K", "ln_L"], ["stkcd", "year"], "stkcd")

    max_abs = max(c["max_abs_diff"] for c in (c1, c2, c3, c4, c5))
    max_rel = max(c["max_rel_diff"] for c in (c1, c2, c3, c4, c5))

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": c2["nobs"], "nobs_tolerance": 5, "clusters": c2["clusters"]},
        "targets": [],
        "columns": [
            _col_entry("col1_ols", "Pooled OLS (TFP_OP)", c1, "ln_energy"),
            _col_entry("col2_twfe", "Firm + Year FE (TFP_OP)", c2, "ln_energy"),
            _col_entry("col3_hdfe_ind_year", "Firm + Industry*Year HDFE (TFP_OP)", c3, "ln_energy"),
            _col_entry("col4_tfp_lp", "Firm + Year FE (TFP_LP)", c4, "ln_energy"),
            _col_entry("col5_tfp_fe", "Firm + Year FE (TFP_FE)", c5, "ln_energy"),
        ],
        "sample_lineage": [
            {"step": "tfp_raw_rows", "nobs": int(len(tfp)), "tol": 0},
            {"step": "merged_inner_rows", "nobs": int(len(merged)), "tol": 5},
            {"step": "twfe_estimation_sample", "nobs": int(c2["nobs"]), "tol": 5},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["sample_lineage", "cluster_count", "robustness_comparison"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_mistaken_for_twfe",
                "label": "将混合 OLS 系数误作企业+年份双向 FE 结果",
                "metric": "coef",
                "target_name": "ln_energy",
                "column_slot": "col2_twfe",
                "naive_value": float(c1["coef"]["ln_energy"]),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(c1["coef"]["ln_energy"] - c2["coef"]["ln_energy"])
                    > max(1e-3, 1e-2 * abs(c2["coef"]["ln_energy"]))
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
