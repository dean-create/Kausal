from __future__ import annotations

from pathlib import Path
import sys

import numpy as np
import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file
from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_feols_cluster,
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_a19_green_tax_triple_header_xls"
DATA_PATH = REPO_ROOT / "data" / "中国各省绿色税收相关数据（2007-2022年）.xls"
ORACLE_DIR = Path(__file__).resolve().parent


def _extract_block(raw: pd.DataFrame, start_col: int) -> pd.DataFrame:
    df = pd.DataFrame({
        "province": raw.iloc[2:, 0].astype(str).str.strip(),
        "year": pd.to_numeric(raw.iloc[2:, 2], errors="coerce"),
        "total_tax": pd.to_numeric(raw.iloc[2:, start_col], errors="coerce"),
    })
    tax_cols = []
    for k in range(1, 9):
        cname = f"tax_{k}"
        df[cname] = pd.to_numeric(raw.iloc[2:, start_col + k], errors="coerce")
        tax_cols.append(cname)
    df = df.dropna(subset=["province", "year", "total_tax", *tax_cols]).copy()
    df = df[(df["year"] >= 2007) & (df["year"] <= 2022) & (df["total_tax"] > 0)].copy()
    df["year"] = df["year"].astype(int)
    df["green_tax"] = df[tax_cols].sum(axis=1)
    df["green_share"] = df["green_tax"] / df["total_tax"]
    df["ln_total_tax"] = np.log(df["total_tax"])
    return df.reset_index(drop=True)


def main() -> None:
    raw = load_readonly_table(DATA_PATH, sheet_name="绿色税收", header=None, use_cache=False)
    df_orig = _extract_block(raw, start_col=3)
    res = dual_feols_cluster(df_orig, "green_share", ["ln_total_tax"], ["province", "year"], cluster_col="province")

    # Trap 1: mistakenly using block 2 (线性插值法) instead of 原始数据
    df_interp = _extract_block(raw, start_col=12)
    trap_interp = dual_feols_cluster(df_interp, "green_share", ["ln_total_tax"], ["province", "year"], cluster_col="province")

    # Trap 2: pooled OLS without fixed effects
    trap_ols = dual_ols_hc(df_orig, "green_share", ["ln_total_tax"], cov_type="HC1")

    coef = res["coef"]["ln_total_tax"]
    se = res["se"]["ln_total_tax"]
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
                "name": "ln_total_tax",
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
            {"step": "raw_sheet_rows_after_2row_header", "nobs": int(len(raw) - 2), "tol": 0},
            {"step": "orig_block_complete_2007_2022", "nobs": int(len(df_orig)), "tol": 0},
            {"step": "estimation_sample", "nobs": int(res["nobs"]), "tol": 0},
        ],
        "confidence_set": None,
        "required_diagnostics": ["multi_header_parsed", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "used_interpolated_block_instead_of_raw",
                "label": "误用第二块「线性插值法」重名列而非第一块「原始数据」",
                "metric": "coef",
                "target_name": "ln_total_tax",
                "naive_value": trap_interp["coef"]["ln_total_tax"],
                "exceeds_tolerance": bool(abs(trap_interp["coef"]["ln_total_tax"] - coef) > max(abs_tol, rel_tol * abs(coef))),
            },
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "忽略省份与年份双向固定效应直接做混合 OLS",
                "metric": "coef",
                "target_name": "ln_total_tax",
                "naive_value": trap_ols["coef"]["ln_total_tax"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["ln_total_tax"] - coef) > max(abs_tol, rel_tol * abs(coef))),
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
            "trap_interp_nobs": trap_interp["nobs"],
        },
    )


if __name__ == "__main__":
    main()
