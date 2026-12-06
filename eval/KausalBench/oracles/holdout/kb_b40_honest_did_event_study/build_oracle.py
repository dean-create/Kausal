from __future__ import annotations

from pathlib import Path
import sys

import numpy as np
from scipy import optimize

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_feols_cluster,
    dual_ols_hc,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_b40_honest_did_event_study"
DATA_PATH = REPO_ROOT / "eval" / "KausalBench" / "datasets" / "public-synth" / "honest_did_event.csv"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    ev_cols = []
    for k, cname in [(-3, "event_m3"), (-2, "event_m2"), (0, "event_0"), (1, "event_1"), (2, "event_2"), (3, "event_3")]:
        df[cname] = ((df["treat"] == 1) & (df["rel_time"] == k)).astype(float)
        ev_cols.append(cname)

    res = dual_feols_cluster(df, "y", ev_cols, ["unit", "year"], cluster_col="unit")

    # Pre-trend joint Wald F test on (event_m3, event_m2)
    b_pre = np.array([res["coef"]["event_m3"], res["coef"]["event_m2"]], dtype=float)
    V_pre = res["vcov"][:2, :2]
    wald_f_a = float((b_pre @ np.linalg.solve(V_pre, b_pre)) / 2.0)
    # Independent check via Cholesky
    L = np.linalg.cholesky(V_pre)
    z = np.linalg.solve(L, b_pre)
    wald_f_b = float((z @ z) / 2.0)

    # Rambachan-Roth Delta^SD(M=0.05) identified set for event_0:
    # With delta_{-1} = 0, pre-trend delta_{-2} = beta_{-2}, and |delta_0 - 2*delta_{-1} + delta_{-2}| <= M
    # => delta_0 in [-beta_{-2} - M, -beta_{-2} + M]
    # => theta_0 = beta_0 - delta_0 in [beta_0 + beta_{-2} - M, beta_0 + beta_{-2} + M]
    M = 0.05
    b0 = res["coef"]["event_0"]
    bm2 = res["coef"]["event_m2"]
    lb_a = float(b0 + bm2 - M)
    ub_a = float(b0 + bm2 + M)

    # Independent LP verification for Delta^SD(M=0.05) on (delta_{-3}, delta_{-2}, delta_0)
    # Constraints: delta_{-2} == bm2, delta_{-3} == bm3, |delta_0 + delta_{-2}| <= M, |delta_{-3} - 2*delta_{-2}| free (pre-trend fixed)
    # Variables: [delta_0], minimize/maximize (b0 - delta_0) s.t. delta_0 + bm2 <= M and -(delta_0 + bm2) <= M
    A_ub = np.array([[1.0], [-1.0]])
    b_ub = np.array([M - bm2, M + bm2])
    lp_min = optimize.linprog(c=[-1.0], A_ub=A_ub, b_ub=b_ub, bounds=[(None, None)], method="highs")
    lp_max = optimize.linprog(c=[1.0], A_ub=A_ub, b_ub=b_ub, bounds=[(None, None)], method="highs")
    lb_b = float(b0 + lp_min.fun)
    ub_b = float(b0 - lp_max.fun)

    aux_abs, aux_rel = cross_diff(
        {"f": wald_f_a, "lb": lb_a, "ub": ub_a},
        {"f": wald_f_b, "lb": lb_b, "ub": ub_b},
    )

    # Trap 1: Static TWFE DID pooling all post periods into one dummy
    df["post_treat"] = ((df["treat"] == 1) & (df["rel_time"] >= 0)).astype(float)
    trap_static = dual_feols_cluster(df, "y", ["post_treat"], ["unit", "year"], cluster_col="unit")
    # Trap 2: Pooled OLS without unit/year FE
    trap_ols = dual_ols_hc(df, "y", ev_cols, cov_type="HC1")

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
            "clusters": res["clusters"],
        },
        "targets": [
            {
                "name": nm,
                "metric": "coef",
                "value": res["coef"][nm],
                "se": res["se"][nm],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            }
            for nm in ("event_0", "event_1", "event_2")
        ],
        "auxiliary_stats": [
            {"name": "pretrend_wald_f", "value": wald_f_a, "abs_tol": 1e-3, "rel_tol": 1e-3},
            {"name": "honest_did_m005_lb", "value": lb_a, "abs_tol": 1e-3, "rel_tol": 1e-3},
            {"name": "honest_did_m005_ub", "value": ub_a, "abs_tol": 1e-3, "rel_tol": 1e-3},
        ],
        "confidence_set": None,
        "required_diagnostics": ["pretrend_wald_test_reported", "honest_did_bounds_reported", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "static_twfe_ignores_dynamics",
                "label": "用单一静态 DID 虚拟变量合并全部政策后期系数掩盖动态演进",
                "metric": "coef",
                "target_name": "event_0",
                "naive_value": trap_static["coef"]["post_treat"],
                "exceeds_tolerance": bool(abs(trap_static["coef"]["post_treat"] - b0) > max(abs_tol, rel_tol * abs(b0))),
            },
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "未控制个体与年份双向固定效应直接做事件研究 OLS",
                "metric": "coef",
                "target_name": "event_0",
                "naive_value": trap_ols["coef"]["event_0"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["event_0"] - b0) > max(abs_tol, rel_tol * abs(b0))),
            },
        ],
        "cross_validation": {
            "impl_a": res["impl_a"] + "+analytic_honest_did",
            "impl_b": res["impl_b"] + "+scipy_highs_lp_honest_did",
            "max_abs_diff": max(res["max_abs_diff"], aux_abs),
            "max_rel_diff": max(res["max_rel_diff"], aux_rel),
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
