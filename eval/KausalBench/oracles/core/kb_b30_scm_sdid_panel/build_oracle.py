from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
from scipy import optimize

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    write_oracle_pair,
)

CASE_ID = "kb_b30_scm_sdid_panel"
ORACLE_DIR = Path(__file__).resolve().parent


def project_simplex(v: np.ndarray) -> np.ndarray:
    """Exact Euclidean projection onto the probability simplex (Duchi et al. 2008)."""
    u = np.sort(v)[::-1]
    cssv = np.cumsum(u) - 1.0
    ind = np.arange(1, len(v) + 1)
    cond = u - cssv / ind > 0
    rho = ind[cond][-1]
    theta = cssv[cond][-1] / float(rho)
    return np.maximum(v - theta, 0.0)


def main() -> None:
    df = load_readonly_table("datasets/public-synth/scm_panel.csv").copy()
    treated_units = df.loc[df["treated_unit"] == 1, "unit"].unique()
    assert len(treated_units) == 1
    t_unit = treated_units[0]
    donors = sorted([u for u in df["unit"].unique() if u != t_unit])

    piv = df.pivot(index="year", columns="unit", values="y")
    post_by_year = df.groupby("year")["post"].max().reindex(piv.index)
    pre_years = piv.index[post_by_year == 0]
    post_years = piv.index[post_by_year == 1]

    y1_pre = piv.loc[pre_years, t_unit].to_numpy(dtype=float)
    Y0_pre = piv.loc[pre_years, donors].to_numpy(dtype=float)
    y1_post = piv.loc[post_years, t_unit].to_numpy(dtype=float)
    Y0_post = piv.loc[post_years, donors].to_numpy(dtype=float)
    J = len(donors)

    # Impl A: scipy SLSQP with exact gradient
    def obj(w: np.ndarray) -> float:
        r = y1_pre - Y0_pre @ w
        return float(r @ r)

    def jac(w: np.ndarray) -> np.ndarray:
        return -2.0 * (Y0_pre.T @ (y1_pre - Y0_pre @ w))

    res_a = optimize.minimize(
        obj,
        np.full(J, 1.0 / J),
        jac=jac,
        method="SLSQP",
        bounds=[(0.0, 1.0)] * J,
        constraints=[{"type": "eq", "fun": lambda w: np.sum(w) - 1.0, "jac": lambda w: np.ones(J)}],
        options={"ftol": 1e-15, "maxiter": 2000},
    )
    w_a = res_a.x
    att_a = float(np.mean(y1_post - Y0_post @ w_a))
    rmspe_a = float(np.sqrt(np.mean((y1_pre - Y0_pre @ w_a) ** 2)))

    # Impl B: FISTA with O'Donoghue-Candes adaptive restart + Duchi simplex projection
    L = float(2.0 * np.linalg.norm(Y0_pre, ord=2) ** 2)
    step = 1.0 / L
    w_b = np.full(J, 1.0 / J)
    z_b = w_b.copy()
    t_k = 1.0
    for _ in range(50000):
        grad = -2.0 * (Y0_pre.T @ (y1_pre - Y0_pre @ z_b))
        w_next = project_simplex(z_b - step * grad)
        if float(np.dot(z_b - w_next, w_next - w_b)) > 0.0:
            t_k = 1.0
            z_b = w_next.copy()
        else:
            t_next = 0.5 * (1.0 + np.sqrt(1.0 + 4.0 * t_k * t_k))
            z_b = w_next + ((t_k - 1.0) / t_next) * (w_next - w_b)
            t_k = t_next
        if np.max(np.abs(w_next - w_b)) < 1e-14:
            w_b = w_next
            break
        w_b = w_next

    att_b = float(np.mean(y1_post - Y0_post @ w_b))
    rmspe_b = float(np.sqrt(np.mean((y1_pre - Y0_pre @ w_b) ** 2)))

    max_abs, max_rel = cross_diff(
        {"att": att_a, "rmspe": rmspe_a},
        {"att": att_b, "rmspe": rmspe_b},
    )

    # Naive trap: simple equal-weighted DiD across all donor units
    w_eq = np.full(J, 1.0 / J)
    naive_did = float((np.mean(y1_post) - np.mean(y1_pre)) - (np.mean(Y0_post @ w_eq) - np.mean(Y0_pre @ w_eq)))

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": int(len(df)), "nobs_tolerance": 0, "clusters": int(J + 1)},
        "targets": [
            {
                "name": "att_post",
                "metric": "att",
                "value": att_a,
                "se": None,
                "rel_tol": 1e-2,
                "abs_tol": 1e-2,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
            {
                "name": "pre_rmspe",
                "metric": "rmspe",
                "value": rmspe_a,
                "se": None,
                "rel_tol": 2e-2,
                "abs_tol": 1e-2,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "scm_panel_rows", "nobs": int(len(df)), "tol": 0}],
        "auxiliary_stats": None,
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["pre_treatment_fit_rmspe", "donor_weights_simplex"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "equal_weight_did",
                "label": "未构造最优合成控制权重而使用等权对照组 DiD",
                "metric": "att",
                "target_name": "att_post",
                "column_slot": None,
                "naive_value": naive_did,
                "match_abs_tol": 1e-2,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(abs(naive_did - att_a) > max(1e-2, 1e-2 * abs(att_a))),
            }
        ],
        "cross_validation": {
            "impl_a": "scipy_slsqp_simplex_qp",
            "impl_b": "fista_duchi_simplex_projection",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
