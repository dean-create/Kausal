"""顶刊体例预设、t 值与多板块证据矩阵导出测试。"""
import io
import json
import re
import unittest
from zipfile import ZipFile

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.regtable import build_regression_table
from killstata_econometrics_engine.report import build_matrix_report, build_report
from test_result_schema import v2


def _panel_record(*, nobs=4709, est=0.42, se=0.10, t=4.2, p=0.0001, fes=None, clusters=None, r2=0.65, r2_within=0.31):
    rec = v2()
    rec["nobs"] = nobs
    rec["analysis_sample"]["count"] = nobs
    rec["sample"] = {"nobs": nobs, "used_rows": nobs, "mask": None, "mask_note": None, "index": None}
    rec["coefficients"] = {
        "names": ["did", "size"],
        "estimate": [est, 0.18],
        "std_error": [se, 0.05],
        "t": [t, 3.6],
        "p": [p, 0.001],
        "ci_low": [est - 1.96 * se, 0.08],
        "ci_high": [est + 1.96 * se, 0.28],
    }
    rec["vcov"] = {"names": ["did", "size"], "matrix": [[se * se, 0.0], [0.0, 0.0025]], "type": "CRV1" if clusters else "HC1", "detail": None}
    rec["fixed_effects"] = list(fes) if fes is not None else []
    rec["clusters"] = {"variables": list(clusters), "counts": {c: 428 for c in clusters}, "note": None} if clusters else {"variables": [], "counts": {}, "note": "非聚类标准误"}
    rec["r2"] = r2
    rec["r2_within"] = r2_within
    return rec


def _model(rec, *, id="m1", label="(1)", role="main"):
    return {"id": id, "label": label, "role": role, "raw": json.dumps(rec, ensure_ascii=False).encode("utf-8")}


class JournalPresetsTests(unittest.TestCase):
    def test_ej_zh_and_glsj_zh_t_stat_fe_rows_and_zero_english_boilerplate(self):
        m1 = _model(_panel_record(fes=["firm_id", "year"], clusters=["firm_id"]), id="m1", label="(1)", role="main")
        m2 = _model(_panel_record(fes=[], clusters=[], r2_within=None), id="m2", label="(2)", role="robustness")

        for preset, expected_yes in (("ej_zh", "控制"), ("glsj_zh", "是")):
            with self.subTest(preset=preset):
                files = build_report(
                    [m1, m2],
                    title="表 1 基准回归结果",
                    interpretation="核心处理效应显著为正。",
                    limitations="",
                    precision=3,
                    uncertainty="t",
                    stars=True,
                    preset=preset,
                )
                for fname in ("table.md", "table.csv", "table.tex", "report.md"):
                    txt = files[fname].decode("utf-8")
                    self.assertIn("(4.200)", txt)
                    self.assertNotIn("(0.100)", txt)
                    self.assertIn("***", txt)
                    self.assertIn("4,709", txt)
                    self.assertIn(expected_yes, txt)
                    self.assertIn("否", txt)
                    self.assertNotIn("Source references do not certify", txt)
                    self.assertNotIn("caller supplied; not independently verified", txt)
                    self.assertNotIn("Not provided.", txt)
                    self.assertNotIn("undefined", txt.lower())

                report_md = files["report.md"].decode("utf-8")
                self.assertIn("实证结果分析", report_md)
                self.assertNotIn("研究局限", report_md)

    def test_ej_zh_docx_xml_three_line_borders_and_simsun_tnr_fonts(self):
        m1 = _model(_panel_record(fes=["firm_id", "year"], clusters=["firm_id"]), id="m1", label="(1)", role="main")
        files = build_report([m1], title="表 1 经济研究三线表", precision=3, uncertainty="t", stars=True, preset="ej_zh")
        with ZipFile(io.BytesIO(files["table.docx"])) as zf:
            doc_xml = zf.read("word/document.xml").decode("utf-8")
            styles_xml = zf.read("word/styles.xml").decode("utf-8")
        self.assertNotRegex(doc_xml, r'w:tblStyle\s+w:val="Table\s*Grid"')
        self.assertIn('w:sz="12"', doc_xml)
        self.assertIn('w:sz="6"', doc_xml)
        self.assertNotIn('w:left w:val="single"', doc_xml)
        self.assertNotIn('w:right w:val="single"', doc_xml)
        self.assertNotIn('w:insideV w:val="single"', doc_xml)
        combined = doc_xml + styles_xml
        self.assertIn("Times New Roman", combined)
        self.assertIn("SimSun", combined)
        self.assertIn("4,709", doc_xml)
        self.assertNotIn("Source references do not certify", doc_xml)
        self.assertNotIn("Models and source results", doc_xml)
        self.assertNotIn("Cell source references", doc_xml)

    def test_aer_qje_jpe_booktabs_latex_without_vertical_rules(self):
        m1 = _model(_panel_record(fes=["firm_id", "year"], clusters=["firm_id"]), id="m1", label="(1)", role="main")
        for preset in ("aer", "qje", "jpe"):
            with self.subTest(preset=preset):
                files = build_report([m1], title="Table 1", precision=3, uncertainty="se", stars=True, preset=preset)
                tex = files["table.tex"].decode("utf-8")
                self.assertIn("\\toprule", tex)
                self.assertIn("\\midrule", tex)
                self.assertIn("\\bottomrule", tex)
                self.assertIn("4,709", tex)
                self.assertIn("Yes", tex)
                m = re.search(r"\\begin\{tabular\}\{([^}]+)\}", tex)
                self.assertIsNotNone(m)
                self.assertNotIn("|", m.group(1))
                report_md = files["report.md"].decode("utf-8")
                self.assertNotIn("Source references do not certify", report_md)
                self.assertNotIn("Not provided.", report_md)

    def test_t_stat_fallback_and_zero_or_tiny_se_safety(self):
        # Missing t -> computes est / se safely
        missing_t = _panel_record(est=0.5, se=0.25, t=None)
        missing_t["evidence"].update({"/coefficients/t/0": {"source": "unknown", "reason": "omitted"}})
        table = build_regression_table([_model(missing_t)], precision=3, uncertainty="t", preset="ej_zh")
        unc = next(r for r in table["rows"] if r["kind"] == "uncertainty" and r["name"] == "did")
        self.assertEqual(unc["cells"][0]["state"], "known")
        self.assertEqual(unc["cells"][0]["display"], "(2.000)")

        # Exact zero SE -> emits unknown '?' without ZeroDivisionError
        zero_se = _panel_record(est=0.5, se=0.0, t=None)
        zero_se["coefficients"]["std_error"] = [0.0, 0.05]
        files = build_report([_model(zero_se)], title="零标准误边界", precision=3, uncertainty="t", preset="ej_zh")
        for name in ("table.md", "table.csv", "table.tex", "table.json"):
            txt = files[name].decode("utf-8")
            self.assertNotRegex(txt, r"\b(?:NaN|nan|Infinity|inf|-inf)\b")

        # Overflowing est / tiny_se -> emits '?' safely
        overflow = _panel_record(est=1e308, se=1e-12, t=None)
        overflow_table = build_regression_table([_model(overflow)], precision=3, uncertainty="t", preset="ej_zh")
        unc_ov = next(r for r in overflow_table["rows"] if r["kind"] == "uncertainty" and r["name"] == "did")
        self.assertEqual(unc_ov["cells"][0]["state"], "unknown")
        self.assertEqual(unc_ov["cells"][0]["display"], "?")

    def test_missing_fe_and_clusters_fallback_cleanly_without_undefined(self):
        rec = _panel_record(fes=[], clusters=[], r2_within=None)
        files = build_report([_model(rec)], title="无FE回退", precision=3, uncertainty="t", preset="ej_zh")
        md = files["table.md"].decode("utf-8")
        self.assertIn("固定效应", md)
        self.assertIn("聚类标准误", md)
        self.assertIn("否", md)
        self.assertNotIn("undefined", md.lower())

    def test_matrix_report_multi_section_and_over_8_models_cyclic_colors(self):
        models = [
            _model(_panel_record(est=0.1 * (i + 1), fes=["firm_id"]), id=f"model-{i}", label=f"({i + 1})", role="main" if i == 0 else "robustness")
            for i in range(10)
        ]
        sections = [
            {"key": "baseline", "title": "基准回归", "modelIds": ["model-0", "model-1"]},
            {"key": "robustness", "title": "稳健性检验", "modelIds": [f"model-{i}" for i in range(2, 10)]},
        ]
        files = build_matrix_report(models, sections=sections, title="全篇证据矩阵", precision=3, uncertainty="t", preset="ej_zh")
        md = files["table.md"].decode("utf-8")
        self.assertIn("基准回归", md)
        self.assertIn("稳健性检验", md)
        self.assertIn("sha256", files["derivation.json"].decode("utf-8"))
        self.assertIn("<svg", files["coefficients.svg"].decode("utf-8"))
        with ZipFile(io.BytesIO(files["table.docx"])) as zf:
            doc_xml = zf.read("word/document.xml").decode("utf-8")
            self.assertIn("基准回归", doc_xml)
            self.assertIn("稳健性检验", doc_xml)

    def test_invalid_preset_rejected(self):
        with self.assertRaises(EngineError):
            build_regression_table([_model(_panel_record())], preset="predatory_journal")

    def test_report_export_matrix_and_preset_requests(self):
        import hashlib
        from pathlib import Path
        import tempfile
        from uuid import uuid4
        from killstata_econometrics_engine.report_export import run_report_export

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve() / str(uuid4())
            export_id = str(uuid4())
            src = root / "inputs" / ".ks-reports" / export_id
            src.mkdir(parents=True)
            (root / "repro" / f"report-{export_id}").mkdir(parents=True)
            out = root / "repro" / f"report-{export_id}" / "files"

            raw0 = json.dumps(_panel_record(fes=["firm_id", "year"], clusters=["firm_id"])).encode("utf-8")
            raw1 = json.dumps(_panel_record(est=0.55, fes=["firm_id"], clusters=["firm_id"])).encode("utf-8")
            (src / "model-0.json").write_bytes(raw0)
            (src / "model-1.json").write_bytes(raw1)

            req = {
                "schema": "killstata_matrix_report_request",
                "version": 1,
                "workspaceId": root.name,
                "exportId": export_id,
                "sections": [
                    {"key": "baseline", "title": "基准回归", "modelIds": ["model-0"]},
                    {"key": "robustness", "title": "稳健性检验", "modelIds": ["model-1"]},
                ],
                "models": [
                    {
                        "id": "model-0",
                        "label": "(1)",
                        "role": "main",
                        "file": "model-0.json",
                        "sha256": hashlib.sha256(raw0).hexdigest(),
                        "bytes": len(raw0),
                        "credibilityTier": "L1",
                    },
                    {
                        "id": "model-1",
                        "label": "(2)",
                        "role": "robustness",
                        "file": "model-1.json",
                        "sha256": hashlib.sha256(raw1).hexdigest(),
                        "bytes": len(raw1),
                        "credibilityTier": "L2",
                    },
                ],
                "options": {
                    "title": "全篇证据矩阵",
                    "interpretation": "",
                    "limitations": "",
                    "precision": 3,
                    "uncertainty": "t",
                    "stars": True,
                    "preset": "ej_zh",
                },
            }
            manifest_path = src / "request.json"
            manifest_path.write_text(json.dumps(req), encoding="utf-8")
            res = run_report_export(str(manifest_path), str(out))
            self.assertEqual(res["schema"], "killstata_report_files")
            self.assertEqual(len(res["files"]), 9)
            md = (out / "table.md").read_text(encoding="utf-8")
            self.assertIn("基准回归", md)
            self.assertIn("稳健性检验", md)
            self.assertIn("4,709", md)


if __name__ == "__main__":
    unittest.main()
