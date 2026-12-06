from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
from scipy import optimize
from statsmodels.miscmodels.ordinal_model import OrderedModel

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_b25_ordered_logit_anes96"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/anes96.csv").copy()
    x_cols = ["selfLR", "income", "age", "educ"]
    sub = df[["PID", *x_cols]].dropna().reset_index(drop=True)
    y = sub["PID"].to_numpy(dtype=int)
    X = sub[x_cols].to_numpy(dtype=float)
    n, k = X.shape
    n_cats = int(y.max() - y.min() + 1)
    y0 = y - int(y.min())

    # Impl A: statsmodels OrderedModel(distr='logit')
    mod_a = OrderedModel(sub["PID"], sub[x_cols], distr="logit")
    fit_a = mod_a.fit(method="bfgs", disp=False, maxiter=500, gtol=1e-11)
    selflr_a = float(fit_a.params["selfLR"])
    selflr_se_a = float(fit_a.bse["selfLR"])
    inc_a = float(fit_a.params["income"])
    inc_se_a = float(fit_a.bse["income"])
    cut0_a = float(fit_a.params.iloc[k])

    # Impl B: Independent scipy L-BFGS-B Ordered Logit NLL with analytic gradient
    def sigmoid(z: np.ndarray) -> np.ndarray:
        return 1.0 / (1.0 + np.exp(-np.clip(z, -35.0, 35.0)))

    def unpack_cuts(raw_c: np.ndarray) -> np.ndarray:
        cuts = np.empty(n_cats - 1, dtype=float)
        cuts[0] = raw_c[0]
        if n_cats > 2:
            cuts[1:] = raw_c[0] + np.cumsum(np.exp(raw_c[1:]))
        return cuts

    def nll_and_grad(theta: np.ndarray) -> tuple[float, np.ndarray]:
        beta = theta[:k]
        raw_c = theta[k:]
        cuts = unpack_cuts(raw_c)
        eta = X @ beta
        F = np.empty((n, n_cats + 1), dtype=float)
        f = np.empty((n, n_cats + 1), dtype=float)
        F[:, 0] = 0.0
        f[:, 0] = 0.0
        F[:, n_cats] = 1.0
        f[:, n_cats] = 0.0
        for m in range(n_cats - 1):
            s = sigmoid(cuts[m] - eta)
            F[:, m + 1] = s
            f[:, m + 1] = s * (1.0 - s)
        idx = np.arange(n)
        p = np.clip(F[idx, y0 + 1] - F[idx, y0], 1e-15, 1.0)
        val = float(-np.sum(np.log(p)))

        f_hi = f[idx, y0 + 1]
        f_lo = f[idx, y0]
        # d(-log p)/d(eta) = (f_hi - f_lo) / p
        g_beta = X.T @ ((f_hi - f_lo) / p)
        g_cuts = np.zeros(n_cats - 1, dtype=float)
        for m in range(n_cats - 1):
            # cut m appears as upper bound for y0 == m and lower bound for y0 == m + 1
            mask_hi = y0 == m
            mask_lo = y0 == (m + 1)
            g_cuts[m] = -np.sum(f[mask_hi, m + 1] / p[mask_hi]) + np.sum(f[mask_lo, m + 1] / p[mask_lo])
        # Chain rule to raw_c: d cuts[j] / d raw_c[0] = 1; d cuts[j] / d raw_c[r] = exp(raw_c[r]) for j >= r
        g_raw = np.zeros(n_cats - 1, dtype=float)
        g_raw[0] = np.sum(g_cuts)
        for r in range(1, n_cats - 1):
            g_raw[r] = np.exp(raw_c[r]) * np.sum(g_cuts[r:])
        return val, np.concatenate([g_beta, g_raw])

    init = np.zeros(k + n_cats - 1, dtype=float)
    opt = optimize.minimize(nll_and_grad, init, jac=True, method="BFGS", options={"gtol": 1e-11, "maxiter": 500})
    beta_b = opt.x[:k]
    cuts_b = unpack_cuts(opt.x[k:])

    max_abs, max_rel = cross_diff(
        {"selfLR": selflr_a, "income": inc_a, "cut0": cut0_a},
        {"selfLR": float(beta_b[0]), "income": float(beta_b[1]), "cut0": float(cuts_b[0])},
    )

    # Naive trap: cardinal linear OLS on 0..6 PID
    naive_ols = dual_ols_hc(sub, "PID", x_cols, cov_type="HC1")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "selfLR",
                "metric": "coef",
                "value": selflr_a,
                "se": selflr_se_a,
                "rel_tol": 1e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 5e-3,
            },
            {
                "name": "income",
                "metric": "coef",
                "value": inc_a,
                "se": inc_se_a,
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 5e-2,
                "se_abs_tol": 2e-3,
            },
            {
                "name": "cut_0_1",
                "metric": "cutpoint",
                "value": cut0_a,
                "se": None,
                "rel_tol": 1e-2,
                "abs_tol": 5e-3,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "anes96_sample", "nobs": int(n), "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["ordered_thresholds_monotonic"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "linear_ols_on_ordinal_pid",
                "label": "将有序 7 分类 PID 当作连续基数变量直接跑 OLS",
                "metric": "coef",
                "target_name": "selfLR",
                "column_slot": None,
                "naive_value": float(naive_ols["coef"]["selfLR"]),
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(naive_ols["coef"]["selfLR"] - selflr_a) > max(2e-3, 1e-2 * abs(selflr_a))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.OrderedModel(logit)",
            "impl_b": "scipy_bfgs_ordered_logit_nll",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
