"""拟合时SM身份绑定写入v2；公开合成数据，不认证来源或研究识别。"""
import copy
import importlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import statsmodels.formula.api as smf

from killstata_econometrics_engine import fit_statsmodels_ols, hash_row_identities
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research import load_result, save_result
from killstata_econometrics_engine.tables import read_table
from killstata_econometrics_engine import research_fit
from killstata_econometrics_engine.result_schema import _key, read_result_document, validate_result_record

writer = importlib.import_module("killstata_econometrics_engine.save_result")


class StatsmodelsSampleWriterTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(); self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        source = self.root / "synthetic.csv"
        source.write_text("x,y\n1,4.2\n2,NA\n3,7.9\n4,9.2\nNA,12.5\n6,15.1\n7,16.8\n8,19.3\n", encoding="utf-8")
        self.data = read_table(source, row_id_column="rid/~", verbose=False)
        # Patsy不接受含pd.NA的可空Float64；调用方显式转为float，保留源行ID。
        self.data = self.data.astype({"x": float, "y": float})
        self.namespace = self.data.attrs["read_receipt"]["rowIdentity"]["namespace"]
        self.components = [("rid/~", "synthetic:/~left", self.namespace)]
        # 位置映射必须独立于重复index；第2和第5条记录真实缺失。
        self.data.index = [0, 0, 1, 1, 2, 2, 3, 3]

    def fit(self, data=None, components=None):
        return fit_statsmodels_ols("y ~ x", self.data if data is None else data,
                                  components=self.components if components is None else components,
                                  fit_kwargs={"cov_type": "HC1", "use_t": True})

    def saved(self, result, name="result", **kwargs):
        path = self.root / (name + ".json")
        rec = save_result(result, path, **kwargs)
        self.assertEqual(validate_result_record(rec), 2)
        self.assertEqual(load_result(path), rec)
        doc = read_result_document(path)
        self.assertEqual(doc.data, rec); self.assertFalse(doc.provenance_verified); self.assertFalse(doc.legacy)
        return rec

    def assertUnbound(self, rec):
        sample = rec["analysis_sample"]
        self.assertEqual(sample["alignment"], "unknown")
        for key in ("ordered_hash", "set_hash"):
            self.assertIsNone(sample[key])
            self.assertEqual(rec["evidence"][_key("/analysis_sample", key)]["source"], "unknown")
        self.assertEqual(sample["identity_columns"], []); self.assertEqual(sample["source_refs"], [])
        self.assertEqual(rec["identity"]["inputs"], [])

    def test_read_fit_save_load_projects_actual_positions_with_declared_evidence(self):
        result = self.fit()
        native = smf.ols("y ~ x", self.data.copy(deep=True), eval_env=-1).fit(cov_type="HC1", use_t=True)
        np.testing.assert_array_equal(result.params, native.params)
        np.testing.assert_array_equal(result.cov_params(), native.cov_params())
        np.testing.assert_array_equal(result.conf_int(), native.conf_int())
        rec = self.saved(result, data=self.data)
        np.testing.assert_array_equal(rec["coefficients"]["estimate"], native.params)
        np.testing.assert_array_equal(rec["vcov"]["matrix"], native.cov_params())
        oracle = hash_row_identities(self.data.iloc[[0, 2, 3, 5, 6, 7]], components=self.components)
        sample = rec["analysis_sample"]
        self.assertEqual(sample["count"], 6)
        self.assertEqual(sample["ordered_hash"], oracle["ordered_hash"])
        self.assertEqual(sample["set_hash"], oracle["set_hash"])
        self.assertEqual(sample["identity_columns"], ["rid/~"])
        self.assertEqual(sample["source_refs"], ["synthetic:/~left"])
        self.assertEqual(sample["derivation_refs"], [])
        self.assertEqual(sample["alignment"], "unknown"); self.assertIn("尚未独立核对", sample["reason"])
        self.assertEqual(rec["identity"], {"run_id": None, "spec_id": None, "spec_revision": None,
            "inputs": [{"source_ref": "synthetic:/~left", "content_sha256": None, "read_sha256": None}], "code_sha256": None})
        evidence = rec["evidence"]
        self.assertEqual(evidence["/analysis_sample/count"], {"source": "library_extracted", "reason": None})
        for key in ("identity_columns", "source_refs", "ordered_hash", "set_hash"):
            self.assertEqual(evidence[_key("/analysis_sample", key)]["source"], "caller_declared")
            self.assertIn("库真实", evidence[_key("/analysis_sample", key)]["reason"])
            self.assertNotIn("未保留该值", evidence[_key("/analysis_sample", key)]["reason"])
        for key in ("/analysis_sample/identity_columns/0", "/analysis_sample/source_refs/0", "/identity/inputs/0/source_ref"):
            self.assertEqual(evidence[key]["source"], "caller_declared")
        for key in ("/identity", "/analysis_sample", "/identity/run_id", "/identity/spec_id",
                    "/identity/spec_revision", "/identity/code_sha256", "/identity/inputs/0/content_sha256",
                    "/identity/inputs/0/read_sha256"):
            self.assertEqual(evidence[key]["source"], "unknown"); self.assertTrue(evidence[key]["reason"])
        self.assertNotIn("managed_execution", {entry["source"] for entry in evidence.values()})
        self.assertEqual(evidence["/coefficients"]["source"], "library_extracted")
        # 旧mask不在此步修正：重复index无法认证物理行，保旧unknown。
        self.assertIsNone(rec["sample"]["mask"])

    def test_components_keep_order_and_first_seen_distinct_sources(self):
        d = self.data.copy()
        d["other~id/"] = [f"other-{i}" for i in range(len(d))]
        d["third"] = list(range(len(d)))
        components = [self.components[0], ("other~id/", "synthetic:right/~", "b" * 64),
                      ("third", "synthetic:/~left", "c" * 64)]
        result = self.fit(d, components)
        rec = self.saved(result)
        self.assertEqual(rec["analysis_sample"]["identity_columns"], [c[0] for c in components])
        self.assertEqual(rec["analysis_sample"]["source_refs"], ["synthetic:/~left", "synthetic:right/~"])
        self.assertEqual([v["source_ref"] for v in rec["identity"]["inputs"]], rec["analysis_sample"]["source_refs"])
        oracle = hash_row_identities(d.iloc[[0, 2, 3, 5, 6, 7]], components=components)
        self.assertEqual(rec["analysis_sample"]["ordered_hash"], oracle["ordered_hash"])
        self.assertEqual(rec["evidence"]["/identity/inputs/1/source_ref"]["source"], "caller_declared")
        for index in range(3):
            self.assertEqual(rec["evidence"][_key("/analysis_sample/identity_columns", index)]["source"], "caller_declared")

    def test_late_attrs_and_same_n_wrong_data_cannot_replace_frozen_hashes(self):
        result = self.fit(); before = self.saved(result, "before", data=self.data)
        frozen = copy.deepcopy(before["analysis_sample"])
        wrong = self.data.copy(); wrong["rid/~"] = [f"wrong-{i}" for i in range(len(wrong))]
        wrong[["x", "y"]] = -100
        forged = {"ordered_hash": "f" * 64, "set_hash": "e" * 64, "alignment": "matched", "source_ref": "forged"}
        self.data.attrs["model_sample"] = forged
        result.__dict__["_sample_binding"] = forged; result.attrs = forged
        result.model.data.frame["rid/~"] = "late"
        result.model.data.frame.attrs["read_receipt"] = {"rowIdentity": forged, "sha256": "d" * 64}
        rec = self.saved(result, "after", data=wrong)
        self.assertEqual(rec["analysis_sample"], frozen)
        self.assertEqual(rec["identity"], before["identity"])
        self.assertNotIn("forged", str(rec))
        self.assertEqual((self.root / "before.csv").read_bytes(), (self.root / "after.csv").read_bytes())

    def test_native_copies_and_refits_remain_unbound_despite_attrs(self):
        result = self.fit(); binding = research_fit._lookup_model_sample(result)
        self.assertIsNotNone(binding)
        native = smf.ols("y ~ x", self.data, eval_env=-1).fit(cov_type="HC1", use_t=True)
        for index, unbound in enumerate((native, copy.copy(result), copy.deepcopy(result), result.model.fit())):
            with self.subTest(index=index):
                unbound.attrs = binding; unbound.__dict__["_sample_binding"] = binding
                unbound.model.data.frame.attrs["model_sample"] = binding
                self.assertUnbound(self.saved(unbound, str(index), data=self.data))

    def test_object_design_math_and_nonpatsy_loss_keep_hashes_unknown(self):
        mutations = [lambda r: setattr(r, "_results", self.fit()._results),
                     lambda r: setattr(r.model, "endog", r.model.endog + 1),
                     lambda r: setattr(r.model, "exog", r.model.exog + 1),
                     lambda r: r._results.params.__setitem__(0, r._results.params[0] + 1),
                     lambda r: setattr(r.model.data, "missing_row_idx", [0, 4]),
                     lambda r: setattr(r.model.data, "model_spec", object())]
        for index, mutate in enumerate(mutations):
            with self.subTest(index=index):
                result = self.fit(); self.assertIsNotNone(research_fit._lookup_model_sample(result)); mutate(result)
                self.assertUnbound(self.saved(result, str(index)))
        import statsmodels.formula as formula
        old = formula.options.formula_engine; formula.options.formula_engine = "formulaic"
        try:
            result = self.fit(self.data.dropna())
            self.assertUnbound(self.saved(result, "nonpatsy"))
        finally:
            formula.options.formula_engine = old

    def test_lookup_count_mismatch_is_identical_to_legacy_unknown_branch(self):
        result = self.fit(); binding = research_fit._lookup_model_sample(result)
        binding["used"]["physical_count"] += 1
        with patch.object(research_fit, "_lookup_model_sample", return_value=None):
            rec = self.saved(result, "absent")
        with patch.object(research_fit, "_lookup_model_sample", return_value=binding):
            mismatched = self.saved(result, "mismatch")
        self.assertEqual(mismatched, rec); self.assertUnbound(mismatched)
        self.assertEqual((self.root / "absent.json").read_bytes(), (self.root / "mismatch.json").read_bytes())
        self.assertEqual((self.root / "absent.csv").read_bytes(), (self.root / "mismatch.csv").read_bytes())

    def test_bad_internal_projection_rejected_before_creating_or_overwriting(self):
        result = self.fit(); original = writer._add_v2_fields
        cases = [(lambda r: r["analysis_sample"].__setitem__("count", r["nobs"] + 1), "/analysis_sample/count"),
                 (lambda r: r["analysis_sample"].__setitem__("source_refs", ["unlisted"]), "/analysis_sample/source_refs"),
                 (lambda r: r["identity"]["inputs"][0].__setitem__("source_ref", ""), "/identity/inputs/0/source_ref")]
        for index, (mutate, field) in enumerate(cases):
            def broken(model, rec):
                original(model, rec); mutate(rec)
            for exists in (False, True):
                with self.subTest(index=index, exists=exists):
                    path = self.root / f"case-{index}-{exists}" / "bad.json"
                    if exists:
                        path.parent.mkdir(); path.write_bytes(b"original-json"); path.with_suffix(".csv").write_bytes(b"original-csv")
                    with patch.object(writer, "_add_v2_fields", side_effect=broken):
                        with self.assertRaises(EngineError) as caught:
                            save_result(result, path)
                    self.assertEqual(caught.exception.code, "INVALID_RESULT_FILE"); self.assertEqual(caught.exception.field, field)
                    self.assertFalse(path.with_name(path.name + ".tmp").exists())
                    if exists:
                        self.assertEqual(path.read_bytes(), b"original-json"); self.assertEqual(path.with_suffix(".csv").read_bytes(), b"original-csv")
                    else:
                        self.assertFalse(path.parent.exists())


if __name__ == "__main__":
    unittest.main()
