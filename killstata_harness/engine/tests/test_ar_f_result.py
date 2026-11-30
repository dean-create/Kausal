"""AR-F 数值声明边界：合成 JSON，不执行模型或认证研究来源。"""
from copy import deepcopy
from dataclasses import FrozenInstanceError, fields, is_dataclass
import hashlib
import importlib
import json
import math
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from killstata_econometrics_engine.errors import EngineError


MAX_BYTES = 1024 * 1024
MAX_INTEGER = 2**53 - 1


def interval(lower=None, upper=None):
    return {"lower": lower, "upper": upper,
            "lowerClosed": lower is not None, "upperClosed": upper is not None}


def record(intervals=None):
    return {"schema": "killstata_ar_f_result", "version": 1, "nobs": 48,
            "alpha": .05, "dfn": 1, "dfd": 45,
            "confidenceSet": {"intervals": [interval(-.12345678901234568, 3.1)] if intervals is None else intervals}}


class ArFResultTests(unittest.TestCase):
    def api(self):
        try:
            return importlib.import_module("killstata_econometrics_engine.ar_f_result")
        except ModuleNotFoundError:
            self.fail("AR-F strict numerical declaration reader/writer is missing")

    def invalid(self, value, field=None):
        with self.assertRaises(EngineError) as caught:
            self.api().validate_ar_f_result(value)
        self.assertEqual(caught.exception.code, "INVALID_RESULT_FILE")
        self.assertTrue(caught.exception.field)
        if field is not None:
            self.assertEqual(caught.exception.field, field)

    def test_complete_canonical_topologies_are_valid_and_unchanged(self):
        topologies = [[], [interval()], [interval(-2, 3)], [interval(2, 2)],
                      [interval(None, 1)], [interval(1, None)],
                      [interval(None, -2), interval(3, None)]]
        for items in topologies:
            with self.subTest(intervals=items):
                value = record(items)
                before = deepcopy(value)
                self.assertEqual(self.api().validate_ar_f_result(value), value)
                self.assertEqual(value, before)

    def test_closed_fields_reject_forged_status_and_provenance(self):
        for name, value in (("passed", True), ("known", True), ("provenance_verified", True),
                            ("actual_sample", {"alignment": "known"}), ("source", "managed_execution")):
            with self.subTest(name=name):
                bad = record(); bad[name] = value
                self.invalid(bad, "/" + name)
        for target, extra in (("confidenceSet", {"passed": True}), ("interval", {"known": True})):
            bad = record()
            (bad["confidenceSet"] if target == "confidenceSet" else bad["confidenceSet"]["intervals"][0]).update(extra)
            self.invalid(bad)

    def test_missing_fields_and_non_objects_are_rejected(self):
        for name in record():
            with self.subTest(name=name):
                bad = record(); del bad[name]
                self.invalid(bad, "/" + name)
        for value in (None, [], "{}", 1, True):
            with self.subTest(kind=type(value).__name__):
                self.invalid(value)
        for name in interval():
            bad = record(); del bad["confidenceSet"]["intervals"][0][name]
            self.invalid(bad)
        for field, value in (("confidenceSet", []), ("confidenceSet", None)):
            bad = record(); bad[field] = value; self.invalid(bad)
        bad = record(); bad["confidenceSet"]["intervals"] = (); self.invalid(bad)
        bad = record(); bad["confidenceSet"]["intervals"] = [None]; self.invalid(bad)
        bad = record(); bad[7] = "non-string key"; self.invalid(bad)

    def test_numeric_counts_constants_and_bool_are_strict(self):
        for name, values in {
            "schema": [None, "other"], "version": [True, 0, 2, "1"],
            "alpha": [True, 0, .1, "0.05", math.nan, math.inf],
            "dfn": [True, 0, 2, "1"],
            "nobs": [True, 3, 4.5, -4, MAX_INTEGER + 1, math.inf, math.nan, "48"],
            "dfd": [True, -1, 0, 45.5, 46, MAX_INTEGER + 1, math.inf, math.nan, "45"],
        }.items():
            for value in values:
                with self.subTest(field=name, value=value):
                    bad = record(); bad[name] = value
                    self.invalid(bad, "/" + name)
        for count in (4, MAX_INTEGER):
            value = record(); value.update(nobs=count, dfd=count - 3)
            self.assertEqual(self.api().validate_ar_f_result(value), value)
        value = record(); value.update(version=1.0, nobs=48.0, dfn=1.0, dfd=45.0)
        self.assertEqual(self.api().validate_ar_f_result(value), value)

    def test_finite_endpoints_reject_bool_text_nan_and_infinity(self):
        for name in ("lower", "upper"):
            for value in (True, False, "2", {}, [], math.nan, math.inf, -math.inf, 10**400):
                with self.subTest(field=name, value=repr(value)):
                    bad = record(); bad["confidenceSet"]["intervals"][0][name] = value
                    self.invalid(bad)
        value = record([interval(-1e300, 1e300)])
        self.assertEqual(self.api().validate_ar_f_result(value), value)

    def test_schema_marker_requires_text_rather_than_equal_object(self):
        class EqualMarker:
            def __eq__(self, other):
                return True
        bad = record(); bad["schema"] = EqualMarker()
        self.invalid(bad, "/schema")

    def test_finite_closed_and_infinite_open_are_required(self):
        for value in (interval(-2, 3), interval(None, 3), interval(2, None), interval()):
            for name in ("lowerClosed", "upperClosed"):
                bad_interval = deepcopy(value); bad_interval[name] = not value[name]
                self.invalid(record([bad_interval]))
                for non_boolean in (0, 1, None, "false"):
                    bad_interval = deepcopy(value); bad_interval[name] = non_boolean
                    self.invalid(record([bad_interval]))

    def test_reversed_overlapping_touching_and_non_ray_pairs_reject(self):
        for items in (
            [interval(3, 2)],
            [interval(None, 2), interval(1, None)],
            [interval(None, 2), interval(2, None)],
            [interval(3, None), interval(None, -2)],
            [interval(-4, -2), interval(3, 4)],
            [interval(None, -2), interval(3, 4)],
            [interval(-4, -2), interval(3, None)],
            [interval(), interval()],
            [interval(None, -2), interval(0, 1), interval(3, None)],
        ):
            with self.subTest(intervals=items):
                self.invalid(record(items))

    def test_reader_hashes_exact_bytes_and_never_authenticates(self):
        value = record()
        for indent, sort in ((None, False), (2, True)):
            raw = json.dumps(value, indent=indent, sort_keys=sort).encode()
            with patch("builtins.open", side_effect=AssertionError("bytes reader must not perform I/O")):
                document = self.api().read_ar_f_result_bytes(raw)
            self.assertTrue(is_dataclass(document))
            self.assertEqual(document.data, value)
            self.assertEqual(document.content_sha256, hashlib.sha256(raw).hexdigest())
            self.assertIs(document.provenance_verified, False)
            self.assertFalse(next(field for field in fields(document) if field.name == "provenance_verified").init)
            with self.assertRaises(TypeError):
                self.api().ArFDocument(value, document.content_sha256, provenance_verified=True)
            with self.assertRaises(FrozenInstanceError):
                document.provenance_verified = True

    def test_reader_rejects_mutable_buffers_malformed_and_nonfinite_json(self):
        raw = json.dumps(record()).encode()
        for value in (bytearray(raw), memoryview(raw), raw.decode(), {}, None, 1, True):
            with self.subTest(kind=type(value).__name__):
                with self.assertRaises(EngineError) as caught:
                    self.api().read_ar_f_result_bytes(value)
                self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
        for raw in (b"", b"{", b"[]", b"null", b"{} {}", b'\xff', b'\xef\xbb\xbf{}',
                    b'{"x":NaN}', b'{"x":Infinity}', b'{"x":-Infinity}', b'{"x":1e400}',
                    b'{"schema":1,"schema":2}', b'{"x":{"a":1,"\\u0061":2}}',
                    b'{"\\ud800":1}', b'{"x":"\\udfff"}', b'{"x":"\x00"}',
                    b"[" * 2000 + b"]" * 2000):
            with self.subTest(raw=repr(raw[:80])):
                with self.assertRaises(EngineError) as caught:
                    self.api().read_ar_f_result_bytes(raw)
                self.assertEqual(caught.exception.code, "INVALID_RESULT_FILE")

    def test_duplicate_required_keys_and_illegal_unicode_are_rejected(self):
        raw = json.dumps(record()).encode()
        for bad in (raw.replace(b'"version": 1', b'"version": 1, "version": 1'),
                    raw.replace(b'"lower":', b'"lower": 1, "lo\\u0077er":'),
                    raw.replace(b'"confidenceSet":', b'"confidenceSet": {"intervals": []}, "confidenceSet":')):
            with self.subTest(raw=bad), self.assertRaises(EngineError):
                self.api().read_ar_f_result_bytes(bad)
        for bad in (raw.replace(b'"schema":', b'"\\ud800":'),
                    raw.replace(b'"killstata_ar_f_result"', b'"\\udfff"')):
            with self.subTest(raw=bad), self.assertRaises(EngineError):
                self.api().read_ar_f_result_bytes(bad)

    def test_one_mebibyte_boundary_is_inclusive_for_bytes_and_file(self):
        raw = json.dumps(record()).encode()
        exact = raw + b" " * (MAX_BYTES - len(raw))
        self.assertEqual(self.api().DEFAULT_MAX_BYTES, MAX_BYTES)
        self.assertEqual(self.api().read_ar_f_result_bytes(exact).data, record())
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "result.json"; file.write_bytes(exact)
            self.assertEqual(self.api().read_ar_f_result_document(file).content_sha256, hashlib.sha256(exact).hexdigest())
            for too_big in (exact + b" ", b" " * (MAX_BYTES + 1)):
                with self.assertRaises(EngineError):
                    self.api().read_ar_f_result_bytes(too_big)
                file.write_bytes(too_big)
                with self.assertRaises(EngineError):
                    self.api().read_ar_f_result_document(file)

    def test_file_reader_uses_bounded_read_and_keeps_original_bytes(self):
        raw = json.dumps(record(), indent=2).encode()
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "result.json"; file.write_bytes(raw)
            self.assertEqual(self.api().read_ar_f_result_document(file), self.api().read_ar_f_result_bytes(raw))
            self.assertEqual(file.read_bytes(), raw)
            with patch("pathlib.Path.read_bytes", side_effect=AssertionError("unbounded path read")):
                self.assertEqual(self.api().read_ar_f_result_document(file).data, record())

    def test_path_arguments_cannot_take_over_file_descriptors(self):
        for value in (True, 1, b"result.json", None, [], "", "\x00"):
            with self.subTest(value=repr(value)), self.assertRaises((EngineError, TypeError, ValueError)):
                self.api().read_ar_f_result_document(value)

    def test_writer_preserves_precision_and_returns_same_buffer_document(self):
        value = record([interval(math.nextafter(1.0, 0.0), math.nextafter(1.0, math.inf))])
        before = deepcopy(value)
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "result.json"
            document = self.api().save_ar_f_result(value, file)
            raw = file.read_bytes()
            self.assertEqual(document.data, value)
            self.assertEqual(self.api().read_ar_f_result_document(file), document)
            self.assertEqual(document.content_sha256, hashlib.sha256(raw).hexdigest())
            self.assertIs(document.provenance_verified, False)
            self.assertEqual(json.loads(raw), value)
            self.assertEqual(value, before)
            self.assertEqual(sorted(path.name for path in file.parent.iterdir()), ["result.json"])

    def test_writer_rejects_existing_files_and_symlinks_without_changes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); file = root / "result.json"; file.write_bytes(b"original")
            link = root / "link.json"; link.symlink_to(file)
            dangling = root / "dangling.json"; dangling.symlink_to(root / "missing.json")
            for target in (file, link, dangling):
                with self.subTest(target=target.name), self.assertRaises((EngineError, FileExistsError)):
                    self.api().save_ar_f_result(record(), target)
            self.assertEqual(file.read_bytes(), b"original")
            self.assertTrue(link.is_symlink()); self.assertTrue(dangling.is_symlink())
            self.assertFalse((root / "missing.json").exists())

    def test_writer_validates_before_creating_output(self):
        bad = record(); bad["passed"] = True
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "missing" / "result.json"
            with self.assertRaises(EngineError):
                self.api().save_ar_f_result(bad, file)
            self.assertFalse(file.parent.exists())

    def test_writer_does_not_create_parent_directories(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "missing" / "result.json"
            with self.assertRaises((EngineError, FileNotFoundError)):
                self.api().save_ar_f_result(record(), file)
            self.assertFalse(file.parent.exists())

    def test_writer_rejects_lossy_integer_reversal_before_creating_file(self):
        value = record([interval(9007199254740993, 9007199254740992)])
        before = deepcopy(value)
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "result.json"
            with self.assertRaises(EngineError) as caught:
                self.api().save_ar_f_result(value, file)
            self.assertEqual(caught.exception.code, "INVALID_RESULT_FILE")
            self.assertEqual(caught.exception.field, "/confidenceSet/intervals/0/lower")
            self.assertFalse(file.exists())
        self.assertEqual(value, before)

    def test_lossy_integer_ray_boundary_rejects_before_topology_collapses(self):
        value = record([interval(None, 9007199254740992), interval(9007199254740993, None)])
        before = deepcopy(value)
        self.invalid(value, "/confidenceSet/intervals/1/lower")
        self.assertEqual(value, before)

    def test_lossy_integer_endpoints_and_raw_integer_tokens_are_rejected(self):
        for number in (2**53 + 1, -(2**53 + 1), 2**100 + 1):
            value = record([interval(number, number)])
            with self.subTest(number=number, api="validate"):
                self.invalid(value, "/confidenceSet/intervals/0/lower")
            with self.subTest(number=number, api="bytes"):
                with self.assertRaises(EngineError) as caught:
                    self.api().read_ar_f_result_bytes(json.dumps(value).encode())
                self.assertEqual(caught.exception.code, "INVALID_RESULT_FILE")
                self.assertEqual(caught.exception.field, "/confidenceSet/intervals/0/lower")

    def test_exact_large_integers_and_finite_float64_values_are_preserved(self):
        numbers = (2**53, 2**53 + 2, 2**100, -(2**100), float(2**53 + 1), 1e300,
                   math.nextafter(0.0, 1.0))
        with tempfile.TemporaryDirectory() as folder:
            for index, number in enumerate(numbers):
                with self.subTest(number=number):
                    value = record([interval(number, number)])
                    before = deepcopy(value)
                    self.assertIs(self.api().validate_ar_f_result(value), value)
                    file = Path(folder) / (str(index) + ".json")
                    document = self.api().save_ar_f_result(value, file)
                    self.assertEqual(document.data, before)
                    self.assertIs(type(document.data["confidenceSet"]["intervals"][0]["lower"]), type(number))
                    self.assertEqual(value, before)
        raw = json.dumps(record([interval(0.0, 0.0)])).encode()
        for token in (b"9007199254740993.0", b"9.007199254740993e15"):
            with self.subTest(token=token):
                value = raw.replace(b'"lower": 0.0', b'"lower": ' + token).replace(b'"upper": 0.0', b'"upper": ' + token)
                document = self.api().read_ar_f_result_bytes(value)
                self.assertEqual(document.data["confidenceSet"]["intervals"][0]["lower"], float(token))
                self.assertEqual(document.content_sha256, hashlib.sha256(value).hexdigest())


if __name__ == "__main__":
    unittest.main()
