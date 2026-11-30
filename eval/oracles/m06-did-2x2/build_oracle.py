"""Dual-implementation independent oracle builder for m06-did-2x2.

Specification:
  Card & Krueger (1994) public long-format 2x2 DID (card_krueger_public_long.csv):
    fte ~ treated * t, clustered CRV1 by store survey row (source_row, 410 clusters)

Implementation A: pyfixest.feols("fte ~ treated * t", vcov={"CRV1": "source_row"})
Implementation B: statsmodels.api.OLS(...).fit(cov_type="cluster", groups=source_row)
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pandas as pd
import pyfixest as pf
import statsmodels
import statsmodels.api as sm

REPO_ROOT = Path(__file__).resolve().parents[3]
DATA_PATH = REPO_ROOT / "eval/datasets/public-classic/card_krueger_public_long.csv"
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


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    used = df.loc[:, ["fte", "treated", "t", "source_row"]].dropna().copy()
    nobs = int(len(used))
    n_clusters = int(used["source_row"].nunique())

    # Implementation A: PyFixest
    fit_pf = pf.feols("fte ~ treated * t", data=used, vcov={"CRV1": "source_row"})
    pf_coef = {
        "Intercept": float(fit_pf.coef()["Intercept"]),
        "treated": float(fit_pf.coef()["treated"]),
        "t": float(fit_pf.coef()["t"]),
        "treated:t": float(fit_pf.coef()["treated:t"]),
    }
    pf_se = {
        "Intercept": float(fit_pf.se()["Intercept"]),
        "treated": float(fit_pf.se()["treated"]),
        "t": float(fit_pf.se()["t"]),
        "treated:t": float(fit_pf.se()["treated:t"]),
    }

    # Implementation B: statsmodels OLS with cluster CRV1
    X_df = pd.DataFrame(
        {
            "Intercept": 1.0,
            "treated": used["treated"].astype(float),
            "t": used["t"].astype(float),
            "treated:t": (used["treated"] * used["t"]).astype(float),
        }
    )
    y = used["fte"].astype(float)
    fit_sm = sm.OLS(y, X_df).fit(
        cov_type="cluster",
        cov_kwds={"groups": used["source_row"].to_numpy(), "use_correction": True, "df_correction": True},
    )
    sm_coef = {k: float(fit_sm.params[k]) for k in pf_coef}
    sm_se = {k: float(fit_sm.bse[k]) for k in pf_se}

    pairs = [(pf_coef[k], sm_coef[k]) for k in pf_coef] + [(pf_se[k], sm_se[k]) for k in pf_se]
    max_abs, max_rel = compute_diffs(pairs)
    assert max_rel < 1e-8 or max_abs < 1e-8, f"Cross-validation failed: abs={max_abs}, rel={max_rel}"

    # Naive traps:
    # 1) Post-period only cross-sectional difference (t == 1: fte ~ treated)
    post_df = used.loc[used["t"] == 1].copy()
    post_ols = sm.OLS(post_df["fte"].astype(float), sm.add_constant(post_df[["treated"]].astype(float))).fit(
        cov_type="HC1"
    )
    naive_post_diff = float(post_ols.params["treated"])
    did_val = pf_coef["treated:t"]
    did_se = pf_se["treated:t"]
    did_tol = max(1e-3, 0.01 * abs(did_val))
    trap1_exceeds = abs(naive_post_diff - did_val) > did_tol

    # 2) Ignoring store clustering (HC1 SE on treated:t is inflated by +37% because within-store pairing is ignored)
    fit_hc1 = sm.OLS(y, X_df).fit(cov_type="HC1")
    naive_hc1_se = float(fit_hc1.bse["treated:t"])
    se_tol = max(5e-3, 0.05 * abs(did_se))
    trap2_exceeds = abs(naive_hc1_se - did_se) > se_tol

    assert trap1_exceeds and trap2_exceeds

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m06-did-2x2",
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
                "name": "treated:t",
                "metric": "coef",
                "value": did_val,
                "se": did_se,
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 5e-3,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "post_period_only_cross_section_diff",
                "metric": "treated:t.coef",
                "naive_value": naive_post_diff,
                "exceeds_tolerance": bool(trap1_exceeds),
            },
            {
                "label": "unclustered_hc1_se",
                "metric": "treated:t.se",
                "naive_value": naive_hc1_se,
                "exceeds_tolerance": bool(trap2_exceeds),
            },
        ],
        "cross_validation": {
            "impl_a": f"pyfixest=={pf.__version__}",
            "impl_b": f"statsmodels=={statsmodels.__version__}",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }

    provenance = {
        "case_id": "m06-did-2x2",
        "dataset": {
            "path": "eval/datasets/public-classic/card_krueger_public_long.csv",
            "sha256": sha256_file(DATA_PATH),
            "nobs": nobs,
            "clusters": n_clusters,
        },
        "specification": "fte ~ treated * t, vcov=CRV1(source_row)",
        "impl_a": {"library": f"pyfixest=={pf.__version__}", "coef": pf_coef, "se": pf_se},
        "impl_b": {"library": f"statsmodels=={statsmodels.__version__}", "coef": sm_coef, "se": sm_se},
        "cross_validation": oracle["cross_validation"],
        "naive_traps": oracle["naive_traps"],
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"m06-did-2x2 OK: max_abs={max_abs:.3e}, max_rel={max_rel:.3e}, did={did_val:.4f} (SE={did_se:.4f}), post_only={naive_post_diff:.4f}")


if __name__ == "__main__":
    main()
