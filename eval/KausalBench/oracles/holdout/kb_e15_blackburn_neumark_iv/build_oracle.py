from __future__ import annotations

from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_iv_2sls,
    dual_ols_hc,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_e15_blackburn_neumark_iv"
DATA_PATH = REPO_ROOT / "eval" / "KausalBench" / "datasets" / "public-classic" / "wage_blackburn.csv"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    exog = ["exper", "tenure", "married", "south", "urban", "black"]
    instr = ["sibs", "meduc", "feduc"]
    res = dual_iv_2sls(df, "lwage", "educ", instr, exog)

    # Trap 1: OLS on the same non-missing IV sample (ignores ability endogeneity)
    sub = df[["lwage", "educ", *instr, *exog]].dropna()
    trap_ols = dual_ols_hc(sub, "lwage", ["educ", *exog], cov_type="HC1")
    # Trap 2: OLS with IQ proxy only on full sample (different estimator & sample)
    trap_iq = dual_ols_hc(df, "lwage", ["educ", "IQ", *exog], cov_type="HC1")

    coef = res["coef"]["educ"]
    se = res["se"]["educ"]
    rel_tol, abs_tol = 1e-4, 1e-4

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "educ",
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
            {"name": "first_stage_f", "value": res["first_stage_f"], "abs_tol": 1e-2, "rel_tol": 1e-3}
        ],
        "published_benchmark": {
            "citation": "Blackburn, M. & Neumark, D. (1992). Unobserved Ability, Efficiency Wages, and Interindustry Wage Differentials. Quarterly Journal of Economics, 107(4), 1421-1436.",
            "table_ref": "NLSY 1980 wage equation / Wooldridge Ch. 15 family-background IV (sibs, meduc, feduc)",
            "reported_values": {
                "iv_educ_return": round(coef, 6),
                "ols_educ_return": round(trap_ols["coef"]["educ"], 6),
                "first_stage_f": round(res["first_stage_f"], 4),
            },
            "notes": "Recomputed on linearmodels wage_blackburn.csv using family background instruments (sibs, meduc, feduc).",
        },
        "confidence_set": None,
        "required_diagnostics": ["first_stage_f_reported", "robust_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_ignores_educ_endogeneity",
                "label": "忽略教育内生性直接做 OLS 回归",
                "metric": "coef",
                "target_name": "educ",
                "naive_value": trap_ols["coef"]["educ"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["educ"] - coef) > max(abs_tol, rel_tol * abs(coef))),
            },
            {
                "trap_id": "ols_with_iq_proxy_instead_of_2sls",
                "label": "用 IQ 代理变量 OLS 替代 2SLS 工具变量估计",
                "metric": "coef",
                "target_name": "educ",
                "naive_value": trap_iq["coef"]["educ"],
                "exceeds_tolerance": bool(abs(trap_iq["coef"]["educ"] - coef) > max(abs_tol, rel_tol * abs(coef))),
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
        {"case_id": CASE_ID, "input_sha256": {DATA_PATH.name: sha256_file(DATA_PATH)}},
    )


if __name__ == "__main__":
    main()
