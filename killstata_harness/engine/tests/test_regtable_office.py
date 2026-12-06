"""Office导出只读同一论文表；不估计模型、不写用户文件。"""
from copy import deepcopy
import importlib
import importlib.util
import io
import json
import unittest
from zipfile import ZipFile

from docx import Document
from openpyxl import load_workbook

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.regtable import build_regression_table
from test_result_schema import v2


def table_fixture(*, precision=3, stars=True):
    first = v2()
    first["coefficients"]["estimate"] = [-2.5123456789, 1.0]
    first["coefficients"]["p"] = [.001, None]
    first["inference"].update(distribution="normal", df=None)
    second = v2()
    second["coefficients"] = {"names": ["z"], **{key: [None] for key in ("estimate", "std_error", "t", "p", "ci_low", "ci_high")}}
    second["vcov"] = {"names": ["z"], "matrix": [[.04]], "type": "robust", "detail": None}
    return build_regression_table([
        {"id": "m1", "label": "Model =主结果", "role": "main", "raw": json.dumps(first).encode()},
        {"id": "m2", "label": "Model =主结果", "role": "robustness", "raw": json.dumps(second).encode()},
    ], precision=precision, stars=stars)


class OfficeTableTests(unittest.TestCase):
    def setUp(self):
        name = "killstata_econometrics_engine.regtable_office"
        self.assertIsNotNone(importlib.util.find_spec(name), "缺少Office论文表bytes渲染模块")
        self.render = importlib.import_module(name).render_regression_table_office

    def test_repeated_bytes_zip_metadata_and_input_unchanged(self):
        table = table_fixture()
        original = deepcopy(table)
        for format in ("docx", "xlsx"):
            with self.subTest(format=format):
                first = self.render(table, format)
                self.assertIs(type(first), bytes)
                self.assertEqual(first, self.render(table, format))
                with ZipFile(io.BytesIO(first)) as archive:
                    self.assertEqual(archive.namelist(), sorted(archive.namelist()))
                    self.assertTrue(all(i.date_time == (1980, 1, 1, 0, 0, 0) for i in archive.infolist()))
                    self.assertTrue(all(i.create_system == 3 and i.external_attr == 0o600 << 16 for i in archive.infolist()))
                    self.assertIn(b"2000-01-01T00:00:00Z", archive.read("docProps/core.xml"))
                    core_xml = archive.read("docProps/core.xml").decode("utf-8")
                    self.assertIn(">Kausal<", core_xml)
                    self.assertNotIn("KillStata", core_xml)
        self.assertEqual(table, original)

    def test_docx_exact_displays_roles_notes_and_all_cell_source_references(self):
        table = table_fixture()
        document = Document(io.BytesIO(self.render(table, "docx")))
        self.assertEqual(document.core_properties.author, "Kausal")
        self.assertEqual(document.core_properties.last_modified_by, "Kausal")
        main = document.tables[0]
        self.assertEqual(len(main.rows), len(table["rows"]) + 1)
        self.assertIn("m1", main.cell(0, 1).text)
        self.assertIn("main", main.cell(0, 1).text)
        self.assertIn("robustness", main.cell(0, 2).text)
        for i, row in enumerate(table["rows"], 1):
            self.assertEqual(main.cell(i, 0).text, row["label"])
            self.assertEqual([c.text for c in main.rows[i].cells[1:]], [c["display"] for c in row["cells"]])
        paragraphs = "\n".join(p.text for p in document.paragraphs)
        self.assertIn("not certify", paragraphs)
        self.assertIn("not_applicable", paragraphs)
        self.assertIn("?", paragraphs)
        for model in table["models"]:
            self.assertIn(model["content_sha256"], paragraphs)
        for i, row in enumerate(table["rows"], 1):
            for j, cell in enumerate(row["cells"], 1):
                entry = next(p.text for p in document.paragraphs if p.text.startswith(f"R{i}C{j} "))
                self.assertIn(cell["state"], entry)
                for source in cell["sources"]:
                    self.assertIn(json.dumps(source, ensure_ascii=False, sort_keys=True, separators=(",", ":")), entry)

    def test_xlsx_numeric_precision_formula_text_states_and_exact_source_sheet(self):
        table = table_fixture(stars=False)
        table["models"][0]["label"] = "=HYPERLINK(\"https://invalid.example\")"
        table["rows"][0]["label"] = "\t+cmd"
        workbook = load_workbook(io.BytesIO(self.render(table, "xlsx")), data_only=False)
        self.assertEqual(workbook.properties.creator, "Kausal")
        self.assertEqual(workbook.properties.lastModifiedBy, "Kausal")
        self.assertEqual(workbook.sheetnames, ["Regression", "Sources", "Models", "Notes"])
        sheet = workbook["Regression"]
        self.assertEqual(sheet.cell(2, 1).value, "\t+cmd")
        self.assertEqual(sheet.cell(2, 1).data_type, "s")
        self.assertEqual(sheet.cell(1, 2).data_type, "s")
        self.assertEqual(sheet.cell(2, 2).value, -2.5123456789)
        self.assertEqual(sheet.cell(2, 2).number_format, "0.000")
        self.assertEqual(sheet.cell(2, 3).value, "—")
        self.assertEqual(sheet.cell(4, 3).value, "?")
        self.assertFalse(any(c.data_type == "f" for s in workbook for row in s for c in row))
        sources = list(workbook["Sources"].values)
        expected = []
        for i, row in enumerate(table["rows"], 1):
            for j, cell in enumerate(row["cells"], 1):
                for source in cell["sources"]:
                    expected.append((i, j, cell["state"], json.dumps(cell["value"], ensure_ascii=False, sort_keys=True, separators=(",", ":")), source["result_id"], source["content_sha256"], source["pointer"] or "(root)"))
        self.assertEqual(sources[1:], expected)
        notes = "\n".join(str(c.value) for row in workbook["Notes"] for c in row if c.value is not None)
        self.assertIn("value_json", notes)
        self.assertIn("not certify", notes)
        workbook.close()

    def test_starred_negative_and_formula_markers_are_literal_strings(self):
        table = table_fixture()
        for i, text in enumerate(("=1+1", "+2", "-2.512***", "@SUM(A1)", "#N/A")):
            table["rows"][i]["label"] = text
        workbook = load_workbook(io.BytesIO(self.render(table, "xlsx")), data_only=False)
        self.assertEqual(workbook["Regression"].cell(2, 2).value, "-2.512***")
        self.assertEqual(workbook["Regression"].cell(2, 2).data_type, "s")
        for i in range(2, 7):
            self.assertEqual(workbook["Regression"].cell(i, 1).data_type, "s")
        workbook.close()

    def test_layout_changes_preserve_result_hashes_and_large_integer_exact_json(self):
        table = table_fixture(stars=False)
        table["rows"][0]["cells"][0].update(value=12345678901234567890, display="12345678901234567890")
        before = deepcopy(table["models"])
        changed = deepcopy(table)
        changed["models"][0]["label"] = "Reformatted"
        changed["rows"].reverse()
        for format in ("docx", "xlsx"):
            self.assertNotEqual(self.render(table, format), self.render(changed, format))
        self.assertEqual(table["models"], before)
        workbook = load_workbook(io.BytesIO(self.render(table, "xlsx")), data_only=False)
        self.assertEqual(workbook["Regression"].cell(2, 2).value, "12345678901234567890")
        self.assertEqual(workbook["Sources"].cell(2, 4).value, "12345678901234567890")
        workbook.close()

    def test_display_override_and_decimal_places_are_preserved(self):
        table = table_fixture(stars=False)
        table["rows"][0]["cells"][0]["display"] = "9.99"
        table["rows"][2]["cells"][0]["display"] = "1.00"
        table["rows"][2]["cells"][1].update(state="known", value=-0.0, display="-0.00")
        workbook = load_workbook(io.BytesIO(self.render(table, "xlsx")), data_only=False)
        sheet = workbook["Regression"]
        self.assertEqual((sheet.cell(2, 2).value, sheet.cell(2, 2).data_type), ("9.99", "s"))
        self.assertEqual((sheet.cell(4, 2).value, sheet.cell(4, 2).number_format), (1, "0.00"))
        self.assertEqual((sheet.cell(4, 3).value, sheet.cell(4, 3).data_type), ("-0.00", "s"))
        workbook.close()

    def test_invalid_structures_sources_and_unrepresentable_text_are_rejected(self):
        cases = []
        for key, value in (("schema", "wrong"), ("version", True), ("models", []), ("rows", None)):
            table = table_fixture(); table[key] = value; cases.append(table)
        for mutate in (
            lambda t: t["models"][0].update(role="primary"),
            lambda t: t["models"][0].update(content_sha256="x" * 64),
            lambda t: t["models"][1].update(id="m1"),
            lambda t: t["rows"][0].update(cells=[]),
            lambda t: t["rows"][0]["cells"][0].update(state="verified"),
            lambda t: t["rows"][0]["cells"][0].update(sources=[]),
            lambda t: t["rows"][0]["cells"][0]["sources"][0].update(result_id="m2"),
            lambda t: t["rows"][0]["cells"][0]["sources"][0].update(content_sha256="a" * 64),
            lambda t: t["rows"][0]["cells"][0]["sources"][0].update(pointer="/bad~2pointer"),
            lambda t: t["rows"][0]["cells"][0].update(value=float("nan")),
            lambda t: t["options"].update(precision=True),
        ):
            table = table_fixture(); mutate(table); cases.append(table)
        for text in ("bad\x00label", "bad\x0blabel", "\ud800", "\uffff", "x" * 32768, "😀" * 16384):
            table = table_fixture(); table["rows"][0]["label"] = text; cases.append(table)
        for i, table in enumerate(cases):
            for format in ("docx", "xlsx"):
                with self.subTest(case=i, format=format), self.assertRaises(EngineError) as caught:
                    self.render(table, format)
                self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
                self.assertTrue(caught.exception.field)
        for format in (None, [], "md", "DOCX"):
            with self.subTest(format=format), self.assertRaises(EngineError):
                self.render(table_fixture(), format)

    def test_three_line_borders_single_stat_row_preserves_top_and_bottom(self):
        from docx import Document
        from docx.oxml.ns import qn

        regtable_office = importlib.import_module("killstata_econometrics_engine.regtable_office")
        doc = Document()
        tbl = doc.add_table(rows=3, cols=2)
        regtable_office._apply_three_line_borders(tbl, stat_start_row=2)
        tc_borders = tbl.rows[2].cells[0]._tc.tcPr.find(qn("w:tcBorders"))
        self.assertIsNotNone(tc_borders)
        top = tc_borders.find(qn("w:top"))
        bottom = tc_borders.find(qn("w:bottom"))
        self.assertIsNotNone(top)
        self.assertIsNotNone(bottom)
        self.assertEqual((top.get(qn("w:val")), top.get(qn("w:sz"))), ("single", "6"))
        self.assertEqual((bottom.get(qn("w:val")), bottom.get(qn("w:sz"))), ("single", "12"))

    def test_xlsx_renders_sections_matching_docx(self):
        from openpyxl import load_workbook

        table = table_fixture()
        table["sections"] = [
            {"key": "sec1", "title": "Panel A: Main", "modelIds": ["m1"]},
            {"key": "sec2", "title": "Panel B: Robust", "modelIds": ["m2"]},
        ]
        raw = self.render(table, "xlsx")
        wb = load_workbook(io.BytesIO(raw))
        ws = wb["Regression"]
        rows = [[cell.value for cell in r] for r in ws.iter_rows()]
        flat_first_col = [r[0] for r in rows if r and r[0] is not None]
        self.assertIn("Panel A: Main", flat_first_col)
        self.assertIn("Panel B: Robust", flat_first_col)
        # Panel A / B header rows only include their respective model columns
        idx_a = next(i for i, r in enumerate(rows) if r and r[0] == "Panel A: Main")
        hdr_a = [c for c in rows[idx_a + 1] if c is not None]
        self.assertEqual(len(hdr_a), 2)
        self.assertEqual(hdr_a[0], "Term")
        self.assertIn("m1", hdr_a[1])
        idx_b = next(i for i, r in enumerate(rows) if r and r[0] == "Panel B: Robust")
        hdr_b = [c for c in rows[idx_b + 1] if c is not None]
        self.assertEqual(len(hdr_b), 2)
        self.assertEqual(hdr_b[0], "Term")
        self.assertIn("m2", hdr_b[1])


if __name__ == "__main__":
    unittest.main()
