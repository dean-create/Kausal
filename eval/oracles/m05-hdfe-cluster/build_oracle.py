"""Dual-implementation independent oracle builder for m05-hdfe-cluster.

Specification:
  y ~ policy_intensity + size + leverage | city_id + industry_id + year, CRV1(city_id)

Implementation A: pyfixest.feols(..., vcov={"CRV1": "city_id"})
Implementation B: Explicit FWL (Frisch-Waugh-Lovell) projection + exact CRV1 sandwich covariance
                  in pure NumPy/SciPy (matching PyFixest default fixest CRV1 SSC).
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import pyfixest as pf
import scipy

REPO_ROOT = Path(__file__).resolve().parents[3]
DATA_PATH = REPO_ROOT / "eval/datasets/public-synth/core_linear/m05_hdfe.csv"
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


def fwl_hdfe_crv1(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    fe_cols: list[str],
    cluster_col: str,
) -> tuple[np.ndarray, np.ndarray, int]:
    """Explicit dummy-matrix FWL projection + CRV1 clustered sandwich (PyFixest/fixest SSC)."""
    n = len(df)
    y = df[y_col].to_numpy(dtype=float)
    X = df[x_cols].to_numpy(dtype=float)

    # Build full-rank FE basis (all dummies for first FE, drop first level for subsequent FEs)
    fe_blocks = []
    for idx, col in enumerate(fe_cols):
        levels = sorted(df[col].unique())
        use_levels = levels if idx == 0 else levels[1:]
        fe_blocks.append(np.column_stack([df[col].eq(lv).to_numpy(dtype=float) for lv in use_levels]))
    D = np.hstack(fe_blocks)
    # Orthogonal projection via economy QR
    q_mat, r_mat = np.linalg.qr(D, mode="reduced")
    rank_fe = int(np.sum(np.abs(np.diag(r_mat)) > 1e-10))
    q_eff = q_mat[:, :rank_fe]

    y_tilde = y - q_eff @ (q_eff.T @ y)
    X_tilde = X - q_eff @ (q_eff.T @ X)

    xtx_inv = np.linalg.inv(X_tilde.T @ X_tilde)
    beta = xtx_inv @ (X_tilde.T @ y_tilde)
    resid = y_tilde - X_tilde @ beta

    clusters = df[cluster_col].to_numpy()
    uniq_g = np.unique(clusters)
    G = len(uniq_g)
    k_slope = X.shape[1]

    # Cluster meat
    meat = np.zeros((k_slope, k_slope))
    for g in uniq_g:
        mask = clusters == g
        score_g = X_tilde[mask].T @ resid[mask]
        meat += np.outer(score_g, score_g)

    # PyFixest / fixest default CRV1 SSC (k_fixef="nonnested"):
    # city_id FE is nested within cluster=city_id (G - 1 demeaned levels),
    # leaving k_slope + (rank_fe - (G - 1)) = 3 + (71 - 49) = 25 nonnested DoF (incl. intercept).
    k_nested_demeaned = (G - 1) if cluster_col in fe_cols else 0
    k_eff = k_slope + (rank_fe - k_nested_demeaned)
    ssc = (G / (G - 1)) * ((n - 1) / (n - k_eff))
    vcov = ssc * (xtx_inv @ meat @ xtx_inv)
    se = np.sqrt(np.diag(vcov))
    return beta, se, G


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    nobs = int(len(df))

    # Implementation A: PyFixest HDFE with CRV1(city_id)
    fit_pf = pf.feols(
        "y ~ policy_intensity + size + leverage | city_id + industry_id + year",
        data=df,
        vcov={"CRV1": "city_id"},
        fixef_tol=1e-12,
    )
    x_cols = ["policy_intensity", "size", "leverage"]
    pf_coef = {k: float(fit_pf.coef()[k]) for k in x_cols}
    pf_se = {k: float(fit_pf.se()[k]) for k in x_cols}

    # Implementation B: Explicit FWL + CRV1 in NumPy
    beta_np, se_np, n_clusters = fwl_hdfe_crv1(
        df,
        y_col="y",
        x_cols=x_cols,
        fe_cols=["city_id", "industry_id", "year"],
        cluster_col="city_id",
    )
    np_coef = dict(zip(x_cols, beta_np.tolist()))
    np_se = dict(zip(x_cols, se_np.tolist()))

    pairs = [(pf_coef[k], np_coef[k]) for k in x_cols] + [(pf_se[k], np_se[k]) for k in x_cols]
    max_abs, max_rel = compute_diffs(pairs)
    assert max_rel < 1e-8 or max_abs < 1e-8, f"Cross-validation failed: abs={max_abs}, rel={max_rel}"

    # Naive trap: HC1 without clustering severely underestimates SE due to within-city serial correlation
    fit_hc1 = pf.feols(
        "y ~ policy_intensity + size + leverage | city_id + industry_id + year",
        data=df,
        vcov="HC1",
    )
    naive_hc1_se = float(fit_hc1.se()["policy_intensity"])
    se_tol = max(1e-3, 0.03 * abs(pf_se["policy_intensity"]))
    trap_exceeds = abs(naive_hc1_se - pf_se["policy_intensity"]) > se_tol
    assert trap_exceeds, f"HC1 trap did not exceed tolerance: hc1={naive_hc1_se}, crv1={pf_se['policy_intensity']}"

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m05-hdfe-cluster",
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": n_clusters,
        },
        "targets": [
            {
                "name": "policy_intensity",
                "metric": "coef",
                "value": pf_coef["policy_intensity"],
                "se": pf_se["policy_intensity"],
                "rel_tol": 0.005,
                "abs_tol": 1e-4,
                "se_rel_tol": 0.03,
                "se_abs_tol": 1e-3,
            },
            {
                "name": "size",
                "metric": "coef",
                "value": pf_coef["size"],
                "se": pf_se["size"],
                "rel_tol": 0.005,
                "abs_tol": 1e-4,
                "se_rel_tol": 0.03,
                "se_abs_tol": 1e-3,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "hc1_without_city_clustering",
                "metric": "policy_intensity.se",
                "naive_value": naive_hc1_se,
                "exceeds_tolerance": bool(trap_exceeds),
            }
        ],
        "cross_validation": {
            "impl_a": f"pyfixest=={pf.__version__}",
            "impl_b": f"numpy=={np.__version__}+scipy=={scipy.__version__} (explicit FWL + CRV1)",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": "m05-hdfe-cluster",
        "dataset": {
            "path": "eval/datasets/public-synth/core_linear/m05_hdfe.csv",
            "sha256": sha256_file(DATA_PATH),
            "nobs": nobs,
            "clusters": n_clusters,
        },
        "specification": "y ~ policy_intensity + size + leverage | city_id + industry_id + year, vcov=CRV1(city_id)",
        "impl_a": {"library": f"pyfixest=={pf.__version__}", "coef": pf_coef, "se": pf_se},
        "impl_b": {"library": f"numpy=={np.__version__}", "coef": np_coef, "se": np_se},
        "cross_validation": oracle["cross_validation"],
        "naive_traps": oracle["naive_traps"],
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"m05-hdfe-cluster OK: max_abs={max_abs:.3e}, max_rel={max_rel:.3e}, crv1/hc1={pf_se['policy_intensity']/naive_hc1_se:.2f}x")


if __name__ == "__main__":
    main()
