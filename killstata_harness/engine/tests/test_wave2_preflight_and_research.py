"""Wave 2 Track C 引擎侧回归测试：D-08 多表交集采样与 ../workdir 安全挂载 + D-11 research.py 统一重导出与懒导入。"""
from __future__ import annotations

import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from killstata_econometrics_engine.script_preflight import preflight_script


class TestWave2PreflightAndResearch(unittest.TestCase):
    def test_multi_table_opposite_order_inner_join_not_empty(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs, outputs = root / "inputs", root / "outputs"
            inputs.mkdir()
            outputs.mkdir()

            # panel.csv 按 firm_id 升序（1..120 × 5年 = 600行），policy.csv 按 firm_id 降序（120..1）
            # 旧实现独立 head(100) 会完全错开导致 inner join 空表
            panel_lines = ["firm_id,year,y,x"]
            policy_lines = ["firm_id,year,treat"]
            for firm in range(1, 121):
                for yr in range(2016, 2021):
                    panel_lines.append(f"{firm},{yr},{1.0 + 0.2 * firm},{0.5 * (yr - 2015)}")
            for firm in range(120, 0, -1):
                for yr in range(2020, 2015, -1):
                    policy_lines.append(f"{firm},{yr},{1 if firm % 2 == 0 and yr >= 2018 else 0}")
            (inputs / "panel.csv").write_text("\n".join(panel_lines) + "\n", encoding="utf-8")
            (inputs / "policy.csv").write_text("\n".join(policy_lines) + "\n", encoding="utf-8")

            script = outputs / "merge_run.py"
            script.write_text(
                "import json\n"
                "from pathlib import Path\n"
                "import pandas as pd\n"
                "a = pd.read_csv('../inputs/panel.csv')\n"
                "b = pd.read_csv('../inputs/policy.csv')\n"
                "m = pd.merge(a, b, on=['firm_id', 'year'], how='inner')\n"
                "assert len(m) >= 50, f'expected non-empty inner join, got {len(m)}'\n"
                "Path('merged_ok.json').write_text(json.dumps({'nobs': len(m), 'coefficients': {'names': ['treat'], 'estimate': [1.0]}}))\n",
                encoding="utf-8",
            )
            res = preflight_script(script, outputs, inputs, sample_rows=100)
            self.assertTrue(res["ok"], res)
            self.assertIsNone(res["runtimeError"])
            self.assertIn("merged_ok.json", res["savedResults"])

    def test_multi_table_partial_time_overlap_and_different_key_names(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs, outputs = root / "inputs", root / "outputs"
            inputs.mkdir()
            outputs.mkdir()

            # 1. 部分年份重叠（2005..2019 vs 2016..2019）
            p_rows = ["firm_id,year,y"]
            q_rows = ["firm_id,year,d"]
            for f in range(1, 51):
                for yr in range(2005, 2020):
                    p_rows.append(f"{f},{yr},{f + yr}")
            for f in range(50, 0, -1):
                for yr in range(2016, 2020):
                    q_rows.append(f"{f},{yr},1")
            (inputs / "p.csv").write_text("\n".join(p_rows) + "\n", encoding="utf-8")
            (inputs / "q.csv").write_text("\n".join(q_rows) + "\n", encoding="utf-8")

            s1 = outputs / "overlap.py"
            s1.write_text(
                "import pandas as pd\n"
                "m = pd.merge(pd.read_csv('../inputs/p.csv'), pd.read_csv('../inputs/q.csv'), on=['firm_id', 'year'], how='inner')\n"
                "assert len(m) > 0, 'empty partial-overlap join'\n",
                encoding="utf-8",
            )
            r1 = preflight_script(s1, outputs, inputs, sample_rows=80)
            self.assertTrue(r1["ok"], r1)

        # 2. 不同主键列名（stkcd vs firm_code）反向排序 -> 不因独立截断变空
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs, outputs = root / "inputs", root / "outputs"
            inputs.mkdir()
            outputs.mkdir()
            left = ["stkcd,y"] + [f"{i:06d},{i * 1.5}" for i in range(1, 501)]
            right = ["firm_code,x"] + [f"{i:06d},{i * 0.5}" for i in range(500, 0, -1)]
            (inputs / "left.csv").write_text("\n".join(left) + "\n", encoding="utf-8")
            (inputs / "right.csv").write_text("\n".join(right) + "\n", encoding="utf-8")
            s2 = outputs / "diff_keys.py"
            s2.write_text(
                "import pandas as pd\n"
                "l = pd.read_csv('../inputs/left.csv', dtype={'stkcd': str})\n"
                "r = pd.read_csv('../inputs/right.csv', dtype={'firm_code': str})\n"
                "m = pd.merge(l, r, left_on='stkcd', right_on='firm_code', how='inner')\n"
                "assert len(m) >= 100, f'expected overlap, got {len(m)}'\n",
                encoding="utf-8",
            )
            r2 = preflight_script(s2, outputs, inputs, sample_rows=50)
            self.assertTrue(r2["ok"], r2)

    def test_source_dir_mounted_as_workdir_and_preserved_on_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs, outputs, src_dir = root / "inputs", root / "outputs", root / "user_project"
            inputs.mkdir()
            outputs.mkdir()
            src_dir.mkdir()
            ref_file = src_dir / "ext_panel.csv"
            ref_file.write_text("id,y,x\n1,2.0,1.0\n2,4.0,2.0\n3,6.0,3.0\n", encoding="utf-8")
            before_sha = hashlib.sha256(ref_file.read_bytes()).hexdigest()

            script = outputs / "from_workdir.py"
            script.write_text(
                "import pandas as pd\n"
                "df = pd.read_csv('../workdir/ext_panel.csv')\n"
                "assert list(df['y']) == [2.0, 4.0, 6.0]\n",
                encoding="utf-8",
            )
            res = preflight_script(script, outputs, inputs, source_dir=src_dir)
            self.assertTrue(res["ok"], res)
            self.assertTrue(ref_file.exists())
            self.assertEqual(hashlib.sha256(ref_file.read_bytes()).hexdigest(), before_sha)

    def test_research_unified_exports_and_lazy_import_guard(self) -> None:
        # 1. 新进程导入 research 模块时，不得顶层加载重型科学计算库
        code = "\n".join([
            "import sys",
            "from killstata_econometrics_engine import research as r",
            "heavy = {'numpy', 'pandas', 'scipy', 'statsmodels', 'pyfixest', 'statspai', 'duckdb'}",
            "loaded = heavy & set(sys.modules)",
            "assert not loaded, f'Heavy modules eagerly loaded: {loaded}'",
            "expected = (",
            "    'SampleFlow', 'record_decision', 'DataChecks', 'checked_merge',",
            "    'read_table', 'preview_table', 'spec_curve', 'run_spec_curve',",
            "    'save_result', 'save_structured_result', 'load_result', 'smoke_check',",
            "    'recovery_check', 'crosscheck', 'ar_f_confidence_set', 'save_ar_f_result',",
            "    'fit_ols', 'fit_fe', 'fit_panel', 'fit_iv_2sls', 'fit_did_twfe',",
            "    'fit_staggered_did', 'fit_rdd', 'fit_psm_aipw', 'fit_discrete_count',",
            "    'wild_cluster_bootstrap', 'cluster_wald_f', 'dual_verify', 'sun_abraham_es',",
            ")",
            "for name in expected:",
            "    assert hasattr(r, name), f'missing {name}'",
            "assert r.spec_curve is r.run_spec_curve",
            "assert not (heavy & set(sys.modules)), f'Heavy loaded after attr check: {heavy & set(sys.modules)}'",
            "assert callable(r.recovery_check) and callable(r.crosscheck) and callable(r.ar_f_confidence_set)",
        ])
        proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)

    def test_research_unified_end_to_end_workflow(self) -> None:
        from killstata_econometrics_engine.research import SampleFlow, fit_ols, read_table, save_result

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            csv_path = root / "mini.csv"
            lines = ["y,x"] + [f"{1.0 + 2.5 * i + (0.1 if i % 2 else -0.1)},{i}" for i in range(1, 31)]
            csv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

            df = read_table(csv_path, cache=False, verbose=False)
            flow = SampleFlow(df, "mini")
            res = fit_ols(df, "y", ["x"])
            out_json = root / "res.json"
            flow_json = root / "sample_flow.json"
            save_result(res, out_json, data=df, label="ols")
            flow.save(flow_json)
            self.assertTrue(out_json.is_file())
            self.assertTrue(flow_json.is_file())


if __name__ == "__main__":
    unittest.main()
