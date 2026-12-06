"""Build dual-implementation oracle for kb_b08_fe_re_hausman_munnell."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
import pandas as pd
from linearmodels.panel import PanelOLS, RandomEffects

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, cross_diff, write_oracle_pair

CASE_ID = "kb_b08_fe_re_hausman_munnell"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/munnell.csv").copy()
    df["ln_gsp"] = np.log(df["GSP"])
    df["ln_pcap"] = np.log(df["P_CAP"])
    df["ln_pc"] = np.log(df["PC"])
    df["ln_emp"] = np.log(df["EMP"])
    x_cols = ["ln_pcap", "ln_pc", "ln_emp", "UNEMP"]

    p_df = df.set_index(["STATE", "YR"]).sort_index()
    y_s = p_df["ln_gsp"]
    X_df = p_df[x_cols]
    X_const = X_df.assign(const=1.0)[["const", *x_cols]]

    # Impl A: linearmodels PanelOLS & RandomEffects
    fe_a = PanelOLS(y_s, X_df, entity_effects=True).fit(cov_type="unadjusted")
    re_a = RandomEffects(y_s, X_const).fit(cov_type="unadjusted")
    b_fe_a = fe_a.params[x_cols].to_numpy(float)
    v_fe_a = fe_a.cov.loc[x_cols, x_cols].to_numpy(float)
    b_re_a = re_a.params[x_cols].to_numpy(float)
    v_re_a = re_a.cov.loc[x_cols, x_cols].to_numpy(float)
    diff_a = b_fe_a - b_re_a
    hausman_a = float(diff_a @ np.linalg.inv(v_fe_a - v_re_a) @ diff_a)

    # Impl B: Pure NumPy Within-FE + Swamy-Arora RE GLS
    N = df["STATE"].nunique()
    T = int(len(df) // N)
    n = len(df)
    k = len(x_cols)

    # Within demean
    g = df.groupby("STATE")
    y_w = (df["ln_gsp"] - g["ln_gsp"].transform("mean")).to_numpy(float)
    X_w = np.column_stack([(df[c] - g[c].transform("mean")).to_numpy(float) for c in x_cols])
    xtx_w_inv = np.linalg.inv(X_w.T @ X_w)
    b_fe_b = xtx_w_inv @ (X_w.T @ y_w)
    e_w = y_w - X_w @ b_fe_b
    s2_e = float((e_w @ e_w) / (n - N - k))
    v_fe_b = s2_e * xtx_w_inv

    # Between estimator for sigma_u^2 (Swamy-Arora)
    means = df.groupby("STATE")[["ln_gsp", *x_cols]].mean()
    y_m = means["ln_gsp"].to_numpy(float)
    X_m = np.column_stack([np.ones(N), means[x_cols].to_numpy(float)])
    b_bet, *_ = np.linalg.lstsq(X_m, y_m, rcond=None)
    e_bet = y_m - X_m @ b_bet
    s2_b = float((e_bet @ e_bet) / (N - k - 1))
    s2_u = max(0.0, s2_b - s2_e / T)
    theta = 1.0 - np.sqrt(s2_e / (s2_e + T * s2_u))

    # Quasi-demeaned GLS
    y_q = (df["ln_gsp"] - theta * g["ln_gsp"].transform("mean")).to_numpy(float)
    X_q = np.column_stack(
        [np.full(n, 1.0 - theta)]
        + [(df[c] - theta * g[c].transform("mean")).to_numpy(float) for c in x_cols]
    )
    xtx_q_inv = np.linalg.inv(X_q.T @ X_q)
    b_re_full = xtx_q_inv @ (X_q.T @ y_q)
    e_q = y_q - X_q @ b_re_full
    s2_q = float((e_q @ e_q) / (n - k - 1))
    v_re_b = (s2_q * xtx_q_inv)[1:, 1:]
    b_re_b = b_re_full[1:]
    diff_b = b_fe_b - b_re_b
    hausman_b = float(diff_b @ np.linalg.inv(v_fe_b - v_re_b) @ diff_b)

    vals_a = {
        "fe_pcap": float(b_fe_a[0]),
        "fe_se": float(np.sqrt(v_fe_a[0, 0])),
        "re_pcap": float(b_re_a[0]),
        "hausman": hausman_a,
    }
    vals_b = {
        "fe_pcap": float(b_fe_b[0]),
        "fe_se": float(np.sqrt(v_fe_b[0, 0])),
        "re_pcap": float(b_re_b[0]),
        "hausman": hausman_b,
    }
    max_abs, max_rel = cross_diff(vals_a, vals_b)

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": int(n), "nobs_tolerance": 0, "clusters": int(N)},
        "targets": [
            {
                "name": "ln_pcap",
                "metric": "coef",
                "value": vals_a["fe_pcap"],
                "se": vals_a["fe_se"],
                "rel_tol": 0.01,
                "abs_tol": 1e-3,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-3,
            }
        ],
        "auxiliary_stats": [
            {"name": "hausman_chi2", "value": vals_a["hausman"], "abs_tol": 0.5, "rel_tol": 0.05},
            {"name": "re_ln_pcap", "value": vals_a["re_pcap"], "abs_tol": 1e-3, "rel_tol": 0.01},
        ],
        "confidence_set": None,
        "required_diagnostics": ["hausman_test", "fe_vs_re_comparison"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "use_re_ignoring_hausman",
                "label": "忽略 Hausman 检验拒绝随机效应的结论而误报 RE 系数",
                "metric": "coef",
                "target_name": "ln_pcap",
                "column_slot": None,
                "naive_value": vals_a["re_pcap"],
                "match_abs_tol": 1e-2,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(vals_a["re_pcap"] - vals_a["fe_pcap"]) > max(1e-3, 0.01 * abs(vals_a["fe_pcap"]))),
            }
        ],
        "cross_validation": {
            "impl_a": "linearmodels.PanelOLS+RandomEffects",
            "impl_b": "numpy_within_fe_swamy_arora_re_hausman",
            "max_abs_diff": max_abs,
            "max_rel_diff": max_rel,
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": int(n), "hausman": vals_a["hausman"]})


if __name__ == "__main__":
    main()
