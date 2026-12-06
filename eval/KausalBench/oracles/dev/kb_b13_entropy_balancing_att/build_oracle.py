"""Build dual-implementation oracle for kb_b13_entropy_balancing_att."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
from scipy import optimize
import statsmodels.api as sm

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, cross_diff, write_oracle_pair

CASE_ID = "kb_b13_entropy_balancing_att"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/entropy_balancing.csv")
    covs = ["x1", "x2", "x3"]
    d = df["treat"].to_numpy(int)
    y = df["y"].to_numpy(float)
    X = df[covs].to_numpy(float)

    X1 = X[d == 1]
    X0 = X[d == 0]
    y1 = y[d == 1]
    y0 = y[d == 0]
    target = X1.mean(axis=0)
    C0 = X0 - target[None, :]  # centered control covariates; want sum(w * C0) = 0

    # Impl A: scipy BFGS on dual objective log(sum(exp(-C0 @ lam)))
    def dual_obj(lam: np.ndarray) -> float:
        z = -C0 @ lam
        m = np.max(z)
        return float(m + np.log(np.sum(np.exp(z - m))))

    def dual_grad(lam: np.ndarray) -> np.ndarray:
        z = -C0 @ lam
        z -= np.max(z)
        w = np.exp(z)
        w /= np.sum(w)
        return -(C0.T @ w)

    res_a = optimize.minimize(dual_obj, np.zeros(len(covs)), jac=dual_grad, method="BFGS", options={"gtol": 1e-12})
    z_a = -C0 @ res_a.x
    z_a -= np.max(z_a)
    w0_a = np.exp(z_a)
    w0_a /= np.sum(w0_a)
    att_a = float(y1.mean() - np.sum(w0_a * y0))

    # Impl B: Pure NumPy damped Newton-Raphson with exact Hessian
    lam = np.zeros(len(covs))
    for _ in range(100):
        z = -C0 @ lam
        z -= np.max(z)
        w = np.exp(z)
        w /= np.sum(w)
        g = -(C0.T @ w)
        if np.max(np.abs(g)) < 1e-13:
            break
        H = (C0 * w[:, None]).T @ C0 - np.outer(C0.T @ w, C0.T @ w)
        step = np.linalg.solve(H, g)
        lam = lam - step
    z_b = -C0 @ lam
    z_b -= np.max(z_b)
    w0_b = np.exp(z_b)
    w0_b /= np.sum(w0_b)
    att_b = float(y1.mean() - np.sum(w0_b * y0))

    # Weighted WLS HC1 SE (scaling control weights to sum to n1)
    n1 = int(np.sum(d == 1))
    w_all_a = np.where(d == 1, 1.0, 0.0)
    w_all_a[d == 0] = w0_a * n1
    wls_a = sm.WLS(y, np.column_stack([np.ones(len(df)), d]), weights=w_all_a).fit(cov_type="HC1")
    se_a = float(wls_a.bse[1])

    w_all_b = np.where(d == 1, 1.0, 0.0)
    w_all_b[d == 0] = w0_b * n1
    wls_b = sm.WLS(y, np.column_stack([np.ones(len(df)), d]), weights=w_all_b).fit(cov_type="HC1")
    se_b = float(wls_b.bse[1])

    max_abs, max_rel = cross_diff({"att": att_a, "se": se_a}, {"att": att_b, "se": se_b})

    # Naive trap: unweighted difference in means
    naive_diff = float(y1.mean() - y0.mean())

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(len(df)), "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "treat",
                "metric": "att",
                "value": att_a,
                "se": se_a,
                "rel_tol": 0.01,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.1,
                "se_abs_tol": 2e-2,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["moment_balance_table", "effective_sample_size"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "unweighted_diff_in_means",
                "label": "未做熵平衡加权直接计算处理组与对照组均值差",
                "metric": "att",
                "target_name": "treat",
                "column_slot": None,
                "naive_value": naive_diff,
                "match_abs_tol": 0.05,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_diff - att_a) > max(1e-2, 0.01 * abs(att_a))),
            }
        ],
        "cross_validation": {
            "impl_a": "scipy_bfgs_entropy_balancing",
            "impl_b": "numpy_newton_raphson_entropy_balancing",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": int(len(df)), "att": att_a})


if __name__ == "__main__":
    main()
