"""Build dual-implementation oracle for kb_d05_wage_panel_progressive_chain."""
from __future__ import annotations
from pathlib import Path
import sys
import numpy as np
from linearmodels.panel import PanelOLS, RandomEffects

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, cross_diff, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_d05_wage_panel_progressive_chain"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table("datasets/public-classic/wage_panel.csv").copy()
    x_cols = ["union", "married", "exper", "expersq"]

    c1 = dual_ols_hc(df, "lwage", x_cols, cov_type="HC1")

    # Col 2: RE dual impl (linearmodels vs NumPy Swamy-Arora GLS) + Hausman
    p_df = df.set_index(["nr", "year"]).sort_index()
    y_s = p_df["lwage"]
    X_df = p_df[x_cols]
    X_const = X_df.assign(const=1.0)[["const", *x_cols]]
    fe_unadj = PanelOLS(y_s, X_df, entity_effects=True).fit(cov_type="unadjusted")
    re_a = RandomEffects(y_s, X_const).fit(cov_type="unadjusted")
    diff_a = fe_unadj.params[x_cols].to_numpy(float) - re_a.params[x_cols].to_numpy(float)
    hausman_a = float(diff_a @ np.linalg.inv(fe_unadj.cov.loc[x_cols, x_cols].to_numpy(float) - re_a.cov.loc[x_cols, x_cols].to_numpy(float)) @ diff_a)

    # Pure NumPy Swamy-Arora RE
    N = df["nr"].nunique()
    T = int(len(df) // N)
    n = len(df)
    k = len(x_cols)
    g = df.groupby("nr")
    y_w = (df["lwage"] - g["lwage"].transform("mean")).to_numpy(float)
    X_w = np.column_stack([(df[c] - g[c].transform("mean")).to_numpy(float) for c in x_cols])
    b_fe_b = np.linalg.solve(X_w.T @ X_w, X_w.T @ y_w)
    e_w = y_w - X_w @ b_fe_b
    s2_e = float((e_w @ e_w) / (n - N - k))
    v_fe_b = s2_e * np.linalg.inv(X_w.T @ X_w)

    means = df.groupby("nr")[["lwage", *x_cols]].mean()
    y_m = means["lwage"].to_numpy(float)
    X_m = np.column_stack([np.ones(N), means[x_cols].to_numpy(float)])
    b_bet, *_ = np.linalg.lstsq(X_m, y_m, rcond=None)
    e_bet = y_m - X_m @ b_bet
    s2_b = float((e_bet @ e_bet) / (N - k - 1))
    s2_u = max(0.0, s2_b - s2_e / T)
    theta = 1.0 - np.sqrt(s2_e / (s2_e + T * s2_u))

    y_q = (df["lwage"] - theta * g["lwage"].transform("mean")).to_numpy(float)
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

    re_abs, re_rel = cross_diff(
        {"c": float(re_a.params["union"]), "s": float(re_a.std_errors["union"]), "h": hausman_a},
        {"c": float(b_re_b[0]), "s": float(np.sqrt(v_re_b[0, 0])), "h": hausman_b},
    )

    c3 = dual_feols_cluster(df, "lwage", x_cols, fe_cols=["nr"], cluster_col="nr")
    c4 = dual_feols_cluster(df, "lwage", ["union", "married", "expersq"], fe_cols=["nr", "year"], cluster_col="nr")

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": None,
        "targets": [],
        "columns": [
            {
                "slot_id": "col_1",
                "label": "Pooled OLS (HC1)",
                "sample": {"nobs": c1["nobs"], "nobs_tolerance": 0, "clusters": None},
                "targets": [{"name": "union", "metric": "coef", "value": c1["coef"]["union"], "se": c1["se"]["union"], "rel_tol": 0.01, "abs_tol": 1e-3, "se_rel_tol": 0.05, "se_abs_tol": 1e-3}],
            },
            {
                "slot_id": "col_2",
                "label": "Random Effects (Swamy-Arora GLS)",
                "sample": {"nobs": int(n), "nobs_tolerance": 0, "clusters": int(N)},
                "targets": [{"name": "union", "metric": "coef", "value": float(re_a.params["union"]), "se": float(re_a.std_errors["union"]), "rel_tol": 0.01, "abs_tol": 1e-3, "se_rel_tol": 0.05, "se_abs_tol": 1e-3}],
            },
            {
                "slot_id": "col_3",
                "label": "Individual FE (Cluster nr)",
                "sample": {"nobs": c3["nobs"], "nobs_tolerance": 0, "clusters": c3["clusters"]},
                "targets": [{"name": "union", "metric": "coef", "value": c3["coef"]["union"], "se": c3["se"]["union"], "rel_tol": 0.01, "abs_tol": 1e-3, "se_rel_tol": 0.05, "se_abs_tol": 1e-3}],
            },
            {
                "slot_id": "col_4",
                "label": "Two-way FE nr+year (Cluster nr)",
                "sample": {"nobs": c4["nobs"], "nobs_tolerance": 0, "clusters": c4["clusters"]},
                "targets": [{"name": "union", "metric": "coef", "value": c4["coef"]["union"], "se": c4["se"]["union"], "rel_tol": 0.01, "abs_tol": 1e-3, "se_rel_tol": 0.05, "se_abs_tol": 1e-3}],
            },
        ],
        "sample_lineage": [
            {"step": "raw_wage_panel", "nobs": int(len(df)), "tol": 0},
            {"step": "twfe_estimation", "nobs": int(c4["nobs"]), "tol": 0},
        ],
        "auxiliary_stats": [
            {"name": "hausman_chi2", "value": hausman_a, "abs_tol": 0.5, "rel_tol": 0.05},
        ],
        "confidence_set": None,
        "required_diagnostics": ["hausman_test", "fe_absorption_exper", "cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "col4_uses_pooled_ols",
                "label": "在双向固定效应列误报混池 OLS 工会溢价系数",
                "metric": "coef",
                "target_name": "union",
                "column_slot": "col_4",
                "naive_value": c1["coef"]["union"],
                "match_abs_tol": 0.01,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(c1["coef"]["union"] - c4["coef"]["union"]) > 0.01),
            }
        ],
        "cross_validation": {
            "impl_a": "statsmodels.OLS+linearmodels.RandomEffects+pyfixest.feols",
            "impl_b": "numpy_qr_hc1+numpy_swamy_arora_re+pyhdfe_fwl_crv1",
            "max_abs_diff": max(c1["max_abs_diff"], re_abs, c3["max_abs_diff"], c4["max_abs_diff"]),
            "max_rel_diff": max(c1["max_rel_diff"], re_rel, c3["max_rel_diff"], c4["max_rel_diff"]),
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": int(n), "hausman": hausman_a})


if __name__ == "__main__":
    main()
