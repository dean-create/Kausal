"""Build dual-implementation oracle for kb_b07_quantile_rlm_birthweight."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
from scipy.optimize import linprog
import statsmodels.api as sm

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, cross_diff, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_b07_quantile_rlm_birthweight"
ORACLE_DIR = Path(__file__).resolve().parent


def _lp_quantile(y: np.ndarray, X: np.ndarray, q: float = 0.5) -> np.ndarray:
    """Exact LAD / Quantile regression via scipy HiGHS linear programming."""
    n, k = X.shape
    # min q*sum(u) + (1-q)*sum(v) s.t. X*b + u - v = y, u>=0, v>=0, b free
    c = np.concatenate([np.zeros(k), np.full(n, q), np.full(n, 1.0 - q)])
    from scipy import sparse
    A_eq = sparse.hstack([sparse.csc_matrix(X), sparse.eye(n, format="csc"), -sparse.eye(n, format="csc")], format="csc")
    bounds = [(None, None)] * k + [(0.0, None)] * (2 * n)
    res = linprog(c, A_eq=A_eq, b_eq=y, bounds=bounds, method="highs")
    assert res.success, f"LP failed: {res.message}"
    return res.x[:k]


def _irls_huber(y: np.ndarray, X: np.ndarray, t: float = 1.345, tol: float = 1e-12, max_iter: int = 200) -> tuple[np.ndarray, np.ndarray]:
    """Explicit IRLS Huber M-estimator matching statsmodels.RLM(HuberT, M=MAD(center=0))."""
    n, k = X.shape
    beta, *_ = np.linalg.lstsq(X, y, rcond=None)
    for _ in range(max_iter):
        resid = y - X @ beta
        scale = float(np.median(np.abs(resid)) / 0.6744897501960817)
        u = resid / scale
        abs_u = np.abs(u)
        w = np.where(abs_u <= t, 1.0, t / abs_u)
        Xw = X * np.sqrt(w)[:, None]
        yw = y * np.sqrt(w)
        beta_new, *_ = np.linalg.lstsq(Xw, yw, rcond=None)
        if np.max(np.abs(beta_new - beta)) < tol:
            beta = beta_new
            break
        beta = beta_new
    resid = y - X @ beta
    scale = float(np.median(np.abs(resid)) / 0.6744897501960817)
    u = resid / scale
    psi = np.where(np.abs(u) <= t, u, t * np.sign(u))
    psi_deriv = np.where(np.abs(u) <= t, 1.0, 0.0)
    m_psi_d = float(np.mean(psi_deriv))
    kappa = 1.0 + (k / n) * float(np.var(psi_deriv)) / (m_psi_d ** 2)
    s2 = (kappa ** 2) * (float(np.sum(psi ** 2)) / (n - k)) / (m_psi_d ** 2) * (scale ** 2)
    cov = s2 * np.linalg.inv(X.T @ X)
    return beta, np.sqrt(np.diag(cov))


def main() -> None:
    df = load_readonly_table("datasets/public-classic/birthweight.csv").copy()
    df.columns = [c.strip() for c in df.columns]
    y_col = "bwght"
    x_cols = ["cigs", "lfaminc", "parity", "male", "white"]
    sub = df[[y_col, *x_cols]].dropna().copy()
    y = sub[y_col].to_numpy(dtype=float)
    X_raw = sub[x_cols].to_numpy(dtype=float)
    X = np.column_stack([np.ones(len(sub)), X_raw])

    # Quantile q50: sklearn.linear_model.QuantileRegressor vs explicit scipy HiGHS LP
    from sklearn.linear_model import QuantileRegressor
    q_sk = QuantileRegressor(quantile=0.5, alpha=0.0, solver="highs").fit(X_raw, y)
    q_a_cigs = float(q_sk.coef_[0])
    q_sm = sm.QuantReg(y, X).fit(q=0.5, max_iter=2000, p_tol=1e-10)
    q_b = _lp_quantile(y, X, q=0.5)
    # RLM Huber: statsmodels vs explicit IRLS
    r_a = sm.RLM(y, X, M=sm.robust.norms.HuberT(t=1.345)).fit(tol=1e-12, maxiter=200)
    r_b, r_se_b = _irls_huber(y, X, t=1.345)

    vals_a = {"q50_cigs": q_a_cigs, "rlm_cigs": float(r_a.params[1]), "rlm_se": float(r_a.bse[1])}
    vals_b = {"q50_cigs": float(q_b[1]), "rlm_cigs": float(r_b[1]), "rlm_se": float(r_se_b[1])}
    max_abs, max_rel = cross_diff(vals_a, vals_b)

    # Naive trap: OLS cigs coef
    ols = dual_ols_hc(sub, y_col, x_cols, cov_type="HC1")
    naive_ols_cigs = ols["coef"]["cigs"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(len(sub)), "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "cigs_q50",
                "metric": "coef",
                "value": vals_a["q50_cigs"],
                "se": float(q_sm.bse[1]),
                "rel_tol": 0.02,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.15,
                "se_abs_tol": 0.05,
            },
            {
                "name": "cigs_rlm_huber",
                "metric": "coef",
                "value": vals_a["rlm_cigs"],
                "se": vals_a["rlm_se"],
                "rel_tol": 0.01,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-2,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": ["quantile_q50_check", "huber_rlm_weights"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_instead_of_q50",
                "label": "用普通 OLS 替代中位数分位数回归",
                "metric": "coef",
                "target_name": "cigs_q50",
                "column_slot": None,
                "naive_value": naive_ols_cigs,
                "match_abs_tol": 0.02,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_ols_cigs - vals_a["q50_cigs"]) > max(1e-2, 0.02 * abs(vals_a["q50_cigs"]))),
            }
        ],
        "cross_validation": {
            "impl_a": "sklearn.QuantileRegressor+statsmodels.RLM(HuberT)",
            "impl_b": "scipy_highs_lp_q50+numpy_irls_huber",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": int(len(sub))})


if __name__ == "__main__":
    main()
