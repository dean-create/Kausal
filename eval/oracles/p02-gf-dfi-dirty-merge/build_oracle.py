#!/usr/bin/env python3
"""Dual-implementation oracle builder for p02-gf-dfi-dirty-merge (read-only data/gf.xlsx + data/test_datasets.xlsx)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import linearmodels as lm
from linearmodels.panel import PanelOLS
import numpy as np
import pandas as pd
import pyfixest as pf
import scipy
from scipy.sparse import csc_matrix, hstack
from scipy.sparse.linalg import lsqr

ORACLE_DIR = Path(__file__).resolve().parent
REPO_ROOT = ORACLE_DIR.parent.parent.parent
GF_PATH = REPO_ROOT / "data" / "gf.xlsx"
TD_PATH = REPO_ROOT / "data" / "test_datasets.xlsx"

CASE_ID = "p02-gf-dfi-dirty-merge"
Y_COL = "数字普惠金融指数"
X_COLS = ["绿色金融指数", "每百人互联网用户数", "每百人移动电话用户数"]
FE_ENTITY = "地区"
FE_TIME = "年份"
CLUSTER_COL = "地区"
MAIN_X = "绿色金融指数"


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_clean_df() -> pd.DataFrame:
    gf = pd.read_excel(GF_PATH, sheet_name="Sheet1")
    td = pd.read_excel(TD_PATH, sheet_name="Sheet1")
    td_clean = td[td["地区"] != "其他"].copy()
    assert len(td) - len(td_clean) == 138
    merged = gf.merge(td_clean, on=["地区", "年份"], how="inner", validate="one_to_one")
    assert len(merged) == 9545
    lo, hi = np.quantile(merged[Y_COL].to_numpy(dtype=float), [0.01, 0.99], method="linear")
    merged[Y_COL] = merged[Y_COL].clip(lo, hi)
    return merged.reset_index(drop=True)


def fit_linearmodels_and_fwl_crv1(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, int, int]:
    """Independent implementation via linearmodels.PanelOLS + scipy.sparse FWL CRV1 (nonnested ssc)."""
    # 1. Point estimates via linearmodels.PanelOLS
    panel = df.set_index([FE_ENTITY, FE_TIME])
    lm_res = PanelOLS(panel[Y_COL], panel[X_COLS], entity_effects=True, time_effects=True).fit(
        cov_type="clustered", cluster_entity=True, debiased=True
    )
    lm_coef = lm_res.params.loc[X_COLS].to_numpy(dtype=float)

    # 2. Exact FWL projection + nonnested CRV1 SE via scipy.sparse
    n_obs = len(df)
    y_vec = df[Y_COL].to_numpy(dtype=float)
    x_mat = df[X_COLS].to_numpy(dtype=float)
    g1 = pd.Categorical(df[FE_ENTITY]).codes
    g2 = pd.Categorical(df[FE_TIME]).codes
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
    fwl_coef = np.linalg.lstsq(x_tilde, y_tilde, rcond=None)[0]
    assert float(np.max(np.abs(lm_coef - fwl_coef))) < 1e-9
    resid = y_tilde - x_tilde @ lm_coef

    cl = pd.Categorical(df[CLUSTER_COL]).codes
    g_count = int(cl.max()) + 1
    k = x_mat.shape[1]
    df_k = k + n2
    xtx_inv = np.linalg.inv(x_tilde.T @ x_tilde)
    meat = np.zeros((k, k), dtype=float)
    for g in range(g_count):
        mask = cl == g
        score = x_tilde[mask].T @ resid[mask]
        meat += np.outer(score, score)
    scale = ((n_obs - 1.0) / (n_obs - df_k)) * (g_count / (g_count - 1.0))
    se = np.sqrt(np.diag(scale * (xtx_inv @ meat @ xtx_inv)))
    return lm_coef, se, n_obs, g_count


def main() -> None:
    df = load_clean_df()
    formula = f"{Y_COL} ~ {' + '.join(X_COLS)} | {FE_ENTITY} + {FE_TIME}"
    fit_pf = pf.feols(formula, data=df, vcov={"CRV1": CLUSTER_COL})
    pf_coef = fit_pf.coef().loc[X_COLS].to_numpy(dtype=float)
    pf_se = fit_pf.se().loc[X_COLS].to_numpy(dtype=float)

    alt_coef, alt_se, n_obs, n_clusters = fit_linearmodels_and_fwl_crv1(df)
    assert int(fit_pf._N) == n_obs == 9545
    assert n_clusters == 415

    all_a = np.concatenate([pf_coef, pf_se])
    all_b = np.concatenate([alt_coef, alt_se])
    abs_diffs = np.abs(all_a - all_b)
    rel_diffs = abs_diffs / np.maximum(np.abs(all_a), 1e-12)
    max_abs_diff = float(np.max(abs_diffs))
    max_rel_diff = float(np.max(rel_diffs))
    assert max_rel_diff < 1e-8 or max_abs_diff < 1e-8, (max_abs_diff, max_rel_diff)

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

    # Naive trap 1: skip 1%/99% winsorization of 数字普惠金融指数
    gf_raw = pd.read_excel(GF_PATH, sheet_name="Sheet1")
    td_raw = pd.read_excel(TD_PATH, sheet_name="Sheet1")
    merged_nowin = gf_raw.merge(td_raw[td_raw["地区"] != "其他"], on=["地区", "年份"], how="inner")
    fit_nowin = pf.feols(formula, data=merged_nowin, vcov={"CRV1": CLUSTER_COL})
    nowin_coef = float(fit_nowin.coef()[MAIN_X])
    main_coef = float(pf_coef[0])
    coef_tol = max(abs_tol, rel_tol * abs(main_coef))
    trap1_exceeds = abs(nowin_coef - main_coef) > coef_tol
    assert trap1_exceeds, (nowin_coef, main_coef, coef_tol)

    # Naive trap 2: HC1 instead of CRV1 clustering
    fit_hc1 = pf.feols(formula, data=df, vcov="HC1")
    hc1_se = float(fit_hc1.se()[MAIN_X])
    main_se = float(pf_se[0])
    se_tol = max(se_abs_tol, se_rel_tol * abs(main_se))
    trap2_exceeds = abs(hc1_se - main_se) > se_tol
    assert trap2_exceeds, (hc1_se, main_se, se_tol)

    # Naive trap 3: keep '其他' rows in test_datasets.xlsx (138 duplicate/unmatched rows fail 1:1 key uniqueness)
    td_dup_count = int(td_raw.duplicated(subset=["地区", "年份"]).sum())
    trap3_exceeds = td_dup_count > 0
    assert trap3_exceeds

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
                "label": "no_winsorize_dfi_index",
                "metric": f"{MAIN_X}.coef",
                "naive_value": nowin_coef,
                "exceeds_tolerance": bool(trap1_exceeds),
            },
            {
                "label": "hc1_without_city_clustering",
                "metric": f"{MAIN_X}.se",
                "naive_value": hc1_se,
                "exceeds_tolerance": bool(trap2_exceeds),
            },
            {
                "label": "keep_qita_duplicate_region_year_keys",
                "metric": "duplicate_key_rows",
                "naive_value": td_dup_count,
                "exceeds_tolerance": bool(trap3_exceeds),
            },
        ],
        "cross_validation": {
            "impl_a": f"pyfixest.feols@{pf.__version__}",
            "impl_b": f"linearmodels.PanelOLS@{lm.__version__}+scipy.sparse_FWL_CRV1@{scipy.__version__}",
            "max_abs_diff": max_abs_diff,
            "max_rel_diff": max_rel_diff,
        },
    }
    provenance = {
        "case_id": CASE_ID,
        "builder": "build_oracle.py",
        "inputs": [
            {"path": "../../data/gf.xlsx", "sha256": _sha256(GF_PATH), "sheet": "Sheet1"},
            {"path": "../../data/test_datasets.xlsx", "sha256": _sha256(TD_PATH), "sheet": "Sheet1"},
        ],
        "formula": formula,
        "vcov": {"CRV1": CLUSTER_COL},
        "cleaning": "Filter test_datasets.xlsx 地区 != '其他' (drops 138 rows), 1:1 inner merge with gf.xlsx on (地区, 年份) -> 9545 rows, 1%/99% linear winsorize 数字普惠金融指数.",
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: N={n_obs}, G={n_clusters}, max_rel_diff={max_rel_diff:.3e}")


if __name__ == "__main__":
    main()
