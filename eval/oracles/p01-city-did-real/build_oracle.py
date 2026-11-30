#!/usr/bin/env python3
"""Dual-implementation oracle builder for p01-city-did-real (read-only data/did.xlsx)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import numpy as np
import pandas as pd
import pyfixest as pf
import scipy
from scipy.sparse import csc_matrix, hstack
from scipy.sparse.linalg import lsqr

ORACLE_DIR = Path(__file__).resolve().parent
REPO_ROOT = ORACLE_DIR.parent.parent.parent
DATA_PATH = REPO_ROOT / "data" / "did.xlsx"

CASE_ID = "p01-city-did-real"
Y_COL = "包容性TFP指数"
X_COLS = ["did", "人口规模", "经济发展水平", "城镇化水平"]
FE_ENTITY = "地区"
FE_TIME = "year"
CLUSTER_COL = "地区"
MAIN_X = "did"


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fit_fwl_crv1(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, int, int]:
    """Independent implementation via scipy.sparse FWL projection + explicit CRV1 (nonnested ssc)."""
    cols = list(dict.fromkeys([Y_COL, *X_COLS, FE_ENTITY, FE_TIME, CLUSTER_COL]))
    sub = df[cols].dropna().copy()
    n_obs = len(sub)
    y_vec = sub[Y_COL].to_numpy(dtype=float)
    x_mat = sub[X_COLS].to_numpy(dtype=float)

    g1 = pd.Categorical(sub[FE_ENTITY]).codes
    g2 = pd.Categorical(sub[FE_TIME]).codes
    n1, n2 = int(g1.max()) + 1, int(g2.max()) + 1
    rows = np.arange(n_obs)
    d1 = csc_matrix((np.ones(n_obs), (rows, g1)), shape=(n_obs, n1))
    d2 = csc_matrix((np.ones(n_obs), (rows, g2)), shape=(n_obs, n2))[:, 1:]
    d_mat = hstack([d1, d2], format="csc")

    def demean(vec: np.ndarray) -> np.ndarray:
        sol = lsqr(d_mat, vec, atol=1e-14, btol=1e-14, iter_lim=10000)[0]
        return vec - d_mat @ sol

    y_tilde = demean(y_vec)
    x_tilde = np.column_stack([demean(x_mat[:, j]) for j in range(x_mat.shape[1])])
    beta = np.linalg.lstsq(x_tilde, y_tilde, rcond=None)[0]
    resid = y_tilde - x_tilde @ beta

    cl = pd.Categorical(sub[CLUSTER_COL]).codes
    g_count = int(cl.max()) + 1
    k = x_mat.shape[1]
    # FE_ENTITY is nested in CLUSTER_COL; FE_TIME is non-nested
    df_k = k + n2
    xtx_inv = np.linalg.inv(x_tilde.T @ x_tilde)
    meat = np.zeros((k, k), dtype=float)
    for g in range(g_count):
        mask = cl == g
        score = x_tilde[mask].T @ resid[mask]
        meat += np.outer(score, score)
    scale = ((n_obs - 1.0) / (n_obs - df_k)) * (g_count / (g_count - 1.0))
    se = np.sqrt(np.diag(scale * (xtx_inv @ meat @ xtx_inv)))
    return beta, se, n_obs, g_count


def main() -> None:
    df = pd.read_excel(DATA_PATH, sheet_name="Data_可读")
    formula = f"{Y_COL} ~ {' + '.join(X_COLS)} | {FE_ENTITY} + {FE_TIME}"
    fit_pf = pf.feols(formula, data=df, vcov={"CRV1": CLUSTER_COL})
    pf_coef = fit_pf.coef().loc[X_COLS].to_numpy(dtype=float)
    pf_se = fit_pf.se().loc[X_COLS].to_numpy(dtype=float)

    fwl_coef, fwl_se, n_obs, n_clusters = fit_fwl_crv1(df)
    assert int(fit_pf._N) == n_obs == 4709
    assert n_clusters == 277

    all_a = np.concatenate([pf_coef, pf_se])
    all_b = np.concatenate([fwl_coef, fwl_se])
    abs_diffs = np.abs(all_a - all_b)
    rel_diffs = abs_diffs / np.maximum(np.abs(all_a), 1e-12)
    max_abs_diff = float(np.max(abs_diffs))
    max_rel_diff = float(np.max(rel_diffs))
    assert max_abs_diff < 1e-8 and max_rel_diff < 1e-8, (max_abs_diff, max_rel_diff)

    rel_tol, abs_tol = 1e-3, 1e-4
    se_rel_tol, se_abs_tol = 5e-3, 1e-4
    targets = []
    for idx, col in enumerate(X_COLS):
        targets.append({
            "name": col,
            "metric": "coef",
            "value": float(pf_coef[idx]),
            "se": float(pf_se[idx]),
            "rel_tol": rel_tol,
            "abs_tol": abs_tol,
            "se_rel_tol": se_rel_tol,
            "se_abs_tol": se_abs_tol,
        })

    # Naive trap 1: HC1 standard errors instead of CRV1 city clustering
    fit_hc1 = pf.feols(formula, data=df, vcov="HC1")
    hc1_se = float(fit_hc1.se()[MAIN_X])
    main_se = float(pf_se[0])
    se_tol = max(se_abs_tol, se_rel_tol * abs(main_se))
    trap1_exceeds = abs(hc1_se - main_se) > se_tol
    assert trap1_exceeds, (hc1_se, main_se, se_tol)

    # Naive trap 2: Pooled OLS without city/year fixed effects
    fit_pooled = pf.feols(f"{Y_COL} ~ {' + '.join(X_COLS)}", data=df, vcov="HC1")
    pooled_coef = float(fit_pooled.coef()[MAIN_X])
    main_coef = float(pf_coef[0])
    coef_tol = max(abs_tol, rel_tol * abs(main_coef))
    trap2_exceeds = abs(pooled_coef - main_coef) > coef_tol
    assert trap2_exceeds, (pooled_coef, main_coef, coef_tol)

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": n_obs, "nobs_tolerance": 0, "clusters": n_clusters},
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "hc1_without_city_clustering",
                "metric": f"{MAIN_X}.se",
                "naive_value": hc1_se,
                "exceeds_tolerance": bool(trap1_exceeds),
            },
            {
                "label": "pooled_ols_without_twfe",
                "metric": f"{MAIN_X}.coef",
                "naive_value": pooled_coef,
                "exceeds_tolerance": bool(trap2_exceeds),
            },
        ],
        "cross_validation": {
            "impl_a": f"pyfixest.feols@{pf.__version__}",
            "impl_b": f"scipy.sparse_FWL_CRV1@{scipy.__version__}",
            "max_abs_diff": max_abs_diff,
            "max_rel_diff": max_rel_diff,
        },
    }
    provenance = {
        "case_id": CASE_ID,
        "builder": "build_oracle.py",
        "inputs": [{"path": "../../data/did.xlsx", "sha256": _sha256(DATA_PATH), "sheet": "Data_可读"}],
        "formula": formula,
        "vcov": {"CRV1": CLUSTER_COL},
        "cleaning": "Read sheet 'Data_可读' from read-only private baseline data/did.xlsx without modification.",
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: N={n_obs}, G={n_clusters}, max_rel_diff={max_rel_diff:.3e}")


if __name__ == "__main__":
    main()
