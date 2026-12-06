from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import openpyxl
import pandas as pd

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_a13_sbm_offset_header_parse"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    wb = openpyxl.load_workbook(REPO / "data" / "计算用数据.xlsx", read_only=True, data_only=True)
    ws = wb["Supper_SBM"]
    grid = [list(r) for r in ws.iter_rows(values_only=True)]
    wb.close()

    # Locate input table header ("DMU", "x1", ...) and result table header ("DMU", "rho*", ...)
    inp_rows = []
    res_rows = []
    for r_idx, row in enumerate(grid):
        for c_idx, val in enumerate(row):
            if val == "DMU" and c_idx + 1 < len(row) and row[c_idx + 1] == "x1":
                hdr = row[c_idx : c_idx + 7]
                for rr in grid[r_idx + 1 :]:
                    if c_idx < len(rr) and isinstance(rr[c_idx], str) and rr[c_idx].startswith("D"):
                        inp_rows.append(dict(zip(hdr, rr[c_idx : c_idx + 7])))
                    else:
                        break
            if val == "DMU" and c_idx + 1 < len(row) and row[c_idx + 1] == "rho*":
                hdr = row[c_idx : c_idx + 6]
                for rr in grid[r_idx + 1 :]:
                    if c_idx < len(rr) and isinstance(rr[c_idx], str) and rr[c_idx].startswith("D"):
                        res_rows.append(dict(zip(hdr, rr[c_idx : c_idx + 6])))
                    else:
                        break

    df_inp = pd.DataFrame(inp_rows)
    df_res = pd.DataFrame(res_rows)
    merged = pd.merge(df_inp, df_res, on="DMU", how="inner")
    for c in ["x1", "x2", "x3", "x4", "y1", "y2", "rho*"]:
        merged[c] = pd.to_numeric(merged[c], errors="coerce")

    est = dual_ols_hc(merged, "rho*", ["y1", "x2"], cov_type="HC1")

    # Naive trap: reading sheet directly with pandas default header=0 produces garbage row count (38 rows, all Unnamed)
    naive_raw = pd.read_excel(REPO / "data" / "计算用数据.xlsx", sheet_name="Supper_SBM")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": est["nobs"], "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "y1",
                "metric": "coef",
                "value": est["coef"]["y1"],
                "se": est["se"]["y1"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-4,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 1e-3,
            },
            {
                "name": "x2",
                "metric": "coef",
                "value": est["coef"]["x2"],
                "se": est["se"]["x2"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-5,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 1e-4,
            },
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "raw_sheet_rows", "nobs": int(len(naive_raw)), "tol": 2},
            {"step": "parsed_dmu_rows", "nobs": int(len(merged)), "tol": 0},
        ],
        "auxiliary_stats": [
            {"name": "mean_rho_star", "value": float(merged["rho*"].mean()), "abs_tol": 1e-4, "rel_tol": 1e-3}
        ],
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["dirty_header_localization", "sample_lineage"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "default_header_parse",
                "label": "直接使用默认 header=0 读取整张工作表导致行数错位且表头全为 Unnamed",
                "metric": "nobs",
                "target_name": "y1",
                "column_slot": None,
                "naive_value": int(len(naive_raw)),
                "match_abs_tol": 2.0,
                "match_rel_tol": 0.1,
                "exceeds_tolerance": bool(len(naive_raw) != est["nobs"]),
            }
        ],
        "cross_validation": {
            "impl_a": est["impl_a"],
            "impl_b": est["impl_b"],
            "max_abs_diff": est["max_abs_diff"],
            "max_rel_diff": est["max_rel_diff"],
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
