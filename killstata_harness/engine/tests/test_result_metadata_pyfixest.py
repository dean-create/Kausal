"""实际聚类数是拟合对象的分组事实，不能用SSC有效G代替；不评价研究有效性。"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import replace
import tempfile
from pathlib import Path
import unittest

import numpy as np
import pandas as pd
import pyfixest as pf

from killstata_econometrics_engine.research import save_result


def panel():
    rng = np.random.default_rng(20261113)
    frame = pd.DataFrame({"unit_id": np.repeat([f"U{i}" for i in range(8)], 6),
                          "year": np.tile(np.arange(2015, 2021), 8)})
    frame["x"] = rng.normal(size=len(frame))
    z = rng.normal(size=len(frame))
    frame["y"] = (.4 * frame.x + .2 * z + np.repeat(np.arange(8) * .3, 6)
                  + np.tile(np.arange(6) * .1, 8) + rng.normal(scale=1.7, size=len(frame)))
    frame.loc[3, "y"] = np.nan
    return frame


class PyfixestClusterMetadataTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)

    def fitted(self, data, cluster):
        return pf.feols("y ~ x | unit_id + year", data, vcov={"CRV1": cluster})

    def state(self, model):
        weights = model.observation_weights.values
        return {"estimate": model.coeftable.estimate.copy(), "std_error": model.coeftable.se.copy(),
                "t": model.coeftable.tstat.copy(), "p": model.coeftable.pvalue.copy(),
                "ci": model.confint().to_numpy().copy(), "vcov": model.variance_covariance.vcov.copy(),
                "df": model.variance_covariance.df_t, "ssc": model.variance_covariance.ssc.copy(),
                "G": deepcopy(model.variance_covariance.G),
                "nobs": model.sample_info.n_obs, "rows": model.sample_info.n_rows,
                "weights": None if weights is None else weights.copy(),
                "weights_type": model.observation_weights.weights_type}

    def export(self, model, data, name="result"):
        before = self.state(model)
        record = save_result(model, Path(self.folder.name) / f"{name}.json", data=data)
        self.assertEqual(record["schema_version"], 2)
        self.assertEqual(record["nobs"], before["nobs"])
        for field in ("estimate", "std_error", "t", "p"):
            np.testing.assert_array_equal(np.asarray(record["coefficients"][field], dtype=float), before[field])
        np.testing.assert_array_equal(np.asarray(record["coefficients"]["ci_low"], dtype=float), before["ci"][:, 0])
        np.testing.assert_array_equal(np.asarray(record["coefficients"]["ci_high"], dtype=float), before["ci"][:, 1])
        np.testing.assert_array_equal(np.asarray(record["vcov"]["matrix"], dtype=float), before["vcov"])
        self.assertEqual(record["df"]["t_dist"], before["df"])
        after = self.state(model)
        for field in ("estimate", "std_error", "t", "p", "ci", "vcov", "ssc"):
            np.testing.assert_array_equal(after[field], before[field])
        if before["weights"] is None:
            self.assertIsNone(after["weights"])
        else:
            np.testing.assert_array_equal(after["weights"], before["weights"])
        for field in ("G", "df", "nobs", "rows", "weights_type"):
            self.assertEqual(after[field], before[field])
        return record

    def test_twoway_min_reports_actual_8_6_and_keeps_t_df5(self):
        data = panel(); model = self.fitted(data, "unit_id + year")
        self.assertEqual(list(model.variance_covariance.G), [6, 6, 6])
        self.assertEqual(model.variance_covariance.df_t, 5)
        record = self.export(model, data)
        self.assertEqual(record["clusters"]["variables"], ["unit_id", "year"])
        self.assertEqual(record["clusters"]["counts"], {"unit_id": 8, "year": 6})
        self.assertIsNone(record["clusters"]["note"])

    def test_counts_follow_fitted_sample_after_na_not_original_dataframe(self):
        data = panel()
        data.loc[data.unit_id.eq("U0"), "y"] = np.nan
        data.loc[(data.unit_id == "U1") & (data.year == 2015), "y"] = np.nan
        model = self.fitted(data, "unit_id + year")
        self.assertEqual(data.unit_id.nunique(), 8)
        self.assertEqual(model.sample_info.n_obs, 41)
        self.assertEqual(model._data.unit_id.nunique(), 7)
        self.assertEqual(model.variance_covariance.df_t, 5)
        record = self.export(model, data)
        self.assertEqual(record["clusters"]["counts"], {"unit_id": 7, "year": 6})

    def test_oneway_retains_actual_count_and_numerical_fields(self):
        data = panel(); model = self.fitted(data, "unit_id")
        record = self.export(model, data)
        self.assertEqual(record["clusters"]["counts"], {"unit_id": 8})
        self.assertEqual(record["df"]["t_dist"], 7)
        self.assertIsNone(record["clusters"]["note"])

    def test_frequency_weights_use_physical_rows_not_weighted_nobs(self):
        data = panel(); data.loc[3, "y"] = 0.0; data["frequency"] = 2
        for cluster, counts, df in (("unit_id", {"unit_id": 8}, 7),
                                    ("unit_id + year", {"unit_id": 8, "year": 6}, 5)):
            with self.subTest(cluster=cluster):
                model = pf.feols("y ~ x", data, vcov={"CRV1": cluster},
                                 weights="frequency", weights_type="fweights")
                self.assertEqual(model.sample_info.n_obs, 96)
                self.assertEqual(model.sample_info.n_rows, 48)
                self.assertEqual(len(model._data), 48)
                record = self.export(model, data)
                self.assertEqual(record["clusters"]["counts"], counts)
                self.assertIsNone(record["clusters"]["note"])
                self.assertEqual(record["df"]["t_dist"], df)

    def test_missing_physical_row_fact_stays_unknown_even_when_N_matches(self):
        data = panel()
        for mode in ("null", "mismatch"):
            with self.subTest(mode=mode):
                model = self.fitted(data, "unit_id + year")
                self.assertEqual(len(model._data), model.sample_info.n_obs)
                bad_rows = None if mode == "null" else model.sample_info.n_rows + 1
                model.sample_info = replace(model.sample_info, n_rows=bad_rows)
                record = save_result(model, Path(self.folder.name) / f"rows_{mode}.json", data=data)
                self.assertEqual(record["clusters"]["counts"], {"unit_id": None, "year": None})
                self.assertIn("未知", record["clusters"]["note"])

    def test_missing_actual_groups_stay_unknown_despite_effective_G_and_caller_data(self):
        data = panel()
        for mode in ("missing", "null", "empty"):
            model = self.fitted(data, "unit_id + year")
            if mode == "missing":
                del model._data
            elif mode == "null":
                model._data = None
            else:
                model._data = model._data.iloc[:0]
            with self.subTest(mode=mode):
                self.assertEqual(list(model.variance_covariance.G), [6, 6, 6])
                record = self.export(model, data, mode)
                self.assertEqual(record["clusters"]["counts"], {"unit_id": None, "year": None})
                self.assertIn("未知", record["clusters"]["note"])

    def test_missing_one_cluster_column_does_not_fall_back_to_effective_G(self):
        data = panel(); model = self.fitted(data, "unit_id + year")
        model._data = model._data.drop(columns="year")
        record = self.export(model, data)
        self.assertEqual(record["clusters"]["counts"], {"unit_id": 8, "year": None})
        self.assertIn("未知", record["clusters"]["note"])


if __name__ == "__main__":
    unittest.main()
