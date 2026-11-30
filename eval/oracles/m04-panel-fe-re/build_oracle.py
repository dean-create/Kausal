"""Dual-implementation independent oracle builder for m04-panel-fe-re.

Specification:
  Balanced panel (150 firms x 8 years = 1200 obs) from m04_panel.csv:
    - Entity FE (main target): y ~ x + ctrl | firm_id (unadjusted classical panel SE)
    - Swamy-Arora Random Effects (comparison): y ~ 1 + x + ctrl
    - Classical Hausman test H = (b_FE - b_RE)' (V_FE - V_RE)^-1 (b_FE - b_RE)

Implementation A: linearmodels.panel.PanelOLS + linearmodels.panel.RandomEffects
Implementation B: pyfixest.feols (for FE) + hand-coded NumPy Swamy-Arora GLS & Hausman
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import linearmodels
from linearmodels.panel import PanelOLS, RandomEffects
import numpy as np
import pandas as pd
import pyfixest as pf
from scipy import stats
import statsmodels.api as sm

REPO_ROOT = Path(__file__).resolve().parents[3]
DATA_PATH = REPO_ROOT / "eval/datasets/public-synth/core_linear/m04_panel.csv"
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


def manual_swamy_arora_re(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Closed-form Swamy-Arora balanced-panel RE GLS matching linearmodels.RandomEffects(unadjusted)."""
    y = df["y"].to_numpy(dtype=float)
    X_slopes = df[["x", "ctrl"]].to_numpy(dtype=float)
    firms = df["firm_id"].to_numpy()
    uniq_firms = np.unique(firms)
    n_entities = len(uniq_firms)
    nobs = len(df)
    t_len = nobs // n_entities
    k_slopes = X_slopes.shape[1]

    # Within (FE) residuals -> sigma_e^2
    grp = df.groupby("firm_id")
    y_mean = grp["y"].transform("mean").to_numpy(dtype=float)
    x_mean = grp[["x", "ctrl"]].transform("mean").to_numpy(dtype=float)
    y_w = y - y_mean
    X_w = X_slopes - x_mean
    beta_fe = np.linalg.solve(X_w.T @ X_w, X_w.T @ y_w)
    e_w = y_w - X_w @ beta_fe
    sigma_e2 = float((e_w @ e_w) / (nobs - n_entities - k_slopes))

    # Between regression -> sigma_b^2 -> sigma_u^2
    means = grp[["y", "x", "ctrl"]].mean()
    yb = means["y"].to_numpy(dtype=float)
    Xb = np.column_stack([np.ones(n_entities), means[["x", "ctrl"]].to_numpy(dtype=float)])
    beta_b = np.linalg.solve(Xb.T @ Xb, Xb.T @ yb)
    e_b = yb - Xb @ beta_b
    sigma_b2 = float((e_b @ e_b) / (n_entities - Xb.shape[1]))
    sigma_u2 = max(0.0, sigma_b2 - sigma_e2 / t_len)

    theta = 1.0 - float(np.sqrt(sigma_e2 / (sigma_e2 + t_len * sigma_u2)))

    # Quasi-demeaned GLS
    X_full = np.column_stack([np.ones(nobs), X_slopes])
    X_full_mean = np.column_stack([np.ones(nobs), x_mean])
    y_gls = y - theta * y_mean
    X_gls = X_full - theta * X_full_mean

    xtx_inv = np.linalg.inv(X_gls.T @ X_gls)
    beta_re = xtx_inv @ (X_gls.T @ y_gls)
    e_gls = y_gls - X_gls @ beta_re
    s2_gls = float((e_gls @ e_gls) / (nobs - X_full.shape[1]))
    vcov_re = s2_gls * xtx_inv
    se_re = np.sqrt(np.diag(vcov_re))
    return beta_re, se_re, vcov_re


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    nobs = int(len(df))
    n_firms = int(df["firm_id"].nunique())

    # --- Implementation A: linearmodels PanelOLS & RandomEffects ---
    panel = df.set_index(["firm_id", "year"])
    fe_lm = PanelOLS(panel["y"], panel[["x", "ctrl"]], entity_effects=True).fit(cov_type="unadjusted")
    re_lm = RandomEffects(panel["y"], sm.add_constant(panel[["x", "ctrl"]])).fit(cov_type="unadjusted")

    diff_a = (fe_lm.params[["x", "ctrl"]] - re_lm.params[["x", "ctrl"]]).to_numpy(dtype=float)
    vdiff_a = fe_lm.cov.loc[["x", "ctrl"], ["x", "ctrl"]].to_numpy(dtype=float) - re_lm.cov.loc[
        ["x", "ctrl"], ["x", "ctrl"]
    ].to_numpy(dtype=float)
    eigvals_a = np.linalg.eigvalsh(vdiff_a)
    assert np.all(eigvals_a > 0), f"V_FE - V_RE must be strictly positive definite, got eigvals={eigvals_a}"
    hausman_a = float(diff_a @ np.linalg.solve(vdiff_a, diff_a))
    hausman_p_a = float(stats.chi2.sf(hausman_a, df=2))

    # --- Implementation B: PyFixest FE + manual NumPy Swamy-Arora RE + Hausman ---
    fe_pf = pf.feols("y ~ x + ctrl | firm_id", data=df, vcov="iid")
    fe_b_params = np.array([float(fe_pf.coef()["x"]), float(fe_pf.coef()["ctrl"])])
    fe_b_cov = np.asarray(fe_pf._vcov, dtype=float)
    fe_b_se = np.sqrt(np.diag(fe_b_cov))

    re_b_params, re_b_se, re_b_cov = manual_swamy_arora_re(df)
    diff_b = fe_b_params - re_b_params[1:]
    vdiff_b = fe_b_cov - re_b_cov[1:, 1:]
    hausman_b = float(diff_b @ np.linalg.solve(vdiff_b, diff_b))

    pairs = [
        (float(fe_lm.params["x"]), float(fe_b_params[0])),
        (float(fe_lm.params["ctrl"]), float(fe_b_params[1])),
        (float(fe_lm.std_errors["x"]), float(fe_b_se[0])),
        (float(fe_lm.std_errors["ctrl"]), float(fe_b_se[1])),
        (float(re_lm.params["const"]), float(re_b_params[0])),
        (float(re_lm.params["x"]), float(re_b_params[1])),
        (float(re_lm.params["ctrl"]), float(re_b_params[2])),
        (float(re_lm.std_errors["x"]), float(re_b_se[1])),
        (float(re_lm.std_errors["ctrl"]), float(re_b_se[2])),
        (hausman_a, hausman_b),
    ]
    max_abs, max_rel = compute_diffs(pairs)
    assert max_rel < 1e-8 or max_abs < 1e-8, f"Cross-validation failed: abs={max_abs}, rel={max_rel}"

    # Naive traps: using RE or Pooled OLS as the main effect when Hausman rejects RE
    fe_x = float(fe_lm.params["x"])
    re_x = float(re_lm.params["x"])
    pooled_ols = sm.OLS(df["y"], sm.add_constant(df[["x", "ctrl"]])).fit()
    pooled_x = float(pooled_ols.params["x"])

    fe_tol = max(1e-3, 0.01 * abs(fe_x))
    trap_re = abs(re_x - fe_x) > fe_tol
    trap_ols = abs(pooled_x - fe_x) > fe_tol
    assert trap_re and trap_ols and hausman_p_a < 1e-10

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m04-panel-fe-re",
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": n_firms,
        },
        "targets": [
            {
                "name": "fe_x",
                "metric": "coef",
                "value": fe_x,
                "se": float(fe_lm.std_errors["x"]),
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.08,
                "se_abs_tol": 5e-3,
            },
            {
                "name": "re_x",
                "metric": "coef",
                "value": re_x,
                "se": float(re_lm.std_errors["x"]),
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.08,
                "se_abs_tol": 5e-3,
            },
            {
                "name": "hausman_stat",
                "metric": "diagnostic",
                "value": hausman_a,
                "se": None,
                "rel_tol": 0.02,
                "abs_tol": 1.0,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": ["hausman_test"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "naive_re_used_as_main_effect",
                "metric": "fe_x.coef",
                "naive_value": re_x,
                "exceeds_tolerance": bool(trap_re),
            },
            {
                "label": "naive_pooled_ols_ignoring_panel_fe",
                "metric": "fe_x.coef",
                "naive_value": pooled_x,
                "exceeds_tolerance": bool(trap_ols),
            },
        ],
        "cross_validation": {
            "impl_a": f"linearmodels=={linearmodels.__version__}",
            "impl_b": f"pyfixest=={pf.__version__} + numpy_swamy_arora=={np.__version__}",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": "m04-panel-fe-re",
        "dataset": {
            "path": "eval/datasets/public-synth/core_linear/m04_panel.csv",
            "sha256": sha256_file(DATA_PATH),
            "nobs": nobs,
            "entities": n_firms,
        },
        "specification": "Balanced panel FE (entity effects) vs Swamy-Arora RE + Hausman test (unadjusted SE)",
        "impl_a": {
            "fe_x": fe_x,
            "fe_se_x": float(fe_lm.std_errors["x"]),
            "re_x": re_x,
            "re_se_x": float(re_lm.std_errors["x"]),
            "hausman_stat": hausman_a,
            "hausman_pval": hausman_p_a,
            "vdiff_eigvals": eigvals_a.tolist(),
        },
        "impl_b": {
            "fe_x": float(fe_b_params[0]),
            "fe_se_x": float(fe_b_se[0]),
            "re_x": float(re_b_params[1]),
            "re_se_x": float(re_b_se[1]),
            "hausman_stat": hausman_b,
        },
        "cross_validation": oracle["cross_validation"],
        "naive_traps": oracle["naive_traps"],
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"m04-panel-fe-re OK: max_abs={max_abs:.3e}, max_rel={max_rel:.3e}, H={hausman_a:.2f}, traps={[t['exceeds_tolerance'] for t in oracle['naive_traps']]}")


if __name__ == "__main__":
    main()
