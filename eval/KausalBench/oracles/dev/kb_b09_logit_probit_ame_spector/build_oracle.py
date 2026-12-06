"""Build dual-implementation oracle for kb_b09_logit_probit_ame_spector."""
from __future__ import annotations
from pathlib import Path
import sys
import statsmodels.api as sm

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_probit_ame
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_logit_ame, write_oracle_pair

CASE_ID = "kb_b09_logit_probit_ame_spector"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/spector.csv")
    x_cols = ["GPA", "TUCE", "PSI"]
    lres = dual_logit_ame(df, "GRADE", x_cols)
    pres = dual_probit_ame(df, "GRADE", x_cols)

    # Naive trap: reporting raw Logit log-odds beta_PSI instead of AME
    fit_raw = sm.Logit(df["GRADE"], sm.add_constant(df[x_cols])).fit(disp=False)
    raw_beta_psi = float(fit_raw.params["PSI"])

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": lres["nobs"], "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "psi_logit_ame",
                "metric": "ame",
                "value": lres["ame"]["PSI"],
                "se": lres["se"]["PSI"],
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 5e-3,
            },
            {
                "name": "psi_probit_ame",
                "metric": "ame",
                "value": pres["ame"]["PSI"],
                "se": pres["se"]["PSI"],
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 5e-3,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": ["logit_ame_delta_se", "probit_ame_delta_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "raw_logit_log_odds_as_ame",
                "label": "把 Logit 原始对数几率系数直接当成平均边际效应汇报",
                "metric": "ame",
                "target_name": "psi_logit_ame",
                "column_slot": None,
                "naive_value": raw_beta_psi,
                "match_abs_tol": 0.05,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(raw_beta_psi - lres["ame"]["PSI"]) > 0.01),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.Logit+Probit.get_margeff",
            "impl_b": "scipy_bfgs_logit+probit_analytic_delta_ame",
            "max_abs_diff": max(lres["max_abs_diff"], pres["max_abs_diff"]),
            "max_rel_diff": max(lres["max_rel_diff"], pres["max_rel_diff"]),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": lres["nobs"]})


if __name__ == "__main__":
    main()
