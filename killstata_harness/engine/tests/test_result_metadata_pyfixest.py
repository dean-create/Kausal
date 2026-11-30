"""实际聚类数是拟合对象的分组事实，不能用SSC有效G代替；不评价研究有效性。"""
from __future__ import annotations

from copy import deepcopy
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
        return {"estimate": model._beta_hat.copy(), "std_error": model._se.copy(),
                "t": model._tstat.copy(), "p": model._pvalue.copy(),
                "ci": model.confint().to_numpy().copy(), "vcov": model._vcov.copy(),
                "df": model._df_t, "ssc": model._ssc.copy(), "G": deepcopy(model._G),
                "nobs": model._N, "rows": getattr(model, "_N_rows", None),
                "weights": model._weights.copy(), "weights_type": model._weights_type}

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
        for field in ("estimate", "std_error", "t", "p", "ci", "vcov", "ssc", "weights"):
            np.testing.assert_array_equal(after[field], before[field])
        for field in ("G", "df", "nobs", "rows", "weights_type"):
            self.assertEqual(after[field], before[field])
        return record

    def test_twoway_min_reports_actual_8_6_and_keeps_t_df5(self):
        data = panel(); model = self.fitted(data, "unit_id + year")
        self.assertEqual(list(model._G), [6, 6, 6])
        self.assertEqual(model._df_t, 5)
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
        self.assertEqual(model._N, 41)
        self.assertEqual(model._cluster_df.unit_id.nunique(), 7)
        self.assertEqual(model._df_t, 5)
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
                self.assertEqual(model._N, 96)
                self.assertEqual(model._N_rows, 48)
                self.assertEqual(len(model._cluster_df), 48)
                record = self.export(model, data)
                self.assertEqual(record["clusters"]["counts"], counts)
                self.assertIsNone(record["clusters"]["note"])
                self.assertEqual(record["df"]["t_dist"], df)

    def test_missing_physical_row_fact_stays_unknown_even_when_N_matches(self):
        data = panel()
        for mode in ("missing", "null", "mismatch"):
            with self.subTest(mode=mode):
                model = self.fitted(data, "unit_id + year")
                self.assertEqual(len(model._cluster_df), model._N)
                if mode == "missing":
                    del model._N_rows
                elif mode == "null":
                    model._N_rows = None
                else:
                    model._N_rows += 1
                record = self.export(model, data)
                self.assertEqual(record["clusters"]["counts"], {"unit_id": None, "year": None})
                self.assertIn("未知", record["clusters"]["note"])

    def test_missing_actual_groups_stay_unknown_despite_effective_G_and_caller_data(self):
        data = panel()
        for mode in ("missing", "null", "empty"):
            model = self.fitted(data, "unit_id + year")
            if mode == "missing":
                del model._cluster_df
            elif mode == "null":
                model._cluster_df = None
            else:
                model._cluster_df = model._cluster_df.iloc[:0]
            with self.subTest(mode=mode):
                self.assertEqual(list(model._G), [6, 6, 6])
                record = self.export(model, data, mode)
                self.assertEqual(record["clusters"]["counts"], {"unit_id": None, "year": None})
                self.assertIn("未知", record["clusters"]["note"])

    def test_missing_one_cluster_column_does_not_fall_back_to_effective_G(self):
        data = panel(); model = self.fitted(data, "unit_id + year")
        model._cluster_df = model._cluster_df.drop(columns="year")
        record = self.export(model, data)
        self.assertEqual(record["clusters"]["counts"], {"unit_id": 8, "year": None})
        self.assertIn("未知", record["clusters"]["note"])


if __name__ == "__main__":
    unittest.main()
