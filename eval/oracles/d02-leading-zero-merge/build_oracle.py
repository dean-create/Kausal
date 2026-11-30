#!/usr/bin/env python3
"""Dual-implementation oracle builder for d02-leading-zero-merge."""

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
LEFT_PATH = EVAL_ROOT / "datasets" / "public-synth" / "dirty_excel" / "d02_left_firms.xlsx"
RIGHT_PATH = EVAL_ROOT / "datasets" / "public-synth" / "dirty_excel" / "d02_right_fin.xlsx"

CASE_ID = "d02-leading-zero-merge"
Y_COL = "绿色专利对数"
X_COLS = ["数字化转型指数", "企业规模", "资产负债率", "总资产收益率", "研发投入占比"]
FE_ENTITY = "股票代码"
FE_TIME = "年份"
CLUSTER_COL = "股票代码"
MAIN_X = "数字化转型指数"


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_clean_df() -> pd.DataFrame:
    left = pd.read_excel(LEFT_PATH, sheet_name="上市公司创新", dtype={"股票代码": str})
    right = pd.read_excel(RIGHT_PATH, sheet_name="财务指标")
    # Remove provincial summary rows where 地区 == "其他", then 6-digit zero-pad stock code
    right_clean = right[right["地区"] != "其他"].copy()
    right_clean["股票代码"] = right_clean["股票代码"].astype(int).astype(str).str.zfill(6)
    left["股票代码"] = left["股票代码"].astype(str).str.strip().str.zfill(6)
    merged = left.merge(right_clean, on=["股票代码", "年份"], how="inner", validate="one_to_one")
    return merged.reset_index(drop=True)


def fit_statsmodels_twfe_crv1(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, int, int]:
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
    assert n_clusters == 80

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

    # Naive trap 1: zero-pad correctly but forget to drop 地区 == "其他" summary rows
    left_raw = pd.read_excel(LEFT_PATH, sheet_name="上市公司创新", dtype={"股票代码": str})
    right_raw = pd.read_excel(RIGHT_PATH, sheet_name="财务指标")
    right_zpad = right_raw.copy()
    right_zpad["股票代码"] = right_zpad["股票代码"].astype(int).astype(str).str.zfill(6)
    merged_dirty = left_raw.merge(right_zpad, on=["股票代码", "年份"], how="inner")
    naive_qita = pf.feols(formula, data=merged_dirty, vcov={"CRV1": CLUSTER_COL})
    naive_qita_val = float(naive_qita.coef()[MAIN_X])
    main_val = float(pf_coef[0])
    main_tol = max(abs_tol, rel_tol * abs(main_val))
    trap1_exceeds = abs(naive_qita_val - main_val) > main_tol
    assert trap1_exceeds, f"Trap 1 did not exceed tolerance: {naive_qita_val} vs {main_val}"

    # Naive trap 2: string merge without 6-digit zero-padding (0 matched rows)
    right_nozpad = right_raw[right_raw["地区"] != "其他"].copy()
    right_nozpad["股票代码"] = right_nozpad["股票代码"].astype(str)
    merged_nozpad = left_raw.merge(right_nozpad, on=["股票代码", "年份"], how="inner")
    nozpad_nobs = int(len(merged_nozpad))
    trap2_exceeds = abs(nozpad_nobs - n_obs) > 0
    assert trap2_exceeds and nozpad_nobs == 0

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
                "label": "keep_qita_summary_rows",
                "metric": f"{MAIN_X}.coef",
                "naive_value": naive_qita_val,
                "exceeds_tolerance": bool(trap1_exceeds),
            },
            {
                "label": "merge_without_leading_zero_pad",
                "metric": "sample.nobs",
                "naive_value": nozpad_nobs,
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
        "inputs": [
            {"path": "datasets/public-synth/dirty_excel/d02_left_firms.xlsx", "sha256": _sha256(LEFT_PATH)},
            {"path": "datasets/public-synth/dirty_excel/d02_right_fin.xlsx", "sha256": _sha256(RIGHT_PATH)},
        ],
        "formula": formula,
        "vcov": {"CRV1": CLUSTER_COL},
        "cleaning": "Filter right table 地区 != '其他', zero-pad right 股票代码 to 6 digits, 1:1 inner merge on (股票代码, 年份).",
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: N={n_obs}, G={n_clusters}, max_rel_diff={max_rel_diff:.3e}")


if __name__ == "__main__":
    main()
