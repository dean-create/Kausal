"""Stage 4 引擎通用改进回归测试（R2 / R3 / R4）。"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
import pandas as pd
from openpyxl import Workbook

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.regtable import build_regression_table
from killstata_econometrics_engine.result_schema import read_result_document, validate_result_record
from killstata_econometrics_engine.save_result import save_result, save_structured_result
from killstata_econometrics_engine.sdk_econometrics import fit_iv_2sls, fit_panel
from killstata_econometrics_engine.sdk_types import EconometricResult, _compute_hausman_test
from killstata_econometrics_engine.tables import read_table


def _engine_src_env() -> dict[str, str]:
    env = dict(os.environ)
    src = str(Path(__file__).resolve().parents[1] / "src")
    env["PYTHONPATH"] = f"{src}{os.pathsep}{env['PYTHONPATH']}" if env.get("PYTHONPATH") else src
    return env


class TestR4InitExportsAndSaveResultShadowing(unittest.TestCase):
    def test_init_lazy_exports_and_zero_heavy_imports(self) -> None:
        code = "\n".join([
            "import sys",
            "import killstata_econometrics_engine as eng",
            "heavy = {'numpy', 'pandas', 'scipy', 'statsmodels', 'pyfixest', 'statspai', 'duckdb'}",
            "assert not (heavy & set(sys.modules)), f'eager heavy: {heavy & set(sys.modules)}'",
            "from killstata_econometrics_engine import SampleFlow, read_table, DataChecks, checked_merge, record_decision",
            "assert all(obj is not None for obj in (SampleFlow, read_table, DataChecks, checked_merge, record_decision))",
            "assert not (heavy & set(sys.modules)), f'heavy after lazy import: {heavy & set(sys.modules)}'",
            "for name in ('SampleFlow', 'read_table', 'DataChecks', 'checked_merge', 'record_decision'):",
            "    assert name in eng.__all__, f'missing from __all__: {name}'",
        ])
        proc = subprocess.run([sys.executable, "-c", code], env=_engine_src_env(), capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)

    def test_save_result_callable_across_all_import_orders(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            out_a = Path(td) / "a.json"
            out_b = Path(td) / "b.json"
            out_c = Path(td) / "c.json"
            out_d = Path(td) / "d.json"
            # 1) 直接导入 save_result
            code_a = "\n".join([
                "import pandas as pd",
                "from killstata_econometrics_engine import save_result, fit_ols",
                "df = pd.DataFrame({'y': [1.0, 2.9, 5.1, 7.0, 9.2, 11.1], 'x': [0.0, 1.0, 2.0, 3.0, 4.0, 5.0]})",
                "res = fit_ols(df, 'y', ['x'])",
                f"rec = save_result(res, {str(out_a)!r}, data=df, label='a')",
                "assert rec['nobs'] == 6",
            ])
            # 2) 先导其他 _RESEARCH_EXPORTS 再导 save_result（曾触发模块遮蔽）
            code_b = "\n".join([
                "import pandas as pd",
                "from killstata_econometrics_engine import SampleFlow, fit_ols, save_result",
                "df = pd.DataFrame({'y': [1.0, 2.9, 5.1, 7.0, 9.2, 11.1], 'x': [0.0, 1.0, 2.0, 3.0, 4.0, 5.0]})",
                "res = fit_ols(df, 'y', ['x'])",
                "assert callable(save_result)",
                f"rec = save_result(res, {str(out_b)!r}, data=df, label='b')",
                "assert rec['nobs'] == 6",
            ])
            # 3) 先导子模块 save_result，再从包顶层导入 save_result
            code_c = "\n".join([
                "import inspect, pandas as pd",
                "from killstata_econometrics_engine.save_result import save_result as fn_sub",
                "from killstata_econometrics_engine import save_result as sr_pkg, fit_ols",
                "from killstata_econometrics_engine.research import save_result as fn_res",
                "assert inspect.isfunction(fn_sub) and fn_sub is fn_res",
                "assert callable(sr_pkg)",
                "df = pd.DataFrame({'y': [1.0, 2.9, 5.1, 7.0, 9.2, 11.1], 'x': [0.0, 1.0, 2.0, 3.0, 4.0, 5.0]})",
                "res = fit_ols(df, 'y', ['x'])",
                f"rec = sr_pkg(res, {str(out_c)!r}, data=df, label='c')",
                "assert rec['nobs'] == 6",
            ])
            # 4) unittest.mock.patch 子模块函数不受破坏
            code_d = "\n".join([
                "from unittest.mock import patch",
                "from killstata_econometrics_engine import fit_ols, save_result as sr_pkg",
                "calls = []",
                "with patch('killstata_econometrics_engine.save_result.save_result', side_effect=lambda *a, **k: calls.append(a) or {'patched': True}):",
                f"    out = sr_pkg(None, {str(out_d)!r})",
                "assert out == {'patched': True} and len(calls) == 1",
            ])
            for label, code in (("a", code_a), ("b", code_b), ("c", code_c), ("d", code_d)):
                with self.subTest(case=label):
                    proc = subprocess.run([sys.executable, "-c", code], env=_engine_src_env(), capture_output=True, text=True, check=False)
                    self.assertEqual(proc.returncode, 0, f"case {label} failed:\n{proc.stderr or proc.stdout}")
            for p in (out_a, out_b, out_c):
                self.assertTrue(p.is_file())
                self.assertEqual(read_result_document(p).schema_version, 2)


class TestR2R3R4SdkTypesAndKeyStats(unittest.TestCase):
    def _sample_result(self, **overrides) -> EconometricResult:
        base = dict(
            method="iv_2sls",
            estimand="LATE",
            library="linearmodels",
            library_version="7.0",
            model_class="IVResults",
            dependent="y",
            terms=["const", "x"],
            estimates=[1.0, 2.0],
            std_errors=[0.2, 0.3],
            t_stats=[5.0, 6.67],
            p_values=[0.0001, 0.00001],
            ci_low=[0.6, 1.4],
            ci_high=[1.4, 2.6],
            nobs=500,
            sample_mask=[True] * 500,
            vcov_matrix=[[0.04, 0.0], [0.0, 0.09]],
        )
        base.update(overrides)
        return EconometricResult(**base)

    def test_repr_excludes_sample_mask_and_vcov_matrix(self) -> None:
        res = self._sample_result()
        rendered = repr(res)
        self.assertNotIn("sample_mask", rendered)
        self.assertNotIn("vcov_matrix", rendered)
        self.assertLess(len(rendered), 1000)

    def test_to_structured_kwargs_panel_and_key_stats_promotion_without_overwriting(self) -> None:
        res = self._sample_result(
            panel={"entities": 48},
            diagnostics={
                "first_stage": {"educ": {"f_stat": 14.13867007975635, "kp_rk_wald_f": 14.13867}},
                "endogeneity": {"statistic": 3.45, "p_value": 0.0632},
                "overidentification": {"statistic": 1.25, "p_value": 0.2635},
                "hausman": {"applicable": True, "statistic": 9.5254156, "df": 4, "p_value": 0.0492},
                "bad_block": {"statistic": float("nan"), "p_value": True},
            },
            extra={"key_stats": [{"key": "first_stage_f", "label": "第一阶段 F", "value": "自定义值"}]},
        )
        kw = res.to_structured_kwargs()
        self.assertEqual(kw["panel"], {"entities": 48})
        ks = kw["extra"]["key_stats"]
        self.assertIsInstance(ks, list)
        # 用户已有项不得被覆写
        self.assertEqual(ks[0], {"key": "first_stage_f", "label": "第一阶段 F", "value": "自定义值"})
        by_key = {item["key"]: item for item in ks if "key" in item}
        self.assertAlmostEqual(by_key["kp_rk_wald_f"]["numeric"], 14.13867, places=5)
        self.assertAlmostEqual(by_key["endogeneity_stat"]["numeric"], 3.45, places=6)
        self.assertAlmostEqual(by_key["overidentification_p"]["numeric"], 0.2635, places=6)
        self.assertAlmostEqual(by_key["hausman_stat"]["numeric"], 9.5254156, places=6)

        # 无诊断且无 panel 时不污染 extra.key_stats 与 panel
        plain = self._sample_result(diagnostics={}, extra={})
        plain_kw = plain.to_structured_kwargs()
        self.assertNotIn("panel", plain_kw)
        self.assertNotIn("key_stats", plain_kw["extra"])

        # 用户传入 dict 形式 key_stats 时也不覆写已有 key
        res_dict = self._sample_result(
            diagnostics={"hausman": {"applicable": True, "statistic": 9.5, "p_value": 0.05}},
            extra={"key_stats": {"hausman_stat": 123.0}},
        )
        ks_dict = res_dict.to_structured_kwargs()["extra"]["key_stats"]
        self.assertEqual(ks_dict["hausman_stat"], 123.0)
        self.assertAlmostEqual(ks_dict["hausman_p"], 0.05)

    def test_iv_2sls_end_to_end_saves_key_stats_and_renders_regtable_footer(self) -> None:
        rng = np.random.default_rng(101)
        n = 300
        z1, z2, x1 = rng.normal(size=n), rng.normal(size=n), rng.normal(size=n)
        u = rng.normal(size=n)
        endog = 0.8 * z1 + 0.5 * z2 + 0.3 * x1 + 0.5 * u + rng.normal(scale=0.5, size=n)
        y = 1.0 + 1.5 * endog - 0.4 * x1 + u
        df = pd.DataFrame({"y": y, "endog": endog, "z1": z1, "z2": z2, "x1": x1})
        res = fit_iv_2sls(df, "y", "endog", ["z1", "z2"], controls=["x1"])
        self.assertIsNone(res.panel)
        with tempfile.TemporaryDirectory() as td:
            out_json = Path(td) / "iv.json"
            rec = save_result(res, out_json, data=df, label="iv")
            self.assertNotIn("panel", rec)
            ks = rec["extra"]["key_stats"]
            labels = {item["label"] for item in ks}
            self.assertIn("第一阶段 F", labels)
            self.assertIn("内生性检验", labels)
            self.assertIn("过度识别检验", labels)
            tbl = build_regression_table([{"id": "m1", "label": "(1) IV", "role": "main", "raw": out_json.read_bytes()}], preset="ej_zh")
            stat_labels = [row["label"] for row in tbl["rows"] if row["kind"] == "statistic"]
            self.assertIn("第一阶段 F", stat_labels)


class TestR2R3PanelEntitiesAndHausman(unittest.TestCase):
    def test_fit_panel_fe_re_fd_panel_entities_and_save(self) -> None:
        rng = np.random.default_rng(2026)
        rows = []
        for i in range(12):
            for t in range(5):
                x1 = rng.normal()
                x2 = rng.normal()
                rows.append({"firm": i, "year": 2015 + t, "y": 1.0 + 1.2 * x1 - 0.5 * x2 + 0.2 * i + rng.normal(scale=0.3), "x1": x1, "x2": x2})
        # 添加 1 个单期实体：FE/RE 保留（13），FD 差分后自动丢弃（12）
        rows.append({"firm": 999, "year": 2018, "y": 3.0, "x1": 0.5, "x2": -0.2})
        df = pd.DataFrame(rows)

        with tempfile.TemporaryDirectory() as td:
            for mt, expected_entities in (("fe", 13), ("re", 13), ("fd", 12)):
                with self.subTest(model_type=mt):
                    res = fit_panel(df, "y", ["x1", "x2"], entity="firm", time="year", model_type=mt, cov_type="unadjusted")
                    self.assertEqual(res.panel, {"entities": expected_entities})
                    out = Path(td) / f"panel_{mt}.json"
                    rec = save_result(res, out, data=df, label=mt)
                    self.assertEqual(rec["panel"], {"entities": expected_entities})
                    self.assertEqual(rec["clusters"]["variables"], [])
                    self.assertEqual(read_result_document(out).schema_version, 2)

    def test_munnell_like_near_zero_negative_eig_reports_classical_full_df_hausman(self) -> None:
        # 构造 Munnell (1990) 型面板（48 实体 × 17 期，3 个高持续对数变量 + 1 个组内波动为主的失业率变量）
        rng = np.random.default_rng(3)
        n_ent, n_t = 48, 17
        u_i = np.repeat(rng.normal(0.0, 0.3, n_ent), n_t)
        x1 = np.repeat(rng.normal(9.0, 1.0, n_ent), n_t) + rng.normal(0.0, 0.08, n_ent * n_t)
        x2 = np.repeat(rng.normal(10.0, 1.0, n_ent), n_t) + 0.85 * x1 + rng.normal(0.0, 0.08, n_ent * n_t)
        x3 = np.repeat(rng.normal(7.0, 0.9, n_ent), n_t) + 0.80 * x1 + rng.normal(0.0, 0.06, n_ent * n_t)
        x4 = rng.normal(6.0, 2.0, n_ent * n_t)
        y = 0.05 * x1 + 0.30 * x2 + 0.60 * x3 - 0.005 * x4 + u_i + rng.normal(0.0, 0.04, n_ent * n_t)
        df = pd.DataFrame({
            "state": np.repeat(np.arange(n_ent), n_t),
            "year": np.tile(np.arange(1970, 1970 + n_t), n_ent),
            "y": y,
            "x1": x1,
            "x2": x2,
            "x3": x3,
            "x4": x4,
        })
        res = fit_panel(df, "y", ["x1", "x2", "x3", "x4"], entity="state", time="year", model_type="fe", cov_type="unadjusted", hausman=True)
        h = res.diagnostics["hausman"]
        self.assertTrue(h["applicable"])
        self.assertLess(h["min_eigenvalue"], 0.0)
        self.assertEqual(h["df"], 4)
        self.assertFalse(h["psd_projected"])
        self.assertIn("min_eigenvalue", h["note"])

        # 与直接经典公式 diff_b' (V_fe - V_re)^{-1} diff_b 精确对齐
        import statsmodels.api as sm
        from linearmodels.panel import PanelOLS, RandomEffects

        pdf = df.set_index(["state", "year"])
        cols = ["x1", "x2", "x3", "x4"]
        fe = PanelOLS(pdf["y"], pdf[cols], entity_effects=True).fit(cov_type="unadjusted")
        re = RandomEffects(pdf["y"], sm.add_constant(pdf[cols])).fit(cov_type="unadjusted")
        diff_b = (fe.params[cols] - re.params[cols]).to_numpy(dtype=np.float64)
        v_diff = (fe.cov.loc[cols, cols] - re.cov.loc[cols, cols]).to_numpy(dtype=np.float64)
        v_diff = 0.5 * (v_diff + v_diff.T)
        h_expected = float(diff_b @ np.linalg.inv(v_diff) @ diff_b)
        self.assertAlmostEqual(h["statistic"], h_expected, places=10)

        # 严格尺度不变性：对 y * 1000 与单列 x4 * 1e-3 做单位换算，df/statistic/p_value/psd_projected 均完全不变
        for scaled_df in (df.assign(y=df["y"] * 1000.0), df.assign(x4=df["x4"] * 1e-3)):
            res_s = fit_panel(scaled_df, "y", ["x1", "x2", "x3", "x4"], entity="state", time="year", model_type="fe", cov_type="unadjusted", hausman=True)
            hs = res_s.diagnostics["hausman"]
            self.assertEqual(hs["df"], h["df"])
            self.assertEqual(hs["psd_projected"], h["psd_projected"])
            self.assertAlmostEqual(hs["statistic"], h["statistic"], places=8)
            self.assertAlmostEqual(hs["p_value"], h["p_value"], places=8)

        with tempfile.TemporaryDirectory() as td:
            rec = save_result(res, Path(td) / "fe_h.json", data=df)
            self.assertEqual(rec["panel"], {"entities": 48})
            ks_keys = {item["key"] for item in rec["extra"]["key_stats"]}
            self.assertIn("hausman_stat", ks_keys)
            self.assertIn("hausman_p", ks_keys)

    def test_hausman_helper_regimes_near_zero_vs_true_non_psd_vs_negative_quad(self) -> None:
        # 1) 近零负特征值（-5e-9）-> 保留完整维度 df=3
        fe_cov = np.diag([2.0, 1.5, 1.0])
        re_cov = np.diag([1.0, 1.0, 1.0 + 5e-9])
        diff_b = np.array([1.0, 0.5, 1e-6])
        h_near = _compute_hausman_test(diff_b, fe_cov, re_cov)
        self.assertTrue(h_near["applicable"])
        self.assertEqual(h_near["df"], 3)
        self.assertFalse(h_near["psd_projected"])
        self.assertAlmostEqual(h_near["statistic"], float(diff_b @ np.linalg.inv(fe_cov - re_cov) @ diff_b), places=8)

        # 2) 真正非正定（-0.1）-> 退化 PSD 投影 df=2
        re_cov_bad = np.diag([1.0, 1.0, 1.1])
        h_bad = _compute_hausman_test(np.array([1.0, 0.5, 0.2]), fe_cov, re_cov_bad)
        self.assertTrue(h_bad["applicable"])
        self.assertEqual(h_bad["df"], 2)
        self.assertTrue(h_bad["psd_projected"])
        self.assertLess(h_bad["min_eigenvalue"], -0.05)

        # 3) 小尺度真非正定矩阵（负特征值达最大正特征值 52.4%）：拒绝误放行，确定性走 PSD 投影
        fe_small = np.diag([1.1e-6, 1.1e-6, 1.0e-6])
        re_small = np.diag([1.0e-6, 1.0e-6, 1.05e-6])
        h_small_bad = _compute_hausman_test(np.array([1e-3, 1e-3, 5e-4]), fe_small, re_small)
        self.assertTrue(h_small_bad["applicable"])
        self.assertEqual(h_small_bad["df"], 2)
        self.assertTrue(h_small_bad["psd_projected"])

        # 4) 同比例缩小的真正非正定（× 1e-12）-> 不被绝对阈值误放行，仍退化 PSD 投影
        h_bad_scaled = _compute_hausman_test(np.array([1e-6, 0.5e-6, 0.2e-6]), fe_cov * 1e-12, re_cov_bad * 1e-12)
        self.assertTrue(h_bad_scaled["applicable"])
        self.assertEqual(h_bad_scaled["df"], 2)
        self.assertTrue(h_bad_scaled["psd_projected"])

        # 5) 近零负特征值但经典二次型为负 -> 绝不返回负 chi2，安全退化 PSD 投影
        h_neg_quad = _compute_hausman_test(np.array([0.1, 0.1, 0.05]), fe_cov, re_cov)
        self.assertTrue(h_neg_quad["applicable"])
        self.assertTrue(h_neg_quad["psd_projected"])
        self.assertGreater(h_neg_quad["statistic"], 0.0)
        self.assertEqual(h_neg_quad["df"], 2)

        # 6) 全部特征值非正 -> applicable=False
        h_none = _compute_hausman_test(np.array([1.0]), np.array([[1.0]]), np.array([[2.0]]))
        self.assertFalse(h_none["applicable"])
        self.assertIsNone(h_none["statistic"])
        self.assertEqual(h_none["df"], 0)


class TestR2SaveStructuredAndStatspaiPanel(unittest.TestCase):
    def test_save_structured_result_panel_valid_and_rejects_invalid(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            ok_path = Path(td) / "ok.json"
            rec = save_structured_result(
                ok_path,
                terms=["x"],
                estimates=[0.5],
                std_errors=[0.1],
                p_values=[0.001],
                nobs=100,
                library="linearmodels",
                method="panel_fe",
                panel={"entities": np.int64(25)},
            )
            self.assertEqual(rec["panel"], {"entities": 25})
            self.assertIs(type(rec["panel"]["entities"]), int)
            self.assertEqual(read_result_document(ok_path).schema_version, 2)

            rec_per = save_structured_result(
                Path(td) / "ok_periods.json",
                terms=["x"],
                estimates=[0.5],
                std_errors=[0.1],
                nobs=100,
                library="linearmodels",
                method="panel_fe",
                panel={"periods": 5},
            )
            self.assertEqual(rec_per["panel"], {"periods": 5})
            rec_both = save_structured_result(
                Path(td) / "ok_both.json",
                terms=["x"],
                estimates=[0.5],
                std_errors=[0.1],
                nobs=100,
                library="linearmodels",
                method="panel_fe",
                panel={"entities": 25, "periods": 5},
            )
            self.assertEqual(rec_both["panel"], {"entities": 25, "periods": 5})

            bad_panels = [
                "panel",
                25,
                [25],
                {},
                {"unknown": 5},
                {"entities": 25, "extra": 5},
                {"entities": None},
                {"periods": None},
                {"entities": True},
                {"periods": True},
                {"entities": 0},
                {"periods": 0},
                {"entities": -3},
                {"periods": -1},
                {"entities": 4.0},
                {"periods": 5.0},
                {"entities": 2**53},
                {"periods": 2**53},
                {"entities": 101},
            ]
            for idx, bad in enumerate(bad_panels):
                with self.subTest(bad_panel=bad):
                    with self.assertRaises(EngineError):
                        save_structured_result(
                            Path(td) / f"bad_{idx}.json",
                            terms=["x"],
                            estimates=[0.5],
                            std_errors=[0.1],
                            nobs=100,
                            library="linearmodels",
                            method="panel_fe",
                            panel=bad,  # type: ignore[arg-type]
                        )

    def test_from_statspai_populates_panel_entities_safely(self) -> None:
        from killstata_econometrics_engine.save_result import _from_statspai

        class _FakePanelSP:
            method = "panel_fe"
            model_info = {"n_units": 36, "n_obs": 360}
            data_info = {"dependent_var": "y"}

            def tidy(self):
                return pd.DataFrame({"term": ["x"], "estimate": [0.42], "se": [0.08], "pvalue": [0.0001]})

        rec, _ = _from_statspai(_FakePanelSP(), data=None, cluster=None, genuine=True)
        self.assertEqual(rec["panel"], {"entities": 36})

        class _FakeBadUnitsSP(_FakePanelSP):
            model_info = {"n_units": 999, "n_obs": 100}

        rec_bad, _ = _from_statspai(_FakeBadUnitsSP(), data=None, cluster=None, genuine=True)
        self.assertNotIn("panel", rec_bad)

        # 通过 save_result 端到端验证（unverified_custom 走 caller_declared 证据链且过 schema 校验）
        _FakePanelSP.__module__ = "statspai.fake_panel_test"
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "sp_panel.json"
            saved = save_result(_FakePanelSP(), out)
            self.assertEqual(saved["panel"], {"entities": 36})
            self.assertEqual(saved["evidence"]["/panel/entities"]["source"], "caller_declared")
            validate_result_record(saved)


class TestR4ReadTableAllowAlternateSheet(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        self.root = Path(self._td.name)
        (self.root / "inputs").mkdir()
        (self.root / "outputs").mkdir()
        self._old_cwd = os.getcwd()
        os.chdir(self.root / "outputs")

    def tearDown(self) -> None:
        os.chdir(self._old_cwd)
        self._td.cleanup()

    def _make_multi_sheet_xlsx(self, name: str = "multi.xlsx") -> Path:
        wb = Workbook()
        ws1 = wb.active
        ws1.title = "线性插值"
        ws1.append(["Stkcd", "year", "val"])
        ws1.append(["证券代码", "年份", "指标"])
        ws1.append(["", "", "元"])
        ws1.append(["000001", 2020, 10.5])
        ws1.append(["000002", 2021, 20.5])
        ws1.append(["数据来源：线性插值"])

        ws2 = wb.create_sheet("回归填补")
        ws2.append(["Stkcd", "year", "val"])
        ws2.append(["证券代码", "年份", "指标"])
        ws2.append(["", "", "元"])
        ws2.append(["000001", 2020, 11.0])
        ws2.append(["000002", 2021, 22.0])
        ws2.append(["数据来源：回归填补"])

        ws3 = wb.create_sheet("附表简版")
        ws3.append(["province", "score"])
        ws3.append(["北京", 95.0])
        ws3.append(["上海", 98.5])

        p = self.root / "inputs" / name
        wb.save(p)
        return p

    def _confirm(self, path: Path, **spec) -> None:
        meta = path.parent / ".ks-meta"
        meta.mkdir(exist_ok=True)
        sha = hashlib.sha256(path.read_bytes()).hexdigest()
        (meta / f"{path.name}.read.json").write_text(json.dumps({"sha256": sha, **spec}, ensure_ascii=False), encoding="utf-8")

    def test_unconfirmed_file_still_rejected_with_allow_alternate_sheet(self) -> None:
        self._make_multi_sheet_xlsx("unconf.xlsx")
        with self.assertRaises(EngineError) as ctx:
            read_table("unconf.xlsx", sheet="回归填补", header_rows=3, allow_alternate_sheet=True, verbose=False)
        self.assertEqual(ctx.exception.code, "READ_SPEC_REQUIRED")

    def test_confirmed_workbook_alternate_sheet_and_main_sheet_protection(self) -> None:
        p = self._make_multi_sheet_xlsx("multi.xlsx")
        self._confirm(p, sheet="线性插值", headerRows=3, nameRow=1, namesMode="row", footerRows=1, textColumns=["Stkcd"], textColumnIndexes=[0])

        # 1) 默认不传 allow_alternate_sheet 时切换 sheet 仍报 READ_SPEC_CONFLICT，并提示该参数
        with self.assertRaises(EngineError) as ctx:
            read_table("multi.xlsx", sheet="回归填补", verbose=False)
        self.assertEqual(ctx.exception.code, "READ_SPEC_CONFLICT")
        self.assertIn("allow_alternate_sheet=True", ctx.exception.message_zh)

        # 2) 主表正常读取
        df_main = read_table("multi.xlsx", verbose=False)
        self.assertEqual(df_main["Stkcd"].tolist(), ["000001", "000002"])
        self.assertAlmostEqual(float(df_main["val"].iloc[0]), 10.5)
        self.assertTrue(df_main.attrs["read_receipt"]["confirmedByUser"])

        # 3) 显式 allow_alternate_sheet=True 读取同布局辅助表（首次 + 缓存命中）
        df_alt1 = read_table("multi.xlsx", sheet="回归填补", allow_alternate_sheet=True, verbose=False)
        self.assertEqual(df_alt1["Stkcd"].tolist(), ["000001", "000002"])
        self.assertAlmostEqual(float(df_alt1["val"].iloc[0]), 11.0)
        rc1 = df_alt1.attrs["read_receipt"]
        self.assertEqual(rc1["sheet"], "回归填补")
        self.assertTrue(rc1["alternateSheet"])
        self.assertEqual(rc1["confirmedMainSheet"], "线性插值")
        self.assertFalse(rc1["confirmedByUser"])
        self.assertEqual(rc1["sha256"], hashlib.sha256(p.read_bytes()).hexdigest())
        self.assertTrue(any("allow_alternate_sheet=True" in w for w in rc1["warnings"]))

        df_alt2 = read_table("multi.xlsx", sheet="回归填补", allow_alternate_sheet=True, verbose=False)
        self.assertTrue(df_alt2.attrs["read_receipt"]["fromCache"])
        self.assertFalse(df_alt2.attrs["read_receipt"]["confirmedByUser"])
        self.assertAlmostEqual(float(df_alt2["val"].iloc[0]), 11.0)
        # 主表缓存未被辅助表污染
        df_main2 = read_table("multi.xlsx", verbose=False)
        self.assertAlmostEqual(float(df_main2["val"].iloc[0]), 10.5)

        # 4) 读取不同表头、不同列结构的辅助表（不因主表 textColumns/textColumnIndexes 崩溃）
        df_aux = read_table("multi.xlsx", sheet="附表简版", header_rows=1, footer_rows=0, allow_alternate_sheet=True, verbose=False)
        self.assertEqual(list(df_aux.columns), ["province", "score"])
        self.assertEqual(df_aux["province"].tolist(), ["北京", "上海"])
        self.assertEqual(df_aux.attrs["read_receipt"]["confirmedMainSheet"], "线性插值")

        # 4b) 缓存键必须区分显式 vs 继承 text_columns：显式传不存在列必须抛 DATA_COLUMN_MISSING，绝不命中旧缓存
        with self.assertRaises(EngineError) as ctx_missing:
            read_table(
                "multi.xlsx", sheet="附表简版", header_rows=1, footer_rows=0,
                text_columns=["Stkcd"], allow_alternate_sheet=True, verbose=False,
            )
        self.assertEqual(ctx_missing.exception.code, "DATA_COLUMN_MISSING")

        # 4c) 改确认主表为「回归填补」后，辅助表缓存键纳入 confirmedMainSheet，不得返回陈旧主表名
        self._confirm(p, sheet="回归填补", headerRows=3, nameRow=1, namesMode="row", footerRows=1, textColumns=["Stkcd"], textColumnIndexes=[0])
        df_aux_new = read_table("multi.xlsx", sheet="附表简版", header_rows=1, footer_rows=0, allow_alternate_sheet=True, verbose=False)
        self.assertFalse(df_aux_new.attrs["read_receipt"]["fromCache"])
        self.assertEqual(df_aux_new.attrs["read_receipt"]["confirmedMainSheet"], "回归填补")
        # 恢复原主表确认以继续后续测试
        self._confirm(p, sheet="线性插值", headerRows=3, nameRow=1, namesMode="row", footerRows=1, textColumns=["Stkcd"], textColumnIndexes=[0])

        # 5) 禁止借 allow_alternate_sheet=True 篡改已确认主表读取规格
        with self.assertRaises(EngineError) as ctx_tamper:
            read_table("multi.xlsx", sheet="线性插值", header_rows=1, allow_alternate_sheet=True, verbose=False)
        self.assertEqual(ctx_tamper.exception.code, "READ_SPEC_CONFLICT")

        # 6) 非法参数与非 Excel 文件拒收
        with self.assertRaises(EngineError) as ctx_type:
            read_table("multi.xlsx", sheet="回归填补", allow_alternate_sheet="yes", verbose=False)  # type: ignore[arg-type]
        self.assertEqual(ctx_type.exception.code, "INVALID_ARGUMENT")

        with self.assertRaises(EngineError) as ctx_nosheet:
            read_table("multi.xlsx", allow_alternate_sheet=True, verbose=False)
        self.assertEqual(ctx_nosheet.exception.code, "INVALID_ARGUMENT")

        csv_p = self.root / "inputs" / "plain.csv"
        csv_p.write_text("a,b\n1,2\n", encoding="utf-8")
        with self.assertRaises(EngineError) as ctx_csv:
            read_table("plain.csv", sheet="S1", allow_alternate_sheet=True, verbose=False)
        self.assertEqual(ctx_csv.exception.code, "INVALID_ARGUMENT")

        # 7) 确认后原文件被篡改（SHA-256 失配）仍必须拒收
        p.write_bytes(p.read_bytes() + b" ")
        with self.assertRaises(EngineError) as ctx_sha:
            read_table("multi.xlsx", sheet="回归填补", allow_alternate_sheet=True, verbose=False)
        self.assertEqual(ctx_sha.exception.code, "DATA_FINGERPRINT_MISMATCH")


if __name__ == "__main__":
    unittest.main()
