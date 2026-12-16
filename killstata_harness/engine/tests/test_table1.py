"""Table 1 描述统计/均衡表引擎与活论文槽位绑定回归测试。"""
from __future__ import annotations

import ast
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
from zipfile import ZipFile

_SRC_ROOT = Path(__file__).resolve().parents[1] / "src"
if str(_SRC_ROOT) not in sys.path:
    sys.path.insert(0, str(_SRC_ROOT))

from lxml import etree
import numpy as np
import openpyxl
import pandas as pd
import statspai as sp

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.live_manuscript import (
    _W,
    build_manuscript_slots,
    export_live_manuscript,
    list_manuscript_slots,
    refresh_live_manuscript,
)
from killstata_econometrics_engine.live_manuscript_table1 import (
    build_slot_catalog,
    build_table1_slots_and_labels,
)
from killstata_econometrics_engine.table1 import (
    REPORT_PRESETS,
    build_table1,
    export_table1,
    save_table1,
    validate_table1,
)

_ENGINE_SRC = Path(__file__).resolve().parents[1] / "src" / "killstata_econometrics_engine"
_HEAVY_MODULES = {"numpy", "pandas", "scipy", "statsmodels", "pyfixest", "statspai", "duckdb", "docx", "openpyxl", "lxml"}


def _sample_df() -> pd.DataFrame:
    rng = np.random.default_rng(2026)
    n_c, n_t = 40, 45
    return pd.DataFrame({
        "treat": [0] * n_c + [1] * n_t,
        "income": np.concatenate([rng.normal(50.0, 8.0, n_c), rng.normal(56.0, 9.0, n_t)]),
        "age": np.concatenate([rng.normal(35.0, 5.0, n_c), rng.normal(35.3, 5.2, n_t)]),
        "const_var": [7.5] * (n_c + n_t),
        "region": ["East"] * (n_c + n_t),
        "flag": [True, False] * 42 + [True],
    })


def _sample_delivery(delivery_id: str, sha: str, table1: dict | None = None, coef_est: float = 0.25) -> dict:
    doc: dict = {
        "deliveryId": delivery_id,
        "title": "DID 实证研究",
        "summary": "主回归与 Table 1 测试",
        "packageSha256": sha,
        "createdAt": "2026-04-01T00:00:00Z",
        "results": [
            {
                "id": "m1",
                "label": "主回归 (1)",
                "nobs": 85,
                "r2": 0.412,
                "coefficients": [
                    {"name": "treat", "estimate": coef_est, "se": 0.05, "t": coef_est / 0.05, "p": 0.001},
                ],
            }
        ],
    }
    if table1 is not None:
        doc["table1"] = table1
    return doc


class TestTable1Engine(unittest.TestCase):
    def test_top_level_lazy_imports_only_stdlib(self) -> None:
        for fname in ("table1.py", "live_manuscript_table1.py"):
            tree = ast.parse((_ENGINE_SRC / fname).read_text(encoding="utf-8"))
            for node in tree.body:
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        root = alias.name.split(".")[0]
                        self.assertNotIn(root, _HEAVY_MODULES, f"{fname} 顶层禁止导入重型库 {root}")
                elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                    root = node.module.split(".")[0]
                    self.assertNotIn(root, _HEAVY_MODULES, f"{fname} 顶层禁止导入重型库 {root}")

    def test_summary_mode_full_precision_and_auto_discovery(self) -> None:
        df = _sample_df()
        df.loc[0, "income"] = np.nan
        df.loc[1, "income"] = np.inf
        df["all_nan"] = np.nan
        df["nullable_int"] = pd.Series([1, 2, 3, pd.NA] + [4] * (len(df) - 4), dtype="Int64")

        t1 = build_table1(df, labels={"income": "家庭收入"})
        self.assertEqual(t1["schema"], "kausal_table1")
        self.assertEqual(t1["version"], 1)
        self.assertEqual(t1["kind"], "summary")
        self.assertEqual(t1["nobs"], len(df))
        self.assertEqual(validate_table1(t1), [])

        vars_found = [r["variable"] for r in t1["summaryRows"]]
        self.assertNotIn("region", vars_found)
        self.assertNotIn("flag", vars_found)
        self.assertNotIn("all_nan", vars_found)
        self.assertIn("income", vars_found)
        self.assertIn("nullable_int", vars_found)

        inc_row = next(r for r in t1["summaryRows"] if r["variable"] == "income")
        self.assertEqual(inc_row["label"], "家庭收入")
        valid_inc = df["income"].replace([np.inf, -np.inf], np.nan).dropna()
        self.assertEqual(inc_row["n"], len(valid_inc))
        self.assertAlmostEqual(inc_row["mean"], float(valid_inc.mean()), places=12)
        self.assertAlmostEqual(inc_row["sd"], float(valid_inc.std(ddof=1)), places=12)
        self.assertAlmostEqual(inc_row["p25"], float(valid_inc.quantile(0.25)), places=12)
        self.assertAlmostEqual(inc_row["p50"], float(valid_inc.quantile(0.50)), places=12)
        self.assertAlmostEqual(inc_row["p75"], float(valid_inc.quantile(0.75)), places=12)

        # 单样本观测值时 sd 应为 None 而非 NaN
        single = build_table1(pd.DataFrame({"x": [42.0]}), ["x"])
        self.assertIsNone(single["summaryRows"][0]["sd"])
        self.assertEqual(single["summaryRows"][0]["mean"], 42.0)

    def test_balance_mode_matches_statspai_and_handles_zero_variance(self) -> None:
        df = _sample_df()
        for equal_var in (False, True):
            t1 = build_table1(
                df,
                ["income", "age", "const_var"],
                group="treat",
                equal_var=equal_var,
                treated_label="试点组",
                control_label="非试点组",
                labels={"income": "人均收入"},
                note="样本来自模拟数据。",
            )
            self.assertEqual(t1["kind"], "balance")
            self.assertEqual(t1["nTreated"], 45)
            self.assertEqual(t1["nControl"], 40)
            self.assertEqual(validate_table1(t1), [])

            bal = sp.balance_check(df, treatment="treat", covariates=["income", "age", "const_var"], equal_var=equal_var)
            inc_sp = bal.table.loc[bal.table["variable"] == "income"].iloc[0]
            inc_row = next(r for r in t1["balanceRows"] if r["variable"] == "income")
            self.assertEqual(inc_row["label"], "人均收入")
            self.assertAlmostEqual(inc_row["meanTreated"], float(inc_sp["mean_treat"]), places=12)
            self.assertAlmostEqual(inc_row["meanControl"], float(inc_sp["mean_control"]), places=12)
            self.assertAlmostEqual(inc_row["diff"], float(inc_sp["diff"]), places=12)
            self.assertAlmostEqual(inc_row["smd"], float(inc_sp["norm_diff"]), places=12)
            self.assertAlmostEqual(inc_row["tStat"], float(inc_sp["t_stat"]), places=12)
            self.assertAlmostEqual(inc_row["pValue"], float(inc_sp["p_value"]), places=12)
            self.assertAlmostEqual(inc_row["diff"] / inc_row["se"], inc_row["tStat"], places=10)
            self.assertAlmostEqual(t1["omnibusF"], float(bal.omnibus_f), places=12)
            self.assertAlmostEqual(t1["omnibusP"], float(bal.omnibus_p), places=12)

            const_row = next(r for r in t1["balanceRows"] if r["variable"] == "const_var")
            self.assertEqual(const_row["diff"], 0.0)
            self.assertEqual(const_row["se"], 0.0)
            self.assertEqual(const_row["smd"], 0.0)
            self.assertIsNone(const_row["tStat"])
            self.assertIsNone(const_row["pValue"])

        # 自定义字符串分组标签 + 非零方差差异的零方差列
        df_str = pd.DataFrame({"grp": ["T", "T", "C", "C", None], "x": [10.0, 10.0, 5.0, 5.0, 99.0]})
        t1_str = build_table1(df_str, ["x"], group="grp", treated_value="T", control_value="C")
        self.assertEqual(t1_str["nobs"], 4)
        self.assertEqual(t1_str["balanceRows"][0]["diff"], 5.0)
        self.assertIsNone(t1_str["balanceRows"][0]["smd"])
        self.assertIsNone(t1_str["balanceRows"][0]["tStat"])
        self.assertIsNone(t1_str["balanceRows"][0]["pValue"])

    def test_build_and_validate_reject_invalid_inputs(self) -> None:
        df = _sample_df()
        with self.assertRaises(EngineError):
            build_table1("not_df")
        with self.assertRaises(EngineError):
            build_table1(pd.DataFrame())
        with self.assertRaises(EngineError):
            build_table1(df, ["region"])  # 非数值列
        with self.assertRaises(EngineError):
            build_table1(pd.DataFrame({"x": [np.nan, np.nan]}), ["x"])  # 全空列
        with self.assertRaises(EngineError):
            build_table1(df, ["income", "income"])  # 重复变量
        with self.assertRaises(EngineError):
            build_table1(df, ["treat"], group="treat")  # 分组变量进入 variables
        df_three = df.copy()
        df_three.loc[0, "treat"] = 2
        with self.assertRaises(EngineError):
            build_table1(df_three, ["income"], group="treat")  # 非二值分组
        with self.assertRaises(EngineError):
            build_table1(df, ["income"], group="treat", treated_value=1, control_value=1)
        with self.assertRaises(EngineError):
            build_table1(df.loc[df["treat"] == 1], ["income"], group="treat")  # 空对照组
        with self.assertRaises(EngineError):
            build_table1(df, ["income"], group="treat", equal_var="no")  # type: ignore[arg-type]

        # validate_table1 拒绝 NaN / 负 SD / 越界 p / 布尔冒充数字 / 非法控制字符
        good = build_table1(df, ["income"], group="treat")
        bad_nan = json.loads(json.dumps(good))
        bad_nan["summaryRows"][0]["mean"] = float("nan")
        self.assertTrue(validate_table1(bad_nan))

        bad_sd = json.loads(json.dumps(good))
        bad_sd["summaryRows"][0]["sd"] = -1.0
        self.assertTrue(validate_table1(bad_sd))

        bad_p = json.loads(json.dumps(good))
        bad_p["balanceRows"][0]["pValue"] = 1.5
        self.assertTrue(validate_table1(bad_p))

        bad_bool = json.loads(json.dumps(good))
        bad_bool["nobs"] = True
        self.assertTrue(validate_table1(bad_bool))

        bad_xml = json.loads(json.dumps(good))
        bad_xml["title"] = "bad\x00title"
        self.assertTrue(validate_table1(bad_xml))

    def test_save_and_export_all_formats_presets_determinism_and_escaping(self) -> None:
        df = _sample_df()
        t1 = build_table1(
            df,
            ["income", "age"],
            group="treat",
            title=r"[Inject] 100% & $x_1$ \input{secret}",
            labels={"income": r"[收入]_%&#$_{}~^"},
            note=r"Note with \textbf{raw} & 50% _under_",
        )

        with tempfile.TemporaryDirectory() as td:
            p1 = save_table1(t1, Path(td) / "a.json")
            p2 = save_table1(t1, Path(td) / "b.json")
            self.assertEqual(p1.read_bytes(), p2.read_bytes())
            loaded = json.loads(p1.read_text(encoding="utf-8"))
            self.assertEqual(loaded, t1)

        # 验证 6 套顶刊体例 + 4 种格式 + 逐字节确定性 + 中英文表头切换 + LaTeX 转义
        for preset in REPORT_PRESETS:
            for fmt in ("md", "tex", "docx", "xlsx"):
                r1 = export_table1(t1, fmt=fmt, preset=preset, decimals=3)
                r2 = export_table1(t1, fmt=fmt, preset=preset, decimals=3)
                self.assertTrue(r1["ok"])
                b1 = base64.b64decode(r1["contentBase64"])
                b2 = base64.b64decode(r2["contentBase64"])
                self.assertEqual(hashlib.sha256(b1).hexdigest(), hashlib.sha256(b2).hexdigest(), f"{preset}/{fmt} 非逐字节确定性")
                if fmt == "tex":
                    tex = b1.decode("utf-8")
                    self.assertIn(r"\toprule", tex)
                    self.assertIn(r"\bottomrule", tex)
                    self.assertNotIn(r"\input{secret}", tex)
                    self.assertIn(r"\textbackslash{}input\{secret\}", tex)
                    self.assertIn(r"{[}收入]\_\%\&\#\$\_\{\}\textasciitilde{}\textasciicircum{}", tex)
                    if preset in ("ej_zh", "glsj_zh"):
                        self.assertIn("均值差", tex)
                    elif preset in ("aer", "qje", "jpe"):
                        self.assertIn("Diff.", tex)
                        self.assertIn("Control Mean", tex)
                elif fmt == "docx":
                    with ZipFile(io.BytesIO(b1), "r") as zf:
                        xml = zf.read("word/document.xml").decode("utf-8")
                        self.assertIn("w:tblBorders", xml)
                elif fmt == "xlsx":
                    wb = openpyxl.load_workbook(io.BytesIO(b1))
                    self.assertIn("Table1", wb.sheetnames)
                    self.assertIn("Notes", wb.sheetnames)

        # CLI 协议测试
        sub_env = {**os.environ, "PYTHONPATH": str(_SRC_ROOT)}
        proc = subprocess.run(
            [sys.executable, "-m", "killstata_econometrics_engine.table1"],
            input=json.dumps({"op": "export_table1", "params": {"table1": t1, "format": "md", "preset": "aer", "decimals": 2}}),
            text=True,
            capture_output=True,
            env=sub_env,
            check=True,
        )
        cli_out = json.loads(proc.stdout.strip())
        self.assertTrue(cli_out["ok"])
        self.assertEqual(cli_out["format"], "md")

        proc_bad = subprocess.run(
            [sys.executable, "-m", "killstata_econometrics_engine.table1"],
            input='{"op":"export_table1","params":{"table1":{"nobs":NaN}}}',
            text=True,
            capture_output=True,
            env=sub_env,
            check=True,
        )
        self.assertFalse(json.loads(proc_bad.stdout.strip())["ok"])

    def test_live_manuscript_table1_slots_refresh_and_catalog(self) -> None:
        df1 = _sample_df()
        t1_v1 = build_table1(df1, ["income", "age"], group="treat", labels={"income": "人均收入"})
        d_plain = _sample_delivery("deliv_plain", "a" * 64)
        plain_slots = build_manuscript_slots(d_plain)
        self.assertFalse(any(k.startswith("table1.") or k == "table.table1" for k in plain_slots))
        plain_list = list_manuscript_slots({"delivery": d_plain})
        self.assertTrue(plain_list["ok"])
        self.assertFalse(plain_list["hasTable1"])

        d1 = _sample_delivery("deliv_t1_v1", "1" * 64, table1=t1_v1, coef_est=0.25)
        slots_v1, labels_v1 = build_table1_slots_and_labels(t1_v1, "zh", 3)
        for req_k in (
            "table1.nobs", "table1.n_treated", "table1.n_control", "table1.omnibus_p",
            "table1.income.n", "table1.income.mean", "table1.income.sd", "table1.income.min",
            "table1.income.p50", "table1.income.max", "table1.income.mean_treated",
            "table1.income.mean_control", "table1.income.diff", "table1.income.diff_stars",
            "table1.income.p", "table1.income.smd", "table.table1",
        ):
            self.assertIn(req_k, slots_v1)
            self.assertIn(req_k, labels_v1)

        catalog = build_slot_catalog(build_manuscript_slots(d1), labels_v1, models=[{"id": "m1", "label": "主回归 (1)"}])
        groups = {item["group"] for item in catalog}
        self.assertEqual(groups, {"主回归 (1)", "Table 1", "元信息"})

        # 构造 v2：反转 income 组间差方向以触发 sign_flip 变动审计单
        df2 = df1.copy()
        df2.loc[df2["treat"] == 1, "income"] = df2.loc[df2["treat"] == 1, "income"] - 15.0
        t1_v2 = build_table1(df2, ["income", "age"], group="treat", labels={"income": "人均收入"})
        d2 = _sample_delivery("deliv_t1_v2", "2" * 64, table1=t1_v2, coef_est=0.28)

        # 1) 全格式导出 + 无损刷新（md / tex / docx）
        for fmt in ("md", "tex", "docx"):
            exp = export_live_manuscript({"delivery": d1, "format": fmt})
            self.assertTrue(exp["ok"], exp)
            ref = refresh_live_manuscript({"delivery": d2, "format": fmt, "contentBase64": exp["contentBase64"]})
            self.assertTrue(ref["ok"], ref)
            self.assertEqual(ref["audit"]["missingKeys"], [])
            changed_keys = {c["key"] for c in ref["audit"]["changes"]}
            self.assertIn("table.table1", changed_keys)
            if fmt == "docx":
                with ZipFile(io.BytesIO(base64.b64decode(ref["contentBase64"])), "r") as zf:
                    root = etree.fromstring(zf.read("word/document.xml"))
                tags = [el.get(f"{_W}val") for el in root.iter(f"{_W}tag")]
                self.assertIn("ks:table.table1", tags)
                self.assertIn("ks:table1.nobs", tags)

        # 2) 手写 {{ks:table1...}} 与 \ksval{table1...} 触发 diff_stars 符号反转审计
        md_hand = "均值差：{{ks:table1.income.diff_stars}}，p={{ks:table1.income.p}}\n{{ks:table.table1}}\n"
        r_md1 = refresh_live_manuscript({"delivery": d1, "format": "md", "contentBase64": base64.b64encode(md_hand.encode("utf-8")).decode("ascii")})
        self.assertTrue(r_md1["ok"])
        r_md2 = refresh_live_manuscript({"delivery": d2, "format": "md", "contentBase64": r_md1["contentBase64"]})
        self.assertTrue(r_md2["ok"])
        self.assertTrue(r_md2["audit"]["hasSignFlip"], r_md2["audit"])
        self.assertIn("table1.income.diff_stars", {c["key"] for c in r_md2["audit"]["changes"]})

        tex_hand = "差值 \\ksval{table1.income.diff_stars}。\n% KS_TABLE_BEGIN:table1\n% KS_TABLE_END:table1\n"
        r_tex1 = refresh_live_manuscript({"delivery": d1, "format": "tex", "contentBase64": base64.b64encode(tex_hand.encode("utf-8")).decode("ascii")})
        self.assertTrue(r_tex1["ok"])
        r_tex2 = refresh_live_manuscript({"delivery": d2, "format": "tex", "contentBase64": r_tex1["contentBase64"]})
        self.assertTrue(r_tex2["ok"])
        self.assertTrue(r_tex2["audit"]["hasSignFlip"])
        tex_out = base64.b64decode(r_tex2["contentBase64"]).decode("utf-8")
        self.assertIn(r"\ksdef{table1.income.diff_stars}", tex_out)
        self.assertIn("% KS_TABLE_BEGIN:table1", tex_out)

        # 3) CLI list_manuscript_slots
        sub_env = {**os.environ, "PYTHONPATH": str(_SRC_ROOT)}
        cli = subprocess.run(
            [sys.executable, "-m", "killstata_econometrics_engine.live_manuscript"],
            input=json.dumps({"op": "list_manuscript_slots", "params": {"delivery": d1, "language": "zh", "decimals": 3}}),
            text=True,
            capture_output=True,
            env=sub_env,
            check=True,
        )
        listed = json.loads(cli.stdout.strip())
        self.assertTrue(listed["ok"])
        self.assertTrue(listed["hasTable1"])
        self.assertEqual(listed["packageSha256"], "1" * 64)
        keys = {s["key"] for s in listed["slots"]}
        self.assertIn("table1.income.diff_stars", keys)
        self.assertIn("table.table1", keys)
        self.assertIn("m1.treat.coef_stars", keys)

        # 4) P2-1: 含换行与 R² 符号的标题/标签不折断 Markdown 表格且 LaTeX 正确转义
        t1_nl = json.loads(json.dumps(t1_v1))
        t1_nl["title"] = "表 1 含换行\n标题 R²"
        t1_nl["balanceRows"][0]["label"] = "收入\n(R²)"
        d_nl = {**d1, "table1": t1_nl}
        exp_md = export_live_manuscript({"delivery": d_nl, "format": "md"})
        self.assertTrue(exp_md["ok"])
        md_txt = base64.b64decode(exp_md["contentBase64"]).decode("utf-8")
        self.assertIn("## 表 1 含换行 标题 R²", md_txt)
        self.assertIn("| 收入 (R²) |", md_txt)
        exp_tex = export_live_manuscript({"delivery": d_nl, "format": "tex"})
        self.assertTrue(exp_tex["ok"])
        tex_txt = base64.b64decode(exp_tex["contentBase64"]).decode("utf-8")
        self.assertIn(r"\textsuperscript{2}", tex_txt)
        self.assertNotIn("²", tex_txt)


if __name__ == "__main__":
    unittest.main()
