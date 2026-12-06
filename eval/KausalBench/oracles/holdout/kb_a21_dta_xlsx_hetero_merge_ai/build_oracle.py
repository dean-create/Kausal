from __future__ import annotations

from pathlib import Path
import sys

import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file
from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_feols_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_a21_dta_xlsx_hetero_merge_ai"
DTA_PATH = REPO_ROOT / "data" / "上市公司新质生产力匹配人工智能数据.dta"
XLSX_PATH = REPO_ROOT / "data" / "最终结果-突破性和渐进性创新.xlsx"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df_ai = load_readonly_table(DTA_PATH)
    df_inn_raw = load_readonly_table(XLSX_PATH, sheet_name="Sheet1", header=0, dtype={"Symbol": str})
    df_inn = df_inn_raw.iloc[1:].copy()
    for col in ["year", "突破性创新2", "STPT", "金融业", "资不抵债", "北京上市"]:
        df_inn[col] = pd.to_numeric(df_inn[col], errors="coerce")
    df_inn = df_inn[
        (df_inn["STPT"] != 1)
        & (df_inn["金融业"] != 1)
        & (df_inn["资不抵债"] != 1)
        & (df_inn["北京上市"] != 1)
    ].copy()

    df_ai["stkcd"] = df_ai["证券代码"].astype(int).astype(str).str.zfill(6)
    df_ai["year"] = pd.to_numeric(df_ai["年份"], errors="coerce").astype("Int64")
    df_inn["stkcd"] = df_inn["Symbol"].astype(str).str.strip().str.zfill(6)
    df_inn["year"] = df_inn["year"].astype("Int64")

    merged = pd.merge(
        df_ai[["stkcd", "year", "Lnwords", "NPRO", "Npro"]],
        df_inn[["stkcd", "year", "突破性创新2"]],
        on=["stkcd", "year"],
        how="inner",
    )
    res = dual_feols_cluster(merged, "突破性创新2", ["Lnwords", "NPRO"], ["stkcd", "year"], cluster_col="stkcd")

    # Trap 1: naive string merge without 6-digit zero padding (drops all 000xxx/002xxx firms!)
    df_ai_naive = df_ai.copy()
    df_ai_naive["stkcd_raw"] = df_ai_naive["证券代码"].astype(int).astype(str)
    merged_naive = pd.merge(
        df_ai_naive[["stkcd_raw", "year", "Lnwords", "NPRO"]],
        df_inn[["stkcd", "year", "突破性创新2"]],
        left_on=["stkcd_raw", "year"],
        right_on=["stkcd", "year"],
        how="inner",
    )
    trap_no_zfill = dual_feols_cluster(merged_naive, "突破性创新2", ["Lnwords", "NPRO"], ["stkcd", "year"], cluster_col="stkcd")

    # Trap 2: using Npro (*1000) instead of NPRO
    trap_npro_scale = dual_feols_cluster(merged, "突破性创新2", ["Lnwords", "Npro"], ["stkcd", "year"], cluster_col="stkcd")

    c_lnw = res["coef"]["Lnwords"]
    c_npro = res["coef"]["NPRO"]
    rel_tol, abs_tol = 1e-4, 1e-4

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {
            "nobs": res["nobs"],
            "nobs_tolerance": 0,
            "clusters": res["clusters"],
        },
        "targets": [
            {
                "name": "Lnwords",
                "metric": "coef",
                "value": c_lnw,
                "se": res["se"]["Lnwords"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            },
            {
                "name": "NPRO",
                "metric": "coef",
                "value": c_npro,
                "se": res["se"]["NPRO"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            },
        ],
        "sample_lineage": [
            {"step": "ai_dta_rows", "nobs": int(len(df_ai)), "tol": 0},
            {"step": "screened_innovation_rows", "nobs": int(len(df_inn)), "tol": 0},
            {"step": "inner_merged_rows", "nobs": int(len(merged)), "tol": 0},
            {"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 0},
        ],
        "confidence_set": None,
        "required_diagnostics": ["merge_key_zero_padded", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "missing_zfill_drops_shenzhen_firms",
                "label": "未对 .dta 整数股票代码补齐 6 位前导零导致深市企业合并丢失",
                "metric": "coef",
                "target_name": "Lnwords",
                "naive_value": trap_no_zfill["coef"]["Lnwords"],
                "exceeds_tolerance": bool(abs(trap_no_zfill["coef"]["Lnwords"] - c_lnw) > max(abs_tol, rel_tol * abs(c_lnw))),
            },
            {
                "trap_id": "npro_case_scale_1000x",
                "label": "混用 Npro(*1000) 替代 NPRO 导致系数缩小 1000 倍",
                "metric": "coef",
                "target_name": "NPRO",
                "naive_value": trap_npro_scale["coef"]["Npro"],
                "exceeds_tolerance": bool(abs(trap_npro_scale["coef"]["Npro"] - c_npro) > max(abs_tol, rel_tol * abs(c_npro))),
            },
        ],
        "cross_validation": {
            "impl_a": res["impl_a"],
            "impl_b": res["impl_b"],
            "max_abs_diff": res["max_abs_diff"],
            "max_rel_diff": res["max_rel_diff"],
        },
    }
    assert_precision_and_traps(oracle_doc)
    write_oracle_pair(
        ORACLE_DIR,
        oracle_doc,
        {
            "case_id": CASE_ID,
            "input_sha256": {
                DTA_PATH.name: sha256_file(DTA_PATH),
                XLSX_PATH.name: sha256_file(XLSX_PATH),
            },
            "naive_no_zfill_nobs": trap_no_zfill["nobs"],
        },
    )


if __name__ == "__main__":
    main()
