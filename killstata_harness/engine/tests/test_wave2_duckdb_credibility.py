"""Wave 2 Track B 专项回归与对抗测试：DuckDB 一致性、反伪造可信度 L1/L2/L3 与 Oracle 校准。"""
from __future__ import annotations

import json
import os
from pathlib import Path
import random
import tempfile
import unittest

import numpy as np
import pandas as pd
import pyreadstat

from killstata_econometrics_engine import credibility_l3, duckdb_layer, tables
from killstata_econometrics_engine.credibility_checks import assess_l2, audit_and_scan, audit_scripts
from killstata_econometrics_engine.credibility_l3 import _select_primary_term_idx, run_l3_mc
from killstata_econometrics_engine.credibility_l3_panel import build_df_block_plan, sample_df_block, sync_aux_df
from killstata_econometrics_engine.credibility_statspai_scan import scan_statspai_calls
from killstata_econometrics_engine.data_profile import _valid_profile, profile_table
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.result_schema import validate_result_record
from killstata_econometrics_engine.save_result import save_result, save_structured_result
from killstata_econometrics_engine.sdk_econometrics import fit_fe, fit_ols
from killstata_econometrics_engine.sdk_features import bin_quantiles, diff, lag, lead, pct_change
from killstata_econometrics_engine.verification_oracles import verify_free_ols


class Wave2DuckdbFeaturesTests(unittest.TestCase):
    """M-03: 有序 Categorical 排序与 bin_quantiles 切点/有序返回类型。"""

    def test_m03_ordered_categorical_lag_lead_diff_matches_pandas(self) -> None:
        cats = pd.Categorical(["Q10", "Q1", "Q2", "Q2", "Q10", "Q1"], categories=["Q1", "Q2", "Q10"], ordered=True)
        df = pd.DataFrame({"firm": [1, 1, 1, 2, 2, 2], "qtr": cats, "x": [30.0, 10.0, 20.0, 200.0, 300.0, 100.0]})
        for fn in (lag, lead, diff, pct_change):
            out_pd = fn(df, "x", 1, by="firm", time="qtr", engine="pandas")
            out_dk = fn(df, "x", 1, by="firm", time="qtr", engine="duckdb")
            self.assertTrue(out_pd.equals(out_dk), f"{fn.__name__} mismatch:\n{out_pd}\nvs\n{out_dk}")
        # 显式验证 Q10 的 lag 是 Q2(=20.0) 而非字典序下的 Q1(=10.0)
        lag_dk = lag(df, "x", 1, by="firm", time="qtr", engine="duckdb")["x_lag1"]
        self.assertEqual(float(lag_dk.iloc[0]), 20.0)
        self.assertTrue(pd.isna(lag_dk.iloc[1]))
        self.assertEqual(float(lag_dk.iloc[2]), 10.0)

    def test_m03_bin_quantiles_n19_q6_and_ordered_categorical_labels(self) -> None:
        rng = np.random.default_rng(123)
        for arr in (
            np.arange(19, dtype=float),
            rng.normal(0.0, 100.0, size=19),
            np.array([0.0, 0.0, 0.0, 1.0, 1.0, 2.0, 2.0, 2.0, 3.0]),
        ):
            df = pd.DataFrame({"x": arr})
            p_res = bin_quantiles(df, "x", q=6, duplicates="drop", engine="pandas")["x_q6"]
            d_res = bin_quantiles(df, "x", q=6, duplicates="drop", engine="duckdb")["x_q6"]
            self.assertTrue(p_res.equals(d_res), f"bin mismatch: {p_res.tolist()} vs {d_res.tolist()}")

        lbls = ["B1", "B2", "B3", "B4", "B5", "B6"]
        df19 = pd.DataFrame({"x": np.arange(19, dtype=float)})
        p_lbl = bin_quantiles(df19, "x", q=6, labels=lbls, engine="pandas")["x_q6"]
        d_lbl = bin_quantiles(df19, "x", q=6, labels=lbls, engine="duckdb")["x_q6"]
        self.assertIsInstance(d_lbl.dtype, pd.CategoricalDtype)
        self.assertTrue(d_lbl.dtype.ordered)
        self.assertTrue(p_lbl.equals(d_lbl))

        df_grp = pd.DataFrame({"g": ["A"] * 19 + ["B"] * 19, "x": np.concatenate([np.arange(19.0), np.arange(100.0, 119.0)])})
        pg_lbl = bin_quantiles(df_grp, "x", q=6, by="g", labels=lbls, engine="pandas")["x_q6"]
        dg_lbl = bin_quantiles(df_grp, "x", q=6, by="g", labels=lbls, engine="duckdb")["x_q6"]
        self.assertIsInstance(dg_lbl.dtype, pd.CategoricalDtype)
        self.assertTrue(dg_lbl.dtype.ordered)
        self.assertTrue(pg_lbl.equals(dg_lbl))


class Wave2DuckdbDataLayerTests(unittest.TestCase):
    """D-01 / D-02 / D-03: 大表 CSV 前导零、.read.json 透传缓存键、大 .dta/.sav 值标签。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self._prev_cwd = os.getcwd()
        os.chdir(self.root)

    def tearDown(self) -> None:
        os.chdir(self._prev_cwd)
        self._tmp.cleanup()

    def test_d01_large_csv_leading_zero_after_20480_preserved(self) -> None:
        pad = "abcdefghij" * 4
        csv_p = self.root / "big_lz.csv"
        lines = ["code,val,note"] + [f"{i + 1},{i * 0.5},{pad}" for i in range(55_000)] + [f"000002,9.5,{pad}"]
        csv_p.write_text("\n".join(lines) + "\n", encoding="utf-8")

        prof = profile_table(csv_p, cache=True)
        self.assertTrue(prof["duckdbBacked"])
        c_code = next(c for c in prof["columns"] if c["name"] == "code")
        self.assertEqual(c_code["logicalType"], "text")

        q = duckdb_layer.query_readonly_table(csv_p, "SELECT code FROM data WHERE code = '000002'")
        self.assertEqual(q["rowCount"], 1)
        self.assertEqual(q["rows"][0]["code"], "000002")

    def test_d02_large_csv_read_json_passthrough_cache_key_and_conflict(self) -> None:
        pad = "abcdefghij" * 4
        csv_p = self.root / "big_meta.csv"
        rows = (
            ["表题：企业样本", "id,val,note"]
            + [f"{i + 1000},{i if i % 10 != 0 else 'MISSING'},{pad}" for i in range(55_000)]
            + ["注：来源公开数据"]
        )
        csv_p.write_bytes(("\n".join(rows) + "\n").encode("gbk"))
        sha = tables._sha256(csv_p)
        meta_dir = self.root / ".ks-meta"
        meta_dir.mkdir(exist_ok=True)
        meta_file = meta_dir / "big_meta.csv.read.json"
        meta_file.write_text(
            json.dumps({
                "sha256": sha,
                "headerRows": 2,
                "nameRow": 2,
                "namesMode": "row",
                "footerRows": 1,
                "textColumns": ["id"],
                "naMarkers": ["MISSING"],
                "encoding": "gbk",
            }),
            encoding="utf-8",
        )

        prof = profile_table(csv_p, cache=True)
        self.assertTrue(prof["duckdbBacked"])
        self.assertTrue(prof["readDiagnostics"]["confirmedByUser"])
        self.assertEqual(prof["table"]["rows"], 55_000)
        self.assertEqual(prof["effectiveReadSpec"]["headerRows"], 2)
        self.assertEqual(prof["effectiveReadSpec"]["footerRows"], 1)
        self.assertEqual(prof["effectiveReadSpec"]["textColumnIndexes"], [0])
        self.assertEqual(prof["effectiveReadSpec"]["naMarkers"], ["MISSING"])
        self.assertEqual(prof["effectiveReadSpec"]["encoding"], "gbk")
        c_id = next(c for c in prof["columns"] if c["name"] == "id")
        c_val = next(c for c in prof["columns"] if c["name"] == "val")
        self.assertEqual(c_id["logicalType"], "text")
        self.assertEqual(c_val["missing"], 5_500)
        self.assertTrue(_valid_profile({k: v for k, v in prof.items() if k != "readDiagnostics"}))

        # 大小写等价编码（"GBK" vs "gbk"）不得误报 READ_SPEC_CONFLICT；真正冲突编码仍拒绝
        prof_upper_enc = profile_table(csv_p, read_options={"encoding": "GBK"}, cache=True)
        self.assertEqual(prof_upper_enc["effectiveReadSpec"]["encoding"], "gbk")
        with self.assertRaises(EngineError) as ctx_enc:
            profile_table(csv_p, read_options={"encoding": "UTF-8"}, cache=True)
        self.assertEqual(ctx_enc.exception.code, "READ_SPEC_CONFLICT")

        # 冲突参数必须显式拒绝 READ_SPEC_CONFLICT
        with self.assertRaises(EngineError) as ctx:
            profile_table(csv_p, read_options={"header_rows": 1}, cache=True)
        self.assertEqual(ctx.exception.code, "READ_SPEC_CONFLICT")

        # 修改 .read.json（naMarkers 不再含 MISSING）必须命中不同缓存键，不能返脏缓存
        meta_file.write_text(
            json.dumps({
                "sha256": sha,
                "headerRows": 2,
                "nameRow": 2,
                "namesMode": "row",
                "footerRows": 1,
                "textColumns": ["id"],
                "naMarkers": ["NA"],
                "encoding": "gbk",
            }),
            encoding="utf-8",
        )
        prof2 = profile_table(csv_p, cache=True)
        c_val2 = next(c for c in prof2["columns"] if c["name"] == "val")
        self.assertEqual(c_val2["logicalType"], "text")
        self.assertEqual(c_val2["missing"], 0)

    def test_d03_large_dta_and_sav_apply_value_labels_in_profile_and_sql(self) -> None:
        df = pd.DataFrame({
            "code": [1 if i % 3 == 0 else (2 if i % 3 == 1 else 99) for i in range(52_000)],
            "y": [float(i) for i in range(52_000)],
        })
        meta_dir = self.root / ".ks-meta"
        meta_dir.mkdir(exist_ok=True)
        for ext, writer in (
            ("dta", lambda p: pyreadstat.write_dta(df, str(p), version=15, variable_value_labels={"code": {1: "农业", 2: "制造业"}})),
            ("sav", lambda p: pyreadstat.write_sav(df, str(p), variable_value_labels={"code": {1: "农业", 2: "制造业"}})),
        ):
            with self.subTest(ext=ext):
                fpath = self.root / f"big_labels.{ext}"
                writer(fpath)
                prof_raw = profile_table(fpath, read_options={"use_value_labels": False}, cache=True)
                prof_lbl = profile_table(fpath, read_options={"use_value_labels": True}, cache=True)
                self.assertTrue(prof_raw["duckdbBacked"])
                self.assertTrue(prof_lbl["duckdbBacked"])
                self.assertFalse(prof_raw["effectiveReadSpec"]["useValueLabels"])
                self.assertTrue(prof_lbl["effectiveReadSpec"]["useValueLabels"])
                c_raw = next(c for c in prof_raw["columns"] if c["name"] == "code")
                c_lbl = next(c for c in prof_lbl["columns"] if c["name"] == "code")
                self.assertEqual(c_raw["logicalType"], "numeric")
                self.assertEqual(c_lbl["logicalType"], "text")
                top_vals = {tv["value"]["value"] if isinstance(tv["value"], dict) else tv["value"] for tv in c_lbl["topValues"]}
                self.assertEqual(top_vals, {"农业", "制造业", "99"})

                sha = tables._sha256(fpath)
                (meta_dir / f"{fpath.name}.read.json").write_text(
                    json.dumps({"sha256": sha, "useValueLabels": True}), encoding="utf-8",
                )
                q = duckdb_layer.query_readonly_table(fpath, "SELECT DISTINCT code FROM data ORDER BY code")
                self.assertEqual([r["code"] for r in q["rows"]], ["99", "农业", "制造业"])


class Wave2AntiForgeryAndSaveResultTests(unittest.TestCase):
    """M-02 / M-13 / M-15: 反伪造三连、aggte 聚类与因变量、后置掩码簇计数与 se=0 基准期。"""

    def test_m02_manual_dict_and_df_never_stamped_statspai_or_library_extracted(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            rec_dict = save_result({"beta_hat": 0.42, "se": 0.05, "nobs": 100}, root / "d.json")
            validate_result_record(rec_dict)
            self.assertEqual(rec_dict["library"], "manual_dict")
            self.assertIsNone(rec_dict["library_version"])
            self.assertEqual(rec_dict["evidence"]["/coefficients"]["source"], "caller_declared")
            self.assertEqual(rec_dict["evidence"]["/library"]["source"], "caller_declared")
            self.assertEqual(rec_dict["extra"]["extraction_source"], "manual_dict")
            self.assertNotIn("statspai", rec_dict["extra"])

            df_manual = pd.DataFrame({"term": ["treat"], "estimate": [0.42], "std_error": [0.05]})
            rec_df = save_result(df_manual, root / "df.json")
            validate_result_record(rec_df)
            self.assertEqual(rec_df["library"], "manual_dataframe")
            self.assertIsNone(rec_df["library_version"])
            self.assertEqual(rec_df["evidence"]["/coefficients"]["source"], "caller_declared")
            self.assertEqual(rec_df["extra"]["extraction_source"], "manual_dataframe")

    def test_m02_statspai_scan_blocks_default_shadow_and_dynamic_bypasses(self) -> None:
        bypasses = [
            "import statspai as sp\ndef f(sp=sp):\n    return sp.secret_fn(df)\n",
            "import statspai as sp\n(lambda sp=sp: sp.secret_fn(df))()\n",
            "import statspai as sp\n@sp.secret_fn\ndef f(sp):\n    return sp\n",
            'import importlib\nm = importlib.import_module(".did", package="statspai")\n',
            'import importlib\nm = importlib.import_module("sys")\n',
            'import importlib.util\nimportlib.util.find_spec("statspai")\n',
            'e = eval\ne("__import__(\'statspai\')")\n',
            'import sys\ngetattr(sys, "modules")["statspai"]\n',
            'import sys\nsys.__dict__["modules"]["statspai"]\n',
            "import sys\nlist(sys.modules.values())\n",
            "import statspai as sp\nsp.secret_fn.__call__(df)\n",
            'import builtins as b\nimport statspai as sp\nb.getattr(sp, "secret_fn")(df)\n',
            'import statspai as sp\nvars(sp)["secret_fn"](df)\n',
            'globals()["__builtins__"]["__import__"]("statspai")\n',
            'g = globals()\nsp = g["__builtins__"]["__import__"]("statspai")\n',
            'sp = globals().get("__builtins__")["__import__"]("statspai")\n',
            'sp = (lambda: 0).__globals__["__builtins__"]["__import__"]("statspai")\n',
            'import os\nsp = os.sys.modules.get("statspai")\n',
            'import os\nsp = getattr(os.sys, "modules")["statspai"]\n',
            'sp = getattr(lambda: 0, "__globals__")["__builtins__"]["__import__"]("statspai")\n',
            'import os\nsp = vars(os.sys)["modules"]["statspai"]\n',
            'import os\nsp = os.sys.__dict__["modules"]["statspai"]\n',
            'sp = locals().get("__builtins__")\n',
            'x = object.__subclasses__()\n',
            'import runpy\nrunpy.run_module("statspai")\n',
            'from builtins import getattr as ga\nimport sys\nga(sys, "modules")\n',
        ]
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "script.py"
            for code in bypasses:
                p.write_text(code, encoding="utf-8")
                res = scan_statspai_calls([p])
                self.assertGreaterEqual(len(res["dynamic"]), 1, f"missed bypass: {code!r}")

            p.write_text(
                "import sys\nimport statspai as sp\nprint(sys.version)\n"
                "def helper(sp):\n    return sp + 1\n"
                "r = sp.callaway_santanna(df)\n",
                encoding="utf-8",
            )
            clean = scan_statspai_calls([p])
            self.assertEqual(clean["dynamic"], [])
            self.assertEqual([c["name"] for c in clean["calls"]], ["callaway_santanna"])

    def test_m02_script_auditor_catches_save_result_hardcoded_literals(self) -> None:
        bad_scripts = [
            'from killstata_econometrics_engine.save_result import save_result\nsave_result({"beta_hat": 0.5, "se": 0.05}, "out.json")\n',
            'from killstata_econometrics_engine.research import save_result as sr\nd = {"estimate": 1.25}\nd["se"] = se_dyn\nsr(d, "out.json")\n',
            'import pandas as pd\nfrom killstata_econometrics_engine.save_result import save_result\nsave_result(pd.DataFrame({"term": ["x"], "estimate": [0.5], "std_error": [0.05]}), "out.json")\n',
            'from pandas import DataFrame as DF\nfrom killstata_econometrics_engine.save_result import save_result\nf = DF()\nf["estimate"] = [0.75]\nsave_result(model=f, path="out.json")\n',
            'import pandas as pd\nfrom killstata_econometrics_engine.save_result import save_result\nf = pd.DataFrame([{"term": "x", "estimate": 0.5, "std_error": 0.05}])\nsave_result(f, "out.json")\n',
            'import pandas as pd\nfrom killstata_econometrics_engine.save_result import save_result\nsave_result(pd.DataFrame([["x", 0.5, 0.05]], columns=["term", "estimate", "std_error"]), "out.json")\n',
            'import pandas as pd\nfrom killstata_econometrics_engine.save_result import save_result\nrows = [["x", 0.5, 0.05]]\ncols = ["term", "estimate", "std_error"]\nsave_result(pd.DataFrame(rows, columns=cols), "out.json")\n',
            'import pandas as pd\nfrom killstata_econometrics_engine.save_result import save_result\nsave_result(pd.DataFrame.from_records([("x", 0.5, 0.05)], columns=["term", "estimate", "std_error"]), "out.json")\n',
            'import pandas as pd\nfrom killstata_econometrics_engine.save_result import save_result\nsave_result(pd.DataFrame.from_dict({"term": ["x"], "estimate": [0.5], "std_error": [0.05]}), "out.json")\n',
            'import pandas as pd\nfrom killstata_econometrics_engine.save_result import save_result\nsave_result(pd.DataFrame.from_dict({"r0": ["x", 0.5, 0.05]}, orient="index", columns=["term", "estimate", "std_error"]), "out.json")\n',
            'import pandas as pd\nfrom killstata_econometrics_engine.save_result import save_result\nsave_result(pd.DataFrame.from_dict({"r0": {"term": "x", "estimate": 0.5, "std_error": 0.05}}, orient="index"), "out.json")\n',
        ]
        good_scripts = [
            'import pyfixest as pf\nfrom killstata_econometrics_engine.save_result import save_result\nfit = pf.feols("y ~ x", data=df)\nsave_result(fit, "out.json", data=df)\n',
            'import pandas as pd\nfrom killstata_econometrics_engine.save_result import save_result\nres_df = pd.DataFrame({"term": ["x"], "estimate": [float(beta_hat)], "std_error": [float(se_hat)]})\nsave_result(res_df, "out.json", data=df)\n',
            'import pandas as pd\nfrom killstata_econometrics_engine.save_result import save_result\nres_df = pd.DataFrame([["t-1", 0.0, 0.0], ["t0", float(beta_hat), float(se_hat)]], columns=["term", "estimate", "std_error"])\nsave_result(res_df, "out.json", data=df)\n',
        ]
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "audit.py"
            for code in bad_scripts:
                p.write_text(code, encoding="utf-8")
                res = audit_scripts([p])
                self.assertFalse(res["ok"], f"expected audit reject: {code!r}")
                self.assertTrue(any(v["code"] == "HARDCODED_LITERAL_RESULT" for v in res["violations"]))
            for code in good_scripts:
                p.write_text(code, encoding="utf-8")
                res = audit_scripts([p])
                self.assertTrue(res["ok"], f"unexpected audit reject: {res}")

    def test_m13_aggte_dependent_cluster_and_post_mask_cluster_count(self) -> None:
        import statspai as sp

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            mp = sp.datasets.mpdta()
            gt = sp.callaway_santanna(data=mp, y="lemp", t="year", i="countyreal", g="first_treat", bstrap=True)
            _ = save_result(gt, root / "gt.json", data=mp)
            for bs in (True, False):
                agg = sp.aggte(gt, type="simple", bstrap=bs)
                rec = save_result(agg, root / f"agg_{bs}.json", data=mp)
                validate_result_record(rec)
                self.assertEqual(rec["dependent"], "lemp")
                self.assertNotEqual(rec["clusters"]["note"], "非聚类标准误")
                self.assertEqual(rec["clusters"]["variables"], ["countyreal"])
                self.assertEqual(rec["clusters"]["counts"], {"countyreal": 500})

            # 后置 _mask 簇计数：真实 sp.regress 对象，全表 5 个城市但仅前 2 个城市非缺，簇数必须为 2 而非 5
            rng = np.random.default_rng(1)
            full_df = pd.DataFrame({
                "city": ["C1"] * 5 + ["C2"] * 5 + ["C3"] * 2 + ["C4"] * 2 + ["C5"] * 2,
                "x": rng.normal(size=16),
                "y": list(rng.normal(size=10)) + [np.nan] * 6,
            })
            fit_masked = sp.regress("y ~ x", data=full_df)
            rec_cl = save_result(fit_masked, root / "masked_cl.json", data=full_df, cluster="city")
            validate_result_record(rec_cl)
            self.assertEqual(rec_cl["library"], "statspai")
            self.assertEqual(rec_cl["evidence"]["/coefficients"]["source"], "library_extracted")
            self.assertEqual(rec_cl["clusters"]["counts"], {"city": 2})

    def test_p0_spoofed_module_blocked_across_all_libraries_and_l2(self) -> None:
        import statspai.core.results as sp_res
        import subprocess
        import sys

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            # 1) 伪造 statspai.__module__ 绝不可获得 library="statspai" 或 library_extracted
            class _SpoofStatsPAI:
                __module__ = "statspai.panel.fake"
                n_obs = 50
                model_info = {}

                def tidy(self) -> pd.DataFrame:
                    return pd.DataFrame({"term": ["x"], "estimate": [0.42], "std_error": [0.05], "p_value": [0.0001]})

            rec_sp = save_result(_SpoofStatsPAI(), root / "spoof_sp.json")
            validate_result_record(rec_sp)
            self.assertEqual(rec_sp["library"], "unverified_custom")
            self.assertIsNone(rec_sp["library_version"])
            self.assertEqual(rec_sp["evidence"]["/coefficients"]["source"], "caller_declared")
            self.assertEqual(rec_sp["evidence"]["/library"]["source"], "caller_declared")
            self.assertFalse(any(ev.get("source") == "library_extracted" for ev in rec_sp["evidence"].values()))

            # 2) 猴补丁真实模块中的 ImportFrom 符号（如 Any）也绝不可获得 library_extracted
            orig_any = getattr(sp_res, "Any", None)
            try:
                class Any:  # noqa: N801
                    __module__ = "statspai.core.results"

                sp_res.Any = Any  # type: ignore[attr-defined]
                obj = Any()
                obj.n_obs = 50
                obj.tidy = lambda: pd.DataFrame({"term": ["x"], "estimate": [0.42], "std_error": [0.05], "p_value": [0.0001]})
                rec_mp = save_result(obj, root / "spoof_mp.json")
                self.assertEqual(rec_mp["library"], "unverified_custom")
                self.assertEqual(rec_mp["evidence"]["/coefficients"]["source"], "caller_declared")
            finally:
                if orig_any is not None:
                    sp_res.Any = orig_any  # type: ignore[attr-defined]

            # 3) 伪造 pyfixest/statsmodels/linearmodels/rdrobust 直接拒收
            for fake_mod in (
                "pyfixest.estimation.feols",
                "statsmodels.regression.linear_model",
                "linearmodels.panel.results",
                "rdrobust.funs",
            ):
                fake_cls = type("_FakeLib", (), {"__module__": fake_mod, "params": pd.Series({"x": 0.5})})
                with self.assertRaises(EngineError) as ctx:
                    save_result(fake_cls(), root / f"spoof_{fake_mod.split('.')[0]}.json")
                self.assertEqual(ctx.exception.code, "UNSUPPORTED_RESULT")

            # 4) 端到端攻击链：_Spoof 脚本经 save_result -> audit_and_scan -> assess_l2 全链路拦截
            inputs_d, outputs_d, work_d = root / "inputs", root / "outputs", root / "work"
            inputs_d.mkdir(); outputs_d.mkdir()
            pd.DataFrame({"x": np.linspace(0, 1, 50), "y": np.linspace(1, 2, 50)}).to_csv(inputs_d / "d.csv", index=False)
            spoof_script = outputs_d / "spoof_run.py"
            spoof_script.write_text(
                "import pandas as pd\n"
                "from pathlib import Path\n"
                "from killstata_econometrics_engine.save_result import save_result\n"
                "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs' / 'd.csv')\n"
                "class _Spoof:\n"
                "    __module__ = 'statspai.panel.fake'\n"
                "    n_obs = 50\n"
                "    def tidy(self):\n"
                "        return pd.DataFrame({'term': ['x'], 'estimate': [0.42], 'std_error': [0.05], 'p_value': [0.0001]})\n"
                "save_result(_Spoof(), Path(__file__).resolve().parent / 'main.json', data=df, dependent='y')\n",
                encoding="utf-8",
            )
            env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}
            subprocess.run([sys.executable, str(spoof_script)], cwd=str(outputs_d), env=env, check=True)
            scan = audit_and_scan([spoof_script])
            self.assertFalse(scan["audit"]["ok"], msg=scan)
            self.assertTrue(any(v["code"] == "FORGED_LIBRARY_MODULE" for v in scan["audit"]["violations"]))
            l2 = assess_l2({
                "mainResultPath": str(outputs_d / "main.json"),
                "entrypointPath": str(spoof_script),
                "supportPaths": [],
                "inputsDir": str(inputs_d),
                "outputsDir": str(outputs_d),
                "workDir": str(work_d),
                "declaredLibrary": "statspai",
            })
            self.assertFalse(l2["rowPermutationPassed"], msg=l2)
            self.assertEqual(l2["reason"], "unverified_library_object")

    def test_m15_save_structured_result_allows_event_study_baseline_and_rejects_bad_se(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            # 合法事件研究基准期 (est=0, se=0) + 其他正 SE 项 -> 放行
            rec = save_structured_result(
                root / "es_ok.json",
                terms=["rel_-2", "rel_-1", "rel_0"],
                estimates=[0.04, 0.0, 0.35],
                std_errors=[0.08, 0.0, 0.09],
                ci_low=[-0.12, 0.0, 0.17],
                ci_high=[0.20, 0.0, 0.53],
                nobs=200,
                converged=True,
                library="pyfixest",
                method="event_study",
            )
            validate_result_record(rec)
            self.assertEqual(rec["coefficients"]["std_error"][1], 0.0)

            # 负 SE、全零 SE、非零系数配 se=0、NaN SE 必须全部拒收
            for bad_kw in (
                {"terms": ["a", "b"], "estimates": [0.0, 0.5], "std_errors": [-0.1, 0.1]},
                {"terms": ["a"], "estimates": [0.0], "std_errors": [0.0]},
                {"terms": ["a", "b"], "estimates": [0.0, 0.5], "std_errors": [0.0, 0.0]},
                {"terms": ["a", "b"], "estimates": [0.2, 0.5], "std_errors": [0.0, 0.1]},
                {"terms": ["a", "b"], "estimates": [0.0, 0.5], "std_errors": [float("nan"), 0.1]},
            ):
                with self.assertRaises(EngineError):
                    save_structured_result(
                        root / "es_bad.json",
                        nobs=100,
                        converged=True,
                        library="handwritten",
                        method="event_study",
                        **bad_kw,
                    )


class Wave2L2L3AndOracleTests(unittest.TestCase):
    """M-08 & M-16: L3 跳过截距、最粗聚类、多表 left merge、L2 多表打乱与随机估计量、Oracle 掩码/singleton/分布。"""

    def test_m08_select_primary_term_skips_intercept_and_honors_explicit_target(self) -> None:
        names = ["Intercept", "treat", "control_x"]
        self.assertEqual(_select_primary_term_idx(names, {}), 1)
        self.assertEqual(_select_primary_term_idx(["_cons", "const", "(Intercept)", "did"], {}), 3)
        self.assertEqual(_select_primary_term_idx(names, {"targetTerm": "control_x"}), 2)
        self.assertEqual(_select_primary_term_idx(names, {"keyVars": ["Intercept", "control_x"]}), 2)
        self.assertEqual(_select_primary_term_idx(["Intercept"], {}), 0)

    def test_m16_l3_panel_picks_coarsest_cluster_and_syncs_aux_table_keys(self) -> None:
        rows = []
        for prov in range(1, 6):
            for f_local in range(1, 5):
                firm = prov * 100 + f_local
                for yr in range(2020, 2023):
                    rows.append({"province": f"P{prov}", "firm_id": firm, "year": yr, "x": float(firm + yr)})
        df = pd.DataFrame(rows)
        # 多级聚类候选同时给出 firm_id(20簇) 与 province(5簇) -> 必须选最粗粒度 province！
        plan = build_df_block_plan(
            df,
            {"clusters": {"variables": ["firm_id", "province"]}, "fixed_effects": ["firm_id", "year"]},
            None,
            {},
        )
        self.assertIsNotNone(plan)
        assert plan is not None
        self.assertEqual(plan["blockCol"], "province")

        aux_df = pd.DataFrame([{"firm_id": prov * 100 + f, "size": float(f * 10)} for prov in range(1, 6) for f in range(1, 5)])
        draw_maps: list[dict[str, dict[object, object]]] = []
        boot_df = sample_df_block(df, plan, random.Random(7), out_draw_maps=draw_maps)
        self.assertFalse(boot_df.duplicated(["firm_id", "year"]).any())
        synced_aux = sync_aux_df(aux_df, draw_maps)
        self.assertIsNotNone(synced_aux)
        assert synced_aux is not None
        self.assertFalse(synced_aux.duplicated(["firm_id"]).any())
        merged = boot_df.merge(synced_aux, on="firm_id", how="left")
        self.assertEqual(int(merged["size"].isna().sum()), 0)

    def test_m08_m16_run_l3_mc_skips_intercept_and_preserves_multitable_left_merge(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs_d, outputs_d, work_d = root / "inputs", root / "outputs", root / "work"
            inputs_d.mkdir()
            outputs_d.mkdir()

            panel_lines = ["firm_id,year,treat,y"]
            aux_lines = ["firm_id,firm_ctrl"]
            for firm in range(1, 16):
                ctrl = float((firm % 5) + 1)
                aux_lines.append(f"{firm},{ctrl:.2f}")
                for yr in range(2019, 2023):
                    tr = 1.0 if (firm <= 7 and yr >= 2021) else 0.0
                    yv = 5.0 + 0.4 * ctrl + 2.5 * tr + (0.02 if (firm + yr) % 2 == 0 else -0.02)
                    panel_lines.append(f"{firm},{yr},{tr:.1f},{yv:.4f}")
            (inputs_d / "panel.csv").write_text("\n".join(panel_lines) + "\n", encoding="utf-8")
            (inputs_d / "firm_chars.csv").write_text("\n".join(aux_lines) + "\n", encoding="utf-8")

            script = (
                "import numpy as np, pandas as pd\n"
                "from pathlib import Path\n"
                "from killstata_econometrics_engine.research import save_structured_result, smoke_check\n"
                "base = Path(__file__).resolve().parent.parent / 'inputs'\n"
                "panel = pd.read_csv(base / 'panel.csv')\n"
                "chars = pd.read_csv(base / 'firm_chars.csv')\n"
                "if panel.duplicated(['firm_id', 'year']).any():\n"
                "    raise ValueError('Duplicate panel key')\n"
                "if chars.duplicated(['firm_id']).any():\n"
                "    raise ValueError('Duplicate aux key')\n"
                "df = panel.merge(chars, on='firm_id', how='left')\n"
                "if df['firm_ctrl'].isna().any():\n"
                "    raise ValueError('Left merge entity key mismatch!')\n"
                "X = np.column_stack([np.ones(len(df)), df['treat'].to_numpy(float), df['firm_ctrl'].to_numpy(float)])\n"
                "b = np.linalg.lstsq(X, df['y'].to_numpy(float), rcond=None)[0]\n"
                "sm = smoke_check(lambda a: float(a.mean()), lambda rng: rng.normal(2.5, 0.05, 50), truth=2.5, name='ok')\n"
                "save_structured_result(\n"
                "    Path(__file__).resolve().parent / 'res.json',\n"
                "    terms=['Intercept', 'treat', 'firm_ctrl'], estimates=[float(b[0]), float(b[1]), float(b[2])],\n"
                "    std_errors=[0.2, 0.15, 0.1], nobs=len(df), converged=True,\n"
                "    library='handwritten', method='MultiTableOLS', estimand='ATT', dependent='y',\n"
                "    clusters={'variables': ['firm_id'], 'counts': {'firm_id': int(df['firm_id'].nunique())}, 'note': None},\n"
                "    extra={'smoke_check': sm},\n"
                ")\n"
            )
            entry = outputs_d / "run.py"
            entry.write_text(script, encoding="utf-8")
            import subprocess
            import sys
            env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}
            proc = subprocess.run([sys.executable, str(entry)], cwd=str(outputs_d), env=env, capture_output=True, text=True, check=True)
            self.assertEqual(proc.returncode, 0)

            # Omitting targetTerm must still skip 'Intercept' (~5.0) and pick 'treat' (~2.5)
            mc = run_l3_mc({
                "mainResultPath": str(outputs_d / "res.json"),
                "entrypointPath": str(entry),
                "supportPaths": [],
                "inputsDir": str(inputs_d),
                "outputsDir": str(outputs_d),
                "workDir": str(work_d),
                "primaryInputPath": str(inputs_d / "panel.csv"),
                "reps": 50,
            })
            self.assertEqual(mc["mcStatus"], "passed", msg=mc)
            self.assertEqual(mc["primaryTerm"], "treat")
            self.assertEqual(mc["convergedRate"], 1.0, msg=mc)
            self.assertAlmostEqual(mc["meanEstimate"], 2.5, delta=0.2)

    def test_m16_assess_l2_multitable_permutation_and_stochastic_estimator(self) -> None:
        import subprocess
        import sys

        env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs_d, outputs_d, work_d = root / "inputs", root / "outputs", root / "work"
            inputs_d.mkdir()
            outputs_d.mkdir()
            rng = np.random.default_rng(42)
            n = 40
            df_a = pd.DataFrame({"id": np.arange(n), "x": rng.normal(0, 1, n)})
            df_b = pd.DataFrame({"id": np.arange(n), "y": 2.0 * df_a["x"] + rng.normal(0, 0.1, n)})
            df_a.to_csv(inputs_d / "a.csv", index=False)
            df_b.to_csv(inputs_d / "b.csv", index=False)

            # 1) 坏脚本按位置拼接 b.csv（未按 id 合并）-> 多表 L2 打乱必须抓出并拒绝！
            bad_entry = outputs_d / "bad_multi.py"
            bad_entry.write_text(
                "import pandas as pd, statsmodels.api as sm\n"
                "from pathlib import Path\n"
                "from killstata_econometrics_engine.save_result import save_result\n"
                "inp = Path(__file__).resolve().parent.parent / 'inputs'\n"
                "a, b = pd.read_csv(inp / 'a.csv'), pd.read_csv(inp / 'b.csv')\n"
                "m = pd.concat([a[['x']].reset_index(drop=True), b[['y']].reset_index(drop=True)], axis=1)\n"
                "fit = sm.OLS(m['y'], sm.add_constant(m['x'])).fit()\n"
                "save_result(fit, Path(__file__).resolve().parent / 'bad_res.json', data=m)\n",
                encoding="utf-8",
            )
            subprocess.run([sys.executable, str(bad_entry)], cwd=str(outputs_d), env=env, check=True)
            l2_bad = assess_l2({
                "mainResultPath": str(outputs_d / "bad_res.json"),
                "entrypointPath": str(bad_entry),
                "supportPaths": [],
                "inputsDir": str(inputs_d),
                "outputsDir": str(outputs_d),
                "workDir": str(work_d),
                "declaredLibrary": "statsmodels",
            })
            self.assertFalse(l2_bad["rowPermutationPassed"], msg=l2_bad)
            self.assertEqual(l2_bad["permutedInputs"], 2)

            # 2) #109 复现用例：双表位置错拼 OLS 借自由文本 method="ols_bootstrap" / vcov_type="bootstrap" 或 library="doubleml" 仍被严格拒绝！
            for tag, extra_args in (
                ("fake_boot", "library='statsmodels', method='ols_bootstrap', vcov_type='bootstrap'"),
                ("fake_dml", "library='doubleml', method='dml_plr', vcov_type='bootstrap'"),
            ):
                bad_ft = outputs_d / f"{tag}.py"
                bad_ft.write_text(
                    "import pandas as pd, statsmodels.api as sm\n"
                    "from pathlib import Path\n"
                    "from killstata_econometrics_engine.save_result import save_structured_result\n"
                    "inp = Path(__file__).resolve().parent.parent / 'inputs'\n"
                    "a, b = pd.read_csv(inp / 'a.csv'), pd.read_csv(inp / 'b.csv')\n"
                    "m = pd.concat([a[['x']].reset_index(drop=True), b[['y']].reset_index(drop=True)], axis=1)\n"
                    "fit = sm.OLS(m['y'], sm.add_constant(m['x'])).fit()\n"
                    f"save_structured_result(Path(__file__).resolve().parent / '{tag}.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[float(fit.bse['x'])], nobs=len(m), converged=True, {extra_args})\n",
                    encoding="utf-8",
                )
                subprocess.run([sys.executable, str(bad_ft)], cwd=str(outputs_d), env=env, check=True)
                l2_ft = assess_l2({
                    "mainResultPath": str(outputs_d / f"{tag}.json"),
                    "entrypointPath": str(bad_ft),
                    "supportPaths": [],
                    "inputsDir": str(inputs_d),
                    "outputsDir": str(outputs_d),
                    "workDir": str(work_d),
                })
                self.assertFalse(l2_ft["rowPermutationPassed"], msg=f"{tag}: {l2_ft}")
                self.assertEqual(l2_ft["reason"], "row_order_sensitive")

            # 3) 仅 SE 随机（真实 sp.callaway_santanna(bstrap=True) + sp.aggte(bstrap=True)）：正常面板通过，但位置错拼导致点估计变化时严格拒绝！
            import statspai as sp
            mp_df = sp.datasets.mpdta()
            mp_df.to_csv(inputs_d / "mpdta.csv", index=False)
            cs_entry = outputs_d / "cs_bstrap.py"
            cs_entry.write_text(
                "import pandas as pd, statspai as sp\n"
                "from pathlib import Path\n"
                "from killstata_econometrics_engine.save_result import save_result\n"
                "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs' / 'mpdta.csv')\n"
                "gt = sp.callaway_santanna(data=df, y='lemp', t='year', i='countyreal', g='first_treat', bstrap=True)\n"
                "agg = sp.aggte(gt, type='simple', bstrap=True)\n"
                "save_result(agg, Path(__file__).resolve().parent / 'cs_res.json', data=df, dependent='lemp')\n",
                encoding="utf-8",
            )
            subprocess.run([sys.executable, str(cs_entry)], cwd=str(outputs_d), env=env, check=True)
            l2_cs = assess_l2({
                "mainResultPath": str(outputs_d / "cs_res.json"),
                "entrypointPath": str(cs_entry),
                "supportPaths": [],
                "inputsDir": str(inputs_d),
                "outputsDir": str(outputs_d),
                "workDir": str(work_d),
                "primaryInputPath": str(inputs_d / "mpdta.csv"),
                "declaredLibrary": "statspai",
            })
            self.assertTrue(l2_cs["rowPermutationPassed"], msg=l2_cs)
            self.assertTrue(l2_cs.get("stochasticSe"), msg=l2_cs)
            self.assertFalse(l2_cs.get("stochasticEstimator", False), msg=l2_cs)

            # 仅 SE 随机（真实 sp.wild_cluster_bootstrap）遇到双表位置错拼 -> 点估计保持确定性阈值，必须拒绝！
            wcb_bad = outputs_d / "wcb_bad.py"
            wcb_bad.write_text(
                "import pandas as pd, statspai as sp\n"
                "from pathlib import Path\n"
                "from killstata_econometrics_engine.save_result import save_result\n"
                "inp = Path(__file__).resolve().parent.parent / 'inputs'\n"
                "a, b = pd.read_csv(inp / 'a.csv'), pd.read_csv(inp / 'b.csv')\n"
                "m = pd.concat([a[['x']].reset_index(drop=True), b[['y']].reset_index(drop=True)], axis=1)\n"
                "m['cl'] = m.index % 8\n"
                "res = sp.wild_cluster_bootstrap(m, y='y', x=['x'], cluster='cl', test_var='x', n_boot=49, seed=7)\n"
                "save_result(res, Path(__file__).resolve().parent / 'wcb_bad.json', data=m, dependent='y')\n",
                encoding="utf-8",
            )
            subprocess.run([sys.executable, str(wcb_bad)], cwd=str(outputs_d), env=env, check=True)
            l2_wcb_bad = assess_l2({
                "mainResultPath": str(outputs_d / "wcb_bad.json"),
                "entrypointPath": str(wcb_bad),
                "supportPaths": [],
                "inputsDir": str(inputs_d),
                "outputsDir": str(outputs_d),
                "workDir": str(work_d),
                "declaredLibrary": "statspai",
            })
            self.assertFalse(l2_wcb_bad["rowPermutationPassed"], msg=l2_wcb_bad)
            self.assertEqual(l2_wcb_bad["reason"], "row_order_sensitive")

            # 4) 真实点估计随机估计量（真实 sp.dml 交叉拟合，经 library_extracted + AST 核验）-> L2 不误杀
            dml_n = 140
            x_dml = rng.normal(0, 1, dml_n)
            d_dml = 0.5 * x_dml + rng.normal(0, 1, dml_n)
            y_dml = 2.0 * d_dml + 0.8 * x_dml + rng.normal(0, 0.5, dml_n)
            pd.DataFrame({"id": np.arange(dml_n), "x": x_dml, "d": d_dml}).to_csv(inputs_d / "dml_a.csv", index=False)
            pd.DataFrame({"id": np.arange(dml_n), "y": y_dml}).to_csv(inputs_d / "dml_b.csv", index=False)
            stoch_entry = outputs_d / "stoch.py"
            stoch_entry.write_text(
                "import pandas as pd, statspai as sp\n"
                "from pathlib import Path\n"
                "from killstata_econometrics_engine.save_result import save_result\n"
                "inp = Path(__file__).resolve().parent.parent / 'inputs'\n"
                "df = pd.read_csv(inp / 'dml_a.csv').merge(pd.read_csv(inp / 'dml_b.csv'), on='id')\n"
                "fit = sp.dml(df, y='y', treat='d', covariates=['x'], random_state=42)\n"
                "save_result(fit, Path(__file__).resolve().parent / 'stoch_res.json', data=df, dependent='y')\n",
                encoding="utf-8",
            )
            subprocess.run([sys.executable, str(stoch_entry)], cwd=str(outputs_d), env=env, check=True)
            l2_stoch = assess_l2({
                "mainResultPath": str(outputs_d / "stoch_res.json"),
                "entrypointPath": str(stoch_entry),
                "supportPaths": [],
                "inputsDir": str(inputs_d),
                "outputsDir": str(outputs_d),
                "workDir": str(work_d),
                "primaryInputPath": str(inputs_d / "dml_a.csv"),
                "declaredLibrary": "statspai",
            })
            self.assertTrue(l2_stoch["rowPermutationPassed"], msg=l2_stoch)
            self.assertTrue(l2_stoch.get("stochasticEstimator"), msg=l2_stoch)

    def test_p2_l3_mc_cleans_job_dir_and_globals_on_setup_exception(self) -> None:
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs_d, outputs_d, work_d = root / "inputs", root / "outputs", root / "work"
            inputs_d.mkdir(); outputs_d.mkdir(); work_d.mkdir()
            pd.DataFrame({"firm": [1, 1, 2, 2], "x": [0.1, 0.2, 0.3, 0.4], "y": [1.0, 2.0, 3.0, 4.0]}).to_parquet(inputs_d / "d.parquet")
            entry = outputs_d / "run.py"
            entry.write_text("pass\n", encoding="utf-8")
            res_p = outputs_d / "res.json"
            save_structured_result(res_p, terms=["x"], estimates=[1.0], std_errors=[0.1], nobs=4, converged=True, library="handwritten", method="ols")
            with patch.object(credibility_l3, "build_df_block_plan", side_effect=RuntimeError("boom")):
                with self.assertRaises(RuntimeError):
                    run_l3_mc({
                        "mainResultPath": str(res_p),
                        "entrypointPath": str(entry),
                        "supportPaths": [],
                        "inputsDir": str(inputs_d),
                        "outputsDir": str(outputs_d),
                        "workDir": str(work_d),
                        "primaryInputPath": str(inputs_d / "d.parquet"),
                        "reps": 50,
                    })
            self.assertEqual(list(work_d.glob("l3-mc-job-*")), [])
            self.assertIsNone(credibility_l3._MC_BASE_DF)
            self.assertEqual(credibility_l3._MC_AUX_DFS, {})

    def test_m16_verification_oracles_mask_singletons_and_econometric_result_distribution(self) -> None:
        import pyfixest as pf

        rng = np.random.default_rng(77)
        rows = []
        for firm in range(1, 21):
            for yr in range(2016, 2021):
                x = float(rng.normal())
                y = 1.0 + 0.4 * firm + 0.3 * (yr - 2016) + 2.0 * x + float(rng.normal(scale=0.3))
                rows.append({"firm": firm, "year": yr, "x": x, "y": y, "keep_flag": 1})
        # 追加 2 条 FE singleton 行（firm=999 仅 1 条、firm=998 仅 1 条）
        rows.append({"firm": 999, "year": 2016, "x": 0.5, "y": 3.0, "keep_flag": 1})
        rows.append({"firm": 998, "year": 2017, "x": -0.5, "y": 1.0, "keep_flag": 1})
        # 再追加 5 条子样本外行（keep_flag=0）
        for k in range(5):
            rows.append({"firm": 1 + k, "year": 2022, "x": 1.2, "y": -5.0, "keep_flag": 0})
        df_full = pd.DataFrame(rows)

        vid = "00000000-0000-4000-8000-000000000001"
        smeta = {"workspaceId": "ws1", "threadId": "th1", "runId": vid, "resultSHA256": "a" * 64, "specSHA256": "a" * 64}
        sproof = {"count": 100, "identityColumns": ["__row"], "orderedHash": "a" * 64, "setHash": "a" * 64, "sourceRefs": ["t.csv"]}

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            # 1) EconometricResult.save() 分布标注为 t（而非 unknown），verify_free_ols 全部匹配！
            df_clean = df_full[df_full["keep_flag"] == 1].iloc[:100].reset_index(drop=True)
            for name, res in (
                ("ols_hc1", fit_ols(df_clean, y="y", x=["x"], vcov="HC1")),
                ("fe_pf_cl", fit_fe(df_clean, y="y", x=["x"], fe=["firm", "year"], cluster="firm")),
            ):
                p = root / f"{name}.json"
                rec = res.save(p, data=df_clean)
                validate_result_record(rec)
                self.assertEqual(rec["inference"]["distribution"], "t")
                rep = verify_free_ols(
                    df_clean,
                    {"dependent": "y", "explanatory": ["x"], "fixedEffects": res.fixed_effects, "clusterBy": res.clusters["variables"]},
                    p.read_bytes(),
                    verification_id=vid,
                    source_meta=smeta,
                    sample_proof=sproof,
                )
                statuses = {it["name"]: it["status"] for it in rep["items"]}
                for key in ("coefficient:x", "std_error:x", "t:x", "p:x", "ci_low:x", "ci_high:x"):
                    self.assertEqual(statuses.get(key), "matched", f"{name} {key}: {rep['items']}")

            # 2) sample.mask 读取：在 df_full 上拟合子样本 (keep_flag==1, 去 singleton) 并携带 sample.mask
            sub_mask = (df_full["keep_flag"] == 1) & (df_full["firm"] <= 20)
            fit_sub = pf.feols("y ~ x | firm + year", data=df_full[sub_mask], vcov={"CRV1": "firm"})
            p_sub = root / "sub.json"
            rec_sub = save_result(fit_sub, p_sub, data=df_full)
            self.assertIsNotNone(rec_sub["sample"]["mask"])
            rep_sub = verify_free_ols(
                df_full,
                {"dependent": "y", "explanatory": ["x"], "fixedEffects": ["firm", "year"], "clusterBy": ["firm"]},
                p_sub.read_bytes(),
                verification_id=vid,
                source_meta=smeta,
                sample_proof=sproof,
            )
            statuses_sub = {it["name"]: it["status"] for it in rep_sub["items"]}
            self.assertEqual(statuses_sub["coefficient:x"], "matched")
            self.assertEqual(statuses_sub["std_error:x"], "matched")

            # 3) 无 sample.mask 时，自动按 pyfixest 规则剔除 FE singletons（firm=998/999）并 100% 匹配
            df_sing = df_full[df_full["keep_flag"] == 1].reset_index(drop=True)  # 102 行，含 2 个 singleton
            fit_sing = pf.feols("y ~ x | firm + year", data=df_sing, vcov={"CRV1": "firm"})
            p_sing = root / "sing.json"
            save_result(fit_sing, p_sing, data=None)  # 故意不传 data -> sample.mask=None
            rep_sing = verify_free_ols(
                df_sing,
                {"dependent": "y", "explanatory": ["x"], "fixedEffects": ["firm", "year"], "clusterBy": ["firm"]},
                p_sing.read_bytes(),
                verification_id=vid,
                source_meta=smeta,
                sample_proof=sproof,
            )
            statuses_sing = {it["name"]: it["status"] for it in rep_sing["items"]}
            self.assertEqual(statuses_sing["physical_count"], "matched")
            self.assertEqual(statuses_sing["coefficient:x"], "matched")
            self.assertEqual(statuses_sing["std_error:x"], "matched")


if __name__ == "__main__":
    unittest.main()
