"""v2写出、实际推断与保守来源声明；公开合成数据，不认证研究结论。"""
from dataclasses import replace
import importlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd
import pyfixest as pf
from linearmodels.iv import IV2SLS
from linearmodels.panel import PanelOLS
from scipy import stats
import statsmodels.api as sm
import statsmodels.formula.api as smf

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.result_schema import read_result_document
from test_save_result import panel

writer = importlib.import_module("killstata_econometrics_engine.save_result")


class ResultV2WriterTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(); self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name); self.data = panel(n=8, missing=False)

    def saved(self, result, data=None, name="result", **kw):
        path = self.root / (name + ".json")
        rec = save_result(result, path, data=self.data if data is None else data, **kw)
        self.assertEqual(rec["schema_version"], 2)
        doc = read_result_document(path)
        self.assertEqual(doc.data, rec); self.assertFalse(doc.legacy); self.assertFalse(doc.provenance_verified)
        return rec

    def test_actual_ols_fe_inference_and_ci95_match_independent_formula(self):
        d = self.data; indexed = d.set_index(["entity", "year"])
        cases = [
            (pf.feols("y ~ x", d, vcov="hetero"), d, "t", 46),
            (pf.feols("y ~ x | entity + year", d, vcov={"CRV1": "entity + year"}), d, "t", 5),
            (PanelOLS(indexed.y, indexed[["x"]], entity_effects=True, time_effects=True).fit(cov_type="robust"), indexed, "t", 34),
            (PanelOLS(indexed.y, indexed[["x"]], entity_effects=True).fit(cov_type="robust", debiased=False), indexed, "normal", None),
            (smf.ols("y ~ x", d).fit(cov_type="HC1"), d, "normal", None),
            (smf.ols("y ~ x", d).fit().get_robustcov_results(cov_type="HC1"), d, "t", 46),
            (smf.ols("y ~ x", d).fit(cov_type="cluster", cov_kwds={"groups": d.entity}, use_t=True), d, "t", 7),
        ]
        for i, (model, data, distribution, df) in enumerate(cases):
            with self.subTest(case=i):
                rec = self.saved(model, data, str(i)); inf = rec["inference"]
                self.assertEqual((inf["distribution"], inf["df"], inf["ci_level"]), (distribution, df, .95))
                coef = rec["coefficients"]; b = np.asarray(coef["estimate"]); se = np.asarray(coef["std_error"])
                law = stats.t(df) if distribution == "t" else stats.norm
                np.testing.assert_allclose(coef["p"], 2 * law.sf(np.abs(coef["t"])), rtol=1e-10, atol=1e-12)
                np.testing.assert_allclose(coef["ci_low"], b - law.ppf(.975) * se, rtol=1e-11, atol=1e-12)
                np.testing.assert_allclose(coef["ci_high"], b + law.ppf(.975) * se, rtol=1e-11, atol=1e-12)
                self.assertEqual(rec["evidence"]["/inference/distribution"]["source"], "library_extracted")
                self.assertEqual(rec["evidence"]["/inference/ci_level"]["source"], "library_extracted")
                if distribution == "normal":
                    self.assertTrue(rec["evidence"]["/inference/df"]["reason"])

    def test_identity_and_rows_stay_unknown_despite_forged_model_attrs(self):
        model = pf.feols("y ~ x", self.data)
        model.attrs = {"run_id": "forged", "spec_id": "forged", "code_sha256": "a" * 64}
        model.identity = model.attrs; model.evidence = {"": {"source": "managed_execution"}}
        rec = self.saved(model, label="caller label")
        self.assertEqual(rec["identity"], {"run_id": None, "spec_id": None, "spec_revision": None, "inputs": [], "code_sha256": None})
        sample = rec["analysis_sample"]
        self.assertEqual(sample["count"], 48); self.assertEqual(sample["alignment"], "unknown")
        self.assertIsNone(sample["ordered_hash"]); self.assertIsNone(sample["set_hash"])
        self.assertEqual(sample["source_refs"], []); self.assertEqual(sample["identity_columns"], [])
        self.assertTrue(sample["reason"])
        self.assertEqual(rec["evidence"]["/identity"]["source"], "unknown")
        self.assertEqual(rec["evidence"]["/sample/mask"]["source"], "caller_declared")
        self.assertEqual(rec["evidence"]["/label"]["source"], "caller_declared")
        self.assertNotIn("managed_execution", {v["source"] for v in rec["evidence"].values()})
        self.assertNotIn("forged", json.dumps(rec))

    def test_frequency_weights_do_not_claim_96_physical_rows(self):
        d = self.data.copy(); d["frequency"] = 2
        model = pf.feols("y ~ x", d, weights="frequency", weights_type="fweights")
        rec = self.saved(model, d)
        self.assertEqual(rec["nobs"], 96); self.assertEqual(rec["sample"]["used_rows"], 48)
        self.assertIsNone(rec["analysis_sample"]["count"])
        self.assertIn("48", rec["analysis_sample"]["reason"]); self.assertIn("96", rec["analysis_sample"]["reason"])
        self.assertEqual(rec["evidence"]["/analysis_sample/count"]["source"], "unknown")

    def test_anonymous_labels_and_counts_have_separate_sources(self):
        d = self.data.set_index(["entity", "year"])
        r = PanelOLS(d.y, d[["x"]], entity_effects=True).fit(cov_type="clustered", cluster_entity=True)
        rec = self.saved(r, d, cluster="invented")
        self.assertIs(type(rec["panel"]["entities"]), int); self.assertEqual(rec["panel"]["entities"], 8)
        self.assertEqual(rec["evidence"]["/clusters/variables"]["source"], "unknown")
        self.assertEqual(rec["evidence"]["/clusters/counts/(clusters)"]["source"], "library_extracted")
        raw = sm.OLS(self.data.y.to_numpy(), sm.add_constant(self.data.x.to_numpy())).fit()
        raw.model.__class__ = type("NoNamesOLS", (type(raw.model),), {"exog_names": property(lambda self: None)})
        rec = self.saved(raw)
        self.assertEqual(rec["coefficients"]["names"], ["x0", "x1"])
        self.assertEqual(rec["evidence"]["/coefficients/names"]["source"], "unknown")
        self.assertEqual(rec["evidence"]["/vcov/names"]["source"], "unknown")
        self.assertEqual(rec["inference"]["distribution"], "unknown")

    def test_config_whitelist_does_not_dump_extra_attrs_or_original_groups(self):
        r = pf.feols("y ~ x | entity", self.data, vcov={"CRV1": "entity"})
        r.options = replace(r.options, ssc={"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min", "secret_payload": "SYNTHETIC_PRIVATE_CANARY"})
        rec = self.saved(r)
        self.assertEqual(set(rec["inference"]["library_config"]["ssc"]), {"k_adj", "k_fixef", "G_adj", "G_df"})
        self.assertNotIn("SYNTHETIC_PRIVATE_CANARY", json.dumps(rec))
        r = smf.ols("y ~ x", self.data).fit(cov_type="cluster", cov_kwds={"groups": self.data.entity}, use_t=True)
        r.cov_kwds["secret_payload"] = "SYNTHETIC_PRIVATE_CANARY"
        rec = self.saved(r)
        self.assertNotIn("SYNTHETIC_PRIVATE_CANARY", json.dumps(rec))
        self.assertNotIn("groups", rec["inference"]["library_config"])
        self.assertNotIn("groups", rec["inference"]["small_sample"])

    def test_short_config_values_reject_cycles_depth_and_long_arrays(self):
        cyclic = []; cyclic.append(cyclic)
        for value in (cyclic, [[[1.0]]], list(range(17)), np.arange(17), {"not": "a scalar"}):
            with self.subTest(kind=type(value).__name__):
                self.assertIsNone(writer._metadata_value(value))
        self.assertEqual(writer._metadata_value(np.array([[1, 2]])), [[1, 2]])

    def test_unknown_method_iv_and_missing_df_do_not_guess_distribution(self):
        r = pf.feols("y ~ x", self.data)
        r.model = replace(r.model, method="fepois")
        rec = self.saved(r)
        self.assertEqual(rec["inference"]["distribution"], "unknown")
        self.assertIsNone(rec["inference"]["ci_level"])
        iv = IV2SLS.from_formula("y ~ 1 + c1 + [x ~ z1]", self.data).fit()
        self.assertEqual(self.saved(iv)["inference"]["distribution"], "unknown")
        r = smf.ols("y ~ x", self.data).fit()
        ci = r.conf_int().copy(); r.pvalues
        for value in (None, 0, -1, float("nan"), "7"):
            with self.subTest(df=value):
                r._results.df_resid_inference = value
                with patch.object(r, "conf_int", return_value=ci):
                    rec = self.saved(r)
                self.assertEqual(rec["inference"]["distribution"], "unknown")
                self.assertIsNone(rec["inference"]["df"]); self.assertIsNone(rec["inference"]["ci_level"])
                self.assertTrue(rec["evidence"]["/inference"]["reason"])
        r = smf.ols("y ~ x", self.data).fit()
        with patch.object(writer, "_version", return_value="unvalidated-version"):
            self.assertEqual(self.saved(r)["inference"]["distribution"], "unknown")

    def test_illegal_panel_entity_count_is_unknown_not_rounded(self):
        d = self.data.set_index(["entity", "year"])
        r = PanelOLS(d.y, d[["x"]], entity_effects=True).fit()
        r._entity_info = r._entity_info.astype(object)
        for value in (8.5, True, float("inf"), 2**53):
            with self.subTest(count=value):
                r._entity_info["total"] = value
                rec = self.saved(r, d)
                self.assertIsNone(rec["panel"]["entities"])
                self.assertEqual(rec["evidence"]["/panel/entities"]["source"], "unknown")

    def test_exact_nonnegative_entity_count_and_ssc_integer_are_preserved(self):
        self.assertEqual(writer._safe_count(0.0), 0)
        self.assertIs(type(writer._safe_count(0.0)), int)
        r = pf.feols("y ~ x | entity", self.data, vcov={"CRV1": "entity"})
        rec = self.saved(r)
        self.assertIs(type(rec["inference"]["small_sample"]["df_k"]), int)

    def test_new_blank_or_duplicate_labels_reject_without_touching_existing_files(self):
        x = np.arange(8.0)
        for names in (["", "x", "x"], ["c", "x", "x"]):
            with self.subTest(names=names):
                design = pd.DataFrame(np.column_stack([np.ones(8), x, x]), columns=names)
                model = sm.OLS(2 * x + np.arange(8) % 2, design).fit()
                path = self.root / "kept.json"; path.write_bytes(b"original-json")
                path.with_suffix(".csv").write_bytes(b"original-csv")
                with self.assertRaises(EngineError) as caught:
                    save_result(model, path)
                self.assertEqual(caught.exception.code, "INVALID_RESULT_FILE")
                self.assertTrue(caught.exception.field.startswith("/coefficients/names"))
                self.assertEqual(path.read_bytes(), b"original-json")
                self.assertEqual(path.with_suffix(".csv").read_bytes(), b"original-csv")
                self.assertFalse(path.with_name(path.name + ".tmp").exists())

    def test_shared_validator_rejects_bad_shape_before_creating_directory(self):
        model = smf.ols("y ~ x", self.data).fit()
        original = writer._from_statsmodels
        def broken(*args):
            rec, used = original(*args); rec["vcov"]["matrix"] = [[1.0]]
            return rec, used
        path = self.root / "not-created" / "bad.json"
        with patch.object(writer, "_from_statsmodels", side_effect=broken):
            with self.assertRaises(EngineError) as caught:
                save_result(model, path)
        self.assertEqual(caught.exception.field, "/vcov/matrix")
        self.assertFalse(path.parent.exists())

    def test_utf8_limit_is_checked_before_overwriting_json_or_csv(self):
        model = smf.ols("y ~ x", self.data).fit()
        path = self.root / "kept.json"
        save_result(model, path, label="你" * 30)
        raw = path.read_bytes(); csv = path.with_suffix(".csv").read_bytes()
        self.assertEqual(getattr(writer, "DEFAULT_MAX_BYTES", None), 64 * 1024 * 1024)
        limit = len(raw) - 1
        self.assertLess(len(raw.decode("utf-8")), limit)
        with patch.object(writer, "DEFAULT_MAX_BYTES", limit, create=True):
            with self.assertRaises(EngineError) as caught:
                save_result(model, path, label="你" * 30)
        self.assertEqual(caught.exception.code, "INVALID_RESULT_FILE")
        self.assertEqual(path.read_bytes(), raw); self.assertEqual(path.with_suffix(".csv").read_bytes(), csv)
        self.assertFalse(path.with_name(path.name + ".tmp").exists())

    def test_invalid_inference_or_unknown_reason_reject_before_write(self):
        model = smf.ols("y ~ x", self.data).fit()
        original = writer._add_v2_fields
        for mode, field in (("ci", "/inference/ci_level"), ("df", "/inference/df"),
                            ("reason", "/evidence/~1identity/reason")):
            with self.subTest(mode=mode):
                def broken(result, rec):
                    original(result, rec)
                    if mode == "ci":
                        rec["inference"]["ci_level"] = 0
                    elif mode == "df":
                        rec["inference"].update(distribution="normal", df=4)
                    else:
                        rec["evidence"]["/identity"]["reason"] = None
                path = self.root / "kept.json"; path.write_bytes(b"original-json")
                path.with_suffix(".csv").write_bytes(b"original-csv")
                with patch.object(writer, "_add_v2_fields", side_effect=broken):
                    with self.assertRaises(EngineError) as caught:
                        save_result(model, path)
                self.assertEqual(caught.exception.field, field)
                self.assertEqual(path.read_bytes(), b"original-json")
                self.assertEqual(path.with_suffix(".csv").read_bytes(), b"original-csv")

    def test_pyfixest_feiv_and_fepois_inference_metadata_supported(self):
        rng = np.random.default_rng(202605)
        n = 80
        d = pd.DataFrame({
            "g": np.repeat(np.arange(10), 8),
            "z": rng.normal(0.0, 1.0, n),
            "x_cnt": rng.normal(0.0, 1.0, n),
            "y_cnt": rng.poisson(2.5, n),
        })
        d["x_endog"] = 0.8 * d["z"] + rng.normal(0.0, 0.4, n)
        d["y_iv"] = 1.5 * d["x_endog"] + rng.normal(0.0, 0.5, n)

        m_iv = pf.feols("y_iv ~ 1 + [x_endog ~ z]", data=d, vcov={"CRV1": "g"})
        rec_iv = self.saved(m_iv, d, "feiv")
        self.assertEqual(rec_iv["inference"]["distribution"], "t")
        self.assertEqual(rec_iv["inference"]["df"], 9)
        self.assertEqual(rec_iv["inference"]["ci_level"], 0.95)
        self.assertTrue(rec_iv["inference"]["library_config"]["is_iv"])

        m_pois = pf.fepois("y_cnt ~ x_cnt", data=d)
        rec_pois = self.saved(m_pois, d, "fepois")
        self.assertEqual(rec_pois["inference"]["distribution"], "normal")
        self.assertIsNone(rec_pois["inference"]["df"])
        self.assertEqual(rec_pois["inference"]["ci_level"], 0.95)
        self.assertEqual(rec_pois["inference"]["library_config"]["method"], "fepois")


if __name__ == "__main__":
    unittest.main()
