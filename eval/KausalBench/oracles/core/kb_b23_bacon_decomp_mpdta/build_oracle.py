from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_feols_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_b23_bacon_decomp_mpdta"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/mpdta_did.csv").copy()
    df["post_treat"] = ((df["first.treat"] > 0) & (df["year"] >= df["first.treat"])).astype(float)

    # Impl A: Exact Goodman-Bacon (2021) 2x2 decomposition (Theorem 1)
    T = int(df["year"].nunique())
    years = sorted(df["year"].unique())
    cohorts = sorted([int(g) for g in df["first.treat"].unique() if g > 0])
    n_total_units = int(df["countyreal"].nunique())

    # Group shares n_g and treatment timing shares D_g
    unit_g = df.groupby("countyreal")["first.treat"].first()
    n_share = {int(g): float((unit_g == g).mean()) for g in [0, *cohorts]}
    d_bar = {int(g): float(df.loc[df["first.treat"] == g, "post_treat"].mean()) for g in [0, *cohorts]}

    # Variance of demeaned D_it: V_D = mean(D_tilde^2)
    d_i = df.groupby("countyreal")["post_treat"].transform("mean")
    d_t = df.groupby("year")["post_treat"].transform("mean")
    d_all = df["post_treat"].mean()
    d_tilde = (df["post_treat"] - d_i - d_t + d_all).to_numpy(dtype=float)
    V_D = float(np.mean(d_tilde ** 2))

    # Mean y by (cohort, year)
    ym = df.groupby(["first.treat", "year"])["lemp"].mean().unstack()

    # Helper for 2x2 DiD
    def mean_window(g: int, yrs: list[int]) -> float:
        return float(ym.loc[g, yrs].mean())

    w_tvn = 0.0
    w_evl = 0.0
    w_lve = 0.0
    weighted_sum = 0.0

    # 1. Treated vs Never-treated (g vs 0)
    for g in cohorts:
        pre = [y for y in years if y < g]
        post = [y for y in years if y >= g]
        beta_g0 = (mean_window(g, post) - mean_window(g, pre)) - (mean_window(0, post) - mean_window(0, pre))
        n_g0 = n_share[g] / (n_share[g] + n_share[0])
        v_g0 = n_g0 * (1.0 - n_g0) * d_bar[g] * (1.0 - d_bar[g])
        s_g0 = ((n_share[g] + n_share[0]) ** 2) * v_g0 / V_D
        w_tvn += s_g0
        weighted_sum += s_g0 * beta_g0

    # 2. Timing pairs (k < l)
    for idx_k, k in enumerate(cohorts):
        for l in cohorts[idx_k + 1 :]:
            pre_k = [y for y in years if y < k]
            mid = [y for y in years if k <= y < l]
            post_l = [y for y in years if y >= l]
            n_kl = n_share[k] / (n_share[k] + n_share[l])

            # Earlier (k) vs Later (l) over pre_k and mid
            beta_kl = (mean_window(k, mid) - mean_window(k, pre_k)) - (mean_window(l, mid) - mean_window(l, pre_k))
            v_kl = n_kl * (1.0 - n_kl) * ((d_bar[k] - d_bar[l]) / (1.0 - d_bar[l])) * ((1.0 - d_bar[k]) / (1.0 - d_bar[l]))
            s_kl = (((n_share[k] + n_share[l]) * (1.0 - d_bar[l])) ** 2) * v_kl / V_D
            w_evl += s_kl
            weighted_sum += s_kl * beta_kl

            # Later (l) vs Earlier (k) over mid and post_l
            beta_lk = (mean_window(l, post_l) - mean_window(l, mid)) - (mean_window(k, post_l) - mean_window(k, mid))
            v_lk = n_kl * (1.0 - n_kl) * (d_bar[l] / d_bar[k]) * ((d_bar[k] - d_bar[l]) / d_bar[k])
            s_lk = (((n_share[k] + n_share[l]) * d_bar[k]) ** 2) * v_lk / V_D
            w_lve += s_lk
            weighted_sum += s_lk * beta_lk

    assert abs((w_tvn + w_evl + w_lve) - 1.0) < 1e-12, f"Weights sum != 1: {w_tvn + w_evl + w_lve}"

    # Impl B: pyfixest.feols static TWFE
    twfe = dual_feols_cluster(df, "lemp", ["post_treat"], ["countyreal", "year"], "countyreal")
    beta_twfe_b = twfe["coef"]["post_treat"]

    max_abs, max_rel = cross_diff({"beta_twfe": weighted_sum}, {"beta_twfe": beta_twfe_b})

    # Naive trap: equal-weight average of the 3 Treated-vs-Never weights (1/3) instead of exact variance weight
    naive_equal_tvn = 1.0 / 3.0

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": int(len(df)), "nobs_tolerance": 0, "clusters": int(n_total_units)},
        "targets": [
            {
                "name": "beta_twfe",
                "metric": "coef",
                "value": float(weighted_sum),
                "se": twfe["se"]["post_treat"],
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 3e-3,
            },
            {
                "name": "weight_treated_vs_never",
                "metric": "weight",
                "value": float(w_tvn),
                "se": None,
                "rel_tol": 1e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
            {
                "name": "weight_later_vs_earlier",
                "metric": "weight",
                "value": float(w_lve),
                "se": None,
                "rel_tol": 2e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "balanced_county_panel", "nobs": int(len(df)), "tol": 0}],
        "auxiliary_stats": [
            {"name": "weight_earlier_vs_later", "value": float(w_evl), "abs_tol": 2e-3, "rel_tol": 2e-2}
        ],
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["bacon_weights_sum_to_1", "forbidden_comparison_weight"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "equal_2x2_weights",
                "label": "假设各组 2×2 比较等权（1/3）而未按 Goodman-Bacon 方差加权计算",
                "metric": "weight",
                "target_name": "weight_treated_vs_never",
                "column_slot": None,
                "naive_value": naive_equal_tvn,
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(naive_equal_tvn - w_tvn) > max(2e-3, 1e-2 * abs(w_tvn))),
            }
        ],
        "cross_validation": {
            "impl_a": "goodman_bacon_2x2_exact_decomp",
            "impl_b": "pyfixest.feols_twfe",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
