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
                "import json\n"
                "from pathlib import Path\n"
                "import pandas as pd\n"
                "df = pd.read_csv('../inputs/panel.csv')\n"
                "assert len(df) <= 50, f'expected sampled rows, got {len(df)}'\n"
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


if __name__ == "__main__":
    unittest.main()
