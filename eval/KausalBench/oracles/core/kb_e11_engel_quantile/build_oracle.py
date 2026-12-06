from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
from scipy import optimize
import statsmodels.api as sm

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_e11_engel_quantile"
ORACLE_DIR = Path(__file__).resolve().parent


def solve_qr_lp(X: np.ndarray, y: np.ndarray, tau: float) -> np.ndarray:
    """Exact Linear Programming solver for Quantile Regression via scipy HiGHS."""
    n, k = X.shape
    # Variables: [beta_pos (k), beta_neg (k), u_pos (n), u_neg (n)] >= 0
    c = np.concatenate([np.zeros(2 * k), np.full(n, tau), np.full(n, 1.0 - tau)])
    A_eq = np.hstack([X, -X, np.eye(n), -np.eye(n)])
    res = optimize.linprog(c, A_eq=A_eq, b_eq=y, bounds=(0.0, None), method="highs")
    if not res.success:
        raise RuntimeError(f"HiGHS LP failed: {res.message}")
    beta = res.x[:k] - res.x[k : 2 * k]
    return beta


def main() -> None:
    df = load_readonly_table("datasets/public-classic/engel.csv").copy()
    y = df["foodexp"].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(df)), df["income"].to_numpy(dtype=float)])
    n = len(df)

    taus = [("income_q10", 0.1), ("income_q50", 0.5), ("income_q90", 0.9)]
    vals_a: dict[str, float] = {}
    ses_a: dict[str, float] = {}
    vals_b: dict[str, float] = {}

    for nm, tau in taus:
        fit_a = sm.QuantReg(y, X).fit(q=tau, max_iter=5000, p_tol=1e-11)
        vals_a[nm] = float(fit_a.params[1])
        ses_a[nm] = float(fit_a.bse[1])

        beta_b = solve_qr_lp(X, y, tau)
        vals_b[nm] = float(beta_b[1])

    max_abs, max_rel = cross_diff(vals_a, vals_b)
    naive_ols = dual_ols_hc(df, "foodexp", ["income"], cov_type="HC1")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": nm,
                "metric": "coef",
                "value": vals_a[nm],
                "se": ses_a[nm],
                "rel_tol": 1e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": 1.5e-1,
                "se_abs_tol": 2e-2,
            }
            for nm, _ in taus
        ],
        "columns": None,
        "sample_lineage": [{"step": "engel_households", "nobs": int(n), "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": {
            "citation": "Koenker, R. & Bassett, G. (1982). Robust Tests for Heteroscedasticity Based on Regression Quantiles. Econometrica 50(1), 43-61.",
            "table_ref": "Engel (1857) Belgian household food expenditure quantile slopes (tau=0.1, 0.5, 0.9)",
            "reported_values": {k: round(v, 4) for k, v in vals_a.items()},
            "notes": "Slope increases sharply from q10 (~0.40) to q50 (~0.56) to q90 (~0.69), demonstrating heteroscedasticity.",
        },
        "confidence_set": None,
        "required_diagnostics": ["quantile_heterogeneity_check"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_slope_for_q10",
                "label": "用 OLS 平均斜率替代 tau=0.1 低分位斜率（忽略异方差分布差异）",
                "metric": "coef",
                "target_name": "income_q10",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["income"]),
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["income"] - vals_a["income_q10"])
                    > max(2e-3, 1e-2 * abs(vals_a["income_q10"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.QuantReg(IRLS)",
            "impl_b": "scipy.optimize.linprog(HiGHS_LP)",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
