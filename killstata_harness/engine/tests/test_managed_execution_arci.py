"""受管AR-F v3入口；一次合成真实CLI，其余为拒绝路径与结构替身。"""
from copy import deepcopy
import csv
import hashlib
import importlib
import io
import json
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import numpy as np
import pandas as pd
import scipy

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.managed_lineage import fingerprint_lineage


_PACKAGE = Path(__file__).resolve().parents[1] / "src/killstata_econometrics_engine"
_HARNESS = next(parent for parent in Path(__file__).resolve().parents if (parent / "engine/pyproject.toml").is_file())
_CACHE = Path(__file__).resolve().parents[2] / ".cache/managed-arci-execution-tests"
MODEL = {"engine": "killstata.ar_f@1", "intercept": True, "alpha": .05, "instrument": "z", "missing": "error"}
LEGACY_MODEL = {"engine": "pyfixest.feols@0.60.0", "intercept": False, "weights": None, "vcov": "HC1",
                "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}, "fixef_rm": "none", "collin_tol": 1e-9}
CLI_EVIDENCE = []


def encode(value):
    return (json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2) + "\n").encode()


def numeric(count, intervals=None):
    return {"schema": "killstata_ar_f_result", "version": 1, "nobs": count, "alpha": .05, "dfn": 1, "dfd": count - 3,
            "confidenceSet": {"intervals": [{"lower": None, "upper": None, "lowerClosed": False, "upperClosed": False}] if intervals is None else intervals}}


def fake_fit(frame, *, roles, components, alpha):
    summary = fingerprint_lineage(frame, components=components); count = len(frame)
    mapping = [[None if value is None or value is pd.NA else value for value in row]
               for row in frame[[item[0] for item in components]].itertuples(index=False, name=None)]
    result = numeric(count)
    return result, {"schema": "killstata_managed_ar_f_observations", "version": 1, "entrypoint": "fit_managed_ar_f",
                    "roles": deepcopy(roles), "parameters": {"alpha": alpha, "intercept": True, "homoskedastic": True, "missing": "error"},
                    "input": summary, "expected": summary, "actual": summary, "input_mapping": mapping, "used_mapping": mapping,
                    "used_positions": list(range(count)), "dropped_positions": [], "physical_count": count,
                    "matrix_sha256": "c" * 64, "result": deepcopy(result)}


class ManagedExecutionArciTests(unittest.TestCase):
    def setUp(self):
        _CACHE.mkdir(parents=True, exist_ok=True)
        temporary = tempfile.TemporaryDirectory(dir=_CACHE); self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)

    def modules(self):
        return [importlib.import_module("killstata_econometrics_engine." + name)
                for name in ("managed_execution", "managed_data", "data_changes", "managed_arci", "prefix_cache")]

    def fixture(self, missing=None, expected=True, sidecar=False):
        workspace = self.base / str(uuid4()); run_id = str(uuid4()); frozen = workspace / "inputs/.ks-managed" / run_id
        inputs = frozen / "inputs"; inputs.mkdir(parents=True); (workspace / "repro").mkdir()
        w = [-1.] * 4 + [1.] * 4; z = [-1., -1., 1., 1., -1., -1., 1., 1.]; u = [-1., 1.] * 4
        left = io.StringIO(newline=""); a = csv.writer(left, lineterminator="\n"); a.writerow(["id", "y", "x", "w", "keep", "amount"])
        right = io.StringIO(newline=""); b = csv.writer(right, lineterminator="\n"); b.writerow(["id", "z"])
        for i in range(8):
            x = 2 * z[i] + u[i]; values = {"y": .5 * x + w[i] * z[i] + .25 * u[i], "x": x, "w": w[i], "z": z[i]}
            if i == 0 and missing is not None: values[missing] = ""
            a.writerow([i, values["y"], values["x"], values["w"], 1, i]); b.writerow([i, values["z"]])
        a.writerow([8, "", "", "", 0, 100]); b.writerow([8, ""])
        reads = [{"name": "a", "inputName": "data.csv"}, {"name": "b", "inputName": "instrument.csv"}]
        records = []
        for name, raw in [("data.csv", left.getvalue().encode()), ("instrument.csv", right.getvalue().encode())]:
            (inputs / name).write_bytes(raw); records.append({"inputName": name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw), "confirmation": None, "effectiveReadSHA256": None})
        manifest = {"schema": "killstata_managed_inputs", "version": 1, "status": "prepared", "workspaceId": workspace.name,
                    "workspaceRoot": str(workspace), "runId": run_id, "reads": reads, "inputs": records}
        (frozen / "manifest.json").write_bytes(encode(manifest))
        steps = [{"kind": "merge", "left": "a", "right": "b", "output": "m", "leftOn": ["id"], "rightOn": ["id"], "relationship": "one_to_one", "how": "left", "suffixes": ["", "_right"]},
                 {"kind": "filter", "input": "m", "output": "f", "predicates": [{"column": "keep", "op": "eq", "value": 1}], "match": "all", "missing": "exclude"},
                 {"kind": "winsor", "input": "f", "output": "w", "columns": ["amount"], "lower": .25, "upper": .75, "by": [], "interpolation": "linear", "missing": "preserve"},
                 {"kind": "unit", "input": "w", "output": "d", "column": "amount", "factor": .1, "from": "元", "to": "十元"}]
        plan = {"version": 1, "reads": reads, "steps": steps, "data": "d", "model": deepcopy(MODEL)}
        spec = {"dependent": "y", "explanatory": ["x"], "controls": ["w"], "fixedEffects": [], "clusterBy": [],
                "sample": "公开正交合成数据，明确过滤keep", "inference": "同方差经典AR-F95%", "identification": "仅测试受管执行", "execution": plan}
        run = {"schema": "killstata_managed_execution", "version": 3, "resultKind": "arci", "workspaceId": workspace.name,
               "threadId": str(uuid4()), "turnId": "actual-arci-turn", "runId": run_id, "specId": "a" * 16, "specRevision": 1,
               "codeSHA256": "b" * 64, "spec": spec}
        if expected:
            preview = self.modules()[2].preview_managed_data(frozen / "manifest.json", plan)
            self.assertEqual(preview["status"], "ready", preview["error"])
        else:
            preview = {"status": "ready", "plan": plan}
        envelope = {"schema": "killstata_managed_preview_observations", "version": 1,
                    **{key: run[key] for key in ("workspaceId", "threadId", "codeSHA256")}, "turnId": "approved-preview-turn",
                    "preparedRunId": str(uuid4()), "preview": preview}
        self.write_expected(frozen / "execution.json", run, envelope)
        if sidecar:
            declaration = {"schema": "killstata_prefix_cache_input", "version": 2, **{key: run[key] for key in ("workspaceId", "threadId", "runId", "codeSHA256")},
                           "pythonSHA256": hashlib.sha256(Path(sys.executable).resolve().read_bytes()).hexdigest(), "entries": []}
            path = frozen / "prefix-cache.json"; path.write_bytes(encode(declaration)); path.chmod(0o444)
        return frozen / "execution.json", workspace / "repro" / ("managed-" + run_id) / "outputs", run, envelope

    def write_expected(self, file, run, envelope):
        raw = encode(envelope); file.with_name("expected-preview.json").write_bytes(raw)
        run["preview"] = {"preparedRunId": envelope["preparedRunId"], "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}
        file.write_bytes(encode(run))

    def reject_before_fit(self, file, output):
        execution, _, _, arci, _ = self.modules()
        with patch.object(arci, "fit_managed_ar_f", side_effect=AssertionError("invalid ARCI reached fit")) as fit, \
             patch("killstata_econometrics_engine.managed_fit.fit_managed_feols", side_effect=AssertionError("unexpected legacy fit")) as legacy:
            with self.assertRaises(EngineError): execution.run_managed_execution(file, output)
        fit.assert_not_called(); legacy.assert_not_called(); self.assertFalse(output.parent.exists())

    def test_plan_accepts_only_explicit_closed_arci_model_and_preserves_feols(self):
        _, _, run, _ = self.fixture(expected=False); module = self.modules()[1]; plan = run["spec"]["execution"]
        try: normalized = module._plan(plan)
        except EngineError as error: self.fail("explicit ARCI plan is not supported: " + error.message_zh)
        self.assertEqual(normalized, plan); self.assertIsNot(normalized, plan)
        changes = [{"alpha": .1}, {"alpha": True}, {"intercept": False}, {"intercept": 1}, {"missing": "drop"},
                   {"instrument": ""}, {"weights": None}, {"vcov": "iid"}, {"engine": "unknown"}, {"command": "arbitrary"}]
        for change in changes:
            bad = deepcopy(plan); bad["model"].update(change)
            with self.subTest(change=change), self.assertRaises(EngineError): module._plan(bad)
        legacy = {**deepcopy(plan), "model": deepcopy(LEGACY_MODEL)}; self.assertEqual(encode(module._plan(legacy)), encode(legacy))

    def test_real_cli_v3_observes_same_full_rows_and_writes_raw_numeric_artifacts(self):
        file, output, run, envelope = self.fixture(sidecar=True); before = {p: p.read_bytes() for p in file.parent.rglob("*") if p.is_file()}
        bootstrap = "import runpy,sys;sys.path.insert(0,sys.argv[1]);import killstata_econometrics_engine as p;p.__path__.insert(0,sys.argv[2]);sys.argv=['managed_execution',*sys.argv[3:]];runpy.run_module('killstata_econometrics_engine.managed_execution',run_name='__main__')"
        command = [sys.executable, "-I", "-B", "-c", bootstrap, str(_HARNESS / "engine/src"), str(_PACKAGE), "--manifest", str(file), "--output", str(output)]
        result = subprocess.run(command, cwd=file.parents[3], capture_output=True, text=True, timeout=30, env={"PATH": "/usr/bin:/bin", "OPENBLAS_NUM_THREADS": "1"})
        CLI_EVIDENCE.append({"command": command, "exitCode": result.returncode, "stdout": result.stdout, "stderr": result.stderr,
                             "artifacts": [{"path": p.name, "sha256": hashlib.sha256(p.read_bytes()).hexdigest(), "bytes": len(p.read_bytes()), "raw": p.read_bytes().decode("utf-8")} for p in output.iterdir() if p.is_file()] if output.exists() else []})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        value = json.loads(result.stdout); observed = json.loads((output / "run.observed.json").read_bytes())
        self.assertEqual(set(observed), set("schema version resultKind workspaceId threadId turnId runId specId specRevision codeSHA256 reads steps fit result preview environment".split()))
        self.assertEqual((observed["version"], observed["resultKind"]), (3, "arci")); self.assertEqual(value["runId"], run["runId"])
        self.assertEqual(observed["environment"], {"python": platform.python_version(), "numpy": np.__version__, "pandas": pd.__version__, "scipy": scipy.__version__})
        fit = observed["fit"]; self.assertEqual(fit["roles"], {"dependent": "y", "endogenous": "x", "instrument": "z", "control": "w"})
        self.assertEqual(fit["physical_count"], 8); self.assertEqual(fit["used_positions"], list(range(8))); self.assertEqual(fit["dropped_positions"], [])
        self.assertEqual(fit["input_mapping"], fit["used_mapping"]); self.assertEqual(fit["input"], envelope["preview"]["final"]["proof"]["lineage"])
        self.assertEqual([s["after"]["rows"] for s in observed["steps"]], [9, 8, 8, 8])
        record = json.loads((output / "model.result.json").read_bytes()); self.assertEqual(record, fit["result"]); self.assertEqual(record["nobs"], 8)
        self.assertFalse({"identity", "coefficients", "vcov", "known", "completed", "actual_sample"} & record.keys())
        self.assertFalse((output / "native.result.json").exists())
        rows = list(csv.reader(io.StringIO((output / "model.result.csv").read_text())))
        self.assertEqual(rows[0], ["lower", "upper", "lowerClosed", "upperClosed"]); self.assertEqual(rows[1][2:], ["true", "true"])
        for key in ("result", "preview"):
            ref = observed[key]; raw = (output / ref["path"]).read_bytes(); self.assertEqual(ref, {"path": ref["path"], "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        self.assertEqual(json.loads((output / "data.preview.observed.json").read_bytes()), envelope["preview"])
        cache = json.loads((output / value["prefixCache"]["path"]).read_bytes()); self.assertEqual([item["status"] for item in cache["entries"]], ["computed"] * 4)
        self.assertEqual({p: p.read_bytes() for p in before}, before)

    def test_versions_result_kind_scope_and_exact_spec_roles_reject_before_fit(self):
        mutations = [lambda r: r.update(version=2), lambda r: r.update(version=4), lambda r: r.update(resultKind="feols"), lambda r: r.pop("preview"),
                     lambda r: r.update(completed=True), lambda r: r.update(workspaceId=str(uuid4())), lambda r: r.update(threadId="bad"),
                     lambda r: r["spec"].update(controls=[]), lambda r: r["spec"].update(explanatory=["x", "w"]),
                     lambda r: r["spec"].update(fixedEffects=["id"]), lambda r: r["spec"].update(clusterBy=["id"]),
                     lambda r: r["spec"].update(dependent="x"), lambda r: r["spec"]["execution"]["model"].update(instrument="w"),
                     lambda r: r["spec"]["execution"]["model"].update(alpha=.1), lambda r: r["spec"].update(methodPackage="unimplemented"),
                     lambda r: r["spec"]["execution"].update(model=deepcopy(LEGACY_MODEL))]
        for index, mutate in enumerate(mutations):
            with self.subTest(index=index):
                file, output, run, envelope = self.fixture(); mutate(run)
                if "preview" in run: self.write_expected(file, run, envelope)
                else: file.write_bytes(encode(run))
                self.reject_before_fit(file, output)

    def test_frozen_input_or_read_confirmation_changes_reject_before_fit(self):
        for name in ("input", "confirmation"):
            file, output, _, _ = self.fixture(); inputs = file.parent / "inputs"
            if name == "input": (inputs / "data.csv").write_bytes((inputs / "data.csv").read_bytes() + b"\n")
            else:
                metadata = inputs / ".ks-meta"; metadata.mkdir(); (metadata / "data.csv.read.json").write_text("{}")
            self.reject_before_fit(file, output)

    def test_bad_expected_sha_bytes_scope_and_same_n_changed_frame_refuse_fit(self):
        for name in ("sha", "bytes", "thread", "code", "statistics", "values"):
            with self.subTest(name=name):
                file, output, run, expected = self.fixture(); execution, data, _, _, _ = self.modules()
                if name in ("sha", "bytes"):
                    run["preview"]["sha256" if name == "sha" else "bytes"] = "0" * 64 if name == "sha" else True
                    file.write_bytes(encode(run))
                elif name in ("thread", "code", "statistics"):
                    if name == "statistics": expected["preview"]["final"]["statistics"]["rows"] += 1
                    else: expected["threadId" if name == "thread" else "codeSHA256"] = str(uuid4()) if name == "thread" else "0" * 64
                    self.write_expected(file, run, expected)
                if name == "values":
                    reader = data.tables.read_table
                    def changed(source, **kwargs):
                        frame = reader(source, **kwargs)
                        if Path(source).name == "data.csv": frame.loc[0, "x"] = 42
                        return frame
                    with patch.object(data.tables, "read_table", side_effect=changed): self.reject_before_fit(file, output)
                else: self.reject_before_fit(file, output)

    def test_missing_values_in_any_role_fail_without_implicit_row_drop(self):
        execution, _, _, arci, _ = self.modules(); original = arci.fit_managed_ar_f
        for role in ("y", "x", "z", "w"):
            with self.subTest(role=role):
                file, output, _, _ = self.fixture(missing=role)
                with patch.object(arci, "fit_managed_ar_f", wraps=original) as actual, self.assertRaises(EngineError): execution.run_managed_execution(file, output)
                actual.assert_called_once(); self.assertFalse(output.parent.exists())

    def test_tampered_execution_expected_input_and_repro_after_fit_never_publish(self):
        execution, _, _, arci, _ = self.modules()
        for name in ("execution", "expected", "repro"):
            with self.subTest(name=name):
                file, output, _, _ = self.fixture()
                def change(*args, **kwargs):
                    result = fake_fit(*args, **kwargs)
                    if name == "repro":
                        root = file.parents[3]; outside = root / "outside"; outside.mkdir(); (root / "repro").rename(root / "repro-original"); (root / "repro").symlink_to(outside, target_is_directory=True)
                    else:
                        path = file if name == "execution" else file.with_name("expected-preview.json"); path.write_bytes(path.read_bytes() + b" ")
                    return result
                with patch.object(arci, "fit_managed_ar_f", side_effect=change), self.assertRaises(EngineError): execution.run_managed_execution(file, output)
                self.assertFalse((output / "run.observed.json").exists())

    def test_arci_csv_shapes_and_facts_cannot_be_replaced_by_legacy_writer(self):
        execution, _, _, arci, _ = self.modules()
        shapes = [[], [{"lower": None, "upper": None, "lowerClosed": False, "upperClosed": False}],
                  [{"lower": None, "upper": -1., "lowerClosed": False, "upperClosed": True}, {"lower": 2., "upper": None, "lowerClosed": True, "upperClosed": False}]]
        for intervals in shapes:
            file, output, _, _ = self.fixture()
            def fit(*args, **kwargs):
                result, facts = fake_fit(*args, **kwargs); result["confidenceSet"]["intervals"] = deepcopy(intervals); facts["result"] = deepcopy(result); return result, facts
            with patch.object(arci, "fit_managed_ar_f", side_effect=fit), patch("killstata_econometrics_engine.save_result.save_result", side_effect=AssertionError("legacy writer used")):
                observed = execution.run_managed_execution(file, output)
            rows = list(csv.reader(io.StringIO((output / "model.result.csv").read_text()))); self.assertEqual(len(rows), 1 + len(intervals))
            self.assertEqual(observed["fit"]["result"]["confidenceSet"]["intervals"], intervals)
            if intervals and intervals[0]["lower"] is None: self.assertEqual(rows[1][0], ""); self.assertEqual(rows[1][2], "false")

    def test_result_and_full_row_role_facts_must_agree_before_final_observation(self):
        execution, _, _, arci, _ = self.modules()
        for name in ("result", "count", "roles", "df"):
            file, output, _, _ = self.fixture()
            def changed(*args, **kwargs):
                result, facts = fake_fit(*args, **kwargs)
                if name == "result": facts["result"]["confidenceSet"]["intervals"] = []
                elif name == "count": facts["physical_count"] -= 1
                elif name == "roles": facts["roles"]["instrument"] = "x"
                else: result["dfd"] -= 1
                return result, facts
            with patch.object(arci, "fit_managed_ar_f", side_effect=changed), self.assertRaises(EngineError): execution.run_managed_execution(file, output)
            self.assertFalse((output / "run.observed.json").exists())

    def test_empty_cache_sidecar_does_not_bypass_v3_kind_or_model_guards(self):
        _, _, _, _, cache = self.modules()
        for change in (lambda r: r.update(version=1), lambda r: r.update(version=3, resultKind="bad"),
                       lambda r: r.update(version=2), lambda r: r["spec"]["execution"]["model"].update(alpha=.1),
                       lambda r: r["spec"]["execution"].update(model=deepcopy(LEGACY_MODEL))):
            file, output, run, _ = self.fixture(sidecar=True); change(run); file.write_bytes(encode(run))
            with self.assertRaises(EngineError): cache.open_prefix_cache(file, output, run["codeSHA256"])


if __name__ == "__main__":
    unittest.main()
