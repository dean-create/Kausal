"""Independent dual-implementation oracle builder for m11-rdd-sharp (CFT Senate Sharp RDD)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import statsmodels.api as sm
from rdrobust import rdrobust

CASE_ID = "m11-rdd-sharp"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
DATA_PATH = REPO_ROOT / "eval/datasets/public-classic/rdrobust_senate.csv"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _side_local_poly_bc(
    xc: np.ndarray, y: np.ndarray, h: float, b: float
) -> tuple[float, float]:
    """Independent statsmodels WLS local linear (h) + local quadratic bias-corrected (b) intercept."""
    mh = np.abs(xc) <= h
    uh = xc[mh] / h
    wh = 1.0 - np.abs(uh)
    Rp = np.column_stack([np.ones_like(uh), uh])
    fit_p = sm.WLS(y[mh], Rp, weights=wh).fit()
    beta0 = float(fit_p.params[0])

    # Local quadratic on bandwidth b for second-order bias term (CCT 2014)
    mb = np.abs(xc) <= b
    ub = xc[mb] / b
    wb = 1.0 - np.abs(ub)
    Rq = np.column_stack([np.ones_like(ub), ub, ub**2])
    fit_q = sm.WLS(y[mb], Rq, weights=wb).fit()
    beta2_scaled = float(fit_q.params[2]) / (b**2)

    gamma_p = Rp.T @ (wh[:, None] * Rp)
    lambda_p2 = Rp.T @ (wh * (uh**2))
    bias_weight = float(np.linalg.solve(gamma_p, lambda_p2)[0])
    beta0_bc = beta0 - (h**2) * bias_weight * beta2_scaled
    return beta0, beta0_bc


def build_impl_a(x: np.ndarray, y: np.ndarray) -> dict[str, float]:
    res = rdrobust(y, x, c=0.0, p=1, kernel="triangular", bwselect="mserd")
    return {
        "conventional_rd": float(res.coef.loc["Conventional", "Coeff"]),
        "conventional_rd_se": float(res.se.loc["Conventional", "Std. Err."]),
        "robust_rd": float(res.coef.loc["Robust", "Coeff"]),
        "robust_rd_se": float(res.se.loc["Robust", "Std. Err."]),
        "bandwidth_h": float(res.bws.loc["h", "left"]),
        "bandwidth_b": float(res.bws.loc["b", "left"]),
        "n_eff_left": int(res.N_h[0]),
        "n_eff_right": int(res.N_h[1]),
    }


def build_impl_b(x: np.ndarray, y: np.ndarray, h: float, b: float) -> dict[str, float]:
    # Side-by-side independent statsmodels WLS triangular-kernel local linear & CCT bias correction
    left = x < 0.0
    right = x >= 0.0
    b0_l, b0_bc_l = _side_local_poly_bc(x[left], y[left], h, b)
    b0_r, b0_bc_r = _side_local_poly_bc(x[right], y[right], h, b)
    return {
        "conventional_rd": b0_r - b0_l,
        "robust_rd": b0_bc_r - b0_bc_l,
    }


def main() -> None:
    df = pd.read_csv(DATA_PATH).dropna(subset=["margin", "vote"]).copy()
    x = df["margin"].to_numpy(dtype=float)
    y = df["vote"].to_numpy(dtype=float)
    nobs = int(len(df))

    impl_a = build_impl_a(x, y)
    impl_b = build_impl_b(x, y, impl_a["bandwidth_h"], impl_a["bandwidth_b"])

    # Cross-validate point estimates across independent libraries (rdrobust vs statsmodels WLS)
    diffs = {}
    for key in ("conventional_rd", "robust_rd"):
        abs_d = abs(impl_a[key] - impl_b[key])
        rel_d = abs_d / max(abs(impl_a[key]), 1e-12)
        diffs[key] = {"abs": abs_d, "rel": rel_d}

    max_abs = max(d["abs"] for d in diffs.values())
    max_rel = max(d["rel"] for d in diffs.values())
    assert max_abs < 1e-8 and max_rel < 1e-8, f"Cross-validation failed: {diffs}"

    targets = [
        {
            "name": "conventional_rd",
            "metric": "rd_conventional_ate",
            "value": impl_a["conventional_rd"],
            "se": impl_a["conventional_rd_se"],
            "rel_tol": 0.02,
            "abs_tol": 0.15,
            "se_rel_tol": 0.05,
            "se_abs_tol": 0.10,
        },
        {
            "name": "robust_rd",
            "metric": "rd_robust_bc_ate",
            "value": impl_a["robust_rd"],
            "se": impl_a["robust_rd_se"],
            "rel_tol": 0.02,
            "abs_tol": 0.15,
            "se_rel_tol": 0.05,
            "se_abs_tol": 0.10,
        },
    ]

    # Naive traps: global linear OLS without local bandwidth
    d_ind = (x >= 0.0).astype(float)
    ols_common = sm.OLS(y, np.column_stack([np.ones(nobs), d_ind, x])).fit()
    ols_inter = sm.OLS(y, np.column_stack([np.ones(nobs), d_ind, x, d_ind * x])).fit()

    t0 = targets[0]
    tol0 = max(t0["abs_tol"], t0["rel_tol"] * abs(t0["value"]))
    naive_common = float(ols_common.params[1])
    naive_inter = float(ols_inter.params[1])
    naive_traps = [
        {
            "label": "global_linear_ols_common_slope",
            "metric": "conventional_rd",
            "naive_value": naive_common,
            "exceeds_tolerance": bool(abs(naive_common - t0["value"]) > tol0),
        },
        {
            "label": "global_linear_ols_interacted_slope",
            "metric": "conventional_rd",
            "naive_value": naive_inter,
            "exceeds_tolerance": bool(abs(naive_inter - t0["value"]) > tol0),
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
            "clusters": None,
        },
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": ["bandwidth_sensitivity", "density_check"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "rdrobust(p=1, kernel='triangular', bwselect='mserd')",
            "impl_b": "statsmodels.WLS triangular-kernel local linear + local quadratic CCT bias correction",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": CASE_ID,
        "dataset": {"path": str(DATA_PATH.relative_to(REPO_ROOT)), "sha256": sha256_file(DATA_PATH)},
        "impl_a": impl_a,
        "impl_b": impl_b,
        "diffs": diffs,
        "naive_traps": naive_traps,
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK max_abs={max_abs:.2e} max_rel={max_rel:.2e} traps={[round(t['naive_value'], 3) for t in naive_traps]}")


if __name__ == "__main__":
    main()
