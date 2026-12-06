"""Build dual-implementation oracle for kb_e02_card_krueger_did."""
from __future__ import annotations
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_e02_card_krueger_did"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/card_krueger_public_long.csv").copy()
    df["did"] = df["treated"] * df["t"]
    res = dual_feols_cluster(df, "fte", ["treated", "t", "did"], fe_cols=[], cluster_col="store")

    # Naive trap: post-period cross-sectional difference only (t == 1)
    post = df[df["t"] == 1].copy()
    naive_post = dual_ols_hc(post, "fte", ["treated"], cov_type="HC1")

    coef = res["coef"]["did"]
    se = res["se"]["did"]
    naive_c = naive_post["coef"]["treated"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 0, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "did",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": 0.01,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.05,
                "se_abs_tol": 2e-2,
            }
        ],
        "published_benchmark": {
            "citation": "Card, D. & Krueger, A. B. (1994). Minimum Wages and Employment: A Case Study of the Fast-Food Industry in New Jersey and Pennsylvania. AER 84(4), 772-793.",
            "table_ref": "Table 3 (NJ - PA difference-in-differences of FTE employment)",
            "reported_values": {"did_fte": 2.76, "se": 1.36},
            "notes": "Public unbalanced 794 store-wave panel; cluster-robust SE at store level.",
        },
        "confidence_set": None,
        "required_diagnostics": ["did_2x2_cell_means", "store_cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "post_only_cross_section",
                "label": "忽略调薪前基期差异仅比较政策后横截面均值差",
                "metric": "coef",
                "target_name": "did",
                "column_slot": None,
                "naive_value": naive_c,
                "match_abs_tol": 0.1,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_c - coef) > 0.1),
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
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": res["nobs"], "clusters": res["clusters"]})


if __name__ == "__main__":
    main()
