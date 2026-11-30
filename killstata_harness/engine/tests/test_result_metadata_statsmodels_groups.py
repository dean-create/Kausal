"""Statsmodels实际聚类分组按维计数，不认证原名/来源，不更改拟合与推断。"""
from copy import deepcopy
from pathlib import Path
import tempfile
import unittest

import numpy as np
import pandas as pd
import statsmodels.formula.api as smf

from killstata_econometrics_engine.research import save_result


def panel():
    rng = np.random.default_rng(20261113)
    d = pd.DataFrame({"unit_id": np.repeat(np.arange(8), 6), "year": np.tile(np.arange(6), 8)})
    d["x"] = rng.normal(size=len(d))
    d["y"] = 2.5 * d.x + .5 * d.unit_id + .4 * d.year + rng.normal(size=len(d))
    return d


class StatsmodelsGroupMetadataTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(); self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)

    def fit(self, d, twoway=True):
        used = d.dropna(subset=["y"])
        groups = used[["unit_id", "year"]] if twoway else used.unit_id
        return smf.ols("y ~ x", d).fit(cov_type="cluster", cov_kwds={"groups": groups}, use_t=True)

    def export(self, model, data, name="result"):
        before = {"estimate": np.asarray(model.params).copy(), "std_error": np.asarray(model.bse).copy(),
                  "t": np.asarray(model.tvalues).copy(), "p": np.asarray(model.pvalues).copy(),
                  "ci": np.asarray(model.conf_int()).copy(), "vcov": np.asarray(model.cov_params()).copy(),
                  "nobs": model.nobs, "df": (model.df_model, model.df_resid, model.df_resid_inference),
                  "use_t": model.use_t, "groups": deepcopy(model.cov_kwds.get("groups")),
                  "groups_id": id(model.cov_kwds.get("groups")),
                  "other_config": {k: deepcopy(v) for k, v in model.cov_kwds.items() if k != "groups"}}
        rec = save_result(model, self.root / (name + ".json"), data=data, cluster="invented")
        self.assertEqual(rec["schema_version"], 2)
        for key in ("estimate", "std_error", "t", "p"):
            np.testing.assert_array_equal(np.asarray(rec["coefficients"][key], dtype=float), before[key])
        np.testing.assert_array_equal(np.asarray(rec["coefficients"]["ci_low"], dtype=float), before["ci"][:, 0])
        np.testing.assert_array_equal(np.asarray(rec["coefficients"]["ci_high"], dtype=float), before["ci"][:, 1])
        np.testing.assert_array_equal(np.asarray(rec["vcov"]["matrix"], dtype=float), before["vcov"])
        for actual, key in ((model.params, "estimate"), (model.bse, "std_error"), (model.tvalues, "t"),
                            (model.pvalues, "p"), (model.conf_int(), "ci"), (model.cov_params(), "vcov")):
            np.testing.assert_array_equal(np.asarray(actual), before[key])
        self.assertEqual(model.nobs, before["nobs"]); self.assertEqual(model.use_t, before["use_t"])
        self.assertEqual((model.df_model, model.df_resid, model.df_resid_inference), before["df"])
        self.assertEqual({k: v for k, v in model.cov_kwds.items() if k != "groups"}, before["other_config"])
        groups = model.cov_kwds.get("groups"); self.assertEqual(id(groups), before["groups_id"])
        if isinstance(groups, pd.DataFrame):
            pd.testing.assert_frame_equal(groups, before["groups"])
        elif isinstance(groups, pd.Series):
            pd.testing.assert_series_equal(groups, before["groups"])
        elif isinstance(groups, np.ndarray):
            np.testing.assert_array_equal(groups, before["groups"])
        else:
            self.assertEqual(groups, before["groups"])
        return rec

    def test_one_and_two_dimensions_keep_actual_8_6_and_original_df(self):
        d = panel()
        for twoway, expected, df in ((False, {"(groups)": 8}, 7),
                                     (True, {"(groups_1)": 8, "(groups_2)": 6}, 5)):
            with self.subTest(twoway=twoway):
                model = self.fit(d, twoway); self.assertEqual(model.df_resid_inference, df)
                rec = self.export(model, d)
                self.assertEqual(rec["clusters"]["counts"], expected)
                self.assertEqual(rec["clusters"]["variables"], list(expected))
                self.assertEqual(rec["inference"]["df"], df)
                self.assertIsInstance(rec["clusters"]["note"], str)
                self.assertIn("匿名", rec["clusters"]["note"]); self.assertIn("未认证", rec["clusters"]["note"])
                self.assertNotIn("未保留", rec["clusters"]["note"])
                self.assertEqual(rec["evidence"]["/clusters/variables"]["source"], "unknown")
                for name in expected:
                    self.assertEqual(rec["evidence"]["/clusters/counts/" + name]["source"], "library_extracted")
                if twoway:
                    self.assertIsInstance(model.cov_kwds["groups"], pd.DataFrame)
                    self.assertEqual(list(model.cov_kwds["groups"].columns), ["unit_id", "year"])
                else:
                    model.cov_kwds["groups"] = np.asarray(model.cov_kwds["groups"]).reshape(-1, 1)
                    self.assertEqual(self.export(model, d)["clusters"]["counts"], expected)

    def test_actual_sample_after_na_not_original_caller_rows(self):
        d = panel(); d.loc[d.unit_id.eq(0), "y"] = np.nan
        d.loc[d.unit_id.eq(1) & d.year.eq(0), "y"] = np.nan
        model = self.fit(d); self.assertEqual(model.nobs, 41)
        rec = self.export(model, d)
        self.assertEqual(rec["clusters"]["counts"], {"(groups_1)": 7, "(groups_2)": 6})
        self.assertEqual(sum(rec["sample"]["mask"]), 41)

    def test_missing_null_and_bad_shapes_stay_unknown_not_nonclustered(self):
        d = panel()
        cases = {"null": None, "scalar": np.array(2), "short": np.zeros((47, 2)),
                 "wide": np.zeros((48, 3)), "deep": np.zeros((48, 1, 1)),
                 "empty": np.zeros((48, 0)), "ragged": [[1], [2, 3]]}
        for mode in ("missing", *cases):
            with self.subTest(mode=mode):
                model = self.fit(d)
                if mode == "missing":
                    model.cov_kwds.pop("groups")
                else:
                    model.cov_kwds["groups"] = cases[mode]
                rec = self.export(model, d)
                self.assertEqual(rec["clusters"]["counts"], {})
                self.assertEqual(rec["clusters"]["variables"], [])
                self.assertIn("无法确定聚类数", rec["clusters"]["note"])
                self.assertNotEqual(rec["clusters"]["note"], "非聚类标准误")

    def test_nan_group_matches_real_library_unique_and_df(self):
        d = panel(); groups = d.unit_id.to_numpy(dtype=float); groups[0] = np.nan
        model = smf.ols("y ~ x", d).fit(cov_type="cluster", cov_kwds={"groups": groups}, use_t=True)
        self.assertEqual(len(np.unique(model.cov_kwds["groups"])), 9)
        self.assertEqual(model.df_resid_inference, 8)
        self.assertEqual(self.export(model, d)["clusters"]["counts"], {"(groups)": 9})

    def test_nonclustered_does_not_take_caller_groups(self):
        d = panel(); model = smf.ols("y ~ x", d).fit(cov_type="HC1")
        rec = save_result(model, self.root / "plain.json", data=d, cluster=d.unit_id)
        self.assertEqual(rec["clusters"], {"variables": [], "counts": {}, "note": "非聚类标准误"})


if __name__ == "__main__":
    unittest.main()
