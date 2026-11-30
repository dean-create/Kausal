"""离线复现归档和进程合同；所有child都是明示替身，不进行拟合。"""
from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import runpy
import stat
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid
import warnings
import zipfile

ROOT = Path(__file__).parents[2]
EXPECTED = ("model.result.json", "model.result.csv", "run.observed.json", "data.preview.observed.json")
REPORT_FILES = ("table.json", "table.md", "table.csv", "table.tex", "table.docx", "table.xlsx", "report.md", "coefficients.svg", "derivation.json")
ENV = {"python": ".".join(map(str, sys.version_info[:3])), "numpy": "2.5.3", "pandas": "3.0.5", "scipy": "1.18.1", "pyfixest": "0.60.0"}


def raw(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def fp(value):
    return {"sha256": hashlib.sha256(value).hexdigest(), "bytes": len(value)}


def fixture():
    ids = {key: str(uuid.uuid4()) for key in ("workspaceId", "deliveryId", "threadId", "runId")}
    original_root = "/original/research/" + ids["workspaceId"]
    code = {"pyproject.toml": b"# frozen synthetic code; never executed\n", "requirements.lock": b"numpy==2.5.3\npandas==3.0.5\nscipy==1.18.1\npyfixest==0.60.0\n",
            "src/killstata_econometrics_engine/__init__.py": b"# transport fixture only\n", "src/killstata_econometrics_engine/managed_execution.py": b"raise RuntimeError('test must mock child')\n"}
    code_files = [{"path": name, **fp(value)} for name, value in sorted(code.items())]
    code_digest = hashlib.sha256(b"KillStata.managed-code.v1\0" + raw(code_files).rstrip(b"\n")).hexdigest()
    code_record = {"schema": "killstata_managed_code", "version": 1, "status": "code_prepared", "workspaceId": ids["workspaceId"], "workspaceRoot": original_root, "runId": ids["runId"], "digest": code_digest, "files": code_files}
    data, confirmation = b"id,x,y\n1,2,5\n", raw({"confirmedBy": "user", "comment": "synthetic confirmation"})
    plan = {"version": 1, "reads": [{"name": "a", "inputName": "data.csv"}], "steps": [], "data": "a", "model": {"engine": "pyfixest.feols@0.60.0"}}
    spec = {"dependent": "y", "explanatory": ["x"], "controls": [], "fixedEffects": [], "clusterBy": [], "sample": "fixed", "inference": "iid", "identification": "synthetic", "execution": plan}
    prepared = {"schema": "killstata_managed_inputs", "version": 1, "status": "prepared", "workspaceId": ids["workspaceId"], "workspaceRoot": original_root, "runId": ids["runId"], "reads": plan["reads"],
                "inputs": [{"inputName": "data.csv", **fp(data), "confirmation": fp(confirmation), "effectiveReadSHA256": None}]}
    binding = {"preparedRunId": str(uuid.uuid4()), **{key: "a" * 64 for key in ("productDigest", "contextDigest", "baseInstructionsSHA256", "developerInstructionsSHA256", "conventionsSHA256")}}
    preview = {"status": "ready", "plan": plan, "synthetic": "no fit"}
    envelope = {"schema": "killstata_managed_preview_observations", "version": 1, "workspaceId": ids["workspaceId"], "threadId": ids["threadId"], "turnId": "prepare-turn", "preparedRunId": binding["preparedRunId"], "codeSHA256": code_digest, "preview": preview}
    execution = {"schema": "killstata_managed_execution", "version": 2, **{key: ids[key] for key in ("workspaceId", "threadId", "runId")}, "turnId": "execution-turn", "specId": "b" * 16, "specRevision": 1, "codeSHA256": code_digest, "spec": spec,
                 "preview": {"preparedRunId": binding["preparedRunId"], **fp(raw(envelope))}}
    result = {"schema_version": 2, "identity": {"run_id": ids["runId"], "spec_id": execution["specId"], "spec_revision": 1, "code_sha256": code_digest}, "environment": {key: ENV[key] for key in ("python", "numpy", "pandas", "scipy")}}
    expected = {"model.result.json": raw(result), "model.result.csv": b"term,estimate\nx,2.5\n", "data.preview.observed.json": raw(preview)}
    observed = {"schema": "killstata_managed_execution_observations", "version": 2, **{key: execution[key] for key in ("workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256")},
                "result": {"path": "model.result.json", **fp(expected["model.result.json"])}, "preview": {"path": "data.preview.observed.json", **fp(expected["data.preview.observed.json"])}, "fit": {"library_version": ENV["pyfixest"]}}
    expected["run.observed.json"] = raw(observed)
    artifacts = [{"path": "managed/" + ids["runId"] + "/" + name, **fp(expected[name])} for name in EXPECTED]
    run = {"schema": "killstata_portable_run", "version": 1, **ids, "turnId": execution["turnId"], "specId": execution["specId"], "specRevision": 1, "spec": spec, "executionBinding": binding, "codeDigest": code_digest,
           "executionSHA256": fp(raw(execution))["sha256"], "preview": {"preparedRunId": binding["preparedRunId"], "expected": fp(raw(envelope)), "observed": artifacts[3], "previewDigest": "c" * 64}, "artifacts": artifacts, "environment": ENV}
    files = {"__main__.py": (ROOT / "config/portable-main.py").read_bytes(), "reproduce.py": (ROOT / "config/portable-repro.py").read_bytes(), "README.md": b"Trusted local Python; no OS sandbox; not research validation.\n",
             "source/run.json": raw(run), "source/prepared.json": raw(prepared), "source/code-manifest.json": raw(code_record), "source/execution.json": raw(execution), "source/expected-preview.json": raw(envelope),
             "source/inputs/data.csv": data, "source/inputs/.ks-meta/data.csv.read.json": confirmation,
             **{"source/code/" + name: value for name, value in code.items()}, **{"expected/" + name: value for name, value in expected.items()}}
    manifest = {"schema": "killstata_portable_reproduction", "version": 1, **ids, "codeDigest": code_digest, "environment": ENV, "expected": [{"path": name, **fp(expected[name])} for name in EXPECTED]}
    return files, manifest, expected


def bundle(file, files, manifest, *, extra=None, alter_info=None):
    def role(name):
        if name in ("__main__.py", "reproduce.py"): return "bootstrap"
        if name.startswith("source/inputs/"): return "input"
        if name.startswith("source/code/"): return "code"
        if name.startswith("source/outputs-code/"): return "script"
        if name.startswith("expected/"): return "expected"
        if name.startswith("report/code/"): return "renderer"
        if name.startswith("report/expected/"): return "derived"
        return "metadata"
    manifest = {**manifest, "files": [{"path": name, **fp(value), "role": role(name)} for name, value in sorted(files.items())]}
    entries = {**files, "manifest.json": raw(manifest)}
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)
        with zipfile.ZipFile(file, "w", zipfile.ZIP_DEFLATED) as archive:
            for name, value in entries.items():
                info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0)); info.create_system = 3; info.external_attr = (stat.S_IFREG | 0o444) << 16; info.compress_type = zipfile.ZIP_DEFLATED
                if alter_info: alter_info(info)
                archive.writestr(info, value)
            if extra: archive.writestr(*extra)
    return file


def report_fixture():
    files, manifest, expected = fixture()
    report_id = str(uuid.uuid4())
    code = {"pyproject.toml": b"# separate renderer\n", "requirements.lock": files["source/code/requirements.lock"],
            "src/killstata_econometrics_engine/__init__.py": b"# renderer package\n", "src/killstata_econometrics_engine/managed_execution.py": b"# never used for rendering\n", "src/killstata_econometrics_engine/report_export.py": b"raise RuntimeError('report child must be mocked')\n"}
    inventory = [{"path": name, **fp(value)} for name, value in sorted(code.items())]
    fingerprint = hashlib.sha256(b"KillStata.managed-code.v1\0" + raw(inventory).rstrip(b"\n")).hexdigest()
    renderer = {"schema": "killstata_report_renderer", "version": 1, "workspaceId": manifest["workspaceId"], "reportId": report_id, "origin": "captured_before_execution", "digest": fingerprint, "files": inventory}
    derived = {name: ("explicit report transport fake: " + name).encode() for name in REPORT_FILES}
    record = {"schema": "killstata_report", "version": 1, "id": report_id, "workspaceId": manifest["workspaceId"], "deliveryId": manifest["deliveryId"], "threadId": manifest["threadId"], "createdAt": 1,
              "rendererFingerprint": fingerprint, "options": {"title": "原论文表", "interpretation": "解释\n不认证", "limitations": "", "precision": 5, "uncertainty": "ci", "stars": False},
              "models": [{"id": "model-0", "path": "managed/" + manifest["runId"] + "/model.result.json", "label": "表头🧪", "role": "robustness", **fp(expected["model.result.json"])}],
              "files": [{"path": name, **fp(derived[name])} for name in REPORT_FILES], "notice": "排版不授来源认证"}
    files.update({"report/record.json": raw(record), "report/renderer-manifest.json": raw(renderer), **{"report/code/" + name: value for name, value in code.items()}, **{"report/expected/" + name: value for name, value in derived.items()}})
    manifest.update(version=2, report={"id": report_id, "rendererDigest": fingerprint, "rendererOrigin": renderer["origin"]})
    return files, manifest, expected, derived, record


def script_fixture():
    ids = {key: str(uuid.uuid4()) for key in ("workspaceId", "deliveryId", "threadId")}
    code = {
        "pyproject.toml": b"# frozen script engine metadata\n",
        "requirements.lock": b"numpy==2.5.3\npandas==3.0.5\nscipy==1.18.1\npyfixest==0.60.0\n",
        "src/killstata_econometrics_engine/__init__.py": b"MARKER = 'frozen-engine-v3'\n",
    }
    code_files = [{"path": name, **fp(value)} for name, value in sorted(code.items())]
    code_digest = hashlib.sha256(b"KillStata.managed-code.v1\0" + raw(code_files).rstrip(b"\n")).hexdigest()
    data = b"id,y\n1,10\n2,20\n"
    read_meta = raw({"confirmedBy": "user", "sheet": "Sheet1"})
    helper_py = b"def double_sum(lines):\n    return sum(int(row.split(',')[1]) for row in lines[1:] if row.strip()) * 2\n"
    analysis_py = (
        b"import json, os\n"
        b"from pathlib import Path\n"
        b"import killstata_econometrics_engine as eng\n"
        b"from helpers import double_sum\n"
        b"lines = Path('../inputs/data.csv').read_text(encoding='utf-8').splitlines()\n"
        b"meta = json.loads(Path('../inputs/.ks-meta/data.csv.read.json').read_text(encoding='utf-8'))\n"
        b"out = {'marker': eng.MARKER, 'total': double_sum(lines), 'sheet': meta['sheet'], 'hashseed': os.environ.get('PYTHONHASHSEED'), 'mpl': os.environ.get('MPLBACKEND'), 'has_xdg': bool(os.environ.get('XDG_CACHE_HOME'))}\n"
        b"Path('result.json').write_text(json.dumps(out, sort_keys=True) + '\\n', encoding='utf-8')\n"
        b"Path('sample_flow.json').write_text(json.dumps({'rows': 2}, sort_keys=True) + '\\n', encoding='utf-8')\n"
    )
    expected_result = (json.dumps({
        "has_xdg": True, "hashseed": "0", "marker": "frozen-engine-v3", "mpl": "Agg", "sheet": "Sheet1", "total": 60,
    }, sort_keys=True) + "\n").encode("utf-8")
    expected_flow = (json.dumps({"rows": 2}, sort_keys=True) + "\n").encode("utf-8")
    expected = {"result.json": expected_result, "sample_flow.json": expected_flow}
    files = {
        "__main__.py": (ROOT / "config/portable-main.py").read_bytes(),
        "reproduce.py": (ROOT / "config/portable-repro.py").read_bytes(),
        "README.md": b"Script portable reproduction archive.\n",
        "source/inputs/data.csv": data,
        "source/inputs/.ks-meta/data.csv.read.json": read_meta,
        **{"source/code/" + name: value for name, value in code.items()},
        "source/outputs-code/analysis.py": analysis_py,
        "source/outputs-code/helpers.py": helper_py,
        **{"expected/" + name: value for name, value in expected.items()},
    }
    env_meta = {**ENV, "platform": "darwin-arm64", "model": "", "harnessVersion": "test"}
    manifest = {
        "schema": "killstata_portable_reproduction",
        "version": 3,
        "mode": "script",
        **ids,
        "entrypoint": "analysis.py",
        "support": ["helpers.py"],
        "codeDigest": code_digest,
        "environment": env_meta,
        "expected": [{"path": name, **fp(value)} for name, value in sorted(expected.items())],
    }
    return files, manifest, expected


class FakeChild:
    def __init__(self, command, options, expected, *, kind="good", mutate=None):
        self.command, self.options, self.kind = command, options, kind
        self.waits, self.kills, self.returncode = [], 0, None
        output = Path(command[command.index("--output") + 1])
        if output.parent.exists(): raise AssertionError("runner precreated managed run parent")
        output.mkdir(parents=True)
        for name, value in expected.items():
            if kind == "missing" and name == "model.result.csv": continue
            if kind in ("preview", "csv") and name == ("data.preview.observed.json" if kind == "preview" else "model.result.csv"): value += b"changed"
            (output / name).write_bytes(value)
        if mutate: mutate(command, options)

    def wait(self, timeout=None):
        self.waits.append(timeout)
        if self.kills: self.returncode = -9
        elif self.kind == "timeout": raise subprocess.TimeoutExpired(self.command, timeout)
        elif self.kind == "cancel": raise KeyboardInterrupt
        else: self.returncode = 1 if self.kind == "exit" else 0
        return self.returncode

    def kill(self): self.kills += 1
    def poll(self): return self.returncode


class FakeReportChild(FakeChild):
    def __init__(self, command, options, expected, *, kind="good"):
        self.command, self.options, self.kind = command, options, kind
        self.waits, self.kills, self.returncode = [], 0, None
        request_path = Path(command[command.index("--manifest") + 1]); self.request = json.loads(request_path.read_bytes())
        self.input_raw = (request_path.parent / "model-0.json").read_bytes()
        output = Path(command[command.index("--output") + 1])
        if not output.parent.is_dir() or output.exists(): raise AssertionError("report runtime parent contract invalid")
        output.mkdir()
        for name, value in expected.items():
            if kind == "missing" and name == "derivation.json": continue
            if kind == "tamper:" + name: value += b"changed"
            (output / name).write_bytes(value)


class PortableReproductionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = ROOT / "config/portable-repro.py"
        spec = importlib.util.spec_from_file_location("portable_repro_test_subject", path)
        cls.api = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.api)

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(); self.addCleanup(self.folder.cleanup)
        self.base = Path(self.folder.name).resolve(); self.files, self.manifest, self.expected = fixture()
        self.archive = bundle(self.base / "package.zip", self.files, self.manifest)
        self.output = self.base / "new-replay"
        self.children = []
        self.versions = patch.object(self.api.importlib.metadata, "version", side_effect=lambda name: ENV[name])
        self.versions.start(); self.addCleanup(self.versions.stop)

    def execute(self, kind="good", mutate=None):
        def spawn(command, **options):
            child = FakeChild(command, options, self.expected, kind=kind, mutate=mutate); self.children.append(child); return child
        with patch.object(self.api.subprocess, "Popen", side_effect=spawn):
            return self.api.run_archive(str(self.archive), str(self.output))

    def test_runner_exists(self):
        self.assertTrue((Path(__file__).parents[2] / "config/portable-repro.py").is_file(), "缺少stdlib离线复现入口")

    def test_complete_clone_preserves_ids_only_relocates_prepared_and_uses_clean_environment(self):
        before = self.archive.read_bytes()
        with patch.dict(os.environ, {"API_KEY": "must-not-inherit", "PYTHONPATH": "/forbidden/original"}): result = self.execute()
        self.assertEqual(result["status"], "strict_bytes_match")
        self.assertEqual([item["status"] for item in result["files"]], ["match"] * 4)
        self.assertEqual(len(self.children), 1); child = self.children[0]
        self.assertEqual(child.waits, [600]); self.assertEqual(child.kills, 0)
        self.assertEqual(child.command[:4], [sys.executable, "-P", "-m", "killstata_econometrics_engine.managed_execution"])
        self.assertNotIn("API_KEY", child.options["env"]); self.assertNotIn("/original/research", json.dumps(child.command) + json.dumps(child.options["env"]))
        self.assertEqual(set(child.options["env"]), {"PATH", "PYTHONPATH", "PYTHONDONTWRITEBYTECODE", "PYTHONHASHSEED", "MPLBACKEND", "HOME", "TMPDIR", "MPLCONFIGDIR", "NUMBA_CACHE_DIR"})
        self.assertTrue(child.options["env"]["NUMBA_CACHE_DIR"].endswith("/runtime/jit-cache"))
        execution_path = Path(child.command[child.command.index("--manifest") + 1]); snapshot = execution_path.parent
        original, transformed = json.loads(self.files["source/prepared.json"]), json.loads((snapshot / "manifest.json").read_bytes())
        self.assertEqual({**original, "workspaceRoot": transformed["workspaceRoot"]}, transformed)
        self.assertNotEqual(original["workspaceRoot"], transformed["workspaceRoot"])
        self.assertEqual(execution_path.read_bytes(), self.files["source/execution.json"])
        self.assertEqual((snapshot / "inputs/.ks-meta/data.csv.read.json").read_bytes(), self.files["source/inputs/.ks-meta/data.csv.read.json"])
        self.assertEqual((snapshot / "inputs/data.csv").stat().st_mode & 0o777, 0o444)
        self.assertEqual(self.archive.read_bytes(), before)
        self.assertEqual(json.loads((self.output / "replay-result.json").read_bytes()), result)

    def test_child_nonzero_timeout_cancel_missing_csv_and_changed_preview_fail_and_wait_owned_child(self):
        for kind, reason in (("exit", "child_failed"), ("timeout", "timeout"), ("cancel", "cancelled"), ("missing", "artifact_mismatch"), ("preview", "artifact_mismatch"), ("csv", "artifact_mismatch")):
            with self.subTest(kind=kind):
                self.output = self.base / kind
                result = self.execute(kind)
                self.assertEqual(result["status"], "failed"); self.assertEqual(result["reason"], reason)
                child = self.children[-1]
                self.assertIsNotNone(child.returncode)
                self.assertEqual(child.kills, int(kind in ("timeout", "cancel")))
                self.assertEqual(len(child.waits), 2 if child.kills else 1)
                self.assertTrue((self.output / "replay-result.json").is_file())

    def test_clone_or_source_mutation_and_source_mode_change_reject_even_if_child_returns_zero(self):
        for name in ("clone", "source", "mode"):
            with self.subTest(name=name):
                self.output = self.base / name
                def mutate(command, _options):
                    snapshot = Path(command[command.index("--manifest") + 1]).parent
                    target = snapshot / "inputs/data.csv" if name != "source" else self.output / "package/source/inputs/data.csv"
                    target.chmod(0o600)
                    if name != "mode": target.write_bytes(b"changed")
                result = self.execute(mutate=mutate)
                self.assertEqual((result["status"], result["reason"]), ("failed", "source_changed"))

    def test_archive_path_aliases_extra_duplicate_special_compression_and_bad_hash_reject_before_child(self):
        variants = [("traversal", "../evil"), ("absolute", "/evil"), ("backslash", "source\\evil"), ("colon", "C:evil"), ("control", "evil\x01"), ("extra", "extra.txt"), ("case", "SOURCE/run.json"), ("nfc", "source/inputs/e\u0301.csv")]
        for name, entry in variants:
            with self.subTest(name=name):
                files = dict(self.files)
                if name == "nfc": files["source/inputs/é.csv"] = b"x"
                bundle(self.archive, files, self.manifest, extra=(entry, b"bad"))
                with patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError): self.api.run_archive(str(self.archive), str(self.output))
                child.assert_not_called(); self.assertFalse(self.output.exists())
        for name in ("duplicate", "symlink", "fifo", "compression", "hash", "encrypted"):
            with self.subTest(name=name):
                def alter(info):
                    if info.filename == "README.md":
                        if name == "symlink": info.external_attr = (stat.S_IFLNK | 0o777) << 16
                        if name == "fifo": info.external_attr = (stat.S_IFIFO | 0o600) << 16
                        if name == "compression": info.compress_type = zipfile.ZIP_BZIP2
                bundle(self.archive, self.files, self.manifest, extra=("README.md", b"duplicate") if name == "duplicate" else None, alter_info=alter)
                if name == "hash":
                    with zipfile.ZipFile(self.archive) as source: entries = {item.filename: source.read(item) for item in source.infolist()}
                    entries["README.md"] += b"modified"
                    with zipfile.ZipFile(self.archive, "w") as archive:
                        for item, value in entries.items(): archive.writestr(item, value)
                if name == "encrypted":
                    value = bytearray(self.archive.read_bytes()); offset = value.index(b"PK\x01\x02") + 8
                    struct.pack_into("<H", value, offset, struct.unpack_from("<H", value, offset)[0] | 1); self.archive.write_bytes(value)
                with patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError): self.api.run_archive(str(self.archive), str(self.output))
                child.assert_not_called()

    def test_duplicate_identical_zip_entry_and_modified_confirmation_are_independently_rejected(self):
        bundle(self.archive, self.files, self.manifest, extra=("README.md", self.files["README.md"]))
        with self.assertRaises(self.api.ReplayError): self.api.archive(self.archive)
        files = dict(self.files); files["source/inputs/.ks-meta/data.csv.read.json"] = raw({"confirmedBy": "changed"})
        bundle(self.archive, files, self.manifest)
        manifest, content, _ = self.api.archive(self.archive)
        with self.assertRaises(self.api.ReplayError): self.api.bindings(manifest, content)

    def test_more_than_512_code_files_and_lock_mismatch_reject_before_child(self):
        files = dict(self.files); code = json.loads(files["source/code-manifest.json"]); code["files"] *= 129
        files["source/code-manifest.json"] = raw(code); bundle(self.archive, files, self.manifest)
        with patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError): self.api.run_archive(str(self.archive), str(self.output))
        child.assert_not_called()
        for lock in (b"numpy==0\npandas==3.0.5\nscipy==1.18.1\npyfixest==0.60.0\n", b"-r other.txt\n", b"numpy==2.5.3\nNUMPY==2.5.3\n"):
            with self.subTest(lock=lock), self.assertRaises(self.api.ReplayError): self.api.environment(ENV, lock)

    def test_output_identity_swap_never_writes_into_foreign_directory(self):
        foreign = self.base / "foreign"; foreign.mkdir(); marker = foreign / "marker"; marker.write_bytes(b"keep")
        def mutate(_command, _options):
            self.output.rename(self.output.with_name("owned-kept")); self.output.symlink_to(foreign, target_is_directory=True)
        with self.assertRaises(self.api.ReplayError): self.execute(mutate=mutate)
        self.assertEqual(marker.read_bytes(), b"keep"); self.assertFalse((foreign / "replay-result.json").exists())
        self.assertIsNotNone(self.children[-1].returncode)

    def test_duplicate_json_keys_nonfinite_bad_bindings_missing_confirmation_and_extra_code_reject(self):
        edits = [lambda files: files.update({"source/run.json": b'{"schema":1,"schema":2}'}), lambda files: files.update({"source/run.json": b'{"x":1e999}'}),
                 lambda files: files.pop("source/inputs/.ks-meta/data.csv.read.json"), lambda files: files.update({"source/code/extra.py": b"# undeclared"})]
        for key in ("workspaceId", "runId", "specId", "codeDigest", "executionSHA256"):
            def edit(files, key=key):
                run = json.loads(files["source/run.json"]); run[key] = "0" * 64; files["source/run.json"] = raw(run)
            edits.append(edit)
        def wrong_type(files):
            prepared = json.loads(files["source/prepared.json"]); prepared["inputs"] = [1]; files["source/prepared.json"] = raw(prepared)
        edits.append(wrong_type)
        for i, edit in enumerate(edits):
            with self.subTest(edit=i):
                files = dict(self.files); edit(files); bundle(self.archive, files, self.manifest)
                with patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError): self.api.run_archive(str(self.archive), str(self.output))
                child.assert_not_called(); self.assertFalse(self.output.exists())

    def test_dependency_missing_version_or_lock_mismatch_rejects_before_child_and_keeps_failure_record(self):
        for name, lookup in (("missing", self.api.importlib.metadata.PackageNotFoundError("numpy")), ("version", "wrong")):
            with self.subTest(name=name):
                self.output = self.base / name
                with patch.object(self.api.importlib.metadata, "version", side_effect=lookup if isinstance(lookup, Exception) else None, return_value=lookup), patch.object(self.api.subprocess, "Popen") as child:
                    result = self.api.run_archive(str(self.archive), str(self.output))
                self.assertEqual((result["status"], result["reason"]), ("failed", "environment_mismatch")); child.assert_not_called()

    def test_existing_output_or_symlink_ancestor_does_not_overwrite_anything(self):
        self.output.mkdir(); marker = self.output / "marker"; marker.write_bytes(b"keep")
        with patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError): self.api.run_archive(str(self.archive), str(self.output))
        self.assertEqual(marker.read_bytes(), b"keep"); child.assert_not_called()
        target = self.base / "real"; target.mkdir(); link = self.base / "link"; link.symlink_to(target, target_is_directory=True)
        with patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError): self.api.run_archive(str(self.archive), str(link / "new"))
        self.assertFalse((target / "new").exists()); child.assert_not_called()

    def test_count_total_code_limits_and_actual_decompression_stream_are_bounded(self):
        for key, limit in (("MAX_FILES", 1), ("MAX_BYTES", 1), ("CODE_FILE_BYTES", 1), ("CODE_BYTES", 1)):
            with self.subTest(key=key), patch.object(self.api, key, limit), patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError):
                self.api.run_archive(str(self.archive), str(self.output))
            child.assert_not_called()
        original = zipfile.ZipFile.open
        def oversized(archive, info, *args, **kwargs):
            if info.filename == "README.md": return io.BytesIO(b"a" * (info.file_size + 1))
            return original(archive, info, *args, **kwargs)
        with patch.object(zipfile.ZipFile, "open", oversized), patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError): self.api.run_archive(str(self.archive), str(self.output))
        child.assert_not_called()

    def test_main_failure_never_returns_zero_or_leaks_traceback(self):
        output = io.StringIO()
        with redirect_stdout(output): code = self.api.main(["--output", str(self.output)], archive_path=str(self.base / "absent.zip"))
        self.assertEqual(code, 1); self.assertEqual(json.loads(output.getvalue())["status"], "failed")
        self.assertNotIn("Traceback", output.getvalue())

    def test_zipapp_thin_entry_runs_packaged_runner_with_mocked_child_only(self):
        output = io.StringIO()
        def spawn(command, **options):
            child = FakeChild(command, options, self.expected); self.children.append(child); return child
        prior = sys.modules.pop("reproduce", None)
        try:
            with patch.object(sys, "argv", [str(self.archive), "--output", str(self.output)]), patch.object(subprocess, "Popen", side_effect=spawn), redirect_stdout(output), self.assertRaises(SystemExit) as stopped:
                runpy.run_path(str(self.archive), run_name="__main__")
            self.assertEqual(stopped.exception.code, 0)
        finally:
            sys.modules.pop("reproduce", None)
            if prior is not None: sys.modules["reproduce"] = prior
        self.assertEqual(json.loads(output.getvalue())["status"], "strict_bytes_match")
        self.assertEqual(len(self.children), 1); self.assertIsNotNone(self.children[0].returncode)

    def v2(self):
        self.files, self.manifest, self.expected, self.derived, self.report = report_fixture()
        bundle(self.archive, self.files, self.manifest)

    def execute_v2(self, *, report_kind="good", report_mutate=None):
        def spawn(command, **options):
            child = FakeChild(command, options, self.expected) if command[3].endswith("managed_execution") else FakeReportChild(command, options, self.derived, kind=report_kind)
            if report_mutate and command[3].endswith("report_export"): report_mutate(command, options)
            self.children.append(child); return child
        with patch.object(self.api.subprocess, "Popen", side_effect=spawn):
            return self.api.run_archive(str(self.archive), str(self.output))

    def test_v2_replays_analysis_then_report_from_actual_result_with_separate_renderer(self):
        self.v2()
        try: result = self.execute_v2()
        except self.api.ReplayError as error: self.fail("v2完整报告链尚未被支持: " + error.code)
        self.assertEqual((result["version"], result["status"]), (2, "strict_bytes_match"))
        self.assertEqual(len(result["files"]), 4); self.assertEqual(len(result["report"]["files"]), 9)
        self.assertTrue(all(item["status"] == "match" for item in result["report"]["files"]))
        self.assertEqual(len(self.children), 2)
        analysis, rendering = self.children
        self.assertEqual(rendering.command[:4], [sys.executable, "-P", "-m", "killstata_econometrics_engine.report_export"])
        self.assertNotEqual(analysis.options["env"]["PYTHONPATH"], rendering.options["env"]["PYTHONPATH"])
        self.assertEqual(rendering.request["options"], self.report["options"])
        self.assertEqual({key: rendering.request["models"][0][key] for key in ("id", "label", "role")}, {key: self.report["models"][0][key] for key in ("id", "label", "role")})
        self.assertEqual(rendering.input_raw, self.expected["model.result.json"])
        self.assertIsNone(result["report"]["environment"]["expected"])
        self.assertEqual(analysis.waits, [600]); self.assertEqual(rendering.waits, [600])

    def test_v2_bad_report_identity_renderer_model_options_or_unlisted_files_refuse_before_analysis(self):
        edits = [("record", lambda r: r.update(deliveryId=str(uuid.uuid4()))), ("record", lambda r: r.update(workspaceId=str(uuid.uuid4()))),
                 ("record", lambda r: r["models"][0].update(sha256="0" * 64)), ("record", lambda r: r["models"].append(r["models"][0])),
                 ("record", lambda r: r["models"][0].update(path="../other.json")), ("record", lambda r: r["options"].update(precision=True)),
                 ("renderer", lambda r: r.update(digest="0" * 64)), ("renderer", lambda r: r.update(reportId=str(uuid.uuid4()))),
                 ("renderer", lambda r: r.update(origin="recovered_exact_fingerprint")), ("renderer", lambda r: r["files"].append(r["files"][0]))]
        for index, (target, edit) in enumerate(edits):
            with self.subTest(edit=index):
                self.v2(); name = "report/record.json" if target == "record" else "report/renderer-manifest.json"
                value = json.loads(self.files[name]); edit(value); self.files[name] = raw(value); bundle(self.archive, self.files, self.manifest)
                with patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError): self.api.run_archive(str(self.archive), str(self.output))
                child.assert_not_called(); self.assertFalse(self.output.exists())
        for kind in ("header", "missing-code", "unlisted-input", "v1-extra"):
            with self.subTest(kind=kind):
                self.v2()
                if kind == "header": self.manifest["report"]["id"] = str(uuid.uuid4())
                elif kind == "missing-code": self.files.pop("report/code/src/killstata_econometrics_engine/report_export.py")
                elif kind == "unlisted-input": self.files["report/model-0.json"] = self.expected["model.result.json"]
                else: self.manifest["version"] = 1; self.manifest.pop("report")
                bundle(self.archive, self.files, self.manifest)
                with patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError): self.api.run_archive(str(self.archive), str(self.output))
                child.assert_not_called()

    def test_v2_every_derived_file_and_report_process_failure_cannot_pass(self):
        self.v2()
        for kind in [*("tamper:" + name for name in REPORT_FILES), "exit", "timeout", "cancel", "missing"]:
            with self.subTest(kind=kind):
                self.output = self.base / (kind.replace(":", "-"))
                result = self.execute_v2(report_kind=kind)
                self.assertEqual(result["status"], "failed"); self.assertEqual(result["version"], 2)
                self.assertTrue(all(item["status"] == "match" for item in result["files"]))
                child = self.children[-1]; self.assertIsNotNone(child.returncode)
                self.assertEqual(child.kills, int(kind in ("timeout", "cancel")))
                self.assertEqual(len(child.waits), 2 if child.kills else 1)

    def test_v2_analysis_matched_but_actual_main_removed_or_changed_never_falls_back_to_expected(self):
        self.v2(); original = self.api.report_input
        for kind in ("delete", "change"):
            with self.subTest(kind=kind):
                self.output = self.base / kind; self.children = []
                def attack(actual_root, expected):
                    target = actual_root / "model.result.json"
                    if kind == "delete": target.unlink()
                    else: target.write_bytes(b"changed actual analysis")
                    self.assertEqual((self.output / "package/expected/model.result.json").read_bytes(), self.expected["model.result.json"])
                    return original(actual_root, expected)
                with patch.object(self.api, "report_input", side_effect=attack): result = self.execute_v2()
                self.assertEqual((result["status"], result["reason"]), ("failed", "report_input_changed"))
                self.assertEqual([item["status"] for item in result["files"]], ["match"] * 4)
                self.assertEqual(len(self.children), 1)

    def test_report_input_requires_current_actual_even_when_archived_expected_is_available(self):
        self.v2()
        actual = self.output / "workspace" / self.manifest["workspaceId"] / "repro" / ("managed-" + self.manifest["runId"]) / "outputs"
        actual.mkdir(parents=True)
        archived = self.output / "package/expected/model.result.json"; archived.parent.mkdir(parents=True); archived.write_bytes(self.expected["model.result.json"])
        expected = self.report["models"][0]
        with self.assertRaises(self.api.ReplayError): self.api.report_input(actual, expected)
        (actual / "model.result.json").write_bytes(b"changed actual")
        with self.assertRaises(self.api.ReplayError): self.api.report_input(actual, expected)

    def test_v2_fixed_report_inputs_and_analysis_outputs_are_rechecked_after_rendering(self):
        self.v2()
        for kind in ("report-input", "analysis-output"):
            with self.subTest(kind=kind):
                self.output = self.base / kind
                def mutate(command, _options):
                    if kind == "report-input": target = Path(command[command.index("--manifest") + 1]).parent / "model-0.json"
                    else: target = self.output / "workspace" / self.manifest["workspaceId"] / "repro" / ("managed-" + self.manifest["runId"]) / "outputs/model.result.csv"
                    target.chmod(0o600); target.write_bytes(b"changed after phase one")
                result = self.execute_v2(report_mutate=mutate)
                self.assertEqual(result["status"], "failed")
                self.assertEqual(result["reason"], "source_changed" if kind == "report-input" else "artifact_mismatch")

    def test_v2_renderer_dependency_conflict_refuses_before_any_child_without_inventing_old_environment(self):
        self.v2()
        code = json.loads(self.files["report/renderer-manifest.json"])
        self.files["report/code/requirements.lock"] = self.files["report/code/requirements.lock"].replace(b"numpy==2.5.3", b"numpy==0")
        code["files"] = [{"path": item["path"], **fp(self.files["report/code/" + item["path"]])} for item in code["files"]]
        code["digest"] = hashlib.sha256(b"KillStata.managed-code.v1\0" + raw(code["files"]).rstrip(b"\n")).hexdigest()
        self.files["report/renderer-manifest.json"] = raw(code)
        record = json.loads(self.files["report/record.json"]); record["rendererFingerprint"] = code["digest"]; self.files["report/record.json"] = raw(record)
        self.manifest["report"]["rendererDigest"] = code["digest"]; bundle(self.archive, self.files, self.manifest)
        with patch.object(self.api.subprocess, "Popen") as child: result = self.api.run_archive(str(self.archive), str(self.output))
        self.assertEqual((result["status"], result["reason"]), ("failed", "environment_mismatch")); child.assert_not_called()

    def test_v2_legal_published_main_alias_is_metadata_not_an_input_path(self):
        self.v2()
        record = json.loads(self.files["report/record.json"]); record["models"][0]["path"] = "paper/main-alias.json"
        self.files["report/record.json"] = raw(record); bundle(self.archive, self.files, self.manifest)
        try: result = self.execute_v2()
        except self.api.ReplayError as error: self.fail("合法交付主JSON别名不能因为路径形式被误拒: " + error.code)
        self.assertEqual(result["status"], "strict_bytes_match")
        self.assertEqual(self.children[1].input_raw, self.expected["model.result.json"])

    def test_cli_output_resolves_symlinked_parent_like_macos_tmp_but_rejects_existing_or_symlink_leaf(self):
        # 父目录为软链（等价 macOS /tmp -> /private/tmp）：CLI --output 规范化父目录后通过全部安全检查
        real_parent = self.base / "private_tmp"
        real_parent.mkdir()
        tmp_link = self.base / "tmp_symlink"
        tmp_link.symlink_to(real_parent, target_is_directory=True)
        out_via_link = tmp_link / "replay-run"

        stdout = io.StringIO()
        def spawn(command, **options):
            child = FakeChild(command, options, self.expected); self.children.append(child); return child
        with patch.object(self.api.subprocess, "Popen", side_effect=spawn), redirect_stdout(stdout):
            rc = self.api.main(["--output", str(out_via_link)], archive_path=str(self.archive))
        self.assertEqual(rc, 0, stdout.getvalue())
        parsed = json.loads(stdout.getvalue())
        self.assertEqual(parsed["status"], "strict_bytes_match")
        self.assertTrue((real_parent / "replay-run" / "replay-result.json").is_file())

        # 叶目录本身为软链（哪怕是悬空软链）或已存在目录，必须在 resolve 前被拒
        dangling = tmp_link / "dangling-leaf"
        dangling.symlink_to(real_parent / "nonexistent")
        with self.assertRaises(self.api.ReplayError) as caught_link:
            self.api.resolve_cli_output(str(dangling))
        self.assertEqual(caught_link.exception.code, "output_invalid")

        existing = tmp_link / "replay-run"
        with self.assertRaises(self.api.ReplayError) as caught_exists:
            self.api.resolve_cli_output(str(existing))
        self.assertEqual(caught_exists.exception.code, "output_invalid")

        with self.assertRaises(self.api.ReplayError):
            self.api.resolve_cli_output("relative/path")
        with self.assertRaises(self.api.ReplayError):
            self.api.resolve_cli_output(str(tmp_link / ".." / "escape"))

    def test_v3_script_mode_executes_isolated_entrypoint_and_matches_expected_bytes(self):
        files, manifest, _expected = script_fixture()
        script_zip = bundle(self.base / "script-package.zip", files, manifest)
        script_out = self.base / "script-replay"
        # 直接执行隔离临时目录内的真实 stdlib entrypoint 脚本（不依赖网络或外部目录）
        result = self.api.run_archive(str(script_zip), str(script_out))
        self.assertEqual(result["version"], 3)
        self.assertEqual(result["mode"], "script")
        self.assertEqual(result["status"], "strict_bytes_match", result)
        self.assertEqual([item["status"] for item in result["files"]], ["match", "match"])
        # 输入与脚本在临时隔离目录中保持 0o444 只读
        ws_dir = script_out / "workspace" / manifest["workspaceId"]
        self.assertEqual((ws_dir / "inputs/data.csv").stat().st_mode & 0o777, 0o444)
        self.assertEqual((ws_dir / "inputs/.ks-meta/data.csv.read.json").stat().st_mode & 0o777, 0o444)
        self.assertEqual((ws_dir / "outputs/analysis.py").stat().st_mode & 0o777, 0o444)
        self.assertEqual(json.loads((script_out / "replay-result.json").read_bytes()), result)

    def test_v3_script_mode_rejects_mismatch_tampering_and_invalid_manifest(self):
        # 1) expected 内容不匹配时必须返回 artifact_mismatch
        files, manifest, _ = script_fixture()
        tampered = b'{"wrong":true}\n'
        files["expected/result.json"] = tampered
        manifest["expected"] = [
            {"path": "result.json", **fp(tampered)} if item["path"] == "result.json" else item
            for item in manifest["expected"]
        ]
        bad_zip = bundle(self.base / "script-mismatch.zip", files, manifest)
        res_mm = self.api.run_archive(str(bad_zip), str(self.base / "script-mm-out"))
        self.assertEqual((res_mm["status"], res_mm["reason"]), ("failed", "artifact_mismatch"))

        # 2) 非法 codeDigest / 未声明脚本 / expected 与 entrypoint 重名 必须在执行前拒绝
        for kind in ("codeDigest", "extraScript", "overlapExpected"):
            with self.subTest(kind=kind):
                f2, m2, _ = script_fixture()
                if kind == "codeDigest":
                    m2["codeDigest"] = "0" * 64
                elif kind == "extraScript":
                    f2["source/outputs-code/sneaky.py"] = b"print(1)\n"
                else:
                    f2["expected/analysis.py"] = f2["source/outputs-code/analysis.py"]
                    m2["expected"].append({"path": "analysis.py", **fp(f2["expected/analysis.py"])})
                z2 = bundle(self.base / f"bad-{kind}.zip", f2, m2)
                with patch.object(self.api.subprocess, "Popen") as child, self.assertRaises(self.api.ReplayError):
                    self.api.run_archive(str(z2), str(self.base / f"out-{kind}"))
                child.assert_not_called()


if __name__ == "__main__":
    unittest.main()
