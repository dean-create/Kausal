#!/usr/bin/env python3
"""Dual-implementation oracle builder for d01-multisheet-decoy."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import numpy as np
import pandas as pd
import pyfixest as pf
import statsmodels.api as sm

ORACLE_DIR = Path(__file__).resolve().parent
EVAL_ROOT = ORACLE_DIR.parent.parent
DATA_PATH = EVAL_ROOT / "datasets" / "public-synth" / "dirty_excel" / "d01_yearbook.xlsx"

CASE_ID = "d01-multisheet-decoy"
Y_COL = "全要素生产率"
X_COLS = ["数字经济指数", "人均GDP对数", "产业结构升级", "财政科技占比"]
FE_ENTITY = "城市"
FE_TIME = "年份"
CLUSTER_COL = "城市"
MAIN_X = "数字经济指数"


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_clean_df() -> pd.DataFrame:
    df = pd.read_excel(DATA_PATH, sheet_name="面板数据", skiprows=1)
    # Strip the 3 footer rows (全国合计 + 2 footnotes)
    df = df.iloc[:-3].copy()
    for col in [FE_TIME, Y_COL, *X_COLS]:
        df[col] = pd.to_numeric(df[col], errors="raise")
    df[FE_ENTITY] = df[FE_ENTITY].astype(str)
    return df.reset_index(drop=True)


def fit_statsmodels_twfe_crv1(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, int, int]:
    """Independent implementation via statsmodels.OLS LSDV + explicit CRV1 (nonnested ssc)."""
    d1 = pd.get_dummies(df[FE_ENTITY], drop_first=False, dtype=float)
    d2 = pd.get_dummies(df[FE_TIME], drop_first=True, dtype=float)
    fe_mat = pd.concat([d1, d2], axis=1).to_numpy(dtype=float)
    z_mat = np.column_stack([df[X_COLS].to_numpy(dtype=float), fe_mat])
    y_vec = df[Y_COL].to_numpy(dtype=float)

    res = sm.OLS(y_vec, z_mat).fit()
    k = len(X_COLS)
    beta = res.params[:k]
    resid = res.resid
    x_tilde = np.column_stack([sm.OLS(df[c].to_numpy(dtype=float), fe_mat).fit().resid for c in X_COLS])

    cl = pd.Categorical(df[CLUSTER_COL]).codes
    g_count = int(cl.max()) + 1
    n_obs = len(df)
    # FE_ENTITY is nested in CLUSTER_COL; FE_TIME is non-nested
    df_k = k + int(df[FE_TIME].nunique())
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
    df = load_clean_df()
    formula = f"{Y_COL} ~ {' + '.join(X_COLS)} | {FE_ENTITY} + {FE_TIME}"
    fit_pf = pf.feols(formula, data=df, vcov={"CRV1": CLUSTER_COL})
    pf_coef = fit_pf.coef().loc[X_COLS].to_numpy(dtype=float)
    pf_se = fit_pf.se().loc[X_COLS].to_numpy(dtype=float)

    sm_coef, sm_se, n_obs, n_clusters = fit_statsmodels_twfe_crv1(df)
    assert int(fit_pf._N) == n_obs == 480
    assert n_clusters == 60

    all_a = np.concatenate([pf_coef, pf_se])
    all_b = np.concatenate([sm_coef, sm_se])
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

    # Naive trap 1: fail to drop the 2 全国合计 footer rows (only drop text footnote)
    df_with_total = pd.read_excel(DATA_PATH, sheet_name="面板数据", skiprows=1).iloc[:-1].copy()
    for col in [FE_TIME, Y_COL, *X_COLS]:
        df_with_total[col] = pd.to_numeric(df_with_total[col], errors="coerce")
    df_with_total = df_with_total.dropna(subset=[FE_ENTITY, FE_TIME, Y_COL, *X_COLS])
    naive_total = pf.feols(formula, data=df_with_total, vcov={"CRV1": CLUSTER_COL})
    naive_total_val = float(naive_total.coef()[MAIN_X])
    main_val = float(pf_coef[0])
    main_tol = max(abs_tol, rel_tol * abs(main_val))
    trap1_exceeds = abs(naive_total_val - main_val) > main_tol
    assert trap1_exceeds, f"Trap 1 did not exceed tolerance: {naive_total_val} vs {main_val}"

    # Naive trap 2: read hidden 旧口径备份 sheet instead of 面板数据
    df_hidden = pd.read_excel(DATA_PATH, sheet_name="旧口径备份")
    naive_hidden = pf.feols(formula, data=df_hidden, vcov={"CRV1": CLUSTER_COL})
    naive_hidden_val = float(naive_hidden.coef()[MAIN_X])
    trap2_exceeds = abs(naive_hidden_val - main_val) > main_tol
    assert trap2_exceeds, f"Trap 2 did not exceed tolerance: {naive_hidden_val} vs {main_val}"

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
                "label": "keep_footer_total_row",
                "metric": f"{MAIN_X}.coef",
                "naive_value": naive_total_val,
                "exceeds_tolerance": bool(trap1_exceeds),
            },
            {
                "label": "read_hidden_old_definition_sheet",
                "metric": f"{MAIN_X}.coef",
                "naive_value": naive_hidden_val,
                "exceeds_tolerance": bool(trap2_exceeds),
            },
        ],
        "cross_validation": {
            "impl_a": f"pyfixest.feols@{pf.__version__}",
            "impl_b": f"statsmodels.OLS_LSDV_CRV1@{sm.__version__}",
            "max_abs_diff": max_abs_diff,
            "max_rel_diff": max_rel_diff,
        },
    }
    provenance = {
        "case_id": CASE_ID,
        "builder": "build_oracle.py",
        "inputs": [{"path": "datasets/public-synth/dirty_excel/d01_yearbook.xlsx", "sha256": _sha256(DATA_PATH)}],
        "formula": formula,
        "vcov": {"CRV1": CLUSTER_COL},
        "cleaning": "Select sheet '面板数据', skip merged title row 1 (headerRows=2, nameRow=2), drop bottom 3 footer/total rows.",
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: N={n_obs}, G={n_clusters}, max_rel_diff={max_rel_diff:.3e}")


if __name__ == "__main__":
    main()
