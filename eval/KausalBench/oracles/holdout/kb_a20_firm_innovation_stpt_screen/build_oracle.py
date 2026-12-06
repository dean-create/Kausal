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

CASE_ID = "kb_a20_firm_innovation_stpt_screen"
DATA_PATH = REPO_ROOT / "data" / "最终结果-突破性和渐进性创新.xlsx"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    raw = load_readonly_table(DATA_PATH, sheet_name="Sheet1", header=0, dtype={"Symbol": str})
    df = raw.iloc[1:].copy()
    df["Symbol"] = df["Symbol"].astype(str).str.strip().str.zfill(6)
    for col in ["year", "突破性创新2", "渐进性创新2", "突破性创新1", "STPT", "金融业", "资不抵债", "北京上市"]:
        df[col] = pd.to_numeric(df[col], errors="coerce")

    n_raw = len(df)
    df1 = df[df["STPT"] != 1].copy()
    n_stpt = len(df1)
    df2 = df1[df1["金融业"] != 1].copy()
    n_fin = len(df2)
    df3 = df2[df2["资不抵债"] != 1].copy()
    n_insolv = len(df3)
    df4 = df3[df3["北京上市"] != 1].copy()
    n_bj = len(df4)

    res = dual_feols_cluster(df4, "突破性创新2", ["渐进性创新2"], ["Symbol", "year"], cluster_col="Symbol")

    # Trap 1: forgetting to screen STPT / 金融业 / 资不抵债 / 北京上市
    trap_unscreened = dual_feols_cluster(df, "突破性创新2", ["渐进性创新2"], ["Symbol", "year"], cluster_col="Symbol")
    # Trap 2: using 突破性创新1 (granted) instead of 突破性创新2 (applied)
    trap_granted = dual_feols_cluster(df4, "突破性创新1", ["渐进性创新2"], ["Symbol", "year"], cluster_col="Symbol")

    coef = res["coef"]["渐进性创新2"]
    se = res["se"]["渐进性创新2"]
    rel_tol, abs_tol = 1e-4, 1e-4

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": res["nobs"],
            "nobs_tolerance": 0,
            "clusters": res["clusters"],
        },
        "targets": [
            {
                "name": "渐进性创新2",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            }
        ],
        "sample_lineage": [
            {"step": "after_dropping_description_row", "nobs": int(n_raw), "tol": 0},
            {"step": "drop_stpt", "nobs": int(n_stpt), "tol": 0},
            {"step": "drop_financial", "nobs": int(n_fin), "tol": 0},
            {"step": "drop_insolvent", "nobs": int(n_insolv), "tol": 0},
            {"step": "drop_bse", "nobs": int(n_bj), "tol": 0},
            {"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 0},
        ],
        "confidence_set": None,
        "required_diagnostics": ["sample_lineage_reported", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "unscreened_full_sample",
                "label": "未剔除 STPT/金融业/资不抵债/北京上市 样本直接回归",
                "metric": "coef",
                "target_name": "渐进性创新2",
                "naive_value": trap_unscreened["coef"]["渐进性创新2"],
                "exceeds_tolerance": bool(abs(trap_unscreened["coef"]["渐进性创新2"] - coef) > max(abs_tol, rel_tol * abs(coef))),
            },
            {
                "trap_id": "wrong_dependent_granted_vs_applied",
                "label": "误用获得专利口径「突破性创新1」替代申请口径「突破性创新2」",
                "metric": "coef",
                "target_name": "渐进性创新2",
                "naive_value": trap_granted["coef"]["渐进性创新2"],
                "exceeds_tolerance": bool(abs(trap_granted["coef"]["渐进性创新2"] - coef) > max(abs_tol, rel_tol * abs(coef))),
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
            "input_sha256": {DATA_PATH.name: sha256_file(DATA_PATH)},
            "unscreened_nobs": trap_unscreened["nobs"],
        },
    )


if __name__ == "__main__":
    main()
