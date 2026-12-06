from __future__ import annotations

from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_ols_hc,
    dual_tobit_left0,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_e14_fair1978_tobit"
DATA_PATH = REPO_ROOT / "eval" / "KausalBench" / "datasets" / "public-classic" / "fair.csv"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    x_cols = ["rate_marriage", "age", "yrs_married", "children", "religious", "educ", "occupation", "occupation_husb"]
    res = dual_tobit_left0(df, "affairs", x_cols)

    trap_ols = dual_ols_hc(df, "affairs", x_cols, cov_type="HC1")
    trap_pos = dual_ols_hc(df[df["affairs"] > 0], "affairs", x_cols, cov_type="HC1")

    c_rm = res["coef"]["rate_marriage"]
    rel_tol, abs_tol = 1e-3, 1e-3

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": nm,
                "metric": "coef",
                "value": res["coef"][nm],
                "se": res["se"][nm],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 5e-3,
                "se_abs_tol": 1e-3,
            }
            for nm in ("rate_marriage", "yrs_married", "religious")
        ],
        "auxiliary_stats": [
            {"name": "censored_share", "value": res["censored_share"], "abs_tol": 1e-4, "rel_tol": 1e-3},
            {"name": "sigma", "value": res["sigma"], "abs_tol": 1e-3, "rel_tol": 1e-3},
        ],
        "published_benchmark": {
            "citation": "Fair, R. C. (1978). A Theory of Extramarital Affairs. Journal of Political Economy, 86(1), 45-61.",
            "table_ref": "Table 4 (Redbook 1974 survey sample, N=6,366, left-censored Tobit at 0)",
            "reported_values": {
                "rate_marriage_sign": "negative",
                "religious_sign": "negative",
                "yrs_married_sign": "positive",
                "censored_share": round(res["censored_share"], 4),
            },
            "notes": "Recomputed on statsmodels Redbook fair.csv (N=6,366) via dual independent Tobit MLE implementations.",
        },
        "confidence_set": None,
        "required_diagnostics": ["left_censored_share_reported", "tobit_mle_converged"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_all_ignores_68pct_censoring",
                "label": "忽略近 68% 左删失零值直接做 OLS 导致系数严重衰减",
                "metric": "coef",
                "target_name": "rate_marriage",
                "naive_value": trap_ols["coef"]["rate_marriage"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["rate_marriage"] - c_rm) > max(abs_tol, rel_tol * abs(c_rm))),
            },
            {
                "trap_id": "ols_positive_only_truncation",
                "label": "仅在 affairs > 0 子样本上做 OLS 造成截断偏误",
                "metric": "coef",
                "target_name": "rate_marriage",
                "naive_value": trap_pos["coef"]["rate_marriage"],
                "exceeds_tolerance": bool(abs(trap_pos["coef"]["rate_marriage"] - c_rm) > max(abs_tol, rel_tol * abs(c_rm))),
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
