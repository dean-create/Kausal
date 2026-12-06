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

CASE_ID = "kb_a24_csmar_parent_vs_cons_trap"
DATA_PATH = REPO_ROOT / "eval" / "KausalBench" / "datasets" / "public-synth" / "csmar_mixed_reports.xlsx"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    raw = load_readonly_table(DATA_PATH, sheet_name="Sheet1", header=0, dtype={"Stkcd": str})
    df = raw.iloc[2:].copy()
    for col in ["year", "x", "size", "y"]:
        df[col] = pd.to_numeric(df[col], errors="coerce")
    df["Stkcd"] = df["Stkcd"].astype(str).str.strip()
    df["Accper"] = df["Accper"].astype(str).str.strip()
    df["Typrep"] = df["Typrep"].astype(str).str.strip()
    df = df.dropna(subset=["year", "x", "size", "y"]).copy()
    df["year"] = df["year"].astype(int)

    clean = df[df["Accper"].str.endswith("12-31") & (df["Typrep"] == "A")].copy()
    res = dual_feols_cluster(clean, "y", ["x", "size"], ["Stkcd", "year"], cluster_col="Stkcd")

    # Trap 1: keeping all mixed reports (parent B + quarterly 06-30/09-30)
    trap_all = dual_feols_cluster(df, "y", ["x", "size"], ["Stkcd", "year"], cluster_col="Stkcd")
    # Trap 2: filtering 12-31 but keeping parent reports (Typrep == 'B')
    df_1231 = df[df["Accper"].str.endswith("12-31")].copy()
    trap_parent = dual_feols_cluster(df_1231, "y", ["x", "size"], ["Stkcd", "year"], cluster_col="Stkcd")

    cx = res["coef"]["x"]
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
                "name": "x",
                "metric": "coef",
                "value": cx,
                "se": res["se"]["x"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            },
            {
                "name": "size",
                "metric": "coef",
                "value": res["coef"]["size"],
                "se": res["se"]["size"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            },
        ],
        "sample_lineage": [
            {"step": "parsed_data_rows", "nobs": int(len(df)), "tol": 0},
            {"step": "annual_1231_only", "nobs": int(len(df_1231)), "tol": 0},
            {"step": "annual_consolidated_A", "nobs": int(len(clean)), "tol": 0},
            {"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 0},
        ],
        "confidence_set": None,
        "required_diagnostics": ["csmar_header_footer_cleaned", "typrep_a_filtered", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "keep_parent_and_quarterly",
                "label": "未过滤母公司报表(B)与季报(06-30/09-30)直接回归",
                "metric": "coef",
                "target_name": "x",
                "naive_value": trap_all["coef"]["x"],
                "exceeds_tolerance": bool(abs(trap_all["coef"]["x"] - cx) > max(abs_tol, rel_tol * abs(cx))),
            },
            {
                "trap_id": "keep_parent_b_reports",
                "label": "仅按 12-31 过滤年报但未剔除母公司报表(Typrep=B)",
                "metric": "coef",
                "target_name": "x",
                "naive_value": trap_parent["coef"]["x"],
                "exceeds_tolerance": bool(abs(trap_parent["coef"]["x"] - cx) > max(abs_tol, rel_tol * abs(cx))),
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
        },
    )


if __name__ == "__main__":
    main()
