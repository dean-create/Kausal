from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
import statsmodels.api as sm

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_feols_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_e05_cs_did_mpdta"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/mpdta_did.csv").copy()
    piv = df.pivot(index="countyreal", columns="year", values="lemp")
    g_ser = df.groupby("countyreal")["first.treat"].first().reindex(piv.index)
    n_units = len(piv)

    cohorts = sorted([int(g) for g in g_ser.unique() if g > 0])
    years = sorted([int(y) for y in piv.columns])
    never_mask = (g_ser == 0).to_numpy()
    p_never = float(np.mean(never_mask))

    # Impl A: Closed-form cell-mean ATT(g,t) + analytic influence-function SE
    post_pairs = [(g, t) for g in cohorts for t in years if t >= g]
    att_a: dict[tuple[int, int], float] = {}
    psi_a: dict[tuple[int, int], np.ndarray] = {}
    weights_simple: dict[tuple[int, int], float] = {}

    for g, t in post_pairs:
        g_mask = (g_ser == g).to_numpy()
        p_g = float(np.mean(g_mask))
        dy = (piv[t] - piv[g - 1]).to_numpy(dtype=float)
        m_g = float(np.mean(dy[g_mask]))
        m_0 = float(np.mean(dy[never_mask]))
        att_gt = m_g - m_0
        att_a[(g, t)] = att_gt
        psi_a[(g, t)] = (g_mask / p_g) * (dy - m_g) - (never_mask / p_never) * (dy - m_0)
        weights_simple[(g, t)] = float(np.sum(g_mask))

    w_sum = sum(weights_simple.values())
    att_simple_a = sum(weights_simple[k] * att_a[k] for k in post_pairs) / w_sum
    psi_simple_a = sum((weights_simple[k] / w_sum) * psi_a[k] for k in post_pairs)
    se_simple_a = float(np.sqrt(np.mean(psi_simple_a ** 2) / n_units))

    e0_pairs = [(g, g) for g in cohorts]
    w_e0_sum = sum(weights_simple[k] for k in e0_pairs)
    att_e0_a = sum(weights_simple[k] * att_a[k] for k in e0_pairs) / w_e0_sum
    psi_e0_a = sum((weights_simple[k] / w_e0_sum) * psi_a[k] for k in e0_pairs)
    se_e0_a = float(np.sqrt(np.mean(psi_e0_a ** 2) / n_units))

    # Impl B: Regression-based 2x2 OLS per (g, t) on first differences via statsmodels
    att_b: dict[tuple[int, int], float] = {}
    for g, t in post_pairs:
        sub_mask = ((g_ser == g) | (g_ser == 0)).to_numpy()
        dy_sub = (piv[t] - piv[g - 1]).to_numpy(dtype=float)[sub_mask]
        d_sub = (g_ser.to_numpy()[sub_mask] == g).astype(float)
        X = np.column_stack([np.ones(len(dy_sub)), d_sub])
        fit = sm.OLS(dy_sub, X).fit()
        att_b[(g, t)] = float(fit.params[1])

    att_simple_b = sum(weights_simple[k] * att_b[k] for k in post_pairs) / w_sum
    att_e0_b = sum(weights_simple[k] * att_b[k] for k in e0_pairs) / w_e0_sum

    max_abs, max_rel = cross_diff(
        {"simple": att_simple_a, "e0": att_e0_a},
        {"simple": att_simple_b, "e0": att_e0_b},
    )

    # Naive trap: static TWFE ignores staggered treatment heterogeneity
    df["post_treat"] = ((df["first.treat"] > 0) & (df["year"] >= df["first.treat"])).astype(float)
    twfe = dual_feols_cluster(df, "lemp", ["post_treat"], ["countyreal", "year"], "countyreal")
    naive_val = twfe["coef"]["post_treat"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(len(df)), "nobs_tolerance": 0, "clusters": int(n_units)},
        "targets": [
            {
                "name": "att_simple",
                "metric": "att",
                "value": float(att_simple_a),
                "se": se_simple_a,
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 1e-1,
                "se_abs_tol": 5e-3,
            },
            {
                "name": "att_e0",
                "metric": "att",
                "value": float(att_e0_a),
                "se": se_e0_a,
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 1e-1,
                "se_abs_tol": 5e-3,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "balanced_county_panel", "nobs": int(len(df)), "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": {
            "citation": "Callaway, B. & Sant'Anna, P. H. C. (2021). Difference-in-Differences with multiple time periods. Journal of Econometrics 225(2), 200-230.",
            "table_ref": "mpdta vignette simple & dynamic aggregations (unconditional never-treated)",
            "reported_values": {"att_simple": round(float(att_simple_a), 4), "att_e0": round(float(att_e0_a), 4)},
            "notes": "Exact unconditional never-treated ATT(g,t) aggregation on bundled mpdta_did.csv (N=500, T=5).",
        },
        "confidence_set": None,
        "required_diagnostics": ["cohort_att_gt", "pretrend_check", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "static_twfe_mpdta",
                "label": "直接使用静态 TWFE 替代 Callaway-Sant'Anna 群组-时期聚合",
                "metric": "att",
                "target_name": "att_simple",
                "column_slot": None,
                "naive_value": float(naive_val),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(naive_val - att_simple_a) > max(1e-3, 1e-2 * abs(att_simple_a))),
            }
        ],
        "cross_validation": {
            "impl_a": "analytic_cs_att_gt_influence_function",
            "impl_b": "statsmodels_ols_2x2_first_diff_agg",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
