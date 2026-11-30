"""LM元数据只描述当前对象；不认证输入来源、对象未改或研究有效性。"""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np
import pandas as pd
from linearmodels.iv import IV2SLS
from linearmodels.panel import PanelOLS

from killstata_econometrics_engine.research import load_result, save_result
from killstata_econometrics_engine.result_schema import read_result_document


def panel():
    rng = np.random.default_rng(20261113)
    d = pd.DataFrame({"unit_id": np.repeat(np.arange(8), 6), "year": np.tile(np.arange(6), 8)})
    d["x"] = rng.normal(size=len(d)); d["z"] = d.x + rng.normal(size=len(d))
    d["c"] = rng.normal(size=len(d))
    d["y"] = .4 * d.x + .2 * d.c + .3 * d.unit_id + .2 * d.year + rng.normal(size=len(d))
    d["industry"] = (d.unit_id + d.year) % 3
    return d.set_index(["unit_id", "year"])


class LinearmodelsMetadataTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)

    def fitted(self, d, library="panel", twoway=True, **kw):
        if library == "panel":
            return PanelOLS(d.y, d[["x", "c"]], entity_effects=True, time_effects=twoway).fit(
                cov_type="clustered", cluster_entity=True, cluster_time=twoway, **kw)
        groups = pd.DataFrame({name: d.index.get_level_values(name) for name in
                              (["unit_id", "year"] if twoway else ["unit_id"])}, index=d.index)
        return IV2SLS.from_formula("y ~ 1 + c + [x ~ z]", d).fit(cov_type="clustered", clusters=groups, **kw)

    def covariance(self, r):
        return getattr(getattr(r, "_deferred_cov", None), "__self__", None) or r._cov_estimator

    def state(self, r):
        obj = self.covariance(r)
        return {"estimate": r.params.to_numpy().copy(), "std_error": r.std_errors.to_numpy().copy(),
                "t": r.tstats.to_numpy().copy(), "p": r.pvalues.to_numpy().copy(),
                "ci": r.conf_int().to_numpy().copy(), "vcov": r.cov.to_numpy().copy(),
                "scalars": {k: getattr(obj, k, None) for k in
                            ("_debiased", "_scale", "_extra_df", "_group_debias", "_kappa")},
                "groups": deepcopy(getattr(obj, "_clusters", None)),
                "config": deepcopy(getattr(r, "_cov_config", None)),
                "nobs": r.nobs, "df": (r.df_model, r.df_resid)}

    def export(self, r, d, **kw):
        before = self.state(r)
        path = Path(self.folder.name) / "result.json"
        rec = save_result(r, path, data=d, **kw)
        self.assertEqual(rec["schema_version"], 2)
        for key in ("estimate", "std_error", "t", "p"):
            np.testing.assert_array_equal(np.asarray(rec["coefficients"][key], dtype=float), before[key])
        np.testing.assert_array_equal(np.asarray(rec["coefficients"]["ci_low"], dtype=float), before["ci"][:, 0])
        np.testing.assert_array_equal(np.asarray(rec["coefficients"]["ci_high"], dtype=float), before["ci"][:, 1])
        np.testing.assert_array_equal(np.asarray(rec["vcov"]["matrix"], dtype=float), before["vcov"])
        self.assertEqual(rec["nobs"], before["nobs"])
        self.assertEqual((rec["df"]["model"], rec["df"]["resid"]), before["df"])
        after = self.state(r)
        for key in ("estimate", "std_error", "t", "p", "ci", "vcov", "groups"):
            np.testing.assert_array_equal(after[key], before[key])
        self.assertEqual(after["scalars"], before["scalars"])
        self.assertEqual(after["nobs"], before["nobs"]); self.assertEqual(after["df"], before["df"])
        self.assertEqual(repr(after["config"]), repr(before["config"]))
        return rec

    def test_panel_preserves_actual_fe_and_anonymous_twoway_groups(self):
        d = panel(); r = self.fitted(d, group_debias=True)
        first_bytes = None
        for caller in (None, d.index.get_level_values("year"), "invented_column"):
            with self.subTest(caller=type(caller).__name__):
                rec = self.export(r, d, cluster=caller)
                self.assertEqual(rec["fixed_effects"], ["unit_id", "year"])
                self.assertEqual(rec["clusters"]["variables"], ["(clusters_1)", "(clusters_2)"])
                self.assertEqual(rec["clusters"]["counts"], {"(clusters_1)": 8, "(clusters_2)": 6})
                self.assertIn("原", rec["clusters"]["note"]); self.assertIn("未知", rec["clusters"]["note"])
                path = Path(self.folder.name) / "result.json"
                actual_bytes = (path.read_bytes(), path.with_suffix(".csv").read_bytes())
                if first_bytes is None:
                    first_bytes = actual_bytes
                self.assertEqual(actual_bytes, first_bytes)

    def test_other_effects_and_missing_names_do_not_guess_from_formula(self):
        d = panel()
        r = PanelOLS(d.y, d[["x", "c"]], entity_effects=True,
                     other_effects=d[["industry"]]).fit(cov_type="robust")
        self.assertEqual(self.export(r, d)["fixed_effects"], ["unit_id", "industry"])
        r.model.dependent.dataframe.index = r.model.dependent.index.set_names([None, None])
        self.assertEqual(self.export(r, d)["fixed_effects"], ["(entity)", "industry"])
        anonymous = d.rename_axis(index=[None, None])
        r = PanelOLS(anonymous.y, anonymous[["x"]], entity_effects=True, time_effects=True).fit()
        self.assertEqual(self.export(r, anonymous)["fixed_effects"], ["entity", "time"])

    def test_iv_counts_each_dimension_and_accepts_single_column_shape(self):
        d = panel()
        for twoway in (False, True):
            r = self.fitted(d, "iv", twoway)
            rec = self.export(r, d, cluster="invented_column")
            expected = {"(clusters_1)": 8, "(clusters_2)": 6} if twoway else {"(clusters)": 8}
            with self.subTest(twoway=twoway):
                self.assertEqual(rec["clusters"]["counts"], expected)
                self.assertIn("未知", rec["clusters"]["note"])
            if not twoway:
                r._cov_config["clusters"] = r._cov_config["clusters"].reshape(-1, 1)
                self.assertEqual(self.export(r, d)["clusters"]["counts"], expected)

    def test_counts_follow_actual_sample_after_whole_group_na(self):
        d = panel(); d.loc[0, "y"] = np.nan
        r = self.fitted(d)
        self.assertEqual(r.nobs, 42)
        rec = self.export(r, d, cluster=d.index.get_level_values(0))
        self.assertEqual(rec["clusters"]["counts"], {"(clusters_1)": 7, "(clusters_2)": 6})
        self.assertEqual(sum(rec["sample"]["mask"]), 42)

    def test_missing_or_bad_actual_groups_never_borrow_caller_counts(self):
        d = panel()
        for library in ("panel", "iv"):
            for mode in ("missing", "null", "scalar", "short", "wide", "three_dimensional", "empty"):
                with self.subTest(library=library, mode=mode):
                    r = self.fitted(d, library); r.cov
                    obj = self.covariance(r)
                    target = obj.__dict__ if library == "panel" else r._cov_config
                    key = "_clusters" if library == "panel" else "clusters"
                    values = {"null": None, "scalar": np.array(3), "short": np.zeros((47, 2)),
                              "wide": np.zeros((48, 3)), "three_dimensional": np.zeros((48, 1, 1)),
                              "empty": np.zeros((48, 0))}
                    if mode == "missing":
                        target.pop(key)
                    else:
                        target[key] = values[mode]
                    rec = self.export(r, d, cluster=d.index.get_level_values("year"))
                    self.assertEqual(rec["clusters"]["counts"], {})
                    self.assertIn("无法确定聚类数", rec["clusters"]["note"])

    def test_nonclustered_fit_does_not_become_clustered_from_caller(self):
        d = panel()
        r = PanelOLS(d.y, d[["x"]], entity_effects=True).fit(cov_type="robust")
        rec = self.export(r, d, cluster=d.index.get_level_values("year"))
        self.assertEqual(rec["clusters"], {"variables": [], "counts": {}, "note": "非聚类标准误"})

    def test_unique_matches_library_including_nan_group(self):
        d = panel(); groups = d.index.get_level_values("unit_id").to_numpy(dtype=float)
        groups[0] = np.nan
        r = IV2SLS.from_formula("y ~ 1 + c + [x ~ z]", d).fit(cov_type="clustered", clusters=groups)
        self.assertEqual(r._cov_estimator._num_clusters, [9])
        self.assertEqual(self.export(r, d)["clusters"]["counts"], {"(clusters)": 9})

    def test_old_producer_documents_stay_legacy_without_metadata_rewrite(self):
        fixtures = Path(__file__).parent / "fixtures/result-v1"
        for name, digest in (("panel_named_twoway", "91f83a95ca3724413cf7e19b9eaa8173a8b0b8ac759f7207c3ea1202c52e478f"),
                             ("iv_twoway", "5ebe90914ef4dfbcdfdebd24f6a7fbd57a19e74fa8160280425a0f032a8fd29a")):
            with self.subTest(name=name):
                path = fixtures / (name + ".json"); raw = path.read_bytes()
                self.assertEqual(hashlib.sha256(raw).hexdigest(), digest)
                doc = read_result_document(path)
                self.assertTrue(doc.legacy); self.assertFalse(doc.provenance_verified)
                self.assertEqual(doc.data, json.loads(raw)); self.assertEqual(load_result(path), json.loads(raw))
                self.assertEqual(doc.data["fixed_effects"], [])
                self.assertEqual(doc.data["clusters"]["counts"], {} if name.startswith("panel") else {"(clusters)": 8})
                self.assertEqual(path.read_bytes(), raw)


if __name__ == "__main__":
    unittest.main()
