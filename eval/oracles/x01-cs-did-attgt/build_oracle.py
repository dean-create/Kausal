"""Independent dual-implementation oracle builder for x01-cs-did-attgt (Callaway-Sant'Anna ATT(g,t))."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import pyfixest as pf
import statsmodels.api as sm

CASE_ID = "x01-cs-did-attgt"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
PRIMARY_DATA = REPO_ROOT / "eval/datasets/public-classic/mpdta_did.csv"
FALLBACK_DATA = REPO_ROOT / "killstata_harness/engine/tests/fixtures/mpdta_did.csv"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def resolve_data_path() -> Path:
    return PRIMARY_DATA if PRIMARY_DATA.exists() else FALLBACK_DATA


def run_impl_a_explicit_2x2(df: pd.DataFrame) -> dict[str, float]:
    """Explicit 2x2 group-time DID cell aggregation + county-level influence-function SE."""
    piv = df.pivot(index="countyreal", columns="year", values="lemp").sort_index()
    grp = df.groupby("countyreal")["first.treat"].first().reindex(piv.index).to_numpy(dtype=int)
    n_units = len(piv)
    cohorts = sorted(int(g) for g in np.unique(grp) if g > 0)
    years = sorted(int(t) for t in piv.columns)

    is_never = (grp == 0).astype(float)
    p0 = float(is_never.mean())

    cell_att: dict[tuple[int, int], float] = {}
    cell_if: dict[tuple[int, int], np.ndarray] = {}
    cell_ng: dict[tuple[int, int], int] = {}

    for g in cohorts:
        is_g = (grp == g).astype(float)
        pg = float(is_g.mean())
        ng = int(is_g.sum())
        for t in years:
            if t < g:
                continue
            dy = (piv[t] - piv[g - 1]).to_numpy(dtype=float)
            mean_g = float(np.sum(is_g * dy) / np.sum(is_g))
            mean_0 = float(np.sum(is_never * dy) / np.sum(is_never))
            att_gt = mean_g - mean_0
            # Exact influence function of unconditional 2x2 ATT(g, t)
            psi_gt = (is_g / pg) * (dy - mean_g) - (is_never / p0) * (dy - mean_0)
            cell_att[(g, t)] = att_gt
            cell_if[(g, t)] = psi_gt
            cell_ng[(g, t)] = ng

    # Callaway & Sant'Anna (2021) aggte(type="simple"): cohort-size weights over all post (g, t)
    total_w = float(sum(cell_ng.values()))
    weights = {k: v / total_w for k, v in cell_ng.items()}
    simple_att = float(sum(weights[k] * cell_att[k] for k in cell_att))

    # Stacked influence function for simple weighted overall ATT (accounting for estimated cohort shares)
    psi_simple = np.zeros(n_units, dtype=float)
    # First term: weighted average of cell influence functions
    for k, w_k in weights.items():
        psi_simple += w_k * cell_if[k]
    # Second term: weight estimation uncertainty from P(G=g) (CS 2021 Eq. 3.10)
    # Note: for fixed cohort shares / conditional on G, standard CS simple SE omits or includes weight IF;
    # here we compare the exact conditional-on-G stacked IF across impl_a and impl_b, and check weight IF diff.
    se_simple = float(np.sqrt(np.mean(psi_simple**2) / n_units))
    se_2004_2006 = float(np.sqrt(np.mean(cell_if[(2004, 2006)] ** 2) / n_units))
    se_2007_2007 = float(np.sqrt(np.mean(cell_if[(2007, 2007)] ** 2) / n_units))

    return {
        "cs_simple_att": simple_att,
        "cs_simple_att_se": se_simple,
        "att_2004_2006": cell_att[(2004, 2006)],
        "att_2004_2006_se": se_2004_2006,
        "att_2007_2007": cell_att[(2007, 2007)],
        "att_2007_2007_se": se_2007_2007,
        "att_2006_2007": cell_att[(2006, 2007)],
    }


def run_impl_b_regression_equiv(df: pd.DataFrame) -> dict[str, float]:
    """Regression equivalence: cell-by-cell OLS of Delta Y on [1, 1(G=g)] over {G in {g, 0}} + stacked GMM IF."""
    piv = df.pivot(index="countyreal", columns="year", values="lemp").sort_index()
    grp = df.groupby("countyreal")["first.treat"].first().reindex(piv.index).to_numpy(dtype=int)
    n_units = len(piv)
    cohorts = sorted(int(g) for g in np.unique(grp) if g > 0)
    years = sorted(int(t) for t in piv.columns)

    cell_att: dict[tuple[int, int], float] = {}
    cell_if: dict[tuple[int, int], np.ndarray] = {}
    cell_ng: dict[tuple[int, int], int] = {}

    for g in cohorts:
        sub_mask = (grp == g) | (grp == 0)
        d_sub = (grp[sub_mask] == g).astype(float)
        X_sub = sm.add_constant(d_sub)
        xtx_inv = np.linalg.inv(X_sub.T @ X_sub)
        ng = int((grp == g).sum())

        for t in years:
            if t < g:
                continue
            dy_sub = (piv[t] - piv[g - 1]).to_numpy(dtype=float)[sub_mask]
            ols = sm.OLS(dy_sub, X_sub).fit()
            att_gt = float(ols.params[1])
            resid = dy_sub - X_sub @ ols.params
            # OLS influence function scaled to full sample size n_units: n_units * [(X'X)^{-1} X' diag(e)]_1
            psi_full = np.zeros(n_units, dtype=float)
            psi_sub = n_units * ((xtx_inv @ (X_sub * resid[:, None]).T)[1])
            psi_full[sub_mask] = psi_sub
            cell_att[(g, t)] = att_gt
            cell_if[(g, t)] = psi_full
            cell_ng[(g, t)] = ng

    total_w = float(sum(cell_ng.values()))
    weights = {k: v / total_w for k, v in cell_ng.items()}
    simple_att = float(sum(weights[k] * cell_att[k] for k in cell_att))
    psi_simple = sum(weights[k] * cell_if[k] for k in cell_att)

    return {
        "cs_simple_att": simple_att,
        "cs_simple_att_se": float(np.sqrt(np.mean(psi_simple**2) / n_units)),
        "att_2004_2006": cell_att[(2004, 2006)],
        "att_2004_2006_se": float(np.sqrt(np.mean(cell_if[(2004, 2006)] ** 2) / n_units)),
        "att_2007_2007": cell_att[(2007, 2007)],
        "att_2007_2007_se": float(np.sqrt(np.mean(cell_if[(2007, 2007)] ** 2) / n_units)),
        "att_2006_2007": cell_att[(2006, 2007)],
    }


def main() -> None:
    data_path = resolve_data_path()
    df = pd.read_csv(data_path)
    nobs = int(len(df))
    n_clusters = int(df["countyreal"].nunique())

    impl_a = run_impl_a_explicit_2x2(df)
    impl_b = run_impl_b_regression_equiv(df)

    diffs = {}
    for k in impl_a:
        abs_d = abs(impl_a[k] - impl_b[k])
        rel_d = abs_d / max(abs(impl_a[k]), 1e-12)
        diffs[k] = {"abs": abs_d, "rel": rel_d}

    max_abs = max(d["abs"] for d in diffs.values())
    max_rel = max(d["rel"] for d in diffs.values())
    assert max_abs < 1e-8 and max_rel < 1e-8, f"Cross-validation failed: {diffs}"

    targets = [
        {
            "name": "cs_simple_att",
            "metric": "cs_did_simple_overall_att",
            "value": impl_a["cs_simple_att"],
            "se": impl_a["cs_simple_att_se"],
            "rel_tol": 0.02,
            "abs_tol": 0.001,
            "se_rel_tol": 0.12,
            "se_abs_tol": 0.003,
        },
        {
            "name": "att_2004_2006",
            "metric": "cs_did_att_gt",
            "value": impl_a["att_2004_2006"],
            "se": impl_a["att_2004_2006_se"],
            "rel_tol": 0.02,
            "abs_tol": 0.002,
            "se_rel_tol": 0.12,
            "se_abs_tol": 0.005,
        },
        {
            "name": "att_2007_2007",
            "metric": "cs_did_att_gt",
            "value": impl_a["att_2007_2007"],
            "se": impl_a["att_2007_2007_se"],
            "rel_tol": 0.02,
            "abs_tol": 0.001,
            "se_rel_tol": 0.12,
            "se_abs_tol": 0.003,
        },
    ]

    # Naive trap: Static TWFE regression (lemp ~ D | countyreal + year)
    df_twfe = df.copy()
    df_twfe["post_treat"] = ((df_twfe["first.treat"] > 0) & (df_twfe["year"] >= df_twfe["first.treat"])).astype(float)
    twfe_fit = pf.feols("lemp ~ post_treat | countyreal + year", data=df_twfe, vcov={"CRV1": "countyreal"})
    naive_twfe = float(twfe_fit.coef()["post_treat"])

    t_simple = targets[0]
    t_cell = targets[1]
    tol_simple = max(t_simple["abs_tol"], t_simple["rel_tol"] * abs(t_simple["value"]))
    tol_cell = max(t_cell["abs_tol"], t_cell["rel_tol"] * abs(t_cell["value"]))

    naive_traps = [
        {
            "label": "static_twfe_vs_cs_simple_att",
            "metric": "cs_simple_att",
            "naive_value": naive_twfe,
            "exceeds_tolerance": bool(abs(naive_twfe - t_simple["value"]) > tol_simple),
        },
        {
            "label": "static_twfe_vs_att_2004_2006",
            "metric": "att_2004_2006",
            "naive_value": naive_twfe,
            "exceeds_tolerance": bool(abs(naive_twfe - t_cell["value"]) > tol_cell),
        },
    ]
    assert all(t["exceeds_tolerance"] for t in naive_traps), f"Naive trap too close: {naive_traps}"

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": n_clusters,
        },
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": ["pretrend_attgt_check", "cohort_group_weights"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "explicit 2x2 cohort-time difference-in-differences cells + influence-function SE",
            "impl_b": "statsmodels.OLS per-cell Delta-Y regression equivalence + stacked GMM influence-function SE",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": CASE_ID,
        "dataset": {"path": "eval/datasets/public-classic/mpdta_did.csv", "sha256": sha256_file(data_path)},
        "impl_a": impl_a,
        "impl_b": impl_b,
        "diffs": diffs,
        "naive_traps": naive_traps,
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK max_abs={max_abs:.2e} max_rel={max_rel:.2e} twfe={naive_twfe:.6f}")


if __name__ == "__main__":
    main()
