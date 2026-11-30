"""Independent dual-implementation oracle builder for m12-rdd-fuzzy (Class-size 40 Fuzzy RDD)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import statsmodels.api as sm
from rdrobust import rdrobust

CASE_ID = "m12-rdd-fuzzy"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
DATA_PATH = REPO_ROOT / "eval/datasets/public-synth/nonlin_frontier/m12_fuzzy_rdd_class40.csv"
CUTOFF = 40.0


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _local_linear_2sls_wald(
    x: np.ndarray, y: np.ndarray, d: np.ndarray, h: float
) -> dict[str, float]:
    """Independent triangular-kernel local weighted 2SLS & Wald ratio on |x - cutoff| <= h."""
    xc = x - CUTOFF
    mask = np.abs(xc) <= h
    xs = xc[mask]
    ys = y[mask]
    ds = d[mask]
    w = 1.0 - np.abs(xs) / h
    z = (xs >= 0.0).astype(float)

    # Reduced form & first stage via statsmodels WLS (Wald ratio)
    X_rf = np.column_stack([np.ones_like(xs), xs, z, z * xs])
    rf_fit = sm.WLS(ys, X_rf, weights=w).fit()
    fs_fit = sm.WLS(ds, X_rf, weights=w).fit()
    tau_y = float(rf_fit.params[2])
    tau_t = float(fs_fit.params[2])
    wald = tau_y / tau_t

    # Explicit weighted 2SLS projection (endog = small_class, instr = z, controls = [1, xs, z*xs])
    sw = np.sqrt(w)
    Z_mat = X_rf * sw[:, None]
    W_endog = np.column_stack([np.ones_like(xs), xs, ds, z * xs]) * sw[:, None]
    y_w = ys * sw
    # Project W_endog onto span(Z_mat)
    P_W = Z_mat @ np.linalg.lstsq(Z_mat, W_endog, rcond=None)[0]
    beta_2sls = np.linalg.lstsq(P_W, y_w, rcond=None)[0]
    late_2sls = float(beta_2sls[2])

    assert abs(wald - late_2sls) < 1e-11, f"Wald vs 2SLS mismatch: {wald} vs {late_2sls}"
    return {
        "fuzzy_late_conventional": late_2sls,
        "first_stage_jump": tau_t,
        "reduced_form_jump": tau_y,
    }


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    x = df["enrollment"].to_numpy(dtype=float)
    y = df["math_score"].to_numpy(dtype=float)
    d = df["small_class"].to_numpy(dtype=float)
    cl = df["school_id"].to_numpy()
    nobs = int(len(df))
    n_clusters = int(df["school_id"].nunique())

    # Implementation A: rdrobust fuzzy RDD with school clustering
    res = rdrobust(y, x, c=CUTOFF, fuzzy=d, cluster=cl, p=1, kernel="triangular", bwselect="mserd")
    h = float(res.bws.loc["h", "left"])
    impl_a = {
        "fuzzy_late_conventional": float(res.coef.loc["Conventional", "Coeff"]),
        "fuzzy_late_conventional_se": float(res.se.loc["Conventional", "Std. Err."]),
        "fuzzy_late_robust": float(res.coef.loc["Robust", "Coeff"]),
        "fuzzy_late_robust_se": float(res.se.loc["Robust", "Std. Err."]),
        "first_stage_jump": float(res.tau_T.loc["Conventional", "Coeff"]),
        "first_stage_jump_se": float(res.se_T.loc["Conventional", "Std. Err."]),
        "bandwidth_h": h,
        "n_eff_left": int(res.N_h[0]),
        "n_eff_right": int(res.N_h[1]),
    }

    # Implementation B: Independent local weighted 2SLS / Wald ratio
    impl_b = _local_linear_2sls_wald(x, y, d, h)

    diffs = {}
    for key in ("fuzzy_late_conventional", "first_stage_jump"):
        abs_d = abs(impl_a[key] - impl_b[key])
        rel_d = abs_d / max(abs(impl_a[key]), 1e-12)
        diffs[key] = {"abs": abs_d, "rel": rel_d}

    max_abs = max(d_item["abs"] for d_item in diffs.values())
    max_rel = max(d_item["rel"] for d_item in diffs.values())
    assert max_abs < 1e-8 and max_rel < 1e-8, f"Cross-validation failed: {diffs}"

    targets = [
        {
            "name": "fuzzy_late_conventional",
            "metric": "fuzzy_rdd_conventional_late",
            "value": impl_a["fuzzy_late_conventional"],
            "se": impl_a["fuzzy_late_conventional_se"],
            "rel_tol": 0.03,
            "abs_tol": 0.25,
            "se_rel_tol": 0.08,
            "se_abs_tol": 0.15,
        },
        {
            "name": "fuzzy_late_robust",
            "metric": "fuzzy_rdd_robust_late",
            "value": impl_a["fuzzy_late_robust"],
            "se": impl_a["fuzzy_late_robust_se"],
            "rel_tol": 0.03,
            "abs_tol": 0.25,
            "se_rel_tol": 0.08,
            "se_abs_tol": 0.15,
        },
        {
            "name": "first_stage_jump",
            "metric": "fuzzy_rdd_first_stage",
            "value": impl_a["first_stage_jump"],
            "se": impl_a["first_stage_jump_se"],
            "rel_tol": 0.03,
            "abs_tol": 0.02,
            "se_rel_tol": 0.08,
            "se_abs_tol": 0.02,
        },
    ]

    # Naive trap 1: Treat Fuzzy RDD as Sharp RDD (reduced-form ITT without dividing by first stage)
    sharp_res = rdrobust(y, x, c=CUTOFF, cluster=cl, p=1, kernel="triangular", bwselect="mserd")
    naive_itt = float(sharp_res.coef.loc["Conventional", "Coeff"])
    # Naive trap 2: Same-bandwidth ITT without dividing by first stage
    naive_itt_same_h = impl_b["reduced_form_jump"]

    t0 = targets[0]
    tol0 = max(t0["abs_tol"], t0["rel_tol"] * abs(t0["value"]))
    naive_traps = [
        {
            "label": "sharp_rdd_itt_instead_of_fuzzy_late",
            "metric": "fuzzy_late_conventional",
            "naive_value": naive_itt,
            "exceeds_tolerance": bool(abs(naive_itt - t0["value"]) > tol0),
        },
        {
            "label": "same_bw_reduced_form_itt_without_first_stage_division",
            "metric": "fuzzy_late_conventional",
            "naive_value": naive_itt_same_h,
            "exceeds_tolerance": bool(abs(naive_itt_same_h - t0["value"]) > tol0),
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
            "clusters": n_clusters,
        },
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": ["first_stage_jump", "bandwidth_sensitivity"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "rdrobust(fuzzy=small_class, cluster=school_id, p=1, kernel='triangular', bwselect='mserd')",
            "impl_b": "independent triangular-kernel local weighted 2SLS / Wald ratio (statsmodels.WLS + NumPy)",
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
