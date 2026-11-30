"""冻结JSON派生报告的确定性、来源与安全边界；不运行估计。"""
import copy
import hashlib
import importlib
import importlib.util
import json
import math
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

from killstata_econometrics_engine.errors import EngineError
from test_result_schema import legacy, v2

SVG = "{http://www.w3.org/2000/svg}"
FILES = {"table.json", "table.md", "table.csv", "table.tex", "table.docx", "table.xlsx", "report.md", "coefficients.svg", "derivation.json"}


def model(record=None, *, id="m1", label="Model 1", role="main"):
    return {"id": id, "label": label, "role": role, "raw": json.dumps(record if record is not None else v2(), ensure_ascii=False).encode("utf-8")}


def plot(files):
    root = ET.fromstring(files["coefficients.svg"])
    return root, json.loads(root.find(SVG + "metadata").text)


class ReportTests(unittest.TestCase):
    def test_00_module_exists(self):
        self.assertIsNotNone(importlib.util.find_spec("killstata_econometrics_engine.report"), "缺少纯报告模块")

    def api(self):
        return importlib.import_module("killstata_econometrics_engine.report")

    def test_all_formats_and_derivation_bind_same_raw_bytes_without_mutation_or_reestimate(self):
        models = [model()]; before = copy.deepcopy(models)
        files = self.api().build_report(models, title="Panel results", interpretation="Positive association", limitations="Identification remains unverified")
        self.assertEqual(set(files), FILES)
        self.assertTrue(all(type(raw) is bytes and raw for raw in files.values()))
        table, manifest = (json.loads(files[name]) for name in ("table.json", "derivation.json"))
        self.assertEqual(manifest["schema"], "killstata_report_derivation")
        self.assertEqual(manifest["models"], table["models"])
        self.assertEqual(manifest["models"][0]["content_sha256"], hashlib.sha256(models[0]["raw"]).hexdigest())
        self.assertFalse(manifest["models"][0]["provenance_verified"])
        self.assertEqual({item["path"] for item in manifest["files"]}, FILES - {"derivation.json"})
        for item in manifest["files"]:
            raw = files[item["path"]]
            self.assertEqual((item["sha256"], item["bytes"]), (hashlib.sha256(raw).hexdigest(), len(raw)))
        report = files["report.md"].decode()
        self.assertIn("2.500", report)
        self.assertIn("caller supplied; not independently verified", report)
        self.assertIn("Positive association", report)
        self.assertIn("not a complete executable reproduction bundle", manifest["scope"])
        self.assertEqual(models, before)

    def test_name_alignment_actual_ci_and_unknowns_never_infer_intervals_from_se(self):
        first, second = legacy(), legacy()
        first["coefficients"] = {"names": ["x", "z"], "estimate": [10, 20], "std_error": [999, 999], "ci_low": [8, None], "ci_high": [12, 22]}
        second["coefficients"] = {"names": ["z", "w", "x"], "estimate": [30, None, -10], "ci_low": [24, None, -12], "ci_high": [36, None, -8]}
        models = [model(first), model(second, id="m2", role="robustness")]
        files = self.api().build_report(models)
        root, meta = plot(files)
        self.assertEqual([(p["term"], p["model_id"], p["estimate"]["value"]) for p in meta["points"]],
                         [("x", "m1", 10), ("x", "m2", -10), ("z", "m1", 20), ("z", "m2", 30), ("w", "m1", None), ("w", "m2", None)])
        self.assertEqual([p["ci"]["state"] for p in meta["points"]], ["known", "known", "unknown", "known", "absent", "unknown"])
        self.assertEqual(len(root.findall(".//" + SVG + "circle")), 4)
        self.assertEqual(len(root.findall(".//" + SVG + "line[@class='interval']")), 3)
        x2 = meta["points"][1]
        self.assertEqual(x2["ci"]["value"], [-12, -8])
        self.assertIn("/coefficients/estimate/2", [s["pointer"] for s in x2["estimate"]["sources"]])
        self.assertIn("/coefficients/ci_low/2", [s["pointer"] for s in x2["ci"]["sources"]])
        for point in meta["points"]:
            source = first if point["model_id"] == "m1" else second
            for cell in (point["estimate"], point["ci"]):
                for reference in cell["sources"]:
                    self.assertEqual(reference["result_id"], point["model_id"])
                    self.assertEqual(reference["content_sha256"], hashlib.sha256(next(m["raw"] for m in models if m["id"] == point["model_id"])).hexdigest())
                    current = source
                    for token in reference["pointer"].split("/")[1:]:
                        token = token.replace("~1", "/").replace("~0", "~")
                        current = current[int(token)] if isinstance(current, list) else current[token]

    def test_explicit_unknown_evidence_and_all_unknown_chart_remain_honest(self):
        record = v2(); record["evidence"]["/coefficients/estimate"] = {"source": "unknown", "reason": "unavailable"}
        root, metadata = plot(self.api().build_report([model(record)]))
        self.assertTrue(all(p["estimate"]["state"] == "unknown" for p in metadata["points"]))
        self.assertEqual(root.findall(".//" + SVG + "circle"), [])
        self.assertIn("No known estimates to plot", "".join(root.itertext()))
        record = v2(); record["evidence"]["/coefficients/ci_low"] = {"source": "unknown", "reason": "unavailable"}
        root, metadata = plot(self.api().build_report([model(record)]))
        self.assertEqual(root.findall(".//" + SVG + "line[@class='interval']"), [])
        self.assertTrue(root.findall(".//" + SVG + "circle"))

    def test_markup_is_literal_and_svg_contains_only_local_safe_elements(self):
        record = legacy(); record["coefficients"]["names"][0] = '<script>alert("x")</script>'
        models = [model(record, id='m"1', label='[bad](https://invalid.example) <img onload="x">')]
        files = self.api().build_report(models, title='<script>x</script>', interpretation='![x](https://invalid.example)\n# forged', limitations='</text><script>x</script>')
        root, metadata = plot(files)
        allowed = {SVG + name for name in ("svg", "title", "desc", "metadata", "rect", "text", "tspan", "line", "g", "circle")}
        for element in root.iter():
            self.assertIn(element.tag, allowed)
            self.assertFalse(any(name.lower().startswith("on") or "href" in name.lower() for name in element.attrib))
        self.assertEqual(metadata["points"][0]["term"], record["coefficients"]["names"][0])
        report = files["report.md"].decode()
        self.assertNotIn("<script>", report)
        self.assertNotIn("![x](https", report)
        self.assertNotIn("\n# forged", report)

    def test_markdown_preserves_inline_negative_and_decimal_numbers_while_escaping_list_prefixes(self):
        files = self.api().build_report(
            [model()],
            title="Panel -0.002046 + 1.5%",
            interpretation="核心系数为 -0.002046，增量 +0.015，p = 0.032。\n- 列表注入\n+ 加号列表\n1. 有序列表\n---",
        )
        report = files["report.md"].decode()
        self.assertIn("-0.002046", report)
        self.assertIn("+0.015", report)
        self.assertIn("p = 0.032", report)
        self.assertNotIn(r"\-0\.002046", report)
        self.assertIn(r"\- 列表注入", report)
        self.assertIn(r"\+ 加号列表", report)
        self.assertIn(r"1\. 有序列表", report)
        self.assertIn(r"\---", report)

    def test_determinism_layout_changes_and_numeric_extremes(self):
        models = [model()]; before = copy.deepcopy(models)
        first = self.api().build_report(models)
        with patch("subprocess.Popen", side_effect=AssertionError("report attempted a process")):
            self.assertEqual(first, self.api().build_report(models))
            changed = self.api().build_report(models, precision=5, uncertainty="ci", stars=False)
        self.assertNotEqual(first["table.md"], changed["table.md"])
        self.assertEqual(json.loads(first["table.json"])["models"], json.loads(changed["table.json"])["models"])
        self.assertEqual(models, before)
        extreme = legacy(); extreme["coefficients"] = {"names": ["low", "high"], "estimate": [-1e308, 1e308]}
        root, _ = plot(self.api().build_report([model(extreme)]))
        for node in root.findall(".//" + SVG + "circle"):
            self.assertTrue(math.isfinite(float(node.attrib["cx"])))

    def test_invalid_inputs_bounds_and_reversed_ci_are_really_rejected(self):
        item = model()
        for kwargs in ({"title": ""}, {"title": None}, {"title": "a" * 501}, {"interpretation": []}, {"limitations": "\x01"}, {"precision": True}, {"uncertainty": "var"}, {"stars": 1}):
            with self.subTest(kwargs=kwargs), self.assertRaises(EngineError):
                self.api().build_report([item], **kwargs)
        for models in ([], None, [model(id=f"m{i}") for i in range(9)], [{**item, "label": "a" * 501}], [{**item, "raw": b"{}"}]):
            with self.subTest(models=models), self.assertRaises(EngineError):
                self.api().build_report(models)
        many = legacy(); many["coefficients"] = {"names": [f"x{i}" for i in range(81)], "estimate": [1] * 81}
        with self.assertRaises(EngineError): self.api().build_report([model(many)])
        reverse = legacy(); reverse["coefficients"].update(ci_low=[5, 0], ci_high=[1, 2])
        with self.assertRaises(EngineError): self.api().build_report([model(reverse)])


if __name__ == "__main__":
    unittest.main()
