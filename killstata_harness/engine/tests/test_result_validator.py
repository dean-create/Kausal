"""内存与文件走同一校验分派；不改调用方数据，不认证来源。"""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from killstata_econometrics_engine.errors import EngineError
import killstata_econometrics_engine.result_schema as schema
from test_result_schema import legacy, v2


class ResultValidatorTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.file = Path(self.folder.name) / "result.json"

    def validate(self, record):
        validator = getattr(schema, "validate_result_record", None)
        self.assertTrue(callable(validator), "缺少共享validate_result_record API")
        return validator(record)

    def write(self, record):
        raw = json.dumps(record, ensure_ascii=False).encode()
        self.file.write_bytes(raw)
        return raw

    def rejected_both(self, record, field):
        before = deepcopy(record)
        with self.assertRaises(EngineError) as direct:
            self.validate(record)
        self.assertEqual(record, before)
        raw = self.write(record)
        with self.assertRaises(EngineError) as file:
            schema.read_result_document(self.file)
        self.assertEqual(direct.exception.code, "INVALID_RESULT_FILE")
        self.assertEqual(direct.exception.field, field)
        self.assertEqual(direct.exception.as_dict(), file.exception.as_dict())
        self.assertEqual(record, before)
        self.assertEqual(self.file.read_bytes(), raw)

    def test_export_returns_literal_version_without_mutating_or_authenticating(self):
        self.assertIn("validate_result_record", schema.__all__)
        old = legacy(); old["coefficients"]["names"] = ["", "x", "x"]
        current = v2(); current["identity"]["run_id"] = "declared-run"
        current["evidence"]["/identity"] = {"source": "managed_execution", "reason": None}
        current["inference"]["library_config"] = {"a/b": {"~v": True}}
        current["evidence"]["/inference/library_config/a~1b/~0v"] = {"source": "library_extracted", "reason": None}
        for record in (old, current):
            with self.subTest(version=record["schema_version"]):
                before = deepcopy(record)
                version = self.validate(record)
                self.assertIs(type(version), int); self.assertEqual(version, record["schema_version"])
                self.assertEqual(record, before)
                raw = self.write(record); doc = schema.read_result_document(self.file)
                self.assertEqual(doc.data, before); self.assertEqual(doc.schema_version, version)
                self.assertEqual(doc.legacy, version == 1); self.assertFalse(doc.provenance_verified)
                self.assertEqual(doc.content_sha256, hashlib.sha256(raw).hexdigest())
                self.assertEqual(self.file.read_bytes(), raw)

    def test_bad_versions_and_nonobjects_match_file_error_pointer(self):
        for record, field in ((None, "json"), ([], "json"), ({}, "/schema_version"),
                              ({"schema_version": 99}, "/schema_version"),
                              ({"schema_version": True}, "/schema_version"),
                              ({"schema_version": "2"}, "/schema_version")):
            with self.subTest(record=record):
                self.rejected_both(record, field)

    def test_bad_names_order_and_matrix_match_file_error_pointer(self):
        variants = []
        record = v2(); record["coefficients"]["names"] = ["x", "x"]; variants.append((record, "/coefficients/names"))
        record = v2(); record["coefficients"]["names"][0] = ""; variants.append((record, "/coefficients/names/0"))
        record = v2(); record["coefficients"]["estimate"] = [2.5]; variants.append((record, "/coefficients/estimate"))
        record = v2(); record["vcov"]["names"] = ["z", "x"]; variants.append((record, "/vcov/names"))
        record = v2(); record["vcov"]["matrix"] = [[1.0, 0.0]]; variants.append((record, "/vcov/matrix"))
        record = v2(); record["vcov"]["matrix"][0] = [1.0]; variants.append((record, "/vcov/matrix/0"))
        for record, field in variants:
            with self.subTest(field=field):
                self.rejected_both(record, field)

    def test_ci_df_and_unknown_reason_match_file_error_pointer(self):
        variants = []
        for level in (0, 1):
            record = v2(); record["inference"]["ci_level"] = level
            variants.append((record, "/inference/ci_level"))
        for distribution, df in (("t", 0), ("t", -1), ("normal", 4)):
            record = v2(); record["inference"].update(distribution=distribution, df=df)
            variants.append((record, "/inference/df"))
        record = v2(); record["evidence"] = {"/identity": {"source": "unknown", "reason": "no context"}}
        variants.append((record, "/inference"))
        for record, field in variants:
            with self.subTest(field=field):
                self.rejected_both(record, field)

    def test_reader_invokes_the_same_exported_dispatcher(self):
        record = v2(); self.write(record)
        validator = getattr(schema, "validate_result_record", None)
        self.assertTrue(callable(validator), "缺少共享validate_result_record API")
        with patch.object(schema, "validate_result_record", wraps=validator) as called:
            doc = schema.read_result_document(self.file)
        called.assert_called_once_with(record)
        self.assertEqual(doc.data, record); self.assertFalse(doc.provenance_verified)

    def test_recursion_error_keeps_existing_result_error_in_both_paths(self):
        record = v2(); self.write(record); before = deepcopy(record)
        for validate in (lambda: self.validate(record), lambda: schema.read_result_document(self.file)):
            with self.subTest(path=validate):
                with patch.object(schema, "_v2", side_effect=RecursionError("synthetic")):
                    with self.assertRaises(EngineError) as caught:
                        validate()
                self.assertEqual(caught.exception.code, "INVALID_RESULT_FILE")
                self.assertEqual(caught.exception.field, "json")
                self.assertEqual(caught.exception.message_zh, "结果JSON嵌套超过可读取边界。")
                self.assertIsInstance(caught.exception.__cause__, RecursionError)
                self.assertEqual(record, before)

    def test_direct_validation_requires_no_file_io(self):
        with patch("builtins.open", side_effect=AssertionError("direct validator opened a file")):
            self.assertEqual(self.validate(v2()), 2)


if __name__ == "__main__":
    unittest.main()
