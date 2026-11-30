"""Dual-implementation independent oracle builder for m09-iv-2sls-overid.

Specification:
  Card (1995) overidentified 2SLS + robust IV diagnostics (card1995.csv, N=3010):
    lwage ~ 1 + exper + expersq + black + south + smsa + [educ ~ nearc4 + nearc2], cov_type="robust" (HC0)
    Required diagnostics:
      - first_stage_wald: joint HC0 Wald chi2(2) test of excluded instruments (nearc4, nearc2)
      - endogeneity_dwh: Wooldridge (1995) robust regression-based DWH test
      - overid_j: Wooldridge (1995) robust score test of overidentifying restrictions (Hansen J equivalent)

Implementation A: linearmodels.iv.IV2SLS(...).fit(cov_type="robust")
Implementation B: Pure statsmodels + NumPy 2SLS, HC0 sandwich SE, HC0 first-stage Wald chi2,
                  control-function Wooldridge DWH, and Wooldridge score overid test.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import linearmodels
from linearmodels.iv import IV2SLS
import numpy as np
import pandas as pd
import statsmodels
import statsmodels.api as sm

REPO_ROOT = Path(__file__).resolve().parents[3]
DATA_PATH = REPO_ROOT / "eval/datasets/public-classic/card1995.csv"
OUT_DIR = Path(__file__).resolve().parent

CONTROLS = ["exper", "expersq", "black", "south", "smsa"]
INSTRUMENTS = ["nearc4", "nearc2"]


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


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    cols = ["lwage", "educ", *CONTROLS, *INSTRUMENTS]
    used = df.loc[:, cols].dropna().copy()
    nobs = int(len(used))

    y_s = used["lwage"].astype(float)
    endog_df = used[["educ"]].astype(float)
    exog_df = sm.add_constant(used[CONTROLS].astype(float))
    instr_df = used[INSTRUMENTS].astype(float)

    # --- Implementation A: linearmodels IV2SLS (cov_type="robust") ---
    iv_lm = IV2SLS(y_s, exog_df, endog_df, instr_df).fit(cov_type="robust")
    a_educ_coef = float(iv_lm.params["educ"])
    a_educ_se = float(iv_lm.std_errors["educ"])
    a_fs_wald = float(iv_lm.first_stage.diagnostics.loc["educ", "f.stat"])
    a_dwh = float(iv_lm.wooldridge_regression.stat)
    a_overid = float(iv_lm.wooldridge_overid.stat)
    a_sargan = float(iv_lm.sargan.stat)

    # --- Implementation B: Independent statsmodels + NumPy derivations ---
    y = y_s.to_numpy(dtype=float)
    endog = used["educ"].to_numpy(dtype=float)
    exog = exog_df.to_numpy(dtype=float)
    instr = instr_df.to_numpy(dtype=float)

    X = np.column_stack([exog, endog])
    Z = np.column_stack([exog, instr])

    # 1) 2SLS coef + HC0 robust SE
    pz_x = Z @ np.linalg.lstsq(Z, X, rcond=None)[0]
    bread = np.linalg.inv(pz_x.T @ X)
    beta_b = bread @ (pz_x.T @ y)
    resid_2sls = y - X @ beta_b
    meat = (pz_x * (resid_2sls**2)[:, None]).T @ pz_x
    vcov_b = bread @ meat @ bread
    se_b = np.sqrt(np.diag(vcov_b))
    b_educ_coef = float(beta_b[-1])
    b_educ_se = float(se_b[-1])

    # 2) First-stage HC0 joint Wald chi2(2)
    fs_sm = sm.OLS(endog, Z).fit(cov_type="HC0")
    q = len(INSTRUMENTS)
    k_exog = exog.shape[1]
    R = np.zeros((q, Z.shape[1]))
    for i in range(q):
        R[i, k_exog + i] = 1.0
    b_fs_wald = float(np.squeeze(fs_sm.f_test(R).fvalue)) * q

    # 3) Wooldridge (1995) robust regression-based DWH endogeneity test
    vhat = sm.OLS(endog, Z).fit().resid
    struct_X = np.column_stack([exog, endog, vhat])
    struct_rob = sm.OLS(y, struct_X).fit(cov_type="HC0")
    b_dwh = float(struct_rob.tvalues[-1] ** 2)

    # 4) Wooldridge (1995) robust score overidentification test (df = 1)
    xhat = pz_x[:, -1:]
    w_proj = np.column_stack([exog, xhat])
    r_instr = instr - w_proj @ np.linalg.lstsq(w_proj, instr, rcond=None)[0]
    # Rank is q - k_endog = 1; first residualized instrument spans the orthogonal space
    s_mat = r_instr[:, :1] * resid_2sls[:, None]
    ones = np.ones(nobs)
    b_aux = np.linalg.lstsq(s_mat, ones, rcond=None)[0]
    u_aux = ones - s_mat @ b_aux
    b_overid = float(nobs - float(u_aux @ u_aux))

    pairs = [
        (a_educ_coef, b_educ_coef),
        (a_educ_se, b_educ_se),
        (a_fs_wald, b_fs_wald),
        (a_dwh, b_dwh),
        (a_overid, b_overid),
    ]
    max_abs, max_rel = compute_diffs(pairs)
    assert max_rel < 1e-8 or max_abs < 1e-8, f"Cross-validation failed: abs={max_abs}, rel={max_rel}"

    # Naive trap: OLS ignoring endogeneity of schooling
    naive_ols = sm.OLS(y, X).fit(cov_type="HC1")
    naive_ols_educ = float(naive_ols.params[-1])
    educ_tol = max(1e-3, 0.01 * abs(a_educ_coef))
    trap_exceeds = abs(naive_ols_educ - a_educ_coef) > educ_tol
    assert trap_exceeds

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m09-iv-2sls-overid",
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": [
            {
                "name": "educ",
                "metric": "coef",
                "value": a_educ_coef,
                "se": a_educ_se,
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.03,
                "se_abs_tol": 2e-3,
            },
            {
                "name": "first_stage_wald",
                "metric": "diagnostic",
                "value": a_fs_wald,
                "se": None,
                "rel_tol": 0.02,
                "abs_tol": 0.2,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
            {
                "name": "endogeneity_dwh",
                "metric": "diagnostic",
                "value": a_dwh,
                "se": None,
                "rel_tol": 0.05,
                "abs_tol": 0.2,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
            {
                "name": "overid_j",
                "metric": "diagnostic",
                "value": a_overid,
                "se": None,
                "rel_tol": 0.05,
                "abs_tol": 0.1,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": ["first_stage_wald", "endogeneity_dwh", "overid_j"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "naive_ols_ignoring_schooling_endogeneity",
                "metric": "educ.coef",
                "naive_value": naive_ols_educ,
                "exceeds_tolerance": bool(trap_exceeds),
            }
        ],
        "cross_validation": {
            "impl_a": f"linearmodels=={linearmodels.__version__} (IV2SLS robust)",
            "impl_b": f"statsmodels=={statsmodels.__version__}+numpy=={np.__version__} (manual 2SLS + Wooldridge diagnostics)",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": "m09-iv-2sls-overid",
        "dataset": {
            "path": "eval/datasets/public-classic/card1995.csv",
            "sha256": sha256_file(DATA_PATH),
            "nobs": nobs,
        },
        "specification": "lwage ~ 1 + exper + expersq + black + south + smsa + [educ ~ nearc4 + nearc2], cov_type=robust",
        "impl_a": {
            "educ_coef": a_educ_coef,
            "educ_se": a_educ_se,
            "first_stage_wald_chi2": a_fs_wald,
            "wooldridge_dwh_stat": a_dwh,
            "wooldridge_overid_stat": a_overid,
            "sargan_stat_ref": a_sargan,
        },
        "impl_b": {
            "educ_coef": b_educ_coef,
            "educ_se": b_educ_se,
            "first_stage_wald_chi2": b_fs_wald,
            "wooldridge_dwh_stat": b_dwh,
            "wooldridge_overid_stat": b_overid,
        },
        "cross_validation": oracle["cross_validation"],
        "naive_traps": oracle["naive_traps"],
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"m09-iv-2sls-overid OK: max_abs={max_abs:.3e}, max_rel={max_rel:.3e}, 2sls={a_educ_coef:.4f} vs ols={naive_ols_educ:.4f}")


if __name__ == "__main__":
    main()
