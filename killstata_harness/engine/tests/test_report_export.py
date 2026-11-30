"""固定报告入口：文件边界与派生写入合同，不估计模型。"""
import hashlib
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch
from uuid import uuid4

from killstata_econometrics_engine.errors import EngineError


class ReportExportTests(unittest.TestCase):
    def setUp(self):
        name = "killstata_econometrics_engine.report_export"
        self.assertIsNotNone(importlib.util.find_spec(name), "缺少固定报告导出入口")
        self.api = importlib.import_module(name)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve() / str(uuid4())
        self.export_id = str(uuid4())
        self.source = self.root / "inputs" / ".ks-reports" / self.export_id
        self.source.mkdir(parents=True)
        (self.root / "repro" / ("report-" + self.export_id)).mkdir(parents=True)
        self.output = self.root / "repro" / ("report-" + self.export_id) / "files"
        raw = b'{"fixed":1}\n'
        (self.source / "model-0.json").write_bytes(raw)
        self.request = {"schema": "killstata_report_request", "version": 1,
                        "workspaceId": self.root.name, "deliveryId": str(uuid4()), "exportId": self.export_id,
                        "models": [{"id": "m1", "label": "Model 1", "role": "main", "file": "model-0.json",
                                    "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}],
                        "options": {"title": "Table", "interpretation": "", "limitations": "",
                                    "precision": 3, "uncertainty": "se", "stars": True}}
        self.manifest = self.source / "request.json"
        self.save()
        self.files = {name: (name + "\n").encode() for name in (
            "table.json", "table.md", "table.csv", "table.tex", "table.docx", "table.xlsx",
            "report.md", "coefficients.svg", "derivation.json")}
        self.calls = []
        fake = types.ModuleType("killstata_econometrics_engine.report")
        def build(models, **options):
            self.calls.append((models, options))
            return dict(self.files)
        fake.build_report = build
        self.fake = fake
        self.patcher = patch.dict(sys.modules, {fake.__name__: fake})
        self.patcher.start()
        self.addCleanup(self.patcher.stop)

    def save(self):
        self.manifest.write_text(json.dumps(self.request), encoding="utf-8")

    def run_export(self):
        return self.api.run_report_export(str(self.manifest), str(self.output))

    def test_fixed_sources_and_output_hashes_without_changing_inputs(self):
        source_before = {p.name: p.read_bytes() for p in self.source.iterdir()}
        result = self.run_export()
        self.assertEqual((result["schema"], result["version"], result["exportId"]),
                         ("killstata_report_files", 1, self.export_id))
        self.assertEqual(self.calls[0][0], [{"id": "m1", "label": "Model 1", "role": "main", "raw": source_before["model-0.json"]}])
        self.assertEqual(self.calls[0][1], self.request["options"])
        self.assertEqual({p.name: p.read_bytes() for p in self.source.iterdir()}, source_before)
        self.assertEqual({p.name: p.read_bytes() for p in self.output.iterdir()}, self.files)
        for entry in result["files"]:
            self.assertEqual(entry, {"path": entry["path"], "sha256": hashlib.sha256(self.files[entry["path"]]).hexdigest(),
                                     "bytes": len(self.files[entry["path"]])})
        with self.assertRaises(EngineError):
            self.run_export()
        self.assertEqual(len(self.calls), 1)

    def test_bad_manifest_and_sources_are_rejected_before_rendering(self):
        original = json.loads(json.dumps(self.request))
        mutations = [lambda r: r.update(version=True), lambda r: r.update(exportId=str(uuid4())),
                     lambda r: r.update(workspaceId=str(uuid4())), lambda r: r.update(deliveryId="bad"),
                     lambda r: r.update(extra="ignored?"), lambda r: r["options"].update(extra=1),
                     lambda r: r["models"][0].update(file="../model-0.json"),
                     lambda r: r["models"][0].update(sha256="0" * 64), lambda r: r["models"][0].update(bytes=True),
                     lambda r: r.update(models=[]), lambda r: r.update(models=r["models"] * 9)]
        for change in mutations:
            with self.subTest(change=mutations.index(change)):
                self.request = json.loads(json.dumps(original)); change(self.request); self.save()
                with self.assertRaises(EngineError):
                    self.run_export()
                self.assertFalse(self.output.exists())
                self.assertEqual(self.calls, [])

    def test_linked_or_changed_sources_and_unexpected_outputs_are_rejected(self):
        source = self.source / "model-0.json"
        original = source.read_bytes()
        saved = self.source / "saved.json"; saved.write_bytes(original)
        source.unlink(); source.symlink_to(saved)
        with self.assertRaises(EngineError): self.run_export()
        source.unlink(); source.write_bytes(original)
        def changed(models, **options):
            source.write_bytes(b'{"fixed":2}\n')
            return dict(self.files)
        self.fake.build_report = changed
        with self.assertRaises(EngineError): self.run_export()
        self.assertFalse(self.output.exists()); source.write_bytes(original)
        for bad in [{**self.files, "../escape": b"x"}, {**self.files, "table.md": "not bytes"}, {}]:
            self.fake.build_report = lambda *a, **k: bad
            with self.assertRaises(EngineError): self.run_export()
            self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
