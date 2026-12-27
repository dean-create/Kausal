"""高内聚双验证计量经济学 SDK 单元测试（覆盖 10 大算子、dual_verify < 1e-6、确定性保存与负向拒绝门禁）。"""
from __future__ import annotations

import datetime as dt
import os
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.ledger import SampleFlow
from killstata_econometrics_engine.research import (
    EconometricResult,
    check_result_sanity,
    cluster_wald_f,
    dual_verify,
    fit_did_twfe,
    fit_discrete_count,
    fit_fe,
    fit_iv_2sls,
    fit_ols,
    fit_panel,
    fit_psm_aipw,
    fit_rdd,
    fit_staggered_did,
)


def _make_ols_fe_panel(seed: int = 42, n_firms: int = 30, n_years: int = 6) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    rows = []
    firm_fe = rng.normal(0.0, 1.5, size=n_firms)
    year_fe = rng.normal(0.0, 0.8, size=n_years)
    for i in range(n_firms):
        for t in range(n_years):
            x1 = rng.normal(0.0, 1.0) + 0.3 * firm_fe[i]
            x2 = rng.normal(0.0, 1.0)
            y = 1.2 + 2.0 * x1 - 0.8 * x2 + firm_fe[i] + year_fe[t] + rng.normal(0.0, 0.6)
            rows.append(
                {
                    "firm": f"f{i:02d}",
                    "year": 2018 + t,
                    "x1": x1,
                    "x2": x2,
                    "c1": rng.normal(0.0, 1.0),
                    "w": rng.uniform(0.5, 2.0),
                    "y": y,
                }
            )
    return pd.DataFrame(rows)


def _make_staggered_did_df(seed: int = 101) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    rows = []
    for i in range(45):
        cohort = 2020 if i < 15 else (2022 if i < 30 else np.inf)
        unit_fe = rng.normal(0.0, 1.0)
        for t in range(2018, 2025):
            rel = t - cohort if np.isfinite(cohort) else -np.inf
            treat = 1 if (np.isfinite(cohort) and t >= cohort) else 0
            tau = 1.5 + 0.3 * max(0.0, rel) if treat else 0.0
            y = unit_fe + 0.2 * (t - 2018) + tau + rng.normal(0.0, 0.5)
            rows.append(
                {
                    "firm": i,
                    "year": t,
                    "cohort": cohort,
                    "rel_time": rel,
                    "treat": treat,
                    "x": rng.normal(0.0, 1.0),
                    "y": y,
                }
            )
    return pd.DataFrame(rows)


class SdkEconometricsTest(unittest.TestCase):
    def test_check_result_sanity_rejects_malformed_outputs(self):
        good = check_result_sanity(
            terms=["x1"],
            estimates=[1.5],
            std_errors=[0.2],
            p_values=[0.01],
            ci_low=[1.1],
            ci_high=[1.9],
            nobs=100,
            converged=True,
            max_rows=100,
        )
        self.assertTrue(good["passed"])

        bad_cases = [
            dict(terms=[], estimates=[], std_errors=[], p_values=[], ci_low=[], ci_high=[], nobs=10),
            dict(terms=["x"], estimates=[np.nan], std_errors=[0.1], p_values=[0.1], ci_low=[0.0], ci_high=[1.0], nobs=10),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.0], p_values=[0.1], ci_low=[0.5], ci_high=[1.5], nobs=10),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.1], p_values=[1.2], ci_low=[0.5], ci_high=[1.5], nobs=10),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.1], p_values=[0.1], ci_low=[1.2], ci_high=[1.5], nobs=10),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.1], p_values=[0.1], ci_low=[0.5], ci_high=[1.5], nobs=0),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.1], p_values=[0.1], ci_low=[0.5], ci_high=[1.5], nobs=50, max_rows=20),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.1], p_values=[0.1], ci_low=[0.5], ci_high=[1.5], nobs=10, converged=False),
        ]
        for kw in bad_cases:
            res = check_result_sanity(**kw)
            self.assertFalse(res["passed"], f"Expected failure for {kw}")
            self.assertGreater(len(res["issues"]), 0)

    def test_fit_ols_fe_cluster_wald_and_save_determinism(self):
        df = _make_ols_fe_panel()
        with tempfile.TemporaryDirectory() as tmp:
            flow = SampleFlow(df, name="raw", root=tmp)
            ols = fit_ols(df, "y", ["x1", "x2"], vcov="HC1", flow=flow, cross_check=True)
            self.assertIsInstance(ols, EconometricResult)
            self.assertTrue(ols.cross_check_report["verified"])
            self.assertLess(ols.cross_check_report["max_abs_diff"], 1e-6)
            self.assertEqual(len(ols.tidy()), 3)

            fe_pf = fit_fe(df, "y", ["x1", "x2"], fe=["firm", "year"], cluster="firm", cross_check=True)
            self.assertTrue(fe_pf.cross_check_report["verified"])
            self.assertLess(fe_pf.cross_check_report["max_abs_diff"], 1e-6)

            wald = cluster_wald_f(fe_pf, ["x1", "x2"])
            self.assertGreater(wald["f_stat"], 10.0)
            self.assertLess(wald["p_f"], 0.01)
            self.assertEqual(wald["n_clusters"], 30)

            fe_lm = fit_fe(df, "y", ["x1", "x2"], fe=["firm", "year"], cluster="firm", backend="linearmodels", cross_check=True)
            self.assertTrue(fe_lm.cross_check_report["verified"])

            p1 = Path(tmp) / "m1.json"
            p2 = Path(tmp) / "m2.json"
            fe_pf.save(p1, data=df, label="fe_main")
            fe_pf.save(p2, data=df, label="fe_main")
            self.assertEqual(p1.read_bytes(), p2.read_bytes())
            self.assertTrue((Path(tmp) / "m1.csv").exists())

    def test_fit_iv_2sls_with_ar_f_and_rejection(self):
        rng = np.random.default_rng(7)
        n = 240
        firm = np.repeat(np.arange(30), 8)
        z = rng.normal(0.0, 1.0, size=n)
        u = rng.normal(0.0, 1.0, size=n)
        endog = 0.8 * z + 0.6 * u + rng.normal(0.0, 0.4, size=n)
        c1 = rng.normal(0.0, 1.0, size=n)
        y = 1.0 + 1.5 * endog - 0.5 * c1 + u + 0.2 * (firm % 5)
        df = pd.DataFrame({"firm": firm, "y": y, "endog": endog, "z": z, "c1": c1})

        iv = fit_iv_2sls(df, "y", "endog", "z", controls=["c1"], vcov="unadjusted", include_ar_f=True, cross_check=True)
        self.assertTrue(iv.cross_check_report["verified"])
        self.assertLess(iv.cross_check_report["max_abs_diff"], 1e-6)
        self.assertIsNotNone(iv.diagnostics["ar_f"])
        self.assertIn("confidenceSet", iv.diagnostics["ar_f"])

        iv_rob = fit_iv_2sls(df, "y", "endog", "z", controls=["c1"], vcov="robust", include_ar_f=True, cross_check=True)
        self.assertFalse(iv_rob.diagnostics["ar_f"]["applicable"])

        iv_fe = fit_iv_2sls(df, "y", "endog", "z", controls=["c1"], fe="firm", cluster="firm", vcov="clustered", cross_check=True)
        self.assertTrue(iv_fe.cross_check_report["verified"])

        # 拒绝缺失列 / 重复列
        with self.assertRaises(EngineError):
            fit_iv_2sls(df, "y", "endog", "z", controls=["endog"])

    def test_fit_did_twfe_and_staggered_did(self):
        # 2x2 canonical DID
        rng = np.random.default_rng(11)
        rows = []
        for i in range(40):
            treat = 1 if i < 20 else 0
            for t in (0, 1):
                y = 2.0 + 0.5 * treat + 1.0 * t + 1.8 * (treat * t) + rng.normal(0.0, 0.3)
                rows.append({"id": i, "t": t, "treat": treat, "post": t, "y": y})
        df_2x2 = pd.DataFrame(rows)
        twfe = fit_did_twfe(df_2x2, "y", "treat", "post", entity="id", time="t", cluster="id", cross_check=True)
        self.assertTrue(twfe.cross_check_report["verified"])
        self.assertAlmostEqual(twfe.estimates[0], 1.8, delta=0.4)

        # Staggered DID: TWFE warns; did2s & sun_abraham pass
        df_stag = _make_staggered_did_df()
        twfe_warn = fit_did_twfe(df_stag, "y", "treat", entity="firm", time="year", cluster="firm")
        self.assertTrue(any("staggered" in w.lower() or "交错" in w or "twfe" in w.lower() for w in twfe_warn.warnings))

        d2s = fit_staggered_did(
            df_stag,
            "y",
            "firm",
            "year",
            estimator="did2s",
            treatment="treat",
            cluster="firm",
            cross_check=True,
        )
        self.assertTrue(d2s.cross_check_report["verified"])
        self.assertLess(d2s.cross_check_report["max_abs_diff"], 1e-6)

        d2s_es = fit_staggered_did(
            df_stag,
            "y",
            "firm",
            "year",
            estimator="did2s",
            treatment="treat",
            rel_time="rel_time",
            cluster="firm",
            cross_check=True,
        )
        self.assertTrue(d2s_es.cross_check_report["verified"])
        self.assertLess(d2s_es.cross_check_report["max_abs_diff"], 1e-6)

        sa = fit_staggered_did(
            df_stag,
            "y",
            "firm",
            "year",
            estimator="sun_abraham",
            cohort="cohort",
            cluster="firm",
            cross_check=True,
        )
        self.assertTrue(sa.cross_check_report["verified"])
        self.assertGreater(len(sa.terms), 1)
        with tempfile.TemporaryDirectory() as tmp:
            p1 = Path(tmp) / "sa1.json"
            p2 = Path(tmp) / "sa2.json"
            sa.save_summary(p1, label="sa")
            sa.save_summary(p2, label="sa")
            self.assertEqual(p1.read_bytes(), p2.read_bytes())

    def test_fit_rdd_sharp_and_fuzzy(self):
        rng = np.random.default_rng(2025)
        n = 800
        x = rng.uniform(-1.0, 1.0, size=n)
        treated = (x >= 0.0).astype(float)
        y_sharp = 1.0 + 0.8 * x + 2.5 * treated + rng.normal(0.0, 0.5, size=n)
        df = pd.DataFrame({"y": y_sharp, "x": x, "treat": treated})

        sharp = fit_rdd(df, "y", "x", cutoff=0.0, cross_check=True)
        self.assertTrue(sharp.cross_check_report["verified"])
        self.assertLess(sharp.cross_check_report["max_abs_diff"], 1e-6)
        self.assertIn("bandwidth_sensitivity", sharp.diagnostics)
        self.assertIn("density_test", sharp.diagnostics)

        # Fuzzy RDD
        prob = np.where(x >= 0.0, 0.85, 0.15)
        d_fuzzy = rng.binomial(1, prob).astype(float)
        y_fuzzy = 1.0 + 0.6 * x + 2.0 * d_fuzzy + rng.normal(0.0, 0.5, size=n)
        df_f = pd.DataFrame({"y": y_fuzzy, "x": x, "d": d_fuzzy})
        fuzzy = fit_rdd(df_f, "y", "x", cutoff=0.0, fuzzy="d", density_check=False, cross_check=True)
        self.assertTrue(fuzzy.cross_check_report["verified"])

    def test_fit_psm_aipw_all_estimators_and_duplicate_unit_rejection(self):
        rng = np.random.default_rng(77)
        n = 300
        x1 = rng.normal(0.0, 1.0, size=n)
        x2 = rng.normal(0.0, 1.0, size=n)
        logits = -0.2 + 0.8 * x1 - 0.5 * x2
        ps = 1.0 / (1.0 + np.exp(-logits))
        treat = rng.binomial(1, ps)
        y = 1.0 + 1.5 * treat + 0.9 * x1 - 0.4 * x2 + rng.normal(0.0, 0.6, size=n)
        df = pd.DataFrame({"unit": np.arange(n), "y": y, "treat": treat, "x1": x1, "x2": x2})

        nn = fit_psm_aipw(df, "y", "treat", ["x1", "x2"], estimator="nn_matching", estimand="ATT", unit="unit", cross_check=True)
        self.assertTrue(nn.cross_check_report["verified"])
        self.assertLess(nn.cross_check_report["max_abs_diff"], 1e-6)

        for est_name in ("ipw", "ra", "aipw"):
            res = fit_psm_aipw(df, "y", "treat", ["x1", "x2"], estimator=est_name, cross_check=True)
            self.assertTrue(res.cross_check_report["verified"])
            self.assertGreater(res.estimates[0], 0.5)

        # nn_matching 拒绝 ATE；重复 unit 必须被拒绝
        with self.assertRaises(EngineError):
            fit_psm_aipw(df, "y", "treat", ["x1", "x2"], estimator="nn_matching", estimand="ATE", unit="unit")
        dup_df = pd.concat([df, df.iloc[[0]]], ignore_index=True)
        with self.assertRaises(EngineError):
            fit_psm_aipw(dup_df, "y", "treat", ["x1", "x2"], estimand="ATT", unit="unit")

    def test_fit_discrete_count_and_negative_y_rejection(self):
        rng = np.random.default_rng(88)
        n = 320
        x1 = rng.normal(0.0, 1.0, size=n)
        x2 = rng.normal(0.0, 1.0, size=n)
        lin = -0.3 + 0.9 * x1 - 0.6 * x2
        p = 1.0 / (1.0 + np.exp(-lin))
        y_bin = rng.binomial(1, p)
        lam = np.exp(0.4 + 0.6 * x1 - 0.3 * x2)
        y_cnt = rng.poisson(lam)
        lat_ord = lin + rng.normal(0.0, 1.0, size=n)
        y_ord = np.where(lat_ord < -0.5, 0, np.where(lat_ord < 0.6, 1, 2))
        df = pd.DataFrame({"y_bin": y_bin, "y_cnt": y_cnt, "y_ord": y_ord, "x1": x1, "x2": x2})

        for mtype in ("logit", "probit"):
            res = fit_discrete_count(df, "y_bin", ["x1"], controls=["x2"], model_type=mtype, cross_check=True)
            self.assertTrue(res.cross_check_report["verified"])
            self.assertIn("ame", res.diagnostics)

        ppml = fit_discrete_count(df, "y_cnt", ["x1"], controls=["x2"], model_type="ppml", cross_check=True)
        self.assertTrue(ppml.cross_check_report["verified"])

        poi = fit_discrete_count(df, "y_cnt", ["x1"], controls=["x2"], model_type="poisson", cross_check=True)
        self.assertTrue(poi.cross_check_report["verified"])

        nb2 = fit_discrete_count(df, "y_cnt", ["x1"], controls=["x2"], model_type="nb2", cross_check=True)
        self.assertTrue(nb2.cross_check_report["verified"])

        mn = fit_discrete_count(df, "y_ord", ["x1", "x2"], model_type="mnlogit", cross_check=True)
        self.assertTrue(mn.cross_check_report["verified"])

        ol = fit_discrete_count(df, "y_ord", ["x1", "x2"], model_type="ordered_logit", cross_check=True)
        self.assertTrue(ol.cross_check_report["verified"])

        # 计数模型拒绝负值结果
        bad_cnt = df.assign(y_bad=df["y_cnt"].astype(float) - 1.0)
        with self.assertRaises(EngineError):
            fit_discrete_count(bad_cnt, "y_bad", ["x1"], model_type="ppml")

    def test_fit_panel_fe_re_fd_and_hausman(self):
        df = _make_ols_fe_panel(seed=99, n_firms=25, n_years=5)
        fe_res = fit_panel(df, "y", ["x1", "x2"], entity="firm", time="year", model_type="fe", hausman=True, cross_check=True)
        self.assertTrue(fe_res.cross_check_report["verified"])
        self.assertIn("hausman", fe_res.diagnostics)

        re_res = fit_panel(df, "y", ["x1", "x2"], entity="firm", time="year", model_type="re", cross_check=True)
        self.assertTrue(re_res.cross_check_report["verified"])

        fd_res = fit_panel(df, "y", ["x1", "x2"], entity="firm", time="year", model_type="fd", cross_check=True)
        self.assertTrue(fd_res.cross_check_report["verified"])
        with tempfile.TemporaryDirectory() as tmp:
            fd_path = Path(tmp) / "fd.json"
            fd_res.save(fd_path, data=df, label="fd")
            self.assertTrue(fd_path.exists())

        with self.assertRaises(EngineError):
            fit_panel(df, "y", ["x1"], entity="firm", time="year", model_type="fd", hausman=True)

    def test_dual_verify_rejects_non_positive_se(self):
        df = _make_ols_fe_panel(seed=3)
        res = fit_ols(df, "y", ["x1"])
        tampered = EconometricResult(
            method=res.method,
            estimand=res.estimand,
            library=res.library,
            library_version=res.library_version,
            model_class=res.model_class,
            dependent=res.dependent,
            terms=list(res.terms),
            estimates=list(res.estimates),
            std_errors=[0.0 for _ in res.std_errors],
            t_stats=list(res.t_stats),
            p_values=list(res.p_values),
            ci_low=list(res.ci_low),
            ci_high=list(res.ci_high),
            nobs=res.nobs,
            sample_mask=res.sample_mask,
        )
        rep = dual_verify(tampered, data=df)
        self.assertFalse(rep["verified"])

    def test_dual_verify_never_bypasses_on_missing_or_failed_oracle(self):
        df = _make_ols_fe_panel(seed=5)
        unknown = EconometricResult(
            method="custom_unknown_method",
            estimand="Coefficient",
            library="custom",
            library_version="0.1.0",
            model_class="Custom",
            dependent="y",
            terms=["x1"],
            estimates=[2.0],
            std_errors=[0.1],
            t_stats=[20.0],
            p_values=[0.0],
            ci_low=[1.8],
            ci_high=[2.2],
            nobs=len(df),
            sample_mask=[True] * len(df),
            converged=True,
        )
        rep = dual_verify(unknown, data=df)
        self.assertTrue(rep["sanity"]["passed"])
        self.assertFalse(rep["verified"])
        self.assertFalse(rep["numeric_verified"])
        self.assertEqual(rep["oracle"], "sanity_gate")
        self.assertIsNone(rep["max_abs_diff"])

    def test_dual_verify_rejects_within_ci_tampered_estimates_all_methods(self):
        from dataclasses import replace

        rng = np.random.default_rng(1234)
        n = 280
        firm = np.repeat(np.arange(28), 10)
        year = np.tile(np.arange(10), 28)
        x1 = rng.normal(0.0, 1.0, size=n) + 0.25 * (firm % 7)
        x2 = rng.normal(0.0, 1.0, size=n)
        w = rng.uniform(0.5, 2.0, size=n)
        z1 = rng.normal(0.0, 1.0, size=n)
        z2 = rng.normal(0.0, 1.0, size=n)
        e1 = 0.8 * z1 + 0.3 * x2 + rng.normal(0.0, 0.35, size=n)
        e2 = 0.7 * z2 - 0.2 * x2 + rng.normal(0.0, 0.35, size=n)
        y = 1.0 + 2.0 * x1 - 0.7 * x2 + 0.3 * (firm % 7) + 0.1 * year + rng.normal(0.0, 0.4, size=n)
        y_iv = 1.0 + 1.5 * e1 - 0.8 * e2 + 0.4 * x2 + 0.2 * (firm % 7) + rng.normal(0.0, 0.4, size=n)
        ps = 1.0 / (1.0 + np.exp(-(0.5 * x1 - 0.4 * x2)))
        y_bin = rng.binomial(1, ps)
        y_cnt = rng.poisson(np.exp(0.3 + 0.5 * x1 - 0.3 * x2 + 0.1 * (firm % 4)))
        lat_ord = 0.8 * x1 - 0.5 * x2 + rng.normal(0.0, 1.0, size=n)
        y_ord = np.where(lat_ord < -0.4, 0, np.where(lat_ord < 0.6, 1, 2))
        df_panel = pd.DataFrame({
            "unit": np.arange(n),
            "firm": firm,
            "year": year,
            "x1": x1,
            "x2": x2,
            "w": w,
            "z1": z1,
            "z2": z2,
            "e1": e1,
            "e2": e2,
            "y": y,
            "y_iv": y_iv,
            "y_bin": y_bin,
            "y_cnt": y_cnt,
            "y_ord": y_ord,
        })

        df_2x2 = pd.DataFrame([
            {
                "id": i,
                "t": t,
                "treat": 1 if i < 20 else 0,
                "post": t,
                "c": float(rng.normal()),
                "y": 1.0 + 0.5 * (i < 20) + 0.8 * t + 1.7 * (i < 20) * t + float(rng.normal(0.0, 0.3)),
            }
            for i in range(40)
            for t in (0, 1)
        ])
        df_stag = _make_staggered_did_df(seed=202)
        rx = rng.uniform(-1.0, 1.0, size=400)
        rc = rng.normal(0.0, 1.0, size=400)
        d_fuz = rng.binomial(1, np.where(rx >= 0.0, 0.85, 0.15)).astype(float)
        df_rd = pd.DataFrame({
            "x": rx,
            "c": rc,
            "d": d_fuz,
            "y_s": 1.0 + 0.6 * rx + 2.2 * (rx >= 0.0) + 0.4 * rc + rng.normal(0.0, 0.4, size=400),
            "y_f": 1.0 + 0.5 * rx + 2.0 * d_fuz + rng.normal(0.0, 0.4, size=400),
        })

        def _tamper_clone(res: EconometricResult, idx: int = 0, delta: float = 0.5, *, se_delta: float = 0.0) -> EconometricResult:
            ests = list(res.estimates)
            ses = list(res.std_errors)
            lows = list(res.ci_low)
            highs = list(res.ci_high)
            ests[idx] = float(ests[idx]) + delta
            if se_delta > 0.0 and ses[idx] is not None:
                ses[idx] = float(ses[idx]) + se_delta
            if lows[idx] is not None and highs[idx] is not None:
                lows[idx] = min(float(lows[idx]), ests[idx] - 1.0)
                highs[idx] = max(float(highs[idx]), ests[idx] + 1.0)
            return replace(
                res,
                estimates=ests,
                std_errors=ses,
                ci_low=lows,
                ci_high=highs,
                _verify_context=dict(res._verify_context),
            )

        cases: list[tuple[str, EconometricResult, pd.DataFrame, list[int], bool]] = [
            ("ols", fit_ols(df_panel, "y", ["x1", "x2"], vcov="HC1"), df_panel, [0], True),
            ("ols_weighted", fit_ols(df_panel, "y", ["x1", "x2"], weights="w", vcov="HC1"), df_panel, [0], True),
            ("ols_hc2", fit_ols(df_panel, "y", ["x1", "x2"], vcov="HC2"), df_panel, [0], True),
            ("ols_hc3", fit_ols(df_panel, "y", ["x1", "x2"], vcov="HC3"), df_panel, [0], True),
            ("fe_pf", fit_fe(df_panel, "y", ["x1", "x2"], fe=["firm", "year"], cluster="firm"), df_panel, [0], True),
            ("fe_weighted", fit_fe(df_panel, "y", ["x1", "x2"], fe=["firm", "year"], weights="w", vcov="HC1"), df_panel, [0], True),
            ("fe_hetero", fit_fe(df_panel, "y", ["x1", "x2"], fe=["firm", "year"], vcov="hetero"), df_panel, [0], True),
            ("fe_lm_1fe", fit_fe(df_panel, "y", ["x1", "x2"], fe="firm", cluster="firm", backend="linearmodels"), df_panel, [0], False),
            ("iv_no_fe", fit_iv_2sls(df_panel, "y_iv", ["e1"], ["z1"], controls=["x2"], vcov="robust"), df_panel, [0, -1], True),
            ("iv_fe", fit_iv_2sls(df_panel, "y_iv", ["e1"], ["z1"], controls=["x2"], fe="firm", cluster="firm", vcov="clustered"), df_panel, [0], True),
            ("iv_2endog", fit_iv_2sls(df_panel, "y_iv", ["e1", "e2"], ["z1", "z2"], controls=["x2"], vcov="clustered", cluster="firm"), df_panel, [0, -1], True),
            ("did_2x2_fe_crv1", fit_did_twfe(df_2x2, "y", "treat", "post", controls=["c"], entity="id", time="t", cluster="id"), df_2x2, [0, 1], True),
            ("did_2x2_hetero", fit_did_twfe(df_2x2, "y", "treat", "post", controls=["c"], vcov="hetero"), df_2x2, [0, -1], True),
            ("did2s", fit_staggered_did(df_stag, "y", "firm", "year", estimator="did2s", treatment="treat", cluster="firm"), df_stag, [0], True),
            ("did2s_es", fit_staggered_did(df_stag, "y", "firm", "year", estimator="did2s", treatment="treat", rel_time="rel_time", cluster="firm"), df_stag, [0, 1], True),
            ("sun_abraham", fit_staggered_did(df_stag, "y", "firm", "year", estimator="sun_abraham", cohort="cohort", cluster="firm"), df_stag, [0, 1, -1], True),
            ("rdd_sharp", fit_rdd(df_rd, "y_s", "x"), df_rd, [0, 1, 2], False),
            ("rdd_sharp_covs_p2", fit_rdd(df_rd, "y_s", "x", covariates=["c"], p=2, kernel="epanechnikov"), df_rd, [0, 1], False),
            ("rdd_fuzzy", fit_rdd(df_rd, "y_f", "x", fuzzy="d", density_check=False), df_rd, [0, 1, 2], False),
            ("psm_nn", fit_psm_aipw(df_panel, "y", "y_bin", ["x1", "x2"], estimator="nn_matching", estimand="ATT", unit="unit"), df_panel, [0], False),
            ("psm_ipw", fit_psm_aipw(df_panel, "y", "y_bin", ["x1", "x2"], estimator="ipw"), df_panel, [0], False),
            ("psm_ra", fit_psm_aipw(df_panel, "y", "y_bin", ["x1", "x2"], estimator="ra", estimand="ATT"), df_panel, [0], True),
            ("psm_aipw", fit_psm_aipw(df_panel, "y", "y_bin", ["x1", "x2"], estimator="aipw"), df_panel, [0], False),
            ("logit", fit_discrete_count(df_panel, "y_bin", ["x1", "x2"], model_type="logit"), df_panel, [0], False),
            ("probit", fit_discrete_count(df_panel, "y_bin", ["x1", "x2"], model_type="probit"), df_panel, [0], False),
            ("poisson", fit_discrete_count(df_panel, "y_cnt", ["x1", "x2"], model_type="poisson"), df_panel, [0], False),
            ("ppml_fe", fit_discrete_count(df_panel, "y_cnt", ["x1", "x2"], model_type="ppml", fe=["firm", "year"], cluster="firm", vcov="CRV1"), df_panel, [0], False),
            ("nb2", fit_discrete_count(df_panel, "y_cnt", ["x1", "x2"], model_type="nb2"), df_panel, [0], False),
            ("mnlogit", fit_discrete_count(df_panel, "y_ord", ["x1", "x2"], model_type="mnlogit"), df_panel, [0, -1], False),
            ("ordered_logit", fit_discrete_count(df_panel, "y_ord", ["x1", "x2"], model_type="ordered_logit"), df_panel, [0, -1], False),
            ("panel_fe", fit_panel(df_panel, "y", ["x1", "x2"], entity="firm", time="year", model_type="fe"), df_panel, [0], False),
            ("panel_re", fit_panel(df_panel, "y", ["x1", "x2"], entity="firm", time="year", model_type="re"), df_panel, [0], False),
            ("panel_fd", fit_panel(df_panel, "y", ["x1", "x2"], entity="firm", time="year", model_type="fd"), df_panel, [0], False),
        ]

        for label, res, d_in, idx_list, check_se in cases:
            with self.subTest(case=label):
                clean_rep = dual_verify(res, data=d_in)
                self.assertTrue(clean_rep["verified"], f"{label} clean failed: {clean_rep}")
                self.assertTrue(clean_rep["numeric_verified"], f"{label} numeric_verified False: {clean_rep}")
                self.assertNotEqual(clean_rep["oracle"], "sanity_gate", f"{label} fell back to sanity_gate")
                self.assertIsNotNone(clean_rep["max_abs_diff"])
                self.assertLess(clean_rep["max_abs_diff"], 1e-6)

                for idx in idx_list:
                    tampered = _tamper_clone(res, idx=idx, delta=0.5)
                    self.assertTrue(tampered.sanity(max_rows=len(d_in))["passed"], f"{label} tampered sanity should pass")
                    t_rep = dual_verify(tampered, data=d_in)
                    self.assertFalse(t_rep["verified"], f"{label}[{idx}] tampered estimate passed: {t_rep}")
                    self.assertFalse(t_rep["numeric_verified"])
                    self.assertGreater(t_rep["max_abs_diff"], 1e-6)

                if check_se:
                    se_tampered = _tamper_clone(res, idx=0, delta=0.0, se_delta=0.25)
                    self.assertTrue(se_tampered.sanity(max_rows=len(d_in))["passed"])
                    s_rep = dual_verify(se_tampered, data=d_in)
                    self.assertFalse(s_rep["verified"], f"{label} tampered SE passed: {s_rep}")
                    self.assertGreater(s_rep["se_max_abs_diff"], 1e-5)

    def test_challenger_regressions_linearmodels_1fe_sa_mask_and_ordered_logit(self):
        rng = np.random.default_rng(321)

        # 1. fit_fe linearmodels 1-FE with missing values & duplicate index
        df_fe = pd.DataFrame(
            {"f": np.repeat(np.arange(10), 4), "x": rng.normal(size=40), "y": rng.normal(size=40)},
            index=[0, 1] * 20,
        )
        df_fe.iloc[0, df_fe.columns.get_loc("x")] = np.nan
        fe1 = fit_fe(df_fe, "y", "x", fe="f", cluster="f", backend="linearmodels", cross_check=True)
        self.assertEqual(fe1.nobs, 39)
        self.assertEqual(sum(fe1.sample_mask), 39)
        self.assertTrue(fe1.cross_check_report["verified"])

        # 2. sun_abraham singleton FE drops -> sum(sample_mask) == nobs and used_mask set
        rows_sa = [
            {"id": i, "t": t, "cohort": (np.nan if i >= 10 else 3), "y": float(i + t) + float(rng.normal(0.0, 0.1))}
            for i in range(20)
            for t in ([1] if i == 19 else [1, 2, 3, 4])
        ]
        df_sa = pd.DataFrame(rows_sa)
        sa = fit_staggered_did(df_sa, "y", "id", "t", estimator="sun_abraham", cohort="cohort", cross_check=True)
        self.assertEqual(sum(sa.sample_mask), sa.nobs)
        self.assertEqual(sa._verify_context.get("used_mask"), sa.sample_mask)
        self.assertTrue(sa.cross_check_report["verified"])

        # 3. ordered_logit rejects CRV1 / HC1; non-FE discrete rejects 2-way cluster
        df_ol = pd.DataFrame({
            "y_ord": rng.integers(0, 3, size=100),
            "y_bin": rng.integers(0, 2, size=100),
            "x": rng.normal(size=100),
            "cl1": rng.integers(0, 5, size=100),
            "cl2": rng.integers(0, 4, size=100),
        })
        with self.assertRaises(EngineError):
            fit_discrete_count(df_ol, "y_ord", "x", model_type="ordered_logit", cluster="cl1", vcov="CRV1")
        with self.assertRaises(EngineError):
            fit_discrete_count(df_ol, "y_ord", "x", model_type="ordered_logit", vcov="HC1")
        with self.assertRaises(EngineError):
            fit_discrete_count(df_ol, "y_bin", "x", model_type="logit", cluster=["cl1", "cl2"], vcov="CRV1")

    def test_oracle_edge_cases_and_tamper_rejection(self):
        from dataclasses import replace

        rng = np.random.default_rng(2026)

        def _tamper_within_ci(res: EconometricResult, idx: int, delta: float = 0.05) -> EconometricResult:
            ests = list(res.estimates)
            lows = list(res.ci_low)
            highs = list(res.ci_high)
            ests[idx] = float(ests[idx]) + delta
            if lows[idx] is not None and highs[idx] is not None:
                lows[idx] = min(float(lows[idx]), ests[idx] - 1.0)
                highs[idx] = max(float(highs[idx]), ests[idx] + 1.0)
            return replace(
                res,
                estimates=ests,
                ci_low=lows,
                ci_high=highs,
                _verify_context=dict(res._verify_context),
            )

        # 1. nb2 with y.max() > 2000
        n_nb = 220
        x1_nb = rng.normal(size=n_nb)
        x2_nb = rng.normal(size=n_nb)
        mu_nb = np.exp(6.5 + 0.5 * x1_nb - 0.3 * x2_nb)
        r_nb = 3.0
        y_big = rng.negative_binomial(r_nb, r_nb / (r_nb + mu_nb))
        self.assertGreater(int(y_big.max()), 2000)
        df_nb = pd.DataFrame({"y": y_big, "x1": x1_nb, "x2": x2_nb})
        res_nb = fit_discrete_count(df_nb, "y", ["x1", "x2"], model_type="nb2", cross_check=True)
        self.assertTrue(res_nb.cross_check_report["verified"])
        self.assertLess(res_nb.cross_check_report["max_abs_diff"], 1e-6)
        self.assertFalse(dual_verify(_tamper_within_ci(res_nb, 0), data=df_nb)["verified"])

        # 2. mnlogit with non-alphabetical pd.Categorical (unordered & ordered)
        for ordered in (False, True):
            y_cat = pd.Categorical(
                rng.choice(["mid", "low", "high"], size=n_nb),
                categories=["mid", "low", "high"],
                ordered=ordered,
            )
            df_mn = pd.DataFrame({"y": y_cat, "x1": x1_nb, "x2": x2_nb})
            res_mn = fit_discrete_count(df_mn, "y", ["x1", "x2"], model_type="mnlogit", cross_check=True)
            self.assertTrue(res_mn.cross_check_report["verified"])
            self.assertLess(res_mn.cross_check_report["max_abs_diff"], 1e-6)
            self.assertFalse(dual_verify(_tamper_within_ci(res_mn, -1), data=df_mn)["verified"])

        # 3. fit_panel(model_type="fe", add_constant=True) on 1-way & 2-way FE
        bal_rows = [
            {
                "id": i,
                "t": t,
                "x1": float(rng.normal()),
                "x2": float(rng.normal()),
                "y": float(10.0 + 1.5 * i + 0.4 * t + rng.normal()),
            }
            for i in range(20)
            for t in range(5)
        ]
        df_bal = pd.DataFrame(bal_rows)
        unbal_rows = [r for r in bal_rows if not (r["id"] % 4 == 0 and r["t"] == 4)]
        df_unbal = pd.DataFrame(unbal_rows)

        for ee, te in ((True, False), (False, True), (True, True)):
            res_pfe = fit_panel(
                df_unbal,
                "y",
                ["x1", "x2"],
                entity="id",
                time="t",
                model_type="fe",
                entity_effects=ee,
                time_effects=te,
                add_constant=True,
                cross_check=True,
            )
            self.assertIn("const", res_pfe.terms)
            self.assertTrue(res_pfe.cross_check_report["verified"])
            self.assertLess(res_pfe.cross_check_report["max_abs_diff"], 1e-6)
            const_idx = res_pfe.terms.index("const")
            slope_idx = res_pfe.terms.index("x1")
            self.assertFalse(dual_verify(_tamper_within_ci(res_pfe, const_idx), data=df_unbal)["verified"])
            self.assertFalse(dual_verify(_tamper_within_ci(res_pfe, slope_idx), data=df_unbal)["verified"])

        # 4. fit_panel(model_type="re", add_constant=False) on balanced & unbalanced panels
        for df_re_in in (df_bal, df_unbal):
            res_re_nc = fit_panel(
                df_re_in,
                "y",
                ["x1", "x2"],
                entity="id",
                time="t",
                model_type="re",
                add_constant=False,
                cross_check=True,
            )
            self.assertNotIn("const", res_re_nc.terms)
            self.assertTrue(res_re_nc.cross_check_report["verified"])
            self.assertLess(res_re_nc.cross_check_report["max_abs_diff"], 1e-6)
            self.assertFalse(dual_verify(_tamper_within_ci(res_re_nc, 0), data=df_re_in)["verified"])

        # 5. fit_fe & fit_did_twfe with collinear control absorbed by FE + tamper & forgery rejection
        f1 = np.repeat(np.arange(12), 5)
        f2 = np.tile(np.arange(5), 12)
        df_col = pd.DataFrame({
            "f1": f1,
            "f2": f2,
            "x": rng.normal(size=60),
            "time_invariant_col": np.repeat(rng.normal(size=12), 5),
            "c_tv": rng.normal(size=60),
            "treat": ((f1 < 6) & (f2 >= 2)).astype(int),
            "y": rng.normal(size=60),
        })
        res_fe_abs = fit_fe(df_col, "y", "x", controls=["time_invariant_col"], fe=["f1", "f2"], cluster="f1", cross_check=True)
        self.assertEqual(res_fe_abs.terms, ["x"])
        self.assertEqual(res_fe_abs.diagnostics.get("dropped_collinear"), ["time_invariant_col"])
        self.assertTrue(res_fe_abs.cross_check_report["verified"])
        self.assertLess(res_fe_abs.cross_check_report["max_abs_diff"], 1e-6)
        self.assertFalse(dual_verify(_tamper_within_ci(res_fe_abs, 0), data=df_col)["verified"])

        res_twfe_abs = fit_did_twfe(df_col, "y", "treat", controls=["time_invariant_col"], entity="f1", time="f2", cluster="f1", cross_check=True)
        self.assertEqual(res_twfe_abs.terms, ["treat"])
        self.assertTrue(res_twfe_abs.cross_check_report["verified"])
        self.assertFalse(dual_verify(_tamper_within_ci(res_twfe_abs, 0), data=df_col)["verified"])

        # Forging dropped_collinear for a non-collinear control must fail closed
        res_tv = fit_fe(df_col, "y", "x", controls=["c_tv"], fe=["f1", "f2"], cluster="f1", cross_check=True)
        forged_drop = replace(
            res_tv,
            terms=["x"],
            estimates=[res_tv.estimates[0]],
            std_errors=[res_tv.std_errors[0]],
            t_stats=[res_tv.t_stats[0]],
            p_values=[res_tv.p_values[0]],
            ci_low=[res_tv.ci_low[0]],
            ci_high=[res_tv.ci_high[0]],
            vcov_matrix=[[res_tv.vcov_matrix[0][0]]],
            diagnostics={**res_tv.diagnostics, "dropped_collinear": ["c_tv"]},
            _verify_context=dict(res_tv._verify_context),
        )
        self.assertFalse(dual_verify(forged_drop, data=df_col)["verified"])

        # 6. fit_panel(model_type="fd", add_constant=True) raises EngineError("INVALID_ARGUMENT")
        with self.assertRaises(EngineError) as fd_err:
            fit_panel(df_bal, "y", ["x1", "x2"], entity="id", time="t", model_type="fd", add_constant=True)
        self.assertEqual(fd_err.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(fd_err.exception.field, "add_constant")

    def test_iteration4_static_2x2_mnlogit_unused_and_panel_collinearity(self):
        from dataclasses import replace

        rng = np.random.default_rng(2027)

        def _tamper_within_ci(res: EconometricResult, idx: int, delta: float = 0.05) -> EconometricResult:
            ests = list(res.estimates)
            lows = list(res.ci_low)
            highs = list(res.ci_high)
            ests[idx] = float(ests[idx]) + delta
            if lows[idx] is not None and highs[idx] is not None:
                lows[idx] = min(float(lows[idx]), ests[idx] - 1.0)
                highs[idx] = max(float(highs[idx]), ests[idx] + 1.0)
            return replace(
                res,
                estimates=ests,
                ci_low=lows,
                ci_high=highs,
                _verify_context=dict(res._verify_context),
            )

        # 1. did_twfe static_2x2 without FE + CRV1/hetero: positive + forged omission rejection
        n_did = 120
        df_did = pd.DataFrame({
            "entity": np.repeat(np.arange(30), 4),
            "treat": np.repeat(np.array([0, 1] * 15), 4),
            "post": np.tile(np.array([0, 0, 1, 1]), 30),
            "x1": rng.normal(size=n_did),
        })
        df_did["y"] = 1.0 + 0.5 * df_did["treat"] + 0.4 * df_did["post"] + 1.2 * df_did["treat"] * df_did["post"] + 0.7 * df_did["x1"] + rng.normal(scale=0.5, size=n_did)

        for vcov_kind, cl_arg in (("CRV1", "entity"), ("hetero", None)):
            r_2x2 = fit_did_twfe(df_did, "y", "treat", post="post", controls=["x1"], cluster=cl_arg, vcov=vcov_kind, cross_check=True)
            self.assertTrue(r_2x2.cross_check_report["verified"])
            self.assertLess(r_2x2.cross_check_report["max_abs_diff"], 1e-6)
            self.assertFalse(dual_verify(_tamper_within_ci(r_2x2, r_2x2.terms.index("treat:post")), data=df_did)["verified"])

            ols_vcov = "HC1" if vcov_kind == "hetero" else vcov_kind
            r_ols = fit_ols(df_did, "y", ["x1"], cluster=cl_arg, vcov=ols_vcov)
            forged_omit_att = replace(
                r_ols,
                method="did_twfe",
                estimand="ATT",
                _verify_context=dict(r_2x2._verify_context),
            )
            rep_omit = dual_verify(forged_omit_att, data=df_did)
            self.assertFalse(rep_omit["verified"])
            self.assertEqual(rep_omit["details"].get("reason"), "did_2x2_term_or_collinear_mismatch")

            # Forging dropped_collinear on fe=[] static_2x2 must also fail closed
            forged_drop_2x2 = replace(
                r_2x2,
                diagnostics={**r_2x2.diagnostics, "dropped_collinear": ["x1"]},
                _verify_context=dict(r_2x2._verify_context),
            )
            self.assertFalse(dual_verify(forged_drop_2x2, data=df_did)["verified"])

        # 2. mnlogit with unused pd.Categorical categories (unused_tail, unused_head, and dropped via NaN in x1)
        n_mn = 180
        x1_mn = rng.normal(size=n_mn)
        x2_mn = rng.normal(size=n_mn)
        base_cats = rng.choice(["mid", "low", "high"], size=n_mn)

        for cats_spec in (["mid", "low", "high", "unused_tail"], ["unused_head", "mid", "low", "high"]):
            df_u = pd.DataFrame({
                "y": pd.Categorical(base_cats, categories=cats_spec, ordered=False),
                "x1": x1_mn,
                "x2": x2_mn,
            })
            res_u = fit_discrete_count(df_u, "y", ["x1", "x2"], model_type="mnlogit", cross_check=True)
            self.assertTrue(res_u.cross_check_report["verified"])
            self.assertLess(res_u.cross_check_report["max_abs_diff"], 1e-6)
            self.assertFalse(dual_verify(_tamper_within_ci(res_u, -1), data=df_u)["verified"])

        rare_cats = list(base_cats)
        rare_cats.append("rare")
        df_rare = pd.DataFrame({
            "y": pd.Categorical(rare_cats, categories=["mid", "low", "high", "rare"], ordered=False),
            "x1": np.append(x1_mn, np.nan),
            "x2": np.append(x2_mn, 0.2),
        })
        res_rare = fit_discrete_count(df_rare, "y", ["x1", "x2"], model_type="mnlogit", cross_check=True)
        self.assertTrue(res_rare.cross_check_report["verified"])
        self.assertLess(res_rare.cross_check_report["max_abs_diff"], 1e-6)
        self.assertFalse(dual_verify(_tamper_within_ci(res_rare, 0), data=df_rare)["verified"])

        # If NaN drop leaves < 2 active categories, raise EngineError("INVALID_ARGUMENT")
        df_one_cat = pd.DataFrame({
            "y": pd.Categorical(["a", "a", "a", "b"], categories=["a", "b"], ordered=False),
            "x1": [0.1, 0.2, 0.3, np.nan],
        })
        with self.assertRaises(EngineError) as one_cat_err:
            fit_discrete_count(df_one_cat, "y", ["x1"], model_type="mnlogit")
        self.assertEqual(one_cat_err.exception.code, "INVALID_ARGUMENT")

        # 3. linearmodels PanelOLS exact regressor collinearity wraps ValueError as EngineError("DATA_COLLINEARITY")
        rows_col = [
            {
                "id": i,
                "t": t,
                "x1": float(rng.normal()),
                "y": float(rng.normal()),
            }
            for i in range(12)
            for t in range(5)
        ]
        df_lm = pd.DataFrame(rows_col)
        df_lm["x2_dup"] = 2.0 * df_lm["x1"]
        with self.assertRaises(EngineError) as fe_col_err:
            fit_fe(df_lm, "y", ["x1", "x2_dup"], fe=["id"], cluster="id", backend="linearmodels")
        self.assertEqual(fe_col_err.exception.code, "DATA_COLLINEARITY")
        self.assertEqual(fe_col_err.exception.field, "x")

        with self.assertRaises(EngineError) as pfe_col_err:
            fit_panel(df_lm, "y", ["x1", "x2_dup"], entity="id", time="t", model_type="fe")
        self.assertEqual(pfe_col_err.exception.code, "DATA_COLLINEARITY")
        self.assertEqual(pfe_col_err.exception.field, "x")

    def test_iteration5_fail_closed_dual_verify_and_hausman_alignment(self):
        from dataclasses import replace

        rng = np.random.default_rng(2028)

        def _dup_replace(res: EconometricResult, victim_term: str, donor_term: str) -> EconometricResult:
            v_i = res.terms.index(victim_term)
            d_i = res.terms.index(donor_term)
            terms = list(res.terms)
            ests = list(res.estimates)
            ses = list(res.std_errors)
            ts = list(res.t_stats)
            ps = list(res.p_values)
            lows = list(res.ci_low)
            highs = list(res.ci_high)
            terms[v_i] = donor_term
            for arr in (ests, ses, ts, ps, lows, highs):
                arr[v_i] = arr[d_i]
            return replace(
                res,
                terms=terms,
                estimates=ests,
                std_errors=ses,
                t_stats=ts,
                p_values=ps,
                ci_low=lows,
                ci_high=highs,
                _verify_context=dict(res._verify_context),
            )

        def _append_dup(res: EconometricResult, donor_idx: int = 0) -> EconometricResult:
            return replace(
                res,
                terms=[*res.terms, res.terms[donor_idx]],
                estimates=[*res.estimates, res.estimates[donor_idx]],
                std_errors=[*res.std_errors, res.std_errors[donor_idx]],
                t_stats=[*res.t_stats, res.t_stats[donor_idx]],
                p_values=[*res.p_values, res.p_values[donor_idx]],
                ci_low=[*res.ci_low, res.ci_low[donor_idx]],
                ci_high=[*res.ci_high, res.ci_high[donor_idx]],
                _verify_context=dict(res._verify_context),
            )

        # 1. Challenger Attack 1: did_twfe static_2x2 (fe=[], vcov in ("HC1", "iid"))
        n_did = 120
        df_did = pd.DataFrame({
            "treat": np.repeat(np.array([0, 1] * 15), 4),
            "post": np.tile(np.array([0, 0, 1, 1]), 30),
            "x1": rng.normal(size=n_did),
        })
        df_did["y"] = 1.0 + 0.5 * df_did["treat"] + 0.4 * df_did["post"] + 1.4 * df_did["treat"] * df_did["post"] + 0.6 * df_did["x1"] + rng.normal(scale=0.4, size=n_did)
        for vcov_k in ("HC1", "iid"):
            r_2x2 = fit_did_twfe(df_did, "y", "treat", post="post", controls=["x1"], vcov=vcov_k, cross_check=True)
            self.assertTrue(r_2x2.cross_check_report["verified"])
            forged_dup = _dup_replace(r_2x2, "treat:post", "treat")
            self.assertTrue(forged_dup.sanity(max_rows=len(df_did))["passed"])
            self.assertFalse(dual_verify(forged_dup, data=df_did)["verified"])
            forged_drop = replace(
                r_2x2,
                diagnostics={**r_2x2.diagnostics, "dropped_collinear": ["x1"]},
                _verify_context=dict(r_2x2._verify_context),
            )
            self.assertFalse(dual_verify(forged_drop, data=df_did)["verified"])
            forged_extra = _append_dup(r_2x2, 0)
            self.assertFalse(dual_verify(forged_extra, data=df_did)["verified"])

        # 2. Challenger Attack 2: iv_2sls no-FE & FE duplicate-term omission of endog + forged dropped_collinear
        n_iv = 160
        firm_iv = np.repeat(np.arange(20), 8)
        z_iv = rng.normal(size=n_iv)
        u_iv = rng.normal(size=n_iv)
        d_iv = 0.8 * z_iv + 0.5 * u_iv + rng.normal(scale=0.4, size=n_iv)
        x1_iv = rng.normal(size=n_iv)
        y_iv = 1.0 + 1.5 * d_iv - 0.5 * x1_iv + u_iv + 0.2 * (firm_iv % 5)
        df_iv = pd.DataFrame({"id": firm_iv, "y": y_iv, "d": d_iv, "z": z_iv, "x1": x1_iv})
        for vcov_k in ("robust", "unadjusted"):
            r_iv = fit_iv_2sls(df_iv, "y", "d", "z", controls=["x1"], vcov=vcov_k, cross_check=True)
            self.assertTrue(r_iv.cross_check_report["verified"])
            forged_iv = _dup_replace(r_iv, "d", "const")
            self.assertTrue(forged_iv.sanity(max_rows=len(df_iv))["passed"])
            self.assertFalse(dual_verify(forged_iv, data=df_iv)["verified"])
            forged_iv_drop = replace(
                r_iv,
                diagnostics={**r_iv.diagnostics, "dropped_collinear": ["x1"]},
                _verify_context=dict(r_iv._verify_context),
            )
            self.assertFalse(dual_verify(forged_iv_drop, data=df_iv)["verified"])

        r_iv_fe = fit_iv_2sls(df_iv, "y", "d", "z", controls=["x1"], fe="id", cluster="id", vcov="clustered", cross_check=True)
        self.assertTrue(r_iv_fe.cross_check_report["verified"])
        forged_iv_fe = _dup_replace(r_iv_fe, "d", "x1")
        self.assertTrue(forged_iv_fe.sanity(max_rows=len(df_iv))["passed"])
        self.assertFalse(dual_verify(forged_iv_fe, data=df_iv)["verified"])
        forged_iv_fe_drop = replace(
            r_iv_fe,
            diagnostics={**r_iv_fe.diagnostics, "dropped_collinear": ["x1"]},
            _verify_context=dict(r_iv_fe._verify_context),
        )
        self.assertFalse(dual_verify(forged_iv_fe_drop, data=df_iv)["verified"])

        # 3. Challenger Attack 3: staggered_did_did2s rel_time=None ("tr::0" control-cell bypass) & rel_time event-study
        df_stag = _make_staggered_did_df(seed=303)
        r_d2 = fit_staggered_did(df_stag, "y", "firm", "year", estimator="did2s", treatment="treat", cluster="firm", cross_check=True)
        self.assertTrue(r_d2.cross_check_report["verified"])
        for bad_term, bad_est in (("treat::0", 0.0), ("treat::2", 0.0), ("evil::1", r_d2.estimates[0]), ("treat::abc", r_d2.estimates[0])):
            forged_d2 = replace(
                r_d2,
                terms=[bad_term],
                estimates=[bad_est],
                ci_low=[bad_est - 1.0],
                ci_high=[bad_est + 1.0],
                _verify_context=dict(r_d2._verify_context),
            )
            self.assertTrue(forged_d2.sanity(max_rows=len(df_stag))["passed"])
            self.assertFalse(dual_verify(forged_d2, data=df_stag)["verified"], f"did2s {bad_term} should fail")
        self.assertFalse(dual_verify(_append_dup(r_d2, 0), data=df_stag)["verified"])
        self.assertFalse(dual_verify(replace(r_d2, diagnostics={**r_d2.diagnostics, "dropped_collinear": ["x"]}, _verify_context=dict(r_d2._verify_context)), data=df_stag)["verified"])

        r_d2_es = fit_staggered_did(df_stag, "y", "firm", "year", estimator="did2s", treatment="treat", rel_time="rel_time", cluster="firm", cross_check=True)
        self.assertTrue(r_d2_es.cross_check_report["verified"])
        self.assertFalse(dual_verify(_append_dup(r_d2_es, 0), data=df_stag)["verified"])
        # Omitting post-treatment periods from event study must fail closed
        pre_only_idx = [i for i, t in enumerate(r_d2_es.terms) if t.startswith("rel_time::-") and "::-" in t]
        self.assertGreater(len(pre_only_idx), 0)
        forged_pre_only = replace(
            r_d2_es,
            terms=[r_d2_es.terms[i] for i in pre_only_idx],
            estimates=[r_d2_es.estimates[i] for i in pre_only_idx],
            std_errors=[r_d2_es.std_errors[i] for i in pre_only_idx],
            t_stats=[r_d2_es.t_stats[i] for i in pre_only_idx],
            p_values=[r_d2_es.p_values[i] for i in pre_only_idx],
            ci_low=[r_d2_es.ci_low[i] for i in pre_only_idx],
            ci_high=[r_d2_es.ci_high[i] for i in pre_only_idx],
            _verify_context=dict(r_d2_es._verify_context),
        )
        self.assertFalse(dual_verify(forged_pre_only, data=df_stag)["verified"])

        # 4. Global sibling duplicate-term, swapped-term, and forged dropped_collinear attacks
        df_p = _make_ols_fe_panel(seed=404, n_firms=24, n_years=5)
        df_p["y_bin"] = (df_p["y"] > df_p["y"].median()).astype(int)
        df_p["y_cnt"] = rng.poisson(np.exp(0.3 + 0.4 * df_p["x1"] - 0.2 * df_p["x2"]))
        df_p["y_ord"] = np.where(df_p["y"] < df_p["y"].quantile(0.33), 0, np.where(df_p["y"] < df_p["y"].quantile(0.66), 1, 2))
        df_p["unit"] = np.arange(len(df_p))

        r_ols = fit_ols(df_p, "y", ["x1", "x2"], cross_check=True)
        self.assertFalse(dual_verify(_dup_replace(r_ols, "x2", "x1"), data=df_p)["verified"])
        self.assertFalse(dual_verify(replace(r_ols, diagnostics={**r_ols.diagnostics, "dropped_collinear": ["x2"]}, _verify_context=dict(r_ols._verify_context)), data=df_p)["verified"])

        r_logit = fit_discrete_count(df_p, "y_bin", ["x1", "x2"], model_type="logit", cross_check=True)
        self.assertFalse(dual_verify(_dup_replace(r_logit, "x2", "x1"), data=df_p)["verified"])
        self.assertFalse(dual_verify(replace(r_logit, terms=["const", "x2", "x1"], _verify_context=dict(r_logit._verify_context)), data=df_p)["verified"])
        self.assertFalse(dual_verify(replace(r_logit, diagnostics={**r_logit.diagnostics, "dropped_collinear": ["x1"]}, _verify_context=dict(r_logit._verify_context)), data=df_p)["verified"])

        r_mn = fit_discrete_count(df_p, "y_ord", ["x1", "x2"], model_type="mnlogit", cross_check=True)
        swapped_mn_terms = list(r_mn.terms)
        swapped_mn_terms[1], swapped_mn_terms[2] = swapped_mn_terms[2], swapped_mn_terms[1]
        self.assertFalse(dual_verify(replace(r_mn, terms=swapped_mn_terms, _verify_context=dict(r_mn._verify_context)), data=df_p)["verified"])
        self.assertFalse(dual_verify(_append_dup(r_mn, 0), data=df_p)["verified"])

        r_ord = fit_discrete_count(df_p, "y_ord", ["x1", "x2"], model_type="ordered_logit", cross_check=True)
        self.assertFalse(dual_verify(replace(r_ord, terms=["x2", "x1", *r_ord.terms[2:]], _verify_context=dict(r_ord._verify_context)), data=df_p)["verified"])
        self.assertFalse(dual_verify(_append_dup(r_ord, 0), data=df_p)["verified"])

        r_ppml_fe = fit_discrete_count(df_p, "y_cnt", ["x1", "x2"], model_type="ppml", fe="firm", cluster="firm", vcov="CRV1", cross_check=True)
        self.assertFalse(dual_verify(_dup_replace(r_ppml_fe, "x2", "x1"), data=df_p)["verified"])
        self.assertFalse(dual_verify(replace(r_ppml_fe, diagnostics={**r_ppml_fe.diagnostics, "dropped_collinear": ["x1"]}, _verify_context=dict(r_ppml_fe._verify_context)), data=df_p)["verified"])

        r_psm = fit_psm_aipw(df_p, "y", "y_bin", ["x1", "x2"], estimator="aipw", cross_check=True)
        self.assertFalse(dual_verify(replace(r_psm, terms=["ATE(bogus)"], _verify_context=dict(r_psm._verify_context)), data=df_p)["verified"])
        self.assertFalse(dual_verify(replace(r_psm, diagnostics={**r_psm.diagnostics, "dropped_collinear": ["x1"]}, _verify_context=dict(r_psm._verify_context)), data=df_p)["verified"])

        rx = rng.uniform(-1.0, 1.0, size=360)
        df_rd = pd.DataFrame({"x": rx, "y": 1.0 + 0.6 * rx + 2.0 * (rx >= 0.0) + rng.normal(0.0, 0.4, size=360)})
        r_rd = fit_rdd(df_rd, "y", "x", cross_check=True)
        self.assertFalse(dual_verify(_append_dup(r_rd, 0), data=df_rd)["verified"])
        self.assertFalse(dual_verify(replace(r_rd, diagnostics={**r_rd.diagnostics, "dropped_collinear": ["x"]}, _verify_context=dict(r_rd._verify_context)), data=df_rd)["verified"])

        r_re = fit_panel(df_p, "y", ["x1", "x2"], entity="firm", time="year", model_type="re", cross_check=True)
        self.assertFalse(dual_verify(replace(r_re, terms=["const", "x2", "x1"], _verify_context=dict(r_re._verify_context)), data=df_p)["verified"])
        self.assertFalse(dual_verify(replace(r_re, diagnostics={**r_re.diagnostics, "dropped_collinear": ["x1"]}, _verify_context=dict(r_re._verify_context)), data=df_p)["verified"])

        r_fd = fit_panel(df_p, "y", ["x1", "x2"], entity="firm", time="year", model_type="fd", cross_check=True)
        self.assertFalse(dual_verify(replace(r_fd, terms=["x2", "x1"], _verify_context=dict(r_fd._verify_context)), data=df_p)["verified"])
        self.assertFalse(dual_verify(replace(r_fd, diagnostics={**r_fd.diagnostics, "dropped_collinear": ["x1"]}, _verify_context=dict(r_fd._verify_context)), data=df_p)["verified"])

        # 5. fit_panel(..., hausman=True) alignment with absorbed time-invariant control
        df_p["z_ti"] = df_p.groupby("firm")["x1"].transform("mean")
        r_h_fe = fit_panel(df_p, "y", ["x1"], controls=["z_ti"], entity="firm", time="year", model_type="fe", hausman=True, cross_check=True)
        self.assertTrue(r_h_fe.cross_check_report["verified"])
        self.assertEqual(r_h_fe.diagnostics.get("dropped_collinear"), ["z_ti"])
        self.assertIn("hausman", r_h_fe.diagnostics)

        with self.assertRaises(EngineError) as h_abs_err:
            fit_panel(df_p, "y", ["z_ti"], entity="firm", time="year", model_type="re", hausman=True)
        self.assertEqual(h_abs_err.exception.code, "DATA_COLLINEARITY")
        self.assertEqual(h_abs_err.exception.field, "x")

    def test_iteration6_label_swap_and_cutpoint_tamper_rejection(self):
        from dataclasses import replace

        rng = np.random.default_rng(2029)
        n_obs = 240
        x1 = rng.normal(size=n_obs)
        x2 = rng.normal(size=n_obs)
        lat = 0.8 * x1 - 0.5 * x2 + rng.logistic(size=n_obs)
        y_int = np.where(lat < -0.6, 0, np.where(lat < 0.6, 1, 2))

        # 1. mnlogit: (a) int y (0, 1, 2)
        df_mn_int = pd.DataFrame({"y": y_int, "x1": x1, "x2": x2})
        r_mn_int = fit_discrete_count(df_mn_int, "y", ["x1", "x2"], model_type="mnlogit", cross_check=True)
        self.assertEqual(r_mn_int.terms, ["1:const", "1:x1", "1:x2", "2:const", "2:x1", "2:x2"])
        self.assertTrue(r_mn_int.cross_check_report["verified"])
        self.assertLess(r_mn_int.cross_check_report["max_abs_diff"], 1e-6)

        for forged_terms in (
            ["2:const", "2:x1", "2:x2", "1:const", "1:x1", "1:x2"],
            ["BOGUS_A:const", "BOGUS_A:x1", "BOGUS_A:x2", "BOGUS_B:const", "BOGUS_B:x1", "BOGUS_B:x2"],
            ["0:const", "0:x1", "0:x2", "2:const", "2:x1", "2:x2"],
        ):
            rep = dual_verify(replace(r_mn_int, terms=forged_terms, _verify_context=dict(r_mn_int._verify_context)), data=df_mn_int)
            self.assertFalse(rep["verified"], f"Expected mnlogit reject for {forged_terms}")
            self.assertEqual(rep["details"].get("reason"), "mnlogit_term_mismatch")

        # (b) pd.Categorical y (low, mid, high)
        cat_map = np.array(["low", "mid", "high"])[y_int]
        df_mn_cat = pd.DataFrame({
            "y": pd.Categorical(cat_map, categories=["low", "mid", "high"], ordered=False),
            "x1": x1,
            "x2": x2,
        })
        r_mn_cat = fit_discrete_count(df_mn_cat, "y", ["x1", "x2"], model_type="mnlogit", cross_check=True)
        self.assertEqual(r_mn_cat.terms, ["mid:const", "mid:x1", "mid:x2", "high:const", "high:x1", "high:x2"])
        self.assertTrue(r_mn_cat.cross_check_report["verified"])
        for forged_terms in (
            ["high:const", "high:x1", "high:x2", "mid:const", "mid:x1", "mid:x2"],
            ["low:const", "low:x1", "low:x2", "evil_alt:const", "evil_alt:x1", "evil_alt:x2"],
        ):
            rep = dual_verify(replace(r_mn_cat, terms=forged_terms, _verify_context=dict(r_mn_cat._verify_context)), data=df_mn_cat)
            self.assertFalse(rep["verified"])
            self.assertEqual(rep["details"].get("reason"), "mnlogit_term_mismatch")

        # (c) Colon in both y and x
        colon_y = np.array(["a:1", "b:2", "c:3"])[y_int]
        df_mn_colon = pd.DataFrame({"y": colon_y, "a:b": x1, "x2": x2})
        r_mn_colon = fit_discrete_count(df_mn_colon, "y", ["a:b", "x2"], model_type="mnlogit", cross_check=True)
        self.assertEqual(r_mn_colon.terms, ["b:2:const", "b:2:a:b", "b:2:x2", "c:3:const", "c:3:a:b", "c:3:x2"])
        self.assertTrue(r_mn_colon.cross_check_report["verified"])
        self.assertLess(r_mn_colon.cross_check_report["max_abs_diff"], 1e-6)
        swapped_colon = ["c:3:const", "c:3:a:b", "c:3:x2", "b:2:const", "b:2:a:b", "b:2:x2"]
        rep_colon_swap = dual_verify(replace(r_mn_colon, terms=swapped_colon, _verify_context=dict(r_mn_colon._verify_context)), data=df_mn_colon)
        self.assertFalse(rep_colon_swap["verified"])
        self.assertEqual(rep_colon_swap["details"].get("reason"), "mnlogit_term_mismatch")

        # (d) float-int y (0.0, 1.0, 2.0)
        df_mn_flt = pd.DataFrame({"y": y_int.astype(float), "x1": x1, "x2": x2})
        r_mn_flt = fit_discrete_count(df_mn_flt, "y", ["x1", "x2"], model_type="mnlogit", cross_check=True)
        self.assertEqual(r_mn_flt.terms, ["1:const", "1:x1", "1:x2", "2:const", "2:x1", "2:x2"])
        self.assertTrue(r_mn_flt.cross_check_report["verified"])
        self.assertLess(r_mn_flt.cross_check_report["max_abs_diff"], 1e-6)

        # 2. ordered_logit: 0/1/2, 1/3/5, and 0.0/1.0/2.0 positive + cutpoint swap/bogus/non-adjacent rejection
        for y_vals, exp_cuts in (
            (y_int, ["0/1", "1/2"]),
            (np.where(y_int == 0, 1, np.where(y_int == 1, 3, 5)), ["1/3", "3/5"]),
            (y_int.astype(float), ["0/1", "1/2"]),
        ):
            df_ord = pd.DataFrame({"y": y_vals, "x1": x1, "x2": x2})
            r_ord = fit_discrete_count(df_ord, "y", ["x1", "x2"], model_type="ordered_logit", cross_check=True)
            self.assertEqual(r_ord.terms, ["x1", "x2", *exp_cuts])
            self.assertTrue(r_ord.cross_check_report["verified"])
            self.assertLess(r_ord.cross_check_report["max_abs_diff"], 1e-6)

        df_ord0 = pd.DataFrame({"y": y_int, "x1": x1, "x2": x2})
        r_ord0 = fit_discrete_count(df_ord0, "y", ["x1", "x2"], model_type="ordered_logit", cross_check=True)
        # Swap cutpoints terms-only
        rep_cut_swap_terms = dual_verify(
            replace(r_ord0, terms=["x1", "x2", "1/2", "0/1"], _verify_context=dict(r_ord0._verify_context)),
            data=df_ord0,
        )
        self.assertFalse(rep_cut_swap_terms["verified"])
        self.assertEqual(rep_cut_swap_terms["details"].get("reason"), "ordered_logit_term_mismatch")
        # Swap both cutpoint terms and estimates
        rep_cut_swap_both = dual_verify(
            replace(
                r_ord0,
                terms=["x1", "x2", "1/2", "0/1"],
                estimates=[r_ord0.estimates[0], r_ord0.estimates[1], r_ord0.estimates[3], r_ord0.estimates[2]],
                std_errors=[r_ord0.std_errors[0], r_ord0.std_errors[1], r_ord0.std_errors[3], r_ord0.std_errors[2]],
                t_stats=[r_ord0.t_stats[0], r_ord0.t_stats[1], r_ord0.t_stats[3], r_ord0.t_stats[2]],
                p_values=[r_ord0.p_values[0], r_ord0.p_values[1], r_ord0.p_values[3], r_ord0.p_values[2]],
                ci_low=[r_ord0.ci_low[0], r_ord0.ci_low[1], r_ord0.ci_low[3], r_ord0.ci_low[2]],
                ci_high=[r_ord0.ci_high[0], r_ord0.ci_high[1], r_ord0.ci_high[3], r_ord0.ci_high[2]],
                _verify_context=dict(r_ord0._verify_context),
            ),
            data=df_ord0,
        )
        self.assertFalse(rep_cut_swap_both["verified"])
        self.assertEqual(rep_cut_swap_both["details"].get("reason"), "ordered_logit_term_mismatch")

        for bad_cuts in (["x1", "x2", "BOGUS/CUT", "1/2"], ["x1", "x2", "0/2", "1/2"]):
            rep_bad = dual_verify(replace(r_ord0, terms=bad_cuts, _verify_context=dict(r_ord0._verify_context)), data=df_ord0)
            self.assertFalse(rep_bad["verified"])
            self.assertEqual(rep_bad["details"].get("reason"), "ordered_logit_term_mismatch")

        # 3. rdd_sharp (p=1 fast path & p=2 epanechnikov + covariates) & rdd_fuzzy Bias-Corrected <-> Robust swap rejection
        n_rd = 420
        rx = rng.uniform(-1.0, 1.0, size=n_rd)
        cov1 = rng.normal(size=n_rd)
        treat_fz = (rng.uniform(size=n_rd) < (0.2 + 0.6 * (rx >= 0.0))).astype(float)
        y_rd = 1.0 + 0.7 * rx + 0.3 * cov1 + 2.2 * (rx >= 0.0) + rng.normal(scale=0.4, size=n_rd)
        y_fz = 1.0 + 0.5 * rx + 2.5 * treat_fz + rng.normal(scale=0.4, size=n_rd)
        df_rd = pd.DataFrame({"x": rx, "cov1": cov1, "y": y_rd, "y_fz": y_fz, "fuzzy": treat_fz})

        for r_rd in (
            fit_rdd(df_rd, "y", "x", p=1, kernel="triangular", cross_check=True),
            fit_rdd(df_rd, "y", "x", p=2, covariates=["cov1"], kernel="epanechnikov", cross_check=True),
            fit_rdd(df_rd, "y_fz", "x", fuzzy="fuzzy", cross_check=True),
        ):
            self.assertEqual(r_rd.terms, ["Conventional", "Bias-Corrected", "Robust"])
            self.assertTrue(r_rd.cross_check_report["verified"])
            rep_rd_swap = dual_verify(
                replace(r_rd, terms=["Conventional", "Robust", "Bias-Corrected"], _verify_context=dict(r_rd._verify_context)),
                data=df_rd,
            )
            self.assertFalse(rep_rd_swap["verified"])
            self.assertEqual(rep_rd_swap["details"].get("reason"), "rdd_term_mismatch")

        # 4. Sibling _oracle_wls_fe_sandwich: weighted & HC2/HC3 OLS const <-> x1 swap rejection
        df_w = pd.DataFrame({
            "x1": x1,
            "x2": x2,
            "w": rng.uniform(0.5, 2.0, size=n_obs),
            "y": 1.5 + 2.0 * x1 - 0.7 * x2 + rng.normal(scale=0.5, size=n_obs),
        })
        for r_ols_sw in (
            fit_ols(df_w, "y", ["x1", "x2"], weights="w", vcov="HC1", cross_check=True),
            fit_ols(df_w, "y", ["x1", "x2"], vcov="HC2", cross_check=True),
            fit_ols(df_w, "y", ["x1", "x2"], vcov="HC3", cross_check=True),
        ):
            self.assertTrue(r_ols_sw.cross_check_report["verified"])
            swapped = ["x1", "const", "x2"]
            rep_ols_swap = dual_verify(
                replace(r_ols_sw, terms=swapped, _verify_context=dict(r_ols_sw._verify_context)),
                data=df_w,
            )
            self.assertFalse(rep_ols_swap["verified"])

    def test_iteration6_panel_re_time_invariant_and_fe_absorption_guards(self):
        from dataclasses import replace

        rng = np.random.default_rng(2030)
        n_firms, n_years = 24, 5
        firm_noise = rng.normal(size=n_firms)
        firm_ti2 = rng.normal(size=n_firms)
        year_fe = rng.normal(scale=0.5, size=n_years)
        rows = []
        for i in range(n_firms):
            z_ti = float(i % 5) + 10.0 + 0.3 * float(firm_noise[i])
            z_ti2 = 2.0 + float(firm_ti2[i])
            x2_raw = rng.normal(size=n_years)
            x2_dm_arr = x2_raw - float(np.mean(x2_raw))
            for t_idx in range(n_years):
                x1 = float(rng.normal()) + 0.25 * float(firm_noise[i])
                x2_dm = float(x2_dm_arr[t_idx])
                y = 1.0 + 1.8 * x1 + 0.6 * z_ti - 0.9 * x2_dm + 0.4 * float(firm_noise[i]) + float(year_fe[t_idx]) + float(rng.normal(scale=0.4))
                rows.append({
                    "firm": i,
                    "year": 2019 + t_idx,
                    "x1": x1,
                    "x2_dm": x2_dm,
                    "z_ti": z_ti,
                    "z_ti2": z_ti2,
                    "x1_plus_z": x1 + z_ti,
                    "z_2way": float(firm_noise[i]) + float(year_fe[t_idx]),
                    "const_col": 3.0,
                    "x_dup": 2.0 * x1,
                    "y": y,
                })
        df_bal = pd.DataFrame(rows)
        # Drop 1 obs from first 4 firms for unbalanced panel testing
        drop_mask = ~((df_bal["firm"] < 4) & (df_bal["year"] == 2023))
        df_unbal = df_bal.loc[drop_mask].reset_index(drop=True)

        # 1. RE + z_ti positive & tamper checks (balanced & unbalanced, add_constant=True/False)
        for df_case in (df_bal, df_unbal):
            for use_c in (True, False):
                r_re = fit_panel(
                    df_case,
                    "y",
                    ["x1", "z_ti"],
                    entity="firm",
                    time="year",
                    model_type="re",
                    add_constant=use_c,
                    hausman=True,
                    cross_check=True,
                )
                self.assertTrue(r_re.cross_check_report["verified"])
                self.assertLess(r_re.cross_check_report["max_abs_diff"], 1e-6)
                self.assertIn("hausman", r_re.diagnostics)
                self.assertIn("applicable", r_re.diagnostics["hausman"])

                for term_name in r_re.terms:
                    idx = r_re.terms.index(term_name)
                    ests = list(r_re.estimates)
                    lows = list(r_re.ci_low)
                    highs = list(r_re.ci_high)
                    ests[idx] = float(ests[idx]) + 0.05
                    lows[idx] = min(float(lows[idx]), ests[idx] - 1.0)
                    highs[idx] = max(float(highs[idx]), ests[idx] + 1.0)
                    tampered = replace(r_re, estimates=ests, ci_low=lows, ci_high=highs, _verify_context=dict(r_re._verify_context))
                    self.assertFalse(dual_verify(tampered, data=df_case)["verified"], f"Expected reject for tampering {term_name}")

        # Sole time-invariant z_ti in RE (add_constant=True/False)
        for use_c in (True, False):
            r_re_sole = fit_panel(
                df_bal,
                "y",
                ["z_ti"],
                entity="firm",
                time="year",
                model_type="re",
                add_constant=use_c,
                hausman=False,
                cross_check=True,
            )
            self.assertTrue(r_re_sole.cross_check_report["verified"])
            self.assertLess(r_re_sole.cross_check_report["max_abs_diff"], 1e-6)

        # Identical-within pair and purely within-varying regressors in RE
        for regs in (["x1", "x1_plus_z"], ["x1", "x2_dm"], ["x1", "x2_dm", "z_ti"]):
            for df_case in (df_bal, df_unbal):
                r_re_v = fit_panel(df_case, "y", regs, entity="firm", time="year", model_type="re", cross_check=True)
                self.assertTrue(r_re_v.cross_check_report["verified"])
                self.assertLess(r_re_v.cross_check_report["max_abs_diff"], 1e-6)

        # Rank-deficient RE fails closed
        for bad_regs, use_c in ((["x1", "x_dup"], True), (["const_col"], True)):
            with self.assertRaises(EngineError) as re_err:
                fit_panel(df_bal, "y", bad_regs, entity="firm", time="year", model_type="re", add_constant=use_c)
            self.assertEqual(re_err.exception.code, "DATA_COLLINEARITY")

        # 2. All-absorbed FE & Hausman ULP guards -> EngineError("DATA_COLLINEARITY", field="x")
        absorbed_panel_calls = [
            dict(x=["z_ti"], model_type="re", hausman=True),
            dict(x=["z_ti"], model_type="fe", add_constant=False, hausman=False),
            dict(x=["z_ti"], model_type="fe", add_constant=True, hausman=False),
            dict(x=["z_ti"], model_type="fe", add_constant=False, hausman=True),
            dict(x=["z_ti", "z_ti2"], model_type="fe", add_constant=False, hausman=False),
            dict(x=["z_2way"], model_type="fe", entity_effects=True, time_effects=True, hausman=False),
            dict(x=["z_ti"], model_type="fd", add_constant=False, hausman=False),
        ]
        for kw in absorbed_panel_calls:
            with self.assertRaises(EngineError, msg=f"Expected DATA_COLLINEARITY for {kw}") as err:
                fit_panel(df_bal, "y", entity="firm", time="year", **kw)
            self.assertEqual(err.exception.code, "DATA_COLLINEARITY")
            self.assertEqual(err.exception.field, "x")

        for fe_kw in (
            dict(x=["z_ti"], fe="firm", cluster="firm", backend="linearmodels"),
            dict(x=["z_2way"], fe=["firm", "year"], cluster="firm", backend="linearmodels"),
            dict(x=["z_ti"], fe="firm", cluster="firm", backend="pyfixest"),
        ):
            with self.assertRaises(EngineError, msg=f"Expected DATA_COLLINEARITY for fit_fe {fe_kw}") as err:
                fit_fe(df_bal, "y", **fe_kw)
            self.assertEqual(err.exception.code, "DATA_COLLINEARITY")
            self.assertEqual(err.exception.field, "x")

        # 3. Positive mixed ill-scaled FE (x1_tiny ~ 1e-6 vs z_huge ~ 1e9)
        df_bal["x1_tiny"] = 1e-6 * df_bal["x1"]
        df_bal["z_huge"] = 1e9 * df_bal["z_ti"]
        r_ill = fit_panel(df_bal, "y", ["x1_tiny", "z_huge"], entity="firm", time="year", model_type="fe", cross_check=True)
        self.assertEqual(r_ill.terms, ["x1_tiny"])
        self.assertEqual(r_ill.diagnostics.get("dropped_collinear"), ["z_huge"])
        self.assertTrue(r_ill.cross_check_report["verified"])
        self.assertLess(r_ill.cross_check_report["max_abs_diff"], 1e-6)

    def test_iteration7_pyfixest_fe_and_did_twfe_absorbed_col_guards(self):
        rng = np.random.default_rng(2031)
        n_firms, n_years = 24, 5
        firm_noise = rng.normal(size=n_firms)
        year_fe = rng.normal(scale=0.5, size=n_years)
        rows = []
        for i in range(n_firms):
            treat_unit = 1 if i < 12 else 0
            for t_idx in range(n_years):
                yr = 2019 + t_idx
                post_t = 1 if t_idx >= 2 else 0
                treat_twfe = 1 if ((i < 8 and t_idx >= 2) or (8 <= i < 16 and t_idx >= 3)) else 0
                x1 = float(rng.normal()) + 0.25 * float(firm_noise[i])
                z_iv = float(rng.normal())
                d_iv = 0.7 * z_iv + 0.3 * x1 + float(rng.normal(scale=0.4))
                z2_0 = float(firm_noise[i]) + float(year_fe[t_idx])
                z2_1e8 = 1e8 + z2_0
                y = 1.0 + 1.8 * x1 + 0.5 * treat_unit * post_t + float(firm_noise[i]) + float(year_fe[t_idx]) + float(rng.normal(scale=0.35))
                y_iv = 1.0 + 1.4 * d_iv + 0.8 * x1 + float(firm_noise[i]) + float(year_fe[t_idx]) + float(rng.normal(scale=0.35))
                y_cnt = int(rng.poisson(np.exp(0.2 + 0.4 * x1)))
                rows.append({
                    "firm": i,
                    "year": yr,
                    "x1": x1,
                    "x_dup": 2.0 * x1,
                    "z_iv": z_iv,
                    "d_iv": d_iv,
                    "w": float(rng.uniform(0.6, 1.8)),
                    "treat": treat_unit,
                    "post": post_t,
                    "treat_twfe": treat_twfe,
                    "treat_ti": treat_unit,
                    "z2_0": z2_0,
                    "z2_1e8": z2_1e8,
                    "z2_1e9": 1e9 + z2_0,
                    "y": y,
                    "y_iv": y_iv,
                    "y_cnt": y_cnt,
                })
        df = pd.DataFrame(rows)

        # 1. fit_fe(backend="pyfixest") rejects sole 2-way absorbed large-mean columns
        for col in ("z2_1e8", "z2_1e9"):
            with self.assertRaises(EngineError) as err:
                fit_fe(df, "y", [col], fe=["firm", "year"], cluster="firm", backend="pyfixest")
            self.assertEqual(err.exception.code, "DATA_COLLINEARITY")
            self.assertEqual(err.exception.field, "x")

        # 2. fit_fe(backend="pyfixest") drops z2_1e8 cleanly and passes dual_verify (unweighted & weighted & with pf-collinear col)
        for fe_extra in (
            dict(x=["x1", "z2_1e8"], expected_drop=["z2_1e8"], weights=None),
            dict(x=["x1", "z2_1e8"], expected_drop=["z2_1e8"], weights="w"),
            dict(x=["x1", "x_dup", "z2_1e8"], expected_drop=["x_dup", "z2_1e8"], weights=None),
        ):
            r_fe = fit_fe(
                df,
                "y",
                fe_extra["x"],
                fe=["firm", "year"],
                cluster="firm",
                weights=fe_extra["weights"],
                backend="pyfixest",
                cross_check=True,
            )
            self.assertEqual(r_fe.terms, ["x1"])
            self.assertEqual(r_fe.diagnostics.get("dropped_collinear"), fe_extra["expected_drop"])
            self.assertTrue(r_fe.cross_check_report["verified"])
            self.assertLess(r_fe.cross_check_report["max_abs_diff"], 1e-6)
            self.assertTrue(any("共线性剔除变量：" in w for w in r_fe.warnings))

        # 3. fit_did_twfe drops absorbed z2_1e8 in both mode="twfe" and mode="static_2x2" (note: static_2x2 must NOT reject absorbed treat/post)
        r_twfe = fit_did_twfe(df, "y", "treat_twfe", controls=["z2_1e8"], fe=["firm", "year"], cluster="firm", cross_check=True)
        self.assertEqual(r_twfe.terms, ["treat_twfe"])
        self.assertEqual(r_twfe.diagnostics.get("dropped_collinear"), ["z2_1e8"])
        self.assertTrue(r_twfe.cross_check_report["verified"])
        self.assertLess(r_twfe.cross_check_report["max_abs_diff"], 1e-6)

        r_2x2_fe = fit_did_twfe(df, "y", "treat", "post", controls=["z2_1e8"], fe=["firm", "year"], cluster="firm", cross_check=True)
        self.assertEqual(r_2x2_fe.terms, ["treat:post"])
        self.assertEqual(r_2x2_fe.diagnostics.get("dropped_collinear"), ["z2_1e8"])
        self.assertTrue(r_2x2_fe.cross_check_report["verified"])
        self.assertLess(r_2x2_fe.cross_check_report["max_abs_diff"], 1e-6)

        # 4. fit_did_twfe raises EngineError("DATA_COLLINEARITY") when treatment itself (twfe) or inter (static_2x2) is absorbed by FE
        with self.assertRaises(EngineError) as twfe_err:
            fit_did_twfe(df, "y", "treat_ti", fe=["firm", "year"], cluster="firm")
        self.assertEqual(twfe_err.exception.code, "DATA_COLLINEARITY")
        self.assertEqual(twfe_err.exception.field, "treat")

        # Disconnected (firm, year) components where all 4 (treat, post) cells exist, yet treat*post is absorbed by year FE
        comp_rows = []
        for i in range(24):
            tr = 1 if i >= 12 else 0
            yrs = (2019, 2020) if i < 12 else (2021, 2022)
            for idx_y, yr in enumerate(yrs):
                po = 1 if idx_y == 1 else 0
                comp_rows.append({
                    "firm": i,
                    "year": yr,
                    "treat": tr,
                    "post": po,
                    "y": 1.0 + 0.4 * tr * po + float(rng.normal(scale=0.3)),
                })
        df_comp = pd.DataFrame(comp_rows)
        with self.assertRaises(EngineError) as inter_err:
            fit_did_twfe(df_comp, "y", "treat", "post", fe=["firm", "year"], cluster="firm")
        self.assertEqual(inter_err.exception.code, "DATA_COLLINEARITY")
        self.assertEqual(inter_err.exception.field, "treat")

        # 5. Sibling FE callers (fit_discrete_count PPML+FE, fit_iv_2sls+FE, fit_staggered_did did2s) fail closed on absorbed cols
        for ppml_x in (["z2_1e8"], ["x1", "z2_1e8"]):
            with self.assertRaises(EngineError) as ppml_err:
                fit_discrete_count(df, "y_cnt", ppml_x, model_type="ppml", fe=["firm", "year"], cluster="firm", vcov="CRV1")
            self.assertEqual(ppml_err.exception.code, "DATA_COLLINEARITY")
            self.assertEqual(ppml_err.exception.field, "x")

        for iv_kw, exp_field in (
            (dict(endog="z2_0", instruments="z_iv", controls=["x1"]), "endog"),
            (dict(endog="d_iv", instruments="z2_0", controls=["x1"]), "instruments"),
            (dict(endog="d_iv", instruments="z_iv", controls=["z2_0"]), "controls"),
        ):
            with self.assertRaises(EngineError) as iv_err:
                fit_iv_2sls(df, "y_iv", fe=["firm", "year"], cluster="firm", vcov="clustered", **iv_kw)
            self.assertEqual(iv_err.exception.code, "DATA_COLLINEARITY")
            self.assertEqual(iv_err.exception.field, exp_field)

        with self.assertRaises(EngineError) as d2s_err:
            fit_staggered_did(df, "y", "firm", "year", estimator="did2s", treatment="treat_twfe", controls=["z2_1e8"], cluster="firm")
        self.assertEqual(d2s_err.exception.code, "DATA_COLLINEARITY")
        self.assertEqual(d2s_err.exception.field, "controls")

    def test_object_dtype_fe_and_cluster_columns_across_pyfixest_operators(self):
        from killstata_econometrics_engine.sdk_features import _coerce_categorical_fe_cluster_dtypes

        # 0. Edge-case check: numeric/integer/categorical preserved; object converted preserving NA and literal "nan"/"None"
        probe = pd.DataFrame({
            "num_int": pd.Series([1, 2, 3, 4], dtype="int64"),
            "num_nullable": pd.Series([1, 2, pd.NA, 4], dtype="Int64"),
            "cat_col": pd.Series(["a", "b", "a", "b"], dtype="category"),
            "obj_str": pd.Series(["nan", "None", None, np.nan], dtype=object),
            "obj_int_na": pd.Series([2018, 2019, None, np.nan], dtype=object),
        })
        coerced = _coerce_categorical_fe_cluster_dtypes(
            probe.copy(deep=True),
            ["num_int", "num_nullable", "cat_col", "obj_str", "obj_int_na"],
        )
        self.assertEqual(str(coerced["num_int"].dtype), "int64")
        self.assertEqual(str(coerced["num_nullable"].dtype), "Int64")
        self.assertEqual(str(coerced["cat_col"].dtype), "category")
        self.assertEqual(str(coerced["obj_str"].dtype), "string")
        self.assertEqual(coerced["obj_str"].iloc[0], "nan")
        self.assertEqual(coerced["obj_str"].iloc[1], "None")
        self.assertTrue(bool(pd.isna(coerced["obj_str"].iloc[2])))
        self.assertTrue(bool(pd.isna(coerced["obj_str"].iloc[3])))
        self.assertEqual(str(coerced["obj_int_na"].dtype), "string")
        self.assertEqual(coerced["obj_int_na"].iloc[0], "2018")
        self.assertTrue(bool(pd.isna(coerced["obj_int_na"].iloc[2])))

        # Build panel with .dta-style object FE/cluster columns (int+NA, mixed strings including "nan"/"None")
        rng = np.random.default_rng(20261201)
        rows = []
        n_firms, n_years = 24, 6
        firm_labels = ["nan", "None"] + [f"firm_{i:02d}" for i in range(2, n_firms)]
        for i in range(n_firms):
            treat = 1 if i >= n_firms // 2 else 0
            g_year = 2020 if (treat and i < n_firms * 3 // 4) else (2021 if treat else 0)
            f_eff = 0.2 * (i % 5)
            for t in range(n_years):
                yr = 2018 + t
                post = 1 if yr >= 2021 else 0
                d_twfe = 1 if (g_year > 0 and yr >= g_year) else 0
                z_iv = float(rng.normal())
                x_endog = 0.8 * z_iv + 0.3 * f_eff + float(rng.normal(scale=0.4))
                x1 = float(rng.normal())
                x2 = float(rng.normal())
                y = 1.0 + 1.5 * x1 - 0.5 * x2 + 0.7 * d_twfe + 0.9 * x_endog + f_eff + 0.1 * t + float(rng.normal(scale=0.3))
                y_cnt = int(rng.poisson(np.exp(0.2 + 0.3 * x1 + 0.05 * (i % 4))))
                rows.append({
                    "firm_obj": firm_labels[i],
                    "year_obj": 2018 + t,
                    "cl2_obj": f"reg_{i % 6}",
                    "y": y,
                    "y_cnt": y_cnt,
                    "x1": x1,
                    "x2": x2,
                    "x_endog": x_endog,
                    "z_iv": z_iv,
                    "treat": treat,
                    "post": post,
                    "d_twfe": d_twfe,
                    "cohort": g_year,
                    "year_num": yr,
                })
        # Append 1 trailing .dta-style missing FE row to verify missingness is dropped cleanly without corrupting "nan"/"None"
        rows.append({
            "firm_obj": None,
            "year_obj": np.nan,
            "cl2_obj": None,
            "y": 0.0,
            "y_cnt": 1,
            "x1": 0.0,
            "x2": 0.0,
            "x_endog": 0.0,
            "z_iv": 0.0,
            "treat": 0,
            "post": 0,
            "d_twfe": 0,
            "cohort": 0,
            "year_num": 2018,
        })
        df_obj = pd.DataFrame(rows)
        df_obj["firm_obj"] = df_obj["firm_obj"].astype(object)
        df_obj["year_obj"] = df_obj["year_obj"].astype(object)
        df_obj["cl2_obj"] = df_obj["cl2_obj"].astype(object)

        # 1. fit_ols with 2-way object clusters
        r_ols = fit_ols(df_obj, "y", ["x1", "x2"], vcov="CRV1", cluster=["firm_obj", "year_obj"])
        self.assertEqual(r_ols.nobs, n_firms * n_years)
        self.assertEqual(r_ols.clusters["counts"]["firm_obj"], n_firms)

        # 2. fit_fe with object FE + object cluster + dual_verify
        r_fe = fit_fe(df_obj, "y", ["x1", "x2"], fe=["firm_obj", "year_obj"], cluster="firm_obj", cross_check=True)
        self.assertEqual(r_fe.nobs, n_firms * n_years)
        self.assertTrue(r_fe.cross_check_report["verified"])
        self.assertLess(r_fe.cross_check_report["max_abs_diff"], 1e-6)
        self.assertEqual(str(df_obj["firm_obj"].dtype), "object")  # input df untouched

        # 3. fit_iv_2sls with object FE + object cluster
        r_iv = fit_iv_2sls(df_obj, "y", "x_endog", "z_iv", controls=["x1"], fe=["firm_obj", "year_obj"], cluster="firm_obj", vcov="clustered")
        self.assertEqual(r_iv.nobs, n_firms * n_years)
        self.assertEqual(r_iv.terms, ["x1", "x_endog"])

        # 4. fit_did_twfe (static_2x2 + twfe) with object FE + object cluster
        r_2x2 = fit_did_twfe(df_obj, "y", "treat", "post", controls=["x1"], fe=["firm_obj", "year_obj"], cluster="firm_obj")
        self.assertEqual(r_2x2.nobs, n_firms * n_years)
        r_twfe = fit_did_twfe(df_obj, "y", "d_twfe", controls=["x1"], entity="firm_obj", time="year_num", fe=["firm_obj", "year_obj"], cluster="firm_obj")
        self.assertEqual(r_twfe.nobs, n_firms * n_years)

        # 5. fit_staggered_did (did2s + sun_abraham) with object entity/cluster
        r_d2s = fit_staggered_did(df_obj, "y", "firm_obj", "year_num", estimator="did2s", treatment="d_twfe", controls=["x1"], cluster="firm_obj")
        self.assertEqual(r_d2s.nobs, n_firms * n_years)
        r_sa = fit_staggered_did(df_obj, "y", "firm_obj", "year_num", estimator="sun_abraham", cohort="cohort", controls=["x1"], cluster="firm_obj")
        self.assertEqual(r_sa.nobs, n_firms * n_years)

        # 6. fit_discrete_count (ppml + object FE + object cluster)
        r_ppml = fit_discrete_count(df_obj, "y_cnt", ["x1"], model_type="ppml", fe=["firm_obj", "year_obj"], cluster="firm_obj", vcov="CRV1")
        self.assertEqual(r_ppml.nobs, n_firms * n_years)

    def test_valid_homogeneous_float_and_bool_object_fe_cluster_dual_verify(self):
        rng = np.random.default_rng(20261202)
        n = 48
        x1 = rng.normal(size=n)
        x2 = rng.normal(size=n)
        # Homogeneous float+NA with -0.0 and 0.0, and homogeneous bool+NA
        fe_float = pd.Series(
            [1.0 if i % 3 == 1 else (2.0 if i % 3 == 2 else (-0.0 if i % 6 == 0 else 0.0)) for i in range(n)],
            dtype=object,
        )
        fe_float.iloc[-1] = np.nan
        fe_bool = pd.Series([True if i % 2 == 0 else False for i in range(n)], dtype=object)
        fe_bool.iloc[-1] = None
        y = 1.0 + 1.8 * x1 - 0.6 * x2 + np.where(pd.Series(fe_float).fillna(0.0).to_numpy(dtype=float) > 0.5, 0.5, 0.0) + rng.normal(scale=0.2, size=n)
        df = pd.DataFrame({
            "y": y,
            "x1": x1,
            "x2": x2,
            "fe_float": fe_float.astype(object),
            "fe_bool": fe_bool.astype(object),
        })
        r_float = fit_fe(df, "y", ["x1", "x2"], fe="fe_float", cluster="fe_float", cross_check=True)
        self.assertTrue(r_float.cross_check_report["verified"])
        self.assertLess(r_float.cross_check_report["max_abs_diff"], 1e-6)
        self.assertEqual(r_float.clusters["counts"]["fe_float"], 3)

        r_bool = fit_fe(df, "y", ["x1", "x2"], fe=["fe_float", "fe_bool"], cluster="fe_float", cross_check=True)
        self.assertTrue(r_bool.cross_check_report["verified"])
        self.assertLess(r_bool.cross_check_report["max_abs_diff"], 1e-6)

        from killstata_econometrics_engine.sdk_econometrics import wild_cluster_bootstrap

        wcb = wild_cluster_bootstrap(df, y="y", x=["x1", "x2"], cluster="fe_float", fixed_effects=["fe_bool"], n_boot=39, seed=11)
        self.assertEqual(wcb["n_clusters"], 3)

    def test_mixed_type_and_unhashable_object_fe_cluster_fail_closed(self):
        from killstata_econometrics_engine.sdk_econometrics import (
            fit_panel,
            fit_psm_aipw,
            fit_rdd,
            wild_cluster_bootstrap,
        )

        rng = np.random.default_rng(20261203)
        n = 36
        base = pd.DataFrame({
            "y": rng.normal(size=n),
            "x": rng.normal(size=n),
            "z": rng.normal(size=n),
            "d_endog": rng.normal(size=n),
            "treat": [0, 1] * (n // 2),
            "post": ([0] * (n // 2)) + ([1] * (n // 2)),
            "cohort": ([0] * 12) + ([2020] * 12) + ([2021] * 12),
            "time_num": [2019 + (i % 6) for i in range(n)],
            "run_x": np.linspace(-1.0, 1.0, n),
            "fe_ok": [f"f_{i % 6}" for i in range(n)],
            "y_cnt": rng.poisson(2.0, size=n),
            "y_mnl": pd.Series(["a", "b", "c"] * (n // 3), dtype=object),
        })

        bad_columns: list[tuple[str, list]] = [
            ("int+str", [2010 if i % 3 == 0 else ("2010" if i % 3 == 1 else 2011) for i in range(n)]),
            ("int+float", [2010 if i % 3 == 0 else (2010.0 if i % 3 == 1 else 2011) for i in range(n)]),
            ("bool+int", [True if i % 4 == 0 else (1 if i % 4 == 1 else (False if i % 4 == 2 else 0)) for i in range(n)]),
            ("bool+str", [True if i % 4 == 0 else ("True" if i % 4 == 1 else (False if i % 4 == 2 else "False")) for i in range(n)]),
            ("float+str", [1.5 if i % 3 == 0 else ("1.5" if i % 3 == 1 else 2.5) for i in range(n)]),
            ("tuple+str", [(1, 2) if i % 2 == 0 else "(1, 2)" for i in range(n)]),
            ("dict", [{"k": i % 4} for i in range(n)]),
            ("list", [[i % 4] for i in range(n)]),
            ("set", [{i % 4} for i in range(n)]),
            ("ndarray", [np.array([i % 4]) for i in range(n)]),
        ]

        for label, vals in bad_columns:
            df = base.copy()
            df["bad"] = pd.Series(vals, dtype=object)

            with self.subTest(op="fit_fe_fe", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_fe(df, "y", "x", fe="bad", vcov="HC1")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "fe")

            with self.subTest(op="fit_fe_cluster", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_fe(df, "y", "x", fe="fe_ok", cluster="bad", vcov="CRV1")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "cluster")

            with self.subTest(op="fit_ols_1way", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_ols(df, "y", "x", cluster="bad", vcov="CRV1")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "cluster")

            with self.subTest(op="fit_ols_2way", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_ols(df, "y", "x", cluster=["fe_ok", "bad"], vcov="CRV1")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "cluster")

            with self.subTest(op="fit_iv_2sls", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_iv_2sls(df, "y", "d_endog", "z", fe="bad", cluster="fe_ok", vcov="clustered")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "fe")

            with self.subTest(op="fit_did_twfe", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_did_twfe(df, "y", "treat", "post", fe="bad", cluster="fe_ok")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "fe")

            with self.subTest(op="fit_staggered_did_sa", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_staggered_did(df, "y", "bad", "time_num", estimator="sun_abraham", cohort="cohort", cluster="bad")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")

            with self.subTest(op="fit_staggered_did_did2s", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_staggered_did(df, "y", "bad", "time_num", estimator="did2s", treatment="treat", cluster="fe_ok")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")

            with self.subTest(op="fit_rdd", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_rdd(df, "y", "run_x", cluster="bad")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "cluster")

            with self.subTest(op="fit_psm_aipw", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_psm_aipw(df, "y", "treat", ["x"], unit="bad")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "unit")

            with self.subTest(op="fit_discrete_count_ppml", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_discrete_count(df, "y_cnt", "x", model_type="ppml", fe="bad", cluster="fe_ok", vcov="CRV1")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "fe")

            with self.subTest(op="fit_discrete_count_mnlogit_y", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_discrete_count(df, "bad", "x", model_type="mnlogit")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "y")

            with self.subTest(op="fit_panel", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    fit_panel(df, "y", "x", entity="bad", time="time_num")
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "entity")

            with self.subTest(op="wild_cluster_bootstrap", kind=label):
                with self.assertRaises(EngineError) as ctx:
                    wild_cluster_bootstrap(df, y="y", x="x", cluster="bad", n_boot=19)
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "cluster")

    def test_fit_fe_linearmodels_two_way_object_and_string_fe_cluster_dual_verify(self):
        rng = np.random.default_rng(20261204)
        n_e, n_t = 8, 4
        rows = []
        f1_labels = ["None", "nan", "北京市", "E3", "E4", "E5", "E6", "E7"]
        f2_str_labels = ["Y0", "None", "nan", "北京市"]
        f2_int_labels = [2020, 2021, 2022, 2023]
        f2_date_labels = [dt.date(2020, 1, 1 + j) for j in range(n_t)]
        for i in range(n_e):
            for j in range(n_t):
                x1 = float(rng.normal())
                x2 = float(rng.normal())
                y = 1.2 + 2.1 * x1 - 0.7 * x2 + 0.35 * i - 0.25 * j + float(rng.normal(scale=0.1))
                rows.append({
                    "y": y,
                    "x1": x1,
                    "x2": x2,
                    "f1": f1_labels[i],
                    "f2_str_obj": f2_str_labels[j],
                    "f2_str_ext": f2_str_labels[j],
                    "f2_int_obj": f2_int_labels[j],
                    "f2_flt_obj": (-0.0 if i < 4 else 0.0) if j == 0 else float(j) + 0.5,
                    "f2_date_obj": f2_date_labels[j],
                })
        rows.append({
            "y": 0.0,
            "x1": 0.0,
            "x2": 0.0,
            "f1": None,
            "f2_str_obj": None,
            "f2_str_ext": pd.NA,
            "f2_int_obj": None,
            "f2_flt_obj": np.nan,
            "f2_date_obj": None,
        })
        df = pd.DataFrame(rows)
        df["f1"] = df["f1"].astype(object)
        df["f2_str_obj"] = df["f2_str_obj"].astype(object)
        df["f2_str_ext"] = df["f2_str_ext"].astype("string")
        df["f2_int_obj"] = df["f2_int_obj"].astype(object)
        df["f2_flt_obj"] = df["f2_flt_obj"].astype(object)
        df["f2_date_obj"] = df["f2_date_obj"].astype(object)

        for f2 in ("f2_str_obj", "f2_str_ext", "f2_int_obj", "f2_flt_obj", "f2_date_obj"):
            for vc, cl in (("iid", None), ("CRV1", f2), ("CRV1", ["f1", f2])):
                with self.subTest(f2=f2, vcov=vc, cluster=cl):
                    res = fit_fe(
                        df,
                        "y",
                        ["x1", "x2"],
                        fe=["f1", f2],
                        vcov=vc,
                        cluster=cl,
                        backend="linearmodels",
                        cross_check=True,
                    )
                    self.assertEqual(res.nobs, n_e * n_t)
                    self.assertTrue(res.cross_check_report["verified"])
                    self.assertLess(res.cross_check_report["max_abs_diff"], 1e-6)
        self.assertEqual(str(df["f2_str_obj"].dtype), "object")

        rows_b = []
        for i in range(16):
            for j in range(2):
                x1 = float(rng.normal())
                y = 0.5 + 1.5 * x1 + 0.2 * i + (0.4 if j else 0.0) + float(rng.normal(scale=0.1))
                rows_b.append({"y": y, "x1": x1, "f1": f"E{i}", "f2_bool": bool(j)})
        rows_b.append({"y": 0.0, "x1": 0.0, "f1": None, "f2_bool": None})
        df_b = pd.DataFrame(rows_b)
        df_b["f1"] = df_b["f1"].astype(object)
        df_b["f2_bool"] = df_b["f2_bool"].astype(object)

        r_bool2 = fit_fe(df_b, "y", "x1", fe=["f1", "f2_bool"], vcov="CRV1", cluster="f1", backend="linearmodels", cross_check=True)
        self.assertEqual(r_bool2.nobs, 32)
        self.assertTrue(r_bool2.cross_check_report["verified"])
        self.assertLess(r_bool2.cross_check_report["max_abs_diff"], 1e-6)

        r_bool1 = fit_fe(df_b, "y", "x1", fe=["f2_bool", "f1"], vcov="CRV1", cluster="f2_bool", backend="linearmodels", cross_check=True)
        self.assertEqual(r_bool1.nobs, 32)
        self.assertTrue(r_bool1.cross_check_report["verified"])
        self.assertLess(r_bool1.cross_check_report["max_abs_diff"], 1e-6)

    def test_fit_panel_object_time_coercion_and_invalid_time_rejection(self):
        rng = np.random.default_rng(20261205)
        n_e, n_t = 8, 4
        rows = []
        for i in range(n_e):
            for j in range(n_t):
                x1 = float(rng.normal())
                x2 = float(rng.normal())
                y = 0.8 + 1.7 * x1 - 0.9 * x2 + 0.3 * i + 0.2 * j + float(rng.normal(scale=0.1))
                rows.append({
                    "y": y,
                    "x1": x1,
                    "x2": x2,
                    "f1": f"E{i}",
                    "t_int_obj": 2020 + j,
                    "t_flt_obj": (-0.0 if i < 4 else 0.0) if j == 0 else float(j) + 0.5,
                    "t_date_obj": dt.date(2020, 1, 1 + j),
                    "t_str_obj": f"T{j}",
                    "t_str_ext": f"T{j}",
                })
        rows.append({
            "y": 0.0,
            "x1": 0.0,
            "x2": 0.0,
            "f1": None,
            "t_int_obj": None,
            "t_flt_obj": np.nan,
            "t_date_obj": None,
            "t_str_obj": None,
            "t_str_ext": pd.NA,
        })
        df = pd.DataFrame(rows)
        df["f1"] = df["f1"].astype(object)
        df["t_int_obj"] = df["t_int_obj"].astype(object)
        df["t_flt_obj"] = df["t_flt_obj"].astype(object)
        df["t_date_obj"] = df["t_date_obj"].astype(object)
        df["t_str_obj"] = df["t_str_obj"].astype(object)
        df["t_str_ext"] = df["t_str_ext"].astype("string")
        df["t_bool_ext"] = pd.Series([bool(k % 2) for k in range(len(df))], dtype="bool")
        df["t_boolean_ext"] = pd.Series([bool(k % 2) if k < len(df) - 1 else pd.NA for k in range(len(df))], dtype="boolean")
        df["t_bool_obj"] = pd.Series([bool(k % 2) if k < len(df) - 1 else None for k in range(len(df))], dtype=object)

        for tcol in ("t_int_obj", "t_flt_obj", "t_date_obj"):
            for mt in ("fe", "re", "fd"):
                with self.subTest(time=tcol, model_type=mt):
                    res = fit_panel(
                        df,
                        "y",
                        ["x1", "x2"],
                        entity="f1",
                        time=tcol,
                        model_type=mt,
                        cov_type="unadjusted",
                        cross_check=True,
                    )
                    expected_nobs = n_e * (n_t - 1) if mt == "fd" else n_e * n_t
                    self.assertEqual(res.nobs, expected_nobs)
                    self.assertTrue(res.cross_check_report["verified"])
                    self.assertLess(res.cross_check_report["max_abs_diff"], 1e-6)

        # Also verify bool+NA entity with time_effects=True and hausman=True
        rows_be = []
        for i in range(2):
            for j in range(6):
                x1 = float(rng.normal())
                x2 = float(rng.normal())
                rows_be.append({
                    "y": 1.0 + 1.5 * x1 - 0.5 * x2 + (0.4 if i else 0.0) + 0.1 * j + float(rng.normal(scale=0.1)),
                    "x1": x1,
                    "x2": x2,
                    "ent_bool": bool(i),
                    "t_date_obj": dt.date(2020, 1, 1 + j),
                })
        rows_be.append({"y": 0.0, "x1": 0.0, "x2": 0.0, "ent_bool": None, "t_date_obj": None})
        df_be = pd.DataFrame(rows_be)
        df_be["ent_bool"] = df_be["ent_bool"].astype(object)
        df_be["t_date_obj"] = df_be["t_date_obj"].astype(object)
        r_be = fit_panel(
            df_be,
            "y",
            ["x1", "x2"],
            entity="ent_bool",
            time="t_date_obj",
            model_type="fe",
            time_effects=True,
            cov_type="unadjusted",
            hausman=True,
            cross_check=True,
        )
        self.assertEqual(r_be.nobs, 12)
        self.assertTrue(r_be.cross_check_report["verified"])
        self.assertLess(r_be.cross_check_report["max_abs_diff"], 1e-6)

        for bad_t in ("t_str_obj", "t_str_ext", "t_bool_ext", "t_boolean_ext", "t_bool_obj"):
            with self.subTest(bad_time=bad_t):
                with self.assertRaises(EngineError) as ctx:
                    fit_panel(df, "y", "x1", entity="f1", time=bad_t)
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "time")

    def test_fit_panel_rejects_numeric_inf_time_and_dual_verifies_mixed_date_timestamp_time(self):
        rng = np.random.default_rng(20261206)
        n_e, n_t = 6, 4
        rows = []
        for i in range(n_e):
            for j in range(n_t):
                x1 = float(rng.normal())
                x2 = float(rng.normal())
                rows.append({
                    "y": 1.1 + 1.8 * x1 - 0.6 * x2 + 0.25 * i + 0.15 * j + float(rng.normal(scale=0.1)),
                    "x1": x1,
                    "x2": x2,
                    "ent": f"E{i}",
                    "t_f64_pos_inf": np.inf if (i == 0 and j == n_t - 1) else float(j),
                    "t_f64_neg_inf": -np.inf if (i == 1 and j == 0) else float(j),
                    "t_f64_all_inf": np.inf,
                    "t_mix_ts": dt.date(2020, 1, 1 + j) if j % 2 == 0 else pd.Timestamp(f"2020-01-0{1 + j}"),
                    "t_mix_dt": dt.date(2020, 1, 1 + j) if j % 2 == 0 else dt.datetime(2020, 1, 1 + j, 0, 0),
                })
        rows.append({
            "y": 0.0,
            "x1": 0.0,
            "x2": 0.0,
            "ent": None,
            "t_f64_pos_inf": np.nan,
            "t_f64_neg_inf": np.nan,
            "t_f64_all_inf": -np.inf,
            "t_mix_ts": pd.NaT,
            "t_mix_dt": None,
        })
        df = pd.DataFrame(rows)
        df["ent"] = df["ent"].astype(object)
        df["t_mix_ts"] = df["t_mix_ts"].astype(object)
        df["t_mix_dt"] = df["t_mix_dt"].astype(object)
        df["t_ext_partial_inf"] = pd.Series(df["t_f64_pos_inf"], dtype="Float64")
        df["t_ext_all_inf"] = pd.Series([np.inf] * len(df), dtype="Float64")

        for inf_t in ("t_f64_pos_inf", "t_f64_neg_inf", "t_f64_all_inf", "t_ext_partial_inf", "t_ext_all_inf"):
            with self.subTest(inf_time=inf_t):
                with self.assertRaises(EngineError) as ctx:
                    fit_panel(df, "y", ["x1", "x2"], entity="ent", time=inf_t, model_type="fe", cross_check=True)
                self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(ctx.exception.field, "time")

        for mix_t in ("t_mix_ts", "t_mix_dt"):
            for mt in ("fe", "re", "fd"):
                with self.subTest(mix_time=mix_t, model_type=mt):
                    kw = {"time_effects": True} if mt == "fe" else {}
                    res = fit_panel(
                        df,
                        "y",
                        ["x1", "x2"],
                        entity="ent",
                        time=mix_t,
                        model_type=mt,
                        cov_type="unadjusted",
                        cross_check=True,
                        **kw,
                    )
                    expected_nobs = n_e * (n_t - 1) if mt == "fd" else n_e * n_t
                    self.assertEqual(res.nobs, expected_nobs)
                    self.assertTrue(res.cross_check_report["verified"])
                    self.assertLess(res.cross_check_report["max_abs_diff"], 1e-6)
        self.assertEqual(str(df["t_mix_ts"].dtype), "object")
        self.assertEqual(str(df["t_mix_dt"].dtype), "object")

    def test_fit_panel_fd_unbalanced_late_entrant_interior_gap_and_dual_verify(self):
        from dataclasses import replace

        rng = np.random.default_rng(20261207)

        # 1. Late-entrant unbalanced panel: E0 has 2001..2004, E1..E4 have 2000..2004
        rows_late = []
        for i in range(5):
            yrs = [2001, 2002, 2003, 2004] if i == 0 else [2000, 2001, 2002, 2003, 2004]
            for yr in yrs:
                x1 = float(rng.normal())
                x2 = float(rng.normal())
                rows_late.append({
                    "ent": f"E{i}",
                    "year": yr,
                    "x1": x1,
                    "x2": x2,
                    "y": 1.0 + 2.0 * x1 - 0.5 * x2 + 0.3 * i + 0.1 * (yr - 2000) + float(rng.normal(scale=0.1)),
                })
        df_late = pd.DataFrame(rows_late)
        for cov in ("unadjusted", "robust", "clustered"):
            with self.subTest(case="late_entrant", cov_type=cov):
                res_fd = fit_panel(
                    df_late,
                    "y",
                    ["x1", "x2"],
                    entity="ent",
                    time="year",
                    model_type="fd",
                    cov_type=cov,
                    cross_check=True,
                )
                self.assertEqual(list(res_fd.model.model.dependent.panel.major_axis), [2000, 2001, 2002, 2003, 2004])
                self.assertEqual(res_fd.nobs, 19)
                self.assertTrue(res_fd.cross_check_report["verified"])
                self.assertLess(res_fd.cross_check_report["max_abs_diff"], 1e-6)

        for mt, kw in (("fe", {"time_effects": True, "hausman": True}), ("re", {"hausman": True})):
            with self.subTest(case="late_entrant_consistency", model_type=mt):
                res_m = fit_panel(
                    df_late,
                    "y",
                    ["x1", "x2"],
                    entity="ent",
                    time="year",
                    model_type=mt,
                    cov_type="unadjusted",
                    cross_check=True,
                    **kw,
                )
                self.assertEqual(list(res_m.model.model.dependent.panel.major_axis), [2000, 2001, 2002, 2003, 2004])
                self.assertEqual(res_m.nobs, 24)
                self.assertTrue(res_m.cross_check_report["verified"])
                self.assertLess(res_m.cross_check_report["max_abs_diff"], 1e-6)

        # 2. Interior-gap unbalanced panel: E0 has 2000, 2002, 2003, 2004; E1..E4 have 2000..2004
        rows_gap = []
        for i in range(5):
            yrs = [2000, 2002, 2003, 2004] if i == 0 else [2000, 2001, 2002, 2003, 2004]
            for yr in yrs:
                x1 = float(rng.normal())
                x2 = float(rng.normal())
                rows_gap.append({
                    "ent": f"E{i}",
                    "year": yr,
                    "x1": x1,
                    "x2": x2,
                    "y": 1.0 + 2.0 * x1 - 0.5 * x2 + 0.3 * i + 0.1 * (yr - 2000) + float(rng.normal(scale=0.1)),
                })
        df_gap = pd.DataFrame(rows_gap)
        res_gap = fit_panel(
            df_gap,
            "y",
            ["x1", "x2"],
            entity="ent",
            time="year",
            model_type="fd",
            cov_type="clustered",
            cross_check=True,
        )
        self.assertEqual(list(res_gap.model.model.dependent.panel.major_axis), [2000, 2001, 2002, 2003, 2004])
        self.assertEqual(res_gap.nobs, 18)
        self.assertTrue(res_gap.cross_check_report["verified"])
        self.assertLess(res_gap.cross_check_report["max_abs_diff"], 1e-6)

        # Tampered nobs on panel_fd must fail closed in dual_verify
        rep_bad_nobs = dual_verify(replace(res_gap, nobs=19, _verify_context=dict(res_gap._verify_context)), data=df_gap)
        self.assertFalse(rep_bad_nobs["verified"])
        self.assertEqual(rep_bad_nobs["details"].get("reason"), "fd_nobs_mismatch")

        # 3. t_neg_zero (-0.0/0.0 with interior np.nan) + late-entrant/interior-gap mixed date+Timestamp object time
        rows_mix = []
        for i in range(5):
            for j in range(5):
                if i == 0 and j == 0:
                    continue
                x1 = float(rng.normal())
                x2 = float(rng.normal())
                t_nz = np.nan if (i == 1 and j == 1) else ((-0.0 if i % 2 == 0 else 0.0) if j == 0 else float(j))
                t_mix = pd.NaT if (i == 1 and j == 1) else (dt.date(2020, 1, 1 + j) if j % 2 == 0 else pd.Timestamp(f"2020-01-0{1 + j}"))
                rows_mix.append({
                    "ent": f"E{i}",
                    "t_neg_zero": t_nz,
                    "t_mix_date_ts": t_mix,
                    "x1": x1,
                    "x2": x2,
                    "y": 1.0 + 1.5 * x1 - 0.8 * x2 + 0.2 * i + 0.1 * j + float(rng.normal(scale=0.1)),
                })
        df_mix = pd.DataFrame(rows_mix)
        df_mix["t_mix_date_ts"] = df_mix["t_mix_date_ts"].astype(object)
        df_mix_snap = df_mix.copy(deep=True)
        for tcol in ("t_neg_zero", "t_mix_date_ts"):
            with self.subTest(case="unbalanced_edge_time", time_col=tcol):
                res_edge = fit_panel(
                    df_mix,
                    "y",
                    ["x1", "x2"],
                    entity="ent",
                    time=tcol,
                    model_type="fd",
                    cov_type="unadjusted",
                    cross_check=True,
                )
                self.assertEqual(res_edge.nobs, 17)
                self.assertTrue(res_edge.cross_check_report["verified"])
                self.assertLess(res_edge.cross_check_report["max_abs_diff"], 1e-6)
        pd.testing.assert_frame_equal(df_mix, df_mix_snap)

    def test_fit_panel_duplicate_multiindex_zero_pairs_and_fd_cluster_metadata(self):
        rng = np.random.default_rng(20261208)
        rows_y1 = []
        rows_y2 = []
        for i in range(6):
            for j in range(4):
                x1 = float(rng.normal())
                x2 = float(rng.normal())
                rec = {
                    "ent": f"E{i}",
                    "year": 2000 + j,
                    "x1": x1,
                    "x2": x2,
                    "y": 1.2 + 1.8 * x1 - 0.7 * x2 + 0.25 * i + 0.1 * j + float(rng.normal(scale=0.1)),
                }
                if j < 2:
                    rows_y1.append(rec)
                else:
                    rows_y2.append(rec)

        # 1. Duplicate row index from pd.concat without ignore_index=True, plus MultiIndex & interior NaN
        df_dup = pd.concat([pd.DataFrame(rows_y1), pd.DataFrame(rows_y2)])
        self.assertTrue(df_dup.index.has_duplicates)
        df_dup_snap = df_dup.copy(deep=True)

        df_mi = df_dup.copy(deep=True)
        df_mi.index = pd.MultiIndex.from_tuples([(f"g{k % 3}", k % 5) for k in range(len(df_mi))], names=["grp", "seq"])
        self.assertTrue(df_mi.index.has_duplicates)
        df_mi_snap = df_mi.copy(deep=True)

        df_dup_nan = df_dup.copy(deep=True)
        nan_pos = int(np.flatnonzero((df_dup_nan["ent"] == "E0") & (df_dup_nan["year"] == 2001))[0])
        df_dup_nan.iloc[nan_pos, df_dup_nan.columns.get_loc("y")] = np.nan

        for label, d_in, exp_fe_nobs, exp_fd_nobs in (
            ("dup_index", df_dup, 24, 18),
            ("multiindex_dup", df_mi, 24, 18),
            ("dup_index_interior_nan", df_dup_nan, 23, 16),
        ):
            for mt in ("fe", "re", "fd"):
                with self.subTest(case=label, model_type=mt):
                    res = fit_panel(
                        d_in,
                        "y",
                        ["x1", "x2"],
                        entity="ent",
                        time="year",
                        model_type=mt,
                        cov_type="clustered",
                        cross_check=True,
                    )
                    self.assertEqual(res.nobs, exp_fd_nobs if mt == "fd" else exp_fe_nobs)
                    self.assertTrue(res.cross_check_report["verified"])
                    self.assertLess(res.cross_check_report["max_abs_diff"], 1e-6)
        pd.testing.assert_frame_equal(df_dup, df_dup_snap)
        pd.testing.assert_frame_equal(df_mi, df_mi_snap)

        # 2. Staggered zero-consecutive-pairs and insufficient consecutive-pairs panels raise EngineError
        df_zero_pairs = pd.DataFrame([
            {"ent": "E0", "year": 2000, "x1": 1.0, "x2": 2.0, "y": 3.0},
            {"ent": "E0", "year": 2002, "x1": 2.0, "x2": 1.0, "y": 4.0},
            {"ent": "E1", "year": 2001, "x1": 3.0, "x2": 4.0, "y": 5.0},
            {"ent": "E1", "year": 2003, "x1": 4.0, "x2": 3.0, "y": 6.0},
        ])
        with self.assertRaises(EngineError) as ctx_zero:
            fit_panel(df_zero_pairs, "y", ["x1", "x2"], entity="ent", time="year", model_type="fd")
        self.assertEqual(ctx_zero.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(ctx_zero.exception.field, "time")

        df_insuff_pairs = pd.DataFrame([
            {"ent": "E0", "year": 2000, "x1": 1.0, "x2": 2.0, "y": 3.0},
            {"ent": "E0", "year": 2001, "x1": 2.5, "x2": 1.0, "y": 4.5},
            {"ent": "E1", "year": 2000, "x1": 3.0, "x2": 4.0, "y": 5.0},
            {"ent": "E1", "year": 2001, "x1": 4.0, "x2": 3.5, "y": 6.2},
        ])
        with self.assertRaises(EngineError) as ctx_insuff:
            fit_panel(df_insuff_pairs, "y", ["x1", "x2"], entity="ent", time="year", model_type="fd")
        self.assertEqual(ctx_insuff.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(ctx_insuff.exception.field, "time")

        # 3. fd + cov_type='clustered' respects user cluster_entity / cluster_time (no silent override)
        res_fd_cl_ent = fit_panel(
            df_dup,
            "y",
            ["x1", "x2"],
            entity="ent",
            time="year",
            model_type="fd",
            cov_type="clustered",
            cluster_entity=True,
            cluster_time=False,
            cross_check=True,
        )
        self.assertEqual(res_fd_cl_ent.vcov_type, "Clustered")
        self.assertEqual(res_fd_cl_ent.clusters["variables"], ["ent"])
        self.assertEqual(res_fd_cl_ent.clusters["counts"], {"ent": 6})
        self.assertEqual(sum(res_fd_cl_ent.sample_mask), res_fd_cl_ent.nobs)

        with self.assertRaises(EngineError) as ctx_fd_no_cl:
            fit_panel(
                df_dup,
                "y",
                ["x1", "x2"],
                entity="ent",
                time="year",
                model_type="fd",
                cov_type="clustered",
                cluster_entity=False,
                cluster_time=False,
            )
        self.assertEqual(ctx_fd_no_cl.exception.code, "INVALID_ARGUMENT")

        res_fd_cl_time = fit_panel(
            df_dup,
            "y",
            ["x1", "x2"],
            entity="ent",
            time="year",
            model_type="fd",
            cov_type="clustered",
            cluster_entity=False,
            cluster_time=True,
            cross_check=True,
        )
        self.assertEqual(res_fd_cl_time.vcov_type, "Clustered")
        self.assertEqual(res_fd_cl_time.clusters["variables"], ["year"])
        self.assertEqual(res_fd_cl_time.clusters["counts"], {"year": 3})  # post-difference periods
        self.assertEqual(sum(res_fd_cl_time.sample_mask), res_fd_cl_time.nobs)
        self.assertTrue(res_fd_cl_time.cross_check_report["verified"])
        self.assertGreater(
            max(abs(a - b) for a, b in zip(res_fd_cl_ent.std_errors, res_fd_cl_time.std_errors)),
            1e-5,
        )

    def test_save_unified_structured_schema_across_all_estimators(self):
        import json

        rng = np.random.default_rng(420)
        rows = []
        for i in range(30):
            for t in range(6):
                x1 = rng.normal() + 0.3 * (i % 5)
                x2 = rng.normal()
                z1 = rng.normal()
                e1 = 0.8 * z1 + 0.3 * x2 + rng.normal(0.0, 0.3)
                y = 1.2 + 2.0 * x1 - 0.8 * x2 + 0.5 * (i % 5) + 0.2 * t + rng.normal(0.0, 0.5)
                y_iv = 1.0 + 1.5 * e1 + 0.4 * x2 + 0.2 * (i % 5) + rng.normal(0.0, 0.4)
                rows.append({
                    "unit": i * 6 + t,
                    "firm": f"f{i:02d}",
                    "year": 2018 + t,
                    "x1": x1,
                    "x2": x2,
                    "z1": z1,
                    "e1": e1,
                    "y": y,
                    "y_iv": y_iv,
                    "treat": 1 if i < 15 else 0,
                    "post": 1 if t >= 3 else 0,
                    "y_bin": int(rng.random() < 1.0 / (1.0 + np.exp(-(0.5 * x1 - 0.4 * x2)))),
                    "y_cnt": int(rng.poisson(np.exp(0.3 + 0.5 * x1 - 0.3 * x2))),
                    "y_ord": int(np.digitize(0.7 * x1 - 0.5 * x2 + rng.normal(), [-0.4, 0.5])),
                })
        df = pd.DataFrame(rows)
        df_stag = _make_staggered_did_df(seed=421)
        rx = rng.uniform(-1.0, 1.0, size=500)
        df_rd = pd.DataFrame({"x": rx, "y": 1.0 + 0.7 * rx + 2.2 * (rx >= 0.0) + rng.normal(0.0, 0.4, size=500)})

        cases = [
            ("fe_pf", fit_fe(df, "y", ["x1", "x2"], fe=["firm", "year"], cluster="firm"), df, ["x1", "x2"], ["firm", "year"], ["firm"], True),
            ("fe_lm", fit_fe(df, "y", ["x1", "x2"], fe=["firm", "year"], cluster="firm", backend="linearmodels"), df, ["x1", "x2"], ["firm", "year"], ["firm"], True),
            ("did_twfe", fit_did_twfe(df, "y", "treat", "post", entity="firm", time="year", cluster="firm"), df, ["treat:post"], ["firm", "year"], ["firm"], True),
            ("did2s", fit_staggered_did(df_stag, "y", "firm", "year", estimator="did2s", treatment="treat", cluster="firm"), df_stag, ["treat::1"], ["firm", "year"], ["firm"], True),
            ("sun_abraham", fit_staggered_did(df_stag, "y", "firm", "year", estimator="sun_abraham", cohort="cohort", cluster="firm"), df_stag, ["ATT"], ["firm", "year"], ["firm"], False),
            ("iv_2sls", fit_iv_2sls(df, "y_iv", "e1", "z1", controls=["x2"], fe="firm", cluster="firm", vcov="clustered"), df, ["e1", "x2"], ["firm"], ["firm"], False),
            ("panel_fe", fit_panel(df, "y", ["x1", "x2"], entity="firm", time="year", model_type="fe", time_effects=True), df, ["x1", "x2"], ["firm", "year"], ["firm"], True),
            ("nb2", fit_discrete_count(df, "y_cnt", ["x1", "x2"], model_type="nb2"), df, ["x1", "x2"], [], [], False),
            ("ordered_logit", fit_discrete_count(df, "y_ord", ["x1", "x2"], model_type="ordered_logit"), df, ["x1", "x2"], [], [], False),
            ("rdd", fit_rdd(df_rd, "y", "x"), df_rd, ["Conventional", "Robust"], [], [], False),
            ("psm_aipw", fit_psm_aipw(df, "y", "y_bin", ["x1", "x2"], estimator="aipw"), df, ["ATE(y_bin)"], [], [], False),
        ]

        forbidden_aliases = ("ksv0", "_ks_did_inter", "__did2s_resid", "_ks_fe0_idx", "(clusters)")
        with tempfile.TemporaryDirectory() as tmp:
            for name, res, d_in, exp_terms, exp_fe, exp_cl, expect_r2 in cases:
                with self.subTest(estimator=name):
                    out_path = Path(tmp) / f"{name}.json"
                    res.save(out_path, data=d_in, label=name)
                    doc = json.loads(out_path.read_text(encoding="utf-8"))
                    self.assertTrue(doc.get("structured"))
                    names = doc["coefficients"]["names"]
                    for term in exp_terms:
                        self.assertIn(term, names)
                    if name == "nb2":
                        self.assertNotIn("alpha", names)
                    self.assertEqual(doc["fixed_effects"], exp_fe)
                    self.assertEqual(doc["clusters"]["variables"], exp_cl)
                    for alias in forbidden_aliases:
                        self.assertNotIn(alias, names)
                        self.assertNotIn(alias, doc["fixed_effects"])
                        self.assertNotIn(alias, doc["clusters"]["variables"])
                    self.assertTrue(all(v is not None for v in doc["coefficients"]["t"]))
                    if expect_r2:
                        self.assertIsNotNone(doc["r2"])
                    self.assertIsNotNone(doc["sample"]["mask"])
                    self.assertEqual(len(doc["sample"]["mask"]), len(d_in))
                    self.assertEqual(sum(doc["sample"]["mask"]), doc["nobs"])

    def test_wild_cluster_bootstrap_null_imposed_se_and_ci_not_inflated(self):
        from killstata_econometrics_engine.research import wild_cluster_bootstrap

        rng = np.random.default_rng(202604)
        n_clusters = 12
        per_cluster = 15
        n = n_clusters * per_cluster
        cl = np.repeat(np.arange(n_clusters), per_cluster)
        x = rng.normal(0.0, 1.0, size=n)
        u_cl = rng.normal(0.0, 0.4, size=n_clusters)[cl]
        y = 1.0 + 50.0 * x + u_cl + rng.normal(0.0, 0.5, size=n)
        df = pd.DataFrame({"y": y, "x": x, "cl": cl})

        res_null = wild_cluster_bootstrap(df, y="y", x=["x"], cluster="cl", test_var="x", null_value=0.0, impose_null=True, n_boot=399, seed=7)
        res_unres = wild_cluster_bootstrap(df, y="y", x=["x"], cluster="cl", test_var="x", null_value=0.0, impose_null=False, n_boot=399, seed=7)

        self.assertAlmostEqual(res_null["boot_se"], res_unres["boot_se"], places=10)
        self.assertLess(res_null["boot_se"], 1.0)
        self.assertLess(res_null["boot_p_value"], 0.05)
        self.assertLessEqual(res_null["ci_low"], res_null["estimate"])
        self.assertLessEqual(res_null["estimate"], res_null["ci_high"])
        self.assertLess(res_null["ci_high"] - res_null["ci_low"], 5.0)
        self.assertGreater(res_null["ci_low"], 0.0)  # p < 0.05 -> 0 excluded from inverted WCR-t CI

    def test_staggered_did_timing_and_sun_abraham_panel_guards(self):
        df_stag = _make_staggered_did_df(seed=515)

        # 1. did2s with rel_time=None rejects non-{0,1} treatment
        df_bad_tr = df_stag.copy()
        df_bad_tr.loc[df_bad_tr.index[0], "treat"] = 2
        with self.assertRaises(EngineError) as ctx_tr:
            fit_staggered_did(df_bad_tr, "y", "firm", "year", estimator="did2s", treatment="treat", cluster="firm")
        self.assertEqual(ctx_tr.exception.code, "INVALID_ARGUMENT")

        # 2. did2s with rel_time=None rejects 1 -> 0 treatment reversal
        df_rev = df_stag.copy()
        rev_idx = df_rev[(df_rev["firm"] == 0) & (df_rev["year"] == 2024)].index
        df_rev.loc[rev_idx, "treat"] = 0
        with self.assertRaises(EngineError) as ctx_rev:
            fit_staggered_did(df_rev, "y", "firm", "year", estimator="did2s", treatment="treat", cluster="firm")
        self.assertEqual(ctx_rev.exception.code, "INVALID_ARGUMENT")

        # 3. sun_abraham rejects duplicate (id, t)
        df_dup = pd.concat([df_stag, df_stag.iloc[[0]]], ignore_index=True)
        with self.assertRaises(EngineError) as ctx_dup:
            fit_staggered_did(df_dup, "y", "firm", "year", estimator="sun_abraham", cohort="cohort", cluster="firm")
        self.assertEqual(ctx_dup.exception.code, "DATA_PANEL_KEY_NOT_UNIQUE")

        # 4. sun_abraham rejects time-varying cohort within entity
        df_vary_g = df_stag.copy()
        vary_idx = df_vary_g[(df_vary_g["firm"] == 0) & (df_vary_g["year"] == 2024)].index
        df_vary_g.loc[vary_idx, "cohort"] = 2022
        with self.assertRaises(EngineError) as ctx_g:
            fit_staggered_did(df_vary_g, "y", "firm", "year", estimator="sun_abraham", cohort="cohort", cluster="firm")
        self.assertEqual(ctx_g.exception.code, "INVALID_ARGUMENT")

    def test_wcb_short_panel_nonnested_fe_matches_pyfixest_crv1(self):
        import pyfixest as pf
        from killstata_econometrics_engine.sdk_econometrics import wild_cluster_bootstrap

        rng = np.random.default_rng(20261212)
        n_units, n_periods = 100, 2
        df = pd.DataFrame({
            "id": np.repeat(np.arange(n_units), n_periods),
            "t": np.tile(np.arange(n_periods), n_units),
            "x": rng.normal(0.0, 1.0, size=n_units * n_periods),
        })
        df["y"] = 2.0 * df["x"] + np.repeat(rng.normal(0.0, 1.5, n_units), n_periods) + rng.normal(0.0, 0.7, len(df))

        for fe_cols, formula in ((["id"], "y ~ x | id"), (["id", "t"], "y ~ x | id + t")):
            with self.subTest(fe=fe_cols):
                pf_m = pf.feols(formula, data=df, vcov={"CRV1": "id"})
                wcb = wild_cluster_bootstrap(df, y="y", x=["x"], cluster="id", fixed_effects=fe_cols, n_boot=99, seed=7)
                self.assertAlmostEqual(wcb["estimate"], float(pf_m.coef().iloc[0]), places=11)
                self.assertAlmostEqual(wcb["se"], float(pf_m.se().iloc[0]), places=11)
                self.assertAlmostEqual(wcb["t_stat"], float(pf_m.tstat().iloc[0]), places=10)

    def test_fit_panel_hausman_scale_invariant_and_twoway_time_dummies(self):
        rng = np.random.default_rng(20260401)
        n_ent, n_t = 40, 6
        ent_eff = np.repeat(rng.normal(0.0, 1.5, n_ent), n_t)
        time_eff = np.tile(np.array([0.0, 1.2, -0.8, 2.5, 0.4, 3.0]), n_ent)
        x1 = rng.normal(0.0, 1.0, n_ent * n_t) + 0.4 * ent_eff + 0.6 * time_eff
        x2 = rng.normal(0.0, 1.0, n_ent * n_t)
        y = 1.5 * x1 - 0.7 * x2 + ent_eff + time_eff + rng.normal(0.0, 0.5, n_ent * n_t)
        df = pd.DataFrame({
            "firm": np.repeat(np.arange(n_ent), n_t),
            "year": np.tile(np.arange(2015, 2015 + n_t), n_ent),
            "y": y,
            "x1": x1,
            "x2": x2,
        })
        df_scaled = df.assign(x1=df["x1"] * 1e6, x2=df["x2"] * 1e6)
        df_mixed = df.assign(x1=df["x1"] * 1e6)

        r_raw = fit_panel(df, "y", ["x1", "x2"], entity="firm", time="year", model_type="fe", time_effects=False, hausman=True)
        r_scl = fit_panel(df_scaled, "y", ["x1", "x2"], entity="firm", time="year", model_type="fe", time_effects=False, hausman=True)
        r_mix = fit_panel(df_mixed, "y", ["x1", "x2"], entity="firm", time="year", model_type="fe", time_effects=False, hausman=True)
        for res in (r_raw, r_scl, r_mix):
            self.assertTrue(res.diagnostics["hausman"]["applicable"], res.diagnostics["hausman"])
        self.assertAlmostEqual(r_raw.diagnostics["hausman"]["statistic"], r_scl.diagnostics["hausman"]["statistic"], places=6)
        self.assertAlmostEqual(r_raw.diagnostics["hausman"]["p_value"], r_scl.diagnostics["hausman"]["p_value"], places=6)
        self.assertAlmostEqual(r_raw.diagnostics["hausman"]["statistic"], r_mix.diagnostics["hausman"]["statistic"], places=6)
        self.assertEqual(r_raw.diagnostics["hausman"]["df"], r_scl.diagnostics["hausman"]["df"])

        # 双向 FE（entity_effects=True, time_effects=True）：RE 必须加入时间虚拟变量才可比
        # 构造满足 RE 假设（x 与个体效应独立，但与强时间趋势高度相关）的面板
        rng2 = np.random.default_rng(20260402)
        ent_u = np.repeat(rng2.normal(0.0, 1.2, n_ent), n_t)
        t_shock = np.tile(np.linspace(0.0, 10.0, n_t), n_ent)
        x_t = 0.8 * t_shock + rng2.normal(0.0, 1.0, n_ent * n_t)
        y_t = 1.0 * x_t + ent_u + 5.0 * t_shock + rng2.normal(0.0, 0.5, n_ent * n_t)
        df_tw = pd.DataFrame({
            "firm": np.repeat(np.arange(n_ent), n_t),
            "year": np.tile(np.arange(2015, 2015 + n_t), n_ent),
            "y": y_t,
            "x": x_t,
        })
        r_tw = fit_panel(df_tw, "y", ["x"], entity="firm", time="year", model_type="fe", time_effects=True, hausman=True)
        self.assertTrue(r_tw.diagnostics["hausman"]["applicable"], r_tw.diagnostics["hausman"])
        # 因为 x 与个体效应独立、时间冲击已被 RE 时间虚拟变量吸收，双向 Hausman 不应误拒 RE（p > 0.05）
        self.assertGreater(r_tw.diagnostics["hausman"]["p_value"], 0.05)

    def test_fit_psm_ra_hc1_and_nn_matching_default_se_saves_out_of_box(self):
        import math
        import statsmodels.api as sm
        from killstata_econometrics_engine.result_schema import validate_result_record
        from killstata_econometrics_engine.save_result import save_result

        rng = np.random.default_rng(77)
        n = 300
        x1 = rng.normal(0.0, 1.0, size=n)
        x2 = rng.normal(0.0, 1.0, size=n)
        ps = 1.0 / (1.0 + np.exp(-(-0.2 + 0.8 * x1 - 0.5 * x2)))
        treat = rng.binomial(1, ps)
        # 强异方差噪声，使 HC1 与同方差 OLS 标准误明显不同
        noise = rng.normal(0.0, 0.2 + 1.5 * np.abs(x1), size=n)
        y = 1.0 + 1.5 * treat + 0.9 * x1 - 0.4 * x2 + noise
        df = pd.DataFrame({"unit": np.arange(n), "y": y, "treat": treat, "x1": x1, "x2": x2})

        # 1. RA estimator uses HC1 covariance matching declared vcov_type="HC1"
        ra = fit_psm_aipw(df, "y", "treat", ["x1", "x2"], estimator="ra", estimand="ATE", cross_check=True)
        self.assertEqual(ra.vcov_type, "HC1")
        self.assertTrue(ra.cross_check_report["verified"])
        xd = sm.add_constant(df[["x1", "x2"]].to_numpy(dtype=float), has_constant="add")
        m1_hc1 = sm.OLS(y[treat == 1], xd[treat == 1]).fit(cov_type="HC1")
        m0_hc1 = sm.OLS(y[treat == 0], xd[treat == 0]).fit(cov_type="HC1")
        m1_iid = sm.OLS(y[treat == 1], xd[treat == 1]).fit()
        m0_iid = sm.OLS(y[treat == 0], xd[treat == 0]).fit()
        xbar = np.mean(xd, axis=0)
        diff_hat = xd @ (m1_hc1.params - m0_hc1.params)
        se_hc1 = math.sqrt(float(xbar @ (m1_hc1.cov_params() + m0_hc1.cov_params()) @ xbar) + float(np.var(diff_hat, ddof=1) / n))
        se_iid = math.sqrt(float(xbar @ (m1_iid.cov_params() + m0_iid.cov_params()) @ xbar) + float(np.var(diff_hat, ddof=1) / n))
        self.assertAlmostEqual(ra.std_errors[0], se_hc1, places=10)
        self.assertGreater(abs(se_hc1 - se_iid), 1e-3)

        # 2. Default nn_matching (n_boot=0) yields valid Abadie-Imbens SE > 0 and saves cleanly via save_result()
        nn = fit_psm_aipw(df, "y", "treat", ["x1", "x2"], estimator="nn_matching", estimand="ATT", unit="unit", cross_check=True)
        self.assertEqual(nn.vcov_type, "Abadie-Imbens")
        self.assertIsNotNone(nn.std_errors[0])
        self.assertGreater(nn.std_errors[0], 0.0)
        self.assertIsNotNone(nn.p_values[0])
        self.assertIsNotNone(nn.ci_low[0])
        self.assertIsNotNone(nn.ci_high[0])
        with tempfile.TemporaryDirectory() as td:
            rec = save_result(nn, Path(td) / "nn.json", data=df)
            validate_result_record(rec)
            self.assertGreater(rec["coefficients"]["std_error"][0], 0.0)

    def test_econometric_result_n_clusters_property(self):
        from killstata_econometrics_engine.sdk_types import EconometricResult

        base = dict(
            method="fe",
            estimand="Coefficient",
            library="pyfixest",
            library_version="0.70.0",
            model_class="Feols",
            dependent="y",
            terms=["x"],
            estimates=[1.0],
            std_errors=[0.1],
            t_stats=[10.0],
            p_values=[0.0],
            ci_low=[0.8],
            ci_high=[1.2],
            nobs=100,
            sample_mask=None,
        )
        r_none = EconometricResult(**base)
        self.assertIsNone(r_none.n_clusters)

        r_one = EconometricResult(**base, clusters={"variables": ["city"], "counts": {"city": 285}})
        self.assertEqual(r_one.n_clusters, 285)
        self.assertIsInstance(r_one.clusters, dict)

        r_two = EconometricResult(**base, clusters={"variables": ["firm", "year"], "counts": {"firm": 500, "year": 12}})
        self.assertEqual(r_two.n_clusters, 12)

        r_bad = EconometricResult(**base, clusters={"variables": ["city"], "counts": {"city": True, "other": 0}})
        self.assertIsNone(r_bad.n_clusters)

        r_np = EconometricResult(
            **base,
            clusters={"variables": ["firm", "year"], "counts": {"firm": np.int64(42), "year": np.float32(15.0), "bad": np.bool_(True), "nan": float("nan")}},
        )
        self.assertEqual(r_np.n_clusters, 15)


if __name__ == "__main__":
    os.environ.setdefault("PYTHONHASHSEED", "0")
    unittest.main()
