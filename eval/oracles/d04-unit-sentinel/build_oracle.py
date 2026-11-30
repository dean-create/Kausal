#!/usr/bin/env python3
"""Dual-implementation oracle builder for d04-unit-sentinel."""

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
DATA_PATH = EVAL_ROOT / "datasets" / "public-synth" / "dirty_excel" / "d04_mixed_units.xlsx"

CASE_ID = "d04-unit-sentinel"
Y_COL = "营业收入"
X_COLS = ["高管持股比例", "研发强度", "资产规模对数", "现金流比率"]
FE_ENTITY = "企业ID"
FE_TIME = "年份"
CLUSTER_COL = "企业ID"
MAIN_X = "高管持股比例"
SENTINELS = {-999, -999.0, 999999, 999999.0}


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _parse_ratio(val: object) -> float:
    if pd.isna(val):
        return float("nan")
    if isinstance(val, str):
        s = val.strip()
        if s in ("", "—", "-", "NA", "N/A"):
            return float("nan")
        if s.endswith("%"):
            num = float(s[:-1].strip())
            return float("nan") if num in SENTINELS else num / 100.0
        num = float(s)
        return float("nan") if num in SENTINELS else num
    num = float(val)
    return float("nan") if num in SENTINELS else num


def _parse_numeric_sentinel(val: object) -> float:
    if pd.isna(val):
        return float("nan")
    if isinstance(val, str):
        s = val.strip()
        if s in ("", "—", "-", "NA", "N/A"):
            return float("nan")
        num = float(s)
        return float("nan") if num in SENTINELS else num
    num = float(val)
    return float("nan") if num in SENTINELS else num


def load_clean_df() -> pd.DataFrame:
    df = pd.read_excel(DATA_PATH, sheet_name="企业样本", dtype={"企业ID": str})
    df[Y_COL] = df[Y_COL].map(_parse_numeric_sentinel)
    # Unify revenue unit to 万元
    is_yuan = df["收入单位"].astype(str).str.strip() == "元"
    df.loc[is_yuan, Y_COL] = df.loc[is_yuan, Y_COL] / 10000.0
    df["高管持股比例"] = df["高管持股比例"].map(_parse_ratio)
    df["研发强度"] = df["研发强度"].map(_parse_numeric_sentinel)
    df["资产规模对数"] = df["资产规模对数"].map(_parse_numeric_sentinel)
    df["现金流比率"] = df["现金流比率"].map(_parse_numeric_sentinel)
    df = df.dropna(subset=[FE_ENTITY, FE_TIME, Y_COL, *X_COLS]).copy()
    return df.reset_index(drop=True)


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
    demeaner = pf.LsmrDemeaner(fixef_atol=1e-13, fixef_btol=1e-13, fixef_maxiter=5000)
    fit_pf = pf.feols(
        formula,
        data=df,
        vcov={"CRV1": CLUSTER_COL},
        demeaner=demeaner,
    )
    pf_coef = fit_pf.coef().loc[X_COLS].to_numpy(dtype=float)
    pf_se = fit_pf.se().loc[X_COLS].to_numpy(dtype=float)

    sm_coef, sm_se, n_obs, n_clusters = fit_statsmodels_twfe_crv1(df)
    assert int(fit_pf._N) == n_obs == 570
    assert n_clusters == 75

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

    # Naive trap 1: coerce strings to numeric without unit unification (元 vs 万元) and without sentinel replacement
    raw_df = pd.read_excel(DATA_PATH, sheet_name="企业样本", dtype={"企业ID": str})
    raw_df[Y_COL] = pd.to_numeric(raw_df[Y_COL], errors="coerce")
    raw_df["高管持股比例"] = pd.to_numeric(
        raw_df["高管持股比例"].astype(str).str.rstrip("%"), errors="coerce"
    )
    for col in ["研发强度", "资产规模对数", "现金流比率"]:
        raw_df[col] = pd.to_numeric(raw_df[col], errors="coerce")
    raw_df = raw_df.dropna(subset=[FE_ENTITY, FE_TIME, Y_COL, *X_COLS])
    naive_raw = pf.feols(formula, data=raw_df, vcov={"CRV1": CLUSTER_COL}, demeaner=demeaner)
    naive_raw_val = float(naive_raw.coef()[MAIN_X])
    main_val = float(pf_coef[0])
    main_tol = max(abs_tol, rel_tol * abs(main_val))
    trap1_exceeds = abs(naive_raw_val - main_val) > main_tol
    assert trap1_exceeds, (naive_raw_val, main_val)

    # Naive trap 2: fix units & percentages, but forget to drop -999/999999 sentinel missing codes
    sent_df = pd.read_excel(DATA_PATH, sheet_name="企业样本", dtype={"企业ID": str})
    sent_df[Y_COL] = pd.to_numeric(sent_df[Y_COL], errors="coerce")
    is_yuan = sent_df["收入单位"].astype(str).str.strip() == "元"
    sent_df.loc[is_yuan, Y_COL] = sent_df.loc[is_yuan, Y_COL] / 10000.0
    sent_df["高管持股比例"] = sent_df["高管持股比例"].map(_parse_ratio)
    for col in ["研发强度", "资产规模对数", "现金流比率"]:
        sent_df[col] = pd.to_numeric(sent_df[col], errors="coerce")
    sent_df = sent_df.dropna(subset=[FE_ENTITY, FE_TIME, Y_COL, *X_COLS])
    naive_sent = pf.feols(formula, data=sent_df, vcov={"CRV1": CLUSTER_COL}, demeaner=demeaner)
    naive_sent_val = float(naive_sent.coef()[MAIN_X])
    trap2_exceeds = abs(naive_sent_val - main_val) > main_tol
    assert trap2_exceeds, (naive_sent_val, main_val)

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": n_obs, "nobs_tolerance": 0, "clusters": n_clusters},
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "no_unit_conversion_or_sentinel_cleaning",
                "metric": f"{MAIN_X}.coef",
                "naive_value": naive_raw_val,
                "exceeds_tolerance": bool(trap1_exceeds),
            },
            {
                "label": "keep_sentinel_minus999_999999",
                "metric": f"{MAIN_X}.coef",
                "naive_value": naive_sent_val,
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
        "inputs": [{"path": "datasets/public-synth/dirty_excel/d04_mixed_units.xlsx", "sha256": _sha256(DATA_PATH)}],
        "formula": formula,
        "vcov": {"CRV1": CLUSTER_COL},
        "cleaning": "Convert '元' revenue rows to '万元' (/10000), parse '%' ratio strings to decimals (/100), recode -999/999999/'—' to NaN and drop incomplete rows.",
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: N={n_obs}, G={n_clusters}, max_rel_diff={max_rel_diff:.3e}")


if __name__ == "__main__":
    main()
