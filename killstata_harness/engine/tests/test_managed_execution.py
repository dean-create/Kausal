"""固定入口仅输出本次观测；Gateway 完成认证另行处理。"""
import importlib
import importlib.util
import hashlib
import json
from pathlib import Path
import unittest
from unittest.mock import patch
from uuid import uuid4

from killstata_econometrics_engine.errors import EngineError


def fixture(weighted=False):
    root = Path(__file__).resolve().parents[2] / ".cache" / "managed-execution-tests" / str(uuid4())
    run, thread = str(uuid4()), str(uuid4())
    frozen = root / "inputs" / ".ks-managed" / run
    inputs = frozen / "inputs"
    inputs.mkdir(parents=True)
    (root / "repro").mkdir()
    left = "id,firm,x,y,freq\n" + "".join(f"{i},{i // 4},{i % 5},{2.5 * (i % 5) + i // 4 + (i % 7) / 10},2\n" for i in range(24))
    right = "id,z\n" + "".join(f"{i},{(i * i) % 11}\n" for i in range(23))
    reads = [{"name": "a", "inputName": "panel.csv"}, {"name": "b", "inputName": "controls.csv"}]
    facts = []
    for name, raw in [("panel.csv", left), ("controls.csv", right)]:
        data = raw.encode()
        (inputs / name).write_bytes(data)
        facts.append({"inputName": name, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), "confirmation": None, "effectiveReadSHA256": None})
    prepared = {"schema": "killstata_managed_inputs", "version": 1, "status": "prepared", "workspaceId": root.name,
                "workspaceRoot": str(root), "runId": run, "reads": reads, "inputs": facts}
    (frozen / "manifest.json").write_text(json.dumps(prepared) + "\n")
    model = {"engine": "pyfixest.feols@0.60.0", "intercept": True, "weights": {"column": "freq", "type": "fweights"} if weighted else None,
             "vcov": "CRV1" if weighted else "iid", "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}, "fixef_rm": "singleton", "collin_tol": 1e-9}
    execution = {"version": 1, "reads": reads, "steps": [{"kind": "merge", "left": "a", "right": "b", "output": "m", "leftOn": ["id"], "rightOn": ["id"],
                  "relationship": "one_to_one", "how": "left", "suffixes": ["", "_right"]}], "data": "m", "model": model}
    spec = {"dependent": "y", "explanatory": ["x"], "controls": ["z"], "sample": "公开合成面板", "fixedEffects": ["firm"] if weighted else [],
            "clusterBy": ["firm"] if weighted else [], "inference": "显式执行细目", "identification": "条件相关", "execution": execution}
    document = {"schema": "killstata_managed_execution", "version": 1, "workspaceId": root.name, "threadId": thread, "turnId": str(uuid4()), "runId": run,
                "specId": "a" * 16, "specRevision": 1, "codeSHA256": "b" * 64, "spec": spec}
    file = frozen / "execution.json"
    file.write_text(json.dumps(document, ensure_ascii=False))
    return file, root / "repro" / ("managed-" + run) / "outputs", document


class ManagedExecutionTests(unittest.TestCase):
    def api(self):
        return importlib.import_module('killstata_econometrics_engine.managed_execution').run_managed_execution

    def test_fixed_entrypoint_rejects_missing_manifest(self):
        module = 'killstata_econometrics_engine.managed_execution'
        self.assertIsNotNone(importlib.util.find_spec(module), 'missing fixed managed execution entrypoint')
        with self.assertRaises(EngineError):
            importlib.import_module(module).run_managed_execution('/missing/execution.json', '/missing/outputs')

    def test_invalid_context_and_paths_refuse_before_computation(self):
        for change in (lambda d: d.update(approved=True), lambda d: d.update(runId=str(uuid4())),
                       lambda d: d.update(specRevision=True), lambda d: d.update(threadId="bad"), lambda d: d.update(codeSHA256="bad")):
            file, output, document = fixture()
            change(document)
            file.write_text(json.dumps(document))
            with self.assertRaises(EngineError):
                self.api()(file, output)
            self.assertFalse(output.parent.exists())
        file, output, document = fixture()
        with self.assertRaises(EngineError):
            self.api()(file, output.with_name("outside"))
        file.write_text('{"schema":1,"schema":2}')
        with self.assertRaises(EngineError):
            self.api()(file, output)
        file.unlink()
        file.symlink_to(file.with_name("manifest.json"))
        with self.assertRaises(EngineError):
            self.api()(file, output)
        self.assertFalse(output.parent.exists())

    def test_real_multisource_ols_and_weighted_fe_emit_observations_without_certification(self):
        from killstata_econometrics_engine.result_schema import read_result_document
        for weighted in (False, True):
            with self.subTest(weighted=weighted):
                file, output, document = fixture(weighted)
                before = (file.parent / "inputs" / "panel.csv").read_bytes()
                observed = self.api()(file, output)
                result = read_result_document(output / "model.result.json")
                self.assertFalse(result.provenance_verified)
                self.assertEqual(result.data["identity"]["run_id"], document["runId"])
                self.assertEqual(len(result.data["identity"]["inputs"]), 2)
                self.assertEqual(observed["fit"]["physical_count"], 23)
                self.assertEqual(result.data["nobs"], 46 if weighted else 23)
                self.assertEqual(result.data["analysis_sample"]["count"], None if weighted else 23)
                self.assertEqual(result.data["analysis_sample"]["alignment"], "unknown")
                self.assertEqual(len(observed["fit"]["used_mapping"]), 23)
                self.assertEqual(len(observed["reads"]), 2)
                self.assertEqual(observed["steps"][0]["after"]["rows"], 24)
                self.assertEqual(result.data["coefficients"]["names"], ['"x"', '"z"'] if weighted else ["Intercept", '"x"', '"z"'])
                raw = (output / "model.result.json").read_bytes()
                self.assertEqual(observed["result"]["sha256"], hashlib.sha256(raw).hexdigest())
                self.assertEqual(observed["result"]["bytes"], len(raw))
                self.assertEqual((file.parent / "inputs" / "panel.csv").read_bytes(), before)
                self.assertEqual(json.loads((output / "run.observed.json").read_bytes()), observed)
                self.assertNotIn("completed", observed)
                with self.assertRaises(EngineError):
                    self.api()(file, output)
                self.assertEqual((output / "model.result.json").read_bytes(), raw)

    def test_changed_frozen_input_refuses_without_result_or_observation(self):
        file, output, _ = fixture()
        (file.parent / "inputs" / "panel.csv").write_text("id,x,y\n1,2,3\n")
        with self.assertRaises(EngineError):
            self.api()(file, output)
        self.assertFalse((output / "model.result.json").exists())
        self.assertFalse((output / "run.observed.json").exists())

    def test_result_differs_from_fit_observations_refuses_final_artifacts(self):
        writer = importlib.import_module('killstata_econometrics_engine.save_result')
        original = writer.save_result
        def changed(*args, **kwargs):
            result = original(*args, **kwargs)
            result["coefficients"]["estimate"][0] += 1
            return result
        file, output, _ = fixture()
        with patch.object(writer, 'save_result', side_effect=changed):
            with self.assertRaises(EngineError):
                self.api()(file, output)
        self.assertFalse((output / "model.result.json").exists())
        self.assertFalse((output / "run.observed.json").exists())

    def test_repro_replaced_during_fit_refuses_outside_outputs(self):
        fitter = importlib.import_module('killstata_econometrics_engine.managed_fit')
        original = fitter.fit_managed_feols
        file, output, _ = fixture()
        root = file.parents[3]
        outside = root / "outside"
        outside.mkdir()
        def replaced(*args, **kwargs):
            result = original(*args, **kwargs)
            (root / "repro").rename(root / "repro-original")
            (root / "repro").symlink_to(outside, target_is_directory=True)
            return result
        with patch.object(fitter, 'fit_managed_feols', side_effect=replaced):
            with self.assertRaises(EngineError):
                self.api()(file, output)
        self.assertEqual(list(outside.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
