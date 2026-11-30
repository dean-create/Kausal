"""Dual-implementation independent oracle builder for m08-event-study-sa.

Specification:
  Callaway & Sant'Anna mpdta county panel (mpdta_did.csv, 500 counties x 5 years = 2500 obs):
    Sun & Abraham (2021) interaction-weighted saturated event study:
      y = lemp, entity = countyreal, time = year, cohort = first.treat (0 = never-treated),
      ref = -1, cluster = countyreal (CRV1).
    Targets: aggregated dynamic effects at e = 0, 1, 2 and joint pre-trend Wald chi2 test on e in {-4, -3, -2}.

Implementation A: pyfixest.event_study(..., estimator="saturated", att=False)
Implementation B: Independent statsmodels/NumPy cohort x relative-time saturated FWL + CRV1 + Sun-Abraham aggregation.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import pyfixest as pf
from scipy import stats
import statsmodels

REPO_ROOT = Path(__file__).resolve().parents[3]
DATA_PATH = REPO_ROOT / "eval/datasets/public-classic/mpdta_did.csv"
OUT_DIR = Path(__file__).resolve().parent


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def compute_diffs(pairs: list[tuple[float, float]]) -> tuple[float, float]:
    max_abs = 0.0
    max_rel = 0.0
    for a, b in pairs:
        abs_d = abs(a - b)
        denom = max(abs(a), abs(b), 1e-15)
        max_abs = max(max_abs, abs_d)
        max_rel = max(max_rel, abs_d / denom)
    return max_abs, max_rel


def cohort_weight_matrix(
    df: pd.DataFrame,
    meta: list[tuple[int, float]],
    rel_periods: list[float],
) -> np.ndarray:
    w_mat = np.zeros((len(rel_periods), len(meta)))
    for i, r in enumerate(rel_periods):
        tot = int(((df["first.treat"] > 0) & (df["event_time"] == r)).sum())
        for j, (g, rr) in enumerate(meta):
            if rr == r:
                cnt = int(((df["first.treat"] == g) & (df["event_time"] == r)).sum())
                w_mat[i, j] = cnt / tot
    return w_mat


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    nobs = int(len(df))
    n_clusters = int(df["countyreal"].nunique())

    # --- Implementation A: PyFixest saturated event study ---
    es_pf = pf.event_study(
        df,
        yname="lemp",
        idname="countyreal",
        tname="year",
        gname="first.treat",
        cluster="countyreal",
        estimator="saturated",
        att=False,
    )
    agg_pf = es_pf.aggregate()

    # Extract PyFixest cohort x rel_time ordering for joint pre-trend Wald test
    pf_coef_series = es_pf.coef()
    pf_vcov = np.asarray(es_pf._vcov, dtype=float)
    pf_meta: list[tuple[int, float]] = []
    for name in pf_coef_series.index:
        # Format: rel_time::<r>:first_treated_period::<g>
        parts = str(name).split(":")
        r_val = float(parts[2])
        g_val = int(float(parts[5]))
        pf_meta.append((g_val, r_val))

    pre_periods = [-4.0, -3.0, -2.0]
    w_pre_pf = cohort_weight_matrix(df, pf_meta, pre_periods)
    pre_est_a = w_pre_pf @ pf_coef_series.to_numpy(dtype=float)
    pre_vcov_a = w_pre_pf @ pf_vcov @ w_pre_pf.T
    pretrend_wald_a = float(pre_est_a @ np.linalg.solve(pre_vcov_a, pre_est_a))
    pretrend_pval_a = float(stats.chi2.sf(pretrend_wald_a, df=len(pre_periods)))

    # --- Implementation B: Independent FWL + CRV1 + Sun-Abraham aggregation (no PyFixest) ---
    treated_cohorts = sorted(int(g) for g in df["first.treat"].unique() if g > 0)
    cols_sa: list[np.ndarray] = []
    meta_b: list[tuple[int, float]] = []
    for g in treated_cohorts:
        sub_mask = df["first.treat"].eq(g)
        rels = sorted(float(r) for r in df.loc[sub_mask, "event_time"].unique() if float(r) != -1.0)
        for r in rels:
            cols_sa.append((sub_mask & df["event_time"].eq(r)).to_numpy(dtype=float))
            meta_b.append((g, r))
    X_sa = np.column_stack(cols_sa)

    counties = sorted(df["countyreal"].unique())
    years = sorted(df["year"].unique())
    D = np.column_stack(
        [
            *(df["countyreal"].eq(c).to_numpy(dtype=float) for c in counties),
            *(df["year"].eq(yr).to_numpy(dtype=float) for yr in years[1:]),
        ]
    )
    Q, _ = np.linalg.qr(D, mode="reduced")
    y = df["lemp"].to_numpy(dtype=float)
    y_t = y - Q @ (Q.T @ y)
    X_t = X_sa - Q @ (Q.T @ X_sa)

    xtx_inv = np.linalg.inv(X_t.T @ X_t)
    beta_b = xtx_inv @ (X_t.T @ y_t)
    resid_b = y_t - X_t @ beta_b

    G = len(counties)
    k_eff = X_sa.shape[1] + len(years)
    meat = np.zeros((X_sa.shape[1], X_sa.shape[1]))
    c_arr = df["countyreal"].to_numpy()
    for c in counties:
        mask = c_arr == c
        sg = X_t[mask].T @ resid_b[mask]
        meat += np.outer(sg, sg)
    ssc = (G / (G - 1)) * ((nobs - 1) / (nobs - k_eff))
    vcov_b = ssc * (xtx_inv @ meat @ xtx_inv)

    rel_periods = sorted({r for _, r in meta_b})
    w_all_b = cohort_weight_matrix(df, meta_b, rel_periods)
    agg_est_b = w_all_b @ beta_b
    agg_vcov_b = w_all_b @ vcov_b @ w_all_b.T
    agg_se_b = np.sqrt(np.diag(agg_vcov_b))

    w_pre_b = cohort_weight_matrix(df, meta_b, pre_periods)
    pre_est_b = w_pre_b @ beta_b
    pre_vcov_b = w_pre_b @ vcov_b @ w_pre_b.T
    pretrend_wald_b = float(pre_est_b @ np.linalg.solve(pre_vcov_b, pre_est_b))

    pairs: list[tuple[float, float]] = [(pretrend_wald_a, pretrend_wald_b)]
    sa_a: dict[str, dict[str, float]] = {}
    sa_b: dict[str, dict[str, float]] = {}
    for idx, r in enumerate(rel_periods):
        e_a = float(agg_pf.loc[r, "Estimate"])
        s_a = float(agg_pf.loc[r, "Std. Error"])
        e_b = float(agg_est_b[idx])
        s_b = float(agg_se_b[idx])
        sa_a[str(int(r))] = {"value": e_a, "se": s_a}
        sa_b[str(int(r))] = {"value": e_b, "se": s_b}
        pairs.extend([(e_a, e_b), (s_a, s_b)])

    max_abs, max_rel = compute_diffs(pairs)
    assert max_rel < 1e-8 or max_abs < 1e-8, f"Cross-validation failed: abs={max_abs}, rel={max_rel}"

    # Naive traps:
    # 1) Unsaturated pooled TWFE event study distorts e=1 coefficient (~14.7% bias) and e=2 SE (~21% bias)
    df_naive = df.copy()
    df_naive["et"] = df_naive["event_time"].replace(-np.inf, -1.0)
    twfe_es = pf.feols("lemp ~ i(et, ref=-1.0) | countyreal + year", data=df_naive, vcov={"CRV1": "countyreal"})
    naive_e1_val = float(twfe_es.coef()["et::1.0"])
    naive_e2_se = float(twfe_es.se()["et::2.0"])

    e1_tol = max(1e-3, 0.03 * abs(sa_a["1"]["value"]))
    e2_se_tol = max(1e-3, 0.05 * abs(sa_a["2"]["se"]))
    trap1_exceeds = abs(naive_e1_val - sa_a["1"]["value"]) > e1_tol
    trap2_exceeds = abs(naive_e2_se - sa_a["2"]["se"]) > e2_se_tol

    # 2) Ignoring county clustering on saturated regression (HC1 SE on e=0)
    k_hc1 = X_sa.shape[1] + len(counties) + len(years) - 1
    meat_hc1 = (X_t * (resid_b**2)[:, None]).T @ X_t
    vcov_hc1 = (nobs / (nobs - k_hc1)) * (xtx_inv @ meat_hc1 @ xtx_inv)
    idx_e2 = rel_periods.index(2.0)
    w_e2 = w_all_b[idx_e2 : idx_e2 + 1, :]
    naive_hc1_e2_se = float(np.sqrt((w_e2 @ vcov_hc1 @ w_e2.T)[0, 0]))
    trap3_exceeds = abs(naive_hc1_e2_se - sa_a["2"]["se"]) > e2_se_tol

    assert trap1_exceeds and trap2_exceeds and trap3_exceeds

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m08-event-study-sa",
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": n_clusters,
        },
        "targets": [
            {
                "name": "event_0",
                "metric": "coef",
                "value": sa_a["0"]["value"],
                "se": sa_a["0"]["se"],
                "rel_tol": 0.03,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-3,
            },
            {
                "name": "event_1",
                "metric": "coef",
                "value": sa_a["1"]["value"],
                "se": sa_a["1"]["se"],
                "rel_tol": 0.03,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-3,
            },
            {
                "name": "event_2",
                "metric": "coef",
                "value": sa_a["2"]["value"],
                "se": sa_a["2"]["se"],
                "rel_tol": 0.03,
                "abs_tol": 2e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-3,
            },
            {
                "name": "pretrend_wald",
                "metric": "diagnostic",
                "value": pretrend_wald_a,
                "se": None,
                "rel_tol": 0.05,
                "abs_tol": 0.1,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": ["pretrend_wald"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "unsaturated_twfe_event_study_e1_bias",
                "metric": "event_1.coef",
                "naive_value": naive_e1_val,
                "exceeds_tolerance": bool(trap1_exceeds),
            },
            {
                "label": "unsaturated_twfe_event_study_e2_se",
                "metric": "event_2.se",
                "naive_value": naive_e2_se,
                "exceeds_tolerance": bool(trap2_exceeds),
            },
            {
                "label": "unclustered_hc1_saturated_e2_se",
                "metric": "event_2.se",
                "naive_value": naive_hc1_e2_se,
                "exceeds_tolerance": bool(trap3_exceeds),
            },
        ],
        "cross_validation": {
            "impl_a": f"pyfixest=={pf.__version__} (event_study saturated)",
            "impl_b": f"numpy=={np.__version__}+statsmodels=={statsmodels.__version__} (cohort x event FWL + CRV1)",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": "m08-event-study-sa",
        "dataset": {
            "path": "eval/datasets/public-classic/mpdta_did.csv",
            "sha256": sha256_file(DATA_PATH),
            "nobs": nobs,
            "clusters": n_clusters,
        },
        "specification": "Sun & Abraham (2021) saturated event study: lemp ~ cohort x rel_time | countyreal + year, ref=-1, cluster=countyreal",
        "impl_a": {
            "aggregated": sa_a,
            "pretrend_wald_chi2": pretrend_wald_a,
            "pretrend_pval": pretrend_pval_a,
        },
        "impl_b": {
            "aggregated": sa_b,
            "pretrend_wald_chi2": pretrend_wald_b,
        },
        "cross_validation": oracle["cross_validation"],
        "naive_traps": oracle["naive_traps"],
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"m08-event-study-sa OK: max_abs={max_abs:.3e}, max_rel={max_rel:.3e}, pretrend_chi2={pretrend_wald_a:.4f} (p={pretrend_pval_a:.4f})")


if __name__ == "__main__":
    main()
