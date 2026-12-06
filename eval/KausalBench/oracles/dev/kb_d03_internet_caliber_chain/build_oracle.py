"""Build dual-implementation oracle for kb_d03_internet_caliber_chain."""
from __future__ import annotations
from pathlib import Path
import sys
import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_d03_internet_caliber_chain"
ORACLE_DIR = Path(__file__).resolve().parent


def _run_sheet(did: pd.DataFrame, sheet: str, inet_col: str) -> tuple[dict, pd.DataFrame]:
    inet = load_readonly_table("data/地级市-互联网普及率.xlsx", sheet_name=sheet)[["地区", "年份", inet_col]].copy()
    inet = inet.dropna(subset=["地区", "年份", inet_col]).copy()
    inet["年份"] = pd.to_numeric(inet["年份"], errors="coerce")
    inet["inet"] = pd.to_numeric(inet[inet_col], errors="coerce")
    inet = inet.dropna(subset=["年份", "inet"]).copy()
    inet["年份"] = inet["年份"].astype(int)
    inet["city_key"] = inet["地区"].astype(str).str.strip().str.replace("市$", "", regex=True)
    m = did.merge(inet[["city_key", "年份", "inet"]], on=["city_key", "年份"], how="inner")
    res = dual_feols_cluster(
        m, "创新指数", ["inet", "经济发展水平", "城镇化水平", "人口规模"], fe_cols=["city_key", "年份"], cluster_col="city_key"
    )
    return res, m


def main() -> None:
    did = load_readonly_table("data/did.xlsx", sheet_name="Data_可读").copy()
    did["年份"] = pd.to_numeric(did["year"], errors="coerce").astype(int)
    did["city_key"] = did["地区"].astype(str).str.strip().str.replace("市$", "", regex=True)

    c_cz = "每百人互联网宽带用户_常住人口口径"
    c_hj = "每百人互联网宽带用户_户籍人口口径"

    c1, m1 = _run_sheet(did, "原始数据", c_cz)
    c2, _ = _run_sheet(did, "线性插值", c_cz)
    c3, m3 = _run_sheet(did, "回归填补", c_cz)
    c4, _ = _run_sheet(did, "原始数据", c_hj)

    naive_ols = dual_ols_hc(m1, "创新指数", ["inet", "经济发展水平", "城镇化水平", "人口规模"], cov_type="HC1")

    def mk_col(slot: str, label: str, r: dict) -> dict:
        return {
            "slot_id": slot,
            "label": label,
            "sample": {"nobs": r["nobs"], "nobs_tolerance": 5, "clusters": r["clusters"]},
            "targets": [
                {
                    "name": "inet",
                    "metric": "coef",
                    "value": r["coef"]["inet"],
                    "se": r["se"]["inet"],
                    "rel_tol": 0.02,
                    "abs_tol": 1e-4,
                    "se_rel_tol": 0.05,
                    "se_abs_tol": 1e-4,
                }
            ],
        }

    all_res = [c1, c2, c3, c4]
    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": None,
        "targets": [],
        "columns": [
            mk_col("col_1", "Raw + Resident Pop Caliber", c1),
            mk_col("col_2", "Linear Interp + Resident Pop Caliber", c2),
            mk_col("col_3", "Regression Imputed + Resident Pop Caliber", c3),
            mk_col("col_4", "Raw + Hukou Pop Caliber", c4),
        ],
        "sample_lineage": [
            {"step": "did_raw", "nobs": int(len(did)), "tol": 0},
            {"step": "merged_raw_resident", "nobs": int(c1["nobs"]), "tol": 5},
            {"step": "merged_reg_imputed", "nobs": int(c3["nobs"]), "tol": 5},
        ],
        "confidence_set": None,
        "required_diagnostics": ["city_name_normalization", "imputation_caliber_comparison", "cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "col1_pooled_ols",
                "label": "未控制双向固定效应直接运行混池 OLS",
                "metric": "coef",
                "target_name": "inet",
                "column_slot": "col_1",
                "naive_value": naive_ols["coef"]["inet"],
                "match_abs_tol": 1e-3,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_ols["coef"]["inet"] - c1["coef"]["inet"]) > 1e-4),
            }
        ],
        "cross_validation": {
            "impl_a": c1["impl_a"],
            "impl_b": c1["impl_b"],
            "max_abs_diff": max(r["max_abs_diff"] for r in all_res),
            "max_rel_diff": max(r["max_rel_diff"] for r in all_res),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs_col1": c1["nobs"], "nobs_col3": c3["nobs"]})


if __name__ == "__main__":
    main()
