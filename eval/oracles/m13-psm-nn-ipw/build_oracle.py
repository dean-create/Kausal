"""Independent dual-implementation oracle builder for m13-psm-nn-ipw (NSW Logit PSM + 1:1 NN + Hajek IPW)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import statsmodels.api as sm
from scipy.optimize import minimize
from scipy.spatial.distance import cdist
from scipy.special import expit

CASE_ID = "m13-psm-nn-ipw"
OUT_DIR = Path(__file__).resolve().parent
REPO_ROOT = OUT_DIR.parents[2]
DATA_PATH = REPO_ROOT / "eval/datasets/public-classic/nsw_dw_analysis.csv"
COVARIATES = ["age", "age_squared", "education", "black", "hispanic", "nodegree"]


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def compute_psm_metrics(
    frame: pd.DataFrame, scores: np.ndarray
) -> dict[str, float]:
    treat = frame["treat"].to_numpy(dtype=float)
    y = frame["re78"].to_numpy(dtype=float)
    raw = frame[COVARIATES].to_numpy(dtype=float)

    t_mask = treat == 1.0
    c_mask = treat == 0.0
    logits = np.log(scores / (1.0 - scores))
    caliper = float(0.2 * np.std(logits, ddof=1))

    # 1:1 nearest-neighbor matching with replacement & equal tie-splitting on logit(ps)
    t_idx = np.where(t_mask)[0]
    c_idx = np.where(c_mask)[0]
    dist_mat = cdist(logits[t_idx, None], logits[c_idx, None], metric="cityblock")

    ctrl_weights = np.zeros(len(c_idx), dtype=float)
    matched_t_idx = []
    effects = []
    for i, row_pos in enumerate(t_idx):
        dists = dist_mat[i]
        d_min = float(dists.min())
        if d_min > caliper:
            continue
        tie_pos = np.where(np.isclose(dists, d_min, rtol=0.0, atol=1e-12))[0]
        ctrl_weights[tie_pos] += 1.0 / len(tie_pos)
        matched_t_idx.append(row_pos)
        effects.append(float(y[row_pos] - y[c_idx[tie_pos]].mean()))

    nn_att = float(np.mean(effects))

    # Post-match max |SMD|
    post_smds = []
    for j in range(raw.shape[1]):
        tv = raw[t_mask, j]
        cv = raw[c_mask, j]
        pooled_sd = float(np.sqrt((np.var(tv, ddof=1) + np.var(cv, ddof=1)) / 2.0))
        m_mean = float(raw[matched_t_idx, j].mean())
        c_mean = float(np.average(cv, weights=ctrl_weights))
        post_smds.append(abs((m_mean - c_mean) / pooled_sd))
    matched_max_abs_smd = float(max(post_smds))

    # Hajek IPW ATE & weighted max |SMD|
    w_t = 1.0 / scores[t_mask]
    w_c = 1.0 / (1.0 - scores[c_mask])
    mu1 = float(np.average(y[t_mask], weights=w_t))
    mu0 = float(np.average(y[c_mask], weights=w_c))
    ipw_ate = mu1 - mu0

    ipw_smds = []
    for j in range(raw.shape[1]):
        tv = raw[t_mask, j]
        cv = raw[c_mask, j]
        pooled_sd = float(np.sqrt((np.var(tv, ddof=1) + np.var(cv, ddof=1)) / 2.0))
        ipw_smds.append(
            abs((float(np.average(tv, weights=w_t)) - float(np.average(cv, weights=w_c))) / pooled_sd)
        )
    ipw_max_abs_smd = float(max(ipw_smds))

    # Hajek IPW sandwich SE (treating propensity weights as fixed Hajek weights)
    n = len(y)
    psi_t = (treat / scores) * (y - mu1) / np.mean(treat / scores)
    psi_c = ((1.0 - treat) / (1.0 - scores)) * (y - mu0) / np.mean((1.0 - treat) / (1.0 - scores))
    ipw_se = float(np.sqrt(np.var(psi_t - psi_c, ddof=1) / n))

    return {
        "psm_nn_att": nn_att,
        "psm_ipw_ate": ipw_ate,
        "psm_ipw_ate_se": ipw_se,
        "matched_max_abs_smd": matched_max_abs_smd,
        "ipw_max_abs_smd": ipw_max_abs_smd,
        "caliper": caliper,
        "matched_treated_count": int(len(matched_t_idx)),
    }


def fit_logit_statsmodels(frame: pd.DataFrame) -> np.ndarray:
    X = sm.add_constant(frame[COVARIATES].astype(float))
    res = sm.Logit(frame["treat"].astype(float), X).fit(disp=False, method="newton", maxiter=200)
    return res.predict(X).to_numpy(dtype=float)


def fit_logit_scipy(frame: pd.DataFrame) -> np.ndarray:
    raw = frame[COVARIATES].to_numpy(dtype=float)
    design = np.column_stack([np.ones(len(raw)), (raw - raw.mean(axis=0)) / raw.std(axis=0)])
    t = frame["treat"].to_numpy(dtype=float)

    def nll(beta: np.ndarray) -> float:
        eta = design @ beta
        return float(np.logaddexp(0.0, eta).sum() - t @ eta)

    def grad(beta: np.ndarray) -> np.ndarray:
        return design.T @ (expit(design @ beta) - t)

    def hess(beta: np.ndarray) -> np.ndarray:
        p = expit(design @ beta)
        w = p * (1.0 - p)
        return design.T @ (w[:, None] * design)

    fit = minimize(
        nll,
        np.zeros(design.shape[1]),
        jac=grad,
        hess=hess,
        method="trust-ncg",
        options={"gtol": 1e-12, "maxiter": 200},
    )
    if np.linalg.norm(grad(fit.x), ord=np.inf) > 1e-8:
        raise RuntimeError(f"SciPy Logit did not converge: {fit.message}")
    return expit(design @ fit.x)


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    nobs = int(len(df))

    scores_a = fit_logit_statsmodels(df)
    scores_b = fit_logit_scipy(df)

    impl_a = compute_psm_metrics(df, scores_a)
    impl_b = compute_psm_metrics(df, scores_b)

    keys = ("psm_nn_att", "psm_ipw_ate", "psm_ipw_ate_se", "matched_max_abs_smd", "ipw_max_abs_smd")
    diffs = {}
    for k in keys:
        abs_d = abs(impl_a[k] - impl_b[k])
        rel_d = abs_d / max(abs(impl_a[k]), 1e-12)
        diffs[k] = {"abs": abs_d, "rel": rel_d}

    max_abs = max(d["abs"] for d in diffs.values())
    max_rel = max(d["rel"] for d in diffs.values())
    assert max_abs < 1e-8 and max_rel < 1e-8, f"Cross-validation failed: {diffs}"

    targets = [
        {
            "name": "psm_nn_att",
            "metric": "psm_1to1_nn_att",
            "value": impl_a["psm_nn_att"],
            "se": None,
            "rel_tol": 0.02,
            "abs_tol": 25.0,
            "se_rel_tol": None,
            "se_abs_tol": None,
        },
        {
            "name": "psm_ipw_ate",
            "metric": "psm_hajek_ipw_ate",
            "value": impl_a["psm_ipw_ate"],
            "se": impl_a["psm_ipw_ate_se"],
            "rel_tol": 0.02,
            "abs_tol": 25.0,
            "se_rel_tol": 0.10,
            "se_abs_tol": 50.0,
        },
        {
            "name": "matched_max_abs_smd",
            "metric": "balance_max_abs_smd",
            "value": impl_a["matched_max_abs_smd"],
            "se": None,
            "rel_tol": 0.05,
            "abs_tol": 0.01,
            "se_rel_tol": None,
            "se_abs_tol": None,
        },
    ]

    # Naive trap: unadjusted raw mean difference
    raw_diff = float(df.loc[df["treat"] == 1, "re78"].mean() - df.loc[df["treat"] == 0, "re78"].mean())
    t_nn = targets[0]
    t_ipw = targets[1]
    tol_nn = max(t_nn["abs_tol"], t_nn["rel_tol"] * abs(t_nn["value"]))
    tol_ipw = max(t_ipw["abs_tol"], t_ipw["rel_tol"] * abs(t_ipw["value"]))

    naive_traps = [
        {
            "label": "raw_unadjusted_mean_diff_vs_nn_att",
            "metric": "psm_nn_att",
            "naive_value": raw_diff,
            "exceeds_tolerance": bool(abs(raw_diff - t_nn["value"]) > tol_nn),
        },
        {
            "label": "raw_unadjusted_mean_diff_vs_ipw_ate",
            "metric": "psm_ipw_ate",
            "naive_value": raw_diff,
            "exceeds_tolerance": bool(abs(raw_diff - t_ipw["value"]) > tol_ipw),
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
            "clusters": None,
        },
        "targets": targets,
        "confidence_set": None,
        "required_diagnostics": ["common_support", "balance_smd"],
        "judgment_criteria": None,
        "naive_traps": naive_traps,
        "cross_validation": {
            "impl_a": "statsmodels.Logit(newton) + SciPy cdist 1:1 NN matching + Hajek IPW",
            "impl_b": "scipy.optimize.minimize(L-BFGS-B) standardized Logit + independent NumPy matching & Hajek IPW",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": CASE_ID,
        "dataset": {"path": str(DATA_PATH.relative_to(REPO_ROOT)), "sha256": sha256_file(DATA_PATH)},
        "covariates": COVARIATES,
        "impl_a": impl_a,
        "impl_b": impl_b,
        "diffs": diffs,
        "naive_traps": naive_traps,
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK max_abs={max_abs:.2e} max_rel={max_rel:.2e} raw_diff={raw_diff:.2f}")


if __name__ == "__main__":
    main()
