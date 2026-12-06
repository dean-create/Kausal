from __future__ import annotations

from pathlib import Path
import sys

import numpy as np
import pandas as pd
from scipy import optimize
import statsmodels.api as sm

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_feols_cluster,
    dual_ols_hc,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_b39_psm_did_panel_att"
DATA_PATH = REPO_ROOT / "eval" / "KausalBench" / "datasets" / "public-synth" / "psm_did_panel.csv"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    df["did"] = df["treat_group"] * df["post"]

    # Baseline year (2015) propensity score via Dual Logit
    base = df[df["year"] == 2015].sort_values("firm_id").reset_index(drop=True)
    y_t = base["treat_group"].to_numpy(dtype=float)
    X_b = np.column_stack([np.ones(len(base)), base[["x1", "x2"]].to_numpy(dtype=float)])

    # Impl A: statsmodels Logit
    logit_a = sm.Logit(y_t, X_b).fit(disp=False, maxiter=200)
    ps_a = logit_a.predict(X_b)

    # Impl B: scipy BFGS Logit
    def nll_grad(b: np.ndarray) -> tuple[float, np.ndarray]:
        xb = np.clip(X_b @ b, -30.0, 30.0)
        p = 1.0 / (1.0 + np.exp(-xb))
        return float(np.sum(np.logaddexp(0.0, xb) - y_t * xb)), X_b.T @ (p - y_t)

    opt_b = optimize.minimize(nll_grad, np.zeros(X_b.shape[1]), jac=True, method="BFGS", options={"gtol": 1e-11})
    ps_b = 1.0 / (1.0 + np.exp(-np.clip(X_b @ opt_b.x, -30.0, 30.0)))
    ps_abs, ps_rel = cross_diff({"ps_mean": float(np.mean(ps_a))}, {"ps_mean": float(np.mean(ps_b))})

    base["pscore"] = ps_a
    treated = base[base["treat_group"] == 1].reset_index(drop=True)
    control = base[base["treat_group"] == 0].reset_index(drop=True)
    c_scores = control["pscore"].to_numpy(dtype=float)
    c_ids = control["firm_id"].to_numpy()
    matched_ctrl_ids = {int(c_ids[int(np.argmin(np.abs(c_scores - ps)))]) for ps in treated["pscore"]}
    keep_ids = set(treated["firm_id"].astype(int)) | matched_ctrl_ids

    matched_panel = df[df["firm_id"].isin(keep_ids)].copy()
    res = dual_feols_cluster(matched_panel, "y", ["did", "x1", "x2"], ["firm_id", "year"], cluster_col="firm_id")

    # Trap 1: Unmatched TWFE DID on full sample without PSM
    trap_unmatched = dual_feols_cluster(df, "y", ["did", "x1", "x2"], ["firm_id", "year"], cluster_col="firm_id")
    # Trap 2: Naive post-period cross-sectional OLS without DID or FE
    trap_post = dual_ols_hc(df[df["post"] == 1], "y", ["treat_group"], cov_type="HC1")

    coef = res["coef"]["did"]
    se = res["se"]["did"]
    rel_tol, abs_tol = 1e-3, 1e-3

    traps = []
    if abs(trap_unmatched["coef"]["did"] - coef) > max(abs_tol, rel_tol * abs(coef)):
        traps.append({
            "trap_id": "unmatched_twfe_did",
            "label": "跳过基期倾向得分匹配直接对全样本做 TWFE DID",
            "metric": "coef",
            "target_name": "did",
            "naive_value": trap_unmatched["coef"]["did"],
            "exceeds_tolerance": True,
        })
    traps.append({
        "trap_id": "post_period_naive_ols",
        "label": "仅用政策后期截面比较处理组与对照组均值差",
        "metric": "coef",
        "target_name": "did",
        "naive_value": trap_post["coef"]["treat_group"],
        "exceeds_tolerance": bool(abs(trap_post["coef"]["treat_group"] - coef) > max(abs_tol, rel_tol * abs(coef))),
    })

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": res["nobs"],
            "nobs_tolerance": 0,
            "clusters": res["clusters"],
        },
        "targets": [
            {
                "name": "did",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 2e-3,
                "se_abs_tol": 1e-3,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["baseline_psm_matched", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": traps,
        "cross_validation": {
            "impl_a": "statsmodels.Logit+" + res["impl_a"],
            "impl_b": "scipy_bfgs_logit+" + res["impl_b"],
            "max_abs_diff": max(ps_abs, res["max_abs_diff"]),
            "max_rel_diff": max(ps_rel, res["max_rel_diff"]),
        },
    }
    assert_precision_and_traps(oracle_doc)
    write_oracle_pair(
        ORACLE_DIR,
        oracle_doc,
        {
            "case_id": CASE_ID,
            "input_sha256": {DATA_PATH.name: sha256_file(DATA_PATH)},
            "matched_firms": len(keep_ids),
            "unmatched_did_coef": trap_unmatched["coef"]["did"],
        },
    )


if __name__ == "__main__":
    main()
