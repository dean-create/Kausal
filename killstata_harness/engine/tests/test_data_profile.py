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
        return list((Path.cwd() / ".ks-cache" / "data-profile-v2").glob("*.json"))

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
            if name == "synthetic_panel_predictors.csv":
                self.assertFalse(profile["suspicions"])
            else:
                self.assertEqual([s["code"] for s in profile["suspicions"]], ["extreme_outliers"])
                self.assertEqual(profile["suspicions"][0]["column"], "y")
        self.assertEqual(len(keys[0] & keys[1]), 48)
        self.assertEqual(keys[1] - keys[0], {("U9999", 2015), ("U9999", 2016)})

    def test_numeric_hand_oracle_top_five_and_reader_diagnostics(self):
        p = self.csv("x,code,label\n1,0001,b\n2,0002,a\n3,0003,b\n4,0004,a\nNA,0005,c\n")
        m = self.module(); result = m.profile_table(p)
        x = self.col(result, "x")
        self.assertEqual((x["observed"], x["missing"], x["uniqueNonMissing"], x["nonFinite"]), (5, 1, 4, 0))
        self.assertEqual(x["numeric"], {"n": 4, "arithmetic": "float64", "min": 1.0, "q25": 1.75, "median": 2.5, "q75": 3.25, "max": 4.0, "mean": 2.5, "std": math.sqrt(5 / 3)})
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
        self.assertEqual([s["code"] for s in clean["suspicions"]], ["constant_or_near_constant"])
        self.assertEqual(clean["suspicions"][0]["observed"]["kind"], "constant")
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
            self.assertEqual(reader.call_args.kwargs["cache"], True)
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
        for f in (Path.cwd() / ".ks-cache").glob("*.parquet"):
            f.unlink()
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
        self.assertFalse((p.parent / "data-profile-v2").exists(), "cache symlink wrote a derived directory into original inputs")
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

    def native_profile(self, values, *, dtype="Int64"):
        import pandas as pd
        m = self.module()
        p = self.csv("unit_id,keep\n" + "".join(f"{'' if value is None else value},1\n" for value in values))
        # 只隔离reader尚待另一切片修复的转换；receipt仍取真实源读取，来源认证不提升。
        frame = read_table(p, cache=False, verbose=False)
        frame["unit_id"] = pd.Series(values, dtype=dtype)
        with patch.object(m, "read_table", return_value=frame):
            return m.profile_table(p, key_candidates=[["unit_id"]], cache=False)

    def test_profile_v2_preserves_adjacent_int64_observations_and_duplicate_examples(self):
        m = self.module()
        result = self.native_profile([9007199254740992, 9007199254740993, None])
        col = self.col(result, "unit_id")
        self.assertEqual(result["version"], 2)
        self.assertEqual(result["calculator"]["version"], "2.0.0")
        self.assertEqual((col["uniqueNonMissing"], col["missing"]), (2, 1))
        self.assertEqual(col["topValues"], [
            {"type": "integer", "value": "9007199254740992", "truncated": False, "count": 1},
            {"type": "integer", "value": "9007199254740993", "truncated": False, "count": 1}])
        self.assertEqual((col["numeric"]["min"], col["numeric"]["max"]), ("9007199254740992", "9007199254740993"))
        self.assertEqual(col["numeric"]["arithmetic"], "float64")
        self.assertEqual(result["keyCandidates"][0]["duplicateRows"], 0)
        duplicate = self.native_profile([9007199254740993, 9007199254740993, 9007199254740992])
        key = duplicate["keyCandidates"][0]
        self.assertEqual((key["duplicateRows"], key["distinctNonNullKeys"]), (2, 2))
        self.assertEqual([e["values"][0] for e in key["examples"]], [
            {"type": "integer", "value": "9007199254740993", "truncated": False}] * 2)
        self.assertEqual(m.select_profile(result, columns=["unit_id"])["columns"][0]["topValues"], col["topValues"])
        self.assertEqual(result["evidence"]["sourceAuthentication"], "unverified")
        canonical(result)

    def test_int64_extrema_remain_exact_while_float64_summaries_allow_rounded_bounds(self):
        m = self.module()
        for values in [[-(2**63), 2**63 - 1, None], [2**63 - 1, 2**63 - 1],
                       [9007199254740993, 9007199254740993], [-(2**63), -(2**63)]]:
            with self.subTest(values=values):
                result = self.native_profile(values)
                summary = self.col(result, "unit_id")["numeric"]
                observed = [value for value in values if value is not None]
                self.assertEqual(summary["min"], str(min(observed)))
                self.assertEqual(summary["max"], str(max(observed)))
                self.assertEqual(summary["arithmetic"], "float64")
                self.assertTrue(all(value is None or isinstance(value, (int, float)) for key, value in summary.items() if key not in {"min", "max", "arithmetic"}))
                m.select_profile(result)

    def test_exact_float64_integer_observations_get_lossless_integer_encoding(self):
        result = self.native_profile([10000000000000000.0, 0.5], dtype="Float64")
        col = self.col(result, "unit_id")
        self.assertEqual(col["numeric"]["max"], "10000000000000000")
        self.assertEqual(col["numeric"]["min"], 0.5)
        self.assertIn({"type": "integer", "value": "10000000000000000", "truncated": False, "count": 1}, col["topValues"])
        self.assertIsInstance(col["numeric"]["mean"], float)

    def test_profile_v2_rejects_malformed_integer_tags_and_unsafe_exact_numbers(self):
        m = self.module()
        result = self.native_profile([9007199254740992, 9007199254740993])
        for value in ["+9007199254740993", "09007199254740993", "9007199254740993.0", "9e15", "900719925474099٣", " 9007199254740993", "-0", "0", "1", "9007199254740991", str(2**63), str(-(2**63)-1), "9" * 10000, 9007199254740993, True, None]:
            for location in ("top", "min"):
                if location == "min" and value is None: continue  # min/max契约允许null。
                with self.subTest(value=str(value)[:40], location=location):
                    bad = json.loads(canonical(result))
                    col = self.col(bad, "unit_id")
                    if location == "top": col["topValues"][0].update(value=value)
                    else: col["numeric"]["min"] = value
                    with self.assertRaises(EngineError): m.select_profile(bad)
        changes = [lambda d: self.col(d, "unit_id")["topValues"][0].update(type="number", value=9007199254740992),
                   lambda d: self.col(d, "unit_id")["topValues"][0].update(truncated=True),
                   lambda d: self.col(d, "unit_id")["numeric"].update(min=9007199254740992),
                   lambda d: self.col(d, "unit_id")["numeric"].pop("arithmetic", None),
                   lambda d: self.col(d, "unit_id")["numeric"].update(arithmetic="decimal"),
                   lambda d: d.update(version=1)]
        for change in changes:
            bad = json.loads(canonical(result)); change(bad)
            with self.subTest(change=change), self.assertRaises(EngineError): m.select_profile(bad)
        duplicate = self.native_profile([9007199254740993, 9007199254740993])
        duplicate["keyCandidates"][0]["examples"][0]["values"][0].update(type="number", value=9007199254740992)
        with self.assertRaises(EngineError): m.select_profile(duplicate)
        ordinary = m.profile_table(self.csv("x\n1\n2\n3\n"), cache=False)
        for update in [{"q25": 0.5}, {"q75": 3.5}, {"q25": 2.75, "median": 2.0}, {"min": 4, "max": 3}]:
            bad = json.loads(canonical(ordinary)); self.col(bad, "x")["numeric"].update(update)
            with self.subTest(update=update), self.assertRaises(EngineError): m.select_profile(bad)

    def test_profile_v2_keeps_precision_fallback_diagnostics_when_columns_selected(self):
        import pandas as pd
        m = self.module(); p = self.csv("unit_id,keep\n9007199254740993,1\n0.5,2\n")
        frame = read_table(p, cache=False, verbose=False)
        frame["unit_id"] = pd.Series(["9007199254740993", "0.5"], dtype="string")
        reason = {"count": 1, "reasons": ["float64_precision_loss"]}
        frame.attrs["read_receipt"]["columns"]["unit_id"]["precisionPreservedAsText"] = reason
        frame.attrs["read_receipt"]["warnings"].append("unit_id precision preserved as text")
        with patch.object(m, "read_table", return_value=frame): result = m.profile_table(p, cache=False)
        selected = m.select_profile(result, columns=["unit_id"], sections=["columns"])
        self.assertEqual(selected["readDiagnostics"]["warnings"], [])
        self.assertEqual(self.col(selected, "unit_id")["logicalType"], "text")
        self.assertEqual(self.col(selected, "unit_id")["readDiagnostics"]["precisionPreservedAsText"], reason)
        self.assertIsNone(self.col(result, "keep")["readDiagnostics"]["precisionPreservedAsText"])
        for value in [{"count": 3, "reasons": ["float64_precision_loss"]}, {"count": 1, "reasons": ["confirmed"]},
                      {"count": True, "reasons": ["float64_precision_loss"]}, {"count": 1, "reasons": []},
                      {"count": 1, "reasons": ["float64_precision_loss", "float64_precision_loss"]}]:
            bad = json.loads(canonical(result)); self.col(bad, "unit_id")["readDiagnostics"]["precisionPreservedAsText"] = value
            with self.subTest(value=value), self.assertRaises(EngineError): m.select_profile(bad)

    def test_profile_v2_isolates_old_cache_and_rejects_v1_documents_without_overwriting(self):
        m = self.module(); p = self.csv("x\n1\n2\n")
        old = Path.cwd() / ".ks-cache/data-profile-v1/old.json"; old.parent.mkdir(parents=True)
        old.write_bytes(b'{"schema":"killstata_data_profile_cache","version":1,"profile":{"version":1}}\n')
        old_bytes = old.read_bytes(); expected = m.profile_table(p)
        new = list((Path.cwd() / ".ks-cache/data-profile-v2").glob("*.json"))
        self.assertEqual(len(new), 1)
        doc = json.loads(new[0].read_bytes()); self.assertEqual(doc["version"], 2)
        with patch.object(m, "_compute_profile", side_effect=AssertionError("v2 cache should skip stats")):
            self.assertEqual(canonical(m.profile_table(p)), canonical(expected))
        doc["version"] = 1; raw = canonical(doc); new[0].write_bytes(raw)
        with self.assertWarns(RuntimeWarning), patch.object(m, "_compute_profile", wraps=m._compute_profile) as compute:
            self.assertEqual(canonical(m.profile_table(p)), canonical(expected)); compute.assert_called_once()
        self.assertEqual(new[0].read_bytes(), raw)
        self.assertEqual(old.read_bytes(), old_bytes)

    def test_composite_key_examples_do_not_coerce_int64_through_float_row_dtype(self):
        import pandas as pd
        m = self.module(); p = self.csv("unit_id,x\n9007199254740993,0.5\n9007199254740993,0.5\n")
        frame = read_table(p, cache=False, verbose=False)
        frame["unit_id"] = pd.Series([9007199254740993, 9007199254740993], dtype="Int64")
        with patch.object(m, "read_table", return_value=frame):
            result = m.profile_table(p, key_candidates=[["unit_id", "x"]], cache=False)
        key = result["keyCandidates"][0]
        self.assertEqual(key["duplicateRows"], 2)
        for example in key["examples"]:
            self.assertEqual(example["values"], [{"type": "integer", "value": "9007199254740993", "truncated": False},
                                               {"type": "number", "value": 0.5, "truncated": False}])

    def test_six_dim_suspicions_positive_negative_and_selection(self):
        m = self.module()
        # 1. numeric_sentinel_codes (+ negative clean column)
        p_sent = self.csv("x,clean\n1,1\n2,2\n-999,3\n9999,4\n-9999,5\n99999,6\n", "sentinels.csv")
        r_sent = m.profile_table(p_sent, cache=False)
        sent = [s for s in r_sent["suspicions"] if s["code"] == "numeric_sentinel_codes"]
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]["column"], "x")
        self.assertEqual(sent[0]["observed"]["sentinels"], {"-9999": 1, "-999": 1, "9999": 1, "99999": 1})
        self.assertEqual(sent[0]["observed"]["totalSentinelRows"], 4)

        # 2. extreme_outliers (+ negative <20 rows and symmetric wide non-skewed values)
        small_out = self.csv("x\n" + "\n".join(["10"] * 18 + ["100000"]), "small.csv")
        self.assertFalse([s for s in m.profile_table(small_out, cache=False)["suspicions"] if s["code"] == "extreme_outliers"])
        big_out = self.csv("x,sym\n" + "\n".join([f"{10 + (i % 3)},{1 if i % 2 == 0 else 1000000}" for i in range(25)] + ["5000,1"]), "outliers.csv")
        r_out = m.profile_table(big_out, cache=False)
        out = [s for s in r_out["suspicions"] if s["code"] == "extreme_outliers"]
        self.assertEqual([s["column"] for s in out], ["x"])
        self.assertEqual(out[0]["observed"]["upperOutliers"], 1)

        # 3. panel_time_gap (global gap + per-entity interior gap, plus contiguous negative)
        p_gap = self.csv(
            "unit_id,year,val\n"
            "A,2018,1\nA,2020,2\n"
            "B,2018,3\nB,2020,4\n"
            "A,2023,5\n",
            "gap.csv",
        )
        r_gap = m.profile_table(p_gap, cache=False)
        gaps = [s for s in r_gap["suspicions"] if s["code"] == "panel_time_gap"]
        self.assertEqual(len(gaps), 1)
        self.assertEqual(gaps[0]["observed"]["globalYearGaps"], [[2018, 2020], [2020, 2023]])
        self.assertGreaterEqual(gaps[0]["observed"]["entityInteriorGapCount"], 2)
        p_ent_gap = self.csv("unit_id,year,val\nA,2018,1\nA,2020,2\nB,2018,3\nB,2019,4\nB,2020,5\n", "ent_gap.csv")
        r_ent_gap = m.profile_table(p_ent_gap, cache=False)
        ent_gaps = [s for s in r_ent_gap["suspicions"] if s["code"] == "panel_time_gap"]
        self.assertEqual(len(ent_gaps), 1)
        self.assertEqual(ent_gaps[0]["observed"]["globalYearGaps"], [])
        self.assertEqual(ent_gaps[0]["observed"]["entityInteriorGapCount"], 1)
        p_contig = self.csv("unit_id,year,val\nA,2020,1\nA,2021,2\nB,2020,3\nB,2021,4\n", "contig.csv")
        self.assertFalse([s for s in m.profile_table(p_contig, cache=False)["suspicions"] if s["code"] == "panel_time_gap"])

        # 4. constant_or_near_constant (all_missing, constant, near_constant >= 0.99 when n>=20)
        p_const = self.csv(
            "all_na,same,near,varied\n"
            + "\n".join([f"NA,7,1,{i}" for i in range(99)] + ["NA,7,2,99"]),
            "const.csv",
        )
        r_const = m.profile_table(p_const, cache=False)
        const_map = {s["column"]: s["observed"]["kind"] for s in r_const["suspicions"] if s["code"] == "constant_or_near_constant"}
        self.assertEqual(const_map, {"all_na": "all_missing", "same": "constant", "near": "near_constant"})

        # 5. entity_id_drift (whitespace + case collision vs clean free-text notes with normal spaces)
        p_drift = self.csv(
            "firm_id,notes\n"
            " acme ,normal prose with spaces\n"
            "ACME,another regular sentence\n"
            "beta,third normal note\n",
            "drift.csv",
        )
        r_drift = m.profile_table(p_drift, cache=False)
        drift = [s for s in r_drift["suspicions"] if s["code"] == "entity_id_drift"]
        self.assertEqual([s["column"] for s in drift], ["firm_id"])
        self.assertGreater(drift[0]["observed"]["trimmedWhitespaceCount"], 0)
        self.assertEqual(drift[0]["observed"]["collisionGroupCount"], 1)

        # select_profile filters suspicions by column and rejects invalid suspicions
        chosen = m.select_profile(r_const, columns=["same"], sections=["columns", "suspicions"])
        self.assertEqual([s["column"] for s in chosen["suspicions"]], ["same"])
        bad = json.loads(canonical(r_sent))
        bad["suspicions"][0]["observed"] = {"authorized": True}
        with self.assertRaises(EngineError):
            m.select_profile(bad)
        bad_code = json.loads(canonical(r_sent))
        bad_code["suspicions"][0]["code"] = "unknown_code"
        with self.assertRaises(EngineError):
            m.select_profile(bad_code)

    def test_multi_entity_panel_time_gap_exceeding_n_and_long_entity_names(self):
        m = self.module()
        p_multi = self.csv(
            "firm_id,company_id,unit_id,year,x\n"
            "F1,C1,U1,2018,1\n"
            "F1,C1,U1,2020,2\n"
            "F2,C2,U2,2018,3\n"
            "F2,C2,U2,2020,4\n"
            "F3,C3,U3,2018,5\n"
            "F3,C3,U3,2020,6\n",
            "multi_gap.csv",
        )
        prof = m.profile_table(p_multi, cache=False)
        gaps = [s for s in prof["suspicions"] if s["code"] == "panel_time_gap"]
        self.assertEqual(len(gaps), 1)
        self.assertEqual(gaps[0]["observed"]["entityInteriorGapCount"], 9)
        self.assertEqual(prof["scope"]["observedRows"], 6)
        selected = m.select_profile(prof, columns=["year"], sections=["timeCoverage", "suspicions"])
        self.assertEqual(len([s for s in selected["suspicions"] if s["code"] == "panel_time_gap"]), 1)

        # Long entity column name (>=40 chars) must not merge distinct entity values via label[:40] truncation
        long_col = "province_region_district_county_company_id"
        p_long = self.csv(
            f"{long_col},firm_id,year,x\n"
            "A,F1,2018,1\n"
            "A,F1,2020,2\n"
            "B,F2,2019,3\n"
            "B,F2,2021,4\n",
            "long_entity_gap.csv",
        )
        prof_long = m.profile_table(p_long, cache=False)
        long_gaps = [s for s in prof_long["suspicions"] if s["code"] == "panel_time_gap"]
        self.assertEqual(len(long_gaps), 1)
        self.assertEqual(long_gaps[0]["observed"]["entityInteriorGapCount"], 4)

    def test_tier5_astral_unicode_utf16_truncation_text_columns_drift_and_pre1000_iso_date(self):
        m = self.module()

        def utf16_len(s: str) -> int:
            return sum(2 if ord(ch) > 0xFFFF else 1 for ch in s)

        # 1) Astral emoji strings in values and unparsed examples stay <= 160 UTF-16 code units
        emoji_text = "😀" * 170
        p_emoji = self.csv(f"txt,mix\n{emoji_text},1\n{emoji_text},{emoji_text}\n", "emoji.csv")
        prof_emoji = m.profile_table(p_emoji, cache=False)
        self.assertEqual(utf16_len(self.col(prof_emoji, "txt")["topValues"][0]["value"]), 160)
        self.assertTrue(self.col(prof_emoji, "txt")["topValues"][0]["truncated"])
        unparsed_ex = self.col(prof_emoji, "mix")["readDiagnostics"]["unparsed"]["examples"][0]
        self.assertEqual(utf16_len(unparsed_ex), 160)
        self.assertEqual(self.col(prof_emoji, "mix")["readDiagnostics"]["unparsed"]["exampleSummary"]["truncated"], 1)
        m.select_profile(prof_emoji)

        # 2) text_columns records trimmedWhitespace / innerWhitespace so entity_id_drift fires
        p_ws = self.csv('firm_id,x\n" 001 ",1\n"001",2\n"002",3\n', "ws_text_col.csv")
        prof_ws = m.profile_table(p_ws, read_options={"text_columns": ["firm_id"]}, cache=False)
        ws_drift = [s for s in prof_ws["suspicions"] if s["code"] == "entity_id_drift"]
        self.assertEqual(len(ws_drift), 1)
        self.assertEqual(ws_drift[0]["column"], "firm_id")
        self.assertGreaterEqual(ws_drift[0]["observed"]["trimmedWhitespaceCount"], 1)

        # 3) Valid iso_date before year 1000 does not fail _valid_profile
        p_iso = self.csv("unit_id,date,x\nA,0999-12-31,1\nA,2020-12-31,2\n", "iso_999.csv")
        prof_iso = m.profile_table(p_iso, cache=False)
        gaps = [s for s in prof_iso["suspicions"] if s["code"] == "panel_time_gap"]
        self.assertEqual(len(gaps), 1)
        self.assertEqual(gaps[0]["observed"]["globalYearGaps"], [[999, 2020]])

    def test_tier5_r18_float64_out_of_int64_preserves_float_while_keeping_int64_exact(self):
        import pandas as pd
        m = self.module()

        def profile_float_col(values):
            p = self.csv("unit_id,keep\n1.0,1\n2.5,1\n")
            frame = read_table(p, cache=False, verbose=False)
            frame["unit_id"] = pd.Series(values, dtype="Float64")
            with patch.object(m, "read_table", return_value=frame):
                return m.profile_table(p, key_candidates=[["unit_id"]], cache=False)

        result = profile_float_col([1e20, 2.5])
        col = self.col(result, "unit_id")
        self.assertEqual(col["numeric"]["max"], 1e20)
        self.assertIsInstance(col["numeric"]["max"], float)
        self.assertIn({"type": "number", "value": 1e20, "truncated": False, "count": 1}, col["topValues"])
        m.select_profile(result)

        # Negative values < -(2**63) also survive _valid_profile as float
        neg_res = profile_float_col([-1e20, 2.5])
        neg_col = self.col(neg_res, "unit_id")
        self.assertEqual(neg_col["numeric"]["min"], -1e20)
        m.select_profile(neg_res)

        # Raw floats inside [-(2**63), 2**63) above _SAFE_INTEGER still fail _exact_number_valid (must be string integer)
        self.assertFalse(m._exact_number_valid(9007199254740992.0))
        self.assertFalse(m._exact_number_valid(10000000000000000.0))
        self.assertFalse(m._exact_number_valid(2**63))
        self.assertFalse(m._exact_number_valid("100000000000000000000"))
        self.assertTrue(m._exact_number_valid(1e20))
        self.assertTrue(m._exact_number_valid(-1e20))

    def test_binary_dummy_skips_extreme_outliers_while_continuous_still_flags(self):
        m = self.module()
        rows = ["treat,const_col,y"]
        for i in range(100):
            treat = 1 if i < 5 else 0
            y = 1000.0 if i == 0 else float(i % 10 + 1)
            rows.append(f"{treat},0,{y}")
        p = self.csv("\n".join(rows) + "\n", "binary_dummy.csv")
        prof = m.profile_table(p, cache=False)
        outlier_cols = [s["column"] for s in prof["suspicions"] if s["code"] == "extreme_outliers"]
        const_cols = [s["column"] for s in prof["suspicions"] if s["code"] == "constant_or_near_constant"]
        self.assertNotIn("treat", outlier_cols)
        self.assertNotIn("const_col", outlier_cols)
        self.assertIn("y", outlier_cols)
        self.assertIn("const_col", const_cols)

    def test_wave3_chinese_staggered_did_detection_and_no_false_alarms(self):
        m = self.module()
        # 1. 政策实施年份（队列编码）+ 是否试点城市（分组虚拟变量）：应识别交错 DID，且不误报二元/零膨胀/共线假警报
        rows = ["企业代码,年份,城市,是否试点城市,政策实施年份,绿色专利申请数,企业规模"]
        for i in range(1, 25):
            if i <= 8:
                pilot, cohort = 1, 2018
            elif i <= 16:
                pilot, cohort = 1, 2019
            else:
                pilot, cohort = 0, 0
            city = f"城市{i % 6}"
            for yr in range(2016, 2022):
                patents = 5 + (yr - 2016) + (2 if cohort and yr >= cohort else 0)
                size = round(20.0 + 0.1 * i + 0.05 * (yr - 2016), 3)
                rows.append(f"{i:06d},{yr},{city},{pilot},{cohort},{patents},{size}")
        p = self.csv("\n".join(rows) + "\n", "cn_staggered_did.csv")
        prof = m.profile_table(p, cache=False)
        traits = prof["dynamicTraits"]
        stag = traits["staggeredTreatment"]
        self.assertIsNotNone(stag)
        self.assertEqual(stag["treatmentColumn"], "政策实施年份")
        self.assertEqual(stag["entityColumn"], "企业代码")
        self.assertEqual(stag["timeColumn"], "年份")
        self.assertEqual(stag["cohorts"], [2018, 2019])
        self.assertEqual(stag["cohortCount"], 2)
        dep_names = {d["column"] for d in traits["dependentCandidates"]}
        self.assertNotIn("是否试点城市", dep_names)
        self.assertNotIn("政策实施年份", dep_names)
        self.assertFalse(any(d["isBinary"] or d["zeroInflated"] for d in traits["dependentCandidates"]))
        self.assertEqual(traits["collinearPairs"], [])

        # 2. 中文时变 0/1 处理列（如「是否实施试点」）同样识别交错处理
        rows_bin = ["企业代码,年份,是否实施试点,产出"]
        for i in range(1, 13):
            cohort = 2018 if i <= 4 else (2020 if i <= 8 else None)
            for yr in range(2017, 2022):
                tr = 1 if (cohort is not None and yr >= cohort) else 0
                rows_bin.append(f"{i:04d},{yr},{tr},{10.0 + i + yr * 0.1:.2f}")
        p_bin = self.csv("\n".join(rows_bin) + "\n", "cn_time_varying_did.csv")
        prof_bin = m.profile_table(p_bin, cache=False)
        stag_bin = prof_bin["dynamicTraits"]["staggeredTreatment"]
        self.assertIsNotNone(stag_bin)
        self.assertEqual(stag_bin["treatmentColumn"], "是否实施试点")
        self.assertEqual(stag_bin["cohorts"], [2018, 2020])
        self.assertNotIn("是否实施试点", {d["column"] for d in prof_bin["dynamicTraits"]["dependentCandidates"]})

        # 3. 队列年份列以 NaN 编码 never-treated 时，neverTreatedUnits 须计入 NaN 对照组而非误报 0
        rows_nan = ["firm_id,year,first_treat,y"]
        for firm, gvar in [("F1", "2018"), ("F2", "2019"), ("F3", ""), ("F4", "")]:
            for yr in range(2016, 2021):
                rows_nan.append(f"{firm},{yr},{gvar},{10.0 + yr * 0.1:.2f}")
        p_nan = self.csv("\n".join(rows_nan) + "\n", "cohort_nan_never_treated.csv")
        prof_nan = m.profile_table(p_nan, cache=False)
        stag_nan = prof_nan["dynamicTraits"]["staggeredTreatment"]
        self.assertIsNotNone(stag_nan)
        self.assertEqual(stag_nan["treatmentColumn"], "first_treat")
        self.assertEqual(stag_nan["cohorts"], [2018, 2019])
        self.assertEqual(stag_nan["treatedUnits"], 2)
        self.assertEqual(stag_nan["neverTreatedUnits"], 2)
