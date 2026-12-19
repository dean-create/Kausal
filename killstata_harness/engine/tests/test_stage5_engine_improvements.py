"""Stage 5 引擎根治回归与对抗单测（#1 SampleFlow/raw_rows、#4 did2s _hat、#5 确定性模式/FM/Bacon、#6 script_preflight）。"""
from __future__ import annotations

import base64
from copy import deepcopy
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest

import numpy as np
import pandas as pd
from openpyxl import Workbook

from killstata_econometrics_engine.credibility_checks import _sanity_from_doc
from killstata_econometrics_engine.dataprep import DataChecks
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.ledger import SampleFlow, check_sample_flow
from killstata_econometrics_engine.result_schema import is_deterministic_method, read_result_document, validate_result_record
from killstata_econometrics_engine.sample_flow_appendix import APPENDIX_FORMATS, export_appendix_a1
from killstata_econometrics_engine.save_result import save_result, save_structured_result
from killstata_econometrics_engine.script_preflight import preflight_script
from killstata_econometrics_engine.sdk_econometrics import fit_ols
from killstata_econometrics_engine.tables import read_table

ENGINE_SRC = str(Path(__file__).resolve().parents[1] / "src")


class TestStage5LazyImportHygiene(unittest.TestCase):
    def test_new_and_modified_modules_have_zero_heavy_top_level_imports(self) -> None:
        code = "\n".join([
            "import sys",
            "import killstata_econometrics_engine as eng",
            "from killstata_econometrics_engine import ledger, result_schema, sample_flow_appendix, save_result_helpers, script_preflight, script_preflight_sampling",
            "heavy = {'numpy', 'pandas', 'scipy', 'statsmodels', 'pyfixest', 'statspai', 'duckdb'}",
            "loaded = heavy & set(sys.modules)",
            "assert not loaded, f'Heavy top-level imports leaked: {loaded}'",
        ])
        env = {**os.environ, "PYTHONPATH": ENGINE_SRC}
        proc = subprocess.run([sys.executable, "-P", "-c", code], env=env, capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)


class TestStage5Item1SampleFlowAndRawRows(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        self.root = Path(self._td.name)
        self._old_cwd = os.getcwd()
        os.chdir(self.root)

    def tearDown(self) -> None:
        os.chdir(self._old_cwd)
        self._td.cleanup()

    def test_read_table_raw_rows_and_sample_flow_source_raw_rows(self) -> None:
        wb = Workbook()
        ws = wb.active
        ws.title = "Main"
        ws.append(["表题：说明行 1"])
        ws.append(["单位：万元"])
        ws.append(["id", "year", "y"])
        for i in range(6):
            ws.append([i + 1, 2020, float(i + 10)])
        ws.append(["", "", ""])  # 中间空行
        ws.append(["注：来源说明 1"])
        ws.append(["注：来源说明 2"])
        xlsx = self.root / "trimmed.xlsx"
        wb.save(xlsx)

        df = read_table(xlsx, sheet="Main", header_rows=3, name_row=3, footer_rows=2, cache=False, verbose=False)
        self.assertEqual(len(df), 6)
        self.assertEqual(df.attrs["read_receipt"]["raw_rows"], 12)

        flow = SampleFlow(df, "指标表")
        self.assertEqual(flow.source_raw_rows, 12)
        self.assertEqual(flow.as_dict()["sourceRawRows"], 12)
        self.assertEqual(flow.to_dict(), flow.as_dict())
        self.assertEqual(check_sample_flow(flow.as_dict()), [])

        # 未裁剪二进制 Parquet 表：raw_rows == rows
        pq_path = self.root / "plain.parquet"
        pd.DataFrame({"a": [1, 2, 3, 4]}).to_parquet(pq_path, index=False)
        df_pq = read_table(pq_path, cache=False, verbose=False)
        self.assertEqual(df_pq.attrs["read_receipt"]["raw_rows"], 4)
        self.assertEqual(SampleFlow(df_pq, "pq").to_dict()["sourceRawRows"], 4)

    def test_record_estimation_accepts_all_valid_sources_and_rejects_bad(self) -> None:
        import pyfixest as pf
        import statsmodels.api as sm

        # 含 1 个单期单例组（id=99 仅 2020 年），pyfixest 默认剔除单例
        rows = [{"id": i, "year": t, "x": float(i + t), "y": float(1 + 2 * i + t + (i % 3))} for i in range(1, 8) for t in (2020, 2021)]
        rows.append({"id": 99, "year": 2020, "x": 3.0, "y": 5.0})
        df = pd.DataFrame(rows)

        # 1) pyfixest Feols (._N = 14 < 15)
        pf_fit = pf.feols("y ~ x | id", data=df)
        f1 = SampleFlow(df, "面板")
        step_pf = f1.record_estimation(pf_fit)
        self.assertEqual(step_pf["kind"], "estimation")
        self.assertEqual((step_pf["before"], step_pf["after"], step_pf["dropped"]), (15, 14, 1))
        self.assertEqual(f1.rows, 14)
        self.assertEqual(check_sample_flow(f1.as_dict()), [])

        # 2) statsmodels OLS (.nobs is float 15.0, nobs == flow.rows still records audit step)
        sm_fit = sm.OLS(df["y"], sm.add_constant(df[["x"]])).fit()
        f2 = SampleFlow(df, "sm")
        step_sm = f2.record_estimation(sm_fit, reason="OLS 全样本估计")
        self.assertEqual((step_sm["before"], step_sm["after"], step_sm["dropped"]), (15, 15, 0))
        self.assertEqual(f2.rows, 15)

        # 3) EconometricResult & result dict
        sdk_res = fit_ols(df, "y", ["x"])
        f3 = SampleFlow(df, "sdk")
        f3.record_estimation(sdk_res)
        self.assertEqual(f3.rows, 15)

        f4 = SampleFlow(df, "dict")
        f4.record_estimation({"nobs": 12})
        self.assertEqual(f4.rows, 12)

        # 4) Reject invalid / bool / > self.rows
        f_bad = SampleFlow(df, "bad")
        bad_inputs = [
            None,
            True,
            False,
            10,
            {"nobs": True},
            {"nobs": 0},
            {"nobs": -5},
            {"nobs": 10.0},
            {"nobs": "10"},
            {"other": 10},
            SimpleNamespace(nobs=True),
            SimpleNamespace(nobs=0),
            SimpleNamespace(nobs=10.5),
            SimpleNamespace(nobs=float("nan")),
            SimpleNamespace(nobs=16),  # > self.rows (15)
            {"nobs": 16},  # > self.rows (15)
        ]
        for bad in bad_inputs:
            with self.subTest(bad=bad):
                with self.assertRaises(EngineError):
                    f_bad.record_estimation(bad)
        self.assertEqual(f_bad.steps, [])

    def test_merge_right_flow_and_note_metrics_and_appendix_rendering(self) -> None:
        left = pd.DataFrame({"id": [1, 2, 3, 4], "year": [2020] * 4, "trade": [0.0, 0.0, 5.0, 8.0]})
        right_raw = pd.DataFrame({"id": [1, 2, 3, 4, 999], "year": [2020] * 5, "x": [1.0, 2.0, 3.0, 4.0, None]})
        right_raw.attrs["read_receipt"] = {"raw_rows": 8}

        rf = SampleFlow(right_raw, "右表原始")
        right_clean = rf.keep(right_raw, right_raw["x"].notna(), "剔除右表表尾缺失行")

        checks = DataChecks()
        flow = SampleFlow(left, "左表")
        flow.source_raw_rows = 6
        merged = flow.merge(left, right_clean, ["id", "year"], right_name="右表", checks=checks, right_flow=rf)
        self.assertEqual(flow.steps[0]["merge"]["rightFlow"], {"startRows": 5, "finalRows": 4, "sourceRawRows": 8})

        # 两种 note 调用方式均支持 metrics
        merged = flow.note(merged, "保留零贸易观测（PPML）", metrics={"zero_trade": 2, "zero_share": 0.5, "note_tag": "ppml"})
        step_str = flow.note("时期覆盖", reason="核对面板期数", metrics={"periods": 1, "balanced": True})
        self.assertEqual(step_str["metrics"], {"periods": 1, "balanced": True})
        flow.record_estimation({"nobs": 3}, reason="吸收单例后有效样本")

        doc = flow.as_dict()
        self.assertEqual(check_sample_flow(doc), [])

        # 附录表 A1 渲染所有新增字段在 md/tex/docx 均不崩溃且确定性一致
        for fmt in APPENDIX_FORMATS:
            for preset in ("default", "ej_zh", "aer"):
                with self.subTest(fmt=fmt, preset=preset):
                    r1 = export_appendix_a1({"sampleFlow": doc, "format": fmt, "preset": preset})
                    r2 = export_appendix_a1({"sampleFlow": doc, "format": fmt, "preset": preset})
                    self.assertTrue(r1["ok"], r1)
                    self.assertEqual(r1["contentBase64"], r2["contentBase64"])
                    raw = base64.b64decode(r1["contentBase64"])
                    if fmt == "md":
                        txt = raw.decode("utf-8")
                        self.assertIn("zero_trade=2", txt)
                        self.assertIn("8→5→4", txt)
                        self.assertIn("6", txt)

        # 非法 right_flow（finalRows 与右表不符）原子拒收不污染 flow/checks
        before_steps = len(flow.steps)
        before_merges = len(checks.merges)
        with self.assertRaises(EngineError):
            flow.merge(merged, right_clean, ["id", "year"], checks=checks, right_flow={"startRows": 5, "finalRows": 5})
        self.assertEqual(len(flow.steps), before_steps)
        self.assertEqual(len(checks.merges), before_merges)

        # 非法 metrics 全部拒收（含原型链保留键）
        bad_metrics = [
            "not_a_dict",
            {"bad_nan": float("nan")},
            {"bad_inf": float("inf")},
            {"nested_dict": {"a": 1}},
            {"nested_list": [1, 2]},
            {"too_long": "x" * 121},
            {"ctrl": "a\nb"},
            {"": 1},
            {"__proto__": 1},
            {"constructor": "x"},
            {"prototype": True},
            {" __proto__ ": 1},
            {"obj": object()},
        ]
        for bm in bad_metrics:
            with self.subTest(bad_metrics=bm):
                with self.assertRaises(EngineError):
                    flow.note(merged, "坏指标", metrics=bm)  # type: ignore[arg-type]

        # check_sample_flow 捕获篡改
        for label, mutate in (
            ("bad_sourceRawRows_bool", lambda d: d.__setitem__("sourceRawRows", True)),
            ("bad_sourceRawRows_zero", lambda d: d.__setitem__("sourceRawRows", 0)),
            ("bad_metrics_nested", lambda d: d["steps"][1].__setitem__("metrics", {"a": {"b": 1}})),
            ("bad_metrics_nan", lambda d: d["steps"][1].__setitem__("metrics", {"a": float("nan")})),
            ("bad_metrics_proto", lambda d: d["steps"][1].__setitem__("metrics", {"__proto__": 1})),
            ("bad_metrics_constructor", lambda d: d["steps"][1].__setitem__("metrics", {"constructor": 1})),
            ("bad_metrics_prototype", lambda d: d["steps"][1].__setitem__("metrics", {"prototype": 1})),
            ("bad_rightFlow_mismatch", lambda d: d["steps"][0]["merge"].__setitem__("rightFlow", {"startRows": 5, "finalRows": 9})),
            ("bad_rightFlow_unknown_key", lambda d: d["steps"][0]["merge"].__setitem__("rightFlow", {"startRows": 5, "finalRows": 4, "extra": 1})),
            ("bad_estimation_after_gt_before", lambda d: (d["steps"][-1].update(before=4, after=5, dropped=-1), d.__setitem__("finalRows", 5))),
        ):
            with self.subTest(tamper=label):
                tampered = deepcopy(doc)
                mutate(tampered)
                self.assertNotEqual(check_sample_flow(tampered), [])


class TestStage5Item4Did2sHatStripping(unittest.TestCase):
    def test_pyfixest_did2s_auto_strips_hat_and_dependent_override_guard(self) -> None:
        import pyfixest as pf

        rng = np.random.default_rng(7)
        n, t = 30, 8
        df = pd.DataFrame({
            "unit_id": np.repeat(np.arange(n), t),
            "year": np.tile(np.arange(2010, 2010 + t), n),
        })
        g = np.where(np.arange(n) % 2 == 0, 2014, 0)
        df["treat"] = ((g[df["unit_id"]] > 0) & (df["year"] >= g[df["unit_id"]])).astype(int)
        df["dep_var"] = 1.5 * df["treat"] + 0.1 * df["unit_id"] + 0.2 * (df["year"] - 2010) + rng.normal(size=len(df))
        df["y_hat"] = df["dep_var"] + 0.3

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            m = pf.did2s(df, yname="dep_var", first_stage="~ 0 | unit_id + year", second_stage="~ i(treat)", treatment="treat", cluster="unit_id")
            rec = save_result(m, root / "did2s.json", data=df)
            self.assertEqual(validate_result_record(rec), 2)
            self.assertEqual(rec["dependent"], "dep_var")
            self.assertIn("dep_var_hat", rec["spec"])
            self.assertEqual(rec["method"], "did2s")

            # 原列名本身以 _hat 结尾时，只剥离一层二阶段后缀
            m_y_hat = pf.did2s(df, yname="y_hat", first_stage="~ 0 | unit_id + year", second_stage="~ i(treat)", treatment="treat", cluster="unit_id")
            rec_y_hat = save_result(m_y_hat, root / "did2s_yhat.json", data=df)
            self.assertEqual(rec_y_hat["dependent"], "y_hat")

            # 普通二阶段残差回归（dep_var_hat ~ treat）显式传入 dependent="dep_var" 时优先采用调用方 dependent
            df["dep_var_hat"] = df["dep_var"] - df.groupby("unit_id")["dep_var"].transform("mean")
            m_stage2 = pf.feols("dep_var_hat ~ treat", data=df)
            rec_s2 = save_result(m_stage2, root / "s2.json", data=df, dependent="dep_var")
            self.assertEqual(validate_result_record(rec_s2), 2)
            self.assertEqual(rec_s2["dependent"], "dep_var")
            self.assertEqual(rec_s2["evidence"]["/dependent"]["source"], "caller_declared")

            # 正常模型传入无关 dependent 不得静默覆盖真实因变量
            m_norm = pf.feols("dep_var ~ treat", data=df)
            rec_norm = save_result(m_norm, root / "norm.json", data=df, dependent="other_var")
            self.assertEqual(rec_norm["dependent"], "dep_var")


class TestStage5Item5DeterministicModeFamaMacBethBacon(unittest.TestCase):
    def test_deterministic_mode_accepts_indices_and_rejects_inferential_regressions(self) -> None:
        self.assertTrue(is_deterministic_method("EntropyWeightIndex", "entropy_weight"))
        self.assertTrue(is_deterministic_method("BaconDecompositionResult", "bacon_decomposition"))
        self.assertTrue(is_deterministic_method(None, "pca_index"))
        self.assertTrue(is_deterministic_method("DEA_SBM", "dea_sbm"))
        self.assertFalse(is_deterministic_method("OLS", "ols"))
        self.assertFalse(is_deterministic_method("Feols", "panel_fe"))
        self.assertFalse(is_deterministic_method("OLS", "entropy_weight"))

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            out_ok = root / "entropy.json"
            rec = save_structured_result(
                out_ok,
                terms=["w_env", "w_soc", "w_gov"],
                estimates=[0.42, 0.33, 0.25],
                std_errors=None,
                nobs=120,
                library="numpy",
                method="entropy_weight_index",
                model_class="EntropyWeightIndex",
                inference_mode="deterministic",
                panel={"entities": 30, "periods": 4},
            )
            self.assertEqual(rec["inference_mode"], "deterministic")
            self.assertEqual(rec["coefficients"]["std_error"], [None, None, None])
            self.assertEqual(rec["panel"], {"entities": 30, "periods": 4})
            self.assertEqual(read_result_document(out_ok).schema_version, 2)
            ok, issues = _sanity_from_doc(rec)
            self.assertTrue(ok, issues)

            # 对抗拒绝：常规统计估计与拼词伪装 inference_mode="deterministic" 必须被三层拒收
            spoofed_cases = (
                ("OLS", "ols"),
                ("Feols", "panel_fe"),
                (None, "iv_2sls"),
                ("OLS", "entropy_weight"),
                (None, "ols_deterministic"),
                (None, "feols_weight"),
                (None, "did2s_index"),
                (None, "my_regression_deterministic"),
                ("TWFEIndex", "twfe_index"),
                (None, "did_weight"),
                (None, "iv_index"),
                (None, "rdd_weight"),
                (None, "psm_index"),
                (None, "aipw_weight"),
                (None, "dml_index"),
                (None, "qreg_weight"),
                (None, "quantile_index"),
                (None, "cox_index"),
                (None, "custom_deterministic"),
                ("确定性模型", "自定义确定性"),
            )
            for bad_cls, bad_method in spoofed_cases:
                with self.subTest(bad_cls=bad_cls, bad_method=bad_method):
                    self.assertFalse(is_deterministic_method(bad_cls, bad_method))
                    with self.assertRaises(EngineError):
                        save_structured_result(
                            root / "bad_det.json",
                            terms=["x"],
                            estimates=[0.5],
                            std_errors=None,
                            nobs=100,
                            library="statsmodels",
                            method=bad_method,
                            model_class=bad_cls,
                            inference_mode="deterministic",
                        )
                    tampered = deepcopy(rec)
                    tampered["model_class"] = bad_cls or bad_method
                    tampered["method"] = bad_method
                    with self.assertRaises(EngineError):
                        validate_result_record(tampered)
                    ok_t, _ = _sanity_from_doc(tampered)
                    self.assertFalse(ok_t)

            # 常规 inferential 仍必须提供 std_error > 0 或合法非空 CI
            with self.assertRaises(EngineError):
                save_structured_result(
                    root / "bad_inf.json",
                    terms=["x"],
                    estimates=[0.5],
                    std_errors=None,
                    nobs=100,
                    library="statsmodels",
                    method="ols",
                    inference_mode="inferential",
                )
            tampered_inf = deepcopy(rec)
            tampered_inf["inference_mode"] = "inferential"
            with self.assertRaises(EngineError):
                validate_result_record(tampered_inf)

            # 非法 inference_mode 枚举拒收
            with self.assertRaises(EngineError):
                save_structured_result(
                    root / "bad_mode.json",
                    terms=["w"],
                    estimates=[0.5],
                    std_errors=None,
                    nobs=100,
                    library="numpy",
                    method="entropy_weight",
                    inference_mode="approx",  # type: ignore[arg-type]
                )

    def test_statspai_fama_macbeth_and_bacon_decomposition(self) -> None:
        import statspai as sp

        rng = np.random.default_rng(42)
        fm_rows = []
        for i in range(12):
            for t in range(1, 25):
                x1, x2 = rng.normal(), rng.normal()
                fm_rows.append({"asset": i, "month": t, "ret": 0.4 + 1.1 * x1 - 0.3 * x2 + rng.normal(scale=0.4), "x1": x1, "x2": x2})
        df_fm = pd.DataFrame(fm_rows)
        r_fm = sp.fama_macbeth("ret ~ x1 + x2", df_fm, time="month")

        b_rows = []
        for i in range(1, 31):
            g = 0 if i <= 10 else (2015 if i <= 20 else 2018)
            for t in range(2012, 2021):
                d = 1 if (g > 0 and t >= g) else 0
                b_rows.append({"id": i, "year": t, "y": 1.0 + 0.1 * i + 0.2 * (t - 2012) + 2.0 * d + rng.normal(scale=0.2), "treat": d})
        df_b = pd.DataFrame(b_rows)
        r_b = sp.bacon_decomposition(df_b, y="y", treat="treat", id="id", time="year")

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            fm_path = root / "fm.json"
            rec_fm = save_result(r_fm, fm_path, data=df_fm)
            self.assertEqual(validate_result_record(rec_fm), 2)
            self.assertEqual(rec_fm["panel"], {"entities": 12, "periods": 24})
            ks_by_key = {item["key"]: item for item in rec_fm["extra"]["key_stats"] if "key" in item}
            self.assertEqual(ks_by_key["n_periods"]["numeric"], 24)
            self.assertEqual(ks_by_key["n_entities"]["numeric"], 12)
            self.assertAlmostEqual(ks_by_key["avg_r2"]["numeric"], float(r_fm.model_info["avg_r2"]), places=12)
            ok_fm, iss_fm = _sanity_from_doc(rec_fm)
            self.assertTrue(ok_fm, iss_fm)

            b_path1 = root / "bacon1.json"
            b_path2 = root / "bacon2.json"
            rec_b1 = save_result(r_b, b_path1, data=df_b, dependent="y")
            save_result(r_b, b_path2, data=df_b, dependent="y")
            self.assertEqual(b_path1.read_bytes(), b_path2.read_bytes())
            self.assertEqual(validate_result_record(rec_b1), 2)
            self.assertEqual(rec_b1["inference_mode"], "deterministic")
            self.assertEqual(rec_b1["method"], "bacon_decomposition")
            self.assertEqual(rec_b1["panel"], {"entities": 30})
            names_b = rec_b1["coefficients"]["names"]
            self.assertNotIn("BaconDecompositionResult", names_b)
            self.assertEqual(names_b[0], "beta_twfe")
            self.assertIn("treated_vs_untreated_weight", names_b)
            self.assertIn("treated_vs_untreated_estimate", names_b)
            self.assertIn("later_vs_earlier_weight", names_b)
            self.assertIn("earlier_vs_later_weight", names_b)
            self.assertAlmostEqual(rec_b1["coefficients"]["estimate"][0], float(r_b.beta_twfe), places=12)
            self.assertIn("bacon_decomposition", rec_b1["extra"])
            ok_b, iss_b = _sanity_from_doc(rec_b1)
            self.assertTrue(ok_b, iss_b)


class TestStage5Item6ScriptPreflightSampling(unittest.TestCase):
    def test_small_table_full_copy_zero_truncation_and_no_false_subsample_hint(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs, outputs = root / "inputs", root / "outputs"
            inputs.mkdir()
            outputs.mkdir()
            # 600 行小表（<= 5000 行且 <= 1 MiB）直接全量进入预检
            lines = ["firm_id,year,y,treat"]
            for firm in range(1, 61):
                for yr in range(2011, 2021):
                    lines.append(f"{firm},{yr},{1.0 + 0.1 * firm},{1 if firm > 30 and yr >= 2016 else 0}")
            (inputs / "small_panel.csv").write_text("\n".join(lines) + "\n", encoding="utf-8")

            s_ok = outputs / "ok.py"
            s_ok.write_text(
                "import os, pandas as pd\n"
                "assert os.environ.get('KAUSAL_PREFLIGHT') == '1'\n"
                "df = pd.read_csv('../inputs/small_panel.csv')\n"
                "assert len(df) == 600, f'expected 600 full rows, got {len(df)}'\n",
                encoding="utf-8",
            )
            res = preflight_script(s_ok, outputs, inputs, sample_rows=200)
            self.assertTrue(res["ok"], res)

            # 小表真实运行时报错不应误报“子样本预检”提示
            s_err = outputs / "err.py"
            s_err.write_text("import pandas as pd\ndf = pd.read_csv('../inputs/small_panel.csv')\nraise ValueError('real bug')\n", encoding="utf-8")
            res_err = preflight_script(s_err, outputs, inputs, sample_rows=200)
            self.assertFalse(res_err["ok"])
            self.assertNotIn("子样本预检", (res_err["runtimeError"] or {}).get("hint", ""))

    def test_large_panel_grouped_stratified_sampling_and_subsample_error_hint(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs, outputs = root / "inputs", root / "outputs"
            inputs.mkdir()
            outputs.mkdir()
            # 6,000 行大面板（600 企业 × 10 年）：前 400 家全对照，后 200 家交错处理
            # 旧 head(200) 会全取前 20 家（0 个处理组），导致 DID 崩盘
            lines = ["firm_id,year,y,treat"]
            for firm in range(1, 601):
                g = 0 if firm <= 400 else (2015 if firm <= 500 else 2018)
                for yr in range(2011, 2021):
                    tr = 1 if (g > 0 and yr >= g) else 0
                    lines.append(f"{firm},{yr},{1.0 + 0.1 * firm + 2.0 * tr},{tr}")
            src_csv = inputs / "big_panel.csv"
            src_csv.write_text("\n".join(lines) + "\n", encoding="utf-8")
            before_sha = hashlib.sha256(src_csv.read_bytes()).hexdigest()

            s_check = outputs / "check_panel.py"
            s_check.write_text(
                "import os, pandas as pd\n"
                "assert os.environ.get('KAUSAL_PREFLIGHT') == '1'\n"
                "df = pd.read_csv('../inputs/big_panel.csv')\n"
                "assert len(df) <= 200 and len(df) >= 100, f'unexpected len {len(df)}'\n"
                "counts = df.groupby('firm_id').size()\n"
                "assert (counts == 10).all(), f'incomplete entity series: {counts.value_counts().to_dict()}'\n"
                "assert set(df['treat'].unique()) == {0, 1}, f'missing treated or control: {df[\"treat\"].unique()}'\n",
                encoding="utf-8",
            )
            res = preflight_script(s_check, outputs, inputs, sample_rows=200)
            self.assertTrue(res["ok"], res)
            self.assertEqual(hashlib.sha256(src_csv.read_bytes()).hexdigest(), before_sha)

            # 子样本模式下触发 runtimeError 必须附加中文子样本提醒
            s_fail = outputs / "fail_sub.py"
            s_fail.write_text("import pandas as pd\ndf = pd.read_csv('../inputs/big_panel.csv')\nraise RuntimeError('singular matrix')\n", encoding="utf-8")
            res_fail = preflight_script(s_fail, outputs, inputs, sample_rows=200)
            self.assertFalse(res_fail["ok"])
            hint = (res_fail["runtimeError"] or {}).get("hint", "")
            self.assertIn("当前为 200 行子样本预检", hint)
            self.assertIn("请勿为迎合子样本行数破坏全量脚本逻辑", hint)

    def test_large_cross_section_and_over_1mib_file_fallback_to_sampling(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs, outputs = root / "inputs", root / "outputs"
            inputs.mkdir()
            outputs.mkdir()
            # 6,000 行纯截面（无重复实体键）-> 回退确定性截断抽样
            lines = ["obs_id,y,x"] + [f"{i},{i * 0.5},{i % 13}" for i in range(6000)]
            (inputs / "cross_section.csv").write_text("\n".join(lines) + "\n", encoding="utf-8")
            s_cs = outputs / "cs.py"
            s_cs.write_text(
                "import pandas as pd\n"
                "df = pd.read_csv('../inputs/cross_section.csv')\n"
                "assert len(df) == 120, len(df)\n",
                encoding="utf-8",
            )
            res_cs = preflight_script(s_cs, outputs, inputs, sample_rows=120)
            self.assertTrue(res_cs["ok"], res_cs)

        # 行数 <= 5000 但文件体积 > 1 MiB -> 仍走抽样而非全量复制
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs, outputs = root / "inputs", root / "outputs"
            inputs.mkdir()
            outputs.mkdir()
            pad = "x" * 1024
            lines = ["obs_id,payload"] + [f"{i},{pad}" for i in range(1200)]
            big_file = inputs / "wide.csv"
            big_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
            self.assertGreater(big_file.stat().st_size, 1024 * 1024)
            s_w = outputs / "wide.py"
            s_w.write_text("import pandas as pd\ndf = pd.read_csv('../inputs/wide.csv')\nassert len(df) == 80, len(df)\n", encoding="utf-8")
            res_w = preflight_script(s_w, outputs, inputs, sample_rows=80)
            self.assertTrue(res_w["ok"], res_w)

    def test_large_single_sheet_xlsx_panel_preserves_leading_zeros_and_custom_sheet_name(self) -> None:
        import json as _json

        # 5,100 行单 sheet .xlsx（>5000 行触发面板抽样），sheet 名为 "PanelData"，stkcd 含前导零 "000001"
        n_firms, n_years = 510, 10
        df_big = pd.DataFrame({
            "stkcd": [f"{f:06d}" for f in range(1, n_firms + 1) for _ in range(n_years)],
            "year": [2011 + t for _ in range(n_firms) for t in range(n_years)],
            "y": [1.0 + 0.01 * i for i in range(n_firms * n_years)],
            "treat": [1 if (f > 300 and t >= 5) else 0 for f in range(1, n_firms + 1) for t in range(n_years)],
        })

        for case_name, meta_body in (
            ("explicit_sheet_and_textColumns", {"sheet": "PanelData", "headerRows": 1, "nameRow": 1, "namesMode": "row", "footerRows": 0, "textColumns": ["stkcd"]}),
            ("no_sheet_and_textColumnIndexes", {"headerRows": 1, "nameRow": 1, "namesMode": "row", "footerRows": 0, "textColumnIndexes": [0]}),
        ):
            with self.subTest(case=case_name), tempfile.TemporaryDirectory() as td:
                root = Path(td)
                inputs, outputs = root / "inputs", root / "outputs"
                (inputs / ".ks-meta").mkdir(parents=True)
                outputs.mkdir()

                xlsx_path = inputs / "big_panel.xlsx"
                df_big.to_excel(xlsx_path, sheet_name="PanelData", index=False)
                raw_bytes = xlsx_path.read_bytes()
                meta_doc = {**meta_body, "sha256": hashlib.sha256(raw_bytes).hexdigest(), "size": len(raw_bytes)}
                (inputs / ".ks-meta" / "big_panel.xlsx.read.json").write_text(_json.dumps(meta_doc), encoding="utf-8")

                script = outputs / "check_xlsx.py"
                script.write_text(
                    "import openpyxl\n"
                    "from killstata_econometrics_engine.tables import read_table\n"
                    "wb = openpyxl.load_workbook('../inputs/big_panel.xlsx', read_only=True)\n"
                    "sheets = list(wb.sheetnames)\n"
                    "wb.close()\n"
                    "assert sheets == ['PanelData'], f'sheet name overwritten: {sheets}'\n"
                    "df = read_table('../inputs/big_panel.xlsx', cache=False, verbose=False)\n"
                    "assert len(df) <= 200 and len(df) >= 100, len(df)\n"
                    "vals = [str(v) for v in df['stkcd'].tolist()]\n"
                    "assert all(len(v) == 6 and v.startswith('000') for v in vals), f'leading zeros lost: {vals[:5]}'\n"
                    "assert set(df['treat'].unique()) == {0, 1}\n",
                    encoding="utf-8",
                )
                res = preflight_script(script, outputs, inputs, sample_rows=200)
                self.assertTrue(res["ok"], res)


if __name__ == "__main__":
    unittest.main()
