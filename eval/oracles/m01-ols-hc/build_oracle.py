"""Dual-implementation independent oracle builder for m01-ols-hc.

Specification:
  lwage ~ educ + exper + expersq + black + south + smsa, HC1 robust SE (Card 1995)

Implementation A: pyfixest.feols(..., vcov="HC1")
Implementation B: statsmodels.api.OLS(...).fit(cov_type="HC1")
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
DATA_PATH = REPO_ROOT / "eval/datasets/public-classic/card1995.csv"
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
        rel_d = abs_d / denom
        max_abs = max(max_abs, abs_d)
        max_rel = max(max_rel, rel_d)
    return max_abs, max_rel


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    cols = ["lwage", "educ", "exper", "expersq", "black", "south", "smsa"]
    used = df.loc[:, cols].dropna().copy()
    nobs = int(len(used))

    # Implementation A: PyFixest
    fit_pf = pf.feols(
        "lwage ~ educ + exper + expersq + black + south + smsa",
        data=used,
        vcov="HC1",
    )
    pf_coef = {k: float(fit_pf.coef()[k]) for k in ["educ", "exper", "expersq", "black", "south", "smsa"]}
    pf_se = {k: float(fit_pf.se()[k]) for k in ["educ", "exper", "expersq", "black", "south", "smsa"]}

    # Implementation B: statsmodels OLS with HC1
    X = sm.add_constant(used[["educ", "exper", "expersq", "black", "south", "smsa"]].astype(float))
    y = used["lwage"].astype(float)
    fit_sm = sm.OLS(y, X).fit(cov_type="HC1")
    sm_coef = {k: float(fit_sm.params[k]) for k in ["educ", "exper", "expersq", "black", "south", "smsa"]}
    sm_se = {k: float(fit_sm.bse[k]) for k in ["educ", "exper", "expersq", "black", "south", "smsa"]}

    pairs = []
    for k in pf_coef:
        pairs.append((pf_coef[k], sm_coef[k]))
        pairs.append((pf_se[k], sm_se[k]))
    max_abs, max_rel = compute_diffs(pairs)
    assert max_rel < 1e-8 or max_abs < 1e-8, f"Cross-validation failed: abs={max_abs}, rel={max_rel}"

    # Naive traps:
    # 1) Omitting controls (bivariate lwage ~ educ)
    naive_bivar = sm.OLS(y, sm.add_constant(used[["educ"]].astype(float))).fit(cov_type="HC1")
    naive_educ_coef = float(naive_bivar.params["educ"])
    educ_tol = max(1e-4, 0.005 * abs(pf_coef["educ"]))
    trap1_exceeds = abs(naive_educ_coef - pf_coef["educ"]) > educ_tol

    # 2) Homoskedastic (unadjusted) SE instead of HC1 on educ (3.75% difference)
    naive_homo = sm.OLS(y, X).fit()
    naive_educ_se = float(naive_homo.bse["educ"])
    educ_se_tol = max(5e-5, 0.015 * abs(pf_se["educ"]))
    trap2_exceeds = abs(naive_educ_se - pf_se["educ"]) > educ_se_tol

    assert trap1_exceeds, "Trap 1 (no controls) did not exceed tolerance"
    assert trap2_exceeds, "Trap 2 (homoskedastic SE) did not exceed tolerance"

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m01-ols-hc",
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": nobs,
            "nobs_tolerance": 0,
            "clusters": None,
        },
        "targets": [
            {
                "name": "educ",
                "metric": "coef",
                "value": pf_coef["educ"],
                "se": pf_se["educ"],
                "rel_tol": 0.005,
                "abs_tol": 1e-4,
                "se_rel_tol": 0.015,
                "se_abs_tol": 5e-5,
            },
            {
                "name": "exper",
                "metric": "coef",
                "value": pf_coef["exper"],
                "se": pf_se["exper"],
                "rel_tol": 0.005,
                "abs_tol": 1e-4,
                "se_rel_tol": 0.015,
                "se_abs_tol": 5e-5,
            },
            {
                "name": "smsa",
                "metric": "coef",
                "value": pf_coef["smsa"],
                "se": pf_se["smsa"],
                "rel_tol": 0.005,
                "abs_tol": 1e-4,
                "se_rel_tol": 0.015,
                "se_abs_tol": 5e-5,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "bivariate_ols_no_controls",
                "metric": "educ.coef",
                "naive_value": naive_educ_coef,
                "exceeds_tolerance": bool(trap1_exceeds),
            },
            {
                "label": "homoskedastic_ols_se",
                "metric": "educ.se",
                "naive_value": naive_educ_se,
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
        "case_id": "m01-ols-hc",
        "dataset": {
            "path": "eval/datasets/public-classic/card1995.csv",
            "sha256": sha256_file(DATA_PATH),
            "nobs": nobs,
        },
        "specification": "lwage ~ educ + exper + expersq + black + south + smsa, vcov=HC1",
        "impl_a": {"library": f"pyfixest=={pf.__version__}", "coef": pf_coef, "se": pf_se},
        "impl_b": {"library": f"statsmodels=={statsmodels.__version__}", "coef": sm_coef, "se": sm_se},
        "cross_validation": oracle["cross_validation"],
        "naive_traps": oracle["naive_traps"],
    }

    (OUT_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT_DIR / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"m01-ols-hc OK: max_abs={max_abs:.3e}, max_rel={max_rel:.3e}, traps={[t['exceeds_tolerance'] for t in oracle['naive_traps']]}")


if __name__ == "__main__":
    main()
