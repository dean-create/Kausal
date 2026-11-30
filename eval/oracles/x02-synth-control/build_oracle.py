"""Independent dual-implementation oracle builder for x02-synth-control (Synthetic Control Method)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.optimize import minimize

CASE_ID = "x02-synth-control"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
DATA_PATH = REPO_ROOT / "eval/datasets/public-synth/nonlin_frontier/x02_synth_control.csv"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _project_simplex(v: np.ndarray) -> np.ndarray:
    """Exact Euclidean projection onto the probability simplex {w >= 0, sum(w) = 1} (Duchi et al. 2008)."""
    u = np.sort(v)[::-1]
    cssv = np.cumsum(u) - 1.0
    ind = np.arange(1, len(v) + 1)
    cond = u - cssv / ind > 0
    rho = ind[cond][-1]
    theta = cssv[cond][-1] / float(rho)
    return np.maximum(v - theta, 0.0)


def solve_slsqp(Y1_pre: np.ndarray, Y0_pre: np.ndarray) -> np.ndarray:
    """Implementation A: scipy.optimize.minimize SLSQP on simplex-constrained pre-period MSPE."""
    t_pre, j_donors = Y0_pre.shape

    def obj(w: np.ndarray) -> float:
        r = Y1_pre - Y0_pre @ w
        return float((r @ r) / t_pre)

    def jac(w: np.ndarray) -> np.ndarray:
        r = Y1_pre - Y0_pre @ w
        return (-2.0 / t_pre) * (Y0_pre.T @ r)

    w0 = np.full(j_donors, 1.0 / j_donors)
    res = minimize(
        obj,
        w0,
        jac=jac,
        method="SLSQP",
        bounds=[(0.0, 1.0)] * j_donors,
        constraints=[{"type": "eq", "fun": lambda w: np.sum(w) - 1.0, "jac": lambda w: np.ones(j_donors)}],
        options={"ftol": 1e-15, "maxiter": 5000},
    )
    if not res.success:
        raise RuntimeError(f"SLSQP failed: {res.message}")
    return _project_simplex(res.x)


def solve_fista_projected_grad(Y1_pre: np.ndarray, Y0_pre: np.ndarray) -> np.ndarray:
    """Implementation B: Independent FISTA (accelerated projected gradient onto the simplex)."""
    t_pre, j_donors = Y0_pre.shape
    H = (2.0 / t_pre) * (Y0_pre.T @ Y0_pre)
    g0 = (-2.0 / t_pre) * (Y0_pre.T @ Y1_pre)
    L = float(np.linalg.eigvalsh(H)[-1])
    step = 1.0 / L

    w = np.full(j_donors, 1.0 / j_donors)
    y = w.copy()
    tk = 1.0
    for _ in range(200_000):
        grad = H @ y + g0
        w_next = _project_simplex(y - step * grad)
        if np.max(np.abs(w_next - w)) < 1e-14:
            w = w_next
            break
        # Adaptive restart when momentum opposes gradient
        if np.dot(y - w_next, w_next - w) > 0:
            tk = 1.0
            y = w_next.copy()
        else:
            tk_next = 0.5 * (1.0 + np.sqrt(1.0 + 4.0 * tk * tk))
            y = w_next + ((tk - 1.0) / tk_next) * (w_next - w)
            tk = tk_next
        w = w_next
    return w


def evaluate_weights(
    w: np.ndarray,
    Y1_pre: np.ndarray,
    Y0_pre: np.ndarray,
    Y1_post: np.ndarray,
    Y0_post: np.ndarray,
) -> dict[str, float]:
    pre_gap = Y1_pre - Y0_pre @ w
    post_gap = Y1_post - Y0_post @ w
    return {
        "post_att": float(np.mean(post_gap)),
        "pre_rmspe": float(np.sqrt(np.mean(pre_gap**2))),
        "post_rmspe": float(np.sqrt(np.mean(post_gap**2))),
        "max_donor_weight": float(np.max(w)),
    }


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    piv = df.pivot(index="year", columns="region_id", values="gdp_index").sort_index()
    pre_mask = piv.index < 2015
    post_mask = piv.index >= 2015

    donor_cols = [c for c in piv.columns if c != 1]
    Y1_pre = piv.loc[pre_mask, 1].to_numpy(dtype=float)
    Y0_pre = piv.loc[pre_mask, donor_cols].to_numpy(dtype=float)
    Y1_post = piv.loc[post_mask, 1].to_numpy(dtype=float)
    Y0_post = piv.loc[post_mask, donor_cols].to_numpy(dtype=float)

    w_a = solve_slsqp(Y1_pre, Y0_pre)
    w_b = solve_fista_projected_grad(Y1_pre, Y0_pre)

    impl_a = evaluate_weights(w_a, Y1_pre, Y0_pre, Y1_post, Y0_post)
    impl_b = evaluate_weights(w_b, Y1_pre, Y0_pre, Y1_post, Y0_post)

    diffs = {}
    for k in ("post_att", "pre_rmspe", "post_rmspe"):
        abs_d = abs(impl_a[k] - impl_b[k])
        rel_d = abs_d / max(abs(impl_a[k]), 1e-12)
        diffs[k] = {"abs": abs_d, "rel": rel_d}
    weight_linf = float(np.max(np.abs(w_a - w_b)))
    diffs["weights_linf"] = {"abs": weight_linf, "rel": weight_linf}

    max_abs = max(diffs[k]["abs"] for k in ("post_att", "pre_rmspe", "post_rmspe"))
    max_rel = max(diffs[k]["rel"] for k in ("post_att", "pre_rmspe", "post_rmspe"))
    assert max_abs < 1e-8 and max_rel < 1e-8, f"Cross-validation failed: {diffs}"

    targets = [
        {
            "name": "post_att",
            "metric": "synthetic_control_post_att",
            "value": impl_a["post_att"],
            "se": None,
            "rel_tol": 0.02,
            "abs_tol": 0.20,
            "se_rel_tol": None,
            "se_abs_tol": None,
        },
        {
            "name": "pre_rmspe",
            "metric": "synthetic_control_pre_rmspe",
            "value": impl_a["pre_rmspe"],
            "se": None,
            "rel_tol": 0.05,
            "abs_tol": 0.05,
            "se_rel_tol": None,
            "se_abs_tol": None,
        },
    ]

    # Naive traps: equal-weight donor DID & equal-weight post difference
    naive_eq_did = float(
        (Y1_post.mean() - Y1_pre.mean()) - (Y0_post.mean(axis=1).mean() - Y0_pre.mean(axis=1).mean())
    )
    naive_eq_post_diff = float(np.mean(Y1_post - Y0_post.mean(axis=1)))

    t0 = targets[0]
    tol0 = max(t0["abs_tol"], t0["rel_tol"] * abs(t0["value"]))
    naive_traps = [
        {
            "label": "equal_weight_all_controls_did",
            "metric": "post_att",
            "naive_value": naive_eq_did,
            "exceeds_tolerance": bool(abs(naive_eq_did - t0["value"]) > tol0),
        },
        {
            "label": "equal_weight_all_controls_post_mean_diff",
            "metric": "post_att",
            "naive_value": naive_eq_post_diff,
            "exceeds_tolerance": bool(abs(naive_eq_post_diff - t0["value"]) > tol0),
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
            "nobs": int(len(df)),
            "nobs_tolerance": 0,
            "clusters": int(df["region_id"].nunique()),
        },
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": ["pre_treatment_fit_rmspe", "donor_weights_simplex"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "scipy.optimize.minimize(SLSQP) simplex-constrained pre-period MSPE",
            "impl_b": "independent FISTA Nesterov accelerated projected gradient onto probability simplex",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": CASE_ID,
        "dataset": {"path": str(DATA_PATH.relative_to(REPO_ROOT)), "sha256": sha256_file(DATA_PATH)},
        "donor_weights_a": {f"R{rid:02d}": round(float(val), 8) for rid, val in zip(donor_cols, w_a)},
        "donor_weights_b": {f"R{rid:02d}": round(float(val), 8) for rid, val in zip(donor_cols, w_b)},
        "impl_a": impl_a,
        "impl_b": impl_b,
        "diffs": diffs,
        "naive_traps": naive_traps,
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK max_abs={max_abs:.2e} max_rel={max_rel:.2e} att={impl_a['post_att']:.4f} naive_did={naive_eq_did:.4f}")


if __name__ == "__main__":
    main()
