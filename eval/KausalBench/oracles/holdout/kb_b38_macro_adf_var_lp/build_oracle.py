from __future__ import annotations

from pathlib import Path
import sys

import numpy as np
import pandas as pd
from statsmodels.tsa.stattools import adfuller

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_ols_hac,
    dual_ols_hc,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_b38_macro_adf_var_lp"
DATA_PATH = REPO_ROOT / "eval" / "KausalBench" / "datasets" / "public-classic" / "macrodata.csv"
ORACLE_DIR = Path(__file__).resolve().parent


def _manual_adf_stat(series: np.ndarray, lags: int = 4) -> float:
    dy = np.diff(series)
    y_lag1 = series[:-1]
    rows = len(dy) - lags
    Y = dy[lags:]
    cols = [np.ones(rows), y_lag1[lags:]]
    for j in range(1, lags + 1):
        cols.append(dy[lags - j : len(dy) - j])
    X = np.column_stack(cols)
    Q, R = np.linalg.qr(X, mode="reduced")
    beta = np.linalg.solve(R, Q.T @ Y)
    u = Y - X @ beta
    s2 = float((u @ u) / (rows - X.shape[1]))
    se_gamma = float(np.sqrt(s2 * np.linalg.inv(R.T @ R)[1, 1]))
    return float(beta[1] / se_gamma)


def main() -> None:
    df = load_readonly_table(DATA_PATH).sort_values(["year", "quarter"]).reset_index(drop=True)
    ln_gdp = np.log(df["realgdp"].to_numpy(dtype=float))

    # Dual ADF stat
    adf_a = float(adfuller(ln_gdp, maxlag=4, regression="c", autolag=None)[0])
    adf_b = _manual_adf_stat(ln_gdp, lags=4)

    df["ln_gdp"] = ln_gdp
    df["dgdp"] = 400.0 * df["ln_gdp"].diff()
    df["dtbil"] = df["tbilrate"].diff()
    df["dtbil_l1"] = df["dtbil"].shift(1)
    df["dgdp_l1"] = df["dgdp"].shift(1)
    df["dgdp_l2"] = df["dgdp"].shift(2)

    x_cols = ["dtbil", "dtbil_l1", "dgdp_l1", "dgdp_l2"]
    targets = []
    max_abs_all, max_rel_all = cross_diff({"adf": adf_a}, {"adf": adf_b})
    nobs_h0 = 0
    for h in (0, 1, 2):
        y_col = f"dgdp_lead_{h}"
        df[y_col] = df["dgdp"].shift(-h)
        res_h = dual_ols_hac(df, y_col, x_cols, maxlags=4)
        if h == 0:
            nobs_h0 = res_h["nobs"]
        max_abs_all = max(max_abs_all, res_h["max_abs_diff"])
        max_rel_all = max(max_rel_all, res_h["max_rel_diff"])
        targets.append({
            "name": f"lp_h{h}",
            "metric": "coef",
            "value": res_h["coef"]["dtbil"],
            "se": res_h["se"]["dtbil"],
            "rel_tol": 1e-4,
            "abs_tol": 1e-3,
            "se_rel_tol": 2e-3,
            "se_abs_tol": 1e-3,
        })

    # Trap 1: running LP in non-stationary levels (realgdp on tbilrate)
    trap_levels = dual_ols_hac(df, "realgdp", ["tbilrate"], maxlags=4)
    # Trap 2: omitting lag controls at h=0
    trap_nolags = dual_ols_hc(df, "dgdp_lead_0", ["dtbil"], cov_type="HC1")

    c_h0 = targets[0]["value"]
    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": int(nobs_h0),
            "nobs_tolerance": 2,
            "clusters": None,
        },
        "targets": targets,
        "auxiliary_stats": [
            {"name": "adf_stat_ln_realgdp", "value": adf_a, "abs_tol": 1e-3, "rel_tol": 1e-3}
        ],
        "confidence_set": None,
        "required_diagnostics": ["adf_unit_root_checked", "newey_west_hac_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "spurious_levels_regression",
                "label": "未做平稳化差分直接对非平稳 realgdp 水平值回归利率",
                "metric": "coef",
                "target_name": "lp_h0",
                "naive_value": trap_levels["coef"]["tbilrate"],
                "exceeds_tolerance": bool(abs(trap_levels["coef"]["tbilrate"] - c_h0) > 1e-2),
            },
            {
                "trap_id": "omit_lp_lag_controls",
                "label": "局部投影漏放滞后控制项直接双变量回归",
                "metric": "coef",
                "target_name": "lp_h0",
                "naive_value": trap_nolags["coef"]["dtbil"],
                "exceeds_tolerance": bool(abs(trap_nolags["coef"]["dtbil"] - c_h0) > 1e-3),
            },
        ],
        "cross_validation": {
            "impl_a": "statsmodels.adfuller+OLS(HAC,maxlags=4)",
            "impl_b": "numpy_qr_adf+bartlett_newey_west(L=4)",
            "max_abs_diff": max_abs_all,
            "max_rel_diff": max_rel_all,
        },
    }
    assert_precision_and_traps(oracle_doc)
    write_oracle_pair(
        ORACLE_DIR,
        oracle_doc,
        {"case_id": CASE_ID, "input_sha256": {DATA_PATH.name: sha256_file(DATA_PATH)}},
    )


if __name__ == "__main__":
    main()
