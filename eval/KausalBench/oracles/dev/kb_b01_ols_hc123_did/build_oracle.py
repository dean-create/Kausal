"""Build dual-implementation oracle for kb_b01_ols_hc123_did."""
from __future__ import annotations
from pathlib import Path
import sys
import statsmodels.api as sm

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_b01_ols_hc123_did"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("data/did.xlsx", sheet_name="Data_可读")
    y_col = "创新指数"
    x_cols = ["科学技术水平", "经济发展水平", "金融发展程度", "城镇化水平"]
    res_hc3 = dual_ols_hc(df, y_col, x_cols, cov_type="HC3")
    res_hc1 = dual_ols_hc(df, y_col, x_cols, cov_type="HC1")

    # Naive trap: bivariate OLS without controls
    res_naive = dual_ols_hc(df, y_col, ["科学技术水平"], cov_type="HC1")
    # Classic nonrobust SE trap
    sub = df[[y_col, *x_cols]].dropna()
    ols_hom = sm.OLS(sub[y_col].to_numpy(float), sm.add_constant(sub[x_cols].to_numpy(float))).fit()
    hom_se = float(ols_hom.bse[1])

    coef = res_hc3["coef"]["科学技术水平"]
    se = res_hc3["se"]["科学技术水平"]
    naive_c = res_naive["coef"]["科学技术水平"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res_hc3["nobs"], "nobs_tolerance": 2, "clusters": None},
        "targets": [
            {
                "name": "科学技术水平",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-3,
            }
        ],
        "auxiliary_stats": [
            {"name": "se_hc1", "value": res_hc1["se"]["科学技术水平"], "abs_tol": 1e-3, "rel_tol": 0.05}
        ],
        "confidence_set": None,
        "required_diagnostics": ["hc3_robust_se", "heteroskedasticity_check"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "bivariate_ols_omit_controls",
                "label": "遗漏控制变量直接做双变量 OLS",
                "metric": "coef",
                "target_name": "科学技术水平",
                "column_slot": None,
                "naive_value": naive_c,
                "match_abs_tol": 0.05,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_c - coef) > max(1e-3, 0.01 * abs(coef))),
            },
            {
                "trap_id": "homoskedastic_se",
                "label": "使用普通同方差标准误而非 HC3 稳健标准误",
                "metric": "se",
                "target_name": "科学技术水平",
                "column_slot": None,
                "naive_value": hom_se,
                "match_abs_tol": 0.01,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(hom_se - se) > max(1e-3, 0.05 * abs(se))),
            },
        ],
        "cross_validation": {
            "impl_a": res_hc3["impl_a"],
            "impl_b": res_hc3["impl_b"],
            "max_abs_diff": max(res_hc3["max_abs_diff"], res_hc1["max_abs_diff"]),
            "max_rel_diff": max(res_hc3["max_rel_diff"], res_hc1["max_rel_diff"]),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": res_hc3["nobs"]})


if __name__ == "__main__":
    main()
