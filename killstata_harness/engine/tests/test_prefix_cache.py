"""真实有限变换的物化前缀复用；只用镜像.cache合成输入，不估计。"""
from copy import deepcopy
import hashlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import pandas as pd
import test_managed_data as fixtures
import test_data_changes_preview as preview_fixtures
from killstata_econometrics_engine.errors import EngineError


def encode(value):
    return (json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode()


class PrefixCacheTests(unittest.TestCase):
    csv = fixtures.ManagedDataTests.csv
    capture = fixtures.ManagedDataTests.capture
    plan = fixtures.ManagedDataTests.plan
    merge = staticmethod(fixtures.ManagedDataTests.merge)
    chain = preview_fixtures.PreviewTests.chain

    def setUp(self):
        cache = Path(__file__).resolve().parents[1] / ".cache"; cache.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=cache); self.addCleanup(self.temp.cleanup)
        self.workspace = Path(self.temp.name) / str(uuid4()); self.thread = str(uuid4()); self.run = str(uuid4())
        self.root = self.workspace / "inputs/.ks-managed" / self.run
        self.inputs = self.root / "inputs"; self.inputs.mkdir(parents=True); self.manifest = self.root / "manifest.json"
        (self.workspace / "repro").mkdir(); self.code = "b" * 64

    def module(self):
        name = "killstata_econometrics_engine.prefix_cache"
        self.assertIsNotNone(importlib.util.find_spec(name), "missing actual prefix cache manager")
        return importlib.import_module(name)

    def scope(self, plan, entries=(), source=None):
        old_root = self.root; self.run = str(uuid4()); self.root = self.workspace / "inputs/.ks-managed" / self.run
        self.inputs = self.root / "inputs"; shutil.copytree(old_root / "inputs", self.inputs)
        self.manifest = self.root / "manifest.json"; self.capture(plan["reads"])
        file = self.root / "preview-execution.json"; output = self.workspace / "repro" / ("preview-" + self.run)
        run = {"schema": "killstata_managed_preview", "version": 1, "workspaceId": self.workspace.name,
               "threadId": self.thread, "turnId": "local-preview", "preparedRunId": self.run,
               "codeSHA256": self.code, "spec": {"execution": plan}}
        file.write_bytes(encode(run))
        doc = {"schema": "killstata_prefix_cache_input", "version": 2, "workspaceId": self.workspace.name,
               "threadId": self.thread, "runId": self.run, "codeSHA256": self.code,
               "pythonSHA256": hashlib.sha256(Path(sys.executable).resolve().read_bytes()).hexdigest(), "entries": deepcopy(list(entries))}
        if entries:
            target = self.root / "prefix-cache"; target.mkdir()
            for entry in entries:
                for field in ("packet", "step"):
                    staged_file = target / Path(entry[field]["path"]).name
                    staged_file.write_bytes((source / entry[field]["path"]).read_bytes()); staged_file.chmod(0o444)
        sidecar = file.with_name("prefix-cache.json"); sidecar.write_bytes(encode(doc)); sidecar.chmod(0o444)
        return file, output, doc

    def prepare(self, plan, entries=(), source=None):
        file, output, _ = self.scope(plan, entries, source)
        manager = self.module().open_prefix_cache(file, output, self.code)
        changes = importlib.import_module("killstata_econometrics_engine.data_changes")
        data = importlib.import_module("killstata_econometrics_engine.managed_data")
        with patch.object(data, "_step", wraps=data._step) as step, \
             patch("killstata_econometrics_engine.managed_fit.fit_managed_feols", side_effect=AssertionError("preview fit")), \
             patch("killstata_econometrics_engine.save_result.save_result", side_effect=AssertionError("preview save")):
            prepared, preview = changes.prepare_managed_data_with_preview(self.manifest, plan, prefix_cache=manager)
        self.assertEqual(preview["status"], "ready", preview["error"])
        output.mkdir(); reference = manager.finish(preview); raw = (output / reference["path"]).read_bytes()
        self.assertEqual(reference, {"path": "prefix-cache.report.json", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        return prepared, preview, json.loads(raw), output, step.call_count

    def entries(self, preview, report):
        return [{"key": item["key"], "prefixHash": item["prefixHash"], "environmentSHA256": report["environmentSHA256"],
                 "packet": item["packet"], "step": item["step"],
                 "source": {"workspaceId": report["workspaceId"], "threadId": report["threadId"], "preparedRunId": report["runId"]}}
                for item in report["entries"] if item["status"] == "computed"]

    def test_actual_steps_four_zero_one_and_semantic_bytes_preserved(self):
        plan = self.chain(); changes = importlib.import_module("killstata_econometrics_engine.data_changes")
        old = changes.prepare_managed_data_with_preview(self.manifest, plan)
        prepared, preview, report, output, count = self.prepare(plan)
        self.assertEqual(count, 4); self.assertEqual(encode(old[1]), encode(preview)); entries = self.entries(preview, report)
        cached, same, reuse, _, count = self.prepare(plan, entries, output)
        self.assertEqual(count, 0); self.assertEqual(encode(same), encode(preview))
        pd.testing.assert_frame_equal(cached["data"], prepared["data"])
        self.assertEqual(cached["components"], prepared["components"]); self.assertEqual(cached["steps"], prepared["steps"])
        self.assertEqual([e["status"] for e in reuse["entries"]], ["reused"] * 4)
        changed = deepcopy(plan); changed["steps"][-1]["factor"] = .2
        actual, next_preview, next_report, _, count = self.prepare(changed, entries, output)
        self.assertEqual(count, 1); self.assertEqual(next_preview["steps"][:3], preview["steps"][:3])
        self.assertEqual([e["status"] for e in next_report["entries"]], ["reused"] * 3 + ["computed"])
        self.assertEqual(actual["data"]["x"].tolist(), [5., 15., 3., 5.])

    def test_missing_sidecar_keeps_old_path_and_environment_is_actual(self):
        plan = self.chain(); file, output, document = self.scope(plan)
        sidecar = file.with_name("prefix-cache.json"); sidecar.rename(sidecar.with_name("kept-prefix-cache.json"))
        self.assertIsNone(self.module().open_prefix_cache(file, output, self.code))
        _, _, report, _, count = self.prepare(plan); self.assertEqual(count, 4); environment = report["environment"]
        self.assertEqual(set(environment), {"pythonVersion", "pythonImplementation", "pythonSHA256", "platform", "pandasVersion", "numpyVersion", "variables"})
        self.assertEqual(environment["pythonVersion"], sys.version)
        self.assertEqual(report["environmentSHA256"], hashlib.sha256(encode(environment).rstrip(b"\n")).hexdigest())
        self.assertEqual(environment["pythonSHA256"], document["pythonSHA256"])
        self.assertEqual(set(environment["variables"]), set("PYTHONHASHSEED TZ LANG LC_ALL OMP_NUM_THREADS OPENBLAS_NUM_THREADS MKL_NUM_THREADS NUMEXPR_NUM_THREADS VECLIB_MAXIMUM_THREADS".split()))

    def test_current_proofs_reads_order_values_source_environment_never_false_hit(self):
        plan = self.chain(); _, preview, report, output, _ = self.prepare(plan); entries = self.entries(preview, report)
        data = importlib.import_module("killstata_econometrics_engine.managed_data"); reader = data.tables.read_table
        def value_change(source, **kwargs):
            frame = reader(source, **kwargs)
            if Path(source).name == "a.csv": frame.loc[0, "x"] = 1
            return frame
        with patch.object(data.tables, "read_table", side_effect=value_change):
            _, _, observed, _, count = self.prepare(plan, entries, output)
        self.assertEqual(count, 4); self.assertEqual([e["status"] for e in observed["entries"]], ["computed"] * 4)
        with patch.dict(os.environ, {"OMP_NUM_THREADS": "37"}):
            _, _, observed, _, count = self.prepare(plan, entries, output)
        self.assertEqual(count, 4); self.assertNotEqual(observed["environmentSHA256"], report["environmentSHA256"])
        reordered = deepcopy(plan); reordered["reads"].reverse()
        _, _, _, _, count = self.prepare(reordered, entries, output); self.assertEqual(count, 4)
        changed = deepcopy(plan); changed["steps"][2:] = [{**plan["steps"][3], "input": "f", "output": "v"}, {**plan["steps"][2], "input": "v", "output": "u"}]
        _, _, _, _, count = self.prepare(changed, entries, output); self.assertEqual(count, 2)
        self.csv("a.csv", "id,g,x,keep\n1,A,1,1\n2,A,100,1\n3,B,10,1\n4,B,30,1\n5,NA,NA,0\n")
        _, _, _, _, count = self.prepare(plan, entries, output); self.assertEqual(count, 4)
        self.csv("a.csv", "id,g,x,keep\n1,A,0,1\n2,A,100,1\n3,B,10,1\n4,B,30,1\n5,NA,NA,0\n")
        meta = self.inputs / ".ks-meta"; meta.mkdir()
        (meta / "a.csv.read.json").write_bytes(encode({"sha256": hashlib.sha256((self.inputs / "a.csv").read_bytes()).hexdigest(), "textColumns": ["g"]}))
        _, _, _, _, count = self.prepare(plan, entries, output); self.assertEqual(count, 4)

    def test_staged_bytes_permissions_paths_identity_key_rejected(self):
        plan = self.chain(); _, preview, report, output, _ = self.prepare(plan); entries = self.entries(preview, report)
        mutations = [lambda d: d.update(approved=True), lambda d: d.update(version=True),
                     lambda d: d.update(workspaceId=str(uuid4())), lambda d: d.update(threadId=str(uuid4())),
                     lambda d: d.update(runId=str(uuid4())), lambda d: d.update(codeSHA256="a" * 64),
                     lambda d: d.update(pythonSHA256="a" * 64), lambda d: d["entries"][0].update(key="a" * 64),
                     lambda d: d["entries"][0]["packet"].update(path="../outside.frame.json"),
                     lambda d: d["entries"][0].update(approved=True), lambda d: d["entries"][0]["step"].update(approved=True),
                     lambda d: d["entries"][0]["step"].update(bytes=-1),
                     lambda d: d["entries"][0]["step"].update(path="../outside.step.json"),
                     lambda d: d["entries"][0]["step"].update(sha256="a" * 64),
                     lambda d: d["entries"][0]["source"].update(approved=True), lambda d: d["entries"][0]["packet"].update(bytes=True)]
        for index, mutate in enumerate(mutations):
            file, target, doc = self.scope(plan, entries, output); mutate(doc); path = file.with_name("prefix-cache.json")
            path.chmod(0o644); path.write_bytes(encode(doc)); path.chmod(0o444)
            with self.subTest(mutate=index), self.assertRaises(EngineError): self.module().open_prefix_cache(file, target, self.code)
        for kind in ("writeable", "manifest_link", "packet_link", "packet_tamper", "ancestor_link", "step_link", "step_writeable"):
            file, target, _ = self.scope(plan, entries, output); path = file.with_name("prefix-cache.json"); packet = self.root / entries[0]["packet"]["path"]
            step = self.root / entries[0]["step"]["path"]
            if kind == "writeable": packet.chmod(0o644)
            elif kind == "step_writeable": step.chmod(0o644)
            elif kind in ("manifest_link", "packet_link", "step_link"):
                original = path if kind == "manifest_link" else step if kind == "step_link" else packet; kept = original.with_name("kept-" + original.name)
                original.rename(kept); original.symlink_to(kept)
            elif kind == "packet_tamper": packet.chmod(0o644); packet.write_bytes(packet.read_bytes() + b" "); packet.chmod(0o444)
            else:
                directory = packet.parent; kept = directory.with_name("kept-prefix-cache"); directory.rename(kept); directory.symlink_to(kept, target_is_directory=True)
            with self.subTest(kind=kind), self.assertRaises(EngineError): self.module().open_prefix_cache(file, target, self.code)

    def test_staged_changes_and_bad_packet_cannot_fall_back(self):
        plan = self.chain(); _, preview, report, output, _ = self.prepare(plan); entries = self.entries(preview, report)
        for kind in ("manifest", "packet", "ancestor", "step"):
            file, target, _ = self.scope(plan, entries, output); manager = self.module().open_prefix_cache(file, target, self.code)
            packet = self.root / entries[0]["packet"]["path"]
            if kind == "ancestor":
                directory = packet.parent; directory.rename(directory.with_name("kept-prefix-cache")); directory.mkdir()
                for entry in entries:
                    src = directory.with_name("kept-prefix-cache") / Path(entry["packet"]["path"]).name; shutil.copy2(src, directory / src.name)
            else:
                path = file.with_name("prefix-cache.json") if kind == "manifest" else self.root / entries[0]["step"]["path"] if kind == "step" else packet
                path.chmod(0o644); path.write_bytes(path.read_bytes() + b" "); path.chmod(0o444)
            with self.subTest(kind=kind), self.assertRaises(EngineError): manager.assert_current()
        file, target, doc = self.scope(plan, entries, output); path = self.root / entries[0]["packet"]["path"]; packet = json.loads(path.read_bytes())
        packet["columns"][0]["values"][0] = ["int64", "99"]; raw = encode(packet)
        path.chmod(0o644); path.write_bytes(raw); path.chmod(0o444); doc["entries"][0]["packet"].update(sha256=hashlib.sha256(raw).hexdigest(), bytes=len(raw))
        sidecar = file.with_name("prefix-cache.json"); sidecar.chmod(0o644); sidecar.write_bytes(encode(doc)); sidecar.chmod(0o444)
        manager = self.module().open_prefix_cache(file, target, self.code)
        changes = importlib.import_module("killstata_econometrics_engine.data_changes"); data = importlib.import_module("killstata_econometrics_engine.managed_data")
        with patch.object(data, "_step", side_effect=AssertionError("tamper fell back")) as step:
            prepared, failed = changes.prepare_managed_data_with_preview(self.manifest, plan, prefix_cache=manager)
        self.assertIsNone(prepared); self.assertEqual(failed["status"], "failed"); step.assert_not_called()

    def test_output_ancestor_replacement_refuses_report(self):
        plan = self.chain(); file, target, _ = self.scope(plan)
        manager = self.module().open_prefix_cache(file, target, self.code)
        changes = importlib.import_module("killstata_econometrics_engine.data_changes")
        _, preview = changes.prepare_managed_data_with_preview(self.manifest, plan, prefix_cache=manager)
        target.parent.rename(target.parent.with_name("kept-repro")); target.parent.mkdir(); target.mkdir()
        with self.assertRaises(EngineError): manager.finish(preview)
        self.assertFalse((target / "prefix-cache.report.json").exists())

    def test_valid_sidecar_above_two_mib_and_source_remains_provenance(self):
        plan = self.chain(); file, output, _ = self.scope(plan)
        sidecar = file.with_name("prefix-cache.json")
        sidecar.chmod(0o644); sidecar.write_bytes(sidecar.read_bytes() + b" " * (2 * 1024 * 1024)); sidecar.chmod(0o444)
        self.assertIsNotNone(self.module().open_prefix_cache(file, output, self.code))
        _, preview, report, output, _ = self.prepare(plan); entries = self.entries(preview, report)
        for entry in entries:
            entry["source"]["workspaceId"] = str(uuid4()); entry["source"]["threadId"] = str(uuid4())
        _, _, next_report, _, count = self.prepare(plan, entries, output)
        self.assertEqual(count, 0)
        self.assertEqual(next_report["entries"][0]["source"], entries[0]["source"])

    def test_resource_limit_and_unsupported_real_frame_stay_computed(self):
        plan = self.chain()
        with patch.object(self.module(), "MAX_CACHE_BYTES", 1):
            _, _, report, _, count = self.prepare(plan)
        self.assertEqual(count, 4)
        self.assertTrue(all(e["status"] == "uncached" and e["reason"] == "size_limit" and e["packet"] is None for e in report["entries"]))
        columns = ["x"] + [f"c{i}" for i in range(511)]
        self.csv("wide.csv", ",".join(columns) + "\n" + ",".join(["1"] * len(columns)) + "\n")
        wide = self.plan([{"name": "a", "inputName": "wide.csv"}],
                         [{"kind": "unit", "input": "a", "output": "u", "column": "x", "factor": 2, "from": "a", "to": "b"}], "u")
        actual, _, report, _, count = self.prepare(wide)
        self.assertEqual(count, 1); self.assertEqual(actual["data"]["x"].tolist(), [2])
        self.assertEqual((report["entries"][0]["status"], report["entries"][0]["reason"]), ("uncached", "unsupported_frame"))

    def test_reused_packets_share_budget_with_computed_suffix(self):
        plan = self.chain(); _, preview, report, output, cold_count = self.prepare(plan)
        self.assertEqual(cold_count, 4)
        self.assertEqual([entry["status"] for entry in report["entries"]], ["computed"] * 4)
        entries = self.entries(preview, report)[:3]
        reused_bytes = sum(entry["packet"]["bytes"] + entry["step"]["bytes"] for entry in entries); limit = reused_bytes + 1
        changed = deepcopy(plan); changed["steps"][-1]["factor"] = .2
        changes = importlib.import_module("killstata_econometrics_engine.data_changes")
        expected, expected_preview = changes.prepare_managed_data_with_preview(self.manifest, changed)
        with patch.object(self.module(), "MAX_CACHE_BYTES", limit):
            actual, observed, warm, _, count = self.prepare(changed, entries, output)
        self.assertEqual(count, 1); self.assertEqual(encode(observed), encode(expected_preview))
        pd.testing.assert_frame_equal(actual["data"], expected["data"])
        self.assertEqual([entry["status"] for entry in warm["entries"]], ["reused"] * 3 + ["uncached"])
        self.assertEqual((warm["entries"][-1]["reason"], warm["entries"][-1]["packet"], warm["entries"][-1]["step"]), ("size_limit", None, None))
        staged = {entry["key"]: entry["packet"]["bytes"] + entry["step"]["bytes"] for entry in entries}
        total = sum(staged[entry["key"]] if entry["status"] == "reused" else entry["packet"]["bytes"] + entry["step"]["bytes"] if entry["packet"] else 0
                    for entry in warm["entries"])
        self.assertLessEqual(total, limit)
        print(json.dumps({"warmStepCalls": count, "reportPairBytes": total, "limit": limit, "lastStatus": warm["entries"][-1]["status"]}))

    def test_native_step_bytes_survive_javascript_number_projection(self):
        plan = self.chain(); _, preview, report, output, _ = self.prepare(plan)
        def javascript_numbers(value):
            return json.loads(json.dumps(value, allow_nan=False), parse_float=lambda token: int(float(token)) if float(token).is_integer() else float(token))
        self.assertNotEqual(encode(javascript_numbers(preview)), encode(preview))
        entries = self.entries(preview, report); file, target, doc = self.scope(plan, entries, output)
        sidecar = file.with_name("prefix-cache.json")
        sidecar.chmod(0o644); sidecar.write_bytes(encode(javascript_numbers(doc))); sidecar.chmod(0o444)
        manager = self.module().open_prefix_cache(file, target, self.code)
        changes = importlib.import_module("killstata_econometrics_engine.data_changes")
        data = importlib.import_module("killstata_econometrics_engine.managed_data")
        with patch.object(data, "_step", wraps=data._step) as steps:
            actual, observed = changes.prepare_managed_data_with_preview(self.manifest, plan, prefix_cache=manager)
        self.assertEqual(observed["status"], "ready", observed["error"])
        self.assertEqual(steps.call_count, 0); self.assertEqual(encode(observed), encode(preview))
        self.assertIsNotNone(actual); self.assertEqual(report["version"], 2)
        for index, entry in enumerate(entries):
            raw = (output / entry["step"]["path"]).read_bytes()
            self.assertEqual(raw, encode(preview["steps"][index]))
            self.assertEqual(entry["step"]["sha256"], hashlib.sha256(raw).hexdigest())
            self.assertEqual(entry["step"]["bytes"], len(raw))
        target.mkdir(); reference = manager.finish(observed)
        reused = json.loads((target / reference["path"]).read_bytes())
        self.assertTrue(all(entry["step"] is None for entry in reused["entries"]))

    def test_native_step_json_schema_and_late_changes_are_rejected(self):
        plan = self.chain(); _, preview, report, output, _ = self.prepare(plan)
        semantic = deepcopy(preview["steps"][0]); invalid_fields = deepcopy(semantic); invalid_fields["approved"] = True
        negative = deepcopy(semantic); negative["changed"]["rows"] = -1
        for raw in (b"{", b'{"a":1,"a":2}', b'{"a":NaN}', b"\xff", encode(invalid_fields), encode(negative)):
            file, target, doc = self.scope(plan, self.entries(preview, report), output)
            reference = doc["entries"][0]["step"]; path = self.root / reference["path"]
            path.chmod(0o644); path.write_bytes(raw); path.chmod(0o444)
            reference.update(sha256=hashlib.sha256(raw).hexdigest(), bytes=len(raw))
            sidecar = file.with_name("prefix-cache.json"); sidecar.chmod(0o644); sidecar.write_bytes(encode(doc)); sidecar.chmod(0o444)
            with self.subTest(raw=raw[:30]), self.assertRaises(EngineError): self.module().open_prefix_cache(file, target, self.code)


if __name__ == "__main__": unittest.main()
