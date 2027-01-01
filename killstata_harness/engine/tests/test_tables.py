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



class TestIntegerPrecision(Base):
    def csv(self, text, name="integer.csv"):
        p = self.root / "inputs" / name
        p.write_text(text, encoding="utf-8")
        return p

    def test_adjacent_large_integers_and_int64_bounds_survive_na_and_hot_cache(self):
        import pandas as pd
        values = [9007199254740992, 9007199254740993, -(2**63), 2**63 - 1]
        p = self.csv("id\n" + "\n".join(map(str, values)) + "\nNA\n")
        original = p.read_bytes()
        cold = read_table(p.name, verbose=False)
        self.assertEqual(str(cold.id.dtype), "Int64")
        self.assertEqual(cold.id.iloc[:4].tolist(), values)
        self.assertTrue(pd.isna(cold.id.iloc[4]))
        self.assertEqual(cold.id.nunique(), 4)
        hot = read_table(p.name, verbose=False)
        self.assertTrue(hot.attrs["read_receipt"]["fromCache"])
        self.assertTrue(hot.equals(cold))
        self.assertEqual(p.read_bytes(), original)

    def test_decimal_and_scientific_integral_spellings_do_not_bypass_exactness(self):
        p = self.csv("id\n9007199254740993\n9007199254740993.0\n9.007199254740993e15\n9007199254740994\nNA\n")
        frame = read_table(p.name, cache=False, verbose=False)
        self.assertEqual(str(frame.id.dtype), "Int64")
        self.assertEqual(frame.id.iloc[:4].tolist(), [9007199254740993] * 3 + [9007199254740994])
        self.assertEqual(frame.id.nunique(), 2)
        self.assertNotIn("precisionPreservedAsText", frame.attrs["read_receipt"]["columns"]["id"])

    def test_precision_risk_columns_keep_original_tokens_with_explicit_diagnostic(self):
        cases = [
            (["9007199254740993", "0.5"], "float64_precision_loss", 1),
            (["9007199254740993", "not-a-number"], "float64_precision_loss", 1),
            (["9007199254740993.25", "0.5"], "float64_precision_loss", 1),
            (["9223372036854775808", "9223372036854775809"], "integer_out_of_int64", 2),
            (["-9223372036854775809", "-9223372036854775810"], "integer_out_of_int64", 2),
            (["1e-100000000", "2"], "float64_underflow", 1),
        ]
        for i, (tokens, reason, count) in enumerate(cases):
            with self.subTest(tokens=tokens):
                p = self.csv("id\n" + "\n".join(tokens) + "\nNA\n", name=f"risk{i}.csv")
                original = p.read_bytes()
                frame = read_table(p.name, verbose=False)
                self.assertEqual(str(frame.id.dtype), "string")
                self.assertEqual(frame.id.iloc[:2].tolist(), tokens)
                self.assertTrue(frame.id.isna().iloc[2])
                info = frame.attrs["read_receipt"]["columns"]["id"]
                self.assertEqual(info["type"], "text")
                self.assertEqual(info["precisionPreservedAsText"], {"count": count, "reasons": [reason]})
                self.assertTrue(any("精度" in w and "文本" in w for w in frame.attrs["read_receipt"]["warnings"]))
                self.assertTrue(read_table(p.name, verbose=False).equals(frame))
                self.assertEqual(p.read_bytes(), original)

    def test_xlsx_native_integer_cells_do_not_pass_through_float(self):
        import io
        import zipfile
        wb = Workbook(); ws = wb.active; ws.title = "Data"
        ws.append(["id"]); ws.append([11]); ws.append([22])
        target = io.BytesIO(); wb.save(target)
        p = self.root / "inputs" / "native.xlsx"
        with zipfile.ZipFile(io.BytesIO(target.getvalue())) as original, zipfile.ZipFile(p, "w") as exact:
            for entry in original.infolist():
                raw = original.read(entry.filename)
                if entry.filename == "xl/worksheets/sheet1.xml":
                    raw = raw.replace(b"<v>11</v>", b"<v>9007199254740992</v>").replace(b"<v>22</v>", b"<v>9007199254740993</v>")
                exact.writestr(entry, raw)
        self.confirm(p.name, sheet="Data", headerRows=1)
        original = p.read_bytes(); spec = self.root / "inputs/.ks-meta/native.xlsx.read.json"; original_spec = spec.read_bytes()
        frame = read_table(p.name, verbose=False)
        self.assertEqual(frame.id.tolist(), [9007199254740992, 9007199254740993])
        self.assertEqual(str(frame.id.dtype), "Int64")
        self.assertEqual(p.read_bytes(), original)
        self.assertEqual(spec.read_bytes(), original_spec)

    def test_spreadsheetml_number_tokens_keep_integer_precision_and_fallback_spelling(self):
        for i, (tokens, expected_type) in enumerate([
            (["9007199254740992", "9007199254740993"], "Int64"),
            (["9007199254740993.0", "0.5"], "string"),
        ]):
            with self.subTest(tokens=tokens):
                xml = XLS_XML.replace('ss:Type="Number">12<', f'ss:Type="Number">{tokens[0]}<').replace('ss:Type="Number">7<', f'ss:Type="Number">{tokens[1]}<')
                p = self.root / "inputs" / f"tokens{i}.xls"; p.write_text(xml, encoding="utf-8")
                original = p.read_bytes()
                frame = read_table(p.name, sheet="基准样本", header_rows=1, cache=False, verbose=False)
                self.assertEqual(str(frame.employment.dtype), expected_type)
                self.assertEqual(frame.employment.tolist(), list(map(int, tokens)) if i == 0 else tokens)
                self.assertEqual(p.read_bytes(), original)

    def test_large_fraction_lost_to_float_integer_preserves_original_tokens(self):
        for i, tokens in enumerate([
            ["4503599627370496", "4503599627370496.5"],
            ["9007199254740990", "9007199254740990.5"],
            ["-4503599627370496", "-4503599627370496.5"],
            ["-9007199254740990", "-9007199254740990.5"],
        ]):
            with self.subTest(tokens=tokens):
                p = self.csv("id\n" + "\n".join(tokens) + "\nNA\n", name=f"lost-fraction{i}.csv")
                original = p.read_bytes()
                frame = read_table(p.name, verbose=False)
                self.assertEqual(str(frame.id.dtype), "string")
                self.assertEqual(frame.id.iloc[:2].tolist(), tokens)
                self.assertEqual(frame.id.nunique(), 2)
                self.assertTrue(frame.id.isna().iloc[2])
                self.assertEqual(frame.attrs["read_receipt"]["columns"]["id"]["precisionPreservedAsText"], {"count": 1, "reasons": ["float64_precision_loss"]})
                self.assertTrue(read_table(p.name, verbose=False).equals(frame))
                self.assertEqual(p.read_bytes(), original)

    def test_representable_fraction_below_integer_spacing_boundary_stays_float(self):
        for i, tokens in enumerate([
            ["2251799813685248", "2251799813685248.5"],
            ["-2251799813685248", "-2251799813685248.5"],
            ["0.1", "1.25"],
        ]):
            with self.subTest(tokens=tokens):
                p = self.csv("x\n" + "\n".join(tokens) + "\n", name=f"exact-fraction{i}.csv")
                frame = read_table(p.name, cache=False, verbose=False)
                self.assertEqual(str(frame.x.dtype), "Float64")
                self.assertEqual(frame.x.tolist(), list(map(float, tokens)))
                self.assertEqual(frame.x.nunique(), 2)
                self.assertNotIn("precisionPreservedAsText", frame.attrs["read_receipt"]["columns"]["x"])

    def test_exactly_representable_large_integer_can_share_float_column(self):
        p = self.csv("id\n10000000000000000\n0.5\n")
        frame = read_table(p.name, cache=False, verbose=False)
        self.assertEqual(str(frame.id.dtype), "Float64")
        self.assertEqual(frame.id.tolist(), [10000000000000000.0, 0.5])
        self.assertNotIn("precisionPreservedAsText", frame.attrs["read_receipt"]["columns"]["id"])

    def test_native_excel_finite_float_integer_outside_int64_is_transparent_text(self):
        wb = Workbook(); ws = wb.active; ws.title = "Data"
        ws.append(["id"]); ws.append([1e20]); ws.append([0.5])
        p = self.root / "inputs" / "out-of-range.xlsx"; wb.save(p)
        frame = read_table(p.name, sheet="Data", header_rows=1, cache=False, verbose=False)
        self.assertEqual(str(frame.id.dtype), "string")
        self.assertEqual(frame.id.tolist(), ["1e+20", "0.5"])
        self.assertEqual(frame.attrs["read_receipt"]["columns"]["id"]["precisionPreservedAsText"], {"count": 1, "reasons": ["integer_out_of_int64"]})

    def test_old_conversion_cache_is_preserved_and_not_reused(self):
        from unittest.mock import patch
        from killstata_econometrics_engine import tables
        p = self.csv("id\n9007199254740992\n9007199254740993\n")
        original = p.read_bytes()
        with patch.dict(tables._READ_RULES, {"rawCells": "typed-cells-v1", "conversion": "table-conversion-v1"}):
            old = read_table(p.name, verbose=False)
            old.id = [9007199254740992, 9007199254740992]
            cache = Path.cwd() / ".ks-cache"
            parquet = next(cache.glob("*.parquet"))
            old.to_parquet(parquet, index=False)
        files = {f: f.read_bytes() for f in cache.iterdir()}
        actual = read_table(p.name, verbose=False)
        self.assertFalse(actual.attrs["read_receipt"]["fromCache"])
        self.assertEqual(actual.id.tolist(), [9007199254740992, 9007199254740993])
        self.assertEqual(actual.attrs["read_receipt"]["effectiveReadSpec"]["rules"]["conversion"], "table-conversion-v2")
        self.assertEqual(actual.attrs["read_receipt"]["effectiveReadSpec"]["rules"]["rawCells"], "typed-cells-v2")
        self.assertTrue(read_table(p.name, verbose=False).attrs["read_receipt"]["fromCache"])
        for file, raw in files.items():
            self.assertEqual(file.read_bytes(), raw)
        self.assertEqual(p.read_bytes(), original)

    def test_normal_decimals_nonfinite_leading_zeros_and_explicit_text_keep_existing_semantics(self):
        import math
        p = self.csv("x,code,huge\n0.1,0001,1e100000000\n1.25,0002,-1e309\nNA,0003,2\n")
        frame = read_table(p.name, cache=False, verbose=False)
        self.assertEqual(str(frame.x.dtype), "Float64")
        self.assertEqual(frame.x.iloc[:2].tolist(), [0.1, 1.25])
        self.assertEqual(frame.code.tolist(), ["0001", "0002", "0003"])
        self.assertTrue(math.isinf(frame.huge.iloc[0]) and frame.huge.iloc[0] > 0)
        self.assertTrue(math.isinf(frame.huge.iloc[1]) and frame.huge.iloc[1] < 0)
        self.assertEqual(frame.huge.iloc[2], 2)
        forced = read_table(p.name, text_columns=["huge"], cache=False, verbose=False)
        self.assertEqual(forced.huge.tolist(), ["1e100000000", "-1e309", "2"])
        self.assertNotIn("precisionPreservedAsText", forced.attrs["read_receipt"]["columns"]["huge"])
        with self.assertRaises(EngineError) as e:
            read_table(p.name, text_columns=["missing"], cache=False, verbose=False)
        self.assertEqual(e.exception.code, "DATA_COLUMN_MISSING")

    def test_code_column_warning_excludes_did_and_ordinary_words(self):
        from killstata_econometrics_engine.tables import profile_workbook
        wb = Workbook(); ws = wb.active; ws.title = "Data"
        ws.append(["did", "DID", "valid", "COVID", "firm_id", "firmId", "firmID", "cityID", "id", "stkcd"])
        ws.append([0, 1, 1, 0, 101, 201, 301, 401, 1, 600001])
        ws.append([1, 0, 1, 1, 102, 202, 302, 402, 2, 600002])
        p = self.root / "inputs" / "did_code_warn.xlsx"; wb.save(p)
        prof = profile_workbook(p)
        warns = prof["sheets"][0]["warnings"]
        warn_text = "\n".join(warns)
        self.assertNotIn("「did」像代码列", warn_text)
        self.assertNotIn("「DID」像代码列", warn_text)
        self.assertNotIn("「valid」像代码列", warn_text)
        self.assertNotIn("「COVID」像代码列", warn_text)
        self.assertIn("「firm_id」像代码列", warn_text)
        self.assertIn("「firmId」像代码列", warn_text)
        self.assertIn("「firmID」像代码列", warn_text)
        self.assertIn("「cityID」像代码列", warn_text)
        self.assertIn("「id」像代码列", warn_text)
        self.assertIn("「stkcd」像代码列", warn_text)

    def test_pyreadstat_numeric_object_normalization_and_dta_permute(self):
        import numpy as np
        import pandas as pd
        from killstata_econometrics_engine.credibility_permute import _permute_input_inplace
        from killstata_econometrics_engine.tables import _normalize_pyreadstat_numeric_objects

        mixed = pd.DataFrame({
            "int_nan": pd.Series([1, 2, np.nan, 3], dtype=object),
            "text": pd.Series(["a", "b", None, "c"], dtype=object),
            "flag": pd.Series([True, False, None, True], dtype=object),
            "huge": pd.Series([2**55 + 1, 2**55 + 2, None, 2**55 + 3], dtype=object),
            "all_null": pd.Series([None, None, None, None], dtype=object),
        })
        norm = _normalize_pyreadstat_numeric_objects(mixed.copy())
        self.assertTrue(pd.api.types.is_numeric_dtype(norm["int_nan"]))
        self.assertEqual(norm["text"].dtype, object)
        self.assertEqual(norm["flag"].dtype, object)
        self.assertEqual(norm["huge"].dtype, object)

        # 重复列名与全空 "self" 列名不得崩溃
        dup = pd.DataFrame(
            [[1, "a"], [np.nan, "b"]],
            columns=["x", "x"],
            dtype=object,
        )
        norm_dup = _normalize_pyreadstat_numeric_objects(dup.copy())
        self.assertTrue(pd.api.types.is_numeric_dtype(norm_dup.iloc[:, 0]))
        self.assertEqual(norm_dup.iloc[:, 1].dtype, object)

        dta = self.root / "inputs" / "nullable_int.dta"
        raw_df = pd.DataFrame({
            "id": [1.0, 2.0, 3.0, 4.0],
            "grp": [1.0, np.nan, 2.0, 1.0],
            "self": pd.Series([None, None, None, None], dtype=object),
        })
        from killstata_econometrics_engine.credibility_permute import _write_table_like
        _write_table_like(raw_df, dta)
        cold = read_table(dta.name, cache=True, verbose=False)
        warm = read_table(dta.name, cache=True, verbose=False)
        self.assertFalse(cold.attrs["read_receipt"]["fromCache"])
        self.assertTrue(warm.attrs["read_receipt"]["fromCache"])
        self.assertEqual({c: str(cold[c].dtype) for c in cold.columns}, {c: str(warm[c].dtype) for c in warm.columns})
        _permute_input_inplace(dta, seed=20261201)
        after = read_table(dta.name, cache=False, verbose=False)
        self.assertEqual(len(after), 4)

        # Stata %tm 日期格式在 .dta 重排写回后必须完整保留（pd.read_stata .dt 访问器不报错）
        import pyreadstat
        dta_tm = self.root / "inputs" / "monthly_tm.dta"
        pyreadstat.write_dta(pd.DataFrame({"tm": [672.0, 673.0, 674.0, 675.0], "y": [1.0, 2.0, 3.0, 4.0]}), str(dta_tm), variable_format={"tm": "%tm"})
        _permute_input_inplace(dta_tm, seed=20261201)
        after_tm = pd.read_stata(str(dta_tm), convert_categoricals=False)
        self.assertTrue(str(after_tm["tm"].dtype).startswith("datetime64"))
        self.assertEqual(sorted(after_tm["tm"].dt.month.tolist()), [1, 2, 3, 4])


if __name__ == "__main__":
    unittest.main()
