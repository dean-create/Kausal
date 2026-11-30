"""Dual-implementation independent oracle builder for m10-iv-weak-arf.

Specification:
  Weak-IV single-instrument, single-control homoskedastic classical Anderson-Rubin 95% confidence set
  on m10_weak_iv.csv (N = 300, first-stage F ~ 4.21):
    y = beta0 + beta * x + gamma * w + u, instrument z, alpha = 0.05

Implementation A: killstata_econometrics_engine.ar_f.ar_f_confidence_set
Implementation B: Independent explicit quadratic AR-F inversion + SciPy brentq root check on F_AR(beta) == F_crit
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys

import numpy as np
import pandas as pd
import scipy
from scipy import optimize, stats

REPO_ROOT = Path(__file__).resolve().parents[3]
ENGINE_SRC = REPO_ROOT / "killstata_harness/engine/src"
if str(ENGINE_SRC) not in sys.path:
    sys.path.insert(0, str(ENGINE_SRC))

from killstata_econometrics_engine.ar_f import ar_f_confidence_set  # noqa: E402

DATA_PATH = REPO_ROOT / "eval/datasets/public-synth/core_linear/m10_weak_iv.csv"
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


def independent_ar_f_bounded(
    y: np.ndarray,
    x: np.ndarray,
    z: np.ndarray,
    w: np.ndarray,
    alpha: float = 0.05,
) -> tuple[float, float, float]:
    """Independent derivation of classical homoskedastic AR-F 95% confidence interval.

    Residualize y, x, z on [1, w] via OLS projection M_W.
    Then F_AR(b) = (n - 3) * (z_t' e(b))^2 / [ (z_t' z_t) * ||e(b)||^2 - (z_t' e(b))^2 ] <= F_{1-alpha}(1, n-3)
    where e(b) = y_t - b * x_t.
    Rearranging gives A * b^2 + B * b + C <= 0.
    """
    n = len(y)
    W = np.column_stack([np.ones(n), w])
    proj = lambda v: v - W @ np.linalg.lstsq(W, v, rcond=None)[0]
    yt, xt, zt = proj(y), proj(x), proj(z)

    dfd = n - 3
    fcrit = float(stats.f.ppf(1.0 - alpha, 1, dfd))

    # First-stage F
    zz = float(zt @ zt)
    zx = float(zt @ xt)
    xx = float(xt @ xt)
    zy = float(zt @ yt)
    xy = float(xt @ yt)
    yy = float(yt @ yt)
    fs_f = dfd * (zx**2) / (zz * xx - zx**2)

    factor = dfd + fcrit
    A = factor * (zx**2) - fcrit * zz * xx
    B = -2.0 * (factor * zx * zy - fcrit * zz * xy)
    C = factor * (zy**2) - fcrit * zz * yy
    assert A > 0, f"Expected bounded AR-F interval (A > 0), got A={A}, first_stage_F={fs_f}"
    disc = B * B - 4.0 * A * C
    assert disc > 0, "Expected positive discriminant for bounded AR-F interval"
    lo = (-B - np.sqrt(disc)) / (2.0 * A)
    hi = (-B + np.sqrt(disc)) / (2.0 * A)

    # Cross-check endpoints directly via brentq root finding on exact F_AR(b) - fcrit = 0
    def ar_f_diff(beta0: float) -> float:
        e = yt - beta0 * xt
        num = (float(zt @ e) ** 2) / zz
        den = float(e @ e) - num
        return dfd * (num / den) - fcrit

    lo_brent = float(optimize.brentq(ar_f_diff, lo - 1.0, (lo + hi) / 2.0, xtol=1e-14, rtol=1e-14))
    hi_brent = float(optimize.brentq(ar_f_diff, (lo + hi) / 2.0, hi + 1.0, xtol=1e-14, rtol=1e-14))
    assert abs(lo - lo_brent) < 1e-12 and abs(hi - hi_brent) < 1e-12
    return float(lo), float(hi), float(fs_f)


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    nobs = int(len(df))
    y = df["y"].to_numpy(dtype=float)
    x = df["x"].to_numpy(dtype=float)
    z = df["z"].to_numpy(dtype=float)
    w = df["w"].to_numpy(dtype=float)

    # Implementation A: killstata_econometrics_engine.ar_f
    res_a = ar_f_confidence_set(y, x, z, w, alpha=0.05)
    intervals_a = res_a["confidenceSet"]["intervals"]
    assert len(intervals_a) == 1 and intervals_a[0]["lower"] is not None and intervals_a[0]["upper"] is not None
    lo_a = float(intervals_a[0]["lower"])
    hi_a = float(intervals_a[0]["upper"])

    # Implementation B: Independent explicit quadratic inversion + brentq verification
    lo_b, hi_b, fs_f = independent_ar_f_bounded(y, x, z, w, alpha=0.05)
    assert 3.0 <= fs_f <= 5.5, f"Expected weak IV first-stage F in [3, 5.5], got {fs_f}"

    max_abs, max_rel = compute_diffs([(lo_a, lo_b), (hi_a, hi_b)])
    assert max_rel < 1e-8 or max_abs < 1e-8, f"Cross-validation failed: abs={max_abs}, rel={max_rel}"

    # Naive trap: Classical 2SLS Wald 95% CI is dramatically narrower and shifted vs AR-F
    X_mat = np.column_stack([np.ones(nobs), w, x])
    Z_mat = np.column_stack([np.ones(nobs), w, z])
    pz_x = Z_mat @ np.linalg.lstsq(Z_mat, X_mat, rcond=None)[0]
    bread = np.linalg.inv(pz_x.T @ X_mat)
    beta_2sls = bread @ (pz_x.T @ y)
    resid_2sls = y - X_mat @ beta_2sls
    s2 = float((resid_2sls @ resid_2sls) / (nobs - 3))
    se_2sls = float(np.sqrt(s2 * bread[2, 2]))
    z_crit = float(stats.norm.ppf(0.975))
    wald_lo = float(beta_2sls[2] - z_crit * se_2sls)
    wald_hi = float(beta_2sls[2] + z_crit * se_2sls)

    abs_tol = 0.05
    endpoint_max_err = max(abs(wald_lo - lo_a), abs(wald_hi - hi_a))
    trap_exceeds = endpoint_max_err > abs_tol
    assert trap_exceeds, f"2SLS Wald CI trap did not exceed tolerance: err={endpoint_max_err}"

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m10-iv-weak-arf",
        "task_kind": "confidence_set",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": [],
        "confidence_set": {
            "shape": "bounded",
            "intervals": [
                {
                    "lower": lo_a,
                    "upper": hi_a,
                    "lowerClosed": True,
                    "upperClosed": True,
                }
            ],
            "abs_tol": abs_tol,
        },
        "required_diagnostics": [],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "naive_2sls_wald_95ci_too_narrow",
                "metric": "confidence_set.intervals[0]",
                "naive_value": [wald_lo, wald_hi],
                "exceeds_tolerance": bool(trap_exceeds),
            }
        ],
        "cross_validation": {
            "impl_a": "killstata_econometrics_engine.ar_f@1",
            "impl_b": f"numpy=={np.__version__}+scipy=={scipy.__version__} (explicit AR-F quadratic + brentq)",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": "m10-iv-weak-arf",
        "dataset": {
            "path": "eval/datasets/public-synth/core_linear/m10_weak_iv.csv",
            "sha256": sha256_file(DATA_PATH),
            "nobs": nobs,
        },
        "specification": "Classical homoskedastic AR-F 95% confidence set: y ~ 1 + w + [x ~ z], alpha=0.05",
        "first_stage_F": fs_f,
        "impl_a": {"intervals": intervals_a},
        "impl_b": {"lower": lo_b, "upper": hi_b},
        "naive_2sls_wald": {
            "estimate": float(beta_2sls[2]),
            "se": se_2sls,
            "ci_95": [wald_lo, wald_hi],
            "max_endpoint_diff_vs_arf": endpoint_max_err,
        },
        "cross_validation": oracle["cross_validation"],
        "naive_traps": oracle["naive_traps"],
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"m10-iv-weak-arf OK: max_abs={max_abs:.3e}, max_rel={max_rel:.3e}, F={fs_f:.3f}, AR-F=[{lo_a:.4f}, {hi_a:.4f}] vs Wald=[{wald_lo:.4f}, {wald_hi:.4f}]")


if __name__ == "__main__":
    main()
