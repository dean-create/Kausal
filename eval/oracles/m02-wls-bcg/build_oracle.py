"""Dual-implementation independent oracle builder for m02-wls-bcg.

Specification:
  yi ~ ablat, weights = 1 / vi, HC1 robust SE (Colditz et al. BCG vaccine meta-analysis)

Implementation A: statsmodels.api.WLS(..., weights=1/vi).fit(cov_type="HC1")
Implementation B: Closed-form NumPy weighted least squares + explicit HC1 sandwich covariance
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import statsmodels
import statsmodels.api as sm

REPO_ROOT = Path(__file__).resolve().parents[3]
DATA_PATH = REPO_ROOT / "eval/datasets/public-classic/metafor_bcg_wls.csv"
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


def numpy_wls_hc1(y: np.ndarray, X: np.ndarray, w: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Closed-form WLS estimator and HC1 robust SEs via whitened representation."""
    n, k = X.shape
    sw = np.sqrt(w)
    Xw = X * sw[:, None]
    yw = y * sw
    xtwx = Xw.T @ Xw
    beta = np.linalg.solve(xtwx, Xw.T @ yw)
    resid_w = yw - Xw @ beta
    # HC1 sandwich on whitened model: (n / (n - k)) * (Xw'Xw)^-1 (Xw' diag(resid_w^2) Xw) (Xw'Xw)^-1
    meat = (Xw * (resid_w**2)[:, None]).T @ Xw
    bread = np.linalg.inv(xtwx)
    vcov = (n / (n - k)) * (bread @ meat @ bread)
    se = np.sqrt(np.diag(vcov))
    return beta, se


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    used = df.loc[:, ["yi", "ablat", "vi"]].dropna().copy()
    nobs = int(len(used))

    y = used["yi"].to_numpy(dtype=float)
    w = 1.0 / used["vi"].to_numpy(dtype=float)
    X_df = sm.add_constant(used[["ablat"]].astype(float))
    X = X_df.to_numpy(dtype=float)

    # Implementation A: statsmodels WLS with HC1
    fit_sm = sm.WLS(y, X_df, weights=w).fit(cov_type="HC1")
    sm_coef = {"const": float(fit_sm.params["const"]), "ablat": float(fit_sm.params["ablat"])}
    sm_se = {"const": float(fit_sm.bse["const"]), "ablat": float(fit_sm.bse["ablat"])}

    # Implementation B: explicit NumPy WLS + HC1
    beta_np, se_np = numpy_wls_hc1(y, X, w)
    np_coef = {"const": float(beta_np[0]), "ablat": float(beta_np[1])}
    np_se = {"const": float(se_np[0]), "ablat": float(se_np[1])}

    pairs = [
        (sm_coef["const"], np_coef["const"]),
        (sm_coef["ablat"], np_coef["ablat"]),
        (sm_se["const"], np_se["const"]),
        (sm_se["ablat"], np_se["ablat"]),
    ]
    max_abs, max_rel = compute_diffs(pairs)
    assert max_rel < 1e-8 or max_abs < 1e-8, f"Cross-validation failed: abs={max_abs}, rel={max_rel}"

    # Naive trap: Unweighted OLS
    fit_ols = sm.OLS(y, X_df).fit(cov_type="HC1")
    naive_ablat_coef = float(fit_ols.params["ablat"])
    naive_ablat_se = float(fit_ols.bse["ablat"])
    naive_const_coef = float(fit_ols.params["const"])

    ablat_tol = max(5e-4, 0.01 * abs(sm_coef["ablat"]))
    ablat_se_tol = max(5e-4, 0.05 * abs(sm_se["ablat"]))
    const_tol = max(5e-3, 0.02 * abs(sm_coef["const"]))

    trap1_exceeds = abs(naive_ablat_coef - sm_coef["ablat"]) > ablat_tol
    trap2_exceeds = abs(naive_ablat_se - sm_se["ablat"]) > ablat_se_tol
    trap3_exceeds = abs(naive_const_coef - sm_coef["const"]) > const_tol
    assert trap1_exceeds and trap2_exceeds and trap3_exceeds

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m02-wls-bcg",
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": [
            {
                "name": "ablat",
                "metric": "coef",
                "value": sm_coef["ablat"],
                "se": sm_se["ablat"],
                "rel_tol": 0.01,
                "abs_tol": 5e-4,
                "se_rel_tol": 0.05,
                "se_abs_tol": 5e-4,
            },
            {
                "name": "const",
                "metric": "coef",
                "value": sm_coef["const"],
                "se": sm_se["const"],
                "rel_tol": 0.02,
                "abs_tol": 5e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 5e-3,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "unweighted_ols_ablat_coef",
                "metric": "ablat.coef",
                "naive_value": naive_ablat_coef,
                "exceeds_tolerance": bool(trap1_exceeds),
            },
            {
                "label": "unweighted_ols_ablat_se",
                "metric": "ablat.se",
                "naive_value": naive_ablat_se,
                "exceeds_tolerance": bool(trap2_exceeds),
            },
            {
                "label": "unweighted_ols_const_coef",
                "metric": "const.coef",
                "naive_value": naive_const_coef,
                "exceeds_tolerance": bool(trap3_exceeds),
            },
        ],
        "cross_validation": {
            "impl_a": f"statsmodels=={statsmodels.__version__}",
            "impl_b": f"numpy=={np.__version__} (closed-form WLS + HC1)",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": "m02-wls-bcg",
        "dataset": {
            "path": "eval/datasets/public-classic/metafor_bcg_wls.csv",
            "sha256": sha256_file(DATA_PATH),
            "nobs": nobs,
        },
        "specification": "yi ~ 1 + ablat, weights=1/vi, vcov=HC1",
        "impl_a": {"library": f"statsmodels=={statsmodels.__version__}", "coef": sm_coef, "se": sm_se},
        "impl_b": {"library": f"numpy=={np.__version__}", "coef": np_coef, "se": np_se},
        "cross_validation": oracle["cross_validation"],
        "naive_traps": oracle["naive_traps"],
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"m02-wls-bcg OK: max_abs={max_abs:.3e}, max_rel={max_rel:.3e}, traps={[t['exceeds_tolerance'] for t in oracle['naive_traps']]}")


if __name__ == "__main__":
    main()
