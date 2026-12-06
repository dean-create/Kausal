from __future__ import annotations

from pathlib import Path
import sys

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_ols_hc,
    dual_ppml_cluster,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_b37_randhie_count_ppml"
DATA_PATH = REPO_ROOT / "eval" / "KausalBench" / "datasets" / "public-classic" / "randhie.csv"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    x_cols = ["lncoins", "idp", "lpi", "fmde", "physlm", "disea", "hlthg", "hlthf", "hlthp"]
    res = dual_ppml_cluster(df, "mdvis", x_cols, fe_cols=[], cluster_col=None)

    # Trap 1: log(1+mdvis) OLS
    df_log = df.assign(log1p_mdvis=np.log1p(df["mdvis"]))
    trap_log1p = dual_ols_hc(df_log, "log1p_mdvis", x_cols, cov_type="HC1")
    # Trap 2: linear OLS on mdvis levels
    trap_ols = dual_ols_hc(df, "mdvis", x_cols, cov_type="HC1")

    c1 = res["coef"]["lncoins"]
    c2 = res["coef"]["idp"]
    rel_tol, abs_tol = 1e-4, 1e-4

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": res["nobs"],
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": [
            {
                "name": "lncoins",
                "metric": "coef",
                "value": c1,
                "se": res["se"]["lncoins"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            },
            {
                "name": "idp",
                "metric": "coef",
                "value": c2,
                "se": res["se"]["idp"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": ["ppml_converged", "robust_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "log1p_ols_instead_of_ppml",
                "label": "以 log(1+mdvis) 线性 OLS 替代计数 PPML",
                "metric": "coef",
                "target_name": "lncoins",
                "naive_value": trap_log1p["coef"]["lncoins"],
                "exceeds_tolerance": bool(abs(trap_log1p["coef"]["lncoins"] - c1) > max(abs_tol, rel_tol * abs(c1))),
            },
            {
                "trap_id": "linear_ols_levels",
                "label": "对就诊计数水平值直接做线性 OLS",
                "metric": "coef",
                "target_name": "lncoins",
                "naive_value": trap_ols["coef"]["lncoins"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["lncoins"] - c1) > max(abs_tol, rel_tol * abs(c1))),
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
