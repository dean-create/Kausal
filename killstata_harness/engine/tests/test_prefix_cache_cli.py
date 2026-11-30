"""固定CLI的真实Python往返；执行封装只替换fit/save，不新增库拟合。"""
from copy import deepcopy
import hashlib
import importlib
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

import test_prefix_cache as fixtures
from killstata_econometrics_engine.errors import EngineError

_SCRIPT = '''
import importlib,json,sys
from unittest.mock import patch
from test_managed_execution_preview import ManagedExecutionPreviewTests as F
from test_result_schema import v2
mode=sys.argv[1]; data=importlib.import_module("killstata_econometrics_engine.managed_data")
fitter=importlib.import_module("killstata_econometrics_engine.managed_fit")
writer=importlib.import_module("killstata_econometrics_engine.save_result")
entry=importlib.import_module("killstata_econometrics_engine.managed_"+mode)
def poison(*a,**k): raise AssertionError("unexpected preview fit/save")
with patch.object(data,"_step",wraps=data._step) as steps, patch.object(fitter,"fit_managed_feols",side_effect=poison if mode=="preview" else F.fake_fit) as fit, patch.object(writer,"save_result",side_effect=poison if mode=="preview" else lambda *a,**k:v2()) as save:
    status=entry.main(sys.argv[2:])
    print(json.dumps({"stepCalls":steps.call_count,"interceptedFitCalls":fit.call_count,"interceptedSaveCalls":save.call_count,"actualLibraryFits":0}),file=sys.stderr)
raise SystemExit(status)
'''


class PrefixCacheCLITests(unittest.TestCase):
    setUp = fixtures.PrefixCacheTests.setUp
    csv = fixtures.PrefixCacheTests.csv
    capture = fixtures.PrefixCacheTests.capture
    plan = fixtures.PrefixCacheTests.plan
    merge = staticmethod(fixtures.PrefixCacheTests.merge)
    chain = fixtures.PrefixCacheTests.chain
    scope = fixtures.PrefixCacheTests.scope
    entries = fixtures.PrefixCacheTests.entries
    module = fixtures.PrefixCacheTests.module
    prepare = fixtures.PrefixCacheTests.prepare

    def cli(self, mode, file, output):
        result = subprocess.run([sys.executable, "-c", _SCRIPT, mode, "--manifest", str(file), "--output", str(output)],
                                env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1",
                                     "PYTHONPATH": os.pathsep.join([str(Path(__file__).resolve().parent), os.environ.get("PYTHONPATH", "")])},
                                text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        value = json.loads(result.stdout); counts = json.loads(result.stderr.strip().splitlines()[-1])
        reference = value.get("prefixCache"); self.assertIsNotNone(reference, "fixed CLI omitted manager report binding")
        raw = (output / reference["path"]).read_bytes()
        self.assertEqual(reference, {"path": "prefix-cache.report.json", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        return value, json.loads(raw), counts

    def test_real_preview_cli_four_zero_one_with_bound_stdout_and_no_fit(self):
        plan = self.chain(); file, output, _ = self.scope(plan)
        first, report, count = self.cli("preview", file, output); self.assertEqual(count["stepCalls"], 4)
        preview = json.loads((output / first["preview"]["path"]).read_bytes())["preview"]; entries = self.entries(preview, report)
        original_output = output
        file, output, _ = self.scope(plan, entries, original_output)
        reused, reused_report, reused_count = self.cli("preview", file, output)
        actual = json.loads((output / reused["preview"]["path"]).read_bytes())["preview"]
        self.assertEqual(fixtures.encode(actual), fixtures.encode(preview)); self.assertEqual(reused_count["stepCalls"], 0)
        changed = deepcopy(plan); changed["steps"][-1]["factor"] = .2
        file, output, _ = self.scope(changed, entries, original_output)
        _, _, last_count = self.cli("preview", file, output); self.assertEqual(last_count["stepCalls"], 1)
        for item in (count, reused_count, last_count):
            self.assertEqual((item["interceptedFitCalls"], item["interceptedSaveCalls"]), (0, 0))
        evidence = {"trueStepCalls": [count["stepCalls"], reused_count["stepCalls"], last_count["stepCalls"]],
                    "semanticEqual": actual == preview, "actualLibraryFits": 0,
                    "firstEnvironmentSHA256": report["environmentSHA256"], "reusedStatuses": [e["status"] for e in reused_report["entries"]]}
        (Path(__file__).resolve().parents[1] / ".cache/cli-preview-proof.json").write_bytes(fixtures.encode(evidence))
        print(json.dumps(evidence))

    def execution_scope(self):
        plan = self.chain(); _, preview, report, source, _ = self.prepare(plan)
        file, _, _ = self.scope(plan, self.entries(preview, report), source)
        current = json.loads(file.read_bytes()); file = file.with_name("execution.json")
        spec = {"dependent": "y", "explanatory": ["x"], "controls": ["z"], "sample": "合成缓存负控", "fixedEffects": [],
                "clusterBy": [], "inference": "纯封装替身", "identification": "不作研究认证", "execution": plan}
        run = {"schema": "killstata_managed_execution", "version": 2, "workspaceId": self.workspace.name, "threadId": self.thread,
               "turnId": "local-execution", "runId": self.run, "specId": "a" * 16, "specRevision": 1, "codeSHA256": self.code, "spec": spec}
        expected = {"schema": "killstata_managed_preview_observations", "version": 1,
                    **{key: current[key] for key in ("workspaceId", "threadId", "turnId", "codeSHA256")},
                    "preparedRunId": report["runId"], "preview": preview}
        raw = fixtures.encode(expected); file.with_name("expected-preview.json").write_bytes(raw)
        run["preview"] = {"preparedRunId": report["runId"], "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}
        file.write_bytes(fixtures.encode(run))
        return file, self.workspace / "repro" / ("managed-" + self.run) / "outputs", run, expected

    def test_execution_cli_keeps_observations_and_binds_same_report(self):
        file, output, _, expected = self.execution_scope(); value, report, count = self.cli("execution", file, output)
        self.assertEqual(count, {"stepCalls": 0, "interceptedFitCalls": 1, "interceptedSaveCalls": 1, "actualLibraryFits": 0})
        self.assertEqual([e["status"] for e in report["entries"]], ["reused"] * 4)
        self.assertNotIn("prefixCache", json.loads((output / "run.observed.json").read_bytes()))
        self.assertEqual(json.loads((output / "data.preview.observed.json").read_bytes()), expected["preview"])
        self.assertEqual(value["runId"], self.run)

    def test_execution_still_rejects_full_semantic_difference_before_fit(self):
        file, output, run, expected = self.execution_scope(); expected["preview"]["final"]["statistics"]["rows"] += 1
        raw = fixtures.encode(expected); file.with_name("expected-preview.json").write_bytes(raw)
        run["preview"].update(sha256=hashlib.sha256(raw).hexdigest(), bytes=len(raw)); file.write_bytes(fixtures.encode(run))
        data = importlib.import_module("killstata_econometrics_engine.managed_data")
        execution = importlib.import_module("killstata_econometrics_engine.managed_execution")
        with patch.object(data, "_step", wraps=data._step) as steps, \
             patch("killstata_econometrics_engine.managed_fit.fit_managed_feols", side_effect=AssertionError("unapproved fit")) as fit:
            with self.assertRaises(EngineError): execution.run_managed_execution(file, output)
        self.assertEqual(steps.call_count, 0); fit.assert_not_called(); self.assertFalse(output.parent.exists())


if __name__ == "__main__": unittest.main()
