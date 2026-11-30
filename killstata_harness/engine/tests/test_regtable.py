"""仅用严格读取的冻结/合成JSON检验论文表，不拟合模型。"""
import csv
import builtins
import hashlib
import importlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.result_schema import read_result_document
from test_result_schema import legacy, v2


class RegressionTableTests(unittest.TestCase):
    def setUp(self):
        name = "killstata_econometrics_engine.regtable"
        self.assertIsNotNone(importlib.util.find_spec(name), "缺少论文表核心regtable模块")
        self.api = importlib.import_module(name)
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.files = []

    def model(self, record=None, *, id="m1", label="Model 1", role="main"):
        path = Path(self.folder.name) / f"{len(self.files)}.json"
        path.write_text(json.dumps(record if record is not None else v2(), ensure_ascii=False), encoding="utf-8")
        self.files.append((path, path.read_bytes()))
        document = read_result_document(path)
        self.assertEqual(document.content_sha256, hashlib.sha256(path.read_bytes()).hexdigest())
        return {"id": id, "label": label, "role": role, "raw": path.read_bytes()}

    def row(self, table, name, kind="statistic"):
        return next(row for row in table["rows"] if row["name"] == name and row["kind"] == kind)

    def test_name_alignment_reordered_models_missing_terms_and_exact_sources(self):
        first = self.model()
        second = legacy()
        second["coefficients"].update(names=["z", "w", "x"], estimate=[30, 40, -10],
            std_error=[3, 4, 1], p=[.2, .3, .4], t=[10, 10, -10], ci_low=[24, 32, -12], ci_high=[36, 48, -8])
        table = self.api.build_regression_table([first, self.model(second, id="m2", role="robustness")])
        self.assertEqual((table["schema"], table["version"]), ("killstata_regression_table", 1))
        estimates = [row for row in table["rows"] if row["kind"] == "estimate"]
        self.assertEqual([row["name"] for row in estimates], ["x", "z", "w"])
        self.assertEqual([c["value"] for c in estimates[0]["cells"]], [2.5, -10])
        self.assertEqual(estimates[0]["cells"][1]["sources"], [
            {"result_id": "m2", "content_sha256": table["models"][1]["content_sha256"], "pointer": p}
            for p in ("/coefficients/names/2", "/coefficients/estimate/2", "/coefficients/p/2")])
        absent = estimates[2]["cells"][0]
        self.assertEqual((absent["state"], absent["value"], absent["display"]), ("absent", None, "—"))
        self.assertEqual(absent["sources"][0]["pointer"], "/coefficients/names")
        self.assertFalse(table["models"][0]["provenance_verified"])
        self.assertEqual(table["models"][1]["role"], "robustness")

    def test_unknown_p_no_stars_and_strict_star_thresholds(self):
        record = legacy()
        ps = [.009, .01, .049, .05, .099, .1, None]
        record["coefficients"] = {"names": [f"x{i}" for i in range(len(ps))],
            "estimate": [1] * len(ps), "p": ps}
        table = self.api.build_regression_table([self.model(record)])
        cells = [r["cells"][0] for r in table["rows"] if r["kind"] == "estimate"]
        self.assertEqual([c["display"] for c in cells], ["1.000***", "1.000**", "1.000**", "1.000*", "1.000*", "1.000", "1.000"])
        without = self.api.build_regression_table([self.model(record)], stars=False)
        self.assertTrue(all(r["cells"][0]["display"] == "1.000" for r in without["rows"] if r["kind"] == "estimate"))

    def test_unknown_estimates_uncertainty_and_ci_do_not_infer_missing_values(self):
        record = v2(); record["coefficients"]["estimate"][0] = None
        record["coefficients"]["std_error"][1] = None
        record["coefficients"]["ci_low"][1] = None
        model = self.model(record)
        se = self.api.build_regression_table([model])
        self.assertEqual(self.row(se, "x", "estimate")["cells"][0]["state"], "unknown")
        self.assertEqual(self.row(se, "z", "uncertainty")["cells"][0]["display"], "?")
        ci = self.api.build_regression_table([model], uncertainty="ci")
        self.assertEqual(self.row(ci, "x", "uncertainty")["cells"][0]["display"], "[2.300, 2.700]")
        partial = self.row(ci, "z", "uncertainty")["cells"][0]
        self.assertEqual((partial["state"], partial["value"], partial["display"]), ("unknown", [None, 1.4], "[?, 1.400]"))
        self.assertEqual([s["pointer"] for s in partial["sources"]], ["/coefficients/names/1", "/coefficients/ci_low/1", "/coefficients/ci_high/1", "/evidence/"])

    def test_statistics_distinguish_physical_rows_nobs_inference_and_r2(self):
        record = v2(); record["sample"].update(used_rows=3, mask=[True, True, True, False])
        record["fixed_effects"] = ["firm", "time"]
        record["clusters"] = {"variables": ["firm", "time"], "counts": {"firm": 3, "time": None}, "note": None}
        record["inference"].update(distribution="normal", df=None, ci_level=.95, small_sample={"adjust": False})
        record["r2_within"] = .7
        table = self.api.build_regression_table([self.model(record)])
        self.assertEqual(self.row(table, "nobs")["cells"][0]["display"], "4")
        self.assertEqual(self.row(table, "used_rows")["cells"][0]["display"], "3")
        self.assertEqual(self.row(table, "fixed_effects")["cells"][0]["value"], ["firm", "time"])
        cluster = self.row(table, "clusters")["cells"][0]
        self.assertIn("firm: 3", cluster["display"]); self.assertIn("time: ?", cluster["display"])
        self.assertIn("/clusters/counts/time", [s["pointer"] for s in cluster["sources"]])
        self.assertEqual(self.row(table, "df")["cells"][0]["state"], "not_applicable")
        self.assertEqual(self.row(table, "r2")["cells"][0]["value"], .9)
        self.assertEqual(self.row(table, "r2_within")["cells"][0]["value"], .7)
        self.assertEqual(self.row(table, "small_sample")["cells"][0]["value"], {"adjust": False})

    def test_normal_df_requires_known_distribution_evidence(self):
        for source, expected in (("unknown", ("unknown", "?")), ("library_extracted", ("not_applicable", "n/a"))):
            with self.subTest(source=source):
                record = v2(); record["inference"].update(distribution="normal", df=None)
                record["evidence"]["/inference/distribution"] = {"source": source, "reason": "distribution evidence"}
                table = self.api.build_regression_table([self.model(record)])
                cell = self.row(table, "df")["cells"][0]
                self.assertEqual((cell["state"], cell["display"]), expected)
                self.assertIsNone(cell["value"])

    def test_explicit_unknown_evidence_does_not_claim_no_fe_or_known_cluster_names(self):
        record = v2()
        record["clusters"] = {"variables": ["(groups)"], "counts": {"(groups)": 3}, "note": None}
        record["evidence"].update({
            "/fixed_effects": {"source": "unknown", "reason": "OLS does not retain FE roles"},
            "/clusters": {"source": "unknown", "reason": "original names unknown"},
            "/clusters/variables": {"source": "unknown", "reason": "anonymous dimension"},
            "/clusters/counts/(groups)": {"source": "library_extracted", "reason": None},
            "/coefficients/p": {"source": "unknown", "reason": "unavailable inference"},
            "/coefficients/std_error": {"source": "unknown", "reason": "unavailable inference"}})
        table = self.api.build_regression_table([self.model(record)])
        fe = self.row(table, "fixed_effects")["cells"][0]
        self.assertEqual((fe["state"], fe["value"], fe["display"]), ("unknown", [], "?"))
        cluster = self.row(table, "clusters")["cells"][0]
        self.assertEqual(cluster["state"], "unknown")
        self.assertEqual(cluster["display"], "? [(groups)]: 3")
        self.assertIn("/evidence/~1clusters~1variables", [s["pointer"] for s in cluster["sources"]])
        se = self.row(table, "x", "uncertainty")["cells"][0]
        self.assertEqual((se["state"], se["value"], se["display"]), ("unknown", .1, "?"))
        self.assertEqual(self.row(table, "x", "estimate")["cells"][0]["display"], "2.500")

    def test_all_source_pointers_resolve_to_actual_reader_bytes_and_escape_keys(self):
        record = v2(); record["clusters"] = {"variables": ["a/b~c"], "counts": {"a/b~c": 3}, "note": None}
        model = self.model(record)
        table = self.api.build_regression_table([model])
        pointers = []
        for row in table["rows"]:
            for cell in row["cells"]:
                self.assertTrue(cell["sources"])
                for source in cell["sources"]:
                    self.assertEqual(source["result_id"], "m1")
                    self.assertEqual(source["content_sha256"], hashlib.sha256(self.files[0][1]).hexdigest())
                    current = record
                    for token in source["pointer"].split("/")[1:]:
                        token = token.replace("~1", "/").replace("~0", "~")
                        current = current[int(token)] if isinstance(current, list) else current[token]
                    pointers.append(source["pointer"])
        self.assertIn("/clusters/counts/a~1b~0c", pointers)

    def test_legacy_missing_fields_stay_unknown_and_unsafe_alignment_is_rejected(self):
        minimal = {"schema_version": 1, "coefficients": {"names": ["x"], "estimate": [1]}}
        table = self.api.build_regression_table([self.model(minimal)])
        self.assertTrue(table["models"][0]["legacy"])
        cell = self.row(table, "df")["cells"][0]
        self.assertEqual((cell["state"], cell["display"]), ("unknown", "?"))
        self.assertEqual(cell["sources"][0]["pointer"], "")
        for names, estimates in ((["x", "x"], [1, 2]), ([""], [1]), ([" "], [1]), (["x", "z"], [1]), ([], [])):
            with self.subTest(names=names, estimates=estimates):
                bad = {"schema_version": 1, "coefficients": {"names": names, "estimate": estimates}}
                with self.assertRaises(EngineError):
                    self.api.build_regression_table([self.model(bad)])
        record = legacy(); record["coefficients"]["p"] = [.1]
        with self.assertRaises(EngineError):
            self.api.build_regression_table([self.model(record)])

    def test_md_tex_escaping_and_csv_text_formula_protection_preserve_negative_numbers(self):
        record = legacy(); record["coefficients"]["names"] = ["=SUM(1,2)|<b>\nx", " +cmd"]
        record["coefficients"]["estimate"] = [-2.5, 1]
        model = self.model(record, label="@model&%_#${}~^\\\nnext")
        table = self.api.build_regression_table([model], stars=False)
        md = self.api.render_regression_table(table, "md")
        self.assertIn("\\|&lt;b&gt;<br>x", md)
        tex = self.api.render_regression_table(table, "tex")
        for escaped in (r"\&", r"\%", r"\_", r"\#", r"\$", r"\{", r"\}", r"\textasciitilde{}", r"\textasciicircum{}", r"\textbackslash{}"):
            self.assertIn(escaped, tex)
        rows = list(csv.reader(io.StringIO(self.api.render_regression_table(table, "csv"))))
        self.assertTrue(rows[0][1].startswith("'@model"))
        self.assertTrue(rows[1][0].startswith("'=SUM"))
        self.assertEqual(rows[1][1], "-2.500")
        self.assertTrue(any(r[0].startswith("' +cmd") for r in rows))
        self.assertIn("apostrophe", table["notes"]["csv_text_protection"])

    def test_csv_negative_starred_text_is_protected_but_plain_number_stays_numeric(self):
        record = v2(); record["coefficients"]["estimate"][0] = -2.5; record["coefficients"]["p"][0] = .001
        model = self.model(record)
        for stars, expected in ((True, "'-2.500***"), (False, "-2.500")):
            with self.subTest(stars=stars):
                table = self.api.build_regression_table([model], stars=stars)
                rows = list(csv.reader(io.StringIO(self.api.render_regression_table(table, "csv"))))
                self.assertEqual(rows[1][1], expected)

    def test_deterministic_pure_exports_layout_changes_leave_result_bytes_unchanged(self):
        model = self.model(); before = model["raw"]
        original_import = builtins.__import__
        scientific = {"numpy", "pandas", "scipy", "statsmodels", "linearmodels", "pyfixest", "matplotlib"}
        def pure_import(name, *args, **kwargs):
            if name.split(".", 1)[0] in scientific:
                raise AssertionError("table core imported a scientific library")
            return original_import(name, *args, **kwargs)
        # 核对本次核心操作，不把其他Office测试已导入numpy误报为核心的行为。
        with patch("builtins.__import__", side_effect=pure_import):
            with self.assertRaises(AssertionError):
                builtins.__import__("numpy")
            self.api = importlib.reload(self.api)
            with patch("builtins.open", side_effect=AssertionError("table core performed IO")):
                first = self.api.build_regression_table([model])
                self.assertEqual(first, self.api.build_regression_table([model]))
                for format in ("md", "csv", "tex"):
                    self.assertEqual(self.api.render_regression_table(first, format), self.api.render_regression_table(first, format))
                changed = self.api.build_regression_table([model], precision=5, uncertainty="ci", stars=False)
        self.assertNotEqual(self.api.render_regression_table(first, "md"), self.api.render_regression_table(changed, "md"))
        self.assertEqual(first["models"][0]["content_sha256"], changed["models"][0]["content_sha256"])
        self.assertEqual(model["raw"], before)
        for path, raw in self.files:
            self.assertEqual(path.read_bytes(), raw)

    def test_invalid_options_models_documents_and_formats_are_really_rejected(self):
        model = self.model()
        for kwargs in ({"precision": True}, {"precision": -1}, {"precision": 13}, {"precision": 1.2}, {"uncertainty": "variance"}, {"stars": "yes"}):
            with self.subTest(kwargs=kwargs), self.assertRaises(EngineError):
                self.api.build_regression_table([model], **kwargs)
        for models in ([], None, {}, [model, model], [{**model, "role": "primary"}], [{**model, "id": ""}], [{**model, "label": ""}], [{**model, "raw": json.loads(model["raw"])}], [{**model, "raw": bytearray(model["raw"])}], [{**model, "document": read_result_document(self.files[0][0])}], [{**model, "sourceHash": "a" * 64}]):
            with self.subTest(models=models), self.assertRaises(EngineError):
                self.api.build_regression_table(models)
        for format in ("xlsx", "", None, []):
            with self.subTest(format=format), self.assertRaises(EngineError):
                self.api.render_regression_table(self.api.build_regression_table([model]), format)
        with self.assertRaises(EngineError):
            self.api.render_regression_table({}, "md")

    def test_managed_term_label_unquotes_cleanly_and_statistics_display_academic_format(self):
        record = v2()
        record["coefficients"]["names"] = ['"did"', '"绿色信贷"']
        record["vcov"]["names"] = ['"did"', '"绿色信贷"']
        record["evidence"]["/coefficients/names"] = {"source": "managed_execution", "reason": "managed"}
        record["fixed_effects"] = ["地区", "year"]
        record["inference"].update(
            distribution="t",
            df=276.0,
            ci_level=0.95,
            small_sample={"ssc": [[1.068]], "df_k": 21, "effective_G": [277, 277, 277]},
            library_config={
                "method": "feols",
                "is_iv": False,
                "has_weights": False,
                "vcov_type": "CRV",
                "vcov_detail": "CRV1",
                "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"},
            },
        )
        table = self.api.build_regression_table([self.model(record)])
        # 保留 13 个统计行且原始 name / value / sources 不变
        stat_rows = [r for r in table["rows"] if r["kind"] == "statistic"]
        self.assertEqual(len(stat_rows), 13)
        did_row = self.row(table, '"did"', "estimate")
        self.assertEqual(did_row["name"], '"did"')
        self.assertEqual(did_row["label"], "did")
        cn_row = self.row(table, '"绿色信贷"', "estimate")
        self.assertEqual(cn_row["name"], '"绿色信贷"')
        self.assertEqual(cn_row["label"], "绿色信贷")
        self.assertEqual(self.row(table, "fixed_effects")["cells"][0]["value"], ["地区", "year"])
        self.assertEqual(self.row(table, "fixed_effects")["cells"][0]["display"], "地区, year")
        self.assertEqual(self.row(table, "ci_level")["cells"][0]["value"], 0.95)
        self.assertEqual(self.row(table, "ci_level")["cells"][0]["display"], "95%")
        self.assertEqual(self.row(table, "small_sample")["cells"][0]["display"], "df_k=21, G=277")
        self.assertEqual(self.row(table, "library_config")["cells"][0]["display"], "feols (CRV1, k_fixef=nonnested)")

        # 非受管模型的带引号名称保持原样，adjust=False 同样可读
        plain = v2()
        plain["coefficients"]["names"] = ['"quoted_user_term"', "z"]
        plain["vcov"]["names"] = ['"quoted_user_term"', "z"]
        plain["inference"]["small_sample"] = {"adjust": False}
        plain_table = self.api.build_regression_table([self.model(plain)])
        self.assertEqual(self.row(plain_table, '"quoted_user_term"', "estimate")["label"], '"quoted_user_term"')
        self.assertEqual(self.row(plain_table, "small_sample")["cells"][0]["display"], "adjust=False")


if __name__ == "__main__":
    unittest.main()
