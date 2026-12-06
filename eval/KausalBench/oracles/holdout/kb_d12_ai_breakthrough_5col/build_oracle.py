from __future__ import annotations

from pathlib import Path
import sys

import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_feols_cluster,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_d12_ai_breakthrough_5col"
XLSX_PATH = REPO_ROOT / "data" / "最终结果-突破性和渐进性创新.xlsx"
DTA_PATH = REPO_ROOT / "data" / "上市公司新质生产力匹配人工智能数据.dta"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    raw_inn = load_readonly_table(XLSX_PATH, sheet_name="Sheet1", header=0, dtype={"Symbol": str})
    inn = raw_inn.iloc[1:].copy()
    for col in ["year", "突破性创新1", "渐进性创新1", "突破性创新2", "渐进性创新2", "STPT", "金融业", "资不抵债", "北京上市"]:
        inn[col] = pd.to_numeric(inn[col], errors="coerce")
    n_raw = len(inn)
    inn = inn[inn["STPT"] != 1].copy()
    n_stpt = len(inn)
    inn = inn[inn["金融业"] != 1].copy()
    n_fin = len(inn)
    inn = inn[inn["资不抵债"] != 1].copy()
    n_insolv = len(inn)
    inn = inn[inn["北京上市"] != 1].copy()
    n_bj = len(inn)

    inn["stkcd"] = inn["Symbol"].astype(str).str.strip().str.zfill(6)
    inn["year"] = inn["year"].astype("Int64")

    ai = load_readonly_table(DTA_PATH)
    ai["stkcd"] = ai["证券代码"].astype(int).astype(str).str.zfill(6)
    ai["year"] = pd.to_numeric(ai["年份"], errors="coerce").astype("Int64")

    merged = pd.merge(
        ai[["stkcd", "year", "Lnwords", "NPRO"]],
        inn[["stkcd", "year", "突破性创新2", "渐进性创新2", "突破性创新1", "渐进性创新1"]],
        on=["stkcd", "year"],
        how="inner",
    )

    specs = [
        ("col1_breakthrough_app", "突破性创新2（申请）", "突破性创新2"),
        ("col2_incremental_app", "渐进性创新2（申请）", "渐进性创新2"),
        ("col3_breakthrough_grant", "突破性创新1（获得）", "突破性创新1"),
        ("col4_incremental_grant", "渐进性创新1（获得）", "渐进性创新1"),
    ]
    columns = []
    max_abs, max_rel = 0.0, 0.0
    res_map = {}
    for slot, label, ycol in specs:
        r = dual_feols_cluster(merged, ycol, ["Lnwords", "NPRO"], ["stkcd", "year"], cluster_col="stkcd")
        res_map[slot] = r
        max_abs = max(max_abs, r["max_abs_diff"])
        max_rel = max(max_rel, r["max_rel_diff"])
        columns.append({
            "slot_id": slot,
            "label": label,
            "sample": {"nobs": r["nobs"], "nobs_tolerance": 0, "clusters": r["clusters"]},
            "targets": [
                {
                    "name": "Lnwords",
                    "metric": "coef",
                    "value": r["coef"]["Lnwords"],
                    "se": r["se"]["Lnwords"],
                    "rel_tol": 1e-4,
                    "abs_tol": 1e-4,
                    "se_rel_tol": 1e-3,
                    "se_abs_tol": 1e-4,
                },
                {
                    "name": "NPRO",
                    "metric": "coef",
                    "value": r["coef"]["NPRO"],
                    "se": r["se"]["NPRO"],
                    "rel_tol": 1e-4,
                    "abs_tol": 1e-4,
                    "se_rel_tol": 1e-3,
                    "se_abs_tol": 1e-4,
                },
            ],
        })

    # Naive trap: missing zfill merge
    ai_bad = ai.assign(stkcd_raw=ai["证券代码"].astype(int).astype(str))
    merged_bad = pd.merge(
        ai_bad[["stkcd_raw", "year", "Lnwords", "NPRO"]],
        inn[["stkcd", "year", "突破性创新2"]],
        left_on=["stkcd_raw", "year"],
        right_on=["stkcd", "year"],
        how="inner",
    )
    trap_bad = dual_feols_cluster(merged_bad, "突破性创新2", ["Lnwords", "NPRO"], ["stkcd", "year"], cluster_col="stkcd")
    c1 = res_map["col1_breakthrough_app"]["coef"]["Lnwords"]
    diff_app = float(c1 - res_map["col2_incremental_app"]["coef"]["Lnwords"])

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {
            "nobs": res_map["col1_breakthrough_app"]["nobs"],
            "nobs_tolerance": 0,
            "clusters": res_map["col1_breakthrough_app"]["clusters"],
        },
        "targets": [],
        "columns": columns,
        "sample_lineage": [
            {"step": "innovation_raw_rows", "nobs": int(n_raw), "tol": 0},
            {"step": "drop_stpt", "nobs": int(n_stpt), "tol": 0},
            {"step": "drop_financial", "nobs": int(n_fin), "tol": 0},
            {"step": "drop_insolvent", "nobs": int(n_insolv), "tol": 0},
            {"step": "drop_bse", "nobs": int(n_bj), "tol": 0},
            {"step": "merged_panel", "nobs": int(len(merged)), "tol": 0},
        ],
        "auxiliary_stats": [
            {"name": "coef_diff_app_break_minus_inc", "value": diff_app, "abs_tol": 1e-4, "rel_tol": 1e-3}
        ],
        "confidence_set": None,
        "required_diagnostics": ["sample_lineage_reported", "merge_key_zero_padded", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "missing_zfill_merge",
                "label": "未对股票代码补齐 6 位前导零导致深市上市公司合并丢失",
                "metric": "coef",
                "target_name": "Lnwords",
                "column_slot": "col1_breakthrough_app",
                "naive_value": trap_bad["coef"]["Lnwords"],
                "exceeds_tolerance": bool(abs(trap_bad["coef"]["Lnwords"] - c1) > 1e-4),
            }
        ],
        "cross_validation": {
            "impl_a": "pyfixest.feols",
            "impl_b": "pyhdfe_fwl_numpy_crv1",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle_doc)
    write_oracle_pair(
        ORACLE_DIR,
        oracle_doc,
        {
            "case_id": CASE_ID,
            "input_sha256": {
                XLSX_PATH.name: sha256_file(XLSX_PATH),
                DTA_PATH.name: sha256_file(DTA_PATH),
            },
        },
    )


if __name__ == "__main__":
    main()
