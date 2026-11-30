"""冻结 AR-F JSON 的独立论文表图与固定导出入口。"""
import contextlib
import csv
import hashlib
import importlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from uuid import uuid4
import xml.etree.ElementTree as ET

from docx import Document
from openpyxl import load_workbook

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.report_export import main
from test_result_schema import legacy

SVG = "{http://www.w3.org/2000/svg}"
FILES = ("table.json", "table.md", "table.csv", "table.tex", "table.docx", "table.xlsx",
         "report.md", "confidence-set.svg", "derivation.json")


def interval(lower, upper):
    return {"lower": lower, "upper": upper, "lowerClosed": lower is not None, "upperClosed": upper is not None}


def result(intervals):
    return {"schema": "killstata_ar_f_result", "version": 1, "nobs": 16, "alpha": 0.05,
            "dfn": 1, "dfd": 13, "confidenceSet": {"intervals": intervals}}


def model(record, *, label="Reference AR-F"):
    raw = b"\n  " + json.dumps(record, ensure_ascii=False).encode() + b"\n"
    return {"id": "arci-main", "label": label, "role": "main", "raw": raw}


def builder():
    path = "killstata_econometrics_engine.ar_f_report"
    assert importlib.util.find_spec(path) is not None, "缺少 AR-F 报告渲染器"
    return importlib.import_module(path).build_ar_f_report


class ArFReportTests(unittest.TestCase):
    def test_fixed_cli_dispatches_and_hashes_nine_unchanged_files(self):
        item = model(result([interval(-1.2345, 2.3456)]))
        first, first_files = self.export([item])
        second, second_files = self.export([item])
        self.assertEqual(first_files, second_files)
        for manifest in (first, second):
            self.assertEqual(set(manifest), {"schema", "version", "exportId", "files"})
            self.assertEqual((manifest["schema"], manifest["version"]), ("killstata_report_files", 1))
            self.assertEqual([row["path"] for row in manifest["files"]], list(FILES))
            for row in manifest["files"]:
                raw = first_files[row["path"]]
                self.assertEqual(row, {"path": row["path"], "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})

    def test_source_pointers_resolve_to_original_values_and_derivation_hashes(self):
        exact = result([interval(None, -1234.56789012345), interval(987.6543210987654, None)])
        item = model(exact)
        files = builder()([item], precision=2)
        table = json.loads(files["table.json"])
        self.assertEqual((table["schema"], table["version"]), ("killstata_ar_f_confidence_table", 1))
        self.assertEqual(table["options"], {"precision": 2, "uncertainty": "ci", "stars": False})
        digest = hashlib.sha256(item["raw"]).hexdigest()
        self.assertEqual(table["models"][0]["content_sha256"], digest)
        self.assertFalse(table["models"][0]["provenance_verified"])
        cells = {row["name"]: row["cells"][0] for row in table["rows"]}
        self.assertEqual(set(cells), {"confidenceSet", "nobs", "alpha", "dfn", "dfd"})
        self.assertEqual(cells["confidenceSet"]["display"], "(-∞, -1234.57] ∪ [987.65, +∞)")
        for name, cell in cells.items():
            self.assertEqual(cell["value"], exact[name])
            self.assertEqual(cell["state"], "known")
            references = {"/" + name}
            if name == "confidenceSet":
                references.add("/confidenceSet/intervals")
                references.update(f"/confidenceSet/intervals/{i}/{key}" for i in range(2)
                                  for key in ("lower", "upper", "lowerClosed", "upperClosed"))
            self.assertEqual({ref["pointer"] for ref in cell["sources"]}, references)
            for source in cell["sources"]:
                self.assertEqual((source["result_id"], source["content_sha256"]), (item["id"], digest))
                obtained = exact
                for token in source["pointer"].split("/")[1:]:
                    obtained = obtained[int(token)] if isinstance(obtained, list) else obtained[token]
                self.assertIsInstance(obtained, (dict, list, int, float, bool, type(None)))
        plot = ET.fromstring(files["confidence-set.svg"])
        self.assertEqual(json.loads(plot.find(SVG + "metadata").text)["rows"], table["rows"])
        derivation = json.loads(files["derivation.json"])
        self.assertEqual(derivation["models"], table["models"])
        self.assertEqual({f["path"] for f in derivation["files"]}, set(FILES) - {"derivation.json"})
        for entry in derivation["files"]:
            raw = files[entry["path"]]
            self.assertEqual((entry["sha256"], entry["bytes"]), (hashlib.sha256(raw).hexdigest(), len(raw)))

    def test_plot_and_interval_notation_preserve_topology_at_low_precision(self):
        cases = (([], "∅ (empty set)", 0, 0, 0, r"\ensuremath{\emptyset}"),
                 ([interval(0.1, 0.1)], "{0.1}", 0, 1, 0, r"\{0.1\}"),
                 ([interval(None, None)], "(-∞, +∞) (all real numbers)", 1, 0, 2, r"\ensuremath{\infty}"),
                 ([interval(None, 0.1001), interval(0.1002, None)], "(-∞, 0.1001] ∪ [0.1002, +∞)",
                  2, 2, 2, r"\ensuremath{\cup}"),
                 ([interval(0.1001, 0.1002)], "[0.1001, 0.1002]", 1, 2, 0, "0.1001"))
        for intervals, display, lines, points, arrows, tex in cases:
            with self.subTest(display=display):
                files = builder()([model(result(intervals))], precision=0)
                table = json.loads(files["table.json"])
                self.assertEqual(table["rows"][0]["cells"][0]["display"], display)
                self.assertEqual(next(r for r in table["rows"] if r["name"] == "alpha")["cells"][0]["display"], "0.05")
                self.assertIn(tex, files["table.tex"].decode())
                root = ET.fromstring(files["confidence-set.svg"])
                self.assertEqual(len(root.findall(".//" + SVG + "line[@class='interval']")), lines)
                self.assertEqual(len(root.findall(".//" + SVG + "circle")), points)
                self.assertEqual(len(root.findall(".//" + SVG + "path[@class='unbounded']")), arrows)
                self.assertIn("Schematic", "".join(root.itertext()))

    def test_report_text_and_office_treat_caller_markup_as_literals(self):
        label = ' \t=literal [link](https://example.invalid) | <img> \u4e2d & % _ \\'
        files = builder()([model(result([interval(-1e308, 1e308)]), label=label)], title="<script>literal</script>",
                          interpretation="![literal](https://example.invalid)\n# literal heading")
        report = files["report.md"].decode()
        self.assertIn("![AR-F confidence set](confidence-set.svg)", report)
        self.assertNotIn("<script>", report)
        self.assertNotIn("![literal](https", report)
        self.assertNotIn("[link](https", report)
        self.assertNotIn("\n# literal heading", report)
        plot = ET.fromstring(files["confidence-set.svg"])
        self.assertEqual(plot.find(SVG + "title").text, "<script>literal</script>")
        for element in plot.iter():
            self.assertIn(element.tag, {SVG + tag for tag in ("svg", "title", "desc", "metadata", "rect", "text", "line", "path", "circle")})
            self.assertFalse(any(name.lower().startswith("on") or "href" in name.lower() for name in element.attrib))
        csv_rows = list(csv.reader(io.StringIO(files["table.csv"].decode())))
        self.assertEqual(csv_rows[0], ["AR-F result", "'" + label + " (main)"])
        self.assertIn(r"\& \% \_ \textbackslash{}", files["table.tex"].decode())
        docx = Document(io.BytesIO(files["table.docx"]))
        self.assertEqual(docx.paragraphs[0].text, "AR-F confidence set")
        self.assertEqual(docx.tables[0].rows[0].cells[1].text, f"{label} (main; arci-main)")
        xlsx = load_workbook(io.BytesIO(files["table.xlsx"]))
        self.addCleanup(xlsx.close)
        self.assertEqual(xlsx.active.title, "AR-F")
        self.assertEqual((xlsx.active["B1"].data_type, xlsx.active["B1"].value), ("s", f"{label} (main; arci-main)"))
        self.assertIn(hashlib.sha256(model(result([interval(-1e308, 1e308)]))["raw"]).hexdigest(),
                      {row[5] for row in xlsx["Sources"].values})

    def test_malformed_raw_results_and_irrelevant_options_are_rejected(self):
        good = model(result([interval(None, 0.25)]))
        cases = (good["raw"].replace(b"0.25", b"NaN"), good["raw"].replace(b"0.25", b"1e999"),
                 good["raw"].replace(b'"version": 1', b'"version": 1, "version": 1'),
                 good["raw"].replace(b'"lowerClosed": false', b'"lowerClosed": true'),
                 good["raw"].replace(b'"dfd": 13', b'"dfd": 12'),
                 good["raw"].replace(b'"version": 1', b'"version": 1, "coefficients": {}'))
        for raw in cases:
            with self.subTest(raw=raw):
                with self.assertRaises(EngineError) as raised:
                    builder()([{**good, "raw": raw}])
                self.assertEqual(raised.exception.code, "INVALID_RESULT_FILE")
        for options in ({"uncertainty": "se"}, {"stars": True}, {"stars": 0}, {"precision": True}, {"title": "\x08"}):
            with self.subTest(options=options), self.assertRaises(EngineError):
                builder()([good], **options)

    def test_fixed_cli_rejects_mixed_and_multiple_models_and_false_sources(self):
        good = model(result([interval(None, None)]))
        regression = model(legacy())
        cases = (([good, regression], {}, None), ([regression, good], {}, None), ([good, good], {}, None),
                 ([{**good, "role": "robustness"}], {}, None), ([good], {"uncertainty": "se"}, None),
                 ([good], {}, "0" * 64), ([{**good, "raw": good["raw"].replace(b"0.05", b"Infinity")}], {}, None))
        for models, options, sha in cases:
            with self.subTest(models=models, options=options, sha=sha):
                self.export(models, options=options, bad_sha=sha, success=False)

    def export(self, models, *, options=None, bad_sha=None, success=True):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve() / str(uuid4())
            export_id = str(uuid4())
            folder = root / "inputs" / ".ks-reports" / export_id
            output = root / "repro" / ("report-" + export_id) / "files"
            folder.mkdir(parents=True)
            output.parent.mkdir(parents=True)
            request = {"schema": "killstata_report_request", "version": 1, "workspaceId": root.name,
                       "deliveryId": str(uuid4()), "exportId": export_id, "models": [],
                       "options": {"title": "AR-F confidence set", "interpretation": "", "limitations": "",
                                   "precision": 3, "uncertainty": "ci", "stars": False, **(options or {})}}
            for i, item in enumerate(models):
                name = f"model-{i}.json"
                raw = item["raw"]
                (folder / name).write_bytes(raw)
                request["models"].append({key: item[key] for key in ("id", "label", "role")} | {
                    "file": name, "bytes": len(raw), "sha256": bad_sha or hashlib.sha256(raw).hexdigest()})
            manifest = folder / "request.json"
            manifest.write_text(json.dumps(request))
            before = {file.name: file.read_bytes() for file in folder.iterdir()}
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                status = main(["--manifest", str(manifest), "--output", str(output)])
            parsed = json.loads(stdout.getvalue())
            self.assertEqual({file.name: file.read_bytes() for file in folder.iterdir()}, before)
            if success:
                self.assertEqual(status, 0, parsed)
                self.assertEqual(parsed["exportId"], export_id)
                return parsed, {file.name: file.read_bytes() for file in output.iterdir()}
            self.assertEqual(status, 1, parsed)
            self.assertIn(parsed["code"], {"INVALID_ARGUMENT", "INVALID_RESULT_FILE"})
            self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
