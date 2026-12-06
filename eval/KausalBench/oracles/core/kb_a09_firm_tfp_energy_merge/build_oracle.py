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
    write_oracle_pair,
)

CASE_ID = "kb_a09_firm_tfp_energy_merge"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    tfp = load_readonly_table("data/上市公司-全要素生产率1999-2023年.xlsx", sheet_name="Sheet1", dtype={"证券代码": str})
    ene = load_readonly_table("data/上市公司能源消耗数据（2007-2022）.xlsx", sheet_name="Sheet1")

    tfp = tfp[["证券代码", "年份", "TFP_OP", "K", "L"]].copy()
    ene = ene[["证券代码", "year", "折算成统一标准煤"]].copy()

    # Correct 6-digit zero-padded string code
    tfp["stkcd"] = tfp["证券代码"].astype(str).str.strip().str.replace(r"\.0$", "", regex=True).str.zfill(6)
    tfp["year"] = pd.to_numeric(tfp["年份"], errors="coerce").astype("Int64")
    ene["stkcd"] = pd.to_numeric(ene["证券代码"], errors="coerce").astype("Int64").astype(str).str.zfill(6)
    ene["year"] = pd.to_numeric(ene["year"], errors="coerce").astype("Int64")

    tfp_dedup = tfp.dropna(subset=["stkcd", "year"]).drop_duplicates(subset=["stkcd", "year"], keep="first")
    ene_dedup = ene.dropna(subset=["stkcd", "year"]).drop_duplicates(subset=["stkcd", "year"], keep="first")
    merged = pd.merge(tfp_dedup, ene_dedup, on=["stkcd", "year"], how="inner")

    for col in ["TFP_OP", "K", "L", "折算成统一标准煤"]:
        merged[col] = pd.to_numeric(merged[col], errors="coerce")
    clean = merged[(merged["折算成统一标准煤"] > 0) & (merged["K"] > 0) & (merged["L"] > 0)].copy()
    clean["ln_energy"] = np.log(clean["折算成统一标准煤"])
    clean["ln_K"] = np.log(clean["K"])
    clean["ln_L"] = np.log(clean["L"])

    res = dual_feols_cluster(clean, "TFP_OP", ["ln_energy", "ln_K", "ln_L"], ["stkcd", "year"], "stkcd")

    # Naive trap: merge directly on raw string without zero-padding (loses all 00xxxx Shenzhen stocks!)
    tfp_raw = tfp.dropna(subset=["证券代码", "year"]).copy()
    tfp_raw["raw_code"] = tfp_raw["证券代码"].astype(str).str.strip()
    ene_raw = ene.dropna(subset=["证券代码", "year"]).copy()
    ene_raw["raw_code"] = pd.to_numeric(ene_raw["证券代码"], errors="coerce").astype("Int64").astype(str)
    naive_m = pd.merge(
        tfp_raw.drop_duplicates(["raw_code", "year"]),
        ene_raw.drop_duplicates(["raw_code", "year"]),
        on=["raw_code", "year"],
        how="inner",
    )
    for col in ["TFP_OP", "K", "L", "折算成统一标准煤"]:
        naive_m[col] = pd.to_numeric(naive_m[col], errors="coerce")
    naive_m = naive_m[(naive_m["折算成统一标准煤"] > 0) & (naive_m["K"] > 0) & (naive_m["L"] > 0)].copy()
    naive_m["ln_energy"] = np.log(naive_m["折算成统一标准煤"])
    naive_m["ln_K"] = np.log(naive_m["K"])
    naive_m["ln_L"] = np.log(naive_m["L"])
    naive_res = dual_feols_cluster(naive_m, "TFP_OP", ["ln_energy", "ln_K", "ln_L"], ["raw_code", "year"], "raw_code")

    b_true = res["coef"]["ln_energy"]
    b_naive = naive_res["coef"]["ln_energy"]
    exceeds = abs(b_naive - b_true) > max(1e-3, 1e-2 * abs(b_true)) or abs(naive_res["nobs"] - res["nobs"]) > 50

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "ln_energy",
                "metric": "coef",
                "value": b_true,
                "se": res["se"]["ln_energy"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 2e-3,
            },
            {
                "name": "ln_K",
                "metric": "coef",
                "value": res["coef"]["ln_K"],
                "se": res["se"]["ln_K"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 2e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "tfp_raw_rows", "nobs": int(len(tfp)), "tol": 0},
            {"step": "energy_raw_rows", "nobs": int(len(ene)), "tol": 0},
            {"step": "merged_inner_rows", "nobs": int(len(merged)), "tol": 5},
            {"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 5},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["sample_lineage", "cluster_count", "merge_key_alignment"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "no_leading_zero_pad",
                "label": "未补齐6位前导零直接按字符串合并（丢失深市00xxxx股票）",
                "metric": "nobs",
                "target_name": "ln_energy",
                "column_slot": None,
                "naive_value": int(naive_res["nobs"]),
                "match_abs_tol": 50.0,
                "match_rel_tol": 0.02,
                "exceeds_tolerance": bool(exceeds),
            },
            {
                "trap_id": "no_leading_zero_coef",
                "label": "未补齐6位前导零合并后的 ln_energy 系数偏移",
                "metric": "coef",
                "target_name": "ln_energy",
                "column_slot": None,
                "naive_value": float(b_naive),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(b_naive - b_true) > max(1e-3, 1e-2 * abs(b_true))),
            },
        ],
        "cross_validation": {
            "impl_a": res["impl_a"],
            "impl_b": res["impl_b"],
            "max_abs_diff": res["max_abs_diff"],
            "max_rel_diff": res["max_rel_diff"],
        },
    }
    # Keep only traps where exceeds_tolerance is True
    oracle["naive_traps"] = [t for t in oracle["naive_traps"] if t["exceeds_tolerance"]]
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
