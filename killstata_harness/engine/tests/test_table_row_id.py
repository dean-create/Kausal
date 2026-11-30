"""显式行ID绑定稳定原件解析；缓存及attrs不授来源认证。"""
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import pandas as pd
from openpyxl import Workbook

from killstata_econometrics_engine import research_identity as identity, tables
from killstata_econometrics_engine.errors import EngineError


class TableRowIdentityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name); self.inputs = self.root / "inputs"; self.inputs.mkdir()
        self.outputs = self.root / "outputs"; self.outputs.mkdir()
        previous = Path.cwd(); os.chdir(self.outputs); self.addCleanup(os.chdir, previous)
        self.source = self.inputs / "rows.csv"; self.source.write_text("x\n1\n\n2\n")

    def read(self, source=None, **options):
        return tables.read_table(self.source if source is None else source, verbose=False, **options)

    def cache_bytes(self):
        directory = Path.cwd() / ".ks-cache"
        return {p: p.read_bytes() for p in directory.iterdir()} if directory.exists() else {}

    def assert_identity(self, frame, positions, column="_rid"):
        receipt = frame.attrs["read_receipt"]
        self.assertEqual(receipt["sourcePositions"], positions)
        expected = identity.make_read_identity(receipt["sha256"], receipt["effectiveReadSpec"], positions)
        canonical = json.dumps(receipt["effectiveReadSpec"], sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
        read_sha = hashlib.sha256(b"KillStata.read-spec.v1\0" + len(canonical).to_bytes(8, "big") + canonical).hexdigest()
        namespace = hashlib.sha256(b"KillStata.read-namespace.v1\0" + bytes.fromhex(receipt["sha256"]) + bytes.fromhex(read_sha)).hexdigest()
        self.assertEqual(expected["namespace"], namespace)
        self.assertEqual(frame[column].tolist(), [f"row:v2:{namespace}:{p}" for p in positions])
        self.assertEqual(frame[column].tolist(), expected["row_ids"])
        self.assertEqual(frame[column].dtype, pd.StringDtype())
        self.assertEqual(frame.columns[-1], column)
        self.assertEqual(receipt["rowIdentity"], {"version": 2, "column": column, "namespace": namespace,
            "readSha256": read_sha, "evidence": "declared"})
        self.assertFalse(receipt["fromCache"])
        self.assertEqual(receipt["rows"], len(frame)); self.assertEqual(receipt["cols"], len(frame.columns) - 1)
        self.assertNotIn(column, receipt["columns"]); self.assertNotIn(column, receipt["labels"])

    def test_default_and_explicit_none_keep_cold_hot_metadata_and_never_call_helper(self):
        with patch.object(identity, "make_read_identity", side_effect=AssertionError("default identity call")) as make:
            cold = self.read(); before = self.cache_bytes(); hot = self.read(row_id_column=None)
            fresh = self.read(cache=False, row_id_column=None)
        make.assert_not_called(); self.assertEqual(self.cache_bytes(), before)
        self.assertFalse(cold.attrs["read_receipt"]["fromCache"])
        self.assertTrue(hot.attrs["read_receipt"]["fromCache"])
        for frame in (cold, hot, fresh):
            self.assertEqual(list(frame.columns), ["x"])
            self.assertNotIn("rowIdentity", frame.attrs["read_receipt"])
            receipt = dict(frame.attrs["read_receipt"]); receipt["fromCache"] = False
            self.assertEqual(receipt, cold.attrs["read_receipt"])
            pd.testing.assert_frame_equal(frame, cold)

    def test_invalid_names_reject_before_any_input_or_file_io(self):
        invalid = (True, False, 0, 1.0, b"id", [], {}, "", " ", "x\x00y", "x\ny", "\ud800", "你" * 86, "a" * 257)
        for name in invalid:
            with self.subTest(name=repr(name)):
                with ExitStack() as stack:
                    spies = [stack.enter_context(patch.object(tables, target, side_effect=AssertionError(target)))
                             for target in ("_resolve", "stable_source_copy", "_sha256", "_load")]
                    spies.append(stack.enter_context(patch("builtins.open", side_effect=AssertionError("open"))))
                    with self.assertRaises(EngineError) as caught: self.read(row_id_column=name)
                self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(caught.exception.field, "row_id_column")
                for spy in spies: spy.assert_not_called()

    def test_existing_column_conflicts_reject_even_for_empty_table(self):
        for content in ("_rid,x\n1,2\n", "_rid,x\n"):
            with self.subTest(content=content):
                self.source.write_text(content); raw = self.source.read_bytes(); snapshots = []
                load = tables._load
                def record(path, **options): snapshots.append(Path(path)); return load(path, **options)
                with patch.object(tables, "_load", side_effect=record):
                    with patch.object(identity, "make_read_identity", wraps=identity.make_read_identity) as make:
                        with self.assertRaises(EngineError) as caught: self.read(row_id_column="_rid")
                self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(caught.exception.field, "row_id_column"); make.assert_not_called()
                self.assertTrue(snapshots); self.assertTrue(all(not p.exists() for p in snapshots))
                self.assertEqual(self.source.read_bytes(), raw); self.assertEqual(self.cache_bytes(), {})

    def test_actual_csv_xml_xlsx_positions_match_manual_identity_oracle(self):
        csv = self.inputs / "records.csv"; csv.write_text('x,note\n1,"a\nb"\n\nNA,NA\n" "," "\n')
        xml = self.inputs / "sparse.xls"
        xml.write_text('''<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Sparse"><Table>
 <Row><Cell><Data ss:Type="String">x</Data></Cell></Row>
 <Row><Cell><Data ss:Type="Number">1</Data></Cell></Row>
 <Row ss:Index="5"><Cell><Data ss:Type="Number">2</Data></Cell></Row>
 </Table></Worksheet></Workbook>''')
        xlsx = self.inputs / "rows.xlsx"; wb = Workbook(); ws = wb.active
        ws.append(["x"]); ws.append([1]); ws.append([]); ws.append([2]); wb.save(xlsx)
        for source, positions, options in ((csv, [2, 4, 5], {}), (xml, [2, 5], {"header_rows": 1}),
                                            (xlsx, [2, 4], {"header_rows": 1})):
            original = source.read_bytes(); plain = self.read(source, cache=False, **options)
            for cache in (True, False):
                with self.subTest(source=source.name, cache=cache):
                    make = identity.make_read_identity
                    with patch.object(identity, "make_read_identity", wraps=make) as called:
                        frame = self.read(source, row_id_column="_rid", cache=cache, **options)
                    self.assertEqual(called.call_count, 1)
                    receipt = frame.attrs["read_receipt"]
                    self.assertEqual(called.call_args.args, (receipt["sha256"], receipt["effectiveReadSpec"], positions))
                    self.assert_identity(frame, positions)
                    pd.testing.assert_frame_equal(frame.drop(columns="_rid"), plain)
                    self.assertEqual(source.read_bytes(), original)
        self.assertFalse((self.outputs / ".ks-cache").exists())

    def test_empty_table_still_has_zero_row_nullable_identity_column(self):
        for content in ("x\n\n", ""):
            with self.subTest(content=content):
                self.source.write_text(content); frame = self.read(row_id_column="_rid")
                self.assertEqual(len(frame), 0); self.assert_identity(frame, [])
                self.assertEqual(list(frame.index), [])

    def test_alias_and_filename_do_not_enter_spec_or_namespace(self):
        other = self.inputs / "same-bytes.csv"; other.write_bytes(self.source.read_bytes())
        with patch.object(identity, "_text", wraps=identity._text) as checked:
            first = self.read(row_id_column="_rid")
        checked.assert_any_call("_rid", "row_id_column", 256)
        second = self.read(other, row_id_column=" 身份 ")
        self.assertEqual(first._rid.tolist(), second[" 身份 "].tolist())
        left, right = (frame.attrs["read_receipt"] for frame in (first, second))
        self.assertEqual(left["effectiveReadSpec"], right["effectiveReadSpec"])
        self.assertEqual(left["rowIdentity"]["namespace"], right["rowIdentity"]["namespace"])
        self.assertEqual(right["rowIdentity"]["column"], " 身份 ")
        self.assertNotIn("row_id_column", left["effectiveReadSpec"])

    def test_source_bytes_and_effective_reading_changes_change_namespace(self):
        first = self.read(row_id_column="_rid")
        text = self.read(row_id_column="_rid", text_columns=["x"])
        self.source.write_text("x\n3\n\n4\n"); changed = self.read(row_id_column="_rid")
        namespaces = [frame.attrs["read_receipt"]["rowIdentity"]["namespace"] for frame in (first, text, changed)]
        self.assertEqual(len(set(namespaces)), 3)

    def test_normal_and_poisoned_cache_are_neither_read_nor_written(self):
        self.read(); cache_json = next((self.outputs / ".ks-cache").glob("*.json"))
        parquet = cache_json.with_suffix(".parquet"); normal = self.cache_bytes()
        for state in ("normal", "poisoned", "missing-json", "missing-parquet"):
            with self.subTest(state=state):
                for file, raw in normal.items(): file.write_bytes(raw)
                if state == "poisoned":
                    envelope = json.loads(cache_json.read_text())
                    envelope["receipt"]["sourcePositions"] = [20, 40]
                    cache_json.write_text(json.dumps(envelope)); pd.DataFrame({"x": [99, 99]}).to_parquet(parquet, index=False)
                    hot = self.read(); self.assertTrue(hot.attrs["read_receipt"]["fromCache"])
                    self.assertEqual(hot.x.tolist(), [99, 99])
                if state == "missing-json": cache_json.rename(cache_json.with_suffix(".held-json"))
                if state == "missing-parquet": parquet.rename(parquet.with_suffix(".held-parquet"))
                before = self.cache_bytes(); source_bytes = self.source.read_bytes()
                for cache in (True, False):
                    cache_reads = []; read_text = Path.read_text
                    def read_metadata(path, *args, **kwargs):
                        if path.parent.name == ".ks-cache":
                            cache_reads.append(path)
                            raise AssertionError("read cache metadata")
                        return read_text(path, *args, **kwargs)
                    with patch.object(pd, "read_parquet", side_effect=AssertionError("read cache")) as read_cache:
                        with patch.object(pd.DataFrame, "to_parquet", side_effect=AssertionError("write cache")) as write_cache:
                            with patch.object(Path, "read_text", autospec=True, side_effect=read_metadata):
                                with patch.object(tables, "_load", wraps=tables._load) as load:
                                    frame = self.read(row_id_column="_rid", cache=cache)
                    self.assertEqual(load.call_count, 1); self.assertEqual(frame.x.tolist(), [1, 2])
                    self.assert_identity(frame, [2, 4])
                    for spy in (read_cache, write_cache): spy.assert_not_called()
                    self.assertEqual(cache_reads, [])
                    self.assertEqual(self.cache_bytes(), before); self.assertEqual(self.source.read_bytes(), source_bytes)
                after_default = self.read()
                self.assertEqual(list(after_default.columns), ["x"])
                self.assertNotIn("rowIdentity", after_default.attrs["read_receipt"])
        fresh = self.outputs / "fresh"; fresh.mkdir(); os.chdir(fresh)
        for cache in (True, False): self.assert_identity(self.read(row_id_column="_rid", cache=cache), [2, 4])
        self.assertFalse((fresh / ".ks-cache").exists())

    def test_parser_and_identity_failures_clean_stable_copy(self):
        original = self.source.read_bytes()
        for phase in ("parse", "identity"):
            with self.subTest(phase=phase):
                paths = []; load = tables._load; failure = OSError("synthetic " + phase)
                def record(path, **options):
                    paths.append(Path(path))
                    if phase == "parse": raise failure
                    return load(path, **options)
                with patch.object(tables, "_load", side_effect=record):
                    with patch.object(identity, "make_read_identity", side_effect=failure) if phase == "identity" else ExitStack():
                        with self.assertRaises(OSError) as caught: self.read(row_id_column="_rid")
                self.assertIs(caught.exception, failure); self.assertTrue(paths)
                self.assertTrue(all(path != self.source and not path.exists() for path in paths))
                self.assertEqual(self.source.read_bytes(), original); self.assertEqual(self.cache_bytes(), {})

    def test_mismatched_positions_reject_without_padding_or_truncating(self):
        read = tables._read_table_from_snapshot
        def mismatched(*args):
            frame = read(*args); frame.attrs["read_receipt"]["sourcePositions"] = [2]; return frame
        with patch.object(tables, "_read_table_from_snapshot", side_effect=mismatched):
            with self.assertRaises(EngineError) as caught: self.read(row_id_column="_rid")
        self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(caught.exception.field, "row_id_column")

    def test_identity_is_declared_and_does_not_hash_later_value_changes(self):
        frame = self.read(row_id_column="_rid"); before = frame._rid.tolist()
        frame["x"] += 100
        self.assertEqual(frame._rid.tolist(), before)
        self.assertEqual(frame.sort_values("x", ascending=False)._rid.tolist(), list(reversed(before)))
        receipt = frame.attrs["read_receipt"]
        self.assertEqual(receipt["rowIdentity"]["evidence"], "declared")
        self.assertTrue({"managed", "verified", "matched", "managed_execution"}.isdisjoint(receipt))


if __name__ == "__main__": unittest.main()
