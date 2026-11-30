"""skills/*/SKILL.md 里的每个 Python 代码块都要能在当前库版本上真实运行（合成数据）。
只验证代码能运行，不评价研究质量。代码块里用到的变量名是约定：df、a、b、keys、path、y、x、entity、year 等。"""
import contextlib
import io
import os
import re
import tempfile
import textwrap
import unittest
import warnings
from pathlib import Path

import numpy as np
import pandas as pd

# 进化候选的静态门禁用 KILLSTATA_SKILLS_DIR 指向“仓库技能 + 候选修改”的临时目录；默认就是仓库里的 skills。
SKILLS = Path(os.environ.get("KILLSTATA_SKILLS_DIR") or Path(__file__).resolve().parents[2] / "skills")
warnings.filterwarnings("ignore")
import matplotlib
matplotlib.use("Agg")


def blocks():
    for md in sorted(SKILLS.glob("*/SKILL.md")):
        text = md.read_text(encoding="utf-8")
        for i, m in enumerate(re.finditer(r"```python\n(.*?)```", text, re.S)):
            yield md.parent.name, i, textwrap.dedent(m.group(1))


def synthetic() -> dict:
    rng = np.random.default_rng(1)
    n, t = 60, 8
    df = pd.DataFrame({"entity": np.repeat(np.arange(n), t), "year": np.tile(np.arange(2000, 2000 + t), n)})
    df["x"] = rng.normal(size=len(df)); df["c1"] = rng.normal(size=len(df)); df["c2"] = rng.normal(size=len(df))
    df["z1"] = df.x + rng.normal(size=len(df)); df["z2"] = df.x + rng.normal(size=len(df))
    df["y"] = 2 * df.x + df.c1 + rng.normal(size=len(df))
    first = np.where(np.arange(n) % 3 == 0, 2004, 0)  # 1/3 的单位在 2004 年受处理
    df["first"] = first[df.entity]
    df["treat"] = (first[df.entity] > 0).astype(int); df["post"] = (df.year >= 2004).astype(int)
    df["rel_time"] = np.where(first[df.entity] > 0, df.year - 2004, -1)
    df["running"] = rng.uniform(-1, 1, size=len(df)); df["y_rd"] = (df.running > 0) * 1.0 + rng.normal(size=len(df)) * 0.5
    keys = ["entity", "year"]
    a = df[keys + ["x"]].copy(); b = df[keys + ["c1"]].copy()
    tmp = Path(tempfile.mkdtemp()); path = tmp / "data.xlsx"; df.to_excel(path, index=False)
    return dict(df=df, a=a, b=b, keys=keys, path=str(path), pd=pd, np=np)


class SkillSnippetTests(unittest.TestCase):
    def test_there_are_snippets(self):
        self.assertGreaterEqual(len(list(blocks())), 11)
        self.assertIn("did", {name for name, _, _ in blocks()})  # did 技能的代码也要被检查，而不是只有行内写法

    def test_every_snippet_runs(self):
        failures = []
        for skill, i, code in blocks():
            ns = synthetic(); cwd = os.getcwd(); tmp = tempfile.mkdtemp(); os.chdir(tmp)
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    exec(compile(code, f"{skill}#{i}", "exec"), ns)
            except Exception as e:  # noqa: BLE001
                failures.append(f"{skill} 第 {i + 1} 块：{type(e).__name__}: {str(e)[:200]}\n--- 代码 ---\n{code.strip()}")
            finally:
                os.chdir(cwd)
        self.assertEqual(failures, [], "\n\n".join(failures))


if __name__ == "__main__":
    unittest.main()
