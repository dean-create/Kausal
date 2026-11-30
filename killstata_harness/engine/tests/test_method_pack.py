"""固定方法包驱动；只用标准库与合成资源，不运行科研拟合或 Provider。"""
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


_DRIVER = Path(__file__).resolve().parents[2] / "config/method-self-check.py"
_CACHE = Path(__file__).resolve().parents[1] / ".cache"
_MARKER = 'from pathlib import Path\nPath("executed.marker").write_text("ran")\n'


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def content_hash(draft):
    raw = json.dumps(draft, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(b"KillStata.method-package.v1\0" + raw).hexdigest()


class MethodPackTests(unittest.TestCase):
    def setUp(self):
        _CACHE.mkdir(exist_ok=True)
        temporary = tempfile.TemporaryDirectory(prefix="method-pack-", dir=_CACHE)
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.package = self.root / "package"
        self.repro = self.root / "repro"
        self.package.mkdir(); self.repro.mkdir()

    def package_manifest(self, script=None, dependencies=None, resources=None):
        assets = {"method.py": "def run(): return 42\n", "example.py": "# 合成示例\n",
                  "self-check.py": _MARKER if script is None else script}
        assets.update(resources or {})
        files = []
        for name, source in sorted(assets.items()):
            raw = source.encode() if isinstance(source, str) else source
            file = self.package / name; file.parent.mkdir(parents=True, exist_ok=True); file.write_bytes(raw)
            files.append({"path": name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        draft = {"schema": "killstata_method_draft", "version": 1, "name": "合成自检",
                 "description": "纯标准库夹具", "tags": ["synthetic"],
                 "inputContract": {"description": "无研究输入", "requiredColumns": [], "uniqueKeys": []},
                 "parameters": {}, "entrypoint": "method.py", "resultAdapter": {"kind": "json", "path": None},
                 "dependencies": dependencies or {}, "syntheticExample": "example.py", "selfCheck": "self-check.py",
                 "validatorRef": None, "applicability": "只检验脚本执行", "limitations": ["不证明方法正确"], "files": files}
        value = {"schema": "killstata_method_package", "version": 1,
                 "packageId": "11111111-1111-4111-8111-111111111111", "revision": 1,
                 "contentHash": content_hash(draft), "createdAt": 1, "draft": draft}
        return self.write_manifest(value), value

    def write_manifest(self, value, rehash=False):
        if rehash: value["contentHash"] = content_hash(value["draft"])
        file = self.package / "manifest.json"; file.write_bytes(encoded(value)); return file

    def cli(self, phase, manifest, prefix=None):
        self.assertTrue(_DRIVER.is_file(), "standalone method driver is missing")
        if prefix is None:
            command = [sys.executable, "-I", str(_DRIVER), phase, str(manifest)]
        else:
            command = [sys.executable, "-I", "-c", prefix, str(_DRIVER), phase, str(manifest)]
        return subprocess.run(command, cwd=self.repro, capture_output=True, text=True, timeout=10,
                              env={"PATH": os.defpath, "PYTHONPATH": str(self.package),
                                   "KILLSTATA_ENGINE_METHOD_ROOT": str(self.package)})

    def rejected(self, manifest):
        result = self.cli("self_check", manifest)
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual(result.stderr, "method_package_invalid\n")
        self.assertFalse((self.repro / "executed.marker").exists())

    def test_self_check_runs_exact_script_as_main_and_imports_only_package_directory(self):
        source = _MARKER + 'import sys\nimport method\nassert __name__ == "__main__"\nassert len(sys.argv) == 1\nassert method.run() == 42\nprint("script-ran")\n'
        manifest, _ = self.package_manifest(source)
        result = self.cli("self_check", manifest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "script-ran\n")
        self.assertEqual((self.repro / "executed.marker").read_text(), "ran")
        self.assertFalse((self.package / "__pycache__").exists())

    def test_environment_does_not_import_poisoned_candidate_or_declared_module(self):
        trusted = self.root / "trusted-site"; trusted.mkdir()
        dist = trusted / "s10_driver_dependency-9.4.dist-info"; dist.mkdir()
        (dist / "METADATA").write_text("Metadata-Version: 2.1\nName: s10-driver-dependency\nVersion: 9.4\n")
        (dist / "RECORD").write_text("")
        poison = 'raise AssertionError("candidate must not be imported")\n'
        (trusted / "s10_driver_dependency.py").write_text(poison)
        manifest, _ = self.package_manifest(poison, {"s10-driver-dependency": "9.3", "s10-not-installed-test": "1"},
                                             {"importlib.py": poison, "json.py": poison})
        prefix = "import runpy,sys;sys.path.insert(0," + repr(str(trusted)) + ");sys.argv=sys.argv[1:];runpy.run_path(sys.argv[0],run_name='__main__')"
        result = self.cli("environment", manifest, prefix)
        self.assertEqual(result.returncode, 0, result.stderr)
        value = json.loads(result.stdout)
        self.assertEqual(set(value), {"schema", "version", "pythonVersion", "executable", "dependencies"})
        self.assertEqual((value["schema"], value["version"]), ("killstata_method_environment", 1))
        self.assertEqual(value["pythonVersion"], sys.version.split()[0])
        self.assertEqual(value["executable"], os.path.realpath(sys.executable))
        self.assertEqual(value["dependencies"], [
            {"name": "s10-driver-dependency", "declared": "9.3", "actual": "9.4",
             "metadataPath": str(dist / "METADATA"), "recordPath": str(dist / "RECORD")},
            {"name": "s10-not-installed-test", "declared": "1", "actual": None, "metadataPath": None, "recordPath": None}])
        self.assertFalse((self.repro / "executed.marker").exists())

    def test_environment_empty_dependencies_and_missing_record_are_reported_without_execution(self):
        manifest, _ = self.package_manifest()
        result = self.cli("environment", manifest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["dependencies"], [])
        self.assertFalse((self.repro / "executed.marker").exists())
        trusted = self.root / "trusted-site"; trusted.mkdir()
        dist = trusted / "s10_no_record-1.dist-info"; dist.mkdir()
        (dist / "METADATA").write_text("Metadata-Version: 2.1\nName: s10-no-record\nVersion: 1\n")
        manifest, _ = self.package_manifest(dependencies={"s10-no-record": "1"})
        prefix = "import runpy,sys;sys.path.insert(0," + repr(str(trusted)) + ");sys.argv=sys.argv[1:];runpy.run_path(sys.argv[0],run_name='__main__')"
        result = self.cli("environment", manifest, prefix)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["dependencies"][0]["recordPath"], None)

    def test_script_nonzero_and_exception_preserve_real_failure(self):
        for source, expected in (("raise SystemExit(7)\n", 7), ('raise AssertionError("synthetic failure")\n', 1)):
            with self.subTest(source=source):
                manifest, _ = self.package_manifest(source)
                result = self.cli("self_check", manifest)
                self.assertEqual(result.returncode, expected)
                self.assertEqual(result.stdout, "")

    def test_constant_answer_and_forged_stdout_remain_opaque_script_output(self):
        forged = {"selfCheck": "passed", "independent": "passed", "tolerance": 1e100}
        manifest, _ = self.package_manifest("print(" + repr(json.dumps(forged)) + ")\nraise SystemExit(0)\n")
        result = self.cli("self_check", manifest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, json.dumps(forged) + "\n")
        self.assertFalse((self.package / "receipt.json").exists())

    def test_resource_hash_and_byte_count_are_checked_before_script(self):
        manifest, original = self.package_manifest()
        resource = self.package / "method.py"; raw = resource.read_bytes()
        resource.write_bytes(raw.replace(b"42", b"99")); self.rejected(manifest)
        resource.write_bytes(raw)
        altered = deepcopy(original); altered["draft"]["files"][0]["bytes"] += 1
        self.write_manifest(altered, rehash=True); self.rejected(manifest)

    def test_manifest_content_hash_is_checked_without_python_float_reencoding(self):
        manifest, value = self.package_manifest()
        value["draft"]["description"] = "被改动的描述"
        self.write_manifest(value); self.rejected(manifest)
        parameter = {"type": "number", "required": False, "default": 1, "enum": None, "minimum": 0, "maximum": 10}
        value["draft"]["parameters"] = {"alpha": parameter}
        self.write_manifest(value, rehash=True)
        # 这是 Node JSON.stringify 实际保存的小数与科学计数形式；保留数字 lexeme。
        raw = manifest.read_text().replace('"default":1,', '"default":1e-7,').replace('"minimum":0,', '"minimum":1e-8,')
        draft_raw = json.dumps(value["draft"], ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        draft_raw = draft_raw.replace('"default":1,', '"default":1e-7,').replace('"minimum":0,', '"minimum":1e-8,')
        digest = hashlib.sha256(b"KillStata.method-package.v1\0" + draft_raw.encode()).hexdigest()
        manifest.write_text(raw.replace(value["contentHash"], digest))
        result = self.cli("self_check", manifest)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_closed_fields_reject_qualifications_and_injected_controls(self):
        manifest, original = self.package_manifest()
        for location, key, item in (((), "qualification", {"independent": "passed"}),
                                    (("draft",), "passed", True), (("draft",), "command", "arbitrary"),
                                    (("draft", "inputContract"), "permission", "all"),
                                    (("draft", "resultAdapter"), "independent", "passed")):
            value = deepcopy(original); target = value
            for part in location: target = target[part]
            target[key] = item
            with self.subTest(location=location, key=key):
                self.write_manifest(value, rehash=True); self.rejected(manifest)

    def test_bad_json_duplicate_keys_nonfinite_and_utf8_are_rejected(self):
        manifest, value = self.package_manifest(); raw = encoded(value)
        for broken in (b"{", b"[]", b"\xff", raw.replace(b'"version":1', b'"version":1,"version":1', 1),
                       raw.replace(b'"createdAt":1', b'"createdAt":NaN'), raw.replace(b'"createdAt":1', b'"createdAt":1e400'),
                       raw.replace(b'"name":', b'"na\\u006de":"duplicate","name":', 1), b"[" * 65 + b"0" + b"]" * 65,
                       b" " * (512 * 1024 + 1)):
            with self.subTest(sample=broken[:80]):
                manifest.write_bytes(broken); self.rejected(manifest)

    def test_parameter_dependency_and_reference_contracts_reject_invalid_inputs(self):
        manifest, original = self.package_manifest()
        changes = [({"version": True}, None), ({"revision": 0}, None), ({"createdAt": -1}, None),
                   ({"entrypoint": "missing.py"}, "draft"), ({"syntheticExample": "../outside.py"}, "draft"),
                   ({"selfCheck": "README.md"}, "draft"), ({"dependencies": {"lib_a": "1", "lib-a": "1"}}, "draft"),
                   ({"dependencies": {"lib": ">=1"}}, "draft"), ({"parameters": {"__proto__": {}}}, "draft"),
                   ({"parameters": {"a": {"type": "integer", "required": False, "default": True, "enum": None,
                                         "minimum": None, "maximum": None}}}, "draft")]
        for change, location in changes:
            value = deepcopy(original); (value[location] if location else value).update(change)
            with self.subTest(change=change):
                self.write_manifest(value, rehash=True); self.rejected(manifest)

    def test_resource_paths_reject_traversal_absolute_alias_and_nonassets(self):
        manifest, original = self.package_manifest()
        for name in ("../outside.py", "/outside.py", "x/../../outside.py", "a//b.py", "a/./b.py", "a\\b.py",
                     "a:b.py", "a. /b.py", "manifest.json", "Manifest.JSON", "a.txt", "a/" * 8 + "b.py"):
            value = deepcopy(original); value["draft"]["files"][0]["path"] = name
            with self.subTest(name=name):
                self.write_manifest(value, rehash=True); self.rejected(manifest)
        value = deepcopy(original); value["draft"]["files"].append({**value["draft"]["files"][0], "path": "EXAMPLE.py"})
        self.write_manifest(value, rehash=True); self.rejected(manifest)

    def test_symlink_hardlink_parent_link_and_extra_files_are_rejected(self):
        manifest, _ = self.package_manifest(); resource = self.package / "method.py"; raw = resource.read_bytes()
        external = self.root / "outside.py"; external.write_bytes(raw)
        resource.unlink(); resource.symlink_to(external); self.rejected(manifest)
        resource.unlink(); os.link(external, resource); self.rejected(manifest)
        resource.unlink(); resource.write_bytes(raw)
        alias = self.root / "package-link"; alias.symlink_to(self.package, target_is_directory=True)
        self.rejected(alias / "manifest.json")
        manifest_link = self.root / "manifest-link.json"; manifest_link.symlink_to(manifest)
        self.rejected(manifest_link)
        (self.package / "surprise.py").write_text("# 未列入白名单\n"); self.rejected(manifest)

    def test_json_resources_are_strict_and_nonregular_resources_do_not_block(self):
        manifest, _ = self.package_manifest(resources={"data.json": b'{"a":1,"a":2}'})
        self.rejected(manifest)
        manifest, _ = self.package_manifest(resources={"data.json": "{}"})
        resource = self.package / "method.py"; resource.unlink(); os.mkfifo(resource)
        self.rejected(manifest)

    def test_only_fixed_phases_and_two_arguments_are_accepted(self):
        manifest, _ = self.package_manifest()
        result = self.cli("execute", manifest)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stderr, "method_check_arguments_invalid\n")
        result = subprocess.run([sys.executable, "-I", str(_DRIVER), "self_check", str(manifest), "arbitrary"],
                                cwd=self.repro, text=True, capture_output=True, timeout=10, env={"PATH": os.defpath})
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stderr, "method_check_arguments_invalid\n")
        self.assertFalse((self.repro / "executed.marker").exists())


if __name__ == "__main__":
    unittest.main()
