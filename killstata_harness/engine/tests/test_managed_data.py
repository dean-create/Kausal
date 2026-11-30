"""固定reader及有限数据计划；只用本测试生成的公开CSV/Excel。"""
from copy import deepcopy
import hashlib
import importlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import pandas as pd
from openpyxl import Workbook

from killstata_econometrics_engine.errors import EngineError

MODEL = {"engine": "pyfixest.feols@0.60.0", "intercept": True, "weights": None, "vcov": "HC1",
         "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}, "fixef_rm": "singleton", "collin_tol": 1e-9}


class ManagedDataTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).parent); self.addCleanup(self.temp.cleanup)
        self.workspace = Path(self.temp.name).absolute() / str(uuid4())
        self.run = str(uuid4()); self.root = self.workspace / "inputs/.ks-managed" / self.run; self.inputs = self.root / "inputs"
        self.inputs.mkdir(parents=True); self.manifest = self.root / "manifest.json"

    def api(self):
        name = "killstata_econometrics_engine.managed_data"
        self.assertIsNotNone(importlib.util.find_spec(name), "managed data preparation API is missing")
        return importlib.import_module(name)

    def csv(self, name, content):
        file = self.inputs / name; file.write_text(content, encoding="utf-8"); return file

    def capture(self, reads):
        records = []
        for name in dict.fromkeys(r["inputName"] for r in reads):
            def fingerprint(file):
                data = file.read_bytes(); return {"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
            spec = self.inputs / ".ks-meta" / (name + ".read.json")
            records.append({"inputName": name, **fingerprint(self.inputs / name), "confirmation": fingerprint(spec) if spec.exists() else None, "effectiveReadSHA256": None})
        value = {"schema": "killstata_managed_inputs", "version": 1, "status": "prepared", "workspaceId": self.workspace.name,
                 "workspaceRoot": str(self.workspace), "runId": self.run, "reads": reads, "inputs": records}
        self.manifest.write_text(json.dumps(value) + "\n"); return value

    def plan(self, reads, steps=(), data=None):
        return {"version": 1, "reads": reads, "steps": list(steps), "data": data or reads[0]["name"], "model": deepcopy(MODEL)}

    def prepare(self, plan):
        return self.api().prepare_managed_data(self.manifest, plan)

    def reject(self, plan):
        with self.assertRaises(EngineError): self.prepare(plan)

    @staticmethod
    def merge(left="a", right="b", output="joined", how="outer"):
        return {"kind": "merge", "left": left, "right": right, "output": output, "leftOn": ["id"], "rightOn": ["key"],
                "relationship": "one_to_one", "how": how, "suffixes": ["", "_right"]}

    def test_multicsv_outer_and_left_keep_every_source_and_actual_receipts(self):
        self.csv("a.csv", "id,y\n1,2\n2,4\n"); self.csv("b.csv", "key,x\n2,10\n3,20\n")
        reads = [{"name": "a", "inputName": "a.csv"}, {"name": "b", "inputName": "b.csv"}]; self.capture(reads)
        for how, counts in [("outer", [1, 1]), ("left", [0, 1])]:
            result = self.prepare(self.plan(reads, [self.merge(how=how)], "joined"))
            self.assertEqual([c[1] for c in result["components"]], ["a", "b"])
            self.assertEqual(result["steps"][0]["after"]["lineage"]["missing_counts"], counts)
            self.assertEqual(len(result["data"]), 3 if how == "outer" else 2)
            for read, component in zip(result["reads"], result["components"]):
                receipt = read["receipt"]; self.assertFalse(receipt["fromCache"])
                self.assertEqual(receipt["sha256"], hashlib.sha256((self.inputs / read["inputName"]).read_bytes()).hexdigest())
                self.assertEqual(receipt["rowIdentity"]["namespace"], component[2])
                self.assertEqual(len(receipt["rowIdentity"]["readSha256"]), 64)
                for value in result["data"][component[0]].dropna(): self.assertTrue(value.startswith("row:v2:" + component[2] + ":"))

    def test_valid_xlsx_confirmation_and_input_bytes_unchanged(self):
        file = self.inputs / "panel.xlsx"; wb = Workbook(); ws = wb.active; ws.title = "数据"; ws.append(["id", "y"]); ws.append(["001", 2]); wb.save(file)
        meta = self.inputs / ".ks-meta"; meta.mkdir(); source = file.read_bytes()
        spec = {"sha256": hashlib.sha256(source).hexdigest(), "sheet": "数据", "headerRows": 1, "nameRow": 1, "namesMode": "row", "footerRows": 0,
                "textColumns": ["id"], "textColumnIndexes": [0], "confirmedBy": "user"}
        confirmation = meta / "panel.xlsx.read.json"; confirmation.write_text(json.dumps(spec))
        reads = [{"name": "panel", "inputName": "panel.xlsx"}]; self.capture(reads); before = confirmation.read_bytes()
        result = self.prepare(self.plan(reads)); self.assertEqual(result["data"]["id"].tolist(), ["001"])
        receipt = result["reads"][0]["receipt"]; self.assertTrue(receipt["confirmedByUser"])
        self.assertNotEqual(receipt["rowIdentity"]["readSha256"], hashlib.sha256(before).hexdigest())
        self.assertEqual(file.read_bytes(), source); self.assertEqual(confirmation.read_bytes(), before)

    def test_filter_missing_kleene_semantics_and_typed_exact_integer_date(self):
        self.csv("a.csv", "id,x,z,big,date\n1,1,NA,9007199254740992,2020-01-01\n2,NA,2,9007199254740993,2020-01-02\n3,3,3,9007199254740994,2020-01-03\n")
        reads = [{"name": "a", "inputName": "a.csv"}]; self.capture(reads)
        step = {"kind": "filter", "input": "a", "output": "f", "predicates": [{"column": "x", "op": "gt", "value": 1}, {"column": "z", "op": "gt", "value": 1}], "match": "all", "missing": "include"}
        self.assertEqual(self.prepare(self.plan(reads, [step], "f"))["data"]["id"].tolist(), [2, 3])
        step["missing"] = "exclude"; self.assertEqual(self.prepare(self.plan(reads, [step], "f"))["data"]["id"].tolist(), [3])
        step["predicates"] = [{"column": "big", "op": "eq", "value": {"type": "integer", "value": "9007199254740993"}}, {"column": "date", "op": "ge", "value": {"type": "date", "value": "2020-01-02"}}]
        self.assertEqual(self.prepare(self.plan(reads, [step], "f"))["data"]["id"].tolist(), [2])
        for value in [9007199254740993, {"type": "integer", "value": "01"}, {"type": "integer", "value": str(2**63)}, {"type": "date", "value": "2020-02-30"}]:
            step["predicates"] = [{"column": "big", "op": "eq", "value": value}]; self.reject(self.plan(reads, [step], "f"))

    def test_group_winsor_unit_records_value_changes_without_mutating_inputs(self):
        source = self.csv("a.csv", "id,g,x\n1,A,0\n2,A,100\n3,B,10\n4,B,30\n5,NA,NA\n"); before = source.read_bytes()
        reads = [{"name": "a", "inputName": "a.csv"}]; self.capture(reads)
        winsor = {"kind": "winsor", "input": "a", "output": "w", "columns": ["x"], "lower": 0.25, "upper": 0.75, "by": ["g"], "interpolation": "linear", "missing": "preserve"}
        unit = {"kind": "unit", "input": "w", "output": "u", "column": "x", "factor": 0.1, "from": "元", "to": "十元"}
        result = self.prepare(self.plan(reads, [winsor, unit], "u"))
        self.assertEqual(result["data"]["x"].iloc[:4].tolist(), [2.5, 7.5, 1.5, 2.5]); self.assertTrue(pd.isna(result["data"]["x"].iloc[4]))
        self.assertEqual([s["changed"]["cells"] for s in result["steps"]], [4, 4]); self.assertEqual(source.read_bytes(), before)
        self.assertEqual(result["steps"][0]["before"]["a"]["lineage"]["set_hash"], result["steps"][0]["after"]["lineage"]["set_hash"])

    def test_reject_wrong_manifest_sha_confirmation_paths_and_identity_collision(self):
        self.csv("a.csv", "id,x\n1,2\n"); reads = [{"name": "a", "inputName": "a.csv"}]; value = self.capture(reads); plan = self.plan(reads)
        for mutate in [lambda v: v.update(approved=True), lambda v: v["inputs"][0].update(sha256="0"*64), lambda v: v["reads"][0].update(inputName="../a.csv"), lambda v: v.update(workspaceRoot=str(self.workspace.parent))]:
            wrong = deepcopy(value); mutate(wrong); self.manifest.write_text(json.dumps(wrong)); self.reject(plan)
        self.manifest.write_text(json.dumps(value))
        for invalid in ("\0", self.manifest.parent / "../manifest.json", 1):
            with self.assertRaises(EngineError): self.api().prepare_managed_data(invalid, plan)
        file = self.inputs / "a.csv"; file.rename(self.inputs / "kept.csv"); file.symlink_to(self.inputs / "kept.csv"); self.reject(plan)
        file.unlink(); file.write_text("__ks_managed_row_a,x\n1,2\n"); self.capture(reads); self.reject(plan)
        file.write_text("id,x\n1,2\n"); meta = self.inputs / ".ks-meta"; meta.mkdir()
        (meta / "a.csv.read.json").write_text(json.dumps({"sha256": "f"*64})); self.capture(reads); self.reject(plan)

    def test_reject_unknown_steps_references_identity_use_and_implicit_cast(self):
        self.csv("a.csv", "id,x\n1,text\n1,text2\n"); self.csv("b.csv", "key,x\n1,2\n")
        reads = [{"name": "a", "inputName": "a.csv"}, {"name": "b", "inputName": "b.csv"}]; self.capture(reads)
        steps = [{"kind": "exec", "input": "a", "output": "f", "code": "raise Exception()"}, self.merge(), {"kind": "filter", "input": "missing", "output": "f", "predicates": [{"column": "x", "op": "eq", "value": "text"}], "match": "all", "missing": "exclude"},
                 {"kind": "unit", "input": "a", "output": "f", "column": "x", "factor": 2, "from": "a", "to": "b"},
                 {"kind": "filter", "input": "a", "output": "f", "predicates": [{"column": "__ks_managed_row_a", "op": "not_missing"}], "match": "all", "missing": "exclude"}]
        for step in steps: self.reject(self.plan(reads, [step], step["output"]))
        plan = self.plan(reads); plan["model"]["extra"] = True; self.reject(plan)
        self.csv("a.csv", "id,x\n1.5,2\n"); self.capture(reads); self.reject(self.plan(reads, [self.merge()], "joined"))

    def test_all_sources_and_specs_rechecked_after_real_reader_calls(self):
        reads = [{"name": "a", "inputName": "a.csv"}, {"name": "b", "inputName": "b.csv"}]
        self.csv("b.csv", "id,x\n1,3\n"); meta = self.inputs / ".ks-meta"; meta.mkdir()
        spec = meta / "a.csv.read.json"
        for kind in ("source", "confirmation"):
            self.csv("a.csv", "id,x\n1,2\n")
            spec.write_text(json.dumps({"sha256": hashlib.sha256((self.inputs / "a.csv").read_bytes()).hexdigest(), "headerRows": 1}))
            self.capture(reads); module = self.api(); real = module.tables.read_table; changed = False
            def intercept(source, **kwargs):
                nonlocal changed
                result = real(source, **kwargs)
                if Path(source).name == "b.csv":
                    if kind == "source": self.csv("a.csv", "id,x\n1,9\n")
                    else: spec.write_text(spec.read_text() + " ")
                    changed = True
                return result
            with patch.object(module.tables, "read_table", side_effect=intercept): self.reject(self.plan(reads))
            self.assertTrue(changed)

    def test_precision_invalid_steps_and_all_identity_roles_reject(self):
        self.csv("a.csv", "id,x,g\n1,1.5,A\n2,2.5,B\n")
        reads = [{"name": "a", "inputName": "a.csv"}]; self.capture(reads)
        predicate = {"kind": "filter", "input": "a", "output": "f", "predicates": [{"column": "x", "op": "eq", "value": {"type": "integer", "value": "9007199254740993"}}], "match": "all", "missing": "exclude"}
        self.reject(self.plan(reads, [predicate], "f"))
        for malformed in [{"kind": "unit", "input": "a", "output": "f", "column": "x", "factor": True, "from": "a", "to": "b"},
                          {"kind": "unit", "input": "a", "output": "f", "column": "x", "factor": 2, "from": "a", "to": "b", "extra": True},
                          {"kind": "unit", "input": "a", "output": "a", "column": "x", "factor": 2, "from": "a", "to": "b"}]: self.reject(self.plan(reads, [malformed], malformed["output"]))
        reserved = "__ks_managed_row_a"
        for step in [self.merge(left="a", right="a"),
                     {"kind": "winsor", "input": "a", "output": "f", "columns": [reserved], "lower": 0, "upper": 1, "by": [], "interpolation": "linear", "missing": "preserve"},
                     {"kind": "winsor", "input": "a", "output": "f", "columns": ["x"], "lower": 0, "upper": 1, "by": [reserved], "interpolation": "linear", "missing": "preserve"}]:
            if step["kind"] == "merge": step["leftOn"] = [reserved]; step["rightOn"] = [reserved]
            self.reject(self.plan(reads, [step], step["output"]))
        unit = {"kind": "unit", "input": "a", "output": "f", "column": "id", "factor": 4096, "from": "a", "to": "b"}
        self.csv("a.csv", "id,x\n4503599627370496,1\n"); self.capture(reads); self.reject(self.plan(reads, [unit], "f"))

    def test_coerce_numeric_pad_code_deduplicate_dropna_and_lineage(self):
        self.csv(
            "a.csv",
            "id,amt,code,keep_score,val\n"
            "001,\"1,234\",7,10,100\n"
            "001,\"2,000\",7,20,200\n"
            "2,bad,42,5,300\n"
            "3,NA,NA,1,NA\n",
        )
        reads = [{"name": "a", "inputName": "a.csv"}]; self.capture(reads)
        steps = [
            {"kind": "coerce_numeric", "input": "a", "output": "c", "columns": ["amt"], "on_error": "null", "strip_commas": True},
            {"kind": "pad_code", "input": "c", "output": "p", "columns": ["id", "code"], "width": 4, "fillchar": "0", "side": "left"},
            {"kind": "deduplicate", "input": "p", "output": "d", "subset": ["id"], "keep": "first", "missing": "preserve", "order_by": [{"column": "keep_score", "ascending": False}]},
            {"kind": "dropna", "input": "d", "output": "clean", "subset": ["amt", "val"], "how": "any"},
        ]
        res = self.prepare(self.plan(reads, steps, "clean"))
        out = res["data"]
        self.assertEqual(str(out["amt"].dtype), "Int64")
        self.assertEqual(str(out["id"].dtype), "string")
        self.assertEqual(out["id"].tolist(), ["0001"])
        self.assertEqual(out["amt"].tolist(), [2000])
        self.assertEqual(out["code"].tolist(), ["0007"])
        # coerce_numeric changed 3 non-NA string cells ("1,234", "2,000", "bad")
        self.assertEqual(res["steps"][0]["changed"]["columns"]["amt"], 3)
        # pad_code changed 3 cells in "id" ("001"->"0001" x2, "2"->"0002", "3"->"0003" = 4!) + 3 non-NA in "code" = 7 cells
        self.assertEqual(res["steps"][1]["changed"]["cells"], 7)
        self.assertEqual(res["steps"][2]["changed"]["cells"], 0)
        self.assertEqual(res["steps"][3]["changed"]["cells"], 0)
        # Negative: coerce_numeric on_error="raise" rejects unparseable
        bad_coerce = {"kind": "coerce_numeric", "input": "a", "output": "bad", "columns": ["amt"], "on_error": "raise", "strip_commas": True}
        self.reject(self.plan(reads, [bad_coerce], "bad"))
        # Negative: pad_code rejects negative numbers
        self.csv("neg.csv", "id,x\n-1,10\n")
        self.capture([{"name": "a", "inputName": "neg.csv"}])
        self.reject(self.plan([{"name": "a", "inputName": "neg.csv"}], [{"kind": "pad_code", "input": "a", "output": "bad", "columns": ["id"], "width": 4, "fillchar": "0", "side": "left"}], "bad"))

    def test_evaluate_and_enforce_quality_gate(self):
        m = self.api()
        df = pd.DataFrame({
            "firm": ["A", "B", "C", "D"],
            "year": [2020, 2020, 2020, 2020],
            "y": pd.Series([1.0, 2.0, 3.0, 4.0], dtype="Float64"),
            "x": pd.Series([10, 20, 30, 40], dtype="Int64"),
        })
        ok = m.evaluate_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["firm", "year"], start_rows=5)
        self.assertEqual(ok["status"], "passed"); self.assertFalse(ok["blocked"])

        # Excessive loss blocked unless acknowledged
        loss_blocked = m.evaluate_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["firm", "year"], start_rows=10)
        self.assertEqual(loss_blocked["status"], "blocked"); self.assertTrue(loss_blocked["blocked"])
        with self.assertRaises(EngineError):
            m.enforce_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["firm", "year"], start_rows=10)
        loss_ack = m.evaluate_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["firm", "year"], start_rows=10, acknowledge_sample_loss=True)
        self.assertEqual(loss_ack["status"], "warning"); self.assertFalse(loss_ack["blocked"]); self.assertTrue(loss_ack["acknowledged"])

        # Duplicate key blocked
        dup_df = pd.concat([df, df.iloc[[0]]], ignore_index=True)
        dup_gate = m.evaluate_quality_gate(dup_df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["firm", "year"])
        self.assertTrue(dup_gate["blocked"])
        self.assertTrue(any(c["code"] == "key_uniqueness" and c["status"] == "blocked" for c in dup_gate["checks"]))

        # Non-numeric model column blocked
        str_df = df.copy(); str_df["x"] = pd.Series(["1", "2", "3", "4"], dtype="string")
        str_gate = m.evaluate_quality_gate(str_df, model_columns=["y", "x"], numeric_columns=["y", "x"])
        self.assertTrue(str_gate["blocked"])
        self.assertTrue(any(c["code"] == "model_columns_valid" and c["status"] == "blocked" for c in str_gate["checks"]))

        # Zero sample blocked (model_columns_valid must not report empty frame as all_missing)
        empty_gate = m.evaluate_quality_gate(df.iloc[0:0], model_columns=["y", "x"], numeric_columns=["y", "x"])
        self.assertTrue(empty_gate["blocked"])
        self.assertTrue(any(c["code"] == "non_zero_sample" and c["status"] == "blocked" for c in empty_gate["checks"]))
        self.assertTrue(any(c["code"] == "model_columns_valid" and c["status"] == "passed" for c in empty_gate["checks"]))

        # object-dtype fe/cluster with float("inf"), complex(1, 2), or arbitrary non-primitive object is blocked
        ok_fe = df.copy()
        ok_fe["fe"] = pd.Series(["F1", "F2", "F1", "F2"], dtype="object")
        self.assertFalse(m.evaluate_quality_gate(ok_fe, model_columns=["y", "x", "fe"], numeric_columns=["y", "x"])["blocked"])
        for bad_val in [float("inf"), float("-inf"), complex(1, 2), object()]:
            bad_fe = df.copy()
            bad_fe["fe"] = pd.Series(["F1", bad_val, "F2", "F3"], dtype="object")
            bad_gate = m.evaluate_quality_gate(bad_fe, model_columns=["y", "x", "fe"], numeric_columns=["y", "x"])
            self.assertTrue(bad_gate["blocked"], f"Expected block for {bad_val!r}")
            col_check = next(c for c in bad_gate["checks"] if c["code"] == "model_columns_valid")
            self.assertEqual(col_check["status"], "blocked")
            self.assertEqual(col_check["details"]["invalidOtherColumns"], ["fe"])

    def test_coerce_numeric_underscore_and_pad_code_whitespace_and_composite_key_check(self):
        m = self.api()
        self.csv("edge.csv", "id,amt,y\n\"  \",1_000,10\n7,200,20\n")
        reads = [{"name": "a", "inputName": "edge.csv"}]; self.capture(reads)
        # coerce_numeric rejects Python underscore numeric literal under on_error="raise"
        self.reject(self.plan(reads, [{"kind": "coerce_numeric", "input": "a", "output": "bad", "columns": ["amt"], "on_error": "raise", "strip_commas": True}], "bad"))
        # coerce_numeric converts "1_000" to pd.NA under on_error="null", and pad_code turns "  " into pd.NA instead of "000"
        res = self.prepare(self.plan(reads, [
            {"kind": "coerce_numeric", "input": "a", "output": "c", "columns": ["amt"], "on_error": "null", "strip_commas": True},
            {"kind": "pad_code", "input": "c", "output": "p", "columns": ["id"], "width": 3, "fillchar": "0", "side": "left"},
        ], "p"))
        self.assertTrue(pd.isna(res["data"]["amt"].iloc[0]))
        self.assertEqual(res["data"]["amt"].iloc[1], 200)
        self.assertTrue(pd.isna(res["data"]["id"].iloc[0]))
        self.assertEqual(res["data"]["id"].iloc[1], "007")

        # check_composite_key_uniqueness detects duplicate (firm, year) and passes after deduplicate
        self.csv("panel.csv", "firm,year,y,x\n1,2020,10,1\n1,2020,11,2\n2,2020,12,3\n2,2021,13,4\n")
        p_reads = [{"name": "a", "inputName": "panel.csv"}]; self.capture(p_reads)
        dup_res = m.check_composite_key_uniqueness(self.manifest, self.plan(p_reads), ["firm", "year"])
        self.assertFalse(dup_res["unique"])
        self.assertEqual(dup_res["duplicateRows"], 2)
        self.assertEqual(dup_res["nullKeyRows"], 0)
        dedup_plan = self.plan(p_reads, [{"kind": "deduplicate", "input": "a", "output": "d", "subset": ["firm", "year"], "keep": "first", "missing": "preserve", "order_by": []}], "d")
        ok_res = m.check_composite_key_uniqueness(self.manifest, dedup_plan, ["firm", "year"])
        self.assertTrue(ok_res["unique"])
        self.assertEqual(ok_res["duplicateRows"], 0)

    def test_tier5_coerce_numeric_rejects_non_ascii_unicode_digits(self):
        self.csv("unicode_num.csv", "id,val\n1,１２３\n2,٢٣\n3,456\n")
        reads = [{"name": "a", "inputName": "unicode_num.csv"}]
        self.capture(reads)

        res = self.prepare(self.plan(reads, [{"kind": "coerce_numeric", "input": "a", "output": "c", "columns": ["val"], "on_error": "null", "strip_commas": True}], "c"))
        vals = res["data"]["val"].tolist()
        self.assertTrue(pd.isna(vals[0]))
        self.assertTrue(pd.isna(vals[1]))
        self.assertEqual(vals[2], 456)

        self.reject(self.plan(reads, [{"kind": "coerce_numeric", "input": "a", "output": "bad", "columns": ["val"], "on_error": "raise", "strip_commas": True}], "bad"))


if __name__ == "__main__": unittest.main()
