"""拟合时LM声明行身份接入v2；不认证来源、预期主样本或研究识别。"""
import copy
import importlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd
from linearmodels.panel import PanelOLS

from killstata_econometrics_engine import fit_linearmodels_panel, hash_row_identities
from killstata_econometrics_engine import research_fit
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research import load_result, save_result
from killstata_econometrics_engine.result_schema import _key, read_result_document, validate_result_record
from killstata_econometrics_engine.tables import read_table

writer = importlib.import_module("killstata_econometrics_engine.save_result")


class LinearmodelsSampleWriterTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(); self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        rng = np.random.default_rng(20261114)
        raw = pd.DataFrame({"position": np.arange(1, 26),
                            "g": np.r_[np.repeat(np.arange(6), 4), 6],
                            "t": np.r_[np.tile(np.arange(4), 6), 0]})
        raw["x"] = rng.normal(size=len(raw))
        raw["y"] = .7 * raw.x + .4 * raw.g + rng.normal(size=len(raw))
        raw["w"] = 1.0 + raw.position / 100
        raw.loc[1, "t"] = 0  # 与缺失源行共用面板键，旧标签成员映射会多认一行。
        raw.loc[0, "y"] = np.nan; raw.loc[7, "x"] = np.nan; raw.loc[12, "w"] = np.nan
        self.data, self.components = self.read_panel(raw, "source.csv")

    def read_panel(self, raw, name):
        source = self.root / name
        raw.to_csv(source, index=False, na_rep="NA", float_format="%.17g")
        data = read_table(source, row_id_column="rid/~", cache=False, verbose=False)
        namespace = data.attrs["read_receipt"]["rowIdentity"]["namespace"]
        # 显式提供native数值dtype并保源ID；入口/保存器不作隐式转换或补号。
        data = data.astype({name: float for name in ("x", "y", "w") if name in data})
        return data.iloc[::-1].copy().set_index(["g", "t"]), [("rid/~", "synthetic:/~panel", namespace)]

    def fit(self, data=None, components=None, **kwargs):
        options = {"weights": "w", "entity_effects": True, "singletons": False,
                   "fit_kwargs": {"cov_type": "robust", "debiased": False}}
        options.update(kwargs)
        return fit_linearmodels_panel("y", ["x"], self.data if data is None else data,
            components=self.components if components is None else components, **options)

    def saved(self, result, name="result", **kwargs):
        path = self.root / (name + ".json")
        record = save_result(result, path, **kwargs)
        self.assertEqual(validate_result_record(record), 2)
        self.assertEqual(load_result(path), record)
        document = read_result_document(path)
        self.assertEqual(document.data, record)
        self.assertFalse(document.provenance_verified); self.assertFalse(document.legacy)
        return record

    def assertUnbound(self, record):
        sample = record["analysis_sample"]
        self.assertEqual(sample["alignment"], "unknown")
        self.assertEqual(sample["identity_columns"], []); self.assertEqual(sample["source_refs"], [])
        self.assertEqual(record["identity"]["inputs"], [])
        for name in ("ordered_hash", "set_hash"):
            self.assertIsNone(sample[name])
            self.assertEqual(record["evidence"][_key("/analysis_sample", name)]["source"], "unknown")

    def test_reader_fit_save_load_uses_two_stage_positions_and_declared_evidence(self):
        result = self.fit()
        native = PanelOLS(self.data.y, self.data[["x"]], weights=self.data.w,
                          entity_effects=True, singletons=False).fit(cov_type="robust", debiased=False)
        for name in ("params", "std_errors", "tstats", "pvalues", "cov"):
            np.testing.assert_array_equal(getattr(result, name), getattr(native, name))
        np.testing.assert_array_equal(result.conf_int(), native.conf_int())
        record = self.saved(result, data=self.data)
        # 手工源位置：删y缺失1、x缺失8、weight缺失13与唯一实体单例25。
        oracle = self.data.loc[~self.data.position.isin([1, 8, 13, 25])]
        expected = hash_row_identities(oracle, components=self.components)
        sample = record["analysis_sample"]
        self.assertEqual(record["nobs"], 21); self.assertEqual(sample["count"], 21)
        self.assertEqual((sample["ordered_hash"], sample["set_hash"]),
                         (expected["ordered_hash"], expected["set_hash"]))
        self.assertEqual(sample["identity_columns"], ["rid/~"])
        self.assertEqual(sample["source_refs"], ["synthetic:/~panel"])
        self.assertEqual(sample["derivation_refs"], []); self.assertEqual(sample["alignment"], "unknown")
        self.assertIn("缺失", sample["reason"]); self.assertIn("singleton", sample["reason"])
        self.assertIn("尚未独立核对", sample["reason"])
        self.assertEqual(record["identity"], {"run_id": None, "spec_id": None, "spec_revision": None,
            "inputs": [{"source_ref": "synthetic:/~panel", "content_sha256": None, "read_sha256": None}], "code_sha256": None})
        evidence = record["evidence"]
        self.assertEqual(evidence["/analysis_sample/count"], {"source": "library_extracted", "reason": None})
        for name in ("identity_columns", "source_refs", "ordered_hash", "set_hash"):
            leaf = evidence[_key("/analysis_sample", name)]
            self.assertEqual(leaf["source"], "caller_declared"); self.assertIn("singleton", leaf["reason"])
        for pointer in ("/analysis_sample/identity_columns/0", "/analysis_sample/source_refs/0", "/identity/inputs/0/source_ref"):
            self.assertEqual(evidence[pointer]["source"], "caller_declared")
        for pointer in ("/identity", "/analysis_sample", "/identity/run_id", "/identity/spec_id", "/identity/spec_revision",
                        "/identity/code_sha256", "/identity/inputs/0/content_sha256", "/identity/inputs/0/read_sha256"):
            self.assertEqual(evidence[pointer]["source"], "unknown"); self.assertTrue(evidence[pointer]["reason"])
        self.assertNotIn("managed_execution", {v["source"] for v in evidence.values()})
        np.testing.assert_array_equal(record["coefficients"]["estimate"], native.params)
        np.testing.assert_array_equal(record["vcov"]["matrix"], native.cov)
        self.assertEqual(result.model.dependent.nobs, 4)  # 期数不能冒充21物理行。
        self.assertIsNone(record["sample"]["mask"])  # 旧mask不在此步改写或授来源认证。

    def test_recursive_twoway_singletons_keep_only_manual_core_ids(self):
        edges = [(g, t) for g in range(3) for t in range(3)] + [(0, 3), (3, 3), (3, 4), (4, 4), (0, 0), (1, 1)]
        raw = pd.DataFrame(edges, columns=["g", "t"])
        rng = np.random.default_rng(7001)
        raw["position"] = np.arange(1, 16); raw["x"] = rng.normal(size=15)
        raw["y"] = .5 * raw.x + rng.normal(size=15)
        raw.loc[13, "y"] = np.nan; raw.loc[14, "x"] = np.nan
        data, components = self.read_panel(raw, "recursive.csv")
        result = self.fit(data, components, weights=None, time_effects=True)
        native = PanelOLS(data.y, data[["x"]], entity_effects=True, time_effects=True,
                          singletons=False).fit(cov_type="robust", debiased=False)
        record = self.saved(result, "recursive", data=data)
        expected = hash_row_identities(data.loc[data.position <= 9], components=components)
        self.assertEqual(result.model.not_null.sum(), 13)
        self.assertEqual(result.model._singleton_index.sum(), 4)
        self.assertEqual(record["analysis_sample"]["count"], 9)
        self.assertEqual(record["analysis_sample"]["ordered_hash"], expected["ordered_hash"])
        self.assertEqual(record["analysis_sample"]["set_hash"], expected["set_hash"])
        self.assertEqual(int(data.index.isin(result.model.dependent.index).sum()), 11)
        self.assertEqual(record["fixed_effects"], ["g", "t"])
        np.testing.assert_array_equal(result.params, native.params)
        np.testing.assert_array_equal(result.cov, native.cov)
        np.testing.assert_array_equal(record["coefficients"]["estimate"], native.params)
        self.assertIsNone(record["sample"]["mask"])

    def test_defaults_without_weights_and_same_n_different_ids(self):
        data = self.data.dropna(subset=["y", "x"])
        for flags in ({"entity_effects": False}, {"time_effects": True}):
            with self.subTest(flags=flags):
                result = self.fit(data, weights=None, singletons=True, **flags)
                record = self.saved(result, "default-" + str(len(result.model.exog.vars)) + str(flags))
                expected = hash_row_identities(data, components=self.components)
                self.assertEqual(record["analysis_sample"]["ordered_hash"], expected["ordered_hash"])
                self.assertEqual(record["analysis_sample"]["count"], len(data))
        first = self.saved(self.fit(data, weights=None), "first")
        changed = data.copy(); changed["rid/~"] = [f"different-{i}" for i in range(len(changed))]
        other = self.saved(self.fit(changed, weights=None), "changed")
        self.assertEqual(first["nobs"], other["nobs"])
        self.assertNotEqual(first["analysis_sample"]["set_hash"], other["analysis_sample"]["set_hash"])

    def test_component_order_distinct_refs_and_reordering_have_separate_digests(self):
        data = self.data.copy(); data["other/~"] = [f"other-{i}" for i in range(len(data))]; data["integer"] = range(len(data))
        components = [self.components[0], ("other/~", "right:/~source", "b" * 64), ("integer", "synthetic:/~panel", "c" * 64)]
        first = self.saved(self.fit(data, components), "first")
        reverse = self.saved(self.fit(data.iloc[::-1], components), "reverse")
        self.assertEqual(first["analysis_sample"]["identity_columns"], [c[0] for c in components])
        self.assertEqual(first["analysis_sample"]["source_refs"], ["synthetic:/~panel", "right:/~source"])
        self.assertEqual([v["source_ref"] for v in first["identity"]["inputs"]], first["analysis_sample"]["source_refs"])
        self.assertNotEqual(first["analysis_sample"]["ordered_hash"], reverse["analysis_sample"]["ordered_hash"])
        self.assertEqual(first["analysis_sample"]["set_hash"], reverse["analysis_sample"]["set_hash"])
        self.assertEqual(first["evidence"]["/identity/inputs/1/source_ref"]["source"], "caller_declared")

    def test_late_attrs_wrong_data_and_changed_return_projection_do_not_replace_identity(self):
        result = self.fit(); first = self.saved(result, "before", data=self.data)
        wrong = self.data.copy(); wrong["rid/~"] = [f"wrong-{i}" for i in range(len(wrong))]; wrong[["y", "x"]] = -100
        forged = {"ordered_hash": "f" * 64, "set_hash": "e" * 64, "alignment": "matched", "source_ref": "forged"}
        self.data.attrs["binding"] = forged; result.__dict__["model_sample"] = forged
        result.model.dependent.dataframe.attrs["read_receipt"] = forged
        exposed = research_fit._lookup_model_sample(result); exposed["used"].clear(); exposed["components"][0]["source_ref"] = "forged"
        second = self.saved(result, "after", data=wrong)
        self.assertEqual(second["analysis_sample"], first["analysis_sample"])
        self.assertEqual(second["identity"], first["identity"]); self.assertNotIn("forged", str(second))
        self.assertEqual((self.root / "before.csv").read_bytes(), (self.root / "after.csv").read_bytes())

    def test_native_copies_and_same_model_second_fit_cannot_borrow_binding(self):
        result = self.fit(); binding = research_fit._lookup_model_sample(result)
        native = PanelOLS(self.data.y, self.data[["x"]], weights=self.data.w,
                          entity_effects=True, singletons=False).fit(cov_type="robust", debiased=False)
        for index, value in enumerate((native, copy.copy(result), copy.deepcopy(result), result.model.fit(cov_type="robust", debiased=False))):
            with self.subTest(index=index):
                value.__dict__["model_sample"] = binding
                self.assertUnbound(self.saved(value, str(index)))

    def test_mask_design_and_saved_math_mutations_fall_back_to_unknown(self):
        mutations = [lambda r: r.model.not_null.__setitem__(0, False),
                     lambda r: r.model._singleton_index.__setitem__(0, False),
                     lambda r: r.model.exog.dataframe.iloc.__setitem__((0, 0), 999),
                     lambda r: r.model.weights.dataframe.iloc.__setitem__((0, 0), 999),
                     lambda r: setattr(r.model.dependent.dataframe, "index", r.model.dependent.index.set_names(["other", "time"])),
                     lambda r: setattr(r, "_params", np.asarray(r._params) + 1),
                     lambda r: setattr(r, "_df_resid", r.df_resid + 1)]
        for index, mutate in enumerate(mutations):
            with self.subTest(index=index):
                result = self.fit(); self.assertIsNotNone(research_fit._lookup_model_sample(result)); mutate(result)
                self.assertUnbound(self.saved(result, str(index)))

    def test_count_mismatch_is_byte_identical_to_absent_binding(self):
        result = self.fit(); binding = research_fit._lookup_model_sample(result)
        binding["used"]["physical_count"] += 1
        with patch.object(research_fit, "_lookup_model_sample", return_value=None):
            absent = self.saved(result, "absent")
        with patch.object(research_fit, "_lookup_model_sample", return_value=binding):
            mismatched = self.saved(result, "mismatched")
        self.assertEqual(absent, mismatched); self.assertUnbound(mismatched)
        self.assertEqual((self.root / "absent.json").read_bytes(), (self.root / "mismatched.json").read_bytes())
        self.assertEqual((self.root / "absent.csv").read_bytes(), (self.root / "mismatched.csv").read_bytes())

    def test_bad_projected_refs_and_hashes_reject_before_any_write(self):
        result = self.fit(); original = writer._add_v2_fields
        cases = [(lambda r: r["analysis_sample"].__setitem__("ordered_hash", "not-a-hash"), "/analysis_sample/ordered_hash"),
                 (lambda r: r["analysis_sample"].__setitem__("source_refs", ["unlisted"]), "/analysis_sample/source_refs"),
                 (lambda r: r["identity"]["inputs"][0].__setitem__("source_ref", ""), "/identity/inputs/0/source_ref")]
        for index, (mutate, pointer) in enumerate(cases):
            def broken(model, record):
                original(model, record); mutate(record)
            for exists in (False, True):
                with self.subTest(index=index, exists=exists):
                    path = self.root / f"invalid-{index}-{exists}" / "bad.json"
                    if exists:
                        path.parent.mkdir(); path.write_bytes(b"original-json"); path.with_suffix(".csv").write_bytes(b"original-csv")
                    with patch.object(writer, "_add_v2_fields", side_effect=broken), self.assertRaises(EngineError) as caught:
                        save_result(result, path)
                    self.assertEqual(caught.exception.code, "INVALID_RESULT_FILE"); self.assertEqual(caught.exception.field, pointer)
                    self.assertFalse(path.with_name(path.name + ".tmp").exists())
                    if exists:
                        self.assertEqual(path.read_bytes(), b"original-json"); self.assertEqual(path.with_suffix(".csv").read_bytes(), b"original-csv")
                    else:
                        self.assertFalse(path.parent.exists())


if __name__ == "__main__":
    unittest.main()
