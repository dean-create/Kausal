from __future__ import annotations

from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_heckman_twostep,
    dual_iv_2sls,
    dual_ols_hc,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_d15_mroz_ols_iv_heckman_chain"
DATA_PATH = REPO_ROOT / "eval" / "KausalBench" / "datasets" / "public-classic" / "mroz.csv"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    df_work = df[df["inlf"] == 1].dropna(subset=["lwage", "educ", "exper", "expersq", "motheduc", "fatheduc"]).copy()

    r_ols = dual_ols_hc(df_work, "lwage", ["educ", "exper", "expersq"], cov_type="HC1")
    r_iv = dual_iv_2sls(df_work, "lwage", "educ", ["motheduc", "fatheduc"], ["exper", "expersq"])
    r_heck = dual_heckman_twostep(
        df,
        select_col="inlf",
        y_col="lwage",
        x_cols=["educ", "exper", "expersq"],
        z_cols=["educ", "exper", "expersq", "nwifeinc", "age", "kidslt6", "kidsge6"],
    )

    c_iv = r_iv["coef"]["educ"]
    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": r_ols["nobs"], "nobs_tolerance": 0, "clusters": None},
        "targets": [],
        "columns": [
            {
                "slot_id": "col1_ols_hc1",
                "label": "OLS (inlf==1, HC1)",
                "sample": {"nobs": r_ols["nobs"], "nobs_tolerance": 0, "clusters": None},
                "targets": [
                    {
                        "name": "educ",
                        "metric": "coef",
                        "value": r_ols["coef"]["educ"],
                        "se": r_ols["se"]["educ"],
                        "rel_tol": 1e-4,
                        "abs_tol": 1e-4,
                        "se_rel_tol": 1e-3,
                        "se_abs_tol": 1e-4,
                    }
                ],
            },
            {
                "slot_id": "col2_iv_2sls",
                "label": "2SLS (IV: motheduc, fatheduc)",
                "sample": {"nobs": r_iv["nobs"], "nobs_tolerance": 0, "clusters": None},
                "targets": [
                    {
                        "name": "educ",
                        "metric": "coef",
                        "value": c_iv,
                        "se": r_iv["se"]["educ"],
                        "rel_tol": 1e-4,
                        "abs_tol": 1e-4,
                        "se_rel_tol": 1e-3,
                        "se_abs_tol": 1e-4,
                    }
                ],
            },
            {
                "slot_id": "col3_heckman_2step",
                "label": "Heckman Two-Step Selection",
                "sample": {"nobs": r_heck["nobs"], "nobs_tolerance": 0, "clusters": None},
                "targets": [
                    {
                        "name": "educ",
                        "metric": "coef",
                        "value": r_heck["coef"]["educ"],
                        "se": r_heck["se"]["educ"],
                        "rel_tol": 1e-4,
                        "abs_tol": 1e-4,
                        "se_rel_tol": 2e-2,
                        "se_abs_tol": 5e-3,
                    }
                ],
            },
        ],
        "auxiliary_stats": [
            {"name": "iv_first_stage_f", "value": r_iv["first_stage_f"], "abs_tol": 1e-2, "rel_tol": 1e-3},
            {"name": "heckman_imr_coef", "value": r_heck["coef"]["_imr"], "abs_tol": 1e-3, "rel_tol": 1e-3},
        ],
        "confidence_set": None,
        "required_diagnostics": ["first_stage_f_reported", "heckman_imr_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_reported_as_2sls",
                "label": "忽略教育内生性将 OLS 系数直接作为 2SLS 因果回报汇报",
                "metric": "coef",
                "target_name": "educ",
                "column_slot": "col2_iv_2sls",
                "naive_value": r_ols["coef"]["educ"],
                "exceeds_tolerance": bool(abs(r_ols["coef"]["educ"] - c_iv) > 1e-3),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels+linearmodels.IV2SLS+Probit_Heckman",
            "impl_b": "numpy_qr_ols+numpy_2sls+scipy_bfgs_probit_heckman",
            "max_abs_diff": max(r["max_abs_diff"] for r in (r_ols, r_iv, r_heck)),
            "max_rel_diff": max(r["max_rel_diff"] for r in (r_ols, r_iv, r_heck)),
        },
    }
    assert_precision_and_traps(oracle_doc)
    write_oracle_pair(
        ORACLE_DIR,
        oracle_doc,
        {"case_id": CASE_ID, "input_sha256": {DATA_PATH.name: sha256_file(DATA_PATH)}},
    )


if __name__ == "__main__":
    main()
