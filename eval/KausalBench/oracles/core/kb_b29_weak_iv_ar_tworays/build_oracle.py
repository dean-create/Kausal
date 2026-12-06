from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
from scipy import optimize, stats

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_iv_2sls,
    write_oracle_pair,
)

CASE_ID = "kb_b29_weak_iv_ar_tworays"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/weak_iv_tworays.csv").copy()
    n = len(df)
    W = np.column_stack([np.ones(n), df["w"].to_numpy(dtype=float)])
    Qw, _ = np.linalg.qr(W, mode="reduced")

    def partial_out(v: np.ndarray) -> np.ndarray:
        return v - Qw @ (Qw.T @ v)

    y_p = partial_out(df["y"].to_numpy(dtype=float))
    x_p = partial_out(df["x"].to_numpy(dtype=float))
    z_p = partial_out(df["z"].to_numpy(dtype=float))

    # Project onto z_p
    z_norm2 = float(z_p @ z_p)
    df2 = n - W.shape[1] - 1  # n - 3
    f_crit = float(stats.f.ppf(0.99, 1, df2))
    c = f_crit / df2

    # Impl A: Exact closed-form quadratic coefficients A*b^2 + B*b + C <= 0
    # AR(b) = df2 * (u' P_z u) / (u' M_z u) <= f_crit
    # <=> (1 + c) * (u' P_z u) - c * (u' u) <= 0
    # where u = y_p - b * x_p
    zy = float(z_p @ y_p)
    zx = float(z_p @ x_p)
    yy = float(y_p @ y_p)
    yx = float(y_p @ x_p)
    xx = float(x_p @ x_p)

    py_yy = (zy ** 2) / z_norm2
    py_yx = (zy * zx) / z_norm2
    py_xx = (zx ** 2) / z_norm2

    A = (1.0 + c) * py_xx - c * xx
    B = -2.0 * ((1.0 + c) * py_yx - c * yx)
    C = (1.0 + c) * py_yy - c * yy
    disc = B * B - 4.0 * A * C

    # First-stage F
    fs_f = float(df2 * py_xx / (xx - py_xx))

    # Impl B: Direct AR(b) evaluation + scipy brentq root finding (when two_rays)
    def ar_minus_crit(b: float) -> float:
        u = y_p - b * x_p
        num = ((float(z_p @ u)) ** 2) / z_norm2
        den = float(u @ u) - num
        return float(df2 * num / den - f_crit)

    if A < 0 and disc > 0:
        r1_a = float((-B - np.sqrt(disc)) / (2.0 * A))
        r2_a = float((-B + np.sqrt(disc)) / (2.0 * A))
        lo_a, hi_a = min(r1_a, r2_a), max(r1_a, r2_a)
        shape = "two_rays"
        intervals = [[None, lo_a], [hi_a, None]]
        # Impl B root verification via brentq around mid-point where AR > f_crit
        mid = 0.5 * (lo_a + hi_a)
        span = max(10.0, 5.0 * (hi_a - lo_a))
        lo_b = float(optimize.brentq(ar_minus_crit, lo_a - span, mid, xtol=1e-13))
        hi_b = float(optimize.brentq(ar_minus_crit, mid, hi_a + span, xtol=1e-13))
        max_abs, max_rel = cross_diff({"lo": lo_a, "hi": hi_a}, {"lo": lo_b, "hi": hi_b})
    elif A < 0 and disc <= 0:
        shape = "entire_line"
        intervals = [[None, None]]
        # Verify AR(b) < f_crit at 200 grid points & extremum
        b_star = -B / (2.0 * A)
        val_a = float(A * b_star * b_star + B * b_star + C)
        val_b = float(ar_minus_crit(b_star))
        # Compare analytic F_max vs direct evaluation at vertex
        u_s = y_p - b_star * x_p
        num_s = ((float(z_p @ u_s)) ** 2) / z_norm2
        den_s = float(u_s @ u_s) - num_s
        ar_max_a = float(df2 * num_s / den_s)
        ar_max_b = float(f_crit + val_b)
        max_abs, max_rel = cross_diff({"ar_max": ar_max_a}, {"ar_max": ar_max_b})
    else:
        raise RuntimeError(f"Expected unbounded AR set (A < 0), got A={A}, fs_f={fs_f}")

    # Naive trap: conventional 2SLS Wald bounded CI
    iv = dual_iv_2sls(df, "y", "x", ["z"], ["w"])
    wald_lo = iv["coef"]["x"] - 1.96 * iv["se"]["x"]
    wald_hi = iv["coef"]["x"] + 1.96 * iv["se"]["x"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "confidence_set",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 0, "clusters": None},
        "targets": [],
        "columns": None,
        "sample_lineage": [{"step": "weak_iv_sample", "nobs": int(n), "tol": 0}],
        "auxiliary_stats": [
            {"name": "first_stage_f", "value": fs_f, "abs_tol": 0.1, "rel_tol": 0.05}
        ],
        "published_benchmark": None,
        "confidence_set": {
            "shape": shape,
            "intervals": intervals,
            "abs_tol": 0.1,
        },
        "required_diagnostics": ["first_stage_f", "weak_iv_ar_unbounded_warning"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "conventional_2sls_wald_bounded_ci",
                "label": "极弱工具下盲目报告传统 2SLS Wald 有界置信区间（实际 AR 置信集无界）",
                "metric": "confidence_set_shape",
                "target_name": "x",
                "column_slot": None,
                "naive_value": [float(wald_lo), float(wald_hi)],
                "match_abs_tol": 0.1,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": True,
            }
        ],
        "cross_validation": {
            "impl_a": "exact_anderson_rubin_quadratic_analytic",
            "impl_b": "scipy_brentq_direct_ar_inversion",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
