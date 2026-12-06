from __future__ import annotations

from pathlib import Path
import sys

import numpy as np
import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_feols_cluster,
    dual_ppml_cluster,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_b34_breakthrough_ppml_count"
DATA_PATH = REPO_ROOT / "data" / "最终结果-突破性和渐进性创新.xlsx"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    raw = load_readonly_table(DATA_PATH, sheet_name="Sheet1", header=0, dtype={"Symbol": str})
    df = raw.iloc[1:].copy()
    df["Symbol"] = df["Symbol"].astype(str).str.strip().str.zfill(6)
    df["Industry2"] = df["Industry2"].astype(str).str.strip()
    for col in ["year", "当年独立申请的发明数量", "渐进性创新2", "STPT", "金融业", "资不抵债", "北京上市"]:
        df[col] = pd.to_numeric(df[col], errors="coerce")

    df = df[
        (df["STPT"] != 1)
        & (df["金融业"] != 1)
        & (df["资不抵债"] != 1)
        & (df["北京上市"] != 1)
    ].dropna(subset=["Symbol", "Industry2", "year", "当年独立申请的发明数量", "渐进性创新2"]).copy()
    df["year"] = df["year"].astype(int)
    df = df[df["Industry2"].ne("") & df["Industry2"].ne("nan")].copy()

    res = dual_ppml_cluster(
        df,
        "当年独立申请的发明数量",
        ["渐进性创新2"],
        fe_cols=["Industry2", "year"],
        cluster_col="Symbol",
    )

    # Trap 1: log(1+y) OLS instead of PPML
    df["log1p_inv"] = np.log1p(df["当年独立申请的发明数量"])
    trap_log1p = dual_feols_cluster(df, "log1p_inv", ["渐进性创新2"], ["Industry2", "year"], cluster_col="Symbol")

    # Trap 2: dropping zero-count rows and running log(y) OLS
    df_pos = df[df["当年独立申请的发明数量"] > 0].copy()
    df_pos["log_inv"] = np.log(df_pos["当年独立申请的发明数量"])
    trap_drop0 = dual_feols_cluster(df_pos, "log_inv", ["渐进性创新2"], ["Industry2", "year"], cluster_col="Symbol")

    coef = res["coef"]["渐进性创新2"]
    se = res["se"]["渐进性创新2"]
    zero_share = float((df["当年独立申请的发明数量"] == 0).mean())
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
        "auxiliary_stats": [
            {"name": "zero_share", "value": zero_share, "abs_tol": 1e-4, "rel_tol": 1e-3}
        ],
        "confidence_set": None,
        "required_diagnostics": ["zero_count_retained", "ppml_converged", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "log1p_ols_instead_of_ppml",
                "label": "用 log(1+y) 线性 OLS 替代计数 PPML 估计",
                "metric": "coef",
                "target_name": "渐进性创新2",
                "naive_value": trap_log1p["coef"]["渐进性创新2"],
                "exceeds_tolerance": bool(abs(trap_log1p["coef"]["渐进性创新2"] - coef) > max(abs_tol, rel_tol * abs(coef))),
            },
            {
                "trap_id": "drop_zeros_log_ols",
                "label": "直接丢弃零专利观测并对正样本做 log(y) OLS",
                "metric": "coef",
                "target_name": "渐进性创新2",
                "naive_value": trap_drop0["coef"]["渐进性创新2"],
                "exceeds_tolerance": bool(abs(trap_drop0["coef"]["渐进性创新2"] - coef) > max(abs_tol, rel_tol * abs(coef))),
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
        {"case_id": CASE_ID, "input_sha256": {DATA_PATH.name: sha256_file(DATA_PATH)}, "zero_share": zero_share},
    )


if __name__ == "__main__":
    main()
