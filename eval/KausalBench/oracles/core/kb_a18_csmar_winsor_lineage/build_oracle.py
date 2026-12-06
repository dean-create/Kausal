from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    dual_feols_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_a18_csmar_winsor_lineage"
ORACLE_DIR = Path(__file__).resolve().parent


def winsorize_series(s: pd.Series, lo: float = 0.01, hi: float = 0.99) -> pd.Series:
    ql, qh = s.quantile(lo), s.quantile(hi)
    return s.clip(lower=ql, upper=qh)


def main() -> None:
    raw = pd.read_excel(REPO / "eval/KausalBench/datasets/public-synth/csmar_mixed_reports.xlsx", sheet_name="Sheet1", dtype={"Stkcd": str})
    # Drop the 2 extra header description rows (index 0, 1) and footer rows (where year is non-numeric)
    df = raw.iloc[2:].copy()
    df["year"] = pd.to_numeric(df["year"], errors="coerce")
    df = df.dropna(subset=["year"]).copy()
    df["year"] = df["year"].astype(int)
    df["Stkcd"] = df["Stkcd"].astype(str).str.strip().str.zfill(6)
    for c in ["x", "size", "y"]:
        df[c] = pd.to_numeric(df[c], errors="coerce")

    annual_cons = df[df["Accper"].astype(str).str.endswith("12-31") & (df["Typrep"].astype(str).str.strip() == "A")].copy()
    for c in ["y", "x", "size"]:
        annual_cons[c] = winsorize_series(annual_cons[c], 0.01, 0.99)

    res = dual_feols_cluster(annual_cons, "y", ["x", "size"], ["Stkcd", "year"], "Stkcd")

    # Naive trap: no filtering of quarterly / parent reports and no winsorization
    naive_res = dual_feols_cluster(df, "y", ["x", "size"], ["Stkcd", "year"], "Stkcd")
    b_true = res["coef"]["x"]
    b_naive = naive_res["coef"]["x"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "x",
                "metric": "coef",
                "value": b_true,
                "se": res["se"]["x"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
            {
                "name": "size",
                "metric": "coef",
                "value": res["coef"]["size"],
                "se": res["se"]["size"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "parsed_data_rows", "nobs": int(len(df)), "tol": 0},
            {"step": "annual_consolidated_rows", "nobs": int(len(annual_cons)), "tol": 0},
            {"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 0},
        ],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["sample_lineage", "winsorize_bounds", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "unfiltered_mixed_reports_no_winsor",
                "label": "未过滤季报与母公司报表且未缩尾直接回归",
                "metric": "coef",
                "target_name": "x",
                "column_slot": None,
                "naive_value": float(b_naive),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(b_naive - b_true) > max(1e-3, 1e-2 * abs(b_true))),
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
