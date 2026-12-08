"""Issue #6 TDD: 单遍流式 Excel、preview 提前终止、KAUSAL_TABLE_CACHE_DIR 影子缓存与去重 snapshot。"""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import openpyxl

from killstata_econometrics_engine import data_profile, structured_preview, tables
from killstata_econometrics_engine.errors import EngineError


def _make_sample_xlsx(path: Path, n_rows: int = 200, *, with_merge: bool = True, with_formula: bool = False) -> None:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Main"
    if with_merge:
        ws["A1"] = "Group"
        ws.merge_cells("A1:B1")
        ws["A2"] = "id"
        ws["B2"] = "val"
        start = 3
    else:
        ws["A1"] = "id"
        ws["B1"] = "val"
        start = 2
    for i in range(n_rows):
        r = start + i
        ws.cell(row=r, column=1, value=f"u{i}")
        if with_formula and i == 1:
            ws.cell(row=r, column=2, value="=1+1")
        else:
            ws.cell(row=r, column=2, value=float(i * 10))
    ws2 = wb.create_sheet("Extra")
    ws2.append(["k", "v"])
    ws2.append(["a", 1])
    wb.save(path)


class SinglePassExcelAndShadowCacheTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.inputs = self.root / "inputs"
        self.inputs.mkdir()
        self.outputs = self.root / "outputs"
        self.outputs.mkdir()
        prev = Path.cwd()
        os.chdir(self.outputs)
        self.addCleanup(os.chdir, prev)

    def test_read_xlsx_single_pass_readonly_preserves_merges_and_uncached_formulas(self):
        xlsx = self.inputs / "merged_formula.xlsx"
        _make_sample_xlsx(xlsx, n_rows=20, with_merge=True, with_formula=True)

        calls: list[dict] = []
        orig_load = openpyxl.load_workbook

        def spy_load(*args, **kwargs):
            calls.append(dict(kwargs))
            return orig_load(*args, **kwargs)

        with patch.object(openpyxl, "load_workbook", side_effect=spy_load):
            prof = tables.profile_workbook(xlsx)

        self.assertEqual(len(calls), 1, f"expected single load_workbook call, got {calls}")
        self.assertTrue(calls[0].get("read_only"), f"expected read_only=True, got {calls[0]}")
        self.assertTrue(calls[0].get("data_only"), f"expected data_only=True, got {calls[0]}")

        main_sh = next(s for s in prof["sheets"] if s["name"] == "Main")
        self.assertEqual(main_sh["merged"], ["A1:B1"])
        self.assertTrue(any("公式" in w for w in main_sh["warnings"]), main_sh["warnings"])

        # read_table must still refuse uncached formulas
        with self.assertRaises(EngineError) as caught:
            tables.read_table(xlsx, sheet="Main", header_rows=2, cache=False, verbose=False)
        self.assertEqual(caught.exception.code, "DATA_FORMULA_NO_CACHE")

    def test_preview_table_and_structured_preview_stream_readonly_and_break_early(self):
        xlsx = self.inputs / "many_rows.xlsx"
        _make_sample_xlsx(xlsx, n_rows=400, with_merge=True, with_formula=False)

        load_calls: list[dict] = []
        orig_load = openpyxl.load_workbook

        def spy_load(*args, **kwargs):
            load_calls.append(dict(kwargs))
            return orig_load(*args, **kwargs)

        with patch.object(openpyxl, "load_workbook", side_effect=spy_load):
            prev = tables.preview_table(xlsx, sheet="Main", offset=0, limit=15)
            sp = structured_preview.preview_structured_file(xlsx, sheet="Main", max_rows=15)

        self.assertGreaterEqual(len(load_calls), 2)
        for kw in load_calls:
            self.assertTrue(kw.get("read_only"), f"preview must use read_only=True, got {kw}")
        self.assertEqual(len(prev["rows"]), 15)
        self.assertEqual(prev["sheet"], "Main")
        self.assertEqual(prev["sheets"], ["Main", "Extra"])
        self.assertEqual(len(sp["rows"]), 15)
        self.assertEqual(sp["merges"], ["A1:B1"])
        self.assertTrue(sp["truncated"])

    def test_shadow_cache_env_supports_row_id_and_readonly_dir(self):
        xlsx = self.inputs / "panel.xlsx"
        _make_sample_xlsx(xlsx, n_rows=30, with_merge=False, with_formula=False)
        shadow_dir = self.root / "shadow-cache"
        shadow_dir.mkdir()

        with patch.dict(os.environ, {"KAUSAL_TABLE_CACHE_DIR": str(shadow_dir)}):
            df1 = tables.read_table(xlsx, sheet="Main", header_rows=1, cache=True, verbose=False)
            self.assertFalse(df1.attrs["read_receipt"]["fromCache"])
            self.assertTrue(any(shadow_dir.glob("*.parquet")))

            # row_id_column can reuse validated shadow cache!
            with patch.object(tables, "_load", side_effect=AssertionError("should hit shadow cache")):
                df2 = tables.read_table(xlsx, sheet="Main", header_rows=1, cache=True, verbose=False, row_id_column="_rid")
            self.assertTrue(df2.attrs["read_receipt"]["fromCache"])
            self.assertIn("_rid", df2.columns)
            self.assertEqual(len(df2), 30)
            self.assertEqual(df2.attrs["read_receipt"]["rowIdentity"]["column"], "_rid")

            # Read-only shadow dir must not crash on cache miss
            ro_shadow = self.root / "ro-shadow"
            ro_shadow.mkdir()
            if os.name != "nt":
                os.chmod(ro_shadow, 0o555)
                self.addCleanup(os.chmod, ro_shadow, 0o755)
            with patch.dict(os.environ, {"KAUSAL_TABLE_CACHE_DIR": str(ro_shadow)}):
                df3 = tables.read_table(xlsx, sheet="Main", header_rows=1, cache=True, verbose=False)
                self.assertEqual(len(df3), 30)

    def test_data_profile_single_snapshot_and_uses_cache(self):
        csv_path = self.inputs / "small.csv"
        csv_path.write_text("id,year,y\n1,2020,10\n2,2021,20\n", encoding="utf-8")

        from killstata_econometrics_engine import source_snapshot
        snap_calls = 0
        orig_snap = source_snapshot.stable_source_copy

        def spy_snap(*args, **kwargs):
            nonlocal snap_calls
            snap_calls += 1
            return orig_snap(*args, **kwargs)

        with patch.object(tables, "stable_source_copy", side_effect=spy_snap):
            with patch.object(data_profile, "read_table", wraps=data_profile.read_table) as reader:
                prof = data_profile.profile_table(csv_path, cache=True)
        self.assertEqual(prof["table"]["rows"], 2)
        self.assertEqual(snap_calls, 1, f"expected single stable_source_copy, got {snap_calls}")
        self.assertEqual(reader.call_args.kwargs["cache"], True)

    def test_inspect_tool_lazy_scientific_imports(self):
        code = (
            "import sys; "
            "import killstata_econometrics_engine.inspect_tool as m; "
            "print('pandas' in sys.modules, 'numpy' in sys.modules)"
        )
        env = dict(os.environ)
        env["PYTHONPATH"] = str(Path(__file__).resolve().parents[1] / "src")
        proc = subprocess.run(
            [sys.executable, "-c", code],
            capture_output=True,
            text=True,
            env=env,
            check=True,
        )
        self.assertEqual(proc.stdout.strip(), "False False")

    def test_single_quoted_merge_cell_xml_is_detected(self):
        import zipfile

        xlsx = self.inputs / "single_quote_merge.xlsx"
        _make_sample_xlsx(xlsx, n_rows=5, with_merge=True, with_formula=False)
        # Rewrite mergeCell attribute to use single quotes
        buf_xlsx = self.inputs / "single_quote_merge_sq.xlsx"
        with zipfile.ZipFile(xlsx, "r") as zin, zipfile.ZipFile(buf_xlsx, "w") as zout:
            for item in zin.infolist():
                data = zin.read(item.filename)
                if item.filename.lower().endswith(".xml") and b'ref="A1:B1"' in data:
                    data = data.replace(b'ref="A1:B1"', b"ref='A1:B1'")
                zout.writestr(item, data)
        meta = tables._xlsx_xml_metadata(buf_xlsx, target_sheets={"Main"}, extract_formulas=False, extract_merges=True)
        self.assertEqual(meta["Main"][0], ["A1:B1"])

    def test_real_did_xlsx_readonly_smoke(self):
        did_path = Path(__file__).resolve().parents[3] / "data" / "did.xlsx"
        if not did_path.exists():
            self.skipTest("data/did.xlsx not present")
        prof = tables.profile_workbook(did_path)
        self.assertGreaterEqual(len(prof["sheets"]), 1)
        prev = tables.preview_table(did_path, offset=0, limit=20)
        self.assertEqual(len(prev["rows"]), 20)
        sp = structured_preview.preview_structured_file(did_path, max_rows=20)
        self.assertEqual(len(sp["rows"]), 20)


if __name__ == "__main__":
    unittest.main()
