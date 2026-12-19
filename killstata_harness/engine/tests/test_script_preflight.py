"""script_preflight 1 秒本地自愈预检单元测试。"""
from __future__ import annotations

import hashlib
from pathlib import Path
import tempfile
import unittest

from killstata_econometrics_engine.script_preflight import preflight_script


def _sha256_tree(root: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        if p.is_file():
            out[p.relative_to(root).as_posix()] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


class TestScriptPreflight(unittest.TestCase):
    def _make_workspace(self, tmp: Path) -> tuple[Path, Path]:
        inputs = tmp / "inputs"
        outputs = tmp / "outputs"
        inputs.mkdir()
        outputs.mkdir()
        lines = ["id,y,x,g"]
        for i in range(400):
            lines.append(f"{i},{1.5 + 2.0 * (i % 7)},{i % 7},{i % 5}")
        (inputs / "panel.csv").write_text("\n".join(lines) + "\n", encoding="utf-8")
        return inputs, outputs

    def test_syntax_error_reports_exact_line(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            inputs, outputs = self._make_workspace(Path(td))
            script = outputs / "bad_syntax.py"
            script.write_text("x = 1\ny = (\n", encoding="utf-8")
            res = preflight_script(script, outputs, inputs)
            self.assertEqual(res["schema"], "killstata_script_preflight")
            self.assertEqual(res["version"], 1)
            self.assertFalse(res["ok"])
            self.assertEqual(len(res["syntaxErrors"]), 1)
            self.assertEqual(res["syntaxErrors"][0]["kind"], "syntax")
            self.assertEqual(res["syntaxErrors"][0]["line"], 2)
            self.assertIsNone(res["runtimeError"])

    def test_ast_violation_caught(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            inputs, outputs = self._make_workspace(Path(td))
            script = outputs / "bad_ast.py"
            script.write_text(
                "import warnings\nwarnings.filterwarnings('ignore')\nprint('hi')\n",
                encoding="utf-8",
            )
            res = preflight_script(script, outputs, inputs)
            self.assertFalse(res["ok"])
            self.assertEqual(res["syntaxErrors"], [])
            self.assertGreaterEqual(len(res["astFindings"]), 1)
            self.assertEqual(res["astFindings"][0]["kind"], "ast")

    def test_missing_column_runtime_error(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            inputs, outputs = self._make_workspace(Path(td))
            before = _sha256_tree(inputs)
            script = outputs / "missing_col.py"
            script.write_text(
                "import pandas as pd\n"
                "df = pd.read_csv('../inputs/panel.csv')\n"
                "print(df['nonexistent_col'].mean())\n",
                encoding="utf-8",
            )
            res = preflight_script(script, outputs, inputs, sample_rows=50)
            self.assertFalse(res["ok"])
            self.assertEqual(res["syntaxErrors"], [])
            self.assertEqual(res["astFindings"], [])
            self.assertIsNotNone(res["runtimeError"])
            assert res["runtimeError"] is not None
            self.assertIn("KeyError", res["runtimeError"]["message"])
            self.assertIn("缺少列", res["runtimeError"].get("hint", ""))
            self.assertEqual(res["runtimeError"].get("line"), 3)
            self.assertEqual(_sha256_tree(inputs), before)

    def test_valid_script_passes_and_preserves_inputs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            inputs, outputs = self._make_workspace(Path(td))
            before = _sha256_tree(inputs)
            script = outputs / "good.py"
            script.write_text(
                "import json, os\n"
                "from pathlib import Path\n"
                "import pandas as pd\n"
                "assert os.environ.get('KAUSAL_PREFLIGHT') == '1'\n"
                "df = pd.read_csv('../inputs/panel.csv')\n"
                "assert len(df) == 400, f'expected full small table (<=5000 rows), got {len(df)}'\n"
                "Path('results').mkdir(exist_ok=True)\n"
                "Path('results/main.json').write_text(json.dumps({'nobs': len(df), 'coefficients': {'names': ['x'], 'estimate': [2.0]}}))\n",
                encoding="utf-8",
            )
            res = preflight_script(script, outputs, inputs, sample_rows=50)
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["syntaxErrors"], [])
            self.assertEqual(res["astFindings"], [])
            self.assertIsNone(res["runtimeError"])
            self.assertIn("results/main.json", res["savedResults"])
            self.assertEqual(res["sampleRows"], 50)
            self.assertGreaterEqual(res["elapsedMs"], 1)
            self.assertEqual(_sha256_tree(inputs), before)

    def test_preflight_removes_no_proxy_and_sets_pythonutf8(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            inputs, outputs = self._make_workspace(Path(td))
            script = outputs / "env_check.py"
            script.write_text(
                "import os\n"
                "assert 'NO_PROXY' not in os.environ and 'no_proxy' not in os.environ\n"
                "assert os.environ.get('HTTP_PROXY') == 'http://127.0.0.1:0'\n"
                "assert os.environ.get('HTTPS_PROXY') == 'http://127.0.0.1:0'\n"
                "assert os.environ.get('PYTHONUTF8') == '1'\n"
                "print('中文UTF8正常')\n",
                encoding="utf-8",
            )
            res = preflight_script(script, outputs, inputs, sample_rows=20)
            self.assertTrue(res["ok"], res)

    def test_detect_text_encoding_incremental_64kb_and_stage_overlay_fallback(self) -> None:
        import os
        from unittest.mock import patch
        from killstata_econometrics_engine.credibility_permute import _detect_text_encoding, _stage_workdir_overlay

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            # 1. 超过 64KB 且第 65536 字节恰好截断一个 3 字节 UTF-8 中文字符，仍应识别为 utf-8 而非退回 latin-1
            p = root / "big_utf8.csv"
            prefix = b"a" * 65535 + "中".encode("utf-8") + b"\n" + b"b" * 1024
            p.write_bytes(prefix)
            self.assertEqual(_detect_text_encoding(p), "utf-8")

            # 2. 模拟 Windows (os.name == 'nt') 或无 symlink 权限 (OSError)：_stage_workdir_overlay 回退复制不崩溃
            src = root / "src_workdir"
            (src / "sub").mkdir(parents=True)
            (src / "keep.txt").write_text("ok", encoding="utf-8")
            (src / "sub" / "target.csv").write_text("x\n1\n", encoding="utf-8")

            tmp1 = root / "tmp1"
            tmp1.mkdir()
            with patch.object(os, "symlink", side_effect=OSError("WinError 1314")):
                wd1 = _stage_workdir_overlay(src, tmp1, copy_target_rel=None)
            self.assertFalse(wd1.is_symlink())
            self.assertEqual((wd1 / "keep.txt").read_text(encoding="utf-8"), "ok")

            tmp2 = root / "tmp2"
            tmp2.mkdir()
            with patch.object(os, "symlink", side_effect=OSError("WinError 1314")):
                wd2 = _stage_workdir_overlay(src, tmp2, copy_target_rel=Path("sub/target.csv"))
            self.assertEqual((wd2 / "keep.txt").read_text(encoding="utf-8"), "ok")
            self.assertEqual((wd2 / "sub" / "target.csv").read_text(encoding="utf-8"), "x\n1\n")

    def test_run_l3_mc_csv_respects_ks_meta_header_and_footer_rows(self) -> None:
        import json
        import subprocess
        import sys
        from killstata_econometrics_engine.credibility_l3 import run_l3_mc

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs_d = root / "inputs"
            outputs_d = root / "outputs"
            work_d = root / "work"
            (inputs_d / ".ks-meta").mkdir(parents=True)
            outputs_d.mkdir()
            work_d.mkdir()

            # 2 行表头 + 40 行数据 + 1 行尾注，验证 run_l3_mc 绝不把表头/尾注混入自举抽样行
            csv_path = inputs_d / "panel_meta.csv"
            rows = ["表题：多表头样本", "x,y"]
            for i in range(40):
                xv = (i - 20) / 5.0
                yv = 1.0 + 2.0 * xv + (0.05 if i % 2 == 0 else -0.05)
                rows.append(f"{xv:.4f},{yv:.4f}")
            rows.append("注：来源测试统计局")
            csv_path.write_text("\n".join(rows) + "\n", encoding="utf-8")
            (inputs_d / ".ks-meta" / "panel_meta.csv.read.json").write_text(
                json.dumps({"headerRows": 2, "footerRows": 1, "encoding": "utf-8"}),
                encoding="utf-8",
            )

            entry = outputs_d / "est.py"
            entry.write_text(
                "import csv, json, math\n"
                "from pathlib import Path\n"
                "with open('../inputs/panel_meta.csv', 'r', encoding='utf-8', newline='') as fh:\n"
                "    all_r = list(csv.reader(fh))\n"
                "assert all_r[0][0] == '表题：多表头样本', all_r[0]\n"
                "assert all_r[1] == ['x', 'y'], all_r[1]\n"
                "assert all_r[-1][0] == '注：来源测试统计局', all_r[-1]\n"
                "body = [(float(r[0]), float(r[1])) for r in all_r[2:-1]]\n"
                "n = len(body)\n"
                "mx = sum(a for a, _ in body) / n\n"
                "my = sum(b for _, b in body) / n\n"
                "sxx = sum((a - mx) ** 2 for a, _ in body)\n"
                "sxy = sum((a - mx) * (b - my) for a, b in body)\n"
                "beta = sxy / sxx\n"
                "Path('main.json').write_text(json.dumps({'converged': True, 'nobs': n, 'coefficients': {'names': ['x'], 'estimate': [beta], 'std_error': [0.05]}}), encoding='utf-8')\n",
                encoding="utf-8",
            )
            proc = subprocess.run([sys.executable, str(entry)], cwd=str(outputs_d), capture_output=True, text=True, check=False)
            self.assertEqual(proc.returncode, 0, proc.stderr)

            mc = run_l3_mc({
                "reps": 50,
                "mainResultPath": str(outputs_d / "main.json"),
                "entrypointPath": str(entry),
                "supportPaths": [],
                "inputsDir": str(inputs_d),
                "outputsDir": str(outputs_d),
                "workDir": str(work_d),
                "primaryInputPath": str(csv_path),
            })
            self.assertEqual(mc["mcStatus"], "passed", mc)
            self.assertEqual(mc["convergedRate"], 1.0)
            self.assertAlmostEqual(mc["meanEstimate"], 2.0, delta=0.1)

    def test_preflight_syncs_readonly_ks_meta_on_confirmed_xlsx(self) -> None:
        import json
        import os
        import stat
        import pandas as pd
        from killstata_econometrics_engine.credibility_permute import _sync_temp_read_meta

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs = root / "inputs"
            outputs = root / "outputs"
            meta_dir = inputs / ".ks-meta"
            meta_dir.mkdir(parents=True)
            outputs.mkdir()

            xlsx_path = inputs / "panel.xlsx"
            df_full = pd.DataFrame({
                "id": [i % 20 for i in range(200)],
                "year": [2010 + (i // 20) for i in range(200)],
                "y": [1.0 + 0.5 * i for i in range(200)],
                "x": [float(i % 7) for i in range(200)],
            })
            df_full.to_excel(xlsx_path, index=False, sheet_name="Data")
            full_bytes = xlsx_path.read_bytes()
            full_sha = hashlib.sha256(full_bytes).hexdigest()

            meta_path = meta_dir / "panel.xlsx.read.json"
            meta_path.write_text(
                json.dumps({
                    "sheet": "Data",
                    "headerRows": 1,
                    "nameRow": 1,
                    "namesMode": "row",
                    "footerRows": 0,
                    "sha256": full_sha,
                    "size": len(full_bytes),
                }),
                encoding="utf-8",
            )
            # 真实工作区中 inputs/.ks-meta/*.read.json 为 0o444 只读权限
            os.chmod(xlsx_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
            os.chmod(meta_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)

            try:
                script = outputs / "use_confirmed_xlsx.py"
                script.write_text(
                    "import json\n"
                    "from pathlib import Path\n"
                    "from killstata_econometrics_engine.tables import read_table\n"
                    "df = read_table('../inputs/panel.xlsx', cache=False, verbose=False)\n"
                    "assert len(df) == 200, len(df)\n"
                    "Path('result.json').write_text(json.dumps({'nobs': len(df), 'coefficients': {'names': ['x'], 'estimate': [1.0]}}))\n",
                    encoding="utf-8",
                )
                res = preflight_script(script, outputs, inputs, sample_rows=50)
                self.assertTrue(res["ok"], res)
                self.assertIsNone(res["runtimeError"])
                self.assertIn("result.json", res["savedResults"])

                # 强制走抽样路径时，确认 0o444 副本 .ks-meta 哈希被同步更新且 read_table 可读
                from killstata_econometrics_engine.script_preflight import _sample_data_file
                from killstata_econometrics_engine.tables import read_table

                sampled_dir = root / "sampled_xlsx_check"
                (sampled_dir / ".ks-meta").mkdir(parents=True)
                shutil_meta = sampled_dir / ".ks-meta" / "panel.xlsx.read.json"
                shutil_meta.write_text(meta_path.read_text(encoding="utf-8"), encoding="utf-8")
                os.chmod(shutil_meta, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
                try:
                    was_sub = _sample_data_file(xlsx_path, sampled_dir / "panel.xlsx", 50, full_copy_max_rows=0)
                    self.assertTrue(was_sub)
                    df_sub = read_table(sampled_dir / "panel.xlsx", cache=False, verbose=False)
                    self.assertLessEqual(len(df_sub), 50)
                finally:
                    os.chmod(shutil_meta, 0o600)

                # 直接验证 _sync_temp_read_meta 能覆写 0o444 副本元数据（不静默吞 PermissionError）
                tmp_copy = root / "tmp_copy"
                (tmp_copy / ".ks-meta").mkdir(parents=True)
                target_csv = tmp_copy / "t.csv"
                target_csv.write_text("a,b\n1,2\n", encoding="utf-8")
                ro_meta = tmp_copy / ".ks-meta" / "t.csv.read.json"
                ro_meta.write_text(json.dumps({"sha256": "0" * 64, "size": 999}), encoding="utf-8")
                os.chmod(ro_meta, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
                _sync_temp_read_meta(target_csv)
                updated = json.loads(ro_meta.read_text(encoding="utf-8"))
                self.assertEqual(updated["sha256"], hashlib.sha256(target_csv.read_bytes()).hexdigest())
                self.assertEqual(updated["size"], target_csv.stat().st_size)

                # [P1-1] 符号链接与子目录 .ks-meta 绝不穿透修改原始 0o444 只读文件
                if os.name != "nt":
                    from killstata_econometrics_engine.credibility_permute import _copy_inputs_and_code, _permute_input_inplace

                    sub_inputs = root / "sub_inputs"
                    (sub_inputs / "sub" / ".ks-meta").mkdir(parents=True)
                    sub_csv = sub_inputs / "sub" / "panel.csv"
                    sub_csv.write_text("id,y\n1,10\n2,20\n3,30\n", encoding="utf-8")
                    sub_meta = sub_inputs / "sub" / ".ks-meta" / "panel.csv.read.json"
                    orig_meta_text = json.dumps({"sha256": hashlib.sha256(sub_csv.read_bytes()).hexdigest(), "size": sub_csv.stat().st_size})
                    sub_meta.write_text(orig_meta_text, encoding="utf-8")
                    os.chmod(sub_meta, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)

                    out_src = root / "sub_outputs"
                    out_src.mkdir()
                    ep = out_src / "run.py"
                    ep.write_text("print('ok')\n", encoding="utf-8")
                    tmp_run = root / "tmp_run"
                    tmp_run.mkdir()
                    try:
                        temp_in, _, _ = _copy_inputs_and_code(
                            inputs_dir=sub_inputs, entrypoint_path=ep, support_paths=[],
                            outputs_root_src=out_src, temp_root=tmp_run, resample_rel=Path("sub/panel.csv"),
                        )
                        copied_meta = temp_in / "sub" / ".ks-meta" / "panel.csv.read.json"
                        self.assertFalse(copied_meta.is_symlink())
                        _permute_input_inplace(temp_in / "sub" / "panel.csv", seed=42)
                        self.assertEqual(stat.S_IMODE(sub_meta.stat().st_mode), 0o444)
                        self.assertEqual(sub_meta.read_text(encoding="utf-8"), orig_meta_text)

                        # 直接指向 0o444 原文件的 symlink 同样被 _sync_temp_read_meta 拒写
                        sym_dir = root / "sym_case"
                        (sym_dir / ".ks-meta").mkdir(parents=True)
                        sym_csv = sym_dir / "panel.csv"
                        sym_csv.write_text("id,y\n9,99\n", encoding="utf-8")
                        os.symlink(sub_meta, sym_dir / ".ks-meta" / "panel.csv.read.json")
                        _sync_temp_read_meta(sym_csv)
                        self.assertEqual(stat.S_IMODE(sub_meta.stat().st_mode), 0o444)
                        self.assertEqual(sub_meta.read_text(encoding="utf-8"), orig_meta_text)
                    finally:
                        os.chmod(sub_meta, 0o600)
            finally:
                os.chmod(xlsx_path, 0o600)
                os.chmod(meta_path, 0o600)


if __name__ == "__main__":
    unittest.main()
