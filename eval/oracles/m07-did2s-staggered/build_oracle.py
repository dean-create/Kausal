"""Dual-implementation independent oracle builder for m07-did2s-staggered.

Specification:
  Staggered adoption with strong dynamic heterogeneous treatment effects (m07_staggered_het.csv):
    - Overall Gardner (2022) DID2S ATT: first_stage="~ 0 | unit_id + year", second_stage="~ i(treated)", cluster="unit_id"
    - Dynamic Gardner (2022) DID2S event-time effects (e = 0, 1, 2; ref = -1.0): second_stage="~ i(event_time, ref=-1.0)"

Implementation A: pyfixest.did2s(...)
Implementation B: Independent pure-NumPy Gardner two-stage estimator + explicit clustered GMM sandwich
                  (following Gardner 2022 and killstata_harness/engine/tests/oracles/did2s_oracle.py).
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
import pyfixest as pf
from pyfixest.did.did2s import _did2s_vcov

REPO_ROOT = Path(__file__).resolve().parents[3]
DATA_PATH = REPO_ROOT / "eval/datasets/public-synth/core_linear/m07_staggered_het.csv"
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


def fixed_effect_design(frame: pd.DataFrame, entity: str, time: str) -> np.ndarray:
    entities = sorted(frame[entity].unique())
    periods = sorted(frame[time].unique())
    return np.column_stack(
        [
            *(frame[entity].eq(v).to_numpy(dtype=float) for v in entities),
            *(frame[time].eq(v).to_numpy(dtype=float) for v in periods[1:]),
        ]
    )


def manual_gardner_did2s(
    frame: pd.DataFrame,
    y_col: str,
    treat_col: str,
    entity_col: str,
    time_col: str,
    x2: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Independent NumPy Gardner DID2S point estimates + cluster-robust GMM SEs."""
    y = frame[y_col].to_numpy(dtype=float)
    untreated = frame[treat_col].eq(0).to_numpy()
    x1 = fixed_effect_design(frame, entity_col, time_col)

    first_stage = np.linalg.lstsq(x1[untreated], y[untreated], rcond=None)[0]
    first_resid = y - x1 @ first_stage

    x2tx2 = x2.T @ x2
    second_stage = np.linalg.solve(x2tx2, x2.T @ first_resid)
    second_resid = first_resid - x2 @ second_stage

    # Gardner (2022) clustered GMM sandwich
    x10 = x1 * untreated[:, None]
    adjustment = np.linalg.solve(x10.T @ x10, (x2.T @ x1).T).T
    k2 = x2.shape[1]
    cov = np.zeros((k2, k2))
    clusters = frame[entity_col].to_numpy()
    for c in np.unique(clusters):
        mask = clusters == c
        score_num = x2[mask].T @ second_resid[mask] - adjustment @ (x10[mask].T @ first_resid[mask])
        score = np.linalg.solve(x2tx2, score_num)
        cov += np.outer(score, score)
    return second_stage, np.sqrt(np.diag(cov))


def run_pyfixest_did2s_exact(
    df: pd.DataFrame,
    yname: str,
    first_stage: str,
    second_stage: str,
    treatment: str,
    cluster: str,
) -> tuple[pd.Series, pd.Series]:
    """Run PyFixest DID2S pipeline with tight lsqr tolerance (atol=btol=1e-13) for 1e-13 cross-validation."""
    untreated = df.loc[df[treatment] == 0].copy()
    first_fit = pf.feols(f"{yname} {first_stage}", data=untreated, vcov="iid", fixef_rm="none")
    first_fit.fixef(atol=1e-13, btol=1e-13)
    fitted = np.asarray(first_fit.predict(newdata=df)).reshape(-1)
    first_u = df[yname].to_numpy(dtype=float) - fitted

    stage2 = df.copy()
    stage2["__did2s_u1"] = first_u
    second_fit = pf.feols(
        f"__did2s_u1 {second_stage}",
        data=stage2,
        vcov="iid",
        drop_intercept=True,
        fixef_rm="none",
    )
    second_u = np.asarray(second_fit.resid()).reshape(-1)
    vcov, _ = _did2s_vcov(
        data=stage2,
        yname=yname,
        first_stage=first_stage,
        second_stage=second_stage,
        treatment=treatment,
        first_u=first_u.copy(),
        second_u=second_u.copy(),
        cluster=cluster,
    )
    coefs = second_fit.coef()
    ses = pd.Series(np.sqrt(np.diag(vcov)), index=coefs.index)
    return coefs, ses


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    nobs = int(len(df))
    n_clusters = int(df["unit_id"].nunique())

    # --- 1) Overall ATT ---
    # Implementation A: PyFixest DID2S (with tight lsqr tolerance atol=btol=1e-13)
    pf_att_coefs, pf_att_ses = run_pyfixest_did2s_exact(
        df,
        yname="y",
        first_stage="~ 0 | unit_id + year",
        second_stage="~ i(treated)",
        treatment="treated",
        cluster="unit_id",
    )
    att_key = next(k for k in pf_att_coefs.index if "treated" in str(k))
    pf_att_val = float(pf_att_coefs[att_key])
    pf_att_se = float(pf_att_ses[att_key])

    # Auxiliary reference: default pf.did2s() (uses lsqr atol=btol=1e-6)
    pf_att_default = pf.did2s(
        df,
        yname="y",
        first_stage="~ 0 | unit_id + year",
        second_stage="~ i(treated)",
        treatment="treated",
        cluster="unit_id",
    )
    default_att_diff = abs(float(pf_att_default.coef().iloc[0]) - pf_att_val)

    # Implementation B: Pure NumPy Gardner DID2S for overall ATT
    x2_att = df["treated"].to_numpy(dtype=float)[:, None]
    np_att_beta, np_att_se_arr = manual_gardner_did2s(df, "y", "treated", "unit_id", "year", x2_att)
    np_att_val = float(np_att_beta[0])
    np_att_se = float(np_att_se_arr[0])

    # --- 2) Dynamic Event-Time Effects (e = 0, 1, 2; ref = -1.0) ---
    pf_dyn_coefs, pf_dyn_ses = run_pyfixest_did2s_exact(
        df,
        yname="y",
        first_stage="~ 0 | unit_id + year",
        second_stage="~ i(event_time, ref=-1.0)",
        treatment="treated",
        cluster="unit_id",
    )

    rel_vals = sorted(
        df["event_time"].astype(float).unique(),
        key=lambda v: (np.isneginf(v), v),
    )
    included_rels = [v for v in rel_vals if v != -1.0]
    x2_dyn = np.column_stack([df["event_time"].eq(v).to_numpy(dtype=float) for v in included_rels])
    np_dyn_beta, np_dyn_se_arr = manual_gardner_did2s(df, "y", "treated", "unit_id", "year", x2_dyn)

    pairs: list[tuple[float, float]] = [
        (pf_att_val, np_att_val),
        (pf_att_se, np_att_se),
    ]
    dyn_pf_map: dict[int, tuple[float, float]] = {}
    dyn_np_map: dict[int, tuple[float, float]] = {}
    for e in (0, 1, 2):
        idx_np = included_rels.index(float(e))
        key_pf = next(k for k in pf_dyn_coefs.index if str(k).endswith(f"::{float(e)}") or str(k).endswith(f"::{e}"))
        v_pf, s_pf = float(pf_dyn_coefs[key_pf]), float(pf_dyn_ses[key_pf])
        v_np, s_np = float(np_dyn_beta[idx_np]), float(np_dyn_se_arr[idx_np])
        dyn_pf_map[e] = (v_pf, s_pf)
        dyn_np_map[e] = (v_np, s_np)
        pairs.extend([(v_pf, v_np), (s_pf, s_np)])

    max_abs, max_rel = compute_diffs(pairs)
    assert max_rel < 1e-8 or max_abs < 1e-8, f"Cross-validation failed: abs={max_abs}, rel={max_rel}"

    # Naive trap: Static TWFE under staggered dynamic heterogeneous treatment effects
    naive_twfe = pf.feols("y ~ treated | unit_id + year", data=df, vcov={"CRV1": "unit_id"})
    naive_twfe_val = float(naive_twfe.coef()["treated"])
    att_tol = max(1e-2, 0.01 * abs(pf_att_val))
    trap_exceeds = abs(naive_twfe_val - pf_att_val) > att_tol
    assert trap_exceeds, f"Static TWFE trap did not exceed tolerance: twfe={naive_twfe_val}, did2s={pf_att_val}"

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m07-did2s-staggered",
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": n_clusters,
        },
        "targets": [
            {
                "name": "att",
                "metric": "coef",
                "value": pf_att_val,
                "se": pf_att_se,
                "rel_tol": 0.01,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-2,
            },
            {
                "name": "event_0",
                "metric": "coef",
                "value": dyn_pf_map[0][0],
                "se": dyn_pf_map[0][1],
                "rel_tol": 0.01,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-2,
            },
            {
                "name": "event_1",
                "metric": "coef",
                "value": dyn_pf_map[1][0],
                "se": dyn_pf_map[1][1],
                "rel_tol": 0.01,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-2,
            },
            {
                "name": "event_2",
                "metric": "coef",
                "value": dyn_pf_map[2][0],
                "se": dyn_pf_map[2][1],
                "rel_tol": 0.01,
                "abs_tol": 1e-2,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-2,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "static_twfe_negative_weight_bias",
                "metric": "att.coef",
                "naive_value": naive_twfe_val,
                "exceeds_tolerance": bool(trap_exceeds),
            }
        ],
        "cross_validation": {
            "impl_a": f"pyfixest=={pf.__version__} (did2s)",
            "impl_b": f"numpy=={np.__version__} (independent Gardner 2-stage GMM)",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": "m07-did2s-staggered",
        "dataset": {
            "path": "eval/datasets/public-synth/core_linear/m07_staggered_het.csv",
            "sha256": sha256_file(DATA_PATH),
            "nobs": nobs,
            "clusters": n_clusters,
        },
        "specification": "Gardner (2022) DID2S: first_stage ~ 0 | unit_id + year, second_stage ATT & event_time (ref=-1), cluster=unit_id",
        "impl_a": {
            "att": {"value": pf_att_val, "se": pf_att_se},
            "dynamic": {str(e): {"value": v[0], "se": v[1]} for e, v in dyn_pf_map.items()},
        },
        "impl_b": {
            "att": {"value": np_att_val, "se": np_att_se},
            "dynamic": {str(e): {"value": v[0], "se": v[1]} for e, v in dyn_np_map.items()},
        },
        "aux_default_pf_did2s_att_abs_diff": default_att_diff,
        "cross_validation": oracle["cross_validation"],
        "naive_traps": oracle["naive_traps"],
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"m07-did2s-staggered OK: max_abs={max_abs:.3e}, max_rel={max_rel:.3e}, did2s_att={pf_att_val:.4f} vs twfe={naive_twfe_val:.4f}")


if __name__ == "__main__":
    main()
