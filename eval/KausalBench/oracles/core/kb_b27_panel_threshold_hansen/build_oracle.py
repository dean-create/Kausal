from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_feols_cluster,
    write_oracle_pair,
)

CASE_ID = "kb_b27_panel_threshold_hansen"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-synth/panel_threshold.csv").copy()
    q_vals = df["q"].to_numpy(dtype=float)
    q_lo, q_hi = np.quantile(q_vals, [0.10, 0.90])
    cands = np.sort(np.unique(q_vals[(q_vals >= q_lo) & (q_vals <= q_hi)]))

    # Impl A: Fast within-group demeaning grid search via group codes
    id_codes, uniques = pd.factorize(df["id"], sort=False)
    n_id = len(uniques)
    cnt = np.bincount(id_codes, minlength=n_id).astype(float)

    def demean(v: np.ndarray) -> np.ndarray:
        means = np.bincount(id_codes, weights=v, minlength=n_id) / cnt
        return v - means[id_codes]

    y_w = demean(df["y"].to_numpy(dtype=float))
    x_raw = df["x"].to_numpy(dtype=float)
    z_w = demean(df["z"].to_numpy(dtype=float))

    best_ssr_a = np.inf
    gamma_a = float(cands[0])
    for g in cands:
        ind = (q_vals <= g).astype(float)
        x1_w = demean(x_raw * ind)
        x2_w = demean(x_raw * (1.0 - ind))
        Xw = np.column_stack([x1_w, x2_w, z_w])
        b, *_ = np.linalg.lstsq(Xw, y_w, rcond=None)
        resid = y_w - Xw @ b
        ssr = float(resid @ resid)
        if ssr < best_ssr_a:
            best_ssr_a = ssr
            gamma_a = float(g)

    # Impl B: Explicit dummy-projection QR grid search (independent of bincount demeaning)
    dummies = pd.get_dummies(df["id"], dtype=float).to_numpy()
    Qd, _ = np.linalg.qr(dummies, mode="reduced")
    y_q = df["y"].to_numpy(dtype=float)
    y_q = y_q - Qd @ (Qd.T @ y_q)
    z_q = df["z"].to_numpy(dtype=float)
    z_q = z_q - Qd @ (Qd.T @ z_q)

    best_ssr_b = np.inf
    gamma_b = float(cands[0])
    for g in cands:
        ind = (q_vals <= g).astype(float)
        x1 = x_raw * ind
        x2 = x_raw * (1.0 - ind)
        x1_q = x1 - Qd @ (Qd.T @ x1)
        x2_q = x2 - Qd @ (Qd.T @ x2)
        Xq = np.column_stack([x1_q, x2_q, z_q])
        Qr, Rr = np.linalg.qr(Xq, mode="reduced")
        b = np.linalg.solve(Rr, Qr.T @ y_q)
        resid = y_q - Xq @ b
        ssr = float(resid @ resid)
        if ssr < best_ssr_b:
            best_ssr_b = ssr
            gamma_b = float(g)

    df["x_low"] = df["x"] * (df["q"] <= gamma_a).astype(float)
    df["x_high"] = df["x"] * (df["q"] > gamma_a).astype(float)
    fe_res = dual_feols_cluster(df, "y", ["x_low", "x_high", "z"], ["id"], "id")

    g_abs, g_rel = cross_diff({"gamma": gamma_a, "ssr": best_ssr_a}, {"gamma": gamma_b, "ssr": best_ssr_b})
    max_abs = max(g_abs, fe_res["max_abs_diff"])
    max_rel = max(g_rel, fe_res["max_rel_diff"])

    # Naive trap: linear FE model ignoring threshold split
    naive_lin = dual_feols_cluster(df, "y", ["x", "z"], ["id"], "id")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": fe_res["nobs"], "nobs_tolerance": 0, "clusters": fe_res["clusters"]},
        "targets": [
            {
                "name": "gamma_hat",
                "metric": "threshold",
                "value": gamma_a,
                "se": None,
                "rel_tol": 2e-2,
                "abs_tol": 2e-2,
                "se_rel_tol": None,
                "se_abs_tol": None,
            },
            {
                "name": "beta_low",
                "metric": "coef",
                "value": fe_res["coef"]["x_low"],
                "se": fe_res["se"]["x_low"],
                "rel_tol": 2e-2,
                "abs_tol": 5e-3,
                "se_rel_tol": 1e-1,
                "se_abs_tol": 1e-2,
            },
            {
                "name": "beta_high",
                "metric": "coef",
                "value": fe_res["coef"]["x_high"],
                "se": fe_res["se"]["x_high"],
                "rel_tol": 2e-2,
                "abs_tol": 5e-3,
                "se_rel_tol": 1e-1,
                "se_abs_tol": 1e-2,
            },
        ],
        "columns": None,
        "sample_lineage": [{"step": "balanced_panel", "nobs": int(len(df)), "tol": 0}],
        "auxiliary_stats": [
            {"name": "min_within_ssr", "value": best_ssr_a, "abs_tol": 1.0, "rel_tol": 1e-2}
        ],
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["threshold_grid_search", "regime_slope_difference"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "linear_fe_ignores_threshold",
                "label": "忽略非线性门槛结构直接用线性 FE 单一斜率替代高低区制斜率",
                "metric": "coef",
                "target_name": "beta_high",
                "column_slot": None,
                "naive_value": float(naive_lin["coef"]["x"]),
                "match_abs_tol": 5e-3,
                "match_rel_tol": 2e-2,
                "exceeds_tolerance": bool(
                    abs(naive_lin["coef"]["x"] - fe_res["coef"]["x_high"])
                    > max(5e-3, 2e-2 * abs(fe_res["coef"]["x_high"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "hansen_grid_within_demean + pyfixest.feols",
            "impl_b": "hansen_grid_qr_projection + pyhdfe_fwl_crv1",
            "max_abs_diff": float(max_abs),
            "max_rel_diff": float(max_rel),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
