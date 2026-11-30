"""读取层：真实场景里的 Excel 坑（合成文件），只验证读取与说明是否如实，不评价研究。"""
import hashlib
import json
import os
import tempfile
import unittest
import warnings
from pathlib import Path

warnings.filterwarnings("ignore")

from openpyxl import Workbook

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.tables import NA_MARKERS, profile_workbook, read_table, sniff_format

XLS_XML = """<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet" xmlns:x="urn:schemas-microsoft-com:office:excel">
 <Worksheet ss:Name="基准样本"><Table>
  <Row><Cell><Data ss:Type="String">firm</Data></Cell><Cell><Data ss:Type="String">employment</Data></Cell></Row>
  <Row><Cell><Data ss:Type="String">A</Data></Cell><Cell><Data ss:Type="Number">12</Data></Cell></Row>
  <Row><Cell ss:Index="2"><Data ss:Type="Number">7</Data></Cell></Row>
 </Table></Worksheet>
 <Worksheet ss:Name="说明"><Table><Row><Cell><Data ss:Type="String">口径</Data></Cell></Row></Table>
  <WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel"><Visible>SheetHidden</Visible></WorksheetOptions></Worksheet>
</Workbook>"""


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "inputs").mkdir()
        (self.root / "outputs").mkdir()
        self.cwd = os.getcwd()
        os.chdir(self.root / "outputs")

    def tearDown(self):
        os.chdir(self.cwd)
        self.tmp.cleanup()

    def confirm(self, name, **spec):
        d = self.root / "inputs" / ".ks-meta"
        d.mkdir(exist_ok=True)
        (d / f"{name}.read.json").write_text(json.dumps(spec, ensure_ascii=False), encoding="utf-8")

    def csmar(self, name="csmar.xlsx", footer=True):
        wb = Workbook(); ws = wb.active; ws.title = "数据"
        ws.append(["Stkcd", "Accper", "ROA"]); ws.append(["证券代码", "统计截止日期", "总资产净利润率"]); ws.append(["没有单位", "没有单位", "%"])
        ws.append(["000001", "2020-12-31", 0.0123]); ws.append(["600000", "2020-12-31", "0.0456"]); ws.append(["000002", "2020-12-31", "—"])
        if footer:
            ws.append([]); ws.append(["数据来源：CSMAR"])
        h = wb.create_sheet("口径说明"); h.sheet_state = "hidden"; h.append(["本表剔除金融业"])
        wb.save(self.root / "inputs" / name)
        return name


class TestFormat(Base):
    def test_sniff_by_content_not_extension(self):
        (self.root / "inputs" / "x.xls").write_text(XLS_XML, encoding="utf-8")
        self.assertEqual(sniff_format(self.root / "inputs" / "x.xls"), "spreadsheetml")
        (self.root / "inputs" / "h.xls").write_text("<html><table><tr><td>1</td></tr></table></html>", encoding="utf-8")
        self.assertEqual(sniff_format(self.root / "inputs" / "h.xls"), "html")
        self.csmar()
        self.assertEqual(sniff_format(self.root / "inputs" / "csmar.xlsx"), "xlsx")

    def test_html_disguised_as_xls_is_rejected_with_guidance(self):
        (self.root / "inputs" / "h.xls").write_text("<html><table><tr><td>1</td></tr></table></html>", encoding="utf-8")
        with self.assertRaises(EngineError) as e:
            read_table("h.xls", sheet="x", header_rows=1)
        self.assertIn("另存为", e.exception.message_zh)
        self.assertIn("另存为", profile_workbook(self.root / "inputs" / "h.xls")["error"])

    def test_spreadsheetml_reads_sheets_hidden_and_sparse_cells(self):
        (self.root / "inputs" / "x.xls").write_text(XLS_XML, encoding="utf-8")
        p = profile_workbook(self.root / "inputs" / "x.xls")
        self.assertEqual([(s["name"], s["hidden"]) for s in p["sheets"]], [("基准样本", False), ("说明", True)])
        self.assertTrue(any("XML" in w for w in p["warnings"]))
        df = read_table("x.xls", sheet="基准样本", header_rows=1, verbose=False)
        self.assertEqual(list(df.columns), ["firm", "employment"])
        self.assertEqual(df["employment"].tolist(), [12, 7])
        self.assertTrue(df["firm"].isna().iloc[1])


class TestProfile(Base):
    def test_csmar_layout_hidden_sheet_and_footer_are_detected(self):
        self.csmar()
        p = profile_workbook(self.root / "inputs" / "csmar.xlsx")
        self.assertTrue(p["needsConfirmation"])
        sh = p["sheets"][0]
        self.assertEqual(sh["guess"]["headerRows"], 3)
        self.assertEqual(sh["guess"]["confidence"], "high")
        self.assertIn("CSMAR", sh["guess"]["reason"])
        self.assertEqual(sh["guess"]["footerRows"], 1)
        self.assertTrue(any("隐藏" in w for w in p["warnings"]))
        self.assertTrue(any("前导零" in w for w in sh["warnings"]))
        self.assertEqual(sh["preview"][0][:3], ["Stkcd", "Accper", "ROA"])

    def test_yearbook_year_header_row_is_not_mistaken_for_data(self):
        wb = Workbook(); ws = wb.active
        ws.append(["地区", "人均GDP（元）", None, None]); ws.merge_cells("B1:D1"); ws.append([None, "2018", "2019", "2020"])
        ws.append(["北京", 1, 2, 3]); ws.append(["天津", 4, 5, 6]); ws.append(["注：合成数据"])
        wb.save(self.root / "inputs" / "yb.xlsx")
        g = profile_workbook(self.root / "inputs" / "yb.xlsx")["sheets"][0]["guess"]
        self.assertEqual((g["headerRows"], g["namesMode"], g["footerRows"]), (2, "combine", 1))
        self.assertIn("年份表头", g["reason"])

    def test_formula_without_cached_value_is_flagged(self):
        wb = Workbook(); ws = wb.active; ws.append(["a", "b", "s"]); ws.append([1, 2, "=A2+B2"]); wb.save(self.root / "inputs" / "f.xlsx")
        p = profile_workbook(self.root / "inputs" / "f.xlsx")
        self.assertTrue(any("公式" in w for w in p["sheets"][0]["warnings"]))

    def test_numeric_code_column_warns_about_lost_leading_zeros(self):
        wb = Workbook(); ws = wb.active; ws.append(["证券代码", "x"]); ws.append([1, 1.0]); ws.append([600000, 2.0]); wb.save(self.root / "inputs" / "n.xlsx")
        p = profile_workbook(self.root / "inputs" / "n.xlsx")
        self.assertTrue(any("前导零可能已经丢失" in w for w in p["sheets"][0]["warnings"]))


class TestRead(Base):
    def test_unconfirmed_multi_sheet_excel_is_refused(self):
        self.csmar()
        with self.assertRaises(EngineError) as e:
            read_table("csmar.xlsx")
        self.assertEqual(e.exception.code, "DATA_SHEET_REQUIRED")
        with self.assertRaises(EngineError) as e:
            read_table("csmar.xlsx", sheet="数据")
        self.assertEqual(e.exception.code, "READ_SPEC_REQUIRED")

    def test_confirmed_csmar_read(self):
        name = self.csmar()
        self.confirm(name, sheet="数据", headerRows=3, nameRow=1, namesMode="row", footerRows=1, textColumns=["Stkcd"])
        df = read_table(name, verbose=False)
        r = df.attrs["read_receipt"]
        self.assertEqual(list(df.columns), ["Stkcd", "Accper", "ROA"])
        self.assertEqual(len(df), 3)
        self.assertEqual(df["Stkcd"].tolist(), ["000001", "600000", "000002"])
        self.assertEqual(str(df["ROA"].dtype), "Float64")
        self.assertAlmostEqual(float(df["ROA"].iloc[1]), 0.0456)
        self.assertTrue(df["ROA"].isna().iloc[2])
        self.assertEqual(r["columns"]["ROA"]["naMarkers"], 1)
        self.assertEqual(r["columns"]["ROA"]["textNumbers"], 1)
        self.assertEqual(r["labels"]["ROA"], ["总资产净利润率", "%"])
        self.assertEqual(r["droppedEmptyRows"], 1)
        self.assertTrue(r["confirmedByUser"])
        self.assertEqual(r["footerText"], ["数据来源：CSMAR"])

    def test_text_columns_by_index_from_confirmed_spec(self):
        name = self.csmar()
        self.confirm(name, sheet="数据", headerRows=3, nameRow=2, namesMode="row", footerRows=1, textColumnIndexes=[0])
        df = read_table(name, verbose=False)
        self.assertEqual(list(df.columns), ["证券代码", "统计截止日期", "总资产净利润率"])
        self.assertEqual(df["证券代码"].tolist(), ["000001", "600000", "000002"])
        self.assertEqual(df.attrs["read_receipt"]["labels"]["证券代码"], ["Stkcd", "没有单位"])

    def test_conflicting_argument_with_confirmed_spec_is_an_error(self):
        name = self.csmar()
        self.confirm(name, sheet="数据", headerRows=3, nameRow=1, namesMode="row", footerRows=1)
        with self.assertRaises(EngineError) as e:
            read_table(name, header_rows=1, verbose=False)
        self.assertEqual(e.exception.code, "READ_SPEC_CONFLICT")

    def test_formula_without_cache_refuses_instead_of_silent_nan(self):
        wb = Workbook(); ws = wb.active; ws.append(["a", "b", "s"]); ws.append([1, 2, "=A2+B2"]); wb.save(self.root / "inputs" / "f.xlsx")
        with self.assertRaises(EngineError) as e:
            read_table("f.xlsx", sheet="Sheet", header_rows=1, verbose=False)
        self.assertEqual(e.exception.code, "DATA_FORMULA_NO_CACHE")

    def test_yearbook_merged_header_na_markers_and_text_numbers(self):
        wb = Workbook(); ws = wb.active; ws.title = "年鉴"
        ws.append(["地区", "GDP", None]); ws.append([None, "2019", "2020"]); ws.merge_cells("B1:C1")
        ws.append(["北  京", "1,234", "—"]); ws.append(["天津", 567, "..."]); ws.append(["河北", "8.9亿", 10])
        wb.save(self.root / "inputs" / "y.xlsx")
        df = read_table("y.xlsx", sheet="年鉴", header_rows=2, names_mode="combine", verbose=False)
        r = df.attrs["read_receipt"]
        self.assertEqual(list(df.columns), ["地区", "GDP_2019", "GDP_2020"])
        self.assertEqual(r["columns"]["GDP_2020"]["type"], "number")
        self.assertEqual(df["GDP_2020"].tolist()[2], 10)
        self.assertEqual(r["columns"]["GDP_2020"]["naMarkers"], 2)
        # 有一个无法解析的“8.9亿”：整列保留为文本，并报告，不静默变成缺失
        self.assertEqual(r["columns"]["GDP_2019"]["type"], "text")
        self.assertEqual(r["columns"]["GDP_2019"]["unparsed"]["examples"], ["8.9亿"])
        self.assertTrue(any("北  京" in w or "内部含空格" in w for w in r["warnings"]))
        self.assertEqual(df["地区"].tolist()[0], "北  京")

    def test_numeric_cells_read_as_text_are_reported(self):
        wb = Workbook(); ws = wb.active; ws.append(["code", "x"]); ws.append([1, 1.0]); ws.append(["000002", 2.0]); wb.save(self.root / "inputs" / "n.xlsx")
        df = read_table("n.xlsx", sheet="Sheet", header_rows=1, text_columns=["code"], verbose=False)
        self.assertEqual(df["code"].tolist(), ["1", "000002"])
        self.assertEqual(df.attrs["read_receipt"]["columns"]["code"]["numericCellsAsText"], 1)

    def test_changed_file_invalidates_confirmation(self):
        name = self.csmar()
        self.confirm(name, sheet="数据", headerRows=3, sha256="0" * 64)
        with self.assertRaises(EngineError) as e:
            read_table(name, verbose=False)
        self.assertEqual(e.exception.code, "DATA_FINGERPRINT_MISMATCH")

    def test_cache_returns_identical_frame_and_clean_dir_reads_raw(self):
        name = self.csmar()
        self.confirm(name, sheet="数据", headerRows=3, nameRow=1, footerRows=1, textColumns=["Stkcd"])
        a = read_table(name, verbose=False)
        b = read_table(name, verbose=False)
        self.assertFalse(a.attrs["read_receipt"]["fromCache"])
        self.assertTrue(b.attrs["read_receipt"]["fromCache"])
        self.assertTrue(a.equals(b))
        self.assertEqual(list(a.dtypes.astype(str)), list(b.dtypes.astype(str)))

    def test_cache_tracks_text_column_indexes_and_keeps_original_files(self):
        wb = Workbook(); ws = wb.active; ws.title = "Data"
        ws.append(["code", "value"]); ws.append([1, 10]); ws.append([2, 20])
        source = self.root / "inputs" / "indexes.xlsx"; wb.save(source); original = source.read_bytes()
        options = {"sheet": "Data", "headerRows": 1, "nameRow": 1, "namesMode": "row",
                   "footerRows": 0, "textColumns": []}
        self.confirm(source.name, **options, textColumnIndexes=[])
        first = read_table(source.name, verbose=False)
        self.assertEqual(str(first.code.dtype), "Int64")
        cache = Path.cwd() / ".ks-cache"
        existing = {f.name: f.read_bytes() for f in cache.iterdir()}
        self.confirm(source.name, **options, textColumnIndexes=[0])
        changed = read_table(source.name, verbose=False)
        fresh = read_table(source.name, cache=False, verbose=False)
        self.assertFalse(changed.attrs["read_receipt"]["fromCache"])
        self.assertEqual(str(changed.code.dtype), "string")
        self.assertEqual(changed.code.tolist(), ["1", "2"])
        self.assertTrue(changed.equals(fresh))
        self.assertEqual(changed.attrs, fresh.attrs)
        hot = read_table(source.name, verbose=False)
        self.assertTrue(hot.attrs["read_receipt"]["fromCache"])
        self.assertTrue(hot.equals(changed))
        hot_receipt = dict(hot.attrs["read_receipt"]); hot_receipt["fromCache"] = False
        self.assertEqual(hot_receipt, changed.attrs["read_receipt"])
        self.assertEqual(source.read_bytes(), original)
        for name, raw in existing.items():
            self.assertEqual((cache / name).read_bytes(), raw)

    def test_legacy_cache_is_preserved_without_reusing_its_old_schema_key(self):
        import pandas as pd
        source = self.root / "inputs" / "legacy.csv"; source.write_text("x\n1\n2\n")
        original = source.read_bytes()
        frame = read_table(source.name, cache=False, verbose=False)
        receipt = frame.attrs["read_receipt"]
        # 固定旧格式夹具：旧key在默认参数落地前计算，不含cache schema/textColumnIndexes。
        old_key_source = json.dumps({"sha": hashlib.sha256(original).hexdigest(),
            "spec": {"sheet": None, "headerRows": None, "nameRow": None, "namesMode": None,
                     "footerRows": None, "textColumns": None},
            "na": sorted(NA_MARKERS), "v": receipt["versions"]},
            sort_keys=True, ensure_ascii=False, default=str)
        key = hashlib.sha256(old_key_source.encode()).hexdigest()[:24]
        cache = Path.cwd() / ".ks-cache"; cache.mkdir()
        old_parquet, old_json = cache / (key + ".parquet"), cache / (key + ".json")
        pd.DataFrame({"x": [99, 99]}).to_parquet(old_parquet, index=False)
        old_json.write_text(json.dumps(receipt))
        old_files = {f: f.read_bytes() for f in (old_parquet, old_json)}
        result = read_table(source.name, verbose=False)
        self.assertFalse(result.attrs["read_receipt"]["fromCache"])
        self.assertEqual(result.x.tolist(), [1, 2])
        self.assertTrue(read_table(source.name, verbose=False).attrs["read_receipt"]["fromCache"])
        for file, raw in old_files.items():
            self.assertEqual(file.read_bytes(), raw)
        self.assertEqual(source.read_bytes(), original)

    def test_na_marker_iterables_match_values_dtypes_receipts_and_hot_cache(self):
        source = self.root / "inputs" / "markers.csv"; source.write_text("x\nNA\n—\n1\n")
        original = source.read_bytes()
        expected = read_table(source.name, na_markers=["NA", "—"], cache=False, verbose=False)
        self.assertEqual(str(expected.x.dtype), "Int64")
        self.assertEqual(expected.x.isna().tolist(), [True, True, False])
        for values in (("NA", "—"), {"NA", "—"}, (value for value in ["NA", "—"])):
            with self.subTest(kind=type(values).__name__):
                actual = read_table(source.name, na_markers=values, cache=False, verbose=False)
                self.assertTrue(actual.equals(expected))
                self.assertEqual(actual.dtypes.astype(str).to_dict(), expected.dtypes.astype(str).to_dict())
                self.assertEqual(actual.attrs, expected.attrs)
        cold = read_table(source.name, na_markers=(v for v in ["NA", "—"]), verbose=False)
        self.assertFalse(cold.attrs["read_receipt"]["fromCache"])
        self.assertTrue(cold.equals(expected))
        hot = read_table(source.name, na_markers=["NA", "—"], verbose=False)
        self.assertTrue(hot.attrs["read_receipt"]["fromCache"])
        self.assertTrue(hot.equals(expected))
        normalized = dict(hot.attrs["read_receipt"]); normalized["fromCache"] = False
        self.assertEqual(normalized, expected.attrs["read_receipt"])
        for values in ([], (), set(), iter(())):
            with self.subTest(no_marks=type(values).__name__):
                literal = read_table(source.name, na_markers=values, cache=False, verbose=False)
                self.assertEqual(literal.x.tolist(), ["NA", "—", "1"])
                self.assertEqual(str(literal.x.dtype), "string")
                self.assertFalse(literal.attrs["read_receipt"]["fromCache"])
        self.assertEqual(source.read_bytes(), original)

    def test_csv_with_gbk_encoding(self):
        (self.root / "inputs" / "g.csv").write_bytes("地区,值\n北京,1\n上海,—\n".encode("gb18030"))
        df = read_table("g.csv", verbose=False)
        self.assertEqual(df.attrs["read_receipt"]["encoding"], "gb18030")
        self.assertEqual(df["值"].tolist()[0], 1)
        self.assertTrue(df["值"].isna().iloc[1])

    def test_inputs_dir_resolved_from_env_for_repro_layout(self):
        name = self.csmar()
        other = self.root / "elsewhere"; other.mkdir()
        os.chdir(other)
        os.environ["KILLSTATA_INPUTS"] = str(self.root / "inputs")
        try:
            self.confirm(name, sheet="数据", headerRows=3, nameRow=1, footerRows=1)
            self.assertEqual(len(read_table(name, verbose=False)), 3)
        finally:
            del os.environ["KILLSTATA_INPUTS"]


if __name__ == "__main__":
    unittest.main()
