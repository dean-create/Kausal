"""Build dual-implementation oracle for kb_b10_mnlogit_rrr_modechoice."""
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

CASE_ID = "kb_b10_mnlogit_rrr_modechoice"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/modechoice.csv")
    ind = df[df["choice"] == 1].copy().reset_index(drop=True)
    y = ind["mode"].astype(int).to_numpy()
    # Map modes {1,2,3,4} -> {0,1,2,3}
    y_idx = y - 1
    X = np.column_stack([np.ones(len(ind)), ind[["hinc", "psize"]].to_numpy(float)])
    n, k = X.shape
    J = 4  # classes 0,1,2,3 (base=0)

    # Impl A: statsmodels.MNLogit
    fit_a = sm.MNLogit(y_idx, X).fit(disp=False, maxiter=200)
    # Column index 2 corresponds to class 3 (mode==4 vs base mode==1), row index 1 is hinc
    beta_a = float(fit_a.params[1, 2])
    se_beta_a = float(fit_a.bse[1, 2])
    rrr_a = float(np.exp(beta_a))
    se_rrr_a = float(rrr_a * se_beta_a)

    # Impl B: scipy BFGS multinomial softmax MLE + analytic Hessian
    def unpack(theta: np.ndarray) -> np.ndarray:
        return theta.reshape((J - 1, k))

    def nll(theta: np.ndarray) -> float:
        B = unpack(theta)  # (J-1, k)
        logits = np.column_stack([np.zeros(n), X @ B.T])  # (n, J)
        m = np.max(logits, axis=1, keepdims=True)
        lse = m.ravel() + np.log(np.sum(np.exp(logits - m), axis=1))
        return float(np.sum(lse - logits[np.arange(n), y_idx]))

    def grad(theta: np.ndarray) -> np.ndarray:
        B = unpack(theta)
        logits = np.column_stack([np.zeros(n), X @ B.T])
        logits -= np.max(logits, axis=1, keepdims=True)
        P = np.exp(logits)
        P /= np.sum(P, axis=1, keepdims=True)
        G = np.zeros((J - 1, k))
        for j in range(1, J):
            diff = P[:, j] - (y_idx == j).astype(float)
            G[j - 1] = X.T @ diff
        return G.ravel()

    res = optimize.minimize(nll, np.zeros((J - 1) * k), jac=grad, method="BFGS", options={"gtol": 1e-11})
    B_hat = unpack(res.x)
    logits = np.column_stack([np.zeros(n), X @ B_hat.T])
    logits -= np.max(logits, axis=1, keepdims=True)
    P = np.exp(logits)
    P /= np.sum(P, axis=1, keepdims=True)

    # Block Hessian of NLL
    dim = (J - 1) * k
    H = np.zeros((dim, dim))
    for j1 in range(1, J):
        for j2 in range(1, J):
            w = P[:, j1] * ((1.0 if j1 == j2 else 0.0) - P[:, j2])
            block = (X * w[:, None]).T @ X
            r0, c0 = (j1 - 1) * k, (j2 - 1) * k
            H[r0:r0 + k, c0:c0 + k] = block
    cov_b = np.linalg.inv(H)
    idx_hinc_m4 = 2 * k + 1
    beta_b = float(B_hat[2, 1])
    se_beta_b = float(np.sqrt(cov_b[idx_hinc_m4, idx_hinc_m4]))
    rrr_b = float(np.exp(beta_b))
    se_rrr_b = float(rrr_b * se_beta_b)

    max_abs, max_rel = cross_diff({"rrr": rrr_a, "se": se_rrr_a}, {"rrr": rrr_b, "se": se_rrr_b})

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "hinc_mode4_rrr",
                "metric": "rrr",
                "value": rrr_a,
                "se": se_rrr_a,
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-3,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["mnlogit_base_category", "rrr_exponentiation"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "raw_log_odds_instead_of_rrr",
                "label": "未对多项 Logit 系数取指数而直接汇报原始 log-odds 系数",
                "metric": "rrr",
                "target_name": "hinc_mode4_rrr",
                "column_slot": None,
                "naive_value": beta_a,
                "match_abs_tol": 0.01,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(beta_a - rrr_a) > 0.05),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.MNLogit",
            "impl_b": "scipy_bfgs_multinomial_softmax_mle",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": int(n)})


if __name__ == "__main__":
    main()
