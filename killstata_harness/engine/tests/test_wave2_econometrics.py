"""Wave 2 Track A 计量引擎与数值正确性回归测试（覆盖 M-01, M-04, M-05, M-06, M-07, M-09, M-10, M-11, M-12, M-14）。"""
from __future__ import annotations

from dataclasses import replace
import importlib.util
import json
import math
from pathlib import Path
import tempfile
from unittest.mock import patch

import numpy as np
import pandas as pd
import pytest

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.sdk_econometrics import (
    dual_verify,
    fit_did_twfe,
    fit_discrete_count,
    fit_fe,
    fit_iv_2sls,
    fit_ols,
    fit_panel,
    fit_rdd,
    fit_staggered_did,
    wild_cluster_bootstrap,
)
from killstata_econometrics_engine.sdk_features import winsorize
from killstata_econometrics_engine.spec_curve import run_spec_curve


def _load_module(rel_path: str, name: str):
    path = Path(__file__).parents[1] / rel_path
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_m01_did2s_se_matches_vcov_and_dual_verify_rejects_stale_se() -> None:
    rng = np.random.default_rng(20261215)
    rows = []
    for i in range(45):
        cohort = 2020 if i < 15 else (2022 if i < 30 else np.inf)
        u_i = float(rng.normal(0.0, 1.0))
        cl_shock = float(rng.normal(0.0, 2.5))
        for t in range(2018, 2025):
            rel = float(t - cohort) if np.isfinite(cohort) else -np.inf
            treat = 1 if (np.isfinite(cohort) and t >= cohort) else 0
            tau = 1.5 + cl_shock if treat else 0.0
            y = u_i + 0.2 * (t - 2018) + tau + float(rng.normal(0.0, 0.25))
            rows.append({"firm": i, "year": t, "rel_time": rel, "treat": treat, "y": y})
    df = pd.DataFrame(rows)

    # 1. Static DID2S: SE matches sqrt(diag(vcov)) and is much larger than naive Stage-2 IID SE
    res = fit_staggered_did(df, "y", "firm", "year", estimator="did2s", treatment="treat", cluster="firm", cross_check=True)
    vcov_se = float(np.sqrt(np.diag(np.asarray(res.vcov_matrix, dtype=float)))[0])
    assert abs(res.std_errors[0] - vcov_se) < 1e-12
    assert res.cross_check_report["verified"] is True
    assert res.cross_check_report["se_max_abs_diff"] < 1e-10

    # Compare against naive Stage-2 IID SE (before Gardner GMM vcov update)
    iid_se = float(np.std(res.model.resid(), ddof=1) / math.sqrt(int(df["treat"].sum())))
    assert res.std_errors[0] > 2.5 * iid_se

    # 2. pyfixest/runner.py fit_did2s_preserving_singletons immediately refreshes coeftable
    pf_runner = _load_module("python/pyfixest/runner.py", "wave2_pyfixest_runner")
    fit_r = pf_runner.fit_did2s_preserving_singletons(df, "y", "~ 0 | firm + year", "~ i(treat)", "treat", "firm")
    assert abs(float(fit_r.coeftable.se[0]) - float(np.sqrt(np.diag(fit_r.variance_covariance.vcov))[0])) < 1e-12

    # 3. dual_verify rejects stale 5x-underestimated SE even when point estimate is exact
    stale = replace(
        res,
        std_errors=[res.std_errors[0] / 5.0],
        ci_low=[res.estimates[0] - 0.5],
        ci_high=[res.estimates[0] + 0.5],
        _verify_context=dict(res._verify_context),
    )
    rep_stale = dual_verify(stale, data=df)
    assert rep_stale["verified"] is False
    assert rep_stale["numeric_verified"] is False
    assert rep_stale["se_max_abs_diff"] is not None and rep_stale["se_max_abs_diff"] > 0.1
    assert rep_stale["se_max_rel_diff"] is not None and rep_stale["se_max_rel_diff"] > 0.5

    # 4. Relative SE diff catches 5x underestimate even on tiny-scale SE (~1e-5)
    df_tiny = df.assign(y=df["y"] * 1e-4)
    res_tiny = fit_staggered_did(df_tiny, "y", "firm", "year", estimator="did2s", treatment="treat", cluster="firm", cross_check=True)
    assert res_tiny.cross_check_report["verified"] is True
    stale_tiny = replace(
        res_tiny,
        std_errors=[res_tiny.std_errors[0] / 5.0],
        ci_low=[res_tiny.estimates[0] - 1.0],
        ci_high=[res_tiny.estimates[0] + 1.0],
        _verify_context=dict(res_tiny._verify_context),
    )
    rep_tiny = dual_verify(stale_tiny, data=df_tiny)
    assert rep_tiny["verified"] is False
    assert rep_tiny["se_max_rel_diff"] is not None and rep_tiny["se_max_rel_diff"] > 0.5


def test_m04_spec_curve_nan_notin_inf_winsor_and_nested_fe_cluster_se(tmp_path: Path) -> None:
    rng = np.random.default_rng(20261216)
    rows = []
    for fid in range(30):
        reg = "east" if fid < 15 else ("west" if fid < 25 else None)
        for yr in range(2018, 2022):  # T=4 -> +C(firm) inflates CRV1 SE by ~15%
            x = float(rng.normal())
            y = 1.0 + 2.0 * x + 0.5 * fid + 0.3 * yr + float(rng.normal(0.0, 0.4))
            rows.append({"firm": f"F{fid:02d}", "year": yr, "region": reg, "x": x, "y": y})
    df_clean = pd.DataFrame(rows)
    p_clean = tmp_path / "clean.csv"
    df_clean.to_csv(p_clean, index=False)

    # 1. notin & != must NOT flip NaN to True
    res_sub = run_spec_curve(
        p_clean,
        y="y",
        treatment="x",
        fe_sets=[[]],
        cluster_vars=[None],
        subsamples=[
            {"label": "notin_east", "column": "region", "op": "notin", "value": ["east"]},
            {"label": "neq_east", "column": "region", "op": "!=", "value": "east"},
        ],
        estimators=["feols"],
    )
    by_sub = {p["dimensions"]["subsample"]: p for p in res_sub["points"]}
    # Only the 10 "west" firms * 4 years = 40 rows; the 5 None/NaN firms (20 rows) must be excluded
    assert by_sub["notin_east"]["nobs"] == 40
    assert by_sub["neq_east"]["nobs"] == 40

    # 2. +-inf rows must be dropped BEFORE winsorizing (never clipped into estimation sample)
    df_inf = pd.concat(
        [
            df_clean,
            pd.DataFrame([
                {"firm": "F98", "year": 2018, "region": "east", "x": 1.0, "y": np.inf},
                {"firm": "F99", "year": 2019, "region": "east", "x": -np.inf, "y": 2.0},
            ]),
        ],
        ignore_index=True,
    )
    p_inf = tmp_path / "with_inf.csv"
    df_inf.to_csv(p_inf, index=False)
    r_inf = run_spec_curve(p_inf, y="y", treatment="x", fe_sets=[[]], cluster_vars=[None], winsor_levels=[0.0, 0.05], estimators=["feols"])
    r_ref = run_spec_curve(p_clean, y="y", treatment="x", fe_sets=[[]], cluster_vars=[None], winsor_levels=[0.0, 0.05], estimators=["feols"])
    for w_lvl in (0.0, 0.05):
        p1 = next(p for p in r_inf["points"] if p["dimensions"]["winsor"] == w_lvl)
        p2 = next(p for p in r_ref["points"] if p["dimensions"]["winsor"] == w_lvl)
        assert p1["nobs"] == len(df_clean) == p2["nobs"]
        assert abs(p1["estimate"] - p2["estimate"]) < 1e-12

    # 3. estimator="ols" with nested FE + clustering must NOT suffer +C(fe) SE inflation
    r_fe = run_spec_curve(
        p_clean,
        y="y",
        treatment="x",
        fe_sets=[["firm"]],
        cluster_vars=["firm"],
        winsor_levels=[0.0],
        estimators=["feols", "ols"],
    )
    by_est = {p["dimensions"]["estimator"]: p for p in r_fe["points"]}
    assert abs(by_est["ols"]["estimate"] - by_est["feols"]["estimate"]) < 1e-12
    assert abs(by_est["ols"]["stdError"] - by_est["feols"]["stdError"]) < 1e-12


def test_m05_fit_panel_fd_cluster_axes_counts_and_sample_mask_save() -> None:
    rng = np.random.default_rng(20261217)
    rows = []
    for i in range(10):
        for yr in range(2018, 2023):
            x = float(rng.normal())
            y = 1.0 + 1.8 * x + 0.4 * i + 0.5 * (yr - 2018) + float(rng.normal(0.0, 0.3))
            rows.append({"ent": f"E{i}", "year": yr, "x": x, "y": y})
    # Entity with NO consecutive years -> present in pre-diff work, absent in post-diff sample
    rows.append({"ent": "E_GAP", "year": 2018, "x": 0.5, "y": 2.0})
    rows.append({"ent": "E_GAP", "year": 2020, "x": 1.2, "y": 3.5})
    df = pd.DataFrame(rows)

    fd_ent = fit_panel(df, "y", ["x"], entity="ent", time="year", model_type="fd", cov_type="clustered", cluster_entity=True, cluster_time=False, cross_check=True)
    assert fd_ent.nobs == 40
    assert sum(fd_ent.sample_mask) == 40
    assert len(fd_ent.sample_mask) == len(df)
    assert fd_ent.clusters["variables"] == ["ent"]
    assert fd_ent.clusters["counts"] == {"ent": 10}  # excludes E_GAP

    # Saving FD result preserves sample.mask (no silent drop!)
    with tempfile.TemporaryDirectory() as td:
        out_p = Path(td) / "fd.json"
        fd_ent.save(out_p, data=df, label="fd_ent")
        saved = json.loads(out_p.read_text(encoding="utf-8"))
        assert saved["sample"]["mask"] is not None
        assert len(saved["sample"]["mask"]) == len(df)
        assert sum(saved["sample"]["mask"]) == 40

    fd_time = fit_panel(df, "y", ["x"], entity="ent", time="year", model_type="fd", cov_type="clustered", cluster_entity=False, cluster_time=True, cross_check=True)
    assert fd_time.clusters["variables"] == ["year"]
    assert fd_time.clusters["counts"] == {"year": 4}  # 2019..2022 only (post-diff)
    assert abs(fd_time.std_errors[0] - fd_ent.std_errors[0]) > 1e-4

    fd_tw = fit_panel(df, "y", ["x"], entity="ent", time="year", model_type="fd", cov_type="clustered", cluster_entity=True, cluster_time=True, cross_check=True)
    assert fd_tw.clusters["variables"] == ["ent", "year"]
    assert fd_tw.clusters["counts"] == {"ent": 10, "year": 4}
    assert math.isfinite(fd_tw.std_errors[0]) and fd_tw.std_errors[0] > 0.0

    # Both cluster flags False under cov_type="clustered" is rejected
    with pytest.raises(EngineError) as exc_info:
        fit_panel(df, "y", ["x"], entity="ent", time="year", model_type="fd", cov_type="clustered", cluster_entity=False, cluster_time=False)
    assert exc_info.value.code == "INVALID_ARGUMENT"

    # 2-period panel -> only 1 post-diff period -> cluster_time=True rejected cleanly
    df_2p = df.loc[df["year"].isin([2018, 2019]) & (df["ent"] != "E_GAP")].copy()
    with pytest.raises(EngineError) as exc_2p:
        fit_panel(df_2p, "y", ["x"], entity="ent", time="year", model_type="fd", cov_type="clustered", cluster_entity=False, cluster_time=True)
    assert exc_2p.value.code == "INVALID_ARGUMENT"


def test_m06_fit_panel_re_time_effects_matches_hausman_and_dual_verify() -> None:
    rng = np.random.default_rng(20261218)
    n_ent, n_t = 35, 6
    rows = []
    for i in range(n_ent):
        u_i = float(rng.normal(0.0, 1.0))
        x_ent = float(rng.normal(0.0, 1.5))  # 独立于 u_i 的组间变异，使 RE 相对 FE 有真实效率优势
        for t in range(n_t):
            t_shock = 4.0 * t
            x = x_ent + 0.8 * t_shock + float(rng.normal(0.0, 0.8))
            y = 2.0 + 1.5 * x + u_i + 3.0 * t_shock + float(rng.normal(0.0, 0.5))
            rows.append({"firm": f"F{i}", "year": 2015 + t, "x": x, "y": y})
    df = pd.DataFrame(rows)

    re_no_te = fit_panel(df, "y", ["x"], entity="firm", time="year", model_type="re", time_effects=False, cov_type="unadjusted", cross_check=True)
    re_te = fit_panel(df, "y", ["x"], entity="firm", time="year", model_type="re", time_effects=True, cov_type="unadjusted", hausman=True, cross_check=True)

    assert re_te.cross_check_report["verified"] is True
    assert "year" in re_te.fixed_effects
    assert any(t.startswith("year::") for t in re_te.terms)
    x_idx_te = re_te.terms.index("x")
    x_idx_no = re_no_te.terms.index("x")
    # With time dummies, x recovers true 1.5; without time dummies, strongly upward-biased (> 3.0)
    assert abs(re_te.estimates[x_idx_te] - 1.5) < 0.15
    assert re_no_te.estimates[x_idx_no] > 3.0
    # Because x is independent of u_i once time effects are controlled, Hausman does not falsely reject RE
    assert re_te.diagnostics["hausman"]["applicable"] is True
    assert re_te.diagnostics["hausman"]["p_value"] > 0.05

    # add_constant=False + time_effects=True has T dummies and no intercept collinearity
    re_te_nc = fit_panel(df, "y", ["x"], entity="firm", time="year", model_type="re", time_effects=True, add_constant=False, cov_type="unadjusted", cross_check=True)
    assert "const" not in re_te_nc.terms
    assert sum(1 for t in re_te_nc.terms if t.startswith("year::")) == n_t
    assert re_te_nc.cross_check_report["verified"] is True


def test_m07_panel_runner_re_intercept_and_hausman_covariance_basis(tmp_path: Path) -> None:
    panel_runner = _load_module("python/panel/runner.py", "wave2_panel_runner")
    rng = np.random.default_rng(20261219)
    rows = []
    for e in range(25):
        u_e = float(rng.normal(0.0, 1.0))
        for t in range(6):
            x = 10.0 + float(rng.normal(0.0, 1.0))
            y = 50.0 + 2.0 * x + u_e + float(rng.normal(0.0, 0.5 * (1.0 + abs(x - 10.0))))
            rows.append({"entity": e, "period": t, "x": x, "y": y})
    data_path = tmp_path / "panel_m07.csv"
    pd.DataFrame(rows).to_csv(data_path, index=False)

    base_payload = {
        "method": "panel_random_effects",
        "dataPath": str(data_path),
        "dependentVar": "y",
        "treatmentVar": "x",
        "covariates": [],
        "entityVar": "entity",
        "timeVar": "period",
    }
    res_rob = panel_runner.build_result({**base_payload, "outputDir": str(tmp_path / "rob"), "covariance": "robust"})
    res_unadj = panel_runner.build_result({**base_payload, "outputDir": str(tmp_path / "unadj"), "covariance": "unadjusted"})

    re_terms = {c["term"]: c["estimate"] for c in res_rob["randomEffects"]["coefficients"]}
    assert "const" in re_terms
    assert abs(re_terms["const"] - 50.0) < 3.0
    assert abs(re_terms["x"] - 2.0) < 0.2

    # Classical Hausman under robust covariance is re-estimated on unadjusted basis (matches unadj run), not forged from robust V
    assert res_rob["hausman"]["variant"] == "classical_unadjusted_reestimated"
    assert res_rob["hausman"]["covarianceBasis"] == "unadjusted"
    assert abs(res_rob["hausman"]["statistic"] - res_unadj["hausman"]["statistic"]) < 1e-10
    assert res_rob["hausman"]["robustMundlak"]["applicable"] is True
    assert 0.0 <= res_rob["hausman"]["robustMundlak"]["pValue"] <= 1.0
    assert any("robustMundlak" in w for w in res_rob["warnings"])


def test_m09_fit_discrete_count_estimand_and_fepois_irr() -> None:
    rng = np.random.default_rng(20261220)
    n_firms, n_years = 20, 6
    n = n_firms * n_years
    firm = np.repeat(np.arange(n_firms), n_years)
    year = np.tile(np.arange(n_years), n_firms)
    x1 = rng.normal(0.0, 1.0, size=n)
    x2 = rng.normal(0.0, 1.0, size=n)
    lin = -0.2 + 0.8 * x1 - 0.5 * x2
    y_bin = rng.binomial(1, 1.0 / (1.0 + np.exp(-lin)))
    mu_cnt = np.exp(0.6 + 0.4 * x1 - 0.3 * x2 + 0.1 * (firm % 5))
    r_nb = 2.0
    y_cnt = rng.negative_binomial(r_nb, r_nb / (r_nb + mu_cnt))
    y_ord = np.where(lin + rng.normal(size=n) < -0.4, 0, np.where(lin + rng.normal(size=n) < 0.6, 1, 2))
    df = pd.DataFrame({"firm": firm, "year": year, "x1": x1, "x2": x2, "y_bin": y_bin, "y_cnt": y_cnt, "y_ord": y_ord})

    for mtype, ycol, extra in (
        ("logit", "y_bin", {}),
        ("probit", "y_bin", {}),
        ("poisson", "y_cnt", {}),
        ("ppml", "y_cnt", {}),
        ("ppml", "y_cnt", {"fe": ["firm", "year"], "cluster": "firm", "vcov": "CRV1"}),
        ("poisson", "y_cnt", {"fe": ["firm"], "cluster": "firm", "vcov": "CRV1"}),
        ("nb2", "y_cnt", {}),
        ("mnlogit", "y_ord", {}),
        ("ordered_logit", "y_ord", {}),
    ):
        res = fit_discrete_count(df, ycol, ["x1", "x2"], model_type=mtype, cross_check=True, **extra)
        assert res.estimand == "Coefficient", (mtype, extra, res.estimand)
        if mtype in ("poisson", "ppml") and extra.get("fe"):
            assert "irr" in res.diagnostics
            for t, b in zip(res.terms, res.estimates):
                assert abs(res.diagnostics["irr"][t] - math.exp(b)) < 1e-12
            assert "irr_ci" in res.diagnostics


def test_m10_fit_fe_linearmodels_singletons_parity_with_pyfixest() -> None:
    rng = np.random.default_rng(20261221)
    rows = []
    for e in range(12):
        for t in range(5):
            x = float(rng.normal())
            y = 1.0 + 2.2 * x + 0.5 * e + 0.2 * t + float(rng.normal(0.0, 0.3))
            rows.append({"e": e, "t": t, "x": x, "y": y})
    # Add singleton entity
    rows.append({"e": 999, "t": 0, "x": 10.0, "y": 500.0})
    df = pd.DataFrame(rows)

    fe_lm_drop = fit_fe(df, "y", "x", fe=["e", "t"], cluster="e", fixef_rm="singleton", backend="linearmodels", cross_check=True)
    fe_pf_drop = fit_fe(df, "y", "x", fe=["e", "t"], cluster="e", fixef_rm="singleton", backend="pyfixest", cross_check=True)
    assert fe_lm_drop.nobs == fe_pf_drop.nobs == 60
    assert fe_lm_drop.diagnostics["dropped_singletons"] == 1
    assert sum(fe_lm_drop.sample_mask) == 60
    assert abs(fe_lm_drop.estimates[0] - fe_pf_drop.estimates[0]) < 1e-10

    fe_lm_keep = fit_fe(df, "y", "x", fe=["e", "t"], cluster="e", fixef_rm="none", backend="linearmodels", cross_check=True)
    fe_pf_keep = fit_fe(df, "y", "x", fe=["e", "t"], cluster="e", fixef_rm="none", backend="pyfixest", cross_check=True)
    assert fe_lm_keep.nobs == fe_pf_keep.nobs == 61
    assert fe_lm_keep.diagnostics["dropped_singletons"] == 0


def test_m11_fit_rdd_1x_bandwidth_exact_match_and_cjm_density_test() -> None:
    rng = np.random.default_rng(20261222)
    n = 700
    x = rng.uniform(-1.0, 1.0, size=n)
    y = 1.0 + 0.8 * x + 2.4 * (x >= 0.0) + rng.normal(0.0, 0.5, size=n)
    df = pd.DataFrame({"x": x, "y": y})

    res = fit_rdd(df, "y", "x", cutoff=0.0, bw_multipliers=(0.75, 1.0, 1.25), density_check=True, cross_check=True)
    assert res.cross_check_report["verified"] is True
    rob_idx = res.terms.index("Robust")
    bw_1x = next(b for b in res.diagnostics["bandwidth_sensitivity"] if abs(b["multiplier"] - 1.0) < 1e-12)
    assert abs(bw_1x["robust_estimate"] - res.estimates[rob_idx]) < 1e-12
    assert abs(bw_1x["robust_se"] - res.std_errors[rob_idx]) < 1e-12
    assert abs(bw_1x["robust_p"] - res.p_values[rob_idx]) < 1e-12
    assert "b_left" in bw_1x and "b_right" in bw_1x

    dt = res.diagnostics["density_test"]
    assert dt["method"] == "cjm_local_polynomial"
    assert math.isfinite(dt["statistic"])
    assert 0.0 <= dt["p_value"] <= 1.0

    # Fallback gracefully when statspai.rddensity fails
    import statspai as _sp

    with patch.object(_sp, "rddensity", side_effect=RuntimeError("simulated_unavailable")):
        res_fb = fit_rdd(df, "y", "x", cutoff=0.0, bw_multipliers=(1.0,), density_check=True)
    assert res_fb.diagnostics["density_test"]["method"] == "binomial_fallback"
    assert "simulated_unavailable" in res_fb.diagnostics["density_test"]["fallback_reason"]
    assert 0.0 <= res_fb.diagnostics["density_test"]["p_value"] <= 1.0


def test_m12_wcb_drops_fe_singletons_and_wcr_ci_inversion_consistent() -> None:
    import pyfixest as pf

    rng = np.random.default_rng(20261223)
    rows = []
    for g in range(14):
        g_eff = float(rng.normal(0.0, 0.8))
        for t in range(5):
            x = float(rng.normal())
            y = 1.2 * x + g_eff + 0.3 * t + float(rng.normal(0.0, 0.5))
            rows.append({"g": f"G{g}", "t": t, "x": x, "y": y})
    # Add 2 singleton FE rows
    rows.append({"g": "G_SING1", "t": 0, "x": 5.0, "y": 50.0})
    rows.append({"g": "G_SING2", "t": 1, "x": -3.0, "y": -40.0})
    df = pd.DataFrame(rows)

    pf_m = pf.feols("y ~ x | g + t", data=df, vcov={"CRV1": "g"})
    wcb = wild_cluster_bootstrap(df, y="y", x=["x"], cluster="g", fixed_effects=["g", "t"], impose_null=True, n_boot=399, seed=17)
    assert wcb["dropped_singletons"] == 2
    assert wcb["n_obs"] == int(pf_m._N) == 70
    assert wcb["n_clusters"] == 14
    assert abs(wcb["estimate"] - float(pf_m.coef().iloc[0])) < 1e-11
    assert abs(wcb["se"] - float(pf_m.se().iloc[0])) < 1e-11

    # WCR-t CI inversion consistency: p <= 0.05 iff null_value outside [ci_low, ci_high]
    lo, hi = wcb["ci_low"], wcb["ci_high"]
    assert lo < wcb["estimate"] < hi
    assert wcb["boot_p_value"] < 0.05 and lo > 0.0

    for probe, expect_gt_05 in ((lo + 1e-3, True), (lo - 1e-3, False), (hi - 1e-3, True), (hi + 1e-3, False)):
        r_probe = wild_cluster_bootstrap(
            df, y="y", x=["x"], cluster="g", fixed_effects=["g", "t"], impose_null=True, n_boot=399, seed=17, null_value=probe
        )
        if expect_gt_05:
            assert r_probe["boot_p_value"] > 0.05, (probe, r_probe["boot_p_value"])
        else:
            assert r_probe["boot_p_value"] <= 0.05, (probe, r_probe["boot_p_value"])


def test_m14_iv_single_cluster_debiased_winsorize_pd_na_and_twoway_psd() -> None:
    from linearmodels.iv import IV2SLS
    import statsmodels.api as sm

    rng = np.random.default_rng(20261224)
    n = 180
    c1 = np.repeat(np.arange(15), 12)
    c2 = np.tile(np.arange(12), 15)
    z = rng.normal(size=n)
    u = rng.normal(size=n)
    endog = 0.8 * z + 0.5 * u + rng.normal(0.0, 0.4, size=n)
    x1 = rng.normal(size=n)
    y = 1.0 + 1.6 * endog - 0.4 * x1 + u
    df_iv = pd.DataFrame({"y": y, "endog": endog, "z": z, "x1": x1, "c1": c1, "c2": c2, "one_cl": 1})

    # 1. Single cluster raises ValueError (NOT ZeroDivisionError)
    with pytest.raises(ValueError):
        fit_iv_2sls(df_iv, "y", "endog", "z", controls=["x1"], cluster="one_cl", vcov="clustered")

    # 2. debiased=True matches IV2SLS(..., debiased=True) and passes dual_verify across all vcov types
    exog_df = sm.add_constant(df_iv[["x1"]], has_constant="add")
    iv_ref = IV2SLS(df_iv["y"], exog_df, df_iv[["endog"]], df_iv[["z"]])
    for vc, cl in (("unadjusted", None), ("robust", None), ("clustered", "c1"), ("clustered", ["c1", "c2"])):
        res = fit_iv_2sls(df_iv, "y", "endog", "z", controls=["x1"], vcov=vc, cluster=cl, cross_check=True)
        assert res.cross_check_report["verified"] is True
        if cl is None:
            ref_deb = iv_ref.fit(cov_type=vc, debiased=True)
            ref_nodeb = iv_ref.fit(cov_type=vc, debiased=False)
        else:
            cl_arg = df_iv[cl] if isinstance(cl, str) else df_iv[cl]
            ref_deb = iv_ref.fit(cov_type="clustered", clusters=cl_arg, debiased=True)
            ref_nodeb = iv_ref.fit(cov_type="clustered", clusters=cl_arg, debiased=False)
        assert abs(res.std_errors[-1] - float(ref_deb.std_errors["endog"])) < 1e-12
        assert res.std_errors[-1] > float(ref_nodeb.std_errors["endog"])

    # 3. winsorize(by=...) handles nullable pd.NA / Int64 / Float64 / string[pyarrow]
    df_na = pd.DataFrame({
        "x_i": pd.Series([1, pd.NA, 100, 3, 4], dtype="Int64"),
        "x_f": pd.Series([1.0, pd.NA, 100.0, 3.0, 4.0], dtype="Float64"),
        "g_int": pd.Series([1, 1, 1, pd.NA, pd.NA], dtype="Int64"),
        "g_str": pd.Series(["a", "a", "a", pd.NA, pd.NA], dtype="string[pyarrow]"),
    })
    out1 = winsorize(df_na, ["x_i", "x_f"], by="g_int", lower=0.1, upper=0.1, engine="pandas")
    out2 = winsorize(df_na, "x_f", by=["g_int", "g_str"], lower=0.1, upper=0.1, engine="pandas")
    assert pd.isna(out1["x_i_w"].iloc[1]) and math.isfinite(float(out1["x_i_w"].iloc[2]))
    assert pd.isna(out2["x_f_w"].iloc[1]) and math.isfinite(float(out2["x_f_w"].iloc[0]))

    # 4. Two-way clustering CGM non-PSD matrix gets eigenvalue PSD truncation (no NaN SE)
    r2 = np.random.default_rng(1)
    d_psd = pd.DataFrame({
        "e": np.repeat(np.arange(4), 4),
        "t": np.tile(np.arange(4), 4),
        "x1": r2.normal(size=16),
        "x2": r2.normal(size=16),
        "y": r2.normal(size=16),
    })
    res_2w = fit_ols(d_psd, "y", ["x1", "x2"], vcov="CRV1", cluster=["e", "t"], cross_check=True)
    assert res_2w.diagnostics.get("vcov_psd_adjusted") is True
    assert res_2w.diagnostics.get("vcov_min_eigenvalue_raw", 0.0) < 0.0
    assert all(math.isfinite(s) and s > 0.0 for s in res_2w.std_errors)
    eigs = np.linalg.eigvalsh(np.asarray(res_2w.vcov_matrix, dtype=float))
    assert float(eigs.min()) >= -1e-12
    assert res_2w.cross_check_report["verified"] is True


def test_w2_re_time_effects_df_guard_rejects_underidentified_between_variance() -> None:
    def _make_panel(n_ent: int, n_t: int, seed: int = 20261225) -> pd.DataFrame:
        rng = np.random.default_rng(seed)
        rows = []
        for i in range(n_ent):
            u_i = float(rng.normal(0.0, 2.0))  # true sigma2_u = 4.0
            for t in range(n_t):
                x = float(rng.normal())
                y = 1.0 + 1.5 * x + u_i + 0.4 * t + float(rng.normal(0.0, 0.5))
                rows.append({"e": i, "t": t, "x": x, "t_only": float(t * 2), "y": y})
        return pd.DataFrame(rows)

    # N=11, T=10, k=1 => N == k + T: previously ZeroDivisionError
    df_eq = _make_panel(11, 10, seed=101)
    for add_c in (None, True, False):
        with pytest.raises(EngineError) as exc_eq:
            fit_panel(df_eq, "y", ["x"], entity="e", time="t", model_type="re", time_effects=True, add_constant=add_c, cross_check=False)
        assert exc_eq.value.code == "INVALID_ARGUMENT"
        assert "fe" in exc_eq.value.message_zh and "time_effects" in exc_eq.value.message_zh

    # N=8, T=12, k=1 => N < k + T: previously silently degraded to Pooled OLS (Effects=0)
    df_lt = _make_panel(8, 12, seed=102)
    with pytest.raises(EngineError) as exc_lt:
        fit_panel(df_lt, "y", ["x"], entity="e", time="t", model_type="re", time_effects=True, cross_check=False)
    assert exc_lt.value.code == "INVALID_ARGUMENT"

    # FE with hausman=True on N=11, T=10 does not crash; reports hausman applicable=False
    fe_h = fit_panel(df_eq, "y", ["x"], entity="e", time="t", model_type="fe", time_effects=True, hausman=True, cross_check=True)
    assert fe_h.diagnostics["hausman"]["applicable"] is False

    # N=12, T=10 with 1 genuine x + 1 time-absorbed regressor => final non-collinear cols = 1 + 1 + 9 = 11 < 12 => succeeds
    df_ok = _make_panel(12, 10, seed=103)
    re_ok = fit_panel(df_ok, "y", ["x", "t_only"], entity="e", time="t", model_type="re", time_effects=True, cross_check=True)
    assert re_ok.cross_check_report["verified"] is True
    assert "t_only" in re_ok.diagnostics.get("dropped_collinear", [])


def test_w2_did_twfe_static_2x2_twoway_non_psd_dual_verify() -> None:
    rng = np.random.default_rng(2)
    rows = []
    for e in range(4):
        for t in range(4):
            for _ in range(3):
                treat = 1 if e >= 2 else 0
                post = 1 if t >= 2 else 0
                x = float(rng.normal())
                y = 1.0 + 2.0 * treat * post + 0.5 * x + float(rng.normal())
                rows.append({"e": e, "t": t, "treat": treat, "post": post, "x": x, "y": y})
    df_did = pd.DataFrame(rows)

    res = fit_did_twfe(df_did, "y", "treat", "post", controls=["x"], fe=["e", "t"], cluster=["e", "t"], vcov="CRV1", cross_check=True)
    assert res.diagnostics.get("vcov_psd_adjusted") is True
    assert res.diagnostics.get("vcov_min_eigenvalue_raw", 0.0) < 0.0
    assert all(math.isfinite(s) and s > 0.0 for s in res.std_errors)
    assert res.cross_check_report["verified"] is True
    assert res.cross_check_report["se_max_abs_diff"] < 1e-12

    # Tampered SE under vcov_psd_adjusted=True is still strictly rejected
    tampered = replace(res, std_errors=[s * 1.05 for s in res.std_errors], _verify_context=dict(res._verify_context))
    rep_bad = dual_verify(tampered, data=df_did)
    assert rep_bad["verified"] is False
    assert rep_bad["details"].get("reason") == "se_mismatch"


def test_w2_dual_verify_compare_se_relative_tolerance_consistency() -> None:
    rng = np.random.default_rng(7)
    df_ols = pd.DataFrame({"x": rng.normal(size=30), "y": rng.normal(size=30) * 10.0})
    res = fit_ols(df_ols, "y", "x", vcov="HC1", cross_check=True)
    assert all(s >= 1.0 for s in res.std_errors)

    # +0.025% SE perturbation (rel=2.5e-4 < se_tol_rel=1e-3, abs>se_tol_abs=1e-5) passes at tol=1e-6
    ok_pert = replace(res, std_errors=[s * 1.00025 for s in res.std_errors], _verify_context=dict(res._verify_context))
    rep_ok = dual_verify(ok_pert, data=df_ols, tol=1e-6)
    assert rep_ok["verified"] is True
    assert rep_ok["se_max_rel_diff"] is not None and rep_ok["se_max_rel_diff"] < 1e-3

    # +0.15% SE perturbation (rel=1.5e-3 > se_tol_rel=1e-3) is strictly rejected
    bad_pert = replace(res, std_errors=[s * 1.0015 for s in res.std_errors], _verify_context=dict(res._verify_context))
    rep_bad = dual_verify(bad_pert, data=df_ols, tol=1e-6)
    assert rep_bad["verified"] is False
    assert rep_bad["details"].get("reason") == "se_mismatch"


def test_w2_fe_and_iv_single_cluster_after_singleton_drop_rejected() -> None:
    # 1. Single cluster directly (no singleton): both pyfixest and linearmodels reject with INVALID_ARGUMENT
    df_one = pd.DataFrame([
        {"fe1": 1, "cl": 1, "x": 1.0, "y": 2.0},
        {"fe1": 1, "cl": 1, "x": 2.0, "y": 4.1},
        {"fe1": 2, "cl": 1, "x": 3.0, "y": 5.9},
        {"fe1": 2, "cl": 1, "x": 4.0, "y": 8.2},
    ])
    for bk in ("pyfixest", "linearmodels"):
        for rm in ("singleton", "none"):
            with pytest.raises(EngineError) as exc_one:
                fit_fe(df_one, "y", "x", fe="fe1", cluster="cl", vcov="CRV1", backend=bk, fixef_rm=rm)
            assert exc_one.value.code == "INVALID_ARGUMENT"

    # 2. 2 raw clusters, but cluster 2 is a FE singleton -> post-singleton G=1 -> rejected cleanly
    df_sing = pd.DataFrame([
        {"fe1": 1, "cl": 1, "x": 1.0, "z": 1.0, "y": 2.0},
        {"fe1": 1, "cl": 1, "x": 2.0, "z": 1.5, "y": 4.1},
        {"fe1": 1, "cl": 1, "x": 3.0, "z": 2.8, "y": 5.9},
        {"fe1": 1, "cl": 1, "x": 4.0, "z": 4.2, "y": 8.2},
        {"fe1": 2, "cl": 2, "x": 1.5, "z": 1.2, "y": 3.0},
    ])
    for bk in ("pyfixest", "linearmodels"):
        with pytest.raises(EngineError) as exc_s:
            fit_fe(df_sing, "y", "x", fe="fe1", cluster="cl", vcov="CRV1", backend=bk, fixef_rm="singleton")
        assert exc_s.value.code == "INVALID_ARGUMENT"
    with pytest.raises(ValueError):
        fit_iv_2sls(df_sing, "y", "x", "z", fe="fe1", cluster="cl", vcov="clustered")

    # 3. 2D FE cascading singleton removal leaves only 1 cluster -> rejected cleanly for both fit_fe and fit_iv_2sls
    df_casc = pd.DataFrame([
        {"fe1": 1, "fe2": 10, "cl": 1, "x": 1.0, "z": 0.9, "y": 2.0},
        {"fe1": 1, "fe2": 11, "cl": 1, "x": 2.1, "z": 1.8, "y": 4.0},
        {"fe1": 2, "fe2": 10, "cl": 1, "x": 3.2, "z": 2.7, "y": 6.1},
        {"fe1": 2, "fe2": 11, "cl": 1, "x": 4.0, "z": 3.9, "y": 8.0},
        {"fe1": 3, "fe2": 12, "cl": 2, "x": 1.2, "z": 1.1, "y": 2.5},  # fe1=3 has 2 rows, fe2=12 singleton -> dropped
        {"fe1": 3, "fe2": 10, "cl": 2, "x": 2.5, "z": 2.3, "y": 5.2},  # then fe1=3 becomes singleton -> dropped -> only cl=1 left!
    ])
    for bk in ("pyfixest", "linearmodels"):
        with pytest.raises(EngineError) as exc_c:
            fit_fe(df_casc, "y", "x", fe=["fe1", "fe2"], cluster="cl", vcov="CRV1", backend=bk, fixef_rm="singleton")
        assert exc_c.value.code == "INVALID_ARGUMENT"
    with pytest.raises(ValueError):
        fit_iv_2sls(df_casc, "y", "x", "z", fe=["fe1", "fe2"], cluster="cl", vcov="clustered")

    # 4. fixef_rm="none" keeps singleton row so raw G=2 remains valid in fit_fe
    res_keep = fit_fe(df_sing, "y", "x", fe="fe1", cluster="cl", vcov="CRV1", backend="pyfixest", fixef_rm="none")
    assert res_keep.clusters["counts"]["cl"] == 2
