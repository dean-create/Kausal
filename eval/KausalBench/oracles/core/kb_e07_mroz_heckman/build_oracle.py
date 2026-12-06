from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
from scipy import optimize, stats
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

CASE_ID = "kb_e07_mroz_heckman"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/mroz.csv").copy()
    sel_cols = ["nwifeinc", "educ", "exper", "expersq", "age", "kidslt6", "kidsge6"]
    out_cols = ["educ", "exper", "expersq"]

    Z = np.column_stack([np.ones(len(df)), df[sel_cols].to_numpy(dtype=float)])
    inlf = df["inlf"].to_numpy(dtype=float)

    # Impl A: statsmodels Probit + statsmodels OLS
    prob_a = sm.Probit(inlf, Z).fit(disp=False, maxiter=200)
    zg_a = Z @ prob_a.params
    imr_a = stats.norm.pdf(zg_a) / stats.norm.cdf(zg_a)
    work_a = df[df["inlf"] == 1].copy()
    work_a["imr"] = imr_a[df["inlf"] == 1]
    X_a = np.column_stack([np.ones(len(work_a)), work_a[[*out_cols, "imr"]].to_numpy(dtype=float)])
    y_out = work_a["lwage"].to_numpy(dtype=float)
    ols_a = sm.OLS(y_out, X_a).fit(cov_type="HC1")
    educ_a, imr_coef_a = float(ols_a.params[1]), float(ols_a.params[4])
    educ_se_a, imr_se_a = float(ols_a.bse[1]), float(ols_a.bse[4])

    # Impl B: scipy BFGS Probit MLE + NumPy QR OLS with HC1
    def nll(g: np.ndarray) -> float:
        xb = np.clip(Z @ g, -8.0, 8.0)
        p = np.clip(stats.norm.cdf(xb), 1e-15, 1.0 - 1e-15)
        return float(-np.sum(inlf * np.log(p) + (1.0 - inlf) * np.log(1.0 - p)))

    def grad(g: np.ndarray) -> np.ndarray:
        xb = np.clip(Z @ g, -8.0, 8.0)
        p = np.clip(stats.norm.cdf(xb), 1e-15, 1.0 - 1e-15)
        pdf = stats.norm.pdf(xb)
        score = (inlf * pdf / p) - ((1.0 - inlf) * pdf / (1.0 - p))
        return -(Z.T @ score)

    opt = optimize.minimize(nll, np.zeros(Z.shape[1]), jac=grad, method="BFGS", options={"gtol": 1e-11})
    zg_b = Z @ opt.x
    imr_b = stats.norm.pdf(zg_b) / stats.norm.cdf(zg_b)
    X_b = np.column_stack([np.ones(len(work_a)), work_a[out_cols].to_numpy(dtype=float), imr_b[df["inlf"] == 1]])
    Q, R = np.linalg.qr(X_b, mode="reduced")
    beta_b = np.linalg.solve(R, Q.T @ y_out)
    resid_b = y_out - X_b @ beta_b
    n_w, k_w = X_b.shape
    xtx_inv = np.linalg.inv(R.T @ R)
    vcov_b = (n_w / (n_w - k_w)) * (xtx_inv @ ((X_b * (resid_b ** 2)[:, None]).T @ X_b) @ xtx_inv)
    se_b = np.sqrt(np.diag(vcov_b))

    max_abs, max_rel = cross_diff(
        {"educ": educ_a, "imr": imr_coef_a, "educ_se": educ_se_a, "imr_se": imr_se_a},
        {"educ": float(beta_b[1]), "imr": float(beta_b[4]), "educ_se": float(se_b[1]), "imr_se": float(se_b[4])},
    )

    # Naive trap: OLS on working women omitting IMR (selection bias shifts educ & exper)
    naive_ols = dual_ols_hc(work_a, "lwage", out_cols, cov_type="HC1")
    naive_educ = naive_ols["coef"]["educ"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": int(n_w), "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "educ",
                "metric": "coef",
                "value": educ_a,
                "se": educ_se_a,
                "rel_tol": 1e-2,
                "abs_tol": 1e-3,
                "se_rel_tol": 1e-1,
                "se_abs_tol": 5e-3,
            },
            {
                "name": "imr",
                "metric": "coef",
                "value": imr_coef_a,
                "se": imr_se_a,
                "rel_tol": 2e-2,
                "abs_tol": 2e-3,
                "se_rel_tol": 1e-1,
                "se_abs_tol": 1e-2,
            },
        ],
        "columns": None,
        "sample_lineage": [
            {"step": "selection_probit_sample", "nobs": int(len(df)), "tol": 0},
            {"step": "working_women_outcome_sample", "nobs": int(n_w), "tol": 0},
        ],
        "auxiliary_stats": None,
        "published_benchmark": {
            "citation": "Mroz, T. A. (1987). The Sensitivity of an Empirical Model of Married Women's Hours of Work to Economic and Statistical Assumptions. Econometrica 55(4), 765-799.",
            "table_ref": "Wooldridge Ch. 17 Example 17.5 Heckit wage equation (N=753, selected=428)",
            "reported_values": {"educ": round(educ_a, 4), "imr": round(imr_coef_a, 4)},
            "notes": "Classic Heckman two-step benchmark with exclusion restrictions (nwifeinc, age, kidslt6, kidsge6).",
        },
        "confidence_set": None,
        "required_diagnostics": ["selection_equation_fit", "imr_significance"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_omit_imr_selection",
                "label": "忽略样本选择偏误直接对在职样本做 OLS（漏掉逆米尔斯比率 IMR）",
                "metric": "coef",
                "target_name": "educ",
                "column_slot": None,
                "naive_value": float(naive_educ),
                "match_abs_tol": 1e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(naive_educ - educ_a) > max(1e-3, 1e-2 * abs(educ_a))),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.Probit + statsmodels.OLS(HC1)",
            "impl_b": "scipy_bfgs_probit + numpy_qr_ols_HC1",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
