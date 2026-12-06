"""Build dual-implementation oracle for kb_a02_internet_imputation_caliber."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, write_oracle_pair

CASE_ID = "kb_a02_internet_imputation_caliber"
ORACLE_DIR = Path(__file__).resolve().parent


def _prep(sheet: str, y_col: str) -> pd.DataFrame:
    df = load_readonly_table("data/地级市-互联网普及率.xlsx", sheet_name=sheet)
    df = df[["地区", "年份", "常住人口数_千人", y_col]].copy()
    df = df.dropna(subset=["地区", "年份", "常住人口数_千人", y_col])
    df["年份"] = pd.to_numeric(df["年份"], errors="coerce")
    df["常住人口数_千人"] = pd.to_numeric(df["常住人口数_千人"], errors="coerce")
    df[y_col] = pd.to_numeric(df[y_col], errors="coerce")
    df = df.dropna()
    df = df[df["常住人口数_千人"] > 0].copy()
    df["ln_pop"] = np.log(df["常住人口数_千人"])
    return df


def main() -> None:
    y_col = "每百人互联网宽带用户_常住人口口径"
    df_raw = _prep("原始数据", y_col)
    res = dual_feols_cluster(df_raw, y_col, ["ln_pop"], fe_cols=["地区", "年份"], cluster_col="地区")

    y_huji = "每百人互联网宽带用户_户籍人口口径"
    df_huji = _prep("原始数据", y_huji)
    res_huji = dual_feols_cluster(df_huji, y_huji, ["ln_pop"], fe_cols=["地区", "年份"], cluster_col="地区")

    df_lin = _prep("线性插值", y_col)
    res_lin = dual_feols_cluster(df_lin, y_col, ["ln_pop"], fe_cols=["地区", "年份"], cluster_col="地区")

    coef = res["coef"]["ln_pop"]
    se = res["se"]["ln_pop"]
    c_huji = res_huji["coef"]["ln_pop"]
    c_lin = res_lin["coef"]["ln_pop"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "ln_pop",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": 0.01,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-2,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["sheet_selection_audit", "caliber_audit", "cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "wrong_caliber_huji",
                "label": "误用户籍人口口径替代常住人口口径",
                "metric": "coef",
                "target_name": "ln_pop",
                "column_slot": None,
                "naive_value": c_huji,
                "match_abs_tol": 0.1,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(c_huji - coef) > max(1e-2, 0.01 * abs(coef))),
            },
            {
                "trap_id": "wrong_sheet_linear_interp",
                "label": "误用线性插值工作表替代原始数据工作表",
                "metric": "coef",
                "target_name": "ln_pop",
                "column_slot": None,
                "naive_value": c_lin,
                "match_abs_tol": 0.1,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(c_lin - coef) > max(1e-2, 0.01 * abs(coef))),
            },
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
        {"case_id": CASE_ID, "sheet": "原始数据", "nobs": res["nobs"], "clusters": res["clusters"]},
    )


if __name__ == "__main__":
    main()
