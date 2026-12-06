from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
from linearmodels.panel import PanelOLS, RandomEffects

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(REPO))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.oracles.core._core_lib import (
    assert_precision_and_traps,
    cross_diff,
    dual_feols_cluster,
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_d11_munnell_panel_chain"
ORACLE_DIR = Path(__file__).resolve().parent


def dual_re_balanced(df: pd.DataFrame, y_col: str, x_cols: list[str], entity_col: str, time_col: str) -> dict:
    """Dual impl for balanced panel Random Effects: linearmodels.RandomEffects vs explicit Swamy-Arora FGLS."""
    work = df[[entity_col, time_col, y_col, *x_cols]].dropna().copy()
    p_df = work.set_index([entity_col, time_col])
    exog = p_df[x_cols].copy()
    exog.insert(0, "const", 1.0)
    fit_a = RandomEffects(p_df[y_col], exog).fit(cov_type="unadjusted")
    coef_a = {c: float(fit_a.params[c]) for c in x_cols}
    se_a = {c: float(fit_a.std_errors[c]) for c in x_cols}

    # Impl B: Explicit Swamy-Arora balanced FGLS matching linearmodels variance components
    T = int(work.groupby(entity_col)[time_col].count().iloc[0])
    N = int(work[entity_col].nunique())
    n = len(work)
    k = len(x_cols)

    # Within residuals for sigma_e^2
    g = work.groupby(entity_col)
    y_w = (work[y_col] - g[y_col].transform("mean")).to_numpy(dtype=float)
    X_w = np.column_stack([(work[c] - g[c].transform("mean")).to_numpy(dtype=float) for c in x_cols])
    b_fe, *_ = np.linalg.lstsq(X_w, y_w, rcond=None)
    e_w = y_w - X_w @ b_fe
    s2_e = float((e_w @ e_w) / (n - N - k))

    # Between residuals for sigma_b^2
    bm = work.groupby(entity_col)[[y_col, *x_cols]].mean()
    y_b = bm[y_col].to_numpy(dtype=float)
    X_b = np.column_stack([np.ones(N), bm[x_cols].to_numpy(dtype=float)])
    b_be, *_ = np.linalg.lstsq(X_b, y_b, rcond=None)
    e_b = y_b - X_b @ b_be
    s2_b = float((e_b @ e_b) / (N - (k + 1)))
    s2_u = max(0.0, s2_b - s2_e / T)
    theta = 1.0 - np.sqrt(s2_e / (s2_e + T * s2_u))

    y_gls = (work[y_col] - theta * g[y_col].transform("mean")).to_numpy(dtype=float)
    X_gls = np.column_stack(
        [np.full(n, 1.0 - theta)]
        + [(work[c] - theta * g[c].transform("mean")).to_numpy(dtype=float) for c in x_cols]
    )
    xtx_inv = np.linalg.inv(X_gls.T @ X_gls)
    b_re = xtx_inv @ (X_gls.T @ y_gls)
    u_gls = y_gls - X_gls @ b_re
    s2_gls = float((u_gls @ u_gls) / (n - (k + 1)))
    se_re = np.sqrt(np.diag(s2_gls * xtx_inv))

    coef_b = {c: float(b_re[i + 1]) for i, c in enumerate(x_cols)}
    se_b = {c: float(se_re[i + 1]) for i, c in enumerate(x_cols)}

    all_a = {f"c_{c}": v for c, v in coef_a.items()} | {f"s_{c}": v for c, v in se_a.items()}
    all_b = {f"c_{c}": v for c, v in coef_b.items()} | {f"s_{c}": v for c, v in se_b.items()}
    max_abs, max_rel = cross_diff(all_a, all_b)

    # Classic Hausman stat (FE unadjusted vs RE unadjusted)
    fit_fe_unadj = PanelOLS(p_df[y_col], p_df[x_cols], entity_effects=True).fit(cov_type="unadjusted")
    diff = fit_fe_unadj.params[x_cols].to_numpy() - fit_a.params[x_cols].to_numpy()
    v_diff = fit_fe_unadj.cov.loc[x_cols, x_cols].to_numpy() - fit_a.cov.loc[x_cols, x_cols].to_numpy()
    hausman_stat = float(diff @ np.linalg.pinv(v_diff) @ diff)

    return {
        "nobs": n,
        "clusters": N,
        "coef": coef_a,
        "se": se_a,
        "hausman_stat": hausman_stat,
        "max_abs_diff": max_abs,
        "max_rel_diff": max_rel,
    }


def main() -> None:
    df = load_readonly_table("datasets/public-classic/munnell.csv").copy()
    df["ln_gsp"] = np.log(df["GSP"])
    df["ln_pcap"] = np.log(df["P_CAP"])
    df["ln_pc"] = np.log(df["PC"])
    df["ln_emp"] = np.log(df["EMP"])
    df["unemp"] = df["UNEMP"].astype(float)

    x_cols = ["ln_pcap", "ln_pc", "ln_emp", "unemp"]
    c1 = dual_ols_hc(df, "ln_gsp", x_cols, cov_type="HC1")
    c2 = dual_re_balanced(df, "ln_gsp", x_cols, "STATE", "YR")
    c3 = dual_feols_cluster(df, "ln_gsp", x_cols, ["STATE"], "STATE")
    c4 = dual_feols_cluster(df, "ln_gsp", x_cols, ["STATE", "YR"], "STATE")

    max_abs = max(c["max_abs_diff"] for c in (c1, c2, c3, c4))
    max_rel = max(c["max_rel_diff"] for c in (c1, c2, c3, c4))

    def _col(slot_id: str, label: str, r: dict) -> dict:
        return {
            "slot_id": slot_id,
            "label": label,
            "sample": {"nobs": r["nobs"], "nobs_tolerance": 0, "clusters": r["clusters"]},
            "targets": [
                {
                    "name": "ln_pcap",
                    "metric": "coef",
                    "value": r["coef"]["ln_pcap"],
                    "se": r["se"]["ln_pcap"],
                    "rel_tol": 1e-2,
                    "abs_tol": 2e-3,
                    "se_rel_tol": 5e-2,
                    "se_abs_tol": 5e-3,
                }
            ],
        }

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": c3["nobs"], "nobs_tolerance": 0, "clusters": c3["clusters"]},
        "targets": [],
        "columns": [
            _col("col1_ols", "Pooled OLS (HC1)", c1),
            _col("col2_re", "Random Effects (GLS)", c2),
            _col("col3_fe", "State FE (CRV1)", c3),
            _col("col4_twfe", "State + Year TWFE (CRV1)", c4),
        ],
        "sample_lineage": [{"step": "balanced_panel_rows", "nobs": int(len(df)), "tol": 0}],
        "auxiliary_stats": [
            {"name": "hausman_chi2", "value": float(c2["hausman_stat"]), "abs_tol": 1.0, "rel_tol": 0.05}
        ],
        "published_benchmark": None,
        "confidence_set": None,
        "required_diagnostics": ["hausman_test", "cluster_count"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "ols_positive_vs_fe_negative_public_capital",
                "label": "混合 OLS 得出显著为正的公共资本弹性而忽略州固定效应导致符号反转",
                "metric": "coef",
                "target_name": "ln_pcap",
                "column_slot": "col3_fe",
                "naive_value": float(c1["coef"]["ln_pcap"]),
                "match_abs_tol": 2e-3,
                "match_rel_tol": 1e-2,
                "exceeds_tolerance": bool(
                    abs(c1["coef"]["ln_pcap"] - c3["coef"]["ln_pcap"])
                    > max(2e-3, 1e-2 * abs(c3["coef"]["ln_pcap"]))
                ),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.OLS + linearmodels.RandomEffects + pyfixest.feols",
            "impl_b": "numpy_qr_hc1 + swamy_arora_fgls + pyhdfe_fwl_crv1",
            "max_abs_diff": float(max_abs),
            "max_rel_diff": float(max_rel),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "builder": "build_oracle.py"})


if __name__ == "__main__":
    main()
