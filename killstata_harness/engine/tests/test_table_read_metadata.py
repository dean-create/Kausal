"""有效读法、原坐标与声明性缓存；只用公开合成输入。"""
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import pandas as pd
from openpyxl import Workbook

from killstata_econometrics_engine import tables


RULES = {"rawCells": "typed-cells-v2", "names": "header-names-v1",
         "conversion": "table-conversion-v2", "emptyRows": "raw-empty-kind-only-v1"}


def read_hash(spec):
    raw = json.dumps(spec, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
    return hashlib.sha256(b"KillStata.read-spec.v1\0" + len(raw).to_bytes(8, "big") + raw).hexdigest()


class TableReadMetadataTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name); self.inputs = self.root / "inputs"; self.inputs.mkdir()
        self.outputs = self.root / "outputs"; self.outputs.mkdir()
        self.previous = Path.cwd(); os.chdir(self.outputs); self.addCleanup(os.chdir, self.previous)

    def read(self, source, **options):
        return tables.read_table(self.inputs / source, verbose=False, **options)

    def workbook(self, name="rows.xlsx"):
        wb = Workbook(); ws = wb.active; ws.title = "Data"
        ws.append(["code", "x"]); ws.append(["001", 1]); ws.append([]); ws.append(["002", 2])
        ws.append(["注：公开合成"]); wb.save(self.inputs / name)
        return name

    def metadata(self, frame):
        receipt = frame.attrs["read_receipt"]
        self.assertIn("effectiveReadSpec", receipt)
        self.assertIn("sourcePositions", receipt)
        return receipt["effectiveReadSpec"], receipt["sourcePositions"]

    def assert_spec(self, spec, **extra):
        expected = {"schema": "killstata_effective_read_spec", "version": 1, "format": "csv", "sheet": None,
                    "headerRows": 1, "nameRow": 1, "namesMode": "row", "footerRows": 0,
                    "textColumnIndexes": [], "naMarkers": sorted(set(tables.NA_MARKERS)),
                    "encoding": "utf-8-sig", "delimiter": ",", "sourcePositionBase": 1,
                    "sourcePositionUnit": "csv_record", "mergedHeaderAvailable": True,
                    "rules": RULES, "versions": tables._versions(), "pythonVersion": sys.version.split()[0]}
        self.assertEqual(spec, {**expected, **extra})

    def test_xlsx_coordinates_precede_empty_filter_and_exclude_footer(self):
        name = self.workbook(); original = (self.inputs / name).read_bytes()
        frame = self.read(name, header_rows=1, footer_rows=1, cache=False)
        spec, positions = self.metadata(frame)
        self.assertEqual(positions, [2, 4]); self.assertEqual(frame.x.tolist(), [1, 2])
        self.assertEqual(list(frame.columns), ["code", "x"]); self.assertEqual(list(frame.index), [0, 1])
        self.assertEqual(frame.dtypes.astype(str).tolist(), ["string", "Int64"])
        self.assert_spec(spec, format="xlsx", sheet="Data", footerRows=1, encoding=None, delimiter=None,
                         sourcePositionUnit="excel_row")
        self.assertEqual((self.inputs / name).read_bytes(), original)

    def test_csv_positions_count_records_not_quoted_newlines_and_keep_na_rows(self):
        (self.inputs / "records.csv").write_text('id,note\n1,"a\nb"\n\nNA,NA\n" "," "\n')
        frame = self.read("records.csv", cache=False); spec, positions = self.metadata(frame)
        self.assertEqual(positions, [2, 4, 5]); self.assertEqual(frame.note.iloc[0], "a\nb")
        self.assertTrue(frame.iloc[1:].isna().all().all()); self.assertEqual(len(frame), 3)
        self.assert_spec(spec)

    def test_spreadsheetml_sparse_rows_keep_original_coordinates(self):
        xml = '''<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Sparse"><Table>
 <Row><Cell><Data ss:Type="String">x</Data></Cell></Row>
 <Row><Cell><Data ss:Type="Number">1</Data></Cell></Row>
 <Row ss:Index="4"><Cell><Data ss:Type="Number">2</Data></Cell></Row>
 <Row><Cell><Data ss:Type="String">注：公开</Data></Cell></Row>
 </Table></Worksheet></Workbook>'''
        (self.inputs / "sparse.xls").write_text(xml)
        frame = self.read("sparse.xls", header_rows=1, footer_rows=1, cache=False)
        spec, positions = self.metadata(frame)
        self.assertEqual(positions, [2, 4]); self.assertEqual(frame.x.tolist(), [1, 2])
        self.assertEqual(spec["format"], "spreadsheetml"); self.assertEqual(spec["sheet"], "Sparse")

    def test_xls_loader_contract_with_stub_keeps_empty_row_positions(self):
        # 只验证现xlrd API契约，不宣称真实XLS字节解析已验。
        cells = [SimpleNamespace(ctype=t, value=v) for t, v in ((6, "x"), (2, 1), (0, ""), (2, 2))]
        sheet = SimpleNamespace(name="Data", nrows=4, ncols=1, visibility=0, merged_cells=[],
                                cell=lambda i, j: cells[i])
        module = SimpleNamespace(XL_CELL_EMPTY=0, XL_CELL_BLANK=1, XL_CELL_NUMBER=2,
                                 XL_CELL_DATE=3, XL_CELL_BOOLEAN=4, XL_CELL_ERROR=5,
                                 open_workbook=lambda *a, **k: SimpleNamespace(sheets=lambda: [sheet]))
        (self.inputs / "stub.xls").write_bytes(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")
        with patch.dict(sys.modules, {"xlrd": module}):
            frame = self.read("stub.xls", header_rows=1, cache=False)
        spec, positions = self.metadata(frame)
        self.assertEqual(positions, [2, 4]); self.assertEqual(frame.x.tolist(), [1, 2])
        self.assertEqual(spec["format"], "xls"); self.assertEqual(spec["sourcePositionUnit"], "excel_row")

    def test_header_zero_and_empty_output_have_explicit_metadata(self):
        (self.inputs / "zero.csv").write_text("1,2\n3,4\n")
        frame = self.read("zero.csv", header_rows=0, cache=False)
        spec, positions = self.metadata(frame)
        self.assertEqual(positions, [1, 2]); self.assert_spec(spec, headerRows=0, nameRow=None, namesMode=None)
        (self.inputs / "empty.csv").write_text("x\n\n")
        empty = self.read("empty.csv", cache=False)
        self.assertEqual(self.metadata(empty)[1], []); self.assertEqual(len(empty), 0)

    def test_equivalent_effective_selections_and_na_iterables_have_same_hash(self):
        name = self.workbook()
        first = self.read(name, header_rows=1, footer_rows=1, text_columns=["code"], cache=False)
        spec, positions = self.metadata(first)
        metadata = self.inputs / ".ks-meta"; metadata.mkdir()
        (metadata / (name + ".read.json")).write_text(json.dumps({"sheet": "Data", "headerRows": 1,
            "footerRows": 1, "textColumnIndexes": [0, 0]}))
        second = self.read(name, sheet="Data", cache=False)
        self.assertEqual(self.metadata(second), (spec, positions))
        self.assertEqual(spec["textColumnIndexes"], [0])
        (self.inputs / "marks.csv").write_text("x\nNA\n—\n1\n")
        specs = [self.metadata(self.read("marks.csv", na_markers=value, cache=False))[0]
                 for value in (["—", "NA", "NA"], {"NA", "—"}, (x for x in ("NA", "—")))]
        self.assertEqual(specs[0], specs[1]); self.assertEqual(read_hash(specs[0]), read_hash(specs[2]))
        changed = self.metadata(self.read("marks.csv", na_markers=[], cache=False))[0]
        self.assertNotEqual(read_hash(specs[0]), read_hash(changed))

    def test_actual_codec_and_delimiter_change_effective_hash(self):
        specs = []
        for name, raw, encoding, delimiter in (
            ("utf.csv", "id,地区\n1,北京\n2,上海\n".encode(), "utf-8-sig", ","),
            ("gb.csv", "id,地区\n1,北京\n2,上海\n".encode("gb18030"), "gb18030", ","),
            ("semi.csv", "id;地区\n1;北京\n2;上海\n".encode(), "utf-8-sig", ";"),
            ("latin.csv", b"id,name\n1,\xff\n", "latin-1", ","),
            ("tab.tsv", b"id\tx\n1\t2\n", "utf-8-sig", "\t")):
            (self.inputs / name).write_bytes(raw)
            spec, _ = self.metadata(self.read(name, cache=False))
            self.assertEqual(spec["encoding"], encoding); self.assertEqual(spec["delimiter"], delimiter)
            specs.append(spec)
        self.assertNotEqual(read_hash(specs[0]), read_hash(specs[1]))
        self.assertNotEqual(read_hash(specs[0]), read_hash(specs[2]))

    def cached(self):
        source = self.inputs / "cache.csv"; source.write_text("x\n1\n\n2\n")
        cold = self.read(source.name)
        files = list((self.outputs / ".ks-cache").glob("*.json")); self.assertEqual(len(files), 1)
        return source, cold, files[0], files[0].with_suffix(".parquet")

    def test_cold_hot_no_cache_share_metadata_and_capture_versions_once(self):
        source, cold, cache_json, _ = self.cached()
        self.assertEqual(json.loads(cache_json.read_text())["cacheSchema"], 4)
        with patch.object(tables, "_versions", wraps=tables._versions) as versions:
            with patch.object(tables, "_load", wraps=tables._load) as load:
                hot = self.read(source.name)
        self.assertEqual(versions.call_count, 1); load.assert_not_called()
        self.assertTrue(hot.attrs["read_receipt"]["fromCache"])
        with patch.object(tables, "_versions", wraps=tables._versions) as versions:
            fresh = self.read(source.name, cache=False)
        self.assertEqual(versions.call_count, 1)
        self.assertEqual(self.metadata(cold), self.metadata(hot)); self.assertEqual(self.metadata(hot), self.metadata(fresh))
        pd.testing.assert_frame_equal(cold, hot); pd.testing.assert_frame_equal(hot, fresh)
        self.assertNotIn("pythonVersion", hot.attrs["read_receipt"]["versions"])

    def test_bad_schema_four_metadata_reparses_and_preserves_both_files(self):
        source, cold, cache_json, parquet = self.cached(); original_source = source.read_bytes()
        original = json.loads(cache_json.read_text())
        self.assertEqual(original.get("cacheSchema"), 4)
        changes = [lambda e: e["receipt"].pop("effectiveReadSpec"), lambda e: e["receipt"].pop("sourcePositions")]
        for bad in ([True, 4], [2, 2], [4, 2], [2.0, 4], ["2", 4], [0, 4], [2], [2, 2**63]):
            changes.append(lambda e, bad=bad: e["receipt"].update(sourcePositions=bad))
        for field, bad in (("encoding", "utf-8"), ("delimiter", "xx"), ("sheet", "temporary.csv"),
                           ("rules", {}), ("versions", {}), ("pythonVersion", "0"),
                           ("nameRow", True), ("sourcePositionBase", True), ("textColumnIndexes", [True])):
            changes.append(lambda e, field=field, bad=bad: e["receipt"]["effectiveReadSpec"].update({field: bad}))
        changes.extend((lambda e: e["receipt"].update(sha256="0" * 64),
                        lambda e: e["receipt"].update(rows=1), lambda e: e.update(cacheSchema=3),
                        lambda e: e["receipt"].update(cols=999),
                        lambda e: (e["receipt"].update(cols=999),
                                   e["receipt"]["effectiveReadSpec"].update(textColumnIndexes=[998]))))
        for index, change in enumerate(changes):
            with self.subTest(case=index):
                envelope = deepcopy(original); change(envelope); cache_json.write_text(json.dumps(envelope))
                pd.DataFrame({"x": [99, 99]}).to_parquet(parquet, index=False)
                before = {p: p.read_bytes() for p in (cache_json, parquet)}
                with patch.object(tables, "_load", wraps=tables._load) as load:
                    actual = self.read(source.name)
                self.assertEqual(load.call_count, 1); self.assertEqual(actual.x.tolist(), [1, 2])
                self.assertEqual(self.metadata(actual), self.metadata(cold))
                for file, raw in before.items(): self.assertEqual(file.read_bytes(), raw)
                self.assertEqual(source.read_bytes(), original_source)

    def test_bad_cache_io_and_incomplete_pair_reparse_without_overwrite(self):
        source, cold, cache_json, parquet = self.cached(); valid_json = cache_json.read_bytes()
        for broken in ("json", "parquet", "missing-json"):
            with self.subTest(broken=broken):
                cache_json.write_bytes(valid_json)
                pd.DataFrame({"x": [99, 99]}).to_parquet(parquet, index=False)
                if broken == "json": cache_json.write_bytes(b"{")
                if broken == "parquet": parquet.write_bytes(b"invalid parquet")
                if broken == "missing-json": cache_json.rename(cache_json.with_suffix(".held"))
                before = {p: p.read_bytes() for p in (cache_json, parquet) if p.exists()}
                with patch.object(tables, "_load", wraps=tables._load) as load:
                    actual = self.read(source.name)
                self.assertEqual(load.call_count, 1); self.assertEqual(actual.x.tolist(), [1, 2])
                self.assertEqual(self.metadata(actual), self.metadata(cold))
                for file, raw in before.items(): self.assertEqual(file.read_bytes(), raw)
                if broken == "missing-json": self.assertFalse(cache_json.exists())

    def test_schema_three_entry_is_not_borrowed_or_modified(self):
        source = self.inputs / "old.csv"; source.write_text("x\n1\n2\n"); raw = source.read_bytes()
        frame = self.read(source.name, cache=False); versions = frame.attrs["read_receipt"]["versions"]
        descriptor = {"cacheSchema": 3, "sha": hashlib.sha256(raw).hexdigest(),
            "spec": {"sheet": None, "headerRows": None, "nameRow": None, "namesMode": None,
                     "footerRows": None, "textColumns": None}, "textColumnIndexes": [],
            "na": sorted(tables.NA_MARKERS), "v": versions}
        key = hashlib.sha256(json.dumps(descriptor, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()[:24]
        directory = self.outputs / ".ks-cache"; directory.mkdir()
        parquet, receipt = directory / (key + ".parquet"), directory / (key + ".json")
        pd.DataFrame({"x": [99, 99]}).to_parquet(parquet, index=False)
        receipt.write_text(json.dumps({"rows": 2})); before = {p: p.read_bytes() for p in (parquet, receipt)}
        with patch.object(tables, "_load", wraps=tables._load) as load: actual = self.read(source.name)
        self.assertEqual(load.call_count, 1); self.assertEqual(actual.x.tolist(), [1, 2])
        self.assertTrue(self.read(source.name).attrs["read_receipt"]["fromCache"])
        for file, value in before.items(): self.assertEqual(file.read_bytes(), value)
        self.assertEqual(source.read_bytes(), raw)

    def test_rule_version_is_shared_by_lookup_and_effective_spec(self):
        source, _, _, _ = self.cached()
        changed = {**RULES, "conversion": "table-conversion-test"}
        with patch.object(tables, "_READ_RULES", changed):
            with patch.object(tables, "_load", wraps=tables._load) as load: actual = self.read(source.name)
        self.assertEqual(load.call_count, 1); self.assertEqual(self.metadata(actual)[0]["rules"], changed)


if __name__ == "__main__": unittest.main()
