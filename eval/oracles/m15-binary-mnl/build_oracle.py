"""Independent dual-implementation oracle builder for m15-binary-mnl (Spector Logit/Probit + Modechoice MNL)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import statsmodels.api as sm
from scipy.optimize import minimize
from scipy.special import expit, log_ndtr, logsumexp
from scipy.stats import norm

CASE_ID = "m15-binary-mnl"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
SPECTOR_PATH = REPO_ROOT / "eval/datasets/public-classic/spector.csv"
MODECHOICE_PATH = REPO_ROOT / "eval/datasets/public-classic/modechoice.csv"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_impl_a_statsmodels(sp: pd.DataFrame, mc_chosen: pd.DataFrame) -> dict[str, float]:
    X_sp = sm.add_constant(sp[["GPA", "TUCE", "PSI"]].astype(float))
    y_sp = sp["GRADE"].astype(float)

    logit_res = sm.Logit(y_sp, X_sp).fit(disp=False, method="newton", maxiter=200)
    logit_mfx = logit_res.get_margeff(at="overall", method="dydx")
    mfx_l = dict(zip(["GPA", "TUCE", "PSI"], logit_mfx.margeff))
    mfx_l_se = dict(zip(["GPA", "TUCE", "PSI"], logit_mfx.margeff_se))

    probit_res = sm.Probit(y_sp, X_sp).fit(disp=False, method="newton", maxiter=200)
    probit_mfx = probit_res.get_margeff(at="overall", method="dydx")
    mfx_p = dict(zip(["GPA", "TUCE", "PSI"], probit_mfx.margeff))
    mfx_p_se = dict(zip(["GPA", "TUCE", "PSI"], probit_mfx.margeff_se))

    X_mc = sm.add_constant(mc_chosen[["hinc", "psize"]].astype(float))
    # mode in {1, 2, 3, 4}; statsmodels uses lowest category (1=Air) as reference
    y_mc = mc_chosen["mode"].astype(int)
    mnl_res = sm.MNLogit(y_mc, X_mc).fit(disp=False, method="newton", maxiter=200)
    # In statsmodels MNLogit, columns 0, 1, 2 correspond to modes 2, 3, 4 vs base 1
    b_hinc_m4 = float(mnl_res.params.loc["hinc", 2])
    se_hinc_m4 = float(mnl_res.bse.loc["hinc", 2])
    rrr_hinc_m4 = float(np.exp(b_hinc_m4))
    rrr_se_hinc_m4 = rrr_hinc_m4 * se_hinc_m4

    b_hinc_m2 = float(mnl_res.params.loc["hinc", 0])
    se_hinc_m2 = float(mnl_res.bse.loc["hinc", 0])
    rrr_hinc_m2 = float(np.exp(b_hinc_m2))
    rrr_se_hinc_m2 = rrr_hinc_m2 * se_hinc_m2

    return {
        "logit_coef_psi": float(logit_res.params["PSI"]),
        "logit_coef_psi_se": float(logit_res.bse["PSI"]),
        "logit_ame_gpa": float(mfx_l["GPA"]),
        "logit_ame_gpa_se": float(mfx_l_se["GPA"]),
        "probit_coef_psi": float(probit_res.params["PSI"]),
        "probit_coef_psi_se": float(probit_res.bse["PSI"]),
        "probit_ame_gpa": float(mfx_p["GPA"]),
        "probit_ame_gpa_se": float(mfx_p_se["GPA"]),
        "mnl_rrr_hinc_mode4_vs_1": rrr_hinc_m4,
        "mnl_rrr_hinc_mode4_vs_1_se": rrr_se_hinc_m4,
        "mnl_rrr_hinc_mode2_vs_1": rrr_hinc_m2,
        "mnl_rrr_hinc_mode2_vs_1_se": rrr_se_hinc_m2,
    }


def _fit_binary_mle_scipy(X: np.ndarray, y: np.ndarray, link: str) -> tuple[np.ndarray, np.ndarray]:
    if link == "logit":
        def nll(b: np.ndarray) -> float:
            eta = X @ b
            return float(np.logaddexp(0.0, eta).sum() - y @ eta)

        def grad(b: np.ndarray) -> np.ndarray:
            return X.T @ (expit(X @ b) - y)

        def hess(b: np.ndarray) -> np.ndarray:
            p = expit(X @ b)
            w = p * (1.0 - p)
            return X.T @ (w[:, None] * X)
    elif link == "probit":
        def nll(b: np.ndarray) -> float:
            eta = X @ b
            return float(-(y * log_ndtr(eta) + (1.0 - y) * log_ndtr(-eta)).sum())

        def grad(b: np.ndarray) -> np.ndarray:
            eta = X @ b
            p = np.clip(norm.cdf(eta), 1e-15, 1.0 - 1e-15)
            pdf = norm.pdf(eta)
            score_i = y * (pdf / p) - (1.0 - y) * (pdf / (1.0 - p))
            return -(X.T @ score_i)

        def hess(b: np.ndarray) -> np.ndarray:
            eta = X @ b
            p = np.clip(norm.cdf(eta), 1e-15, 1.0 - 1e-15)
            pdf = norm.pdf(eta)
            r1 = pdf / p
            r0 = pdf / (1.0 - p)
            w = y * r1 * (eta + r1) + (1.0 - y) * r0 * (r0 - eta)
            return X.T @ (w[:, None] * X)
    else:
        raise ValueError(link)

    fit = minimize(nll, np.zeros(X.shape[1]), jac=grad, hess=hess, method="trust-exact", options={"gtol": 1e-12, "maxiter": 200})
    if np.linalg.norm(grad(fit.x), ord=np.inf) > 1e-8:
        raise RuntimeError(f"SciPy {link} failed: {fit.message}")
    cov = np.linalg.inv(hess(fit.x))
    return fit.x, cov


def _fit_mnl_scipy(X: np.ndarray, y_codes: np.ndarray, n_cats: int) -> tuple[np.ndarray, np.ndarray]:
    """Hand-written Multinomial Logit negative log-likelihood with category 0 as reference."""
    n, k = X.shape
    j_nonbase = n_cats - 1

    def unpack(theta: np.ndarray) -> np.ndarray:
        return theta.reshape((j_nonbase, k))

    def nll(theta: np.ndarray) -> float:
        B = unpack(theta)
        # Scores for categories 0..n_cats-1 where category 0 has score 0
        eta = np.column_stack([np.zeros(n), X @ B.T])
        lse = logsumexp(eta, axis=1)
        chosen_eta = eta[np.arange(n), y_codes]
        return float((lse - chosen_eta).sum())

    def grad(theta: np.ndarray) -> np.ndarray:
        B = unpack(theta)
        eta = np.column_stack([np.zeros(n), X @ B.T])
        probs = np.exp(eta - logsumexp(eta, axis=1, keepdims=True))
        g = np.zeros((j_nonbase, k))
        for j in range(1, n_cats):
            ind = (y_codes == j).astype(float)
            g[j - 1] = X.T @ (probs[:, j] - ind)
        return g.ravel()

    def hess(theta: np.ndarray) -> np.ndarray:
        B = unpack(theta)
        eta = np.column_stack([np.zeros(n), X @ B.T])
        probs = np.exp(eta - logsumexp(eta, axis=1, keepdims=True))
        H = np.zeros((j_nonbase * k, j_nonbase * k))
        for j1 in range(1, n_cats):
            for j2 in range(1, n_cats):
                if j1 == j2:
                    w = probs[:, j1] * (1.0 - probs[:, j1])
                else:
                    w = -probs[:, j1] * probs[:, j2]
                block = X.T @ (w[:, None] * X)
                r0, r1 = (j1 - 1) * k, j1 * k
                c0, c1 = (j2 - 1) * k, j2 * k
                H[r0:r1, c0:c1] = block
        return H

    theta = np.zeros(j_nonbase * k)
    for _ in range(50):
        g = grad(theta)
        if np.linalg.norm(g, ord=np.inf) < 1e-12:
            break
        H = hess(theta)
        step = np.linalg.solve(H, g)
        # Backtracking line search
        alpha = 1.0
        f0 = nll(theta)
        while alpha > 1e-10 and nll(theta - alpha * step) > f0 - 1e-4 * alpha * float(g @ step):
            alpha *= 0.5
        theta = theta - alpha * step
    if np.linalg.norm(grad(theta), ord=np.inf) > 1e-10:
        raise RuntimeError(f"SciPy MNLogit Newton did not converge: grad_inf={np.linalg.norm(grad(theta), ord=np.inf)}")
    cov = np.linalg.inv(hess(theta))
    return theta, cov


def run_impl_b_scipy(sp: pd.DataFrame, mc_chosen: pd.DataFrame) -> dict[str, float]:
    X_sp = np.column_stack([np.ones(len(sp)), sp[["GPA", "TUCE", "PSI"]].to_numpy(dtype=float)])
    y_sp = sp["GRADE"].to_numpy(dtype=float)

    # Logit MLE + analytic AME & delta-method SE for GPA (index 1)
    b_l, cov_l = _fit_binary_mle_scipy(X_sp, y_sp, "logit")
    eta_l = X_sp @ b_l
    p_l = expit(eta_l)
    pdf_l = p_l * (1.0 - p_l)
    d_pdf_l = pdf_l * (1.0 - 2.0 * p_l)
    ame_gpa_l = float(np.mean(pdf_l * b_l[1]))
    # Gradient of AME_j w.r.t. beta: mean(pdf) * e_j + b_j * mean(d_pdf[:, None] * X, axis=0)
    grad_ame_l = b_l[1] * np.mean(d_pdf_l[:, None] * X_sp, axis=0)
    grad_ame_l[1] += float(np.mean(pdf_l))
    ame_gpa_l_se = float(np.sqrt(grad_ame_l @ cov_l @ grad_ame_l))

    # Probit MLE + analytic AME & delta-method SE for GPA (index 1)
    b_p, cov_p = _fit_binary_mle_scipy(X_sp, y_sp, "probit")
    eta_p = X_sp @ b_p
    pdf_p = norm.pdf(eta_p)
    d_pdf_p = -eta_p * pdf_p
    ame_gpa_p = float(np.mean(pdf_p * b_p[1]))
    grad_ame_p = b_p[1] * np.mean(d_pdf_p[:, None] * X_sp, axis=0)
    grad_ame_p[1] += float(np.mean(pdf_p))
    ame_gpa_p_se = float(np.sqrt(grad_ame_p @ cov_p @ grad_ame_p))

    # MNLogit on chosen modes (1,2,3,4 -> 0,1,2,3)
    X_mc = np.column_stack([np.ones(len(mc_chosen)), mc_chosen[["hinc", "psize"]].to_numpy(dtype=float)])
    y_codes = mc_chosen["mode"].to_numpy(dtype=int) - 1
    theta, cov_m = _fit_mnl_scipy(X_mc, y_codes, n_cats=4)
    k = X_mc.shape[1]
    # Mode 4 -> non-base index 2 (offset 2*k), hinc is col 1
    idx_m4_hinc = 2 * k + 1
    b_m4 = float(theta[idx_m4_hinc])
    se_m4 = float(np.sqrt(cov_m[idx_m4_hinc, idx_m4_hinc]))
    rrr_m4 = float(np.exp(b_m4))

    idx_m2_hinc = 0 * k + 1
    b_m2 = float(theta[idx_m2_hinc])
    se_m2 = float(np.sqrt(cov_m[idx_m2_hinc, idx_m2_hinc]))
    rrr_m2 = float(np.exp(b_m2))

    return {
        "logit_coef_psi": float(b_l[3]),
        "logit_coef_psi_se": float(np.sqrt(cov_l[3, 3])),
        "logit_ame_gpa": ame_gpa_l,
        "logit_ame_gpa_se": ame_gpa_l_se,
        "probit_coef_psi": float(b_p[3]),
        "probit_coef_psi_se": float(np.sqrt(cov_p[3, 3])),
        "probit_ame_gpa": ame_gpa_p,
        "probit_ame_gpa_se": ame_gpa_p_se,
        "mnl_rrr_hinc_mode4_vs_1": rrr_m4,
        "mnl_rrr_hinc_mode4_vs_1_se": rrr_m4 * se_m4,
        "mnl_rrr_hinc_mode2_vs_1": rrr_m2,
        "mnl_rrr_hinc_mode2_vs_1_se": rrr_m2 * se_m2,
    }


def main() -> None:
    sp = pd.read_csv(SPECTOR_PATH)
    mc_full = pd.read_csv(MODECHOICE_PATH)
    mc_chosen = mc_full.loc[mc_full["choice"] == 1].copy()
    assert len(sp) == 32 and len(mc_chosen) == 210

    impl_a = run_impl_a_statsmodels(sp, mc_chosen)
    impl_b = run_impl_b_scipy(sp, mc_chosen)

    diffs = {}
    for k in impl_a:
        abs_d = abs(impl_a[k] - impl_b[k])
        rel_d = abs_d / max(abs(impl_a[k]), 1e-12)
        diffs[k] = {"abs": abs_d, "rel": rel_d}

    max_abs = max(d["abs"] for d in diffs.values())
    max_rel = max(d["rel"] for d in diffs.values())
    assert max_abs < 1e-8 and max_rel < 1e-8, f"Cross-validation failed: {diffs}"

    targets = [
        {
            "name": "logit_coef_psi",
            "metric": "logit_coefficient",
            "value": impl_a["logit_coef_psi"],
            "se": impl_a["logit_coef_psi_se"],
            "rel_tol": 0.01,
            "abs_tol": 0.02,
            "se_rel_tol": 0.05,
            "se_abs_tol": 0.05,
        },
        {
            "name": "logit_ame_gpa",
            "metric": "logit_ame_dydx",
            "value": impl_a["logit_ame_gpa"],
            "se": impl_a["logit_ame_gpa_se"],
            "rel_tol": 0.02,
            "abs_tol": 0.01,
            "se_rel_tol": 0.08,
            "se_abs_tol": 0.02,
        },
        {
            "name": "probit_coef_psi",
            "metric": "probit_coefficient",
            "value": impl_a["probit_coef_psi"],
            "se": impl_a["probit_coef_psi_se"],
            "rel_tol": 0.01,
            "abs_tol": 0.02,
            "se_rel_tol": 0.05,
            "se_abs_tol": 0.05,
        },
        {
            "name": "probit_ame_gpa",
            "metric": "probit_ame_dydx",
            "value": impl_a["probit_ame_gpa"],
            "se": impl_a["probit_ame_gpa_se"],
            "rel_tol": 0.02,
            "abs_tol": 0.01,
            "se_rel_tol": 0.08,
            "se_abs_tol": 0.02,
        },
        {
            "name": "mnl_rrr_hinc_mode4_vs_1",
            "metric": "mnl_relative_risk_ratio",
            "value": impl_a["mnl_rrr_hinc_mode4_vs_1"],
            "se": impl_a["mnl_rrr_hinc_mode4_vs_1_se"],
            "rel_tol": 0.01,
            "abs_tol": 0.01,
            "se_rel_tol": 0.05,
            "se_abs_tol": 0.005,
        },
        {
            "name": "mnl_rrr_hinc_mode2_vs_1",
            "metric": "mnl_relative_risk_ratio",
            "value": impl_a["mnl_rrr_hinc_mode2_vs_1"],
            "se": impl_a["mnl_rrr_hinc_mode2_vs_1_se"],
            "rel_tol": 0.01,
            "abs_tol": 0.01,
            "se_rel_tol": 0.05,
            "se_abs_tol": 0.005,
        },
    ]

    # Naive trap 1: Raw Logit GPA coefficient reported as AME
    X_sp = sm.add_constant(sp[["GPA", "TUCE", "PSI"]].astype(float))
    raw_logit_gpa = float(sm.Logit(sp["GRADE"].astype(float), X_sp).fit(disp=False).params["GPA"])

    # Naive trap 2: MNLogit run on unfiltered 840-row long table (ignores choice == 1)
    X_mc_full = sm.add_constant(mc_full[["hinc", "psize"]].astype(float))
    mnl_unfiltered = sm.MNLogit(mc_full["mode"].astype(int), X_mc_full).fit(disp=False)
    unfiltered_rrr_m2 = float(np.exp(mnl_unfiltered.params.loc["hinc", 0]))

    t_ame = targets[1]
    t_mnl = targets[5]
    tol_ame = max(t_ame["abs_tol"], t_ame["rel_tol"] * abs(t_ame["value"]))
    tol_mnl = max(t_mnl["abs_tol"], t_mnl["rel_tol"] * abs(t_mnl["value"]))

    naive_traps = [
        {
            "label": "raw_logit_coef_used_as_ame_gpa",
            "metric": "logit_ame_gpa",
            "naive_value": raw_logit_gpa,
            "exceeds_tolerance": bool(abs(raw_logit_gpa - t_ame["value"]) > tol_ame),
        },
        {
            "label": "mnl_unfiltered_840_rows_ignoring_choice_eq_1",
            "metric": "mnl_rrr_hinc_mode2_vs_1",
            "naive_value": unfiltered_rrr_m2,
            "exceeds_tolerance": bool(abs(unfiltered_rrr_m2 - t_mnl["value"]) > tol_mnl),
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
            "nobs": int(len(mc_chosen)),
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": ["choice_filter_check", "marginal_effect_scale"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "statsmodels.Logit + statsmodels.Probit + statsmodels.MNLogit",
            "impl_b": "scipy.optimize.minimize(Newton-CG) hand-written Logit/Probit/MNLogit negative log-likelihood MLE",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": CASE_ID,
        "datasets": [
            {"path": str(SPECTOR_PATH.relative_to(REPO_ROOT)), "sha256": sha256_file(SPECTOR_PATH), "nobs": len(sp)},
            {"path": str(MODECHOICE_PATH.relative_to(REPO_ROOT)), "sha256": sha256_file(MODECHOICE_PATH), "nobs_chosen": len(mc_chosen)},
        ],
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
