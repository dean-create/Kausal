"""固定小CSV的纯预览；不拟合、不写完成记录。"""
from copy import deepcopy
import importlib
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

import pandas as pd

import test_managed_data as fixtures


class PreviewTests(unittest.TestCase):
    setUp = fixtures.ManagedDataTests.setUp
    csv = fixtures.ManagedDataTests.csv
    capture = fixtures.ManagedDataTests.capture
    plan = fixtures.ManagedDataTests.plan
    merge = staticmethod(fixtures.ManagedDataTests.merge)

    def module(self):
        module = importlib.import_module("killstata_econometrics_engine.data_changes")
        self.assertTrue(callable(getattr(module, "preview_managed_data", None)), "missing A2 preview API")
        return module

    def preview(self, plan):
        return self.module().preview_managed_data(self.manifest, plan)

    def chain(self):
        self.csv("a.csv", "id,g,x,keep\n1,A,0,1\n2,A,100,1\n3,B,10,1\n4,B,30,1\n5,NA,NA,0\n")
        self.csv("b.csv", "key,z\n1,10\n2,20\n3,30\n4,40\n6,60\n")
        reads = [{"name": "a", "inputName": "a.csv"}, {"name": "b", "inputName": "b.csv"}]
        self.capture(reads)
        steps = [self.merge(),
                 {"kind": "filter", "input": "joined", "output": "f", "predicates": [{"column": "keep", "op": "eq", "value": 1}], "match": "all", "missing": "exclude"},
                 {"kind": "winsor", "input": "f", "output": "w", "columns": ["x"], "lower": .25, "upper": .75, "by": ["g"], "interpolation": "linear", "missing": "preserve"},
                 {"kind": "unit", "input": "w", "output": "u", "column": "x", "factor": .1, "from": "元", "to": "十元"}]
        return self.plan(reads, steps, "u")

    def test_four_steps_stats_cutoffs_compatibility_and_no_estimation(self):
        plan = self.chain(); before = {p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        md = importlib.import_module("killstata_econometrics_engine.managed_data")
        old = md.prepare_managed_data(self.manifest, plan)
        with patch("killstata_econometrics_engine.managed_fit.fit_managed_feols", side_effect=AssertionError("preview fit")), \
             patch("killstata_econometrics_engine.save_result.save_result", side_effect=AssertionError("preview save")):
            result = self.preview(plan)
        self.assertEqual(set(result), {"schema", "version", "status", "algorithmVersion", "plan", "planHash", "implementation", "reads", "steps", "final", "error"})
        self.assertEqual((result["schema"], result["version"], result["status"]), ("killstata_data_change_preview", 1, "ready"))
        self.assertIsNone(result["error"]); self.assertEqual(result, json.loads(json.dumps(result, allow_nan=False)))
        self.assertEqual([s["after"]["proof"]["rows"] for s in result["steps"]], [6, 4, 4, 4])
        self.assertEqual(result, self.preview(plan)); self.assertEqual(result["final"], result["steps"][-1]["after"])
        self.assertEqual(set(old), {"data", "components", "reads", "steps"})
        self.assertEqual(set(old["steps"][0]), {"index", "parameters", "before", "after", "changed"})
        self.assertEqual(old["data"]["x"].tolist(), [2.5, 7.5, 1.5, 2.5])
        for index, step in enumerate(result["steps"]):
            self.assertEqual(step["parameters"], plan["steps"][index]); self.assertEqual(step["changed"], old["steps"][index]["changed"])
            self.assertEqual(step["after"]["proof"]["lineage"], old["steps"][index]["after"]["lineage"])
            self.assertEqual(step["directInputs"][0]["proof"], next(iter(step["before"].values()))["proof"])
        stats = result["final"]["statistics"]; self.assertEqual(stats["scope"], "full_frame")
        self.assertEqual(stats["units"], {"status": "changed", "count": 4, "keys": ["x"]})
        self.assertEqual(result["reads"][0]["state"]["statistics"]["units"], {"status": "unknown", "count": None, "keys": None})
        self.assertEqual(result["steps"][2]["after"]["statistics"]["units"], {"status": "unknown", "count": None, "keys": None})
        self.assertTrue(all("readDiagnostics" not in c for c in stats["columns"]))
        self.assertNotIn("sourcePosition", json.dumps([s["before"] for s in result["steps"]]))
        cutoffs = result["steps"][2]["effective"]["cutoffs"][0]["groups"]
        self.assertEqual([(g["values"][0]["value"], g["lower"]["value"], g["upper"]["value"], g["rows"]) for g in cutoffs], [("A", 25., 75., 2), ("B", 15., 25., 2)])
        self.assertEqual({p: p.read_bytes() for p in before}, before)
        repeat = md.prepare_managed_data(self.manifest, plan)
        self.assertEqual(repeat["steps"], old["steps"]); pd.testing.assert_frame_equal(repeat["data"], old["data"])

    def test_prefix_binds_values_parameters_order_and_preserves_unchanged_prefix(self):
        plan = self.chain(); first = self.preview(plan)
        changed = deepcopy(plan); changed["steps"][-1]["factor"] = .2; second = self.preview(changed)
        self.assertEqual(first["steps"][:3], second["steps"][:3]); self.assertNotEqual(first["steps"][3]["prefixHash"], second["steps"][3]["prefixHash"])
        reordered_steps = deepcopy(plan)
        reordered_steps["steps"][2:] = [{**plan["steps"][3], "input": "f", "output": "v"}, {**plan["steps"][2], "input": "v", "output": "u"}]
        new_order = self.preview(reordered_steps)
        self.assertEqual(first["steps"][:2], new_order["steps"][:2]); self.assertNotEqual(first["steps"][2]["prefixHash"], new_order["steps"][2]["prefixHash"])
        with patch.object(self.module(), "fingerprint_frame", wraps=self.module().fingerprint_frame) as proof:
            third = self.preview(plan)
        self.assertTrue(proof.called); self.assertEqual(third, first)
        md = importlib.import_module("killstata_econometrics_engine.managed_data"); reader = md.tables.read_table
        def changed_frame(source, **kwargs):
            frame = reader(source, **kwargs)
            if Path(source).name == "a.csv": frame.loc[0, "x"] = 1
            return frame
        with patch.object(md.tables, "read_table", side_effect=changed_frame): same_identity = self.preview(plan)
        self.assertEqual(first["reads"][0]["receipt"], same_identity["reads"][0]["receipt"])
        self.assertEqual(first["reads"][0]["state"]["proof"]["lineage"], same_identity["reads"][0]["state"]["proof"]["lineage"])
        self.assertNotEqual(first["steps"][0]["prefixHash"], same_identity["steps"][0]["prefixHash"])
        self.csv("a.csv", "id,g,x,keep\n1,A,1,1\n2,A,100,1\n3,B,10,1\n4,B,30,1\n5,NA,NA,0\n"); self.capture(plan["reads"])
        changed_value = self.preview(plan)
        self.assertEqual(changed_value["final"]["proof"]["rows"], first["final"]["proof"]["rows"])
        self.assertTrue(all(a["prefixHash"] != b["prefixHash"] for a, b in zip(first["steps"], changed_value["steps"])))
        reversed_plan = deepcopy(plan); reversed_plan["reads"].reverse(); self.capture(reversed_plan["reads"])
        reordered = self.preview(reversed_plan)
        self.assertNotEqual(changed_value["planHash"], reordered["planHash"])
        self.assertNotEqual(changed_value["steps"][0]["prefixHash"], reordered["steps"][0]["prefixHash"])

    def test_nullable_duplicate_key_failure_keeps_before_and_no_approvable_after(self):
        reads = [{"name": "a", "inputName": "a.csv"}, {"name": "b", "inputName": "b.csv"}]
        self.csv("a.csv", "id,x\n1,1\nNA,2\n"); self.csv("b.csv", "key,z\nNA,5\n2,6\n"); self.capture(reads)
        plan = self.plan(reads, [self.merge()], "joined"); result = self.preview(plan)
        self.assertEqual(result["status"], "ready"); self.assertEqual(len(result["final"]["mapping"]), 3)
        self.assertEqual(sum(all(v is not None for v in row) for row in result["final"]["mapping"]), 1)
        self.assertEqual(sum(v is None for row in result["final"]["mapping"] for v in row), 2)
        self.csv("a.csv", "id,x\n1,1\n1,2\nNA,3\n"); self.capture(reads); failed = self.preview(plan)
        self.assertEqual(failed["status"], "failed"); self.assertIsNone(failed["final"]); self.assertEqual(failed["steps"], [])
        self.assertEqual((failed["error"]["stepIndex"], failed["error"]["parameters"]), (0, plan["steps"][0]))
        key = failed["error"]["before"]["a"]["statistics"]["keys"][0]
        self.assertEqual((key["duplicateRows"], key["nullKeyRows"]), (2, 1))
        self.assertTrue(key["examples"][0]["mapping"][0].startswith("row:v2:"))
        self.assertNotIn("after", failed["error"])

    def test_preview_bytes_are_deterministic_across_hash_seeds(self):
        plan = self.chain()
        script = ("import hashlib,json,sys;from killstata_econometrics_engine.data_changes import preview_managed_data;"
                  "value=preview_managed_data(sys.argv[1],json.loads(sys.argv[2]));"
                  "print(hashlib.sha256(json.dumps(value,sort_keys=True,ensure_ascii=False,allow_nan=False).encode()).hexdigest())")
        digests = [subprocess.check_output([sys.executable, "-c", script, str(self.manifest), json.dumps(plan)],
                                          env={**os.environ, "PYTHONHASHSEED": str(seed)}, text=True).strip() for seed in (1, 2, 3)]
        self.assertEqual(len(set(digests)), 1, "preview source order depends on hash seed")

    def test_self_merge_and_expansion_count_original_ids_per_physical_row(self):
        self.csv("a.csv", "id,x\n1,1\n2,2\n"); reads = [{"name": "a", "inputName": "a.csv"}]; self.capture(reads)
        merge = self.merge(left="a", right="a"); merge["rightOn"] = ["id"]; merge["suffixes"] = ["_l", "_r"]
        result = self.preview(self.plan(reads, [merge], "joined")); delta = result["steps"][0]["identityDelta"]
        self.assertEqual(delta["semantics"], "source_row_per_physical_row_inputs_max_union")
        self.assertEqual([(s["retained"], s["removed"], s["expanded"], s["afterOccurrences"]) for s in delta["sources"]], [(2, 0, 0, 2)])
        self.csv("a.csv", "id,x\n1,1\n1,2\n2,3\n"); self.capture(reads); merge["relationship"] = "many_to_many"
        result = self.preview(self.plan(reads, [merge], "joined")); source = result["steps"][0]["identityDelta"]["sources"][0]
        self.assertEqual((source["retained"], source["removed"], source["expanded"], source["afterOccurrences"]), (3, 0, 4, 7))

    def test_unstable_source_failed_and_programming_errors_are_not_diagnostics(self):
        plan = self.chain(); md = importlib.import_module("killstata_econometrics_engine.managed_data"); real = md.tables.read_table
        def mutate(source, **kwargs):
            frame = real(source, **kwargs)
            if Path(source).name == "b.csv": self.csv("a.csv", "id,g,x,keep\n1,A,8,1\n")
            return frame
        with patch.object(md.tables, "read_table", side_effect=mutate): result = self.preview(plan)
        self.assertEqual((result["status"], result["final"], result["error"]["code"]), ("failed", None, "DATA_SNAPSHOT_UNSTABLE"))
        self.assertIsNone(result["error"]["stepIndex"]); self.assertTrue(result["error"]["before"])
        plan = self.chain()
        with patch.object(md, "_step", side_effect=RuntimeError("programmer failure")):
            with self.assertRaisesRegex(RuntimeError, "programmer failure"): self.preview(plan)

    def test_preview_cleaning_primitives_and_multi_unit_delta(self):
        self.csv("a.csv", "id,amt,wt\n1,\"1,000\",2\n1,\"1,000\",2\n2,\"2,000\",4\n3,bad,6\n")
        reads = [{"name": "a", "inputName": "a.csv"}]; self.capture(reads)
        steps = [
            {"kind": "coerce_numeric", "input": "a", "output": "c", "columns": ["amt"], "on_error": "null", "strip_commas": True},
            {"kind": "pad_code", "input": "c", "output": "p", "columns": ["id"], "width": 3, "fillchar": "0", "side": "left"},
            {"kind": "deduplicate", "input": "p", "output": "d", "subset": ["id"], "keep": "first", "missing": "preserve", "order_by": []},
            {"kind": "dropna", "input": "d", "output": "n", "subset": ["amt"], "how": "any"},
            {"kind": "unit", "input": "n", "output": "u1", "column": "amt", "factor": 0.001, "from": "元", "to": "千元"},
            {"kind": "unit", "input": "u1", "output": "u2", "column": "wt", "factor": 0.5, "from": "kg", "to": "pair"},
        ]
        result = self.preview(self.plan(reads, steps, "u2"))
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["steps"][3]["after"]["statistics"]["units"], {"status": "unknown", "count": None, "keys": None})
        self.assertEqual(result["steps"][4]["after"]["statistics"]["units"], {"status": "changed", "count": 2, "keys": ["amt"]})
        self.assertEqual(result["final"]["statistics"]["units"], {"status": "changed", "count": 4, "keys": ["amt", "wt"]})


if __name__ == "__main__": unittest.main()
