"""全帧内容证据的纯编码边界；不估计、不读取真实数据。"""

from copy import deepcopy
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
import hashlib
import importlib
import importlib.util
import json
import struct
import unittest
from unittest.mock import patch
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.managed_lineage import fingerprint_lineage


COMPONENTS = [("source_id", "A", "a" * 64)]


class FrameProofTests(unittest.TestCase):
    def api(self):
        name = "killstata_econometrics_engine.data_changes"
        self.assertIsNotNone(importlib.util.find_spec(name), "missing pure full-frame proof API")
        return importlib.import_module(name).fingerprint_frame

    def frame(self, values=(1, 2), dtype="Int64"):
        return pd.DataFrame({"source_id": pd.Series([f"row:v2:{'a' * 64}:{i + 1}" for i in range(len(values))], dtype="string"),
                             "value": pd.Series(values, dtype=dtype)})

    def proof(self, frame=None, components=COMPONENTS):
        return self.api()(self.frame() if frame is None else frame, components=components)

    def rejected(self, frame, components=COMPONENTS, *, field=None):
        before = frame.copy(deep=True) if isinstance(frame, pd.DataFrame) else None
        with self.assertRaises(EngineError) as caught:
            self.proof(frame, components)
        self.assertIn(caught.exception.code, ("INVALID_ARGUMENT", "DATA_COLUMN_MISSING"))
        self.assertTrue(caught.exception.field)
        if field is not None:
            self.assertEqual(caught.exception.field, field)
        json.dumps(caught.exception.as_dict(), allow_nan=False)
        if before is not None:
            pd.testing.assert_frame_equal(frame, before)

    def test_hand_framed_content_hash_oracle(self):
        # 独立手写字节 oracle；不调用生产 framing、canonical JSON 或单元格编码。
        frame = self.frame([2**53 + 1, -(2**63)])
        frame["text"] = pd.Series(["中文\0尾部", ""], dtype="string")
        frame["flag"] = pd.Series([True, False], dtype="boolean")
        frame["number"] = pd.Series([0.0, -0.0], dtype="float64")
        columns = [{"name": "value", "dtype": "Int64"}, {"name": "text", "dtype": "string"},
                   {"name": "flag", "dtype": "boolean"}, {"name": "number", "dtype": "float64"}]
        encode = lambda value: json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")
        framed = lambda value: len(value).to_bytes(8, "big") + value
        header = {"schema": "killstata_frame_content", "version": 1, "rows": 2, "columns": columns}
        cells = [["int64", "9007199254740993"], ["int64", "-9223372036854775808"],
                 ["str", "中文\0尾部"], ["str", ""], ["bool", True], ["bool", False],
                 ["float64", "finite", "0000000000000000"], ["float64", "finite", "8000000000000000"]]
        expected = hashlib.sha256(b"KillStata.frame.content.v1\0" + framed(encode(header))
                                  + b"".join(framed(encode(cell)) for cell in cells)).hexdigest()
        actual = self.proof(frame)
        self.assertEqual(actual["contentHash"], expected)
        self.assertEqual(actual["columns"], [{"name": "source_id", "dtype": "string"}, *columns])

    def test_exact_contract_lineage_and_complete_frame_remain_unchanged(self):
        frame = self.frame()
        frame.index = pd.Index([9, 9], name="unused")
        frame.attrs = {"read_receipt": {"private": [1, 2]}, "managed": True}
        before = frame.copy(deep=True)
        attrs = deepcopy(frame.attrs)
        components = deepcopy(COMPONENTS)
        expected_lineage = fingerprint_lineage(frame, components=components)
        with patch("builtins.open", side_effect=AssertionError("pure API IO")):
            actual = self.proof(frame, components)
        self.assertEqual(set(actual), {"schema", "version", "rows", "columns", "contentHash", "lineage"})
        self.assertEqual((actual["schema"], actual["version"], actual["rows"]), ("killstata_frame_proof", 1, 2))
        self.assertEqual(actual["lineage"], expected_lineage)
        self.assertEqual(actual, json.loads(json.dumps(actual, allow_nan=False)))
        pd.testing.assert_frame_equal(frame, before)
        self.assertEqual(frame.attrs, attrs)
        self.assertEqual(components, COMPONENTS)
        frame.index = [100, -8]; frame.attrs = {"different": True}
        self.assertEqual(self.proof(frame), actual)

    def test_same_n_same_ids_changed_value_changes_only_content(self):
        before = self.proof()
        frame = self.frame(); frame.loc[1, "value"] = 3
        after = self.proof(frame)
        self.assertEqual(before["rows"], after["rows"])
        self.assertEqual(before["lineage"], after["lineage"])
        self.assertNotEqual(before["contentHash"], after["contentHash"])

    def test_identity_values_and_schema_are_separate_from_content(self):
        original = self.proof()
        frame = self.frame(); frame["source_id"] = pd.Series([f"row:v2:{'a' * 64}:8", f"row:v2:{'a' * 64}:9"], dtype=object)
        changed = self.proof(frame)
        self.assertEqual(changed["contentHash"], original["contentHash"])
        self.assertNotEqual(changed["lineage"], original["lineage"])
        self.assertNotEqual(changed["columns"], original["columns"])
        frame = self.frame()[["value", "source_id"]]
        self.assertEqual(self.proof(frame)["contentHash"], original["contentHash"])
        self.assertNotEqual(self.proof(frame)["columns"], original["columns"])

    def test_nonidentity_schema_and_physical_order_change_content(self):
        frame = self.frame(); frame["extra"] = pd.Series([3, 4], dtype="Int64")
        original = self.proof(frame)["contentHash"]
        variants = [frame.iloc[::-1], frame[["source_id", "extra", "value"]],
                    frame.astype({"value": "int64"}), frame.rename(columns={"value": "renamed"}),
                    frame.iloc[:1], frame.drop(columns="extra")]
        for variant in variants:
            self.assertNotEqual(self.proof(variant)["contentHash"], original)

    def test_long_text_tail_utf8_and_framing_boundaries_are_not_truncated(self):
        hashes = [self.proof(self.frame(values, "object"))["contentHash"] for values in
                  [("文" * 20000 + "A", "b"), ("文" * 20000 + "B", "b"),
                   ("ab", "c"), ("a", "bc"), ("None", "nan"), (None, np.nan)]]
        self.assertEqual(len(set(hashes)), len(hashes))

    def test_adjacent_large_signed64_integers_never_round_through_float(self):
        first = self.frame([2**53, 2**63 - 1]); first["float"] = [0.5, 1.5]
        second = first.copy(); second.loc[0, "value"] = 2**53 + 1
        self.assertNotEqual(self.proof(first)["contentHash"], self.proof(second)["contentHash"])
        for dtype in ("int64", "Int64", "object"):
            self.proof(self.frame([-(2**63), 2**63 - 1], dtype))
        for value in (-(2**63) - 1, 2**63):
            self.rejected(self.frame([value], "object"), field="frame.value[position=0]")

    def test_object_types_missing_and_nonfinite_float_bits_are_explicit(self):
        nan1 = struct.unpack(">d", bytes.fromhex("7ff8000000000001"))[0]
        nan2 = struct.unpack(">d", bytes.fromhex("7ff8000000000002"))[0]
        values = [None, pd.NA, pd.NaT, 0, False, "0", 0.0, -0.0, float("inf"), float("-inf"), nan1, nan2]
        hashes = [self.proof(self.frame([value], "object"))["contentHash"] for value in values]
        self.assertEqual(len(set(hashes)), len(values))
        for value, equivalent in ((np.int64(3), 3), (np.bool_(True), True), (np.float64(2.5), 2.5)):
            self.assertEqual(self.proof(self.frame([value], "object"))["contentHash"],
                             self.proof(self.frame([equivalent], "object"))["contentHash"])

    def test_nullable_reader_types_and_datetime_units_are_supported(self):
        for values, dtype in (([1, pd.NA], "Int64"), ([1.5, pd.NA], "Float64"),
                              ([True, pd.NA], "boolean"), (["x", pd.NA], "string"),
                              (["x", np.nan], "str"), ([True, False], "bool")):
            self.proof(self.frame(values, dtype))
        for unit in ("s", "ms", "us", "ns"):
            values = pd.Series([pd.Timestamp("2026-11-14T01:02:03.123456789"), pd.NaT], dtype=f"datetime64[{unit}]")
            frame = self.frame(); frame["value"] = values
            self.proof(frame)

    def test_dates_full_precision_timezone_and_fold_change_content(self):
        groups = [
            [pd.Timestamp("2026-11-14T01:02:03.123456788"), pd.Timestamp("2026-11-14T01:02:03.123456789")],
            [datetime(2026, 11, 14, 1, 2, 3, 123456), datetime(2026, 11, 14, 1, 2, 3, 123457)],
            [date(2026, 11, 14), datetime(2026, 11, 14)],
            [time(1, 2, 3, 123456), time(1, 2, 3, 123457)],
            [pd.Timestamp("2026-11-14T01:00:00Z"), pd.Timestamp("2026-11-14T02:00:00+01:00")],
            [datetime(2026, 11, 1, 1, tzinfo=ZoneInfo("America/Los_Angeles"), fold=0),
             datetime(2026, 11, 1, 1, tzinfo=ZoneInfo("America/Los_Angeles"), fold=1)],
            [time(1, tzinfo=timezone.utc), time(1, tzinfo=timezone(timedelta(hours=1)))],
        ]
        for values in groups:
            with self.subTest(values=values):
                self.assertNotEqual(self.proof(self.frame([values[0]], "object"))["contentHash"],
                                    self.proof(self.frame([values[1]], "object"))["contentHash"])
        frame = self.frame(); frame["value"] = pd.Series([pd.Timestamp("2026-11-14T01:02:03.123456788Z"), pd.NaT])
        before = self.proof(frame)
        frame.loc[0, "value"] = pd.Timestamp("2026-11-14T01:02:03.123456789Z")
        self.assertNotEqual(self.proof(frame)["contentHash"], before["contentHash"])
        frame["value"] = frame["value"].dt.tz_convert("Europe/Paris")
        self.assertNotEqual(self.proof(frame)["contentHash"], before["contentHash"])

    def test_unsupported_dtype_and_unknown_objects_are_rejected_without_str(self):
        class Unknown:
            def __str__(self):
                raise AssertionError("unknown object was stringified")
        for value in ({"key": 1}, [1], (1,), b"text", Decimal("1.2"), 1j, np.uint64(1),
                      np.float32(1.5), np.datetime64("2026-11-14"), Unknown(), "\ud800"):
            with self.subTest(kind=type(value).__name__):
                self.rejected(self.frame([value], "object"), field="frame.value[position=0]")
        for dtype in ("float32", "int32", "UInt64", "category", "complex128", "timedelta64[ns]"):
            with self.subTest(dtype=dtype):
                self.rejected(self.frame([1, 2], dtype), field="frame.value.dtype")

    def test_bad_frame_columns_and_lineage_reject_even_without_rows(self):
        for frame in ([], pd.DataFrame([[1, 2]], columns=["source_id", "source_id"]),
                      pd.DataFrame([[1]], columns=pd.MultiIndex.from_tuples([("source_id", "id")]))):
            self.rejected(frame, field="frame")
        for column in (1, ("a", "b"), "\ud800"):
            frame = self.frame(); frame.columns = pd.Index(["source_id", column], dtype=object, tupleize_cols=False)
            self.rejected(frame)
        for components in ([], None, [COMPONENTS[0], COMPONENTS[0]], [("absent", "A", "a" * 64)]):
            self.rejected(self.frame().iloc[:0], components)
        for value in (None, pd.NA, "wrong", f"row:v2:{'b' * 64}:1"):
            frame = self.frame(); frame.loc[0, "source_id"] = value
            self.rejected(frame)
        self.rejected(pd.concat([self.frame(), self.frame().iloc[[0]]]))

    def test_empty_and_identity_only_frames_keep_a_complete_proof(self):
        empty = self.proof(self.frame().iloc[:0])
        self.assertEqual(empty["rows"], 0)
        self.assertEqual(empty["lineage"]["row_ids"], [])
        self.assertNotEqual(empty["contentHash"], self.proof()["contentHash"])
        frame = self.frame().drop(columns="value")
        self.assertEqual(self.proof(frame)["rows"], 2)


if __name__ == "__main__":
    unittest.main()
