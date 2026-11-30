"""固定预览入口边界；算法用确定文档替身，真实预览另作组合验收。"""
from copy import deepcopy
import importlib
import importlib.util
import io
import hashlib
import json
from pathlib import Path
import unittest
from unittest.mock import patch
from uuid import uuid4
from contextlib import redirect_stdout

from killstata_econometrics_engine.errors import EngineError


def fixture():
    root = Path(__file__).resolve().parents[2] / ".cache" / "managed-preview-tests" / str(uuid4())
    prepared = str(uuid4()); frozen = root / "inputs" / ".ks-managed" / prepared
    inputs = frozen / "inputs"; inputs.mkdir(parents=True); (root / "repro").mkdir()
    raw = b"id,x,y\n1,2,3\n2,4,6\n"; (inputs / "panel.csv").write_bytes(raw)
    reads = [{"name": "a", "inputName": "panel.csv"}]
    model = {"engine": "pyfixest.feols@0.60.0", "intercept": True, "weights": None, "vcov": "iid",
             "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}, "fixef_rm": "singleton", "collin_tol": 1e-9}
    plan = {"version": 1, "reads": reads, "steps": [], "data": "a", "model": model}
    spec = {"dependent": "y", "explanatory": ["x"], "controls": [], "sample": "合成CSV", "fixedEffects": [],
            "clusterBy": [], "inference": "显式执行细目", "identification": "条件相关", "execution": plan}
    document = {"schema": "killstata_managed_preview", "version": 1, "workspaceId": root.name, "threadId": str(uuid4()),
                "turnId": str(uuid4()), "preparedRunId": prepared, "codeSHA256": "b" * 64, "spec": spec}
    inputs_document = {"schema": "killstata_managed_inputs", "version": 1, "status": "prepared", "workspaceId": root.name,
                       "workspaceRoot": str(root), "runId": prepared, "reads": reads,
                       "inputs": [{"inputName": "panel.csv", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw), "confirmation": None, "effectiveReadSHA256": None}]}
    (frozen / "manifest.json").write_text(json.dumps(inputs_document))
    file = frozen / "preview-execution.json"; file.write_text(json.dumps(document, ensure_ascii=False))
    return file, root / "repro" / ("preview-" + prepared), document


def preview_document(plan, failed=False):
    return {"schema": "killstata_data_change_preview", "version": 1, "status": "failed" if failed else "ready", "algorithmVersion": 1,
            "plan": deepcopy(plan), "planHash": "a" * 64, "implementation": {"algorithm": 1}, "reads": [], "steps": [],
            "final": None if failed else {"proof": {}, "mapping": [], "statistics": {}},
            "error": {"code": "INVALID_ARGUMENT", "message": "合并关系失败", "field": "merge", "stepIndex": 0, "parameters": {}, "before": {}} if failed else None}


class ManagedPreviewTests(unittest.TestCase):
    def api(self):
        name = "killstata_econometrics_engine.managed_preview"
        self.assertIsNotNone(importlib.util.find_spec(name), "missing fixed managed preview entrypoint")
        return importlib.import_module(name)

    def algorithm(self, **kwargs):
        # A2并行实施时允许暂缺该符号；这里只验证入口，不把替身当真实算法证据。
        return patch("killstata_econometrics_engine.data_changes.preview_managed_data", create=True, **kwargs)

    def test_ready_and_data_failure_publish_only_observations(self):
        for failed in (False, True):
            with self.subTest(failed=failed):
                file, output, document = fixture(); preview = preview_document(document["spec"]["execution"], failed)
                before = file.read_bytes()
                with self.algorithm(return_value=preview) as algorithm:
                    observed = self.api().run_managed_preview(file, output)
                algorithm.assert_called_once_with(file.with_name("manifest.json"), document["spec"]["execution"])
                self.assertEqual(observed, {"schema": "killstata_managed_preview_observations", "version": 1,
                                           **{key: document[key] for key in ("workspaceId", "threadId", "turnId", "preparedRunId", "codeSHA256")}, "preview": preview})
                self.assertEqual(json.loads((output / "preview.observed.json").read_bytes()), observed)
                self.assertEqual([p.name for p in output.iterdir()], ["preview.observed.json"])
                self.assertEqual(file.read_bytes(), before)
                with self.algorithm() as algorithm:
                    with self.assertRaises(EngineError): self.api().run_managed_preview(file, output)
                algorithm.assert_not_called()

    def test_context_duplicate_json_and_path_errors_refuse_before_algorithm(self):
        changes = [lambda d: d.update(approved=True), lambda d: d.update(version=True), lambda d: d.update(schema="wrong"),
                   lambda d: d.update(workspaceId=str(uuid4())), lambda d: d.update(preparedRunId=str(uuid4())),
                   lambda d: d.update(threadId="bad"), lambda d: d.update(codeSHA256="bad"), lambda d: d.update(turnId="a\n"),
                   lambda d: d.update(turnId="a" * 129), lambda d: d.update(spec={})]
        for change in changes:
            file, output, document = fixture(); change(document); file.write_text(json.dumps(document))
            with self.subTest(document=document), self.algorithm() as algorithm:
                with self.assertRaises(EngineError): self.api().run_managed_preview(file, output)
                algorithm.assert_not_called(); self.assertFalse(output.exists())
        for raw in ('{"schema":1,"schema":2}', '{"schema":NaN}', '{'):
            file, output, _ = fixture(); file.write_text(raw)
            with self.algorithm() as algorithm:
                with self.assertRaises(EngineError): self.api().run_managed_preview(file, output)
                algorithm.assert_not_called(); self.assertFalse(output.exists())
        file, output, _ = fixture()
        for manifest, destination in [(file, output.with_name("wrong")), (file, output / "nested"),
                                      (file.relative_to(file.anchor), output), (file.parent / ".." / file.parent.name / file.name, output),
                                      (file, output.parent / ".." / "repro" / output.name), ("/missing/preview-execution.json", "/missing/output")]:
            with self.subTest(manifest=str(manifest), output=str(destination)), self.algorithm() as algorithm:
                with self.assertRaises(EngineError): self.api().run_managed_preview(manifest, destination)
                algorithm.assert_not_called(); self.assertFalse(output.exists())

    def test_symlink_and_midpreview_changes_never_publish(self):
        for change in ("file_link", "manifest", "ancestor"):
            with self.subTest(change=change):
                file, output, document = fixture(); preview = preview_document(document["spec"]["execution"])
                outside = file.parents[3] / "outside"; outside.mkdir()
                def mutate(*args):
                    if change == "manifest": file.write_text(file.read_text() + " ")
                    if change == "ancestor":
                        output.parent.rename(output.parent.with_name("repro-original")); output.parent.symlink_to(outside, target_is_directory=True)
                    return preview
                if change == "file_link":
                    original = file.with_name("original.json"); file.rename(original); file.symlink_to(original)
                with self.algorithm(side_effect=mutate) as algorithm:
                    with self.assertRaises(EngineError): self.api().run_managed_preview(file, output)
                self.assertEqual(algorithm.call_count, 0 if change == "file_link" else 1)
                self.assertFalse((output / "preview.observed.json").exists()); self.assertEqual(list(outside.iterdir()), [])

    def test_size_limit_and_write_failure_preserve_incomplete_directory(self):
        file, output, document = fixture(); preview = preview_document(document["spec"]["execution"])
        with self.algorithm(return_value=preview), patch("killstata_econometrics_engine.managed_execution.DEFAULT_MAX_BYTES", 64):
            with self.assertRaises(EngineError): self.api().run_managed_preview(file, output)
        self.assertTrue(output.is_dir()); self.assertEqual(list(output.iterdir()), [])
        file, output, document = fixture()
        with self.algorithm(return_value=preview), patch.object(self.api(), "_write_json", side_effect=OSError("test write failure")):
            with self.assertRaises(EngineError): self.api().run_managed_preview(file, output)
        self.assertTrue(output.is_dir()); self.assertEqual(list(output.iterdir()), [])

    def test_cli_returns_small_locator_or_structured_error(self):
        file, output, document = fixture(); preview = preview_document(document["spec"]["execution"], True)
        with self.algorithm(return_value=preview), redirect_stdout(io.StringIO()) as stdout:
            status = self.api().main(["--manifest", str(file), "--output", str(output)])
        value = json.loads(stdout.getvalue()); self.assertEqual(status, 0)
        raw = (output / "preview.observed.json").read_bytes()
        self.assertEqual(value, {"preparedRunId": document["preparedRunId"], "status": "failed",
                                 "preview": {"path": "preview.observed.json", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}})
        self.assertLess(len(stdout.getvalue()), 300)
        with redirect_stdout(io.StringIO()) as stdout:
            self.assertEqual(self.api().main(["--manifest", str(file), "--output", str(output)]), 1)
        self.assertEqual(json.loads(stdout.getvalue())["code"], "INVALID_ARGUMENT")


if __name__ == "__main__":
    unittest.main()
