"""Build dual-implementation oracle for kb_b06_wls_bcg."""
from __future__ import annotations
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_wls
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_b06_wls_bcg"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/metafor_bcg_wls.csv")
    res = dual_wls(df, "yi", ["ablat"], "precision_weight", cov_type="nonrobust")
    naive_ols = dual_ols_hc(df, "yi", ["ablat"], cov_type="HC1")

    coef = res["coef"]["ablat"]
    se = res["se"]["ablat"]
    naive_c = naive_ols["coef"]["ablat"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "ablat",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": 0.01,
                "abs_tol": 1e-4,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-4,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["weight_positivity_check", "wls_residual_check"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "unweighted_ols",
                "label": "忽略逆方差权重直接运行未加权 OLS",
                "metric": "coef",
                "target_name": "ablat",
                "column_slot": None,
                "naive_value": naive_c,
                "match_abs_tol": 1e-3,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_c - coef) > max(1e-4, 0.01 * abs(coef))),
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
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": res["nobs"]})


if __name__ == "__main__":
    main()
