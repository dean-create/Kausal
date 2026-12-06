from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
import pyfixest as pf

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_feols_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_b22_sun_abraham_es_het"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/df_het.csv").copy()
    # Impl A: pyfixest.event_study(estimator="saturated")
    fit_a = pf.event_study(
        data=df,
        yname="dep_var",
        idname="unit",
        tname="year",
        gname="g",
        estimator="saturated",
        cluster="state",
        att=False,
    )
    tbl_a = fit_a.aggregate()
    # Extract rel_year == 0 and rel_year == 5 (index may be float 0.0 / 5.0 or string)
    def _find_key(target_e: int):
        for k in tbl_a.index:
            if isinstance(k, (int, float, np.number)) and int(round(float(k))) == target_e:
                return k
            if isinstance(k, str) and (k.endswith(f"::{target_e}") or k.endswith(f"::{target_e}.0") or k == str(target_e)):
                return k
        raise KeyError(f"Event time {target_e} not found in {list(tbl_a.index)}")

    e0_key = _find_key(0)
    e5_key = _find_key(5)
    e0_a = float(tbl_a.loc[e0_key, "Estimate"])
    e0_se_a = float(tbl_a.loc[e0_key, "Std. Error"])
    e5_a = float(tbl_a.loc[e5_key, "Estimate"])
    e5_se_a = float(tbl_a.loc[e5_key, "Std. Error"])

    # Impl B: Closed-form balanced-panel Sun-Abraham cell-mean IW estimator
    # For balanced panel with never-treated control g==0 and ref=-1:
    # CATT(g, e) = E[Y_{g+e} - Y_{g-1} | G=g] - E[Y_{g+e} - Y_{g-1} | G=0]
    piv = df.pivot(index="unit", columns="year", values="dep_var")
    g_ser = df.groupby("unit")["g"].first().reindex(piv.index)
    never_mask = (g_ser == 0).to_numpy()
    cohorts = sorted([int(g) for g in g_ser.unique() if g > 0])
    years_set = set(piv.columns)

    def iw_for_e(e: int) -> float:
        num = 0.0
        den = 0.0
        for g in cohorts:
            t = g + e
            if t in years_set and (g - 1) in years_set:
                gm = (g_ser == g).to_numpy()
                dy = (piv[t] - piv[g - 1]).to_numpy(dtype=float)
                catt = float(np.mean(dy[gm]) - np.mean(dy[never_mask]))
                n_g = float(np.sum(gm))
                num += n_g * catt
                den += n_g
        return num / den

    e0_b = iw_for_e(0)
    e5_b = iw_for_e(5)
    max_abs, max_rel = cross_diff({"e0": e0_a, "e5": e5_a}, {"e0": e0_b, "e5": e5_b})

    # Naive trap: static TWFE single coefficient applied to e=5 dynamic effect
    twfe = dual_feols_cluster(df, "dep_var", ["treat"], ["unit", "year"], "state")
    naive_val = twfe["coef"]["treat"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(len(df)), "nobs_tolerance": 0, "clusters": int(df["state"].nunique())},
        "targets": [
            {
                "name": "es_e0",
                "metric": "att",
                "value": e0_a,
                "se": e0_se_a,
                "rel_tol": 1e-2,
                "abs_tol": 5e-3,
                "se_rel_tol": 1e-1,
                "se_abs_tol": 1e-2,
            },
            {
                "name": "es_e5",
                "metric": "att",
                "value": e5_a,
                "se": e5_se_a,
                "rel_tol": 1e-2,
                "abs_tol": 5e-3,
                "se_rel_tol": 1e-1,
                "se_abs_tol": 1e-2,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "balanced_panel", "nobs": int(len(df)), "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["event_study_pretrends", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "static_twfe_ignores_dynamics",
                "label": "用静态 TWFE 单一系数替代 Sun-Abraham 动态第 5 期处理效应",
                "metric": "att",
                "target_name": "es_e5",
                "column_slot": None,
                "naive_value": float(naive_val),
                "match_abs_tol": 5e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(naive_val - e5_a) > max(5e-3, 1e-2 * abs(e5_a))),
            }
        ],
        "cross_validation": {
            "impl_a": "pyfixest.event_study(saturated)",
            "impl_b": "closed_form_sun_abraham_iw_cell_means",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
