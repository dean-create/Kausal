"""结构与声明读取；纯合成JSON，不认证来源或研究结论。"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import FrozenInstanceError
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.result_schema import DEFAULT_MAX_BYTES, read_result_document
from killstata_econometrics_engine.research import load_result


def legacy():
    return {
        "schema_version": 1, "library": "synthetic", "library_version": "1",
        "model_class": "SyntheticOLS", "spec": "y ~ x + z", "dependent": "y", "label": None,
        "coefficients": {"names": ["x", "z"], "estimate": [2.5, 1.0], "std_error": [.1, .2],
                         "t": [25.0, 5.0], "p": [.01, .02], "ci_low": [2.3, .6], "ci_high": [2.7, 1.4]},
        "vcov": {"names": ["x", "z"], "matrix": [[.01, 0.0], [0.0, .04]], "type": "robust", "detail": None},
        "nobs": 4, "df": {"k": 2, "resid": 2.0}, "fixed_effects": [],
        "clusters": {"variables": [], "counts": {}, "note": "not clustered"},
        "sample": {"nobs": 4, "used_rows": 4, "mask": [True] * 4, "mask_note": None, "index": None},
        "r2": .9, "r2_within": None, "environment": {"python": "3.12", "numpy": None, "pandas": None, "scipy": None},
    }


def v2():
    record = legacy()
    record.update(
        schema_version=2,
        identity={"run_id": None, "spec_id": None, "spec_revision": None, "inputs": [], "code_sha256": None},
        analysis_sample={"count": 4, "identity_columns": [], "ordered_hash": None, "set_hash": None,
                         "source_refs": [], "derivation_refs": [], "alignment": "unknown", "reason": "no row binding"},
        inference={"distribution": "unknown", "df": None, "ci_level": None, "small_sample": None, "library_config": None},
        evidence={"": {"source": "caller_declared", "reason": "standalone unverified document"}},
    )
    return record


class ResultSchemaTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.file = Path(self.folder.name) / "result.json"

    def write(self, record):
        self.file.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
        return self.file

    def invalid(self, record, field=None):
        self.write(record)
        with self.assertRaises(EngineError) as caught:
            read_result_document(self.file)
        self.assertEqual(caught.exception.code, "INVALID_RESULT_FILE")
        self.assertTrue(caught.exception.field)
        if field:
            self.assertEqual(caught.exception.field, field)

    def test_v1_data_and_original_bytes_remain_unchanged(self):
        record = legacy()
        record["extension"] = {"caller": "original", "provenance_verified": True}
        self.write(record)
        before = self.file.read_bytes()
        loaded = read_result_document(self.file)
        self.assertEqual(loaded.data, record)
        self.assertEqual(load_result(self.file), record)
        self.assertTrue(loaded.legacy)
        self.assertEqual(loaded.schema_version, 1)
        self.assertFalse(loaded.provenance_verified)
        self.assertEqual(loaded.content_sha256, hashlib.sha256(before).hexdigest())
        self.assertEqual(self.file.read_bytes(), before)

    def test_v1_actual_statsmodels_duplicate_and_empty_labels_remain_legacy(self):
        fixture = Path(__file__).parent / "fixtures/result-v1/duplicate-empty-labels.json"
        raw, old_csv = fixture.read_bytes(), fixture.with_suffix(".csv").read_bytes()
        self.assertEqual(hashlib.sha256(raw).hexdigest(), "6815d1a9a52ebca24ec2e7c726f5d615e1c46e22874cee43db03003376f71d8e")
        self.assertEqual(hashlib.sha256(old_csv).hexdigest(), "924d637c9537daa3bf6ba391cc9dd0f1c8b49471c3685c20cae219094f7e7cea")
        self.file.write_bytes(raw); self.file.with_suffix(".csv").write_bytes(old_csv)
        record = json.loads(raw)
        original, csv = self.file.read_bytes(), self.file.with_suffix(".csv").read_bytes()
        self.assertEqual(record["coefficients"]["names"], ["", "x", "x"])
        loaded = read_result_document(self.file)
        self.assertTrue(loaded.legacy)
        self.assertFalse(loaded.provenance_verified)
        self.assertEqual(loaded.data, record)
        self.assertEqual(load_result(self.file), record)
        self.assertEqual(self.file.read_bytes(), original)
        self.assertEqual(self.file.with_suffix(".csv").read_bytes(), csv)

    def test_v1_minimal_shape_is_not_rewritten_as_strict_v2(self):
        record = legacy()
        record["coefficients"]["names"] = ["", "x", "x"]
        record["coefficients"]["estimate"] = [1.0]
        record["panel"] = {"entities": 4.0}
        self.write(record)
        document = read_result_document(self.file)
        self.assertTrue(document.legacy)
        self.assertEqual(document.data, record)
        strict = v2()
        strict["coefficients"] = record["coefficients"]
        self.invalid(strict)
        self.invalid({"schema_version": 1})

    def test_v2_optional_panel_counts_still_have_a_strict_shape(self):
        for value in ["panel", {"entities": True}, {"entities": 4.0}, {"entities": 2**53}]:
            record = v2(); record["panel"] = value
            with self.subTest(panel=value):
                self.invalid(record)

    def test_v2_declarations_are_preserved_without_authentication(self):
        record = v2()
        record["identity"]["run_id"] = "declared-run:001"
        record["identity"]["spec_id"] = "declared-spec"
        record["identity"]["spec_revision"] = 1
        record["evidence"]["/identity"] = {"source": "managed_execution", "reason": None}
        self.write(record)
        document = read_result_document(self.file)
        self.assertFalse(document.legacy)
        self.assertEqual(document.data, record)
        self.assertFalse(document.provenance_verified)
        self.assertEqual(load_result(self.file), record)
        with self.assertRaises(FrozenInstanceError):
            document.provenance_verified = True

    def test_file_cannot_override_envelope_provenance(self):
        record = v2()
        record["provenance_verified"] = True
        self.invalid(record, "/provenance_verified")

    def test_versions_bool_and_nonobjects_are_rejected(self):
        for record in [None, [], {}, {"schema_version": 99}, {"schema_version": True}, {"schema_version": "2"}]:
            with self.subTest(record=record):
                self.invalid(record)
        self.write({"schema_version": 99})
        with self.assertRaises(EngineError):
            load_result(self.file)

    def test_names_vectors_matrix_and_label_order_are_checked(self):
        variants = []
        record = v2(); record["coefficients"]["names"] = ["x", "x"]; variants.append(record)
        record = v2(); record["coefficients"]["estimate"] = [2.5]; variants.append(record)
        record = v2(); record["vcov"]["names"] = ["z", "x"]; variants.append(record)
        record = v2(); record["vcov"]["matrix"] = [[1.0, 0.0]]; variants.append(record)
        record = v2(); record["vcov"]["matrix"][0] = [1.0]; variants.append(record)
        record = v2(); record["coefficients"]["p"][0] = True; variants.append(record)
        record = v2(); record["coefficients"]["std_error"] = "bad"; variants.append(record)
        for record in variants:
            with self.subTest(record=record):
                self.invalid(record)

    def test_null_and_large_finite_values_are_not_changed_or_scientifically_judged(self):
        record = v2()
        record["coefficients"]["estimate"][0] = 1e100
        record["coefficients"]["std_error"][1] = None
        record["vcov"]["matrix"] = [[-1.0, 4.0], [4.0, -2.0]]
        self.write(record)
        self.assertEqual(read_result_document(self.file).data, record)

    def test_nonfinite_and_duplicate_json_keys_are_rejected(self):
        record = legacy(); record["coefficients"]["estimate"][0] = float("nan")
        self.invalid(record)
        for text in ['{"schema_version":1,"schema_version":2}', '{"schema_version":Infinity}', '{"schema_version":1e9999}']:
            self.file.write_text(text)
            with self.assertRaises(EngineError):
                read_result_document(self.file)

    def test_counts_revisions_and_cluster_bounds_reject_unsafe_or_boolean(self):
        for bad in [-1, True, 4.0, 2**53, "4"]:
            record = legacy(); record["nobs"] = bad
            self.invalid(record, "/nobs")
            record = v2(); record["identity"]["spec_revision"] = bad
            self.invalid(record)
        record = v2(); record["clusters"] = {"variables": ["unit"], "counts": {"unit": 5}, "note": None}
        self.invalid(record, "/clusters/counts/unit")

    def test_invalid_run_ids_and_hashes_are_rejected(self):
        for bad in [True, 1, "", "x\x00y"]:
            record = v2(); record["identity"]["run_id"] = bad
            self.invalid(record, "/identity/run_id")
        record = v2(); record["identity"]["code_sha256"] = "not-a-hash"
        self.invalid(record, "/identity/code_sha256")
        record = v2(); record["analysis_sample"]["set_hash"] = "A" * 64
        self.invalid(record)

    def test_missing_unknown_core_reason_is_rejected(self):
        record = v2()
        record["evidence"] = {"/identity": {"source": "unknown", "reason": "no context"}}
        self.invalid(record, "/inference")
        record = v2(); record["evidence"][""] = {"source": "unknown", "reason": None}
        self.invalid(record)

    def test_pointer_root_default_and_nearest_child_override(self):
        self.write(v2())
        self.assertFalse(read_result_document(self.file).provenance_verified)
        record = v2()
        record["evidence"]["/identity"] = {"source": "caller_declared", "reason": None}
        self.invalid(record, "/identity")

    def test_pointer_rfc6901_escaping_and_existing_paths(self):
        record = v2()
        record["inference"]["library_config"] = {"a/b": {"~label": True, "": 1}, "df": 1, "df_extra": 2}
        record["evidence"]["/inference/library_config/a~1b/~0label"] = {"source": "library_extracted", "reason": None}
        record["evidence"]["/inference/library_config/a~1b/"] = {"source": "caller_declared", "reason": None}
        self.write(record); self.assertEqual(read_result_document(self.file).data, record)
        for pointer in ["/", "/missing", "/inference/library_config/a~2b", "identity", "/coefficients/names/01", "/coefficients/names/-"]:
            invalid = deepcopy(record); invalid["evidence"][pointer] = {"source": "caller_declared", "reason": None}
            self.invalid(invalid)

    def test_bad_source_types_and_nonfinite_legacy_extension_are_rejected(self):
        for value in [[], {}, True, 7]:
            record = v2(); record["evidence"][""]["source"] = value
            with self.subTest(source=value):
                self.invalid(record)
        self.file.write_text(json.dumps(legacy())[:-1] + ', "extension": 1e9999}')
        with self.assertRaises(EngineError):
            read_result_document(self.file)

    def test_large_pointer_index_is_a_result_error_not_integer_conversion_error(self):
        record = v2()
        record["evidence"]["/coefficients/names/" + "9" * 5000] = {"source": "caller_declared", "reason": None}
        self.invalid(record)

    def test_json_syntax_error_has_a_location(self):
        self.file.write_text('{"schema_version":')
        with self.assertRaises(EngineError) as caught:
            read_result_document(self.file)
        self.assertEqual(caught.exception.field, "json")
        self.assertEqual(caught.exception.details["line"], 1)
        self.assertGreater(caught.exception.details["column"], 1)

    def test_unknown_source_enum_and_bad_source_refs_are_rejected(self):
        record = v2(); record["evidence"][""]["source"] = "verified"
        self.invalid(record)
        record = v2(); record["analysis_sample"]["source_refs"] = ["unlisted"]
        self.invalid(record)

    def test_unknown_is_not_upgraded_to_matched(self):
        self.write(v2())
        self.assertEqual(read_result_document(self.file).data["analysis_sample"]["alignment"], "unknown")
        record = v2(); record["analysis_sample"]["count"] = 3
        self.invalid(record, "/analysis_sample/count")

    def test_bound_limit_and_explicit_finite_override(self):
        self.assertEqual(DEFAULT_MAX_BYTES, 64 * 1024 * 1024)
        self.write(v2()); length = len(self.file.read_bytes())
        with self.assertRaises(EngineError):
            read_result_document(self.file, max_bytes=length - 1)
        self.assertEqual(read_result_document(self.file, max_bytes=length).data, v2())
        for value in [True, 0, -1, 1.5, float("inf")]:
            with self.subTest(limit=value):
                with self.assertRaises(EngineError):
                    read_result_document(self.file, max_bytes=value)

    def test_one_bounded_buffer_supplies_both_parse_and_hash(self):
        original = json.dumps(v2()).encode()
        changed = json.dumps({"schema_version": 99}).encode()
        self.file.write_bytes(original)
        class ChangingStream(io.BytesIO):
            def __init__(stream): super().__init__(original); stream.sizes = []
            def read(stream, n=-1):
                self.assertGreater(n, 0); self.assertLessEqual(n, 1024 * 1024)
                stream.sizes.append(n); self.file.write_bytes(changed)
                return super().read(n)
        stream = ChangingStream()
        with patch("builtins.open", return_value=stream) as opened:
            result = read_result_document(self.file)
        self.assertEqual(opened.call_count, 1)
        self.assertEqual(result.data, v2())
        self.assertEqual(result.content_sha256, hashlib.sha256(original).hexdigest())
        self.assertEqual(self.file.read_bytes(), changed)

    def test_path_interface_rejects_owned_fd_without_closing_it(self):
        self.write(legacy())
        for reader in (read_result_document, load_result):
            descriptor = os.open(self.file, os.O_RDONLY)
            try:
                with self.subTest(reader=reader.__name__):
                    with self.assertRaises(TypeError):
                        reader(descriptor)
                    os.fstat(descriptor)
            finally:
                try:
                    os.close(descriptor)
                except OSError:
                    pass

    def test_bytes_and_bool_paths_are_rejected_before_open(self):
        self.write(legacy())
        for reader in (read_result_document, load_result):
            for value in (os.fsencode(self.file), True, False):
                with self.subTest(reader=reader.__name__, value=value):
                    with patch("builtins.open", side_effect=AssertionError("invalid path reached I/O")) as opened:
                        with self.assertRaises(TypeError):
                            reader(value)
                        opened.assert_not_called()

    def test_v2_confidence_level_and_distribution_df_boundaries(self):
        for level in (0, 1):
            record = v2(); record["inference"]["ci_level"] = level
            self.invalid(record, "/inference/ci_level")
        for distribution, value in (("t", 0), ("t", -1), ("normal", 4)):
            record = v2(); record["inference"].update(distribution=distribution, df=value)
            self.invalid(record, "/inference/df")
        for distribution, value in (("t", .5), ("t", None), ("normal", None)):
            record = v2(); record["inference"].update(distribution=distribution, df=value, ci_level=.95)
            self.write(record)
            self.assertEqual(read_result_document(self.file).data, record)

    def test_nonnull_hashes_require_identity_columns_and_source_refs(self):
        record = v2()
        record["identity"]["inputs"] = [{"source_ref": "input-1", "content_sha256": None, "read_sha256": None}]
        record["analysis_sample"].update(ordered_hash="a" * 64, set_hash="b" * 64,
                                         identity_columns=["row_id"], source_refs=["input-1"])
        self.write(record)
        self.assertFalse(read_result_document(self.file).provenance_verified)
        for missing in ("identity_columns", "source_refs"):
            invalid = deepcopy(record); invalid["analysis_sample"][missing] = []
            self.invalid(invalid, "/analysis_sample/" + missing)

    def test_missing_file_keeps_original_io_error(self):
        with self.assertRaises(FileNotFoundError):
            read_result_document(self.file)

    def test_import_is_lightweight_and_uses_isolated_source(self):
        script = "import json,sys;import killstata_econometrics_engine.result_schema as m;print(json.dumps({'path':m.__file__,'loaded':[n for n in ('numpy','pandas','pyfixest','scipy') if n in sys.modules]}))"
        result = subprocess.run([sys.executable, "-B", "-c", script], cwd=Path(__file__).parents[1], env=os.environ, text=True, capture_output=True, check=True)
        report = json.loads(result.stdout)
        self.assertEqual(report["loaded"], [])
        self.assertTrue(Path(report["path"]).is_relative_to(Path(__file__).parents[1]))


if __name__ == "__main__":
    unittest.main()
