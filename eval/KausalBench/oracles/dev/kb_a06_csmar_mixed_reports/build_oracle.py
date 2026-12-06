"""Build dual-implementation oracle for kb_a06_csmar_mixed_reports."""
from __future__ import annotations
from pathlib import Path
import sys
import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, write_oracle_pair

CASE_ID = "kb_a06_csmar_mixed_reports"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    raw = load_readonly_table("datasets/public-synth/csmar_mixed_reports.xlsx", sheet_name="Sheet1", header=0)
    df = raw.iloc[2:].copy()
    df = df[df["Accper"].notna()].copy()
    for c in ["year", "x", "size", "y"]:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df["Accper"] = df["Accper"].astype(str).str.strip()
    df["Typrep"] = df["Typrep"].astype(str).str.strip()

    clean = df[df["Accper"].str.endswith("-12-31") & (df["Typrep"] == "A")].dropna(subset=["Stkcd", "year", "x", "size", "y"]).copy()
    res = dual_feols_cluster(clean, "y", ["x", "size"], fe_cols=["Stkcd", "year"], cluster_col="Stkcd")

    unfiltered = df.dropna(subset=["Stkcd", "year", "x", "size", "y"]).copy()
    res_naive = dual_feols_cluster(unfiltered, "y", ["x", "size"], fe_cols=["Stkcd", "year"], cluster_col="Stkcd")

    coef = res["coef"]["x"]
    se = res["se"]["x"]
    naive_c = res_naive["coef"]["x"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 2, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "x",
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
        "required_diagnostics": ["header_footer_cleanup", "csmar_report_filter", "cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "keep_mixed_reports",
                "label": "未筛选年报(-12-31)与合并报表(Typrep=A)直接回归",
                "metric": "coef",
                "target_name": "x",
                "column_slot": None,
                "naive_value": naive_c,
                "match_abs_tol": 1e-2,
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
