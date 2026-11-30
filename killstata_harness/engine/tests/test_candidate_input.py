"""Trusted candidate preparation/reference tests; one actual N16 reference, no candidate imports in prepare."""
from copy import deepcopy
import contextlib
import hashlib
import importlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from killstata_econometrics_engine.errors import EngineError


CACHE = Path(__file__).resolve().parents[2] / ".cache/candidate-input-tests"
ROLES = {"dependent": "y", "endogenous": "x", "instrument": "z", "control": "w"}
REAL_REFERENCE_CALLS = 0


def encode(value):
    return (json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, indent=2) + "\n").encode()


def numeric(n=16):
    return {"schema": "killstata_ar_f_result", "version": 1, "nobs": n, "alpha": .05, "dfn": 1, "dfd": n - 3,
            "confidenceSet": {"intervals": [{"lower": -1., "upper": 2., "lowerClosed": True, "upperClosed": True}]}}


class CandidateInputTests(unittest.TestCase):
    def setUp(self):
        CACHE.mkdir(parents=True, exist_ok=True); temp = tempfile.TemporaryDirectory(dir=CACHE); self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)

    def api(self):
        name = "killstata_econometrics_engine.candidate_input"
        self.assertIsNotNone(importlib.util.find_spec(name), "candidate preparation/reference module is missing")
        return importlib.import_module(name)

    def fixture(self, first_y=None):
        root = self.base / str(uuid4()); run = str(uuid4()); frozen = root / "inputs/.ks-managed" / run
        inputs = frozen / "inputs"; inputs.mkdir(parents=True); (root / "repro").mkdir(); (root / "outputs").mkdir()
        marker = root / "poison-marker"; (root / "outputs/poison.py").write_text('from pathlib import Path\nPath(' + repr(str(marker)) + ').write_text("imported")\nraise AssertionError("candidate imported")\n')
        rows = []
        for i in range(16):
            w, z, u, v = (-1. if i & 8 else 1.), (-1. if i & 4 else 1.), (-1. if i & 2 else 1.), (-1. if i & 1 else 1.)
            x = 2 * z + u; y = .5 * x + v + .25 * u
            if first_y is not None: y = first_y if i == 0 else 1
            rows.append(f"{y},{x},{z},{w},PRIVATE-{i}")
        raw = ("y,x,z,w,secret\n" + "\n".join(rows) + "\n").encode(); (inputs / "data.csv").write_bytes(raw)
        reads = [{"name": "a", "inputName": "data.csv"}]
        (frozen / "manifest.json").write_bytes(encode({"schema": "killstata_managed_inputs", "version": 1, "status": "prepared", "workspaceId": root.name, "workspaceRoot": str(root), "runId": run,
                                                       "reads": reads, "inputs": [{"inputName": "data.csv", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw), "confirmation": None, "effectiveReadSHA256": None}]}))
        plan = {"version": 1, "reads": reads, "steps": [], "data": "a", "model": {"engine": "killstata.ar_f@1", "intercept": True, "alpha": .05, "instrument": "z", "missing": "error"},
                "codeRef": {"kind": "workspace_python", "path": "poison.py", "sha256": "a" * 64, "bytes": 100}}
        spec = {"dependent": "y", "explanatory": ["x"], "controls": ["w"], "fixedEffects": [], "clusterBy": [], "sample": "synthetic N16", "inference": "AR-F", "identification": "no research claim", "execution": plan}
        preview = importlib.import_module("killstata_econometrics_engine.data_changes").preview_managed_data(frozen / "manifest.json", plan)
        self.assertEqual(preview["status"], "ready")
        request = {"schema": "killstata_candidate_prepare", "version": 1, "workspaceId": root.name, "threadId": str(uuid4()), "turnId": "current-turn", "runId": run, "specId": "b" * 16,
                   "specRevision": 1, "codeSHA256": "c" * 64, "spec": spec}
        wrapper = {"schema": "killstata_managed_preview_observations", "version": 1, **{key: request[key] for key in ("workspaceId", "threadId", "codeSHA256")},
                   "turnId": "approved-turn", "preparedRunId": str(uuid4()), "preview": preview}
        raw_preview = encode(wrapper); (frozen / "expected-preview.json").write_bytes(raw_preview)
        request["preview"] = {"preparedRunId": wrapper["preparedRunId"], "sha256": hashlib.sha256(raw_preview).hexdigest(), "bytes": len(raw_preview)}
        file = frozen / "candidate-execution.json"; file.write_bytes(encode(request))
        return file, root / "repro" / ("candidate-" + run + "-prepared"), request, marker

    def prepare(self, first_y=None):
        file, output, request, marker = self.fixture(first_y)
        with patch("killstata_econometrics_engine.managed_arci.fit_managed_ar_f", side_effect=AssertionError("prepare fit")), patch("killstata_econometrics_engine.ar_f.ar_f_confidence_set", side_effect=AssertionError("prepare Core fit")):
            report = self.api().prepare_candidate_input(file, output)
        self.assertFalse(marker.exists()); return file, output, request, report

    def test_prepare_emits_only_four_numeric_columns_and_reduced_reference(self):
        _, output, request, report = self.prepare()
        self.assertEqual(set(report), set("schema version workspaceId threadId turnId runId specId codeSHA256 preview frame referenceFrame matrixSHA256 environment".split()))
        self.assertEqual(report["preview"]["preparedRunId"], request["runId"]); self.assertEqual(report["preview"]["turnId"], request["turnId"])
        packet = json.loads((output / "frame.json").read_bytes()); self.assertEqual(packet["roles"], ROLES)
        self.assertEqual([c["name"] for c in packet["columns"]], ["y", "x", "z", "w"])
        reference = json.loads((output / "reference-frame.json").read_bytes()); self.assertEqual(len(reference["columns"]), 5)
        self.assertNotIn("secret", [c["name"] for c in reference["columns"]]); self.assertNotIn("PRIVATE", (output / "frame.json").read_text())
        for key in ("frame", "referenceFrame"):
            pin = report[key]; raw = (output / pin["path"]).read_bytes(); self.assertEqual(pin, {"path": pin["path"], "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        self.assertEqual(len(report["matrixSHA256"]), 64); self.assertFalse((output / "completed.json").exists())

    def test_bad_scope_expected_bytes_and_integer_precision_are_rejected_before_output(self):
        for kind in ("scope", "preview", "alpha", "rows"):
            file, output, request, _ = self.fixture(2 ** 53 + 1 if kind == "rows" else None)
            if kind == "scope": request["workspaceId"] = str(uuid4())
            elif kind == "preview": request["preview"]["sha256"] = "0" * 64
            elif kind == "alpha": request["spec"]["execution"]["model"]["alpha"] = .1
            file.write_bytes(encode(request))
            with self.subTest(kind=kind), self.assertRaises(EngineError): self.api().prepare_candidate_input(file, output)
            self.assertFalse(output.exists())
        _, output, _, _ = self.prepare(2 ** 60)
        packet = json.loads((output / "frame.json").read_bytes()); self.assertEqual(packet["columns"][0]["values"][0], ["int64", str(2 ** 60)])

    def reference_request(self, output, report):
        probe = self.base / str(uuid4()); inputs = probe / "inputs"; inputs.mkdir(parents=True); repro = probe / "repro"; repro.mkdir()
        raw = (output / "reference-frame.json").read_bytes(); (inputs / "reference-frame.json").write_bytes(raw)
        request = {"schema": "killstata_candidate_reference_request", "version": 1, "roles": deepcopy(ROLES), "frame": deepcopy(report["referenceFrame"])}
        file = inputs / "reference-request.json"; file.write_bytes(encode(request)); return file, repro

    def test_reference_uses_full_materialized_proof_and_never_requires_candidate_code(self):
        _, output, _, report = self.prepare(); file, repro = self.reference_request(output, report)
        bridge = importlib.import_module("killstata_econometrics_engine.managed_arci")
        with patch.object(bridge, "ar_f_confidence_set", return_value=numeric()) as core:
            observed = self.api().run_reference(file, repro)
        core.assert_called_once(); self.assertEqual(observed["fit"]["physical_count"], 16); self.assertEqual(observed["fit"]["matrix_sha256"], report["matrixSHA256"])
        self.assertEqual(set(observed), set("schema version roles frame fit result environment".split()))
        self.assertFalse((file.parent / "code").exists()); self.assertEqual(observed["result"]["path"], "reference.result.json")
        with self.assertRaises(EngineError): self.api().run_reference(file, repro)

    def test_reference_real_n16_exactly_once_through_final_cli_interface(self):
        global REAL_REFERENCE_CALLS
        _, output, _, report = self.prepare(); file, repro = self.reference_request(output, report)
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout): status = self.api().main(["reference", "--manifest", str(file), "--output", str(repro)])
        self.assertEqual(status, 0); REAL_REFERENCE_CALLS += 1
        pin = json.loads(stdout.getvalue()); self.assertEqual(pin["path"], "reference.observed.json")
        result = json.loads((repro / "reference.result.json").read_bytes()); self.assertEqual((result["nobs"], result["dfn"], result["dfd"]), (16, 1, 13))
        self.assertFalse({"known", "completed", "identity", "independent"} & result.keys())


if __name__ == "__main__": unittest.main()
