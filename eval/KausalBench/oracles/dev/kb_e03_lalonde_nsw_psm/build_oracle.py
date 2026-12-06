"""Build dual-implementation oracle for kb_e03_lalonde_nsw_psm."""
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

CASE_ID = "kb_e03_lalonde_nsw_psm"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/nsw_dw_analysis.csv").copy()
    covs = ["age", "education", "black", "hispanic", "married", "nodegree", "re74", "re75"]
    y = df["re78"].to_numpy(float)
    d = df["treat"].to_numpy(float)
    X_raw = df[covs].to_numpy(float)
    X = np.column_stack([np.ones(len(df)), X_raw])
    n = len(df)

    # Impl A: statsmodels Logit + statsmodels OLS outcome models + EIF
    ps_a = sm.Logit(d, X).fit(disp=False, maxiter=300).predict(X)
    m1_a = sm.OLS(y[d == 1], X[d == 1]).fit().predict(X)
    m0_a = sm.OLS(y[d == 0], X[d == 0]).fit().predict(X)
    psi_a = (m1_a - m0_a) + d * (y - m1_a) / ps_a - (1.0 - d) * (y - m0_a) / (1.0 - ps_a)
    ate_a = float(np.mean(psi_a))
    se_a = float(np.sqrt(np.mean((psi_a - ate_a) ** 2) / n))

    # Impl B: scipy BFGS standardized Logistic MLE + NumPy QR outcome models + EIF
    mu_x = X_raw.mean(axis=0)
    sd_x = X_raw.std(axis=0)
    Xs = np.column_stack([np.ones(n), (X_raw - mu_x) / sd_x])

    def nll(b: np.ndarray) -> float:
        xb = np.clip(Xs @ b, -30.0, 30.0)
        return float(np.sum(np.logaddexp(0.0, xb) - d * xb))

    def grad(b: np.ndarray) -> np.ndarray:
        p = 1.0 / (1.0 + np.exp(-np.clip(Xs @ b, -30.0, 30.0)))
        return Xs.T @ (p - d)

    res_p = optimize.minimize(nll, np.zeros(Xs.shape[1]), jac=grad, method="BFGS", options={"gtol": 1e-12})
    ps_b = 1.0 / (1.0 + np.exp(-np.clip(Xs @ res_p.x, -30.0, 30.0)))

    Q1, R1 = np.linalg.qr(X[d == 1], mode="reduced")
    b1 = np.linalg.solve(R1, Q1.T @ y[d == 1])
    Q0, R0 = np.linalg.qr(X[d == 0], mode="reduced")
    b0 = np.linalg.solve(R0, Q0.T @ y[d == 0])
    m1_b = X @ b1
    m0_b = X @ b0
    psi_b = (m1_b - m0_b) + d * (y - m1_b) / ps_b - (1.0 - d) * (y - m0_b) / (1.0 - ps_b)
    ate_b = float(np.mean(psi_b))
    se_b = float(np.sqrt(np.mean((psi_b - ate_b) ** 2) / n))

    max_abs, max_rel = cross_diff({"ate": ate_a, "se": se_a}, {"ate": ate_b, "se": se_b})

    # Naive trap: unadjusted experimental difference-in-means (ignores covariates)
    naive_diff = float(y[d == 1].mean() - y[d == 0].mean())

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "treat",
                "metric": "ate",
                "value": ate_a,
                "se": se_a,
                "rel_tol": 0.01,
                "abs_tol": 20.0,
                "se_rel_tol": 0.05,
                "se_abs_tol": 30.0,
            }
        ],
        "auxiliary_stats": [
            {"name": "experimental_diff_in_means", "value": naive_diff, "abs_tol": 10.0, "rel_tol": 0.01},
        ],
        "published_benchmark": {
            "citation": "LaLonde, R. J. (1986) AER 76(4); Dehejia, R. H. & Wahba, S. (1999) JASA 94(448).",
            "table_ref": "Dehejia & Wahba (1999) Table 2 (NSW Experimental Sample, N=445)",
            "reported_values": {"exp_ate": 1794.34, "se": 632.85, "nobs": 445},
            "notes": "Doubly-robust AIPW ATE on the N=445 NSW Dehejia-Wahba experimental sample.",
        },
        "confidence_set": None,
        "required_diagnostics": ["propensity_overlap_check", "covariate_balance"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "unadjusted_diff_in_means",
                "label": "未做协变量双重稳健 AIPW 调整而直接汇报原始均值差",
                "metric": "ate",
                "target_name": "treat",
                "column_slot": None,
                "naive_value": naive_diff,
                "match_abs_tol": 20.0,
                "match_rel_tol": 0.02,
                "exceeds_tolerance": bool(abs(naive_diff - ate_a) > max(20.0, 0.01 * abs(ate_a))),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels_logit_ols_aipw_eif",
            "impl_b": "scipy_bfgs_logit_numpy_qr_aipw_eif",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": int(n), "ate": ate_a, "diff_in_means": naive_diff})


if __name__ == "__main__":
    main()
