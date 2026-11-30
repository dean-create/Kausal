"""确定性画像：公开/合成输入，统计事实不授予来源认证或研究处理权限。"""
import csv
import hashlib
import importlib.util
import json
import math
import os
import shutil
import tempfile
import unittest
import warnings
from collections import Counter
from pathlib import Path
from unittest.mock import patch

from openpyxl import Workbook

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research_identity import make_read_identity
from killstata_econometrics_engine.tables import NA_MARKERS, read_table

FIXTURES = Path(__file__).parent / "fixtures"


def canonical(doc):
    return json.dumps(doc, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


class TestDataProfile(unittest.TestCase):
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

    def module(self):
        self.assertIsNotNone(importlib.util.find_spec("killstata_econometrics_engine.data_profile"), "data_profile API has not been implemented")
        from killstata_econometrics_engine import data_profile
        return data_profile

    def csv(self, text, name="x.csv"):
        p = self.root / "inputs" / name
        p.write_text(text, encoding="utf-8")
        return p

    def confirm(self, p, **kwargs):
        meta = p.parent / ".ks-meta"
        meta.mkdir(exist_ok=True)
        doc = {"sha256": hashlib.sha256(p.read_bytes()).hexdigest(), **kwargs}
        target = meta / (p.name + ".read.json")
        target.write_bytes(canonical(doc))
        return target

    def excel(self, name="x.xlsx"):
        p = self.root / "inputs" / name
        wb = Workbook(); ws = wb.active; ws.title = "Data"
        ws.append(["unit_id", "year", "assets_万元"])
        ws.append(["0001", 2020, 3]); ws.append(["0002", 2021, 5])
        wb.save(p)
        return p

    def col(self, profile, name):
        return next(c for c in profile["columns"] if c["name"] == name)

    def cache_files(self):
        return list((Path.cwd() / ".ks-cache" / "data-profile-v1").glob("*.json"))

    def test_public_two_tables_match_independent_csv_oracle(self):
        m = self.module()
        profiles = []
        keys = []
        for name, n, units in [("synthetic_panel_predictors.csv", 48, 8), ("synthetic_panel_outcomes.csv", 50, 9)]:
            source = FIXTURES / name
            with source.open(newline="", encoding="utf-8") as f:
                reader = csv.DictReader(f); fields = reader.fieldnames; rows = list(reader)
            original = source.read_bytes()
            profile = m.profile_table(source, key_candidates=[["unit_id", "year"]], time_columns=["year"])
            profiles.append(profile)
            observed = {(r["unit_id"], int(r["year"])) for r in rows}; keys.append(observed)
            self.assertEqual(profile["table"], {"rows": n, "columns": len(fields), "droppedEmptyRows": 0})
            self.assertEqual(profile["scope"]["kind"], "full")
            self.assertEqual(profile["scope"]["observedRows"], len(rows))
            self.assertEqual(self.col(profile, "unit_id")["uniqueNonMissing"], units)
            self.assertEqual(profile["keyCandidates"][0]["distinctNonNullKeys"], len(observed))
            self.assertTrue(profile["keyCandidates"][0]["fullTableUnique"])
            self.assertEqual(profile["timeCoverage"][0]["encoding"], "year_integer")
            self.assertEqual((profile["timeCoverage"][0]["min"], profile["timeCoverage"][0]["max"]), (2015, 2020))
            self.assertEqual(profile["timeCoverage"][0]["yearCounts"], {str(y): sum(int(r["year"]) == y for r in rows) for y in range(2015, 2021)})
            self.assertEqual(profile["evidence"], {"computation": "owned_reader_call", "sourceAuthentication": "unverified"})
            self.assertEqual(source.read_bytes(), original)
            self.assertFalse(profile["suspicions"])
        self.assertEqual(len(keys[0] & keys[1]), 48)
        self.assertEqual(keys[1] - keys[0], {("U9999", 2015), ("U9999", 2016)})

    def test_numeric_hand_oracle_top_five_and_reader_diagnostics(self):
        p = self.csv("x,code,label\n1,0001,b\n2,0002,a\n3,0003,b\n4,0004,a\nNA,0005,c\n")
        m = self.module(); result = m.profile_table(p)
        x = self.col(result, "x")
        self.assertEqual((x["observed"], x["missing"], x["uniqueNonMissing"], x["nonFinite"]), (5, 1, 4, 0))
        self.assertEqual(x["numeric"], {"n": 4, "min": 1.0, "q25": 1.75, "median": 2.5, "q75": 3.25, "max": 4.0, "mean": 2.5, "std": math.sqrt(5 / 3)})
        self.assertEqual(x["readDiagnostics"]["naMarkers"], 1)
        self.assertEqual(self.col(result, "code")["leadingZeroRetainedCount"], 5)
        self.assertEqual([item["value"] for item in self.col(result, "label")["topValues"]], ["a", "b", "c"])
        self.assertEqual(result["effectiveReadSpec"]["naMarkers"], sorted(NA_MARKERS))
        self.assertFalse(result["readDiagnostics"]["confirmedByUser"])
        self.assertEqual(result["effectiveReadSpec"]["encoding"], "utf-8-sig")
        self.assertEqual(result["effectiveReadSpec"]["delimiter"], ",")

    def test_literal_na_and_empty_marker_list_survive_without_second_conversion(self):
        p = self.csv("code,x\nNA,1\n—,2\n0001,3\n")
        m = self.module()
        default = m.profile_table(p)
        literal = m.profile_table(p, read_options={"na_markers": []})
        text_literal = m.profile_table(p, read_options={"na_markers": [], "text_columns": ["code"]})
        self.assertEqual(self.col(default, "code")["missing"], 2)
        for result in (literal, text_literal):
            self.assertEqual(self.col(result, "code")["missing"], 0)
            self.assertEqual(self.col(result, "code")["uniqueNonMissing"], 3)
            self.assertIn("NA", [v["value"] for v in self.col(result, "code")["topValues"]])
        self.assertNotEqual(default["readSpecHash"], literal["readSpecHash"])

    def test_text_na_count_unknown_is_not_invented_zero(self):
        p = self.csv("code,x\nNA,1\nA,2\n")
        result = self.module().profile_table(p, read_options={"text_columns": ["code"]})
        self.assertEqual(self.col(result, "code")["missing"], 1)
        self.assertIsNone(self.col(result, "code")["readDiagnostics"]["naMarkers"])

    def test_empty_and_all_missing_have_finite_json_and_null_summary(self):
        m = self.module()
        for text, n in [("x,y\n", 0), ("x,y\nNA,NA\nNA,NA\n", 2)]:
            p = self.csv(text)
            result = m.profile_table(p, cache=False)
            self.assertEqual(result["scope"]["observedRows"], n)
            x = self.col(result, "x")
            self.assertEqual((x["observed"], x["missing"], x["uniqueNonMissing"]), (n, n, 0))
            self.assertIsNone(x["constant"])
            self.assertIsNone(x["numeric"])
            canonical(result)

    def test_nonfinite_reader_result_is_counted_and_never_serialized_as_number(self):
        p = self.csv("x\n1e309\n2\n-1e309\n")
        result = self.module().profile_table(p, cache=False)
        x = self.col(result, "x")
        self.assertEqual(x["nonFinite"], 2)
        self.assertEqual(x["numeric"]["n"], 1)
        self.assertEqual(x["numeric"]["mean"], 2.0)
        self.assertIsNone(x["numeric"]["std"])
        canonical(result)

    def test_sample_unique_is_unknown_when_duplicate_is_outside_sample(self):
        p = self.csv("id,x\nA,1\nB,2\nC,3\nD,4\nB,5\nF,6\n")
        m = self.module()
        small = m.profile_table(p, max_rows=3, key_candidates=[["id"]])
        full = m.profile_table(p, max_rows=6, key_candidates=[["id"]])
        self.assertEqual(small["scope"]["kind"], "sample")
        self.assertEqual((small["scope"]["populationRows"], small["scope"]["observedRows"]), (6, 3))
        self.assertTrue(small["keyCandidates"][0]["observedUnique"])
        self.assertIsNone(small["keyCandidates"][0]["fullTableUnique"])
        self.assertFalse(full["keyCandidates"][0]["fullTableUnique"])
        self.assertEqual((full["keyCandidates"][0]["duplicateRows"], full["keyCandidates"][0]["duplicateExcessRows"]), (2, 1))

    def test_sample_duplicate_proves_false_and_examples_use_source_positions(self):
        p = self.csv("id,x\nA,1\n\nA,2\nC,3\n\nA,4\n")
        result = self.module().profile_table(p, max_rows=3, key_candidates=[["id"]])
        key = result["keyCandidates"][0]
        self.assertFalse(key["observedUnique"])
        self.assertFalse(key["fullTableUnique"])
        self.assertEqual([x["sourcePosition"] for x in key["examples"]], [2, 4, 7])
        self.assertEqual(result["table"]["droppedEmptyRows"], 2)
        expected = hashlib.sha256(b"KillStata.profile-positions.v1\0" + canonical([2, 4, 7])).hexdigest()
        self.assertEqual(result["scope"]["positionsSha256"], expected)

    def test_positions_hash_and_exact_integer_sampling(self):
        m = self.module()
        self.assertEqual(m._sample_indexes(2**60 + 3, 4), [0, (2**60 + 2) // 3, 2 * (2**60 + 2) // 3, 2**60 + 2])
        self.assertEqual(m._sample_indexes(100, 1), [0])
        a = m.profile_table(self.csv("id\nA\nB\n", "a.csv"), cache=False)
        b = m.profile_table(self.csv("id\nA\n\nB\n", "b.csv"), cache=False)
        self.assertEqual(a["table"]["rows"], b["table"]["rows"])
        self.assertNotEqual(a["scope"]["positionsSha256"], b["scope"]["positionsSha256"])

    def test_time_dates_year_integer_and_ambiguous_text(self):
        p = self.csv("id,Accper\nA,2020-12-31\nA,2020-06-30\nB,2020-03-31\nB,03/04/05\nC,NA\n")
        result = self.module().profile_table(p, time_columns=["Accper"])
        t = result["timeCoverage"][0]
        self.assertEqual((t["encoding"], t["parsed"], t["missing"], t["unparsed"]), ("iso_date", 3, 1, 1))
        self.assertEqual(t["monthDayCounts"], {"03-31": 1, "06-30": 1, "12-31": 1})
        self.assertEqual(t["yearCounts"], {"2020": 3})
        self.assertTrue(any(s["code"] == "mixed_reporting_dates" for s in result["suspicions"]))
        bad = self.module().profile_table(self.csv("d\n03/04/05\n04/05/06\n"), time_columns=["d"], cache=False)
        self.assertEqual(bad["timeCoverage"][0]["encoding"], "unparsed")
        self.assertEqual(bad["timeCoverage"][0]["parsed"], 0)

    def test_unit_literal_plus_magnitudes_is_only_suspicion(self):
        m = self.module()
        result = m.profile_table(self.csv("assets_万元\n" + "100000\n" * 20 + "1000000000\n" * 20))
        clues = [s for s in result["suspicions"] if s["code"] == "possible_mixed_scale"]
        self.assertEqual(len(clues), 1)
        self.assertEqual(clues[0]["observed"]["magnitudeCounts"], {"5": 20, "9": 20})
        self.assertNotIn("confirmed", canonical(result).decode().replace("confirmedByUser", ""))
        clean = m.profile_table(self.csv("assets_万元\n" + "100000\n" * 40), cache=False)
        self.assertFalse(clean["suspicions"])
        wide_no_units = m.profile_table(self.csv("x\n" + "100000\n" * 20 + "1000000000\n" * 20), cache=False)
        self.assertFalse(wide_no_units["suspicions"])

    def test_automatic_candidates_are_bounded_and_explicit_order_is_preserved(self):
        p = self.csv("unit_id,year,other\nA,2020,1\nB,2020,2\n")
        m = self.module(); auto = m.profile_table(p)
        self.assertIn(["unit_id", "year"], [k["columns"] for k in auto["keyCandidates"]])
        self.assertTrue(all(k["origin"] == "name_candidate" for k in auto["keyCandidates"]))
        explicit = m.profile_table(p, key_candidates=[["year", "unit_id"], ["unit_id"]], time_columns=[])
        self.assertEqual([k["columns"] for k in explicit["keyCandidates"]], [["year", "unit_id"], ["unit_id"]])
        self.assertTrue(all(k["origin"] == "explicit" for k in explicit["keyCandidates"]))
        self.assertEqual(explicit["timeCoverage"], [])
        self.assertLessEqual(len(auto["keyCandidates"]), 12)

    def test_cold_hot_no_cache_and_alias_content_match_and_old_assets_unchanged(self):
        p = self.csv("unit_id,year,x\nA,2020,1\nB,2021,2\n")
        alias = p.with_name("alias.csv"); shutil.copyfile(p, alias)
        frame = read_table(p, verbose=False)
        before = {f: f.read_bytes() for f in (Path.cwd() / ".ks-cache").iterdir() if f.is_file()}
        m = self.module()
        cold = m.profile_table(p); files = self.cache_files(); saved = {f: f.read_bytes() for f in files}
        self.assertEqual(len(files), 1)
        with patch.object(m, "read_table", wraps=m.read_table) as reader, patch.object(m, "_compute_profile", side_effect=AssertionError("hot cache must skip statistics")):
            hot = m.profile_table(p)
            self.assertEqual(reader.call_args.kwargs["cache"], False)
            self.assertEqual(reader.call_args.kwargs["row_id_column"], None)
        fresh = m.profile_table(p, cache=False); other = m.profile_table(alias)
        self.assertEqual(canonical(cold), canonical(hot)); self.assertEqual(canonical(cold), canonical(fresh)); self.assertEqual(canonical(cold), canonical(other))
        self.assertNotIn(p.name.encode(), canonical(cold))
        self.assertEqual(len(self.cache_files()), 1)
        self.assertEqual(cold["readSpecHash"], make_read_identity(frame.attrs["read_receipt"]["sha256"], frame.attrs["read_receipt"]["effectiveReadSpec"], [])["read_sha256"])
        for f, raw in {**before, **saved}.items():
            self.assertEqual(f.read_bytes(), raw)
        self.assertEqual(p.read_bytes(), alias.read_bytes())

    def test_confirmation_status_is_projected_from_current_owned_alias_receipt(self):
        p = self.csv("unit_id,year\nA,2020\n")
        alias = p.with_name("alias.csv"); shutil.copyfile(p, alias)
        spec = self.confirm(p, headerRows=1, nameRow=1, namesMode="row", footerRows=0)
        m = self.module(); first = m.profile_table(p)
        with patch.object(m, "_compute_profile", side_effect=AssertionError("same content/spec must reuse statistics")):
            other = m.profile_table(alias)
        self.assertTrue(first["readDiagnostics"]["confirmedByUser"])
        self.assertFalse(other["readDiagnostics"]["confirmedByUser"])
        self.assertEqual(len(self.cache_files()), 1)
        self.assertNotIn(b"confirmedByUser", self.cache_files()[0].read_bytes())
        self.assertEqual(spec.read_bytes(), canonical(json.loads(spec.read_bytes())))

    def test_read_configuration_and_calculator_versions_change_keys(self):
        p = self.csv("id,year\n1,2020\n2,2021\n")
        m = self.module(); m.profile_table(p)
        count = 1
        for kwargs in [{"max_rows": 1}, {"read_options": {"na_markers": []}}, {"read_options": {"text_columns": ["id"]}}, {"key_candidates": [["year", "id"]]}, {"key_candidates": [["id", "year"]]}, {"time_columns": []}, {"read_options": {"footer_rows": 1}}]:
            m.profile_table(p, **kwargs); count += 1; self.assertEqual(len(self.cache_files()), count)
        for attribute, value in [("PROFILER_VERSION", "test-version"), ("_calculator_versions", {"engineVersion": "changed", "pythonVersion": "test", "libraries": {"numpy": "test"}})]:
            if attribute.startswith("_"):
                context = patch.object(m, attribute, return_value=value)
            else:
                context = patch.object(m, attribute, value)
            with context:
                m.profile_table(p); count += 1; self.assertEqual(len(self.cache_files()), count)

    def test_excel_confirmation_gate_cannot_be_bypassed_by_explicit_read_options(self):
        p = self.excel(); m = self.module()
        with patch.object(m, "_compute_profile", side_effect=AssertionError("no unconfirmed statistics")) as compute:
            with self.assertRaises(EngineError) as e:
                m.profile_table(p, read_options={"sheet": "Data", "header_rows": 1})
            self.assertEqual(e.exception.code, "READ_SPEC_REQUIRED"); compute.assert_not_called()
        self.assertEqual(self.cache_files(), [])
        self.confirm(p, sheet="Data", headerRows=1, nameRow=1, namesMode="row", footerRows=0, textColumnIndexes=[])
        accepted = m.profile_table(p)
        self.assertTrue(accepted["readDiagnostics"]["confirmedByUser"])
        alias = p.with_name("unconfirmed.xlsx"); shutil.copyfile(p, alias)
        with self.assertRaises(EngineError) as e:
            m.profile_table(alias, read_options={"sheet": "Data", "header_rows": 1})
        self.assertEqual(e.exception.code, "READ_SPEC_REQUIRED")
        self.assertEqual(len(self.cache_files()), 1)

    def test_excel_sheet_text_indexes_and_confirmation_hash_invalidation(self):
        p = self.excel(); wb = __import__("openpyxl").load_workbook(p)
        ws = wb.copy_worksheet(wb["Data"]); ws.title = "Other"; wb.save(p)
        m = self.module()
        kwargs = dict(headerRows=1, nameRow=1, namesMode="row", footerRows=0)
        self.confirm(p, sheet="Data", textColumnIndexes=[], **kwargs); first = m.profile_table(p)
        self.confirm(p, sheet="Other", textColumnIndexes=[], **kwargs); second = m.profile_table(p)
        self.confirm(p, sheet="Other", textColumnIndexes=[1], **kwargs); third = m.profile_table(p)
        self.assertEqual(len({d["readSpecHash"] for d in [first, second, third]}), 3)
        self.assertEqual(len(self.cache_files()), 3)
        p.write_bytes(p.read_bytes() + b"changed")
        with self.assertRaises(EngineError) as e:
            m.profile_table(p)
        self.assertEqual(e.exception.code, "DATA_FINGERPRINT_MISMATCH")

    def test_formula_without_cache_propagates_read_failure(self):
        p = self.excel(); wb = __import__("openpyxl").load_workbook(p); wb["Data"]["C2"] = "=1+2"; wb.save(p)
        self.confirm(p, sheet="Data", headerRows=1)
        m = self.module()
        with patch.object(m, "_compute_profile", side_effect=AssertionError("read failure must precede statistics")):
            with self.assertRaises(EngineError) as e:
                m.profile_table(p)
        self.assertEqual(e.exception.code, "DATA_FORMULA_NO_CACHE")
        self.assertFalse(self.cache_files())

    def test_corrupt_old_and_semantically_invalid_cache_are_preserved_then_recomputed(self):
        p = self.csv("x\n1\n2\n"); m = self.module(); expected = m.profile_table(p)
        cache = self.cache_files()[0]; good = json.loads(cache.read_bytes())
        bad_count = json.loads(cache.read_bytes()); bad_count["profile"]["columns"][0]["missing"] = 999
        bad_count["profileSHA256"] = hashlib.sha256(canonical(bad_count["profile"])).hexdigest()
        for raw in [b"bad json", canonical({"schema": "old", "version": 0}), canonical(bad_count)]:
            cache.write_bytes(raw)
            with self.assertWarns(RuntimeWarning), patch.object(m, "_compute_profile", wraps=m._compute_profile) as compute:
                actual = m.profile_table(p); compute.assert_called_once()
            self.assertEqual(canonical(actual), canonical(expected)); self.assertEqual(cache.read_bytes(), raw)
        cache.write_bytes(canonical(good))

    def test_cache_write_failure_is_nonblocking_and_reports_diagnostic(self):
        p = self.csv("x\n1\n"); m = self.module()
        (Path.cwd() / ".ks-cache").write_bytes(b"occupied")
        with self.assertWarns(RuntimeWarning):
            result = m.profile_table(p)
        self.assertEqual(result["table"]["rows"], 1)
        self.assertEqual((Path.cwd() / ".ks-cache").read_bytes(), b"occupied")

    def test_bad_structural_arguments_reject_before_reader_or_statistics(self):
        m = self.module(); p = self.csv("x\n1\n")
        cases = [{"source": None}, {"source": {"df": 1}}, {"source": ""}, {"source": "x\x00.csv"},
                 {"max_rows": True}, {"max_rows": 0}, {"max_rows": -1}, {"max_rows": 1.5}, {"cache": 1},
                 {"read_options": []}, {"read_options": {"df": []}}, {"read_options": {"row_id_column": "id"}},
                 {"read_options": {"header_rows": True}}, {"read_options": {"header_rows": 21}}, {"read_options": {"footer_rows": -1}},
                 {"read_options": {"name_row": 0}}, {"read_options": {"names_mode": "unknown"}}, {"read_options": {"sheet": 1}},
                 {"read_options": {"text_columns": "x"}}, {"read_options": {"text_columns": ["x", "x"]}},
                 {"read_options": {"na_markers": [None]}}, {"read_options": {"na_markers": (v for v in ["NA"])}},
                 {"key_candidates": "x"}, {"key_candidates": [[]]}, {"key_candidates": [["x"]] * 13},
                 {"key_candidates": [["x", "y", "z", "w"]]}, {"key_candidates": [["x", "x"]]},
                 {"key_candidates": [[""]]}, {"key_candidates": [[1]]}, {"time_columns": "x"},
                 {"time_columns": ["x"] * 5}, {"time_columns": ["x", "x"]}]
        for kwargs in cases:
            source = kwargs.pop("source", p)
            with self.subTest(kwargs=kwargs, source=repr(source)), patch.object(m, "read_table", side_effect=AssertionError("invalid input started IO")) as reader, patch.object(m, "_compute_profile", side_effect=AssertionError("invalid input started statistics")) as compute:
                with self.assertRaises(EngineError) as e:
                    m.profile_table(source, **kwargs)
                self.assertEqual(e.exception.code, "INVALID_ARGUMENT"); reader.assert_not_called(); compute.assert_not_called()

    def test_unknown_columns_reject_before_statistics(self):
        m = self.module(); p = self.csv("x\n1\n")
        for kwargs in [{"key_candidates": [["missing"]]}, {"time_columns": ["missing"]}]:
            with self.subTest(kwargs=kwargs), patch.object(m, "_compute_profile", side_effect=AssertionError("unknown column reached statistics")) as compute:
                with self.assertRaises(EngineError) as e:
                    m.profile_table(p, **kwargs)
                self.assertEqual(e.exception.code, "DATA_COLUMN_MISSING"); compute.assert_not_called()
        self.assertEqual(self.cache_files(), [])

    def test_select_profile_is_bounded_retains_scope_and_never_mutates_input(self):
        m = self.module(); result = m.profile_table(self.csv("unit_id,year,x\nA,2020,1\nB,2021,2\n"))
        before = canonical(result)
        chosen = m.select_profile(result, columns=["x"], sections=["columns"])
        self.assertEqual([v["name"] for v in chosen["columns"]], ["x"])
        self.assertEqual(chosen["scope"], result["scope"])
        self.assertEqual(chosen["inputSHA256"], result["inputSHA256"])
        self.assertNotIn("timeCoverage", chosen); self.assertNotIn("keyCandidates", chosen)
        chosen["columns"][0]["name"] = "changed"
        self.assertEqual(canonical(result), before)
        for kwargs in [{"columns": ["missing"]}, {"sections": ["unknown"]}, {"columns": "x"}, {"sections": "columns"}, {"columns": ["x", "x"]}, {"columns": ["x"] * 101}]:
            with self.subTest(kwargs=kwargs), self.assertRaises(EngineError):
                m.select_profile(result, **kwargs)
        bad = json.loads(before); bad["evidence"]["sourceAuthentication"] = "verified"
        with self.assertRaises(EngineError):
            m.select_profile(bad)

    def test_read_diagnostics_explicit_full_read_scope_even_for_sample(self):
        p = self.csv("x\n1\nNA\nNA\n4\n")
        result = self.module().profile_table(p, max_rows=2)
        self.assertEqual(result["scope"]["kind"], "sample")
        self.assertEqual(self.col(result, "x")["missing"], 0)
        self.assertEqual(self.col(result, "x")["readDiagnostics"]["naMarkers"], 2)
        self.assertEqual(self.col(result, "x")["readDiagnostics"]["scope"], "full_read")
        self.assertEqual(result["readDiagnostics"]["scope"], "full_read")

    def test_all_version_and_reader_rule_changes_are_cache_bound(self):
        from killstata_econometrics_engine import tables
        p = self.csv("x\n1\n2\n"); m = self.module(); m.profile_table(p)
        baseline = m._calculator_versions(); expected = 1
        for name in ["engineVersion", "pythonVersion", "pandas", "numpy", "openpyxl", "xlrd", "pyarrow"]:
            changed = json.loads(canonical(baseline))
            (changed["libraries"] if name in changed["libraries"] else changed)[name] = "changed-" + name
            with patch.object(m, "_calculator_versions", return_value=changed):
                m.profile_table(p)
            expected += 1; self.assertEqual(len(self.cache_files()), expected)
        with patch.dict(tables._READ_RULES, {"conversion": "changed-conversion-rule"}):
            m.profile_table(p)
        expected += 1; self.assertEqual(len(self.cache_files()), expected)
        with patch.object(tables, "_decode", side_effect=lambda raw: (raw.decode("utf-8"), "utf-8")):
            changed = m.profile_table(p)
        self.assertEqual(changed["effectiveReadSpec"]["encoding"], "utf-8")
        self.assertEqual(len(self.cache_files()), expected + 1)

    def test_nested_cache_corruption_cannot_invent_diagnostics_or_suspicion_semantics(self):
        p = self.csv("id,Accper,x\nA,2020-12-31,1\nA,2020-06-30,2\n")
        m = self.module(); expected = m.profile_table(p)
        path = self.cache_files()[0]; good = json.loads(path.read_bytes())
        mutations = [lambda d: d["profile"]["columns"][0]["readDiagnostics"].update(labels=["forged"]),
                     lambda d: d["profile"]["suspicions"][0].update(ruleVersion="user_confirmed"),
                     lambda d: d["profile"]["suspicions"][0].update(observed={"authorized": True}),
                     lambda d: d["profile"]["columns"][0].update(topValues=[])]
        for mutation in mutations:
            doc = json.loads(canonical(good)); mutation(doc)
            doc["profileSHA256"] = hashlib.sha256(canonical(doc["profile"])).hexdigest()
            raw = canonical(doc); path.write_bytes(raw)
            with self.subTest(mutation=mutation), self.assertWarns(RuntimeWarning), patch.object(m, "_compute_profile", wraps=m._compute_profile) as compute:
                result = m.profile_table(p); compute.assert_called_once()
            self.assertEqual(canonical(result), canonical(expected)); self.assertEqual(path.read_bytes(), raw)

    def test_unknown_timezone_offsets_are_not_compared_as_local_date_strings(self):
        p = self.csv("date\n2020-01-01T00:00:00+14:00\n2019-12-31T23:00:00-12:00\n")
        result = self.module().profile_table(p, time_columns=["date"])
        self.assertEqual(result["timeCoverage"][0]["encoding"], "unparsed")
        self.assertEqual(result["timeCoverage"][0]["unparsed"], 2)
        self.assertIsNone(result["timeCoverage"][0]["min"])

    def test_datetime_without_timezone_has_explicit_encoding_and_coverage(self):
        p = self.csv("unit_id,date\nA,2020-01-01T00:00:00\nB,2020-01-02T12:00:00\nA,2020-01-02T12:00:00\n")
        result = self.module().profile_table(p, time_columns=["date"])
        t = result["timeCoverage"][0]
        self.assertEqual(t["encoding"], "datetime")
        self.assertEqual(t["parsed"], 3)
        self.assertEqual(t["entityCoverage"], [{"column": "unit_id", "entitiesObserved": 2, "periodsObserved": 2, "minEntitiesPerPeriod": 1, "maxEntitiesPerPeriod": 2, "entitiesInEveryObservedPeriod": 1}])

    def test_cache_symlinks_do_not_redirect_writes_into_inputs_or_replace_links(self):
        p = self.csv("x\n1\n2\n"); m = self.module()
        cache_root = Path.cwd() / ".ks-cache"
        cache_root.symlink_to(p.parent, target_is_directory=True)
        before = {v.name: v.read_bytes() for v in p.parent.iterdir() if v.is_file()}
        with warnings.catch_warnings(record=True) as diagnostics:
            warnings.simplefilter("always")
            result = m.profile_table(p)
        self.assertFalse((p.parent / "data-profile-v1").exists(), "cache symlink wrote a derived directory into original inputs")
        self.assertEqual(result["table"]["rows"], 2)
        self.assertEqual({v.name: v.read_bytes() for v in p.parent.iterdir() if v.is_file()}, before)
        self.assertTrue(diagnostics)
        cache_root.unlink(); m.profile_table(p)
        target = self.cache_files()[0]
        target.unlink(); target.symlink_to(p.parent / "nonexistent-cache")
        with self.assertWarns(RuntimeWarning):
            result = m.profile_table(p)
        self.assertTrue(target.is_symlink())
        self.assertEqual(result["table"]["rows"], 2)

    def test_signed_zero_uses_numeric_equivalence_without_mutating_reader_values(self):
        m = self.module()
        expected_top = [{"type": "number", "value": 0.0, "truncated": False, "count": 2},
                        {"type": "number", "value": 0.5, "truncated": False, "count": 1}]
        summaries = []
        for index, values in enumerate((["0", "-0", "0.5"], ["-0", "0", "0.5"], ["0.5", "-0", "0"])):
            p = self.csv("x\n" + "\n".join(values) + "\n", f"zero-{index}.csv")
            original = p.read_bytes()
            frame = read_table(p, cache=False, verbose=False)
            self.assertEqual(str(frame.x.dtype), "Float64")
            self.assertEqual(frame.x.nunique(), 2)
            negative = values.index("-0")
            self.assertEqual(math.copysign(1, float(frame.x.iloc[negative])), -1)
            cold = m.profile_table(p, key_candidates=[["x"]])
            hot = m.profile_table(p, key_candidates=[["x"]])
            fresh = m.profile_table(p, key_candidates=[["x"]], cache=False)
            column = self.col(cold, "x")
            self.assertEqual(column["uniqueNonMissing"], 2)
            self.assertEqual(column["topValues"], expected_top)
            self.assertNotIn(b"-0.0", canonical(column))
            self.assertEqual(cold["keyCandidates"][0]["duplicateRows"], 2)
            self.assertEqual(cold["keyCandidates"][0]["distinctNonNullKeys"], 2)
            self.assertEqual(canonical(cold), canonical(hot)); self.assertEqual(canonical(cold), canonical(fresh))
            summaries.append(canonical(column["numeric"]))
            self.assertEqual(p.read_bytes(), original)
            after = read_table(p, cache=False, verbose=False)
            self.assertEqual(math.copysign(1, float(after.x.iloc[negative])), -1)
        self.assertEqual(len(set(summaries)), 1)

    def test_other_reader_native_equivalence_remains_consistent_with_unique_counts(self):
        import datetime
        m = self.module()
        p = self.csv("number,text\n1,1\n1.0,1.0\n0.5,1\n")
        result = m.profile_table(p, read_options={"text_columns": ["text"]})
        number = self.col(result, "number"); text = self.col(result, "text")
        self.assertEqual((number["uniqueNonMissing"], len(number["topValues"])), (2, 2))
        self.assertEqual(number["topValues"][0]["count"], 2)
        self.assertEqual(text["topValues"], [{"type": "text", "value": "1", "truncated": False, "count": 2}, {"type": "text", "value": "1.0", "truncated": False, "count": 1}])
        p = self.root / "inputs" / "native-types.xlsx"
        wb = Workbook(); ws = wb.active; ws.title = "Data"
        ws.append(["date", "flag"])
        ws.append([datetime.date(2020, 1, 1), True])
        ws.append([datetime.datetime(2020, 1, 1), True])
        ws.append([datetime.datetime(2020, 1, 2), False]); wb.save(p)
        self.confirm(p, sheet="Data", headerRows=1, nameRow=1, namesMode="row", footerRows=0)
        frame = read_table(p, cache=False, verbose=False)
        result = m.profile_table(p)
        for name in ("date", "flag"):
            col = self.col(result, name)
            self.assertEqual(col["uniqueNonMissing"], frame[name].nunique())
            self.assertEqual(len(col["topValues"]), col["uniqueNonMissing"])
            self.assertEqual(sorted(v["count"] for v in col["topValues"]), [1, 2])

    def test_large_reader_examples_and_global_warnings_are_bounded_without_changing_receipt(self):
        p = self.csv("bad,safe\n1,A\n" + "Z" * 100000 + ",B\n")
        original = p.read_bytes(); m = self.module()
        frame = read_table(p, cache=False, verbose=False)
        raw_receipt = canonical(frame.attrs["read_receipt"])
        self.assertEqual(len(frame.attrs["read_receipt"]["columns"]["bad"]["unparsed"]["examples"][0]), 100000)
        self.assertGreater(len(frame.attrs["read_receipt"]["warnings"][0]), 100000)
        cold = m.profile_table(p); hot = m.profile_table(p); fresh = m.profile_table(p, cache=False)
        bad = self.col(cold, "bad")["readDiagnostics"]["unparsed"]
        self.assertTrue(all(len(value) <= 160 for value in bad["examples"]))
        self.assertEqual(bad["exampleSummary"], {"total": 1, "included": 1, "omitted": 0, "truncated": 1})
        self.assertTrue(all(len(value) <= 160 for value in cold["readDiagnostics"]["warnings"]))
        self.assertEqual(cold["readDiagnostics"]["warningSummary"], {"total": 1, "included": 1, "omitted": 0, "truncated": 1})
        selected = m.select_profile(cold, columns=["safe"], sections=["columns"])
        self.assertEqual(selected["readDiagnostics"]["warnings"], [])
        self.assertEqual(selected["readDiagnostics"]["warningSummary"], {"total": 1, "included": 0, "omitted": 1, "truncated": 0})
        self.assertEqual(selected["readDiagnostics"]["warningOmissionReason"], "column_selection")
        self.assertNotIn("Z" * 50, canonical(selected).decode())
        self.assertLess(len(canonical(selected)), 10000)
        self.assertEqual(canonical(cold), canonical(hot)); self.assertEqual(canonical(cold), canonical(fresh))
        self.assertEqual(canonical(frame.attrs["read_receipt"]), raw_receipt)
        self.assertEqual(p.read_bytes(), original)
        self.assertEqual(canonical(read_table(p, cache=False, verbose=False).attrs["read_receipt"]), raw_receipt)

    def test_warning_item_limits_record_omissions_and_selected_columns_keep_own_diagnostics(self):
        columns = ["bad" + str(i) for i in range(25)]
        p = self.csv(",".join(columns) + "\n" + ",".join(["1"] * 25) + "\n" + ",".join(["X" * 1000] * 25) + "\n")
        m = self.module(); result = m.profile_table(p)
        diagnostics = result["readDiagnostics"]
        self.assertEqual(len(diagnostics["warnings"]), 20)
        self.assertEqual(diagnostics["warningSummary"], {"total": 25, "included": 20, "omitted": 5, "truncated": 20})
        self.assertTrue(all(len(w) <= 160 for w in diagnostics["warnings"]))
        selected = m.select_profile(result, columns=["bad24"], sections=["columns"])
        self.assertEqual(selected["readDiagnostics"]["warnings"], [])
        self.assertEqual(selected["readDiagnostics"]["warningSummary"]["omitted"], 25)
        chosen = self.col(selected, "bad24")["readDiagnostics"]["unparsed"]
        self.assertEqual(chosen["count"], 1)
        self.assertEqual(chosen["exampleSummary"]["truncated"], 1)
        self.assertEqual(len(chosen["examples"][0]), 160)
