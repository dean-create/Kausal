from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    dual_entropy_weights,
    write_oracle_pair,
)

CASE_ID = "kb_b17_city_infra_entropy_weight"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("data/全国地级市-数字基础设施测算+.xlsx", sheet_name="数字基础设施").copy()
    cols = ["长途光缆线密度", "人均互联网宽带接入端口", "人均电信业务收入", "互联网普及率"]
    for c in cols:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    sub = df.dropna(subset=cols).reset_index(drop=True)

    ew = dual_entropy_weights(sub, cols)
    w_cable = ew["weights"]["长途光缆线密度"]
    w_port = ew["weights"]["人均互联网宽带接入端口"]
    w_telecom = ew["weights"]["人均电信业务收入"]
    w_internet = ew["weights"]["互联网普及率"]
    mean_score = ew["mean_score"]

    # Naive trap: equal weights 0.25 for each indicator
    naive_eq_w = 0.25

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": ew["nobs"], "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {"name": "w_cable", "metric": "weight", "value": w_cable, "se": None, "rel_tol": 1e-2, "abs_tol": 2e-3, "se_rel_tol": None, "se_abs_tol": None},
            {"name": "w_port", "metric": "weight", "value": w_port, "se": None, "rel_tol": 1e-2, "abs_tol": 2e-3, "se_rel_tol": None, "se_abs_tol": None},
            {"name": "w_telecom", "metric": "weight", "value": w_telecom, "se": None, "rel_tol": 1e-2, "abs_tol": 2e-3, "se_rel_tol": None, "se_abs_tol": None},
            {"name": "w_internet", "metric": "weight", "value": w_internet, "se": None, "rel_tol": 1e-2, "abs_tol": 2e-3, "se_rel_tol": None, "se_abs_tol": None},
            {"name": "mean_score", "metric": "mean", "value": mean_score, "se": None, "rel_tol": 1e-2, "abs_tol": 2e-3, "se_rel_tol": None, "se_abs_tol": None},
        ],
        "columns": None,
        "sample_lineage": [{"step": "complete_4ind_rows", "nobs": ew["nobs"], "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["weights_sum_to_1"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "equal_weights_instead_of_entropy",
                "label": "直接使用等权 0.25 替代熵权法信息熵权重",
                "metric": "weight",
                "target_name": "w_cable",
                "column_slot": None,
                "naive_value": naive_eq_w,
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(naive_eq_w - w_cable) > max(2e-3, 1e-2 * abs(w_cable))),
            }
        ],
        "cross_validation": {
            "impl_a": ew["impl_a"],
            "impl_b": ew["impl_b"],
            "max_abs_diff": ew["max_abs_diff"],
            "max_rel_diff": ew["max_rel_diff"],
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
