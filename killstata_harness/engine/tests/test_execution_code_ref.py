"""Exact codeRef syntax and reference-execution refusal; no candidate imports or scientific fits."""
from copy import deepcopy
import hashlib
import importlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from killstata_econometrics_engine.errors import EngineError


ARF = {"engine": "killstata.ar_f@1", "intercept": True, "alpha": .05, "instrument": "z", "missing": "error"}
FE = {"engine": "pyfixest.feols@0.60.0", "intercept": True, "weights": None, "vcov": "iid", "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}, "fixef_rm": "none", "collin_tol": 1e-9}
WORKSPACE = {"kind": "workspace_python", "path": "helpers/python_execute.py", "sha256": "a" * 64, "bytes": 20}
PACKAGE = {"kind": "method_package", "packageId": "11111111-1111-4111-8111-111111111111", "contentHash": "b" * 64, "selectionRevision": 1}
CACHE = Path(__file__).resolve().parents[2] / ".cache/code-ref-tests"


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2) + "\n").encode()


def plan(reference=None, model=None):
    value = {"version": 1, "reads": [{"name": "a", "inputName": "data.csv"}], "steps": [{"kind": "unit", "input": "a", "output": "d", "column": "amount", "factor": 2, "from": "u", "to": "v"}], "data": "d", "model": deepcopy(ARF if model is None else model)}
    if reference is not None: value["codeRef"] = deepcopy(reference)
    return value


class ExecutionCodeRefTests(unittest.TestCase):
    def setUp(self):
        CACHE.mkdir(parents=True, exist_ok=True); temporary = tempfile.TemporaryDirectory(dir=CACHE); self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / str(uuid4()); self.run = str(uuid4()); self.frozen = self.root / "inputs/.ks-managed" / self.run
        inputs = self.frozen / "inputs"; inputs.mkdir(parents=True); (self.root / "repro").mkdir(); (self.root / "outputs/helpers").mkdir(parents=True)
        self.marker = self.root / "unexpected-import"; self.poison = self.root / "outputs/helpers/python_execute.py"
        self.poison.write_text('from pathlib import Path\nPath(' + repr(str(self.marker)) + ').write_text("imported")\nraise AssertionError("candidate imported")\n')
        raw = b"y,x,z,w,amount\n1,2,3,4,1\n2,3,4,5,2\n3,4,5,6,3\n4,5,6,7,4\n"; (inputs / "data.csv").write_bytes(raw)
        self.manifest = self.frozen / "manifest.json"
        self.manifest.write_bytes(encoded({"schema": "killstata_managed_inputs", "version": 1, "status": "prepared", "workspaceId": self.root.name, "workspaceRoot": str(self.root), "runId": self.run,
                                           "reads": [{"name": "a", "inputName": "data.csv"}], "inputs": [{"inputName": "data.csv", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw), "confirmation": None, "effectiveReadSHA256": None}]}))

    def data(self):
        return importlib.import_module("killstata_econometrics_engine.managed_data")

    def execution(self, reference):
        spec = {"dependent": "y", "explanatory": ["x"], "controls": ["w"], "fixedEffects": [], "clusterBy": [], "sample": "synthetic", "inference": "AR-F", "identification": "no scientific claim", "execution": plan(reference)}
        value = {"schema": "killstata_managed_execution", "version": 3, "resultKind": "arci", "workspaceId": self.root.name, "threadId": str(uuid4()), "turnId": "test", "runId": self.run,
                 "specId": "a" * 16, "specRevision": 1, "codeSHA256": "b" * 64, "spec": spec, "preview": {"preparedRunId": str(uuid4()), "sha256": "c" * 64, "bytes": 1}}
        file = self.frozen / "execution.json"; file.write_bytes(encoded(value)); return file, self.root / "repro" / ("managed-" + self.run) / "outputs"

    def test_exact_refs_are_preserved_and_absent_refs_do_not_change_old_bytes(self):
        for reference in (WORKSPACE, PACKAGE, {**WORKSPACE, "path": "中" * 99 + ".py"}, {**PACKAGE, "selectionRevision": 2 ** 53 - 1}, {**WORKSPACE, "bytes": 512 * 1024}):
            value = plan(reference)
            try: actual = self.data()._plan(value)
            except EngineError as error: self.fail("valid codeRef is not supported: " + error.message_zh)
            self.assertEqual(actual, value); self.assertIsNot(actual["codeRef"], value["codeRef"])
        for model in (ARF, FE):
            value = plan(model=model); actual = self.data()._plan(value)
            self.assertNotIn("codeRef", actual); self.assertEqual(encoded(actual), encoded(value))

    def test_bad_refs_cannot_smuggle_paths_commands_or_privilege(self):
        bad = [None, False, [], {}, {**WORKSPACE, "kind": "command"}, {**WORKSPACE, "command": "print(1)"}, {**WORKSPACE, "env": {}}, {**PACKAGE, "passed": True},
               {**PACKAGE, "packageId": "python_execute"}, {**PACKAGE, "packageId": "A" * 36}, {**PACKAGE, "contentHash": "A" * 64}]
        for value in (0, -1, True, 1.5, "1", 2 ** 53): bad.append({**PACKAGE, "selectionRevision": value})
        for value in (0, -1, True, 1.5, "1", 512 * 1024 + 1): bad.append({**WORKSPACE, "bytes": value})
        for path in ("/tmp/a.py", "../a.py", "a/../b.py", "a/./b.py", ".a.py", "a/.hidden/b.py", "a//b.py", "a\\b.py", "C:a.py", "a.py ", " a.py", "a /b.py", "a\nb.py", "a.PY", "中" * 100 + ".py", "a\ud800.py"):
            bad.append({**WORKSPACE, "path": path})
        for reference in bad:
            with self.subTest(reference=repr(reference)):
                value = plan(); value["codeRef"] = reference
                with self.assertRaises(EngineError): self.data()._plan(value)
        for reference in (WORKSPACE, PACKAGE):
            with self.assertRaises(EngineError): self.data()._plan(plan(reference, FE))

    def test_preview_keeps_ref_in_plan_hash_and_never_imports_poison_candidate(self):
        changes = importlib.import_module("killstata_econometrics_engine.data_changes")
        reference = {**WORKSPACE, "sha256": hashlib.sha256(self.poison.read_bytes()).hexdigest(), "bytes": self.poison.stat().st_size}
        with patch("killstata_econometrics_engine.managed_arci.fit_managed_ar_f", side_effect=AssertionError("preview AR fit")), patch("killstata_econometrics_engine.managed_fit.fit_managed_feols", side_effect=AssertionError("preview FE fit")):
            before = changes.preview_managed_data(self.manifest, plan())
            first = changes.preview_managed_data(self.manifest, plan(reference))
            second = changes.preview_managed_data(self.manifest, plan({**reference, "sha256": "d" * 64}))
        self.assertEqual(first["status"], "ready", first["error"]); self.assertEqual(second["status"], "ready", second["error"])
        self.assertEqual(first["plan"]["codeRef"], reference); self.assertNotEqual(first["planHash"], before["planHash"]); self.assertNotEqual(first["planHash"], second["planHash"])
        self.assertEqual(first["steps"], before["steps"]); self.assertEqual(first["steps"], second["steps"]); self.assertEqual(first["final"], before["final"])
        self.assertFalse(self.marker.exists())

    def test_execute_rejects_every_present_ref_before_preview_prepare_or_fit(self):
        module = importlib.import_module("killstata_econometrics_engine.managed_execution")
        for reference in (WORKSPACE, PACKAGE, None, {**WORKSPACE, "known": True}):
            with self.subTest(reference=reference):
                file, output = self.execution(reference)
                if reference is None:
                    value = json.loads(file.read_bytes()); value["spec"]["execution"]["codeRef"] = None; file.write_bytes(encoded(value))
                with patch.object(module, "_expected_preview", side_effect=AssertionError("unsupported ref read preview")) as expected, \
                     patch("killstata_econometrics_engine.managed_data.prepare_managed_data", side_effect=AssertionError("unsupported ref prepare")) as prepare, \
                     patch("killstata_econometrics_engine.data_changes.prepare_managed_data_with_preview", side_effect=AssertionError("unsupported ref prepare preview")) as preview, \
                     patch("killstata_econometrics_engine.managed_arci.fit_managed_ar_f", side_effect=AssertionError("unsupported ref AR fit")) as ar_fit, \
                     patch("killstata_econometrics_engine.managed_fit.fit_managed_feols", side_effect=AssertionError("unsupported ref FE fit")) as fe_fit:
                    with self.assertRaises(EngineError) as raised: module.run_managed_execution(file, output)
                self.assertEqual(raised.exception.field, "spec.execution.codeRef")
                for mocked in (expected, prepare, preview, ar_fit, fe_fit): mocked.assert_not_called()
                self.assertFalse(output.parent.exists()); self.assertFalse(self.marker.exists())


if __name__ == "__main__": unittest.main()
