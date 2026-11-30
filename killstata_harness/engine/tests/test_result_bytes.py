"""不可变同Buffer结果读取；不接受可变声明与旧SHA拼接。"""
import hashlib
import importlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.result_schema import read_result_document
from test_result_schema import legacy, v2


class ResultBytesTests(unittest.TestCase):
    def api(self):
        module = importlib.import_module("killstata_econometrics_engine.result_schema")
        self.assertTrue(hasattr(module, "read_result_bytes"), "same-buffer bytes reader is missing")
        return module.read_result_bytes

    def test_same_bytes_supply_values_and_exact_hash_without_io(self):
        for record in (legacy(), v2()):
            for indent, sort in ((None, False), (2, True)):
                raw = json.dumps(record, ensure_ascii=False, indent=indent, sort_keys=sort).encode()
                with patch("builtins.open", side_effect=AssertionError("bytes API must not open files")):
                    doc = self.api()(raw)
                self.assertEqual(doc.data, record)
                self.assertEqual(doc.content_sha256, hashlib.sha256(raw).hexdigest())
                self.assertFalse(doc.provenance_verified)
                doc.data["coefficients"]["estimate"][0] = 999
                again = self.api()(raw)
                self.assertEqual(again.data, record)
                self.assertEqual(again.content_sha256, hashlib.sha256(raw).hexdigest())

    def test_bad_buffers_json_and_limits_are_rejected(self):
        valid = json.dumps(v2()).encode()
        for value in (bytearray(valid), memoryview(valid), {}, None, "{}", 1):
            with self.subTest(kind=type(value).__name__), self.assertRaises(EngineError):
                self.api()(value)
        for raw in (b'{"schema_version":2,"schema_version":1}', b'{"x":{"a":1,"\\u0061":2}}',
                    b'{"value":NaN}', b'{"value":Infinity}', b'{"value":1e400}', b'\xff', b'{', b'[]'):
            with self.subTest(raw=raw), self.assertRaises(EngineError):
                self.api()(raw)
        for maximum in (True, 0, -1, "100", 2**53):
            with self.subTest(maximum=maximum), self.assertRaises(EngineError):
                self.api()(valid, max_bytes=maximum)
        with self.assertRaises(EngineError):
            self.api()(valid, max_bytes=len(valid) - 1)
        self.assertEqual(self.api()(valid, max_bytes=len(valid)).data, v2())

    def test_path_reader_keeps_original_bytes_and_same_document(self):
        raw = json.dumps(v2(), ensure_ascii=False, indent=2).encode()
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "result.json"; file.write_bytes(raw)
            direct, by_path = self.api()(raw), read_result_document(file)
            self.assertEqual(direct, by_path)
            self.assertEqual(file.read_bytes(), raw)


if __name__ == "__main__":
    unittest.main()
