"""S2 正反契约；开发阶段仅编写，未运行。"""

import copy
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from killstata_econometrics_engine import ResearchWorkspace
from killstata_econometrics_engine.errors import EngineError


class ResearchWorkspaceTests(unittest.TestCase):
    def setUp(self):
        # 即使后续获准运行，用例临时材料也只落在包内。
        temporary = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.run = self.root / "run"
        (self.run / "inputs").mkdir(parents=True)
        (self.run / "outputs").mkdir()
        self.manifest = {"version": 1, "inputs": []}
        for index, name in enumerate(("baseline", "followup")):
            source = self.root / name / "data.csv"
            source.parent.mkdir()
            source.write_text(f"unit,value\n1,{index}\n", encoding="utf-8")
            snapshot = self.run / "inputs" / f"{index}-data.csv"
            snapshot.write_bytes(source.read_bytes())
            self.manifest["inputs"].append({
                "name": name, "source": str(source), "snapshot": str(snapshot),
                "sha256": hashlib.sha256(snapshot.read_bytes()).hexdigest(),
                "origin": {"kind": "user-attachment", "messageID": "msg_a", "partID": f"part_{index}",
                           "researchVerification": "unverified"},
            })

    def environment(self, manifest=None):
        manifest = self.manifest if manifest is None else manifest
        text = json.dumps(manifest, ensure_ascii=False)
        (self.run / "input-manifest.json").write_text(text, encoding="utf-8")
        return {
            "KILLSTATA_RUN_DIR": str(self.run),
            "KILLSTATA_INPUT_MANIFEST_JSON": text,
            "KILLSTATA_INPUTS_JSON": json.dumps([item["snapshot"] for item in manifest["inputs"]]),
        }

    def from_env(self, environment):
        with patch.dict(os.environ, environment, clear=True):
            return ResearchWorkspace.from_env()

    def rejected(self, function, *args, field=None, **kwargs):
        with self.assertRaises(EngineError) as raised:
            function(*args, **kwargs)
        self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
        if field is not None:
            self.assertEqual(raised.exception.field, field)
        self.assertIsNotNone(raised.exception.field)
        return raised.exception

    def test_named_snapshots_same_basename_and_missing_original_source(self):
        environment = self.environment()
        Path(self.manifest["inputs"][0]["source"]).unlink()
        workspace = self.from_env(environment)
        self.assertEqual(workspace.output_dir, self.run / "outputs")
        for item in self.manifest["inputs"]:
            self.assertEqual(workspace.input_path(item["name"]), Path(item["snapshot"]))
        self.assertNotEqual(workspace.input_path("baseline"), workspace.input_path("followup"))
        self.rejected(workspace.input_path, "data.csv", field="name")

    def test_missing_posix_open_flags_keep_explicit_path_contract(self):
        input_path = self.run / "inputs" / "0-data.csv"
        with patch.object(os, "O_NOFOLLOW", 0, create=True), patch.object(os, "O_NONBLOCK", 0, create=True):
            workspace = ResearchWorkspace.from_paths({"data": input_path}, output_dir=self.run / "outputs")
            self.assertEqual(workspace.input_path("data"), input_path)

    def test_legacy_generated_names_and_zero_inputs(self):
        manifest = copy.deepcopy(self.manifest)
        for index, item in enumerate(manifest["inputs"]):
            item["name"] = f"input_{index}"
        self.assertEqual(self.from_env(self.environment(manifest)).input_path("input_0"),
                         Path(manifest["inputs"][0]["snapshot"]))
        workspace = self.from_env(self.environment({"version": 1, "inputs": []}))
        self.rejected(workspace.input_path, "input_0", field="name")

    def test_missing_and_conflicting_environment_rejects_without_creating_files(self):
        environment = self.environment()
        for key in ("KILLSTATA_RUN_DIR", "KILLSTATA_INPUT_MANIFEST_JSON"):
            changed = dict(environment)
            changed.pop(key)
            self.rejected(self.from_env, changed, field=key)
        for changes in (
            {"KILLSTATA_RUN_DIR": str(self.root)},
            {"KILLSTATA_RUN_DIR": "relative/run"},
            {"KILLSTATA_INPUTS_JSON": "[]"},
            {"KILLSTATA_INPUTS_JSON": json.dumps(list(reversed(json.loads(environment["KILLSTATA_INPUTS_JSON"]))))},
            {"KILLSTATA_INPUTS_JSON": "{}"},
            {"KILLSTATA_INPUT_MANIFEST_JSON": "{"},
            {"KILLSTATA_INPUT_MANIFEST_JSON": "x" * (96 * 1024 + 1)},
        ):
            with self.subTest(changes=list(changes)):
                self.rejected(self.from_env, {**environment, **changes})
        self.assertFalse((self.root / "outputs").exists())

    def test_malformed_manifest_versions_names_hashes_sources_and_origins_reject(self):
        variants = []
        for version in (True, "1", 2, None):
            variants.append({**copy.deepcopy(self.manifest), "version": version})
        for field, value in (
            ("name", ""), ("name", "bad name"), ("name", "followup"),
            ("sha256", None), ("sha256", "f" * 64), ("sha256", "A" * 64),
            ("source", "data.csv"), ("source", None),
            ("origin", None), ("origin", {}), ("origin", {"kind": ""}),
            ("snapshot", self.manifest["inputs"][1]["snapshot"]),
            ("snapshot", str(self.root / "data.csv")),
        ):
            manifest = copy.deepcopy(self.manifest)
            manifest["inputs"][0][field] = value
            variants.append(manifest)
        for missing in ("source", "origin", "sha256", "snapshot", "name"):
            manifest = copy.deepcopy(self.manifest)
            manifest["inputs"][0].pop(missing)
            variants.append(manifest)
        for index, manifest in enumerate(variants):
            with self.subTest(case=index):
                # 畸形清单不要求辅助函数能索引出 snapshot。
                environment = self.environment()
                text = json.dumps(manifest)
                (self.run / "input-manifest.json").write_text(text, encoding="utf-8")
                environment["KILLSTATA_INPUT_MANIFEST_JSON"] = text
                self.rejected(self.from_env, environment)

    def test_duplicate_json_members_and_disk_manifest_conflict_reject(self):
        environment = self.environment()
        self.rejected(self.from_env, {**environment, "KILLSTATA_INPUT_MANIFEST_JSON":
                                     '{"version":1,"version":1,"inputs":[]}'})
        (self.run / "input-manifest.json").write_text('{"version":1,"inputs":[]}', encoding="utf-8")
        self.rejected(self.from_env, environment)

    def test_invalid_json_shapes_nonfinite_values_and_unknown_fields_reject(self):
        for text in (
            "null", "[]", '{"version":1,"inputs":{}}', '{"version":1}',
            '{"version":1,"inputs":[],"unknown":true}', '{"version":NaN,"inputs":[]}',
            json.dumps({"version": 1, "inputs": [{}] * 101}),
        ):
            with self.subTest(text=text[:80]):
                environment = self.environment()
                (self.run / "input-manifest.json").write_text(text, encoding="utf-8")
                self.rejected(self.from_env, {**environment, "KILLSTATA_INPUT_MANIFEST_JSON": text})

    def test_missing_manifest_and_output_or_linked_output_reject(self):
        environment = self.environment()
        manifest = self.run / "input-manifest.json"
        manifest.unlink()
        self.rejected(self.from_env, environment)
        environment = self.environment()
        output = self.run / "outputs"
        output.rmdir()
        self.rejected(self.from_env, environment, field="output_dir")
        other = self.root / "other-output"
        other.mkdir()
        output.symlink_to(other, target_is_directory=True)
        self.rejected(self.from_env, environment, field="output_dir")

    def test_snapshot_bytes_missing_files_and_symlink_reject(self):
        environment = self.environment()
        workspace = self.from_env(environment)
        snapshot = workspace.input_path("baseline")
        original = snapshot.read_bytes()
        snapshot.write_bytes(b"different")
        self.rejected(workspace.input_path, "baseline")
        self.rejected(self.from_env, environment)
        snapshot.unlink()
        self.rejected(self.from_env, environment)
        target = self.root / "replacement.csv"
        target.write_bytes(original)
        snapshot.symlink_to(target)
        self.rejected(self.from_env, environment)
        snapshot.unlink()
        snapshot.symlink_to(snapshot)
        self.rejected(self.from_env, environment)

    def test_cli_uses_only_explicit_paths_and_does_not_create_output(self):
        inputs = {item["name"]: item["source"] for item in self.manifest["inputs"]}
        hashes = {item["name"]: item["sha256"] for item in self.manifest["inputs"]}
        destination = self.root / "cli" / "results"
        with patch.dict(os.environ, {"KILLSTATA_RUN_DIR": "invalid", "KILLSTATA_INPUT_MANIFEST_JSON": "{"}):
            workspace = ResearchWorkspace.from_paths(inputs, output_dir=destination, sha256=hashes)
        self.assertEqual(workspace.output_dir, destination)
        self.assertEqual(workspace.input_path("baseline"), Path(inputs["baseline"]))
        self.assertFalse(destination.exists())
        self.assertEqual(inputs, {item["name"]: item["source"] for item in self.manifest["inputs"]})
        Path(inputs["baseline"]).write_bytes(b"changed")
        self.rejected(workspace.input_path, "baseline")

    def test_cli_duplicate_names_missing_files_bad_paths_and_hashes_reject(self):
        source = Path(self.manifest["inputs"][0]["source"])
        destination = self.root / "cli"
        for inputs, hashes in (
            ([("data", source), ("data", source)], None),
            ({"data": self.root / "missing"}, None),
            ({"data": self.root}, None),
            ({"data": ""}, None),
            ({"data": b"data.csv"}, None),
            ({"bad name": source}, None),
            ({"data": source}, {"data": "0" * 64}),
            ({"data": source}, {"other": "0" * 64}),
            ({"data": source}, {"data": True}),
            (["data"], None),
            ("data", None),
        ):
            with self.subTest(inputs=repr(inputs), hashes=hashes):
                self.rejected(ResearchWorkspace.from_paths, inputs, output_dir=destination, sha256=hashes)
        for output in (source, source / "child", "", b"results", None):
            self.rejected(ResearchWorkspace.from_paths, {"data": source}, output_dir=output)
        self.assertFalse(destination.exists())

    def test_public_exports_stay_lazy_and_cli_needs_no_harness(self):
        script = """
import sys
from pathlib import Path
import killstata_econometrics_engine as package
from killstata_econometrics_engine import research
assert package.ResearchWorkspace is research.ResearchWorkspace
assert 'ResearchWorkspace' in package.__all__ and 'ResearchWorkspace' in research.__all__
workspace = research.ResearchWorkspace.from_paths({'data': sys.argv[1]}, output_dir=sys.argv[2])
assert workspace.input_path('data') == Path(sys.argv[1])
assert 'pandas' not in sys.modules and 'numpy' not in sys.modules
"""
        result = subprocess.run([sys.executable, "-c", script, self.manifest["inputs"][0]["source"],
                                 str(self.root / "cli")], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
