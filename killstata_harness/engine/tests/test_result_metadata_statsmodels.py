"""Statsmodels原参数标签；只核当前对象导出，不认证研究来源。"""
import csv
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd
import statsmodels.api as sm
import statsmodels.formula.api as smf

from killstata_econometrics_engine.research import load_result, save_result


class StatsmodelsLabelTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        rng = np.random.default_rng(20261113)
        x = rng.normal(size=48)
        self.data = pd.DataFrame({"x": x, "y": 2.5 * x + rng.normal(size=48)})

    def tearDown(self):
        self.temp.cleanup()

    def check_export(self, result, expected):
        before = {
            "estimate": np.asarray(result.params).copy(), "std_error": np.asarray(result.bse).copy(),
            "t": np.asarray(result.tvalues).copy(), "p": np.asarray(result.pvalues).copy(),
            "ci": np.asarray(result.conf_int()).copy(), "cov": np.asarray(result.cov_params()).copy(),
            "nobs": result.nobs, "df_resid": result.df_resid, "use_t": result.use_t,
            "exog_names": list(result.model.exog_names),
        }
        first, second = self.root / "first.json", self.root / "second.json"
        record = save_result(result, first, data=self.data)
        for key in ("estimate", "std_error", "t", "p"):
            np.testing.assert_array_equal(record["coefficients"][key], before[key])
        np.testing.assert_array_equal(record["coefficients"]["ci_low"], before["ci"][:, 0])
        np.testing.assert_array_equal(record["coefficients"]["ci_high"], before["ci"][:, 1])
        np.testing.assert_array_equal(record["vcov"]["matrix"], before["cov"])
        np.testing.assert_array_equal(result.params, before["estimate"])
        np.testing.assert_array_equal(result.cov_params(), before["cov"])
        self.assertEqual((result.nobs, result.df_resid, result.use_t), (before["nobs"], before["df_resid"], before["use_t"]))
        self.assertEqual(result.model.exog_names, before["exog_names"])
        self.assertEqual(record["schema_version"], 2)
        self.assertEqual(record["coefficients"]["names"], expected)
        self.assertEqual(record["vcov"]["names"], expected)
        self.assertEqual(load_result(first), record)
        with first.with_suffix(".csv").open(newline="") as source:
            self.assertEqual([row["term"] for row in csv.DictReader(source)], expected)
        save_result(result, second, data=self.data)
        self.assertEqual(first.read_bytes(), second.read_bytes())
        self.assertEqual(first.with_suffix(".csv").read_bytes(), second.with_suffix(".csv").read_bytes())

    def test_array_constant_keeps_library_const_label(self):
        result = sm.OLS(self.data.y.to_numpy(), sm.add_constant(self.data.x.to_numpy())).fit()
        self.assertIsInstance(result.params, np.ndarray)
        self.assertEqual(result.model.exog_names, ["const", "x1"])
        self.check_export(result, ["const", "x1"])

    def test_posthoc_robust_keeps_formula_labels_after_wrapper_loss(self):
        for covariance in ("HC1", "HC3"):
            with self.subTest(covariance=covariance):
                result = smf.ols("y ~ x", self.data).fit().get_robustcov_results(cov_type=covariance)
                self.assertIsInstance(result.params, np.ndarray)
                self.assertEqual(result.model.exog_names, ["Intercept", "x"])
                self.check_export(result, ["Intercept", "x"])

    def test_unavailable_or_inconsistent_exog_names_preserve_anonymous_fallback(self):
        for unavailable in (None, ["only_one"]):
            with self.subTest(names=unavailable):
                result = sm.OLS(self.data.y.to_numpy(), sm.add_constant(self.data.x.to_numpy())).fit()
                result.model.data.xnames = unavailable
                if unavailable is None:
                    # model.exog_names重新计算缺失的data.xnames；显式覆写属性模拟未保留标签的对象。
                    result.model.__class__ = type("NoExogNamesOLS", (type(result.model),), {"exog_names": property(lambda self: None)})
                record = save_result(result, self.root / "unknown.json")
                self.assertEqual(record["coefficients"]["names"], ["x0", "x1"])
                np.testing.assert_array_equal(record["coefficients"]["estimate"], result.params)
