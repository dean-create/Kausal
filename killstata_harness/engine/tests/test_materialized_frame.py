"""物化前缀的机械封包边界；不拟合，不授来源认证或执行权限。"""
from copy import deepcopy
from datetime import date, datetime, time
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

from killstata_econometrics_engine.data_changes import _cell, fingerprint_frame
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research_identity import _canonical_json, make_read_identity


def digest(raw): return hashlib.sha256(raw).hexdigest()
def file_bytes(value): return _canonical_json(value) + b"\n"


def fixture(values=None, dtype="object"):
    count = 3 if values is None else len(values)
    identity = make_read_identity("a" * 64, {"format": "csv"}, range(1, count + 1))
    frame = pd.DataFrame({"row_id": pd.Series(identity["row_ids"], dtype="string")})
    components = [("row_id", "table", identity["namespace"])]
    if values is not None:
        frame["value"] = pd.Series(values, dtype=dtype)
    else:
        frame["nullable_int"] = pd.Series([2**53 + 1, pd.NA, 2**63 - 1], dtype="Int64")
        frame["signed_int"] = pd.Series([-(2**63), 2**63 - 1, 0], dtype="int64")
        frame["nullable_float"] = pd.Series([-0.0, pd.NA, 1.5], dtype="Float64")
        frame["nullable_bool"] = pd.Series([True, pd.NA, False], dtype="boolean")
        frame["bool"] = pd.Series([True, False, True], dtype="bool")
        frame["text"] = pd.Series(["001", pd.NA, "完整尾部"], dtype="string")
        frame["when"] = pd.Series(pd.date_range("2026-11-01T00:00:00", periods=3,
                                              freq="h", tz=ZoneInfo("America/Los_Angeles")))
    return frame, components


class MaterializedFrameTests(unittest.TestCase):
    def api(self):
        name = "killstata_econometrics_engine.materialized_frame"
        self.assertIsNotNone(importlib.util.find_spec(name), "materialized frame codec missing")
        return importlib.import_module(name)

    def read(self, raw, proof):
        return self.api().read_materialized_frame(raw, expected_sha256=digest(raw), expected_proof=proof)

    def test_complete_roundtrip_preserves_all_columns_types_bits_and_inputs(self):
        frame, components = fixture(); before = frame.copy(deep=True)
        frame.attrs = {"nonsemantic": {"kept": True}}; original_components = deepcopy(components)
        api = self.api(); raw = api.freeze_materialized_frame(frame, components)
        proof = fingerprint_frame(frame, components=components)
        decoded, actual_components = self.read(raw, proof)
        pd.testing.assert_frame_equal(decoded, before, check_exact=True)
        self.assertEqual(actual_components, components)
        self.assertEqual(decoded.attrs, {})
        self.assertEqual(decoded.nullable_int.iloc[0], 2**53 + 1)
        self.assertEqual(struct.pack(">d", float(decoded.nullable_float.iloc[0])), struct.pack(">d", -0.0))
        self.assertEqual(decoded.text.iloc[0], "001")
        self.assertEqual(json.loads(raw)["proof"], proof)
        self.assertEqual(api.freeze_materialized_frame(frame, tuple(components)), raw)
        frame.attrs = {"ignored": "different"}
        self.assertEqual(api.freeze_materialized_frame(frame, components), raw)
        pd.testing.assert_frame_equal(frame, before, check_exact=True)
        self.assertEqual(components, original_components)

    def test_object_cells_and_datetime_units_reuse_the_strict_roundtrip(self):
        nan1 = struct.unpack(">d", bytes.fromhex("7ff8000000000001"))[0]
        nan2 = struct.unpack(">d", bytes.fromhex("7ff8000000000002"))[0]
        values = [None, pd.NA, pd.NaT, False, 2**53 + 1, "001", -0.0, 0.0, nan1, nan2,
                  np.inf, -np.inf, date(2026, 11, 1), time(1, 2, 3, 4),
                  datetime(2026, 11, 1, 1, tzinfo=ZoneInfo("America/Los_Angeles"), fold=1),
                  pd.Timestamp("2026-11-15T01:02:03.123456789+08:00")]
        frame, components = fixture(values); api = self.api()
        decoded, _ = self.read(api.freeze_materialized_frame(frame, components), fingerprint_frame(frame, components=components))
        self.assertEqual([_cell(v, "expected") for v in values], [_cell(v, "actual") for v in decoded.value])
        for dtype, values in (("str", ["001", np.nan]), ("float64", [-0.0, nan1]),
                              ("datetime64[ns, UTC+08:00]", [pd.Timestamp("2026-11-01T01:02:03+08:00"), pd.NaT]),
                              *[(f"datetime64[{unit}]", [pd.Timestamp("2026-11-15T01:02:03.123456789"), pd.NaT]) for unit in ("s", "ms", "us", "ns")]):
            with self.subTest(dtype=dtype):
                frame, components = fixture(values, dtype)
                decoded, _ = self.read(api.freeze_materialized_frame(frame, components), fingerprint_frame(frame, components=components))
                pd.testing.assert_frame_equal(decoded, frame, check_exact=True)

    def test_empty_identity_only_and_nullable_multisource_frames_roundtrip(self):
        frame, components = fixture(); other = make_read_identity("b" * 64, {"format": "csv"}, [4, 5])
        frame["other_id"] = pd.Series([pd.NA, *other["row_ids"]], dtype="string")
        frame.loc[1, "row_id"] = pd.NA
        components.append(("other_id", "other", other["namespace"]))
        for candidate in (frame, frame.iloc[:0], frame[["row_id", "other_id"]]):
            with self.subTest(rows=len(candidate), columns=len(candidate.columns)):
                raw = self.api().freeze_materialized_frame(candidate, components)
                decoded, actual_components = self.read(raw, fingerprint_frame(candidate, components=components))
                pd.testing.assert_frame_equal(decoded, candidate, check_exact=True)
                self.assertEqual(actual_components, components)

    def test_changed_values_dtypes_source_rows_and_order_do_not_reuse_old_proof(self):
        frame, components = fixture(); api = self.api()
        raw = api.freeze_materialized_frame(frame, components); proof = fingerprint_frame(frame, components=components)
        base = json.loads(raw)
        for kind in ("value", "dtype", "source_row", "row_order", "column_order"):
            packet = deepcopy(base)
            if kind == "value": packet["columns"][2]["values"][0] = ["int64", "99"]
            elif kind == "dtype": packet["columns"][2]["dtype"] = "object"
            elif kind == "source_row": packet["columns"][0]["values"][0][1] = f"row:v2:{components[0][2]}:999"
            elif kind == "row_order":
                for column in packet["columns"]: column["values"].reverse()
            else: packet["columns"].reverse()
            with self.subTest(kind=kind), self.assertRaises(EngineError): self.read(file_bytes(packet), proof)
        changed = frame.copy(); changed.loc[0, "signed_int"] = 99
        changed_raw = api.freeze_materialized_frame(changed, components)
        with patch.object(api, "_decode_frame", side_effect=AssertionError("wrong expected proof decoded")), self.assertRaises(EngineError):
            self.read(changed_raw, proof)
        with patch.object(api, "_json", side_effect=AssertionError("wrong expected SHA parsed")), self.assertRaises(EngineError):
            api.read_materialized_frame(raw, expected_sha256="f" * 64, expected_proof=proof)
        for expected in (None, [], {**proof, "rows": True}, {**proof, "extra": True}):
            with self.subTest(expected=expected), self.assertRaises(EngineError): self.read(raw, expected)

    def test_unknown_fields_and_malformed_schema_components_and_proofs_are_rejected(self):
        frame, components = fixture(); base = json.loads(self.api().freeze_materialized_frame(frame, components))
        for kind in ("extra", "schema", "version", "rows_bool", "rows_negative", "column_extra", "duplicate_column",
                     "missing_values", "component_empty", "component_shape", "component_duplicate", "component_missing",
                     "component_namespace", "proof_extra", "lineage_extra", "lineage_count", "lineage_row"):
            packet = deepcopy(base)
            if kind == "extra": packet["passed"] = True
            elif kind == "schema": packet["schema"] = "other"
            elif kind == "version": packet["version"] = True
            elif kind == "rows_bool": packet["rows"] = True
            elif kind == "rows_negative": packet["rows"] = -1
            elif kind == "column_extra": packet["columns"][0]["passed"] = True
            elif kind == "duplicate_column": packet["columns"].append(deepcopy(packet["columns"][0]))
            elif kind == "missing_values": packet["columns"][0]["values"] = []
            elif kind == "component_empty": packet["components"] = []
            elif kind == "component_shape": packet["components"][0].append("extra")
            elif kind == "component_duplicate": packet["components"].append(deepcopy(packet["components"][0]))
            elif kind == "component_missing": packet["components"][0][0] = "absent"
            elif kind == "component_namespace": packet["components"][0][2] = "not-a-sha"
            elif kind == "proof_extra": packet["proof"]["passed"] = True
            elif kind == "lineage_extra": packet["proof"]["lineage"]["passed"] = True
            elif kind == "lineage_count": packet["proof"]["lineage"]["physical_count"] = True
            else: packet["proof"]["lineage"]["row_ids"][0] = "lineage:v1:" + "f" * 64
            with self.subTest(kind=kind), self.assertRaises(EngineError): self.read(file_bytes(packet), packet["proof"])

    def test_unsafe_dtype_and_invalid_cells_are_rejected_without_coercion(self):
        frame, components = fixture(); base = json.loads(self.api().freeze_materialized_frame(frame, components))
        for dtype in ("pickle", "object[arbitrary]", "datetime64[ns, /etc/passwd]", "datetime64[ns, ../other]", "float32"):
            packet = deepcopy(base); packet["columns"][2]["dtype"] = dtype; packet["proof"]["columns"][2]["dtype"] = dtype
            with self.subTest(dtype=dtype), patch("pandas.Series", side_effect=AssertionError("unsafe dtype reached pandas")), self.assertRaises(EngineError):
                self.read(file_bytes(packet), packet["proof"])
        for cell in (["pickle", "payload"], ["int64", "01"], ["int64", str(2**63)], ["bool", 1],
                     ["float64", "finite", "7ff0000000000000"], ["float64", "nan", "0"],
                     ["Timestamp", "2026-11-15", "../other", 0], ["str", "\ud800"]):
            packet = deepcopy(base); packet["columns"][2]["values"][0] = cell
            raw = (json.dumps(packet, ensure_ascii=True, allow_nan=False) + "\n").encode()
            with self.subTest(cell=cell), self.assertRaises(EngineError): self.read(raw, packet["proof"])

    def test_strict_json_rejects_duplicates_nonfinite_invalid_utf8_and_surrogates(self):
        frame, components = fixture(); proof = fingerprint_frame(frame, components=components)
        raw = self.api().freeze_materialized_frame(frame, components)
        for invalid in (b"\xff", b"{", b"[]", b'{"n":NaN}', b'{"n":Infinity}', b'{"n":1e999}',
                        b'{"n":"\\ud800"}', raw.replace(b'"schema":', b'"schema":"duplicate","schema":', 1)):
            with self.subTest(raw=invalid[:80]), self.assertRaises(EngineError): self.read(invalid, proof)

    def test_bounds_and_bad_row_counts_are_rejected_before_decode_allocation(self):
        frame, components = fixture(); api = self.api(); raw = api.freeze_materialized_frame(frame, components)
        base = json.loads(raw); proof = base["proof"]
        self.assertEqual(api.MAX_FRAME_BYTES, 64 * 1024 * 1024); self.assertEqual(api.MAX_FRAME_COLUMNS, 512)
        for invalid in (b" " * (api.MAX_FRAME_BYTES + 1), bytearray(raw), raw.decode(), None):
            with self.subTest(kind=type(invalid).__name__), patch.object(api, "_json", side_effect=AssertionError("invalid bytes parsed")), self.assertRaises(EngineError):
                api.read_materialized_frame(invalid, expected_sha256=digest(raw), expected_proof=proof)
        for count in (2**53 - 1, 4, 3.0, True):
            packet = deepcopy(base); packet["rows"] = count; packet["proof"]["rows"] = count
            with self.subTest(count=count), patch.object(api, "_decode_frame", side_effect=AssertionError("invalid count allocated")), self.assertRaises(EngineError):
                self.read(file_bytes(packet), packet["proof"])
        packet = deepcopy(base); packet["columns"] = packet["columns"] * 65
        with patch.object(api, "_decode_frame", side_effect=AssertionError("oversize columns allocated")), self.assertRaises(EngineError):
            self.read(file_bytes(packet), proof)
        wide = pd.DataFrame({"row_id": frame.row_id.iloc[:1], **{f"c{i}": [1] for i in range(512)}})
        with self.assertRaises(EngineError): api.freeze_materialized_frame(wide, components)
        with patch.object(api, "MAX_FRAME_BYTES", len(raw) - 1), self.assertRaises(EngineError): api.freeze_materialized_frame(frame, components)

    def test_meaningful_indices_unsupported_dtypes_and_bad_inputs_are_not_silently_dropped(self):
        frame, components = fixture(); api = self.api()
        for index in (pd.RangeIndex(1, 4), pd.RangeIndex(0, 6, 2), pd.Index([0, 1, 2]),
                      pd.RangeIndex(3, name="observations"), pd.MultiIndex.from_tuples([(0, 1), (1, 2), (2, 3)])):
            candidate = frame.copy(); candidate.index = index
            with self.subTest(index=type(index).__name__), self.assertRaises(EngineError): api.freeze_materialized_frame(candidate, components)
        for dtype in ("float32", "category", "UInt64"):
            candidate, declared = fixture([1, 2], dtype)
            with self.subTest(dtype=dtype), self.assertRaises(EngineError): api.freeze_materialized_frame(candidate, declared)
        for candidate, declared in (([], components), (frame, []), (frame, [("absent", "table", "a" * 64)]),
                                    fixture([{"key": 1}], "object")):
            with self.subTest(kind=type(candidate).__name__), self.assertRaises(EngineError): api.freeze_materialized_frame(candidate, declared)

    def test_codec_does_not_open_files_or_fit(self):
        frame, components = fixture(); api = self.api(); proof = fingerprint_frame(frame, components=components)
        with patch("builtins.open", side_effect=AssertionError("pure packet opened a file")), patch("killstata_econometrics_engine.managed_fit.fit_managed_feols", side_effect=AssertionError("packet fitted")):
            raw = api.freeze_materialized_frame(frame, components)
            self.read(raw, proof)


if __name__ == "__main__": unittest.main()
