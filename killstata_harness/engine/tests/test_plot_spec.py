"""kausal_plot_spec@1 构造、校验、离群断轴检测与四类顶刊图矢量 PDF 导出单测。"""
from __future__ import annotations

import base64
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from killstata_econometrics_engine.plot_export import export_plot_pdf
from killstata_econometrics_engine.plot_export_kinds import compute_outlier_break_domain
from killstata_econometrics_engine.plot_spec import (
    attach_plot_spec,
    build_event_study_spec,
    build_placebo_density_spec,
    build_rdd_binscatter_spec,
    build_scm_trajectory_spec,
    save_plot_spec,
    validate_plot_spec,
)


class TestPlotSpecAndExport(unittest.TestCase):
    def test_guard4_no_heavy_top_level_imports(self) -> None:
        code = (
            "import sys\n"
            "import killstata_econometrics_engine.plot_spec\n"
            "import killstata_econometrics_engine.plot_export_kinds\n"
            "heavy = {'numpy', 'pandas', 'scipy', 'matplotlib', 'statsmodels', 'pyfixest', 'statspai', 'duckdb'}\n"
            "loaded = sorted(heavy & set(sys.modules))\n"
            "assert not loaded, f'Unexpected heavy imports: {loaded}'\n"
        )
        proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr or proc.stdout)

    def test_build_event_study_spec_and_validation(self) -> None:
        spec = build_event_study_spec(
            [
                {"label": "t+1", "period": 1, "estimate": 0.14, "se": 0.03},
                {"label": "t-1\x00", "period": -1, "estimate": 0.0, "se": 0.0, "is_ref": True},
                {"label": "t-2", "period": -2, "estimate": -0.01, "se": 0.02},
            ],
            title="动态效应\n检验",
            x_label="相对期数",
            y_label="系数",
            note="95% CI",
        )
        self.assertEqual(spec["schema"], "kausal_plot_spec")
        self.assertEqual(spec["version"], 1)
        self.assertEqual(spec["kind"], "event_study")
        self.assertEqual([p["period"] for p in spec["points"]], [-2.0, -1.0, 1.0])
        self.assertEqual(spec["points"][1]["label"], "t-1")
        self.assertTrue(spec["points"][1]["isRef"])
        self.assertNotIn("\n", spec["title"])
        clean, err = validate_plot_spec(spec)
        self.assertIsNone(err)
        self.assertEqual(clean, spec)

        for bad in (
            [],
            [{"label": "a", "estimate": float("nan"), "se": 0.1}],
            [{"label": "a", "estimate": float("inf"), "se": 0.1}],
            [{"label": "a", "estimate": 0.1, "se": -0.01}],
            [{"label": "a", "estimate": True, "se": 0.1}],
            [{"label": "   ", "estimate": 0.1, "se": 0.1}],
        ):
            with self.assertRaises(ValueError):
                build_event_study_spec(bad)  # type: ignore[arg-type]

    def test_build_placebo_density_spec_kde_p_value_and_fallback(self) -> None:
        draws = [math.sin(i * 0.7) * 0.05 for i in range(600)]
        spec = build_placebo_density_spec(draws, actual_effect=0.18, bins=20, kde_points=60, title="安慰剂检验")
        self.assertEqual(spec["kind"], "placebo_density")
        self.assertEqual(len(spec["bins"]), 20)
        self.assertEqual(len(spec["kde"]), 60)
        self.assertLessEqual(len(spec["draws"]), 200)
        self.assertEqual(spec["pValue"], 0.0)
        area = sum(b["density"] * (b["x1"] - b["x0"]) for b in spec["bins"])
        self.assertAlmostEqual(area, 1.0, places=6)
        self.assertTrue(all(math.isfinite(k["x"]) and math.isfinite(k["y"]) and k["y"] >= 0.0 for k in spec["kde"]))

        # 纯标准库回退（模拟 numpy 导入失败）与常值零方差抽样均须安全成功
        with patch.dict(sys.modules, {"numpy": None}):
            fallback = build_placebo_density_spec(draws[:50], actual_effect=0.02, bins=10, kde_points=25)
            self.assertEqual(len(fallback["kde"]), 25)
            self.assertTrue(all(math.isfinite(k["y"]) and k["y"] >= 0.0 for k in fallback["kde"]))
        const_spec = build_placebo_density_spec([0.0] * 10, actual_effect=0.1, bins=8, kde_points=20)
        self.assertEqual(len(const_spec["bins"]), 8)

        for bad_draws in ([0.1, 0.2, 0.3, 0.4], [0.1, 0.2, float("nan"), 0.3, 0.4], [0.1, 0.2, True, 0.3, 0.4]):
            with self.assertRaises(ValueError):
                build_placebo_density_spec(bad_draws, 0.5)
        with self.assertRaises(ValueError):
            build_placebo_density_spec(draws[:10], 0.5, p_value=1.2)

    def test_build_rdd_binscatter_spec(self) -> None:
        rd_bins = [
            {"x": -0.8, "y": 1.1, "se": 0.08, "n": 40},
            {"x": -0.2, "y": 1.3, "se": 0.07, "n": 42},
            {"x": 0.2, "y": 2.1, "se": 0.09, "n": 38},
            {"x": 0.8, "y": 2.3, "se": 0.08, "n": 45},
        ]
        fit_l = [{"x": -1.0, "y": 1.0, "ci_low": 0.85, "ci_high": 1.15}, {"x": 0.0, "y": 1.35, "ci_low": 1.2, "ci_high": 1.5}]
        fit_r = [{"x": 0.0, "y": 2.05, "ciLow": 1.9, "ciHigh": 2.2}, {"x": 1.0, "y": 2.4, "ciLow": 2.2, "ciHigh": 2.6}]
        spec = build_rdd_binscatter_spec(rd_bins, cutoff=0.0, fit_left=fit_l, fit_right=fit_r, bandwidth=0.75, tau=0.70, tau_se=0.12)
        self.assertEqual(spec["kind"], "rdd_binscatter")
        self.assertEqual([b["side"] for b in spec["rdBins"]], ["left", "left", "right", "right"])
        self.assertIn("ciLow", spec["fitLeft"][0])
        self.assertEqual(spec["tau"], 0.70)
        clean, err = validate_plot_spec(spec)
        self.assertIsNone(err)
        self.assertEqual(clean["tauSe"], 0.12)

        with self.assertRaises(ValueError):
            build_rdd_binscatter_spec(rd_bins, bandwidth=-0.5)
        with self.assertRaises(ValueError):
            build_rdd_binscatter_spec(rd_bins, fit_left=[{"x": -1.0, "y": 1.0, "ciLow": 2.0, "ciHigh": 1.0}, {"x": 0.0, "y": 1.2}])

    def test_build_scm_trajectory_spec(self) -> None:
        spec = build_scm_trajectory_spec(
            periods=[2010, 2011, 2012, 2013, 2014],
            treated=[10.0, 11.0, 12.0, 15.0, 17.0],
            synthetic=[10.2, 10.8, 12.0, 13.0, 14.0],
            treat_period=2013,
            treated_label="试点省份",
            synthetic_label="合成对照组",
        )
        self.assertEqual(spec["kind"], "scm_trajectory")
        # pre gaps: -0.2, 0.2, 0.0 => rmspe = sqrt((0.04+0.04)/3)
        self.assertAlmostEqual(spec["preRmspe"], math.sqrt(0.08 / 3.0), places=10)
        # post gaps: 2.0, 3.0 => mean = 2.5
        self.assertAlmostEqual(spec["postGapMean"], 2.5, places=10)
        clean, err = validate_plot_spec(spec)
        self.assertIsNone(err)
        self.assertEqual(clean["treatedLabel"], "试点省份")

        with self.assertRaises(ValueError):
            build_scm_trajectory_spec([2010], [1.0], [1.0], 2010)
        with self.assertRaises(ValueError):
            build_scm_trajectory_spec([2010, 2011], [1.0, 2.0], [1.0], 2010)

    def test_validate_plot_spec_rejects_malformed(self) -> None:
        bad_cases = [
            "not-a-dict",
            {"schema": "other", "version": 1, "kind": "event_study", "points": []},
            {"schema": "kausal_plot_spec", "version": True, "kind": "event_study", "points": [{"label": "a", "estimate": 0.1, "se": 0.1}]},
            {"schema": "kausal_plot_spec", "version": 2, "kind": "event_study", "points": [{"label": "a", "estimate": 0.1, "se": 0.1}]},
            {"schema": "kausal_plot_spec", "version": 1, "kind": "unknown_kind"},
            {"schema": "kausal_plot_spec", "version": 1, "kind": "placebo_density", "actualEffect": 0.2},
            {"schema": "kausal_plot_spec", "version": 1, "kind": "rdd_binscatter", "cutoff": 0.0, "rdBins": [{"x": 0.1, "y": 1.0, "side": "middle"}]},
            {"schema": "kausal_plot_spec", "version": 1, "kind": "scm_trajectory", "periods": [1, 2], "treated": [1, float("nan")], "synthetic": [1, 2], "treatPeriod": 2},
        ]
        for case in bad_cases:
            clean, err = validate_plot_spec(case)
            self.assertIsNone(clean, msg=f"Should reject {case!r}")
            self.assertIsInstance(err, str)

    def test_attach_and_save_plot_spec_atomic_and_symlink_safe(self) -> None:
        spec = build_event_study_spec([{"label": "t0", "period": 0, "estimate": 0.2, "se": 0.05}])
        doc = {"schema_version": 2, "coefficients": {"names": [], "estimate": []}}
        attached = attach_plot_spec(doc, spec)
        self.assertEqual(attached["extra"]["plot_spec"]["kind"], "event_study")

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            spec_path = save_plot_spec(spec, root / "sub" / "plot_spec.json")
            self.assertTrue(spec_path.is_file())
            self.assertEqual(json.loads(spec_path.read_text(encoding="utf-8"))["kind"], "event_study")

            res_path = root / "res.json"
            res_path.write_text(json.dumps({"schema_version": 2, "coefficients": {"names": [], "estimate": []}}), encoding="utf-8")
            updated = attach_plot_spec(res_path, spec)
            self.assertEqual(updated["extra"]["plot_spec"]["kind"], "event_study")
            on_disk = json.loads(res_path.read_text(encoding="utf-8"))
            self.assertEqual(on_disk["extra"]["plot_spec"]["kind"], "event_study")

            sym = root / "sym.json"
            sym.symlink_to(res_path)
            with self.assertRaises(ValueError):
                attach_plot_spec(sym, spec)
            with self.assertRaises(ValueError):
                save_plot_spec(spec, sym)

    def test_outlier_break_domain_detection(self) -> None:
        normal = [
            {"label": "t-3", "period": -3, "estimate": 0.01, "se": 0.02},
            {"label": "t-2", "period": -2, "estimate": -0.02, "se": 0.02},
            {"label": "t-1", "period": -1, "estimate": 0.0, "se": 0.0, "isRef": True},
            {"label": "t0", "period": 0, "estimate": 0.08, "se": 0.025},
            {"label": "t+1", "period": 1, "estimate": 0.12, "se": 0.03},
        ]
        res_norm = compute_outlier_break_domain(normal, 1.96, "dashed", 0.0)
        self.assertFalse(res_norm["hasOutliers"])

        with_outliers = [
            *normal,
            {"label": "t+2", "period": 2, "estimate": 4.20, "se": 0.05},
            {"label": "t+3", "period": 3, "estimate": -3.80, "se": 0.05},
        ]
        res_out = compute_outlier_break_domain(with_outliers, 1.96, "dashed", 0.0)
        self.assertTrue(res_out["hasOutliers"])
        self.assertTrue(res_out["hasTopBreak"])
        self.assertTrue(res_out["hasBottomBreak"])
        self.assertEqual(res_out["pointStates"][5]["pointClip"], "up")
        self.assertEqual(res_out["pointStates"][6]["pointClip"], "down")
        self.assertLess(res_out["displayMax"], 1.0)
        self.assertGreater(res_out["displayMin"], -1.0)

        # 极宽置信区间（点估计正常但 SE 极大）
        wide_ci = [*normal, {"label": "t+2", "period": 2, "estimate": 0.05, "se": 2.5}]
        res_wide = compute_outlier_break_domain(wide_ci, 1.96, "dashed", 0.0)
        self.assertTrue(res_wide["hasOutliers"])
        self.assertIsNone(res_wide["pointStates"][5]["pointClip"])
        self.assertTrue(res_wide["pointStates"][5]["ciClipHigh"])
        self.assertTrue(res_wide["pointStates"][5]["ciClipLow"])

    def test_export_plot_pdf_all_four_kinds_and_outlier_arrows(self) -> None:
        es_spec = build_event_study_spec(
            [
                {"label": "t-3", "period": -3, "estimate": 0.01, "se": 0.02},
                {"label": "t-2", "period": -2, "estimate": -0.01, "se": 0.02},
                {"label": "t-1", "period": -1, "estimate": 0.0, "se": 0.0, "isRef": True},
                {"label": "t0", "period": 0, "estimate": 0.10, "se": 0.03},
                {"label": "t+1", "period": 1, "estimate": 4.20, "se": 0.05},
                {"label": "t+2", "period": 2, "estimate": -3.80, "se": 0.05},
                {"label": "t+3", "period": 3, "estimate": 0.08, "se": 3.0},
            ],
            title="含离群点事件研究",
        )
        pl_spec = build_placebo_density_spec([math.cos(i) * 0.04 for i in range(250)], actual_effect=0.15, title="安慰剂分布")
        rdd_spec = build_rdd_binscatter_spec(
            [
                {"x": -0.8, "y": 1.0, "se": 0.05},
                {"x": -0.3, "y": 1.2, "se": 0.05},
                {"x": 0.3, "y": 2.0, "se": 0.06},
                {"x": 0.8, "y": 2.2, "se": 0.06},
            ],
            cutoff=0.0,
            fit_left=[{"x": -1.0, "y": 0.9, "ciLow": 0.8, "ciHigh": 1.0}, {"x": 0.0, "y": 1.3, "ciLow": 1.2, "ciHigh": 1.4}],
            fit_right=[{"x": 0.0, "y": 1.9, "ciLow": 1.8, "ciHigh": 2.0}, {"x": 1.0, "y": 2.3, "ciLow": 2.2, "ciHigh": 2.4}],
            bandwidth=0.6,
            tau=0.6,
            tau_se=0.1,
            title="断点回归",
        )
        scm_spec = build_scm_trajectory_spec(
            [2010, 2011, 2012, 2013, 2014],
            [10.0, 10.8, 11.5, 13.8, 15.2],
            [10.1, 10.7, 11.4, 12.1, 12.7],
            treat_period=2013,
            title="合成控制对比",
        )

        for spec, clip in ((es_spec, True), (es_spec, False), (pl_spec, True), (rdd_spec, True), (scm_spec, True)):
            out = export_plot_pdf({"plotSpec": spec, "clipOutliers": clip, "style": {"palette": "economic_research"}})
            self.assertTrue(out["ok"], msg=f"PDF export failed for {spec['kind']}: {out}")
            raw = base64.b64decode(out["pdfBase64"])
            self.assertTrue(raw.startswith(b"%PDF-"))
            self.assertGreater(len(raw), 500)

        bad_clip = export_plot_pdf({"plotSpec": pl_spec, "clipOutliers": "yes"})  # type: ignore[dict-item]
        self.assertFalse(bad_clip["ok"])
        self.assertEqual(bad_clip["code"], "INVALID_PLOT_INPUT")

        bad_spec = export_plot_pdf({"plotSpec": {"schema": "kausal_plot_spec", "version": 1, "kind": "placebo_density"}})
        self.assertFalse(bad_spec["ok"])
        self.assertEqual(bad_spec["code"], "INVALID_PLOT_INPUT")

    def test_save_structured_result_auto_attaches_event_study_plot_spec(self) -> None:
        from killstata_econometrics_engine.save_result import save_structured_result

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            es_path = root / "cs_dynamic_att.json"
            names = ["ATT", *[f"event_{k:+d}" if k >= 0 else f"event_{k}" for k in range(-9, 10)]]
            rec = save_structured_result(
                es_path,
                library="statspai",
                method="staggered_did",
                dependent="y",
                terms=names,
                estimates=[0.05 + i * 0.01 for i in range(len(names))],
                std_errors=[0.02 for _ in names],
                nobs=4709,
                label="CS 动态 ATT",
            )
            on_disk = json.loads(es_path.read_text(encoding="utf-8"))
            self.assertIn("extra", rec)
            self.assertEqual(on_disk["extra"]["plot_spec"]["kind"], "event_study")
            self.assertEqual([p["period"] for p in on_disk["extra"]["plot_spec"]["points"]], list(range(-9, 10)))

            # 普通回归不自动附加 plot_spec
            ols_path = root / "ols.json"
            save_structured_result(
                ols_path,
                library="statsmodels",
                method="ols",
                dependent="y",
                terms=["did", "size"],
                estimates=[0.12, 0.03],
                std_errors=[0.02, 0.01],
                nobs=100,
                label="普通 OLS",
            )
            ols_disk = json.loads(ols_path.read_text(encoding="utf-8"))
            self.assertNotIn("plot_spec", ols_disk.get("extra") or {})

            # 两位数事件期（event_10..12, rel_11, evt_10, es_10）不吞位，且超大整数/控制字符不崩溃
            from killstata_econometrics_engine.plot_spec_infer import maybe_attach_event_study_plot_spec, parse_event_period

            self.assertIsNone(parse_event_period("t_" + ("9" * 5000)))
            wide_path = root / "wide_es.json"
            wide_names = ["event_-12", "event_-10", "event_10", "event_12", "rel_11", "evt_10", "es_10", "t_" + ("9" * 500)]
            save_structured_result(
                wide_path,
                library="pyfixest",
                method="event_study",
                dependent="y",
                terms=wide_names,
                estimates=[0.01 * i for i in range(len(wide_names))],
                std_errors=[0.02 for _ in wide_names],
                nobs=200,
                label="两位数事件期",
            )
            wide_disk = json.loads(wide_path.read_text(encoding="utf-8"))
            self.assertEqual(
                [p["period"] for p in wide_disk["extra"]["plot_spec"]["points"]],
                [-12, -10, 10, 10, 10, 11, 12],
            )
            raw_ctrl_rec = {
                "label": "\x07\n事件图",
                "coefficients": {
                    "names": ["event_-2", ("\x07" * 80) + "event_1", "t_" + ("9" * 5000)],
                    "estimate": [0.01, 0.05, 0.02],
                    "std_error": [0.01, 0.01, 0.01],
                },
            }
            maybe_attach_event_study_plot_spec(raw_ctrl_rec)
            self.assertEqual([p["period"] for p in raw_ctrl_rec["extra"]["plot_spec"]["points"]], [-2, 1])


if __name__ == "__main__":
    unittest.main()
