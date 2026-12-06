"""Build dual-implementation oracle for kb_b11_weak_iv_ar_bounded."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
from scipy import optimize, stats

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, cross_diff, dual_iv_2sls, write_oracle_pair

CASE_ID = "kb_b11_weak_iv_ar_bounded"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/weak_iv_bounded.csv")
    y = df["y"].to_numpy(float)
    x = df["x"].to_numpy(float)
    z = df["z"].to_numpy(float)
    W = np.column_stack([np.ones(len(df)), df["w"].to_numpy(float)])
    n = len(df)
    df_denom = n - W.shape[1] - 1  # n - k_W - 1
    f_crit = float(stats.f.ppf(0.95, 1, df_denom))

    # Partial out exogenous W (FWL)
    Qw, _ = np.linalg.qr(W, mode="reduced")
    yt = y - Qw @ (Qw.T @ y)
    xt = x - Qw @ (Qw.T @ x)
    zt = z - Qw @ (Qw.T @ z)
    zz = float(zt @ zt)

    # Impl A: Closed-form quadratic inversion of AR F(b) = df_denom * ((zt' (yt - b xt))^2 / zz) / (SSR_full(b)) <= f_crit
    # Let u(b) = yt - b*xt, p(b) = (zt' u(b))^2 / zz, s(b) = u(b)' u(b).
    # F(b) <= c  <=>  (df_denom + c) * p(b) - c * s(b) <= 0
    # Expand as A b^2 + B b + C <= 0
    zy = float(zt @ yt)
    zx = float(zt @ xt)
    yy = float(yt @ yt)
    yx = float(yt @ xt)
    xx = float(xt @ xt)

    A = (df_denom + f_crit) * (zx ** 2 / zz) - f_crit * xx
    B = -2.0 * (df_denom + f_crit) * (zy * zx / zz) + 2.0 * f_crit * yx
    C = (df_denom + f_crit) * (zy ** 2 / zz) - f_crit * yy
    disc = B ** 2 - 4.0 * A * C
    assert A > 0 and disc > 0, f"Expected bounded AR interval, got A={A}, disc={disc}"
    lo_a = float((-B - np.sqrt(disc)) / (2.0 * A))
    hi_a = float((-B + np.sqrt(disc)) / (2.0 * A))

    # Impl B: Direct numerical root finding of AR F-statistic(b) - f_crit = 0 via scipy.optimize.brentq
    Z_full = np.column_stack([W, z])
    Qz_full, _ = np.linalg.qr(Z_full, mode="reduced")

    def ar_f_minus_crit(b: float) -> float:
        u = y - b * x
        ssr_r = float(np.sum((u - Qw @ (Qw.T @ u)) ** 2))
        ssr_u = float(np.sum((u - Qz_full @ (Qz_full.T @ u)) ** 2))
        f_stat = ((ssr_r - ssr_u) / 1.0) / (ssr_u / df_denom)
        return f_stat - f_crit

    b_iv = float(zy / zx)
    lo_b = float(optimize.brentq(ar_f_minus_crit, b_iv - 50.0, b_iv, xtol=1e-13, rtol=1e-13))
    hi_b = float(optimize.brentq(ar_f_minus_crit, b_iv, b_iv + 50.0, xtol=1e-13, rtol=1e-13))

    max_abs, max_rel = cross_diff({"lo": lo_a, "hi": hi_a}, {"lo": lo_b, "hi": hi_b})

    # Naive trap: standard 2SLS Wald CI (too narrow under weak IV)
    iv_res = dual_iv_2sls(df, "y", "x", ["z"], ["w"])
    wald_lo = iv_res["coef"]["x"] - 1.959963984540054 * iv_res["se"]["x"]
    wald_hi = iv_res["coef"]["x"] + 1.959963984540054 * iv_res["se"]["x"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "confidence_set",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 0, "clusters": None},
        "targets": [],
        "auxiliary_stats": [
            {"name": "first_stage_f", "value": iv_res["first_stage_f"], "abs_tol": 0.2, "rel_tol": 0.05},
            {"name": "iv_2sls_coef", "value": iv_res["coef"]["x"], "abs_tol": 0.01, "rel_tol": 0.02},
        ],
        "confidence_set": {
            "shape": "bounded",
            "intervals": [{"lower": lo_a, "upper": hi_a, "lowerClosed": True, "upperClosed": True}],
            "abs_tol": 0.05,
        },
        "required_diagnostics": ["first_stage_f", "anderson_rubin_ci"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "wald_2sls_ci_under_weak_iv",
                "label": "弱工具变量下误用常规 2SLS Wald 置信区间替代 Anderson-Rubin 置信集",
                "metric": "confidence_set",
                "target_name": None,
                "column_slot": None,
                "naive_value": [wald_lo, wald_hi],
                "match_abs_tol": 0.05,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(max(abs(wald_lo - lo_a), abs(wald_hi - hi_a)) > 0.05),
            }
        ],
        "cross_validation": {
            "impl_a": "analytic_quadratic_ar_inversion",
            "impl_b": "scipy_brentq_ar_f_root",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(
        ORACLE_DIR,
        oracle,
        {"case_id": CASE_ID, "nobs": int(n), "ar_ci": [lo_a, hi_a], "first_stage_f": iv_res["first_stage_f"]},
    )


if __name__ == "__main__":
    main()
