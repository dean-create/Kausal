"""Dual-implementation independent oracle builder for m03-quantile-rlm.

Specification:
  y ~ 1 + x + z1 + z2 on 10% heavy right-tail outlier sample (m03_outliers.csv):
    1) Median quantile regression (tau = 0.5, Hall-Sheather Epanechnikov robust SE)
    2) Huber M-estimation RLM (HuberT t = 1.345, MAD scale, H1 covariance)

Implementation A:
  - Quantile (tau=0.5): scipy.optimize.linprog(method="highs-ds") + explicit Hall-Sheather SE
  - Huber RLM: statsmodels.api.RLM(..., M=HuberT(t=1.345)).fit(scale_est="mad")

Implementation B:
  - Quantile (tau=0.5): sklearn.linear_model.QuantileRegressor(solver="highs-ipm") + independent SE
  - Huber RLM: hand-coded NumPy/SciPy IRLS with HuberT(t=1.345), MAD scale, H1 SE

Also records statsmodels.QuantReg IRLS comparison in provenance.json.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import scipy
from scipy import sparse, stats
from scipy.optimize import linprog
import sklearn
from sklearn.linear_model import QuantileRegressor
import statsmodels
import statsmodels.api as sm

REPO_ROOT = Path(__file__).resolve().parents[3]
DATA_PATH = REPO_ROOT / "eval/datasets/public-synth/core_linear/m03_outliers.csv"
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


def hall_sheather_epa_robust_se(y: np.ndarray, X: np.ndarray, beta: np.ndarray, q: float = 0.5) -> np.ndarray:
    """Hall-Sheather (1988) Epanechnikov kernel robust SE matching Greene / statsmodels."""
    n = len(y)
    e = y - X @ beta
    alpha = 0.05
    z = stats.norm.ppf(q)
    num = 1.5 * stats.norm.pdf(z) ** 2
    den = 2.0 * z**2 + 1.0
    h_bw = n ** (-1.0 / 3.0) * stats.norm.ppf(1.0 - alpha / 2.0) ** (2.0 / 3.0) * (num / den) ** (1.0 / 3.0)
    iqre = float(np.percentile(e, 75) - np.percentile(e, 25))
    h = min(float(np.std(y)), iqre / 1.34) * (stats.norm.ppf(q + h_bw) - stats.norm.ppf(q - h_bw))
    u = e / h
    kern = np.where(np.abs(u) <= 1.0, 0.75 * (1.0 - u**2), 0.0)
    fhat0 = float(np.sum(kern) / (n * h))
    d = np.where(e > 0.0, (q / fhat0) ** 2, ((1.0 - q) / fhat0) ** 2)
    xtxi = np.linalg.inv(X.T @ X)
    vcov = xtxi @ ((X * d[:, None]).T @ X) @ xtxi
    return np.sqrt(np.diag(vcov))


def solve_lad_linprog(y: np.ndarray, X: np.ndarray, q: float = 0.5) -> np.ndarray:
    n, k = X.shape
    c = np.concatenate([np.zeros(k), np.full(n, q), np.full(n, 1.0 - q)])
    a_eq = sparse.hstack(
        [sparse.csc_matrix(X), sparse.eye(n, format="csc"), -sparse.eye(n, format="csc")],
        format="csc",
    )
    bounds = [(None, None)] * k + [(0.0, None)] * (2 * n)
    res = linprog(c, A_eq=a_eq, b_eq=y, bounds=bounds, method="highs-ds")
    if not res.success:
        raise RuntimeError(f"LP failed: {res.message}")
    return np.asarray(res.x[:k], dtype=float)


def solve_huber_irls(y: np.ndarray, X: np.ndarray, t: float = 1.345) -> tuple[np.ndarray, np.ndarray, float]:
    """Hand-coded Huber M-estimator via IRLS with MAD(center=0) scale and H1 covariance."""
    n, k = X.shape
    c_mad = float(stats.norm.ppf(0.75))
    beta = np.linalg.lstsq(X, y, rcond=None)[0]
    scale = 1.0
    for _ in range(500):
        r = y - X @ beta
        scale = float(np.median(np.abs(r)) / c_mad)
        u = np.abs(r) / scale
        w = np.where(u <= t, 1.0, t / u)
        beta_new = np.linalg.solve((X * w[:, None]).T @ X, (X * w[:, None]).T @ y)
        if float(np.max(np.abs(beta_new - beta))) < 1e-14:
            beta = beta_new
            break
        beta = beta_new

    # statsmodels H1 covariance formula for HuberT
    r = y - X @ beta
    scale = float(np.median(np.abs(r)) / c_mad)
    z = r / scale
    psi = np.clip(z, -t, t)
    psi_deriv = np.where(np.abs(z) <= t, 1.0, 0.0)
    m_psi_d = float(np.mean(psi_deriv))
    # Huber (1981) finite-sample H1 variance factor:
    # K = 1 + (p/n) * Var(psi') / (E[psi'])^2, cov = K^2 * (1/(n-p) * sum(psi^2) / (E[psi'])^2) * scale^2 * (X'X)^-1
    var_psid = float(np.var(psi_deriv))
    k_factor = 1.0 + (k / n) * var_psid / (m_psi_d**2)
    scalar_var = (k_factor**2) * (float(np.sum(psi**2)) / (n - k)) / (m_psi_d**2) * (scale**2)
    vcov = scalar_var * np.linalg.inv(X.T @ X)
    se = np.sqrt(np.diag(vcov))
    return beta, se, scale


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    cols = ["y", "x", "z1", "z2"]
    used = df.loc[:, cols].dropna().copy()
    nobs = int(len(used))

    y = used["y"].to_numpy(dtype=float)
    X_raw = used[["x", "z1", "z2"]].to_numpy(dtype=float)
    X = np.column_stack([np.ones(nobs), X_raw])
    names = ["const", "x", "z1", "z2"]

    # --- Median Quantile Regression (tau=0.5) ---
    # Implementation A: SciPy HiGHS dual simplex LP
    qr_beta_a = solve_lad_linprog(y, X, q=0.5)
    qr_se_a = hall_sheather_epa_robust_se(y, X, qr_beta_a, q=0.5)

    # Implementation B: scikit-learn QuantileRegressor (HiGHS interior-point)
    sk_qr = QuantileRegressor(quantile=0.5, alpha=0.0, fit_intercept=True, solver="highs-ipm")
    sk_qr.fit(X_raw, y)
    qr_beta_b = np.concatenate([[float(sk_qr.intercept_)], np.asarray(sk_qr.coef_, dtype=float)])
    qr_se_b = hall_sheather_epa_robust_se(y, X, qr_beta_b, q=0.5)

    # Auxiliary reference: statsmodels.QuantReg (IRLS with 1e-6 residual floor)
    sm_qr = sm.QuantReg(y, X).fit(q=0.5, p_tol=1e-12, max_iter=5000)

    # --- Huber RLM (t=1.345) ---
    # Implementation A: statsmodels RLM
    sm_rlm = sm.RLM(y, X, M=sm.robust.norms.HuberT(t=1.345)).fit(tol=1e-13, maxiter=500, scale_est="mad")
    rlm_beta_a = np.asarray(sm_rlm.params, dtype=float)
    rlm_se_a = np.asarray(sm_rlm.bse, dtype=float)

    # Implementation B: hand-coded NumPy/SciPy IRLS
    rlm_beta_b, rlm_se_b, rlm_scale_b = solve_huber_irls(y, X, t=1.345)

    pairs = (
        [(float(a), float(b)) for a, b in zip(qr_beta_a, qr_beta_b)]
        + [(float(a), float(b)) for a, b in zip(qr_se_a, qr_se_b)]
        + [(float(a), float(b)) for a, b in zip(rlm_beta_a, rlm_beta_b)]
        + [(float(a), float(b)) for a, b in zip(rlm_se_a, rlm_se_b)]
    )
    max_abs, max_rel = compute_diffs(pairs)
    assert max_rel < 1e-8 or max_abs < 1e-8, f"Cross-validation failed: abs={max_abs}, rel={max_rel}"

    # Naive trap: OLS severely pulled by 10% right-tail leverage outliers
    naive_ols = sm.OLS(y, X).fit(cov_type="HC1")
    naive_ols_x = float(naive_ols.params[1])
    qr_x = float(qr_beta_a[1])
    rlm_x = float(rlm_beta_a[1])
    qr_tol = max(0.02, 0.015 * abs(qr_x))
    rlm_tol = max(0.02, 0.015 * abs(rlm_x))
    trap_qr = abs(naive_ols_x - qr_x) > qr_tol
    trap_rlm = abs(naive_ols_x - rlm_x) > rlm_tol
    assert trap_qr and trap_rlm

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m03-quantile-rlm",
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": [
            {
                "name": "quantreg_q50_x",
                "metric": "coef",
                "value": qr_x,
                "se": float(qr_se_a[1]),
                "rel_tol": 0.015,
                "abs_tol": 0.02,
                "se_rel_tol": 0.15,
                "se_abs_tol": 0.03,
            },
            {
                "name": "rlm_huber_x",
                "metric": "coef",
                "value": rlm_x,
                "se": float(rlm_se_a[1]),
                "rel_tol": 0.015,
                "abs_tol": 0.02,
                "se_rel_tol": 0.10,
                "se_abs_tol": 0.02,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "naive_ols_pulled_by_outliers_vs_quantreg",
                "metric": "quantreg_q50_x.coef",
                "naive_value": naive_ols_x,
                "exceeds_tolerance": bool(trap_qr),
            },
            {
                "label": "naive_ols_pulled_by_outliers_vs_rlm",
                "metric": "rlm_huber_x.coef",
                "naive_value": naive_ols_x,
                "exceeds_tolerance": bool(trap_rlm),
            },
        ],
        "cross_validation": {
            "impl_a": f"scipy.optimize.linprog(highs-ds)=={scipy.__version__} + statsmodels.RLM=={statsmodels.__version__}",
            "impl_b": f"sklearn.QuantileRegressor(highs-ipm)=={sklearn.__version__} + numpy_irls=={np.__version__}",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": "m03-quantile-rlm",
        "dataset": {
            "path": "eval/datasets/public-synth/core_linear/m03_outliers.csv",
            "sha256": sha256_file(DATA_PATH),
            "nobs": nobs,
        },
        "specification": "y ~ 1 + x + z1 + z2; median QuantReg (tau=0.5) & Huber RLM (t=1.345, MAD scale)",
        "impl_a": {
            "quantreg_coef": dict(zip(names, qr_beta_a.tolist())),
            "quantreg_se": dict(zip(names, qr_se_a.tolist())),
            "rlm_coef": dict(zip(names, rlm_beta_a.tolist())),
            "rlm_se": dict(zip(names, rlm_se_a.tolist())),
            "rlm_scale": float(sm_rlm.scale),
        },
        "impl_b": {
            "quantreg_coef": dict(zip(names, qr_beta_b.tolist())),
            "quantreg_se": dict(zip(names, qr_se_b.tolist())),
            "rlm_coef": dict(zip(names, rlm_beta_b.tolist())),
            "rlm_se": dict(zip(names, rlm_se_b.tolist())),
            "rlm_scale": float(rlm_scale_b),
        },
        "aux_statsmodels_quantreg_ref": {
            "coef_x": float(sm_qr.params[1]),
            "se_x": float(sm_qr.bse[1]),
            "abs_diff_vs_lp": float(abs(sm_qr.params[1] - qr_x)),
        },
        "cross_validation": oracle["cross_validation"],
        "naive_traps": oracle["naive_traps"],
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"m03-quantile-rlm OK: max_abs={max_abs:.3e}, max_rel={max_rel:.3e}, traps={[t['exceeds_tolerance'] for t in oracle['naive_traps']]}")


if __name__ == "__main__":
    main()
