"""Build dual-implementation oracle for kb_d01_did_progressive_4col."""
from __future__ import annotations
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_d01_did_progressive_4col"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("data/did.xlsx", sheet_name="Data_可读")
    y_col = "创新指数"
    x_core = "科学技术水平"
    ctrls = ["经济发展水平", "金融发展程度", "城镇化水平", "政府干预程度", "人口规模"]

    c1 = dual_ols_hc(df, y_col, [x_core], cov_type="HC1")
    c2 = dual_ols_hc(df, y_col, [x_core, *ctrls], cov_type="HC1")
    c3 = dual_feols_cluster(df, y_col, [x_core, *ctrls], fe_cols=["地区"], cluster_col="地区")
    c4 = dual_feols_cluster(df, y_col, [x_core, *ctrls], fe_cols=["地区", "year"], cluster_col="地区")

    def mk_col(slot: str, label: str, r: dict) -> dict:
        return {
            "slot_id": slot,
            "label": label,
            "sample": {"nobs": r["nobs"], "nobs_tolerance": 5, "clusters": r["clusters"]},
            "targets": [
                {
                    "name": x_core,
                    "metric": "coef",
                    "value": r["coef"][x_core],
                    "se": r["se"][x_core],
                    "rel_tol": 0.01,
                    "abs_tol": 1e-3,
                    "se_rel_tol": 0.05,
                    "se_abs_tol": 1e-3,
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
            mk_col("col_1", "Pooled OLS (No Controls)", c1),
            mk_col("col_2", "Pooled OLS + Controls", c2),
            mk_col("col_3", "City FE + Controls (Cluster City)", c3),
            mk_col("col_4", "City & Year TWFE + Controls (Cluster City)", c4),
        ],
        "sample_lineage": [
            {"step": "raw_data_readable", "nobs": int(len(df)), "tol": 0},
            {"step": "estimation_sample", "nobs": int(c4["nobs"]), "tol": 5},
        ],
        "confidence_set": None,
        "required_diagnostics": ["progressive_table_4col", "cluster_se", "sample_lineage"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "col4_uses_pooled_ols",
                "label": "在第(4)列双向固定效应槽位误填第(1)列混池 OLS 系数",
                "metric": "coef",
                "target_name": x_core,
                "column_slot": "col_4",
                "naive_value": c1["coef"][x_core],
                "match_abs_tol": 0.05,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(c1["coef"][x_core] - c4["coef"][x_core]) > 0.01),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.OLS+pyfixest.feols",
            "impl_b": "numpy_qr_hc1+pyhdfe_fwl_crv1",
            "max_abs_diff": max(r["max_abs_diff"] for r in all_res),
            "max_rel_diff": max(r["max_rel_diff"] for r in all_res),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs_col4": c4["nobs"]})


if __name__ == "__main__":
    main()
