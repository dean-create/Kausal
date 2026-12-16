"""SampleFlow.merge 多表血缘账本与附录表 A1 导出引擎回归测试。"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import warnings
import xml.etree.ElementTree as ET
from zipfile import ZipFile

warnings.filterwarnings("ignore")

import pandas as pd

from killstata_econometrics_engine.dataprep import DataChecks, check_data_checks, checked_merge
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.ledger import SampleFlow, check_sample_flow
from killstata_econometrics_engine.sample_flow_appendix import (
    APPENDIX_FORMATS,
    REPORT_PRESETS,
    export_appendix_a1,
)

ENGINE_SRC = str(Path(__file__).resolve().parents[1] / "src")


class BaseTmpDir(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cwd = os.getcwd()
        os.chdir(self.tmp.name)

    def tearDown(self):
        os.chdir(self.cwd)
        self.tmp.cleanup()

    def decisions(self) -> list[dict]:
        p = Path("ledger/decisions.jsonl")
        return [json.loads(line) for line in p.read_text(encoding="utf-8").splitlines()] if p.exists() else []


class TestSampleFlowMerge(BaseTmpDir):
    def _sample_tables(self):
        left = pd.DataFrame({
            "id": [1, 2, 3, 4],
            "year": [2020, 2020, 2020, 2020],
            "roa": [0.1, 0.2, 0.3, 0.4],
        })
        right = pd.DataFrame({
            "id": [2, 3, 4, 5],
            "year": [2020, 2020, 2020, 2020],
            "ind": ["A", "B", "B", "C"],
        })
        return left, right

    def test_sample_flow_merge_records_lineage_once_and_matches_checks(self):
        left, right = self._sample_tables()
        checks = DataChecks()
        flow = SampleFlow(left, "财务主表", key=["id", "year"])

        merged = flow.merge(
            left,
            right,
            ["id", "year"],
            right_name="行业分类表",
            relationship="one_to_one",
            how="inner",
            checks=checks,
        )

        self.assertEqual(len(merged), 3)
        self.assertEqual(len(flow.steps), 1)
        self.assertEqual(len(checks.merges), 1)
        self.assertEqual(len(self.decisions()), 1)

        step = flow.steps[0]
        self.assertEqual((step["before"], step["after"], step["dropped"]), (4, 3, 1))
        self.assertEqual(step["kind"], "sample_filter")
        self.assertIn("merge", step)
        self.assertEqual(
            step["merge"],
            {
                "rightName": "行业分类表",
                "on": ["id", "year"],
                "how": "inner",
                "relationship": "one_to_one",
                "leftRows": 4,
                "rightRows": 4,
                "matched": 3,
                "leftOnly": 1,
                "rightOnly": 1,
                "nullKeyRows": {"财务主表": 0, "行业分类表": 0},
            },
        )
        self.assertEqual(check_sample_flow(flow.as_dict()), [])
        self.assertEqual(check_data_checks(checks.as_dict()), [])

    def test_all_merge_hows_and_relationships_pass_checker(self):
        left, right = self._sample_tables()
        for how, expected_after in (("inner", 3), ("left", 4), ("right", 4), ("outer", 5)):
            with self.subTest(how=how):
                f = SampleFlow(left, "主表")
                out = f.merge(left, right, ["id", "year"], right_name="辅表", relationship="one_to_one", how=how)
                self.assertEqual(len(out), expected_after)
                self.assertEqual(f.rows, expected_after)
                self.assertEqual(check_sample_flow(f.as_dict()), [])

        # many_to_one
        left_dup = pd.concat([left, left.iloc[[1]]], ignore_index=True)
        f_m1 = SampleFlow(left_dup, "明细表")
        out_m1 = f_m1.merge(left_dup, right, ["id", "year"], right_name="行业表", relationship="many_to_one", how="left")
        self.assertEqual(len(out_m1), 5)
        self.assertEqual(check_sample_flow(f_m1.as_dict()), [])

        # one_to_many (row expansion: dropped < 0)
        right_dup = pd.concat([right, right.iloc[[0]]], ignore_index=True)
        f_1m = SampleFlow(left, "企业表")
        out_1m = f_1m.merge(left, right_dup, ["id", "year"], right_name="专利表", relationship="one_to_many", how="inner")
        self.assertEqual(len(out_1m), 4)
        self.assertEqual(check_sample_flow(f_1m.as_dict()), [])

        # many_to_many with row expansion across inner/left/right/outer
        for how in ("inner", "left", "right", "outer"):
            with self.subTest(rel="many_to_many", how=how):
                f_mm = SampleFlow(left_dup, "左多")
                out_mm = f_mm.merge(left_dup, right_dup, ["id", "year"], right_name="右多", relationship="many_to_many", how=how)
                self.assertGreater(len(out_mm), 0)
                self.assertEqual(check_sample_flow(f_mm.as_dict()), [])

    def test_checked_merge_with_flow_writes_structured_lineage_once(self):
        left, right = self._sample_tables()
        checks = DataChecks()
        flow = SampleFlow(left, "财务表")
        out = checked_merge(
            left,
            right,
            ["id", "year"],
            relationship="one_to_one",
            how="left",
            checks=checks,
            flow=flow,
            left_name="财务表",
            right_name="治理表",
        )
        self.assertEqual(len(out), 4)
        self.assertEqual(len(flow.steps), 1)
        self.assertEqual(len(checks.merges), 1)
        self.assertEqual(flow.steps[0]["merge"]["rightName"], "治理表")
        self.assertEqual(flow.steps[0]["merge"]["how"], "left")
        self.assertEqual(check_sample_flow(flow.as_dict()), [])

        # DataChecks.checked_merge convenience method
        checks2 = DataChecks()
        flow2 = SampleFlow(left, "财务表")
        checks2.checked_merge(left, right, ["id", "year"], flow=flow2, left_name="财务表", right_name="行业表")
        self.assertEqual(len(flow2.steps), 1)
        self.assertEqual(len(checks2.merges), 1)
        self.assertIn("merge", flow2.steps[0])
        self.assertEqual(check_sample_flow(flow2.as_dict()), [])

    def test_chained_multi_table_flow_is_byte_deterministic(self):
        def run_chain(out_path: str) -> bytes:
            a = pd.DataFrame({"id": [1, 2, 3, 4, 5], "year": [2020] * 5, "typ": ["A", "A", "A", "A", "B"], "y": [1.0, 2.0, 3.0, None, 5.0]})
            b = pd.DataFrame({"id": [1, 2, 3, 4], "year": [2020] * 4, "ind": ["M", "M", "S", "S"]})
            c = pd.DataFrame({"ind": ["M", "S"], "year": [2020, 2020], "gdp": [10.0, 20.0]})
            ck = DataChecks()
            f = SampleFlow(a, "主表", key=["id", "year"])
            df = f.keep(a, a["typ"] == "A", "只保留合并报表")
            df = f.merge(df, b, ["id", "year"], right_name="行业表", relationship="one_to_one", how="left", checks=ck)
            df = f.keep(df, df["y"].notna(), "剔除被解释变量缺失", kind="missing_handling")
            df = f.merge(df, c, ["ind", "year"], right_name="宏观表", relationship="many_to_one", how="inner", checks=ck)
            self.assertEqual(len(df), 3)
            self.assertEqual(check_sample_flow(f.as_dict()), [])
            return f.save(out_path).read_bytes()

        b1 = run_chain("flow1.json")
        b2 = run_chain("flow2.json")
        self.assertEqual(b1, b2)

    def test_broken_flow_and_invalid_args_fail_atomically(self):
        left, right = self._sample_tables()
        checks = DataChecks()
        flow = SampleFlow(left, "主表")
        truncated = left.iloc[:2]

        with self.assertRaises(EngineError) as ctx:
            flow.merge(truncated, right, ["id", "year"], checks=checks)
        self.assertEqual(ctx.exception.code, "SAMPLE_FLOW_BROKEN")
        self.assertEqual(flow.steps, [])
        self.assertEqual(checks.merges, [])

        with self.assertRaises(EngineError) as ctx2:
            checked_merge(truncated, right, ["id", "year"], checks=checks, flow=flow)
        self.assertEqual(ctx2.exception.code, "SAMPLE_FLOW_BROKEN")
        self.assertEqual(flow.steps, [])
        self.assertEqual(checks.merges, [])

        # Invalid kind must not mutate checks.merges
        with self.assertRaises(EngineError) as ctx3:
            flow.merge(left, right, ["id", "year"], checks=checks, kind="not_a_kind")
        self.assertEqual(ctx3.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(checks.merges, [])
        self.assertEqual(flow.steps, [])

        # Duplicate key must raise DATA_PANEL_KEY_NOT_UNIQUE and not mutate flow
        right_dup = pd.concat([right, right.iloc[[0]]], ignore_index=True)
        with self.assertRaises(EngineError) as ctx4:
            flow.merge(left, right_dup, ["id", "year"], relationship="one_to_one", checks=checks)
        self.assertEqual(ctx4.exception.code, "DATA_PANEL_KEY_NOT_UNIQUE")
        self.assertEqual(flow.steps, [])
        self.assertEqual(checks.merges, [])

        # Existing Stata _merge column in inputs must not collide with internal merge indicator
        left_with_merge = left.assign(_merge="left_orig")
        right_with_merge = right.assign(_merge="right_orig")
        flow_m = SampleFlow(left_with_merge, "含_merge左表", root=self.tmp.name)
        merged_keep = flow_m.merge(left_with_merge, right_with_merge, ["id", "year"], relationship="one_to_one", how="inner")
        self.assertEqual(len(merged_keep), 3)
        self.assertIn("_merge", merged_keep.columns)
        self.assertEqual(check_sample_flow(flow_m.as_dict()), [])

    def test_check_sample_flow_backward_compat_and_tamper_detection(self):
        legacy = {
            "schema": "sample_flow",
            "version": 1,
            "name": "旧表",
            "startRows": 100,
            "finalRows": 80,
            "steps": [{"reason": "删缺失", "kind": "missing_handling", "before": 100, "after": 80, "dropped": 20}],
        }
        self.assertEqual(check_sample_flow(legacy), [])

        valid_merged = {
            "schema": "sample_flow",
            "version": 1,
            "name": "主表",
            "startRows": 10,
            "finalRows": 7,
            "steps": [
                {
                    "reason": "合并行业表",
                    "kind": "sample_filter",
                    "before": 10,
                    "after": 7,
                    "dropped": 3,
                    "merge": {
                        "rightName": "行业表",
                        "on": ["id", "year"],
                        "how": "inner",
                        "relationship": "one_to_one",
                        "leftRows": 10,
                        "rightRows": 9,
                        "matched": 7,
                        "leftOnly": 3,
                        "rightOnly": 2,
                        "nullKeyRows": {"主表": 0, "行业表": 1},
                    },
                }
            ],
        }
        self.assertEqual(check_sample_flow(valid_merged), [])

        mutations = {
            "merge_not_dict": lambda d: d["steps"][0].__setitem__("merge", ["bad"]),
            "negative_matched": lambda d: d["steps"][0]["merge"].__setitem__("matched", -1),
            "bool_smuggling": lambda d: d["steps"][0]["merge"].__setitem__("leftOnly", True),
            "leftRows_mismatch": lambda d: d["steps"][0]["merge"].__setitem__("leftRows", 9),
            "empty_on": lambda d: d["steps"][0]["merge"].__setitem__("on", []),
            "blank_on_item": lambda d: d["steps"][0]["merge"].__setitem__("on", ["id", "  "]),
            "bad_how": lambda d: d["steps"][0]["merge"].__setitem__("how", "cross"),
            "bad_relationship": lambda d: d["steps"][0]["merge"].__setitem__("relationship", "1:1"),
            "blank_right_name": lambda d: d["steps"][0]["merge"].__setitem__("rightName", "   "),
            "bad_null_key_rows": lambda d: d["steps"][0]["merge"].__setitem__("nullKeyRows", {"a": -2}),
            "matched_plus_leftOnly_mismatch": lambda d: d["steps"][0]["merge"].__setitem__("leftOnly", 4),
            "after_mismatch_inner": lambda d: (
                d["steps"][0]["merge"].update(matched=6, leftOnly=4),
            ),
            "after_mismatch_left": lambda d: d["steps"][0]["merge"].__setitem__("how", "left"),
            "after_mismatch_right": lambda d: d["steps"][0]["merge"].__setitem__("how", "right"),
            "after_mismatch_outer": lambda d: d["steps"][0]["merge"].__setitem__("how", "outer"),
            "negative_after_and_final": lambda d: (
                d["steps"][0].update(after=-5, dropped=15),
                d["steps"][0].pop("merge", None),
                d.__setitem__("finalRows", -5),
            ),
            "one_to_one_rightOnly_tampered": lambda d: d["steps"][0]["merge"].__setitem__("rightOnly", 99),
            "many_to_many_impossible_coverage": lambda d: (
                d["steps"][0]["merge"].update(relationship="many_to_many", leftRows=10, rightRows=10, matched=8, leftOnly=10, rightOnly=10),
                d["steps"][0].update(after=8, dropped=2),
                d.__setitem__("finalRows", 8),
            ),
        }
        for label, mutate in mutations.items():
            with self.subTest(case=label):
                doc = json.loads(json.dumps(valid_merged))
                mutate(doc)
                self.assertNotEqual(check_sample_flow(doc), [], label)


class TestSampleFlowAppendix(BaseTmpDir):
    def _fixture_flow(self, *, with_merge: bool = True, special_chars: bool = False):
        reason_filter = "[2020] 剔除 ST & 金融_业 (100% #1 $x$ \\foo ~^)\x00\x07" if special_chars else "剔除金融业与 ST 样本"
        right_name = "行业_分类&映射%表\x0b" if special_chars else "行业分类表"
        steps = [
            {"reason": reason_filter, "kind": "sample_filter", "before": 1000, "after": 850, "dropped": 150},
        ]
        if with_merge:
            steps.append({
                "reason": f"合并 {right_name}（one_to_one，inner）：匹配 800，仅左 50，仅右 20",
                "kind": "sample_filter",
                "before": 850,
                "after": 800,
                "dropped": 50,
                "merge": {
                    "rightName": right_name,
                    "on": ["stkcd", "year"],
                    "how": "inner",
                    "relationship": "one_to_one",
                    "leftRows": 850,
                    "rightRows": 820,
                    "matched": 800,
                    "leftOnly": 50,
                    "rightOnly": 20,
                    "nullKeyRows": {"CSMAR 主表": 2, right_name: 0},
                },
            })
            final_rows = 800
        else:
            final_rows = 850
        return {
            "schema": "sample_flow",
            "version": 1,
            "name": "CSMAR 主表",
            "startRows": 1000,
            "finalRows": final_rows,
            "keyCheck": {"key": ["stkcd", "year"], "duplicated_rows": 4, "null_key_rows": 2},
            "steps": steps,
        }

    def _fixture_checks(self):
        return {
            "schema": "data_checks",
            "version": 1,
            "merges": [{
                "left": "CSMAR 主表",
                "right": "行业分类表",
                "on": ["stkcd", "year"],
                "relationship": "one_to_one",
                "how": "inner",
                "left_rows": 850,
                "right_rows": 820,
                "matched": 800,
                "left_only": 50,
                "right_only": 20,
                "result_rows": 800,
            }],
            "variables": [{"column": "roa", "rows": 800, "missing": 0}],
            "periods": [{"column": "accper", "rows": 1000, "unparsed_dates": 0, "month_day_counts": {"12-31": 1000}}],
        }

    def test_guard4_top_level_imports_are_stdlib_only(self):
        probe = (
            "import sys, killstata_econometrics_engine.sample_flow_appendix as m; "
            "heavy = [k for k in ('numpy','pandas','scipy','statsmodels','pyfixest','statspai','duckdb','docx') if k in sys.modules]; "
            "print(heavy)"
        )
        env = {**os.environ, "PYTHONPATH": ENGINE_SRC}
        proc = subprocess.run([sys.executable, "-P", "-c", probe], capture_output=True, text=True, env=env, check=True)
        self.assertEqual(proc.stdout.strip(), "[]")

    def test_all_formats_and_six_presets(self):
        flow = self._fixture_flow(with_merge=True)
        checks = self._fixture_checks()
        for preset in REPORT_PRESETS:
            for fmt in APPENDIX_FORMATS:
                with self.subTest(preset=preset, fmt=fmt):
                    res = export_appendix_a1({
                        "sampleFlow": flow,
                        "dataChecks": checks,
                        "format": fmt,
                        "preset": preset,
                        "deliveryId": "12345678-1234-4123-8123-123456789abc",
                    })
                    self.assertTrue(res["ok"], res)
                    raw = base64.b64decode(res["contentBase64"])
                    self.assertEqual(len(raw), res["byteLength"])
                    self.assertTrue(res["filename"].endswith(f".{fmt}"))
                    if fmt == "md":
                        text = raw.decode("utf-8")
                        self.assertIn("1,000", text)
                        self.assertIn("800", text)
                        self.assertIn("94.12%", text)
                        self.assertIn("data_checks.json", text)
                        if preset in ("default", "ej_zh", "glsj_zh"):
                            self.assertIn("多表合并血缘明细", text)
                        else:
                            self.assertIn("Panel B: Multi-Table Merge Lineage Details", text)
                    elif fmt == "tex":
                        text = raw.decode("utf-8")
                        self.assertIn(r"\toprule", text)
                        self.assertIn(r"\midrule", text)
                        self.assertIn(r"\bottomrule", text)
                        self.assertNotIn("|", text.split(r"\begin{tabular}")[1].split("}")[0])
                    else:
                        self.assertTrue(raw.startswith(b"PK\x03\x04"))
                        with ZipFile(io.BytesIO(raw), "r") as zf:
                            doc_xml = zf.read("word/document.xml")
                        ET.fromstring(doc_xml)
                        xml_text = doc_xml.decode("utf-8")
                        self.assertIn("w:tblBorders", xml_text)
                        self.assertIn("w:tcBorders", xml_text)
                        if preset in ("default", "ej_zh", "glsj_zh"):
                            self.assertIn("SimSun", xml_text)
                        else:
                            self.assertIn("Times New Roman", xml_text)

    def test_docx_is_byte_deterministic_and_sanitizes_control_chars_and_latex(self):
        flow = self._fixture_flow(with_merge=True, special_chars=True)
        r1 = export_appendix_a1({"sampleFlow": flow, "format": "docx", "preset": "ej_zh"})
        r2 = export_appendix_a1({"sampleFlow": flow, "format": "docx", "preset": "ej_zh"})
        self.assertTrue(r1["ok"] and r2["ok"])
        b1, b2 = base64.b64decode(r1["contentBase64"]), base64.b64decode(r2["contentBase64"])
        self.assertEqual(hashlib.sha256(b1).hexdigest(), hashlib.sha256(b2).hexdigest())
        with ZipFile(io.BytesIO(b1), "r") as zf:
            xml_bytes = zf.read("word/document.xml")
        ET.fromstring(xml_bytes)  # Must parse cleanly after control char stripping
        self.assertNotIn(b"\x00", xml_bytes)
        self.assertNotIn(b"\x07", xml_bytes)

        r_tex = export_appendix_a1({"sampleFlow": flow, "format": "tex", "preset": "aer"})
        self.assertTrue(r_tex["ok"])
        tex = base64.b64decode(r_tex["contentBase64"]).decode("utf-8")
        self.assertIn(r"\&", tex)
        self.assertIn(r"\_", tex)
        self.assertIn(r"\%", tex)
        self.assertIn(r"\#", tex)
        self.assertIn(r"\$", tex)
        self.assertIn(r"\textbackslash{}", tex)
        self.assertIn(r"\textasciitilde{}", tex)
        self.assertIn(r"\textasciicircum{}", tex)
        self.assertNotIn("\x00", tex)

    def test_legacy_flow_without_merge_omits_panel_b_and_zero_start_rows_safe(self):
        legacy = self._fixture_flow(with_merge=False)
        res = export_appendix_a1({"sampleFlow": legacy, "format": "md", "preset": "default"})
        self.assertTrue(res["ok"])
        md = base64.b64decode(res["contentBase64"]).decode("utf-8")
        self.assertNotIn("多表合并血缘明细", md)

        empty_flow = {"schema": "sample_flow", "version": 1, "name": "空表", "startRows": 0, "finalRows": 0, "steps": []}
        res_empty = export_appendix_a1({"sampleFlow": empty_flow, "format": "md", "preset": "aer"})
        self.assertTrue(res_empty["ok"])

    def test_cli_protocol_and_error_rejection(self):
        env = {**os.environ, "PYTHONPATH": ENGINE_SRC}
        payload = json.dumps({
            "op": "export_appendix_a1",
            "params": {"sampleFlow": self._fixture_flow(with_merge=True), "format": "tex", "preset": "qje"},
        })
        proc = subprocess.run(
            [sys.executable, "-P", "-m", "killstata_econometrics_engine.sample_flow_appendix"],
            input=payload,
            capture_output=True,
            text=True,
            env=env,
            check=True,
        )
        out = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(out["ok"])
        self.assertEqual(out["mimeType"], "application/x-tex; charset=utf-8")
        self.assertIn("ONLINE APPENDIX TABLE A1", base64.b64decode(out["contentBase64"]).decode("utf-8"))

        # Reject invalid flow & unknown op
        bad_flow = self._fixture_flow(with_merge=True)
        bad_flow["steps"][1]["merge"]["matched"] = 799
        res_bad = export_appendix_a1({"sampleFlow": bad_flow, "format": "md"})
        self.assertFalse(res_bad["ok"])
        self.assertEqual(res_bad["code"], "INVALID_SAMPLE_FLOW")

        res_bad_fmt = export_appendix_a1({"sampleFlow": self._fixture_flow(), "format": "pdf"})
        self.assertFalse(res_bad_fmt["ok"])
        self.assertEqual(res_bad_fmt["code"], "INVALID_ARGUMENT")

        proc_bad_op = subprocess.run(
            [sys.executable, "-P", "-m", "killstata_econometrics_engine.sample_flow_appendix"],
            input=json.dumps({"op": "evil_op", "params": {}}),
            capture_output=True,
            text=True,
            env=env,
            check=True,
        )
        self.assertFalse(json.loads(proc_bad_op.stdout.strip())["ok"])


if __name__ == "__main__":
    unittest.main()
