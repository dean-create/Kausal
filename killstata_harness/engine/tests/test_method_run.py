"""Standalone ABI driver tests; candidates use fixed synthetic protocol results, not scientific oracle truth."""
from copy import deepcopy
import contextlib
import hashlib
import importlib.metadata
import importlib.util
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest


DRIVER = Path(__file__).resolve().parents[2] / "config/method-run.py"
HARNESS = next(parent for parent in Path(__file__).resolve().parents if (parent / "engine/pyproject.toml").is_file())
CACHE = Path(__file__).resolve().parents[2] / ".cache/method-run-tests"
ROLES = {"dependent": "y", "endogenous": "x", "instrument": "z", "control": "w"}
PARAMETERS = {**ROLES, "alpha": .05, "intercept": True, "homoskedastic": True, "missing": "error"}
CODE = '''from pathlib import Path
def run(frame, parameters):
    assert list(frame.columns)==[parameters[k] for k in ('dependent','endogenous','instrument','control')]
    assert frame.attrs=={} and type(frame.index).__name__=='RangeIndex' and frame.index.start==0
    path=Path('calls.txt'); assert not path.exists(); path.write_text('once')
    return {"schema":"killstata_ar_f_result","version":1,"nobs":len(frame),"alpha":.05,"dfn":1,"dfd":len(frame)-3,"confidenceSet":{"intervals":[]}}
'''


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True) + "\n").encode()


class MethodRunTests(unittest.TestCase):
    def setUp(self):
        CACHE.mkdir(parents=True, exist_ok=True); temp = tempfile.TemporaryDirectory(dir=CACHE); self.addCleanup(temp.cleanup)
        self.base = Path(temp.name); self.inputs = self.base / "inputs"; self.inputs.mkdir(); self.repro = self.base / "repro"; self.repro.mkdir()

    def api(self):
        self.assertTrue(DRIVER.is_file(), "fixed method-run driver is missing")
        spec = importlib.util.spec_from_file_location("standalone_method_driver", DRIVER); module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module

    def fixture(self, source=CODE, extra=None, entry="assets/main.py"):
        for name, original in [("environment-helper.py", HARNESS / "config/method-self-check.py"),
                               ("validation/errors.py", HARNESS / "engine/src/killstata_econometrics_engine/errors.py"),
                               ("validation/ar_f_result.py", HARNESS / "engine/src/killstata_econometrics_engine/ar_f_result.py")]:
            file = self.inputs / name; file.parent.mkdir(parents=True, exist_ok=True); file.write_bytes(original.read_bytes()); file.chmod(0o444)
        values = [["int64", str(i)] for i in range(16)]
        packet = {"schema": "killstata_candidate_frame", "version": 1, "rows": 16, "roles": deepcopy(ROLES),
                  "columns": [{"name": name, "dtype": "object", "values": deepcopy(values)} for name in ("y", "x", "z", "w")]}
        raw = encoded(packet); (self.inputs / "frame.json").write_bytes(raw)
        assets = {entry: source, "manifest.json": "{}\n"}; assets.update(extra or {}); files = []
        for name, content in assets.items():
            file = self.inputs / "code" / name; file.parent.mkdir(parents=True, exist_ok=True); data = content.encode(); file.write_bytes(data); file.chmod(0o444)
            files.append({"path": name, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)})
        request = {"schema": "killstata_candidate_request", "version": 1, "frame": {"path": "frame.json", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)},
                   "code": {"entrypoint": entry, "files": files}, "parameters": deepcopy(PARAMETERS),
                   "dependencies": {name: importlib.metadata.version(name) for name in ("numpy", "pandas", "scipy")}}
        path = self.inputs / "request.json"; path.write_bytes(encoded(request)); return path, request, packet

    def call(self, path, phase="run"):
        with contextlib.chdir(self.repro): return self.api().main([phase, str(path)])

    def test_actual_abi_called_once_and_writes_only_fixed_strict_result(self):
        path, _, _ = self.fixture(); self.assertEqual(self.call(path), 0)
        self.assertEqual((self.repro / "calls.txt").read_text(), "once")
        result = json.loads((self.repro / "candidate.result.json").read_bytes()); self.assertEqual(result["confidenceSet"], {"intervals": []})
        self.assertNotIn("independent", result); self.assertNotIn("identity", result)
        self.assertNotEqual(self.call(path), 0); self.assertEqual((self.repro / "calls.txt").read_text(), "once")

    def test_environment_uses_trusted_c1_helper_and_never_imports_candidate_or_science(self):
        source = "from pathlib import Path\nPath('poison').write_text('imported')\nraise AssertionError('candidate imported')\n"
        path, _, _ = self.fixture(source)
        bootstrap = "import json,runpy,sys;d=runpy.run_path(sys.argv[1],run_name='trusted_driver');r=d['main'](['environment',sys.argv[2]]);print(json.dumps({'science':[n for n in ['numpy','pandas','scipy','killstata_econometrics_engine'] if n in sys.modules]}),file=sys.stderr);raise SystemExit(r)"
        self.assertTrue(DRIVER.is_file(), "fixed method-run driver is missing")
        result = subprocess.run([sys.executable, "-I", "-B", "-c", bootstrap, str(DRIVER), str(path)], cwd=self.repro, text=True, capture_output=True, timeout=15, env={"PATH": "/usr/bin:/bin"})
        self.assertEqual(result.returncode, 0, result.stderr); self.assertEqual(json.loads(result.stdout)["schema"], "killstata_method_environment")
        self.assertEqual(json.loads(result.stderr)["science"], []); self.assertFalse((self.repro / "poison").exists())

    def test_adjacent_and_relative_package_helpers_stay_in_frozen_code_root(self):
        source = "from .helper import make\nimport neighbor\ndef run(frame, parameters): return make(len(frame),neighbor.offset)\n"
        helper = "def make(n, offset): return {'schema':'killstata_ar_f_result','version':1,'nobs':n,'alpha':.05,'dfn':1,'dfd':n-3,'confidenceSet':{'intervals':[]}}\n"
        path, _, _ = self.fixture(source, {"assets/pkg/__init__.py": "# package\n", "assets/pkg/helper.py": helper, "assets/pkg/neighbor.py": "offset=0\n"}, "assets/pkg/main.py")
        self.assertEqual(self.call(path), 0)

    def test_bad_packet_parameters_and_code_bytes_refuse_before_candidate_import(self):
        changes = ["alpha", "parameters", "count", "bool", "integer", "float", "columns", "code", "extra-file", "hash"]
        for name in changes:
            with self.subTest(name=name):
                other = self.base / name; other.mkdir(); original_inputs, original_repro = self.inputs, self.repro
                self.inputs = other / "inputs"; self.inputs.mkdir(); self.repro = other / "repro"; self.repro.mkdir()
                try:
                    path, request, packet = self.fixture()
                    if name == "alpha": request["parameters"]["alpha"] = .1
                    elif name == "parameters": request["parameters"]["known"] = True
                    elif name == "count": packet["rows"] = 3
                    elif name == "bool": packet["columns"][0]["values"][0] = ["bool", True]
                    elif name == "integer": packet["columns"][0]["values"][0] = ["int64", str(2 ** 53 + 1)]
                    elif name == "float": packet["columns"][0]["values"][0] = ["float64", "finite", struct.pack(">d", float("nan")).hex()]
                    elif name == "columns": packet["columns"][0]["name"] = "unrelated"
                    elif name == "code": request["code"]["files"][0]["sha256"] = "0" * 64
                    elif name == "extra-file": (self.inputs / "code/assets/unlisted.py").write_text("# extra\n")
                    else: request["frame"]["sha256"] = "0" * 64
                    if name in ("count", "bool", "integer", "float", "columns"):
                        raw = encoded(packet); (self.inputs / "frame.json").write_bytes(raw); request["frame"].update(sha256=hashlib.sha256(raw).hexdigest(), bytes=len(raw))
                    path.write_bytes(encoded(request)); self.assertNotEqual(self.call(path), 0)
                    self.assertFalse((self.repro / "calls.txt").exists()); self.assertFalse((self.repro / "candidate.result.json").exists())
                finally: self.inputs, self.repro = original_inputs, original_repro

    def test_bad_or_self_certifying_results_do_not_create_success_file(self):
        for changed in ("result['known']=True", "result['alpha']=.1", "result['nobs']=8;result['dfd']=5", "result['confidenceSet']={'intervals':[{'lower':2.,'upper':1.,'lowerClosed':True,'upperClosed':True}]}"):
            other = self.base / str(len(list(self.base.iterdir()))); other.mkdir(); original_inputs, original_repro = self.inputs, self.repro
            self.inputs = other / "inputs"; self.inputs.mkdir(); self.repro = other / "repro"; self.repro.mkdir()
            try:
                source = "def run(frame, parameters):\n    result={'schema':'killstata_ar_f_result','version':1,'nobs':len(frame),'alpha':.05,'dfn':1,'dfd':len(frame)-3,'confidenceSet':{'intervals':[]}}\n    " + changed + "\n    return result\n"
                path, _, _ = self.fixture(source); self.assertNotEqual(self.call(path), 0); self.assertFalse((self.repro / "candidate.result.json").exists())
            finally: self.inputs, self.repro = original_inputs, original_repro


if __name__ == "__main__": unittest.main()
