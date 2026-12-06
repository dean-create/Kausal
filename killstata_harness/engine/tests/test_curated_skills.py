"""验证 5 项精选计量技能（Phase 4）的存在性、严格 frontmatter、开源归属与可执行代码片段。"""
import contextlib
import io
import os
import re
import tempfile
import textwrap
import unittest
from pathlib import Path

from test_skill_snippets import synthetic

SKILLS_DIR = Path(os.environ.get("KILLSTATA_SKILLS_DIR") or Path(__file__).resolve().parents[2] / "config" / "extra-skills")
CURATED_SKILLS = (
    "stata-to-python",
    "econ-writing",
    "referee-audit",
    "causal-mixtape",
    "reporting",
)
COMMAND_SKILLS = ("grill-me", "learn")


def parse_strict_frontmatter(text: str) -> tuple[dict[str, str], str]:
    lines = text.splitlines()
    if len(lines) < 4 or lines[0] != "---":
        raise AssertionError("Frontmatter must start with '---' on line 1")
    try:
        end_idx = lines.index("---", 1)
    except ValueError as exc:
        raise AssertionError("Frontmatter missing closing '---'") from exc

    meta: dict[str, str] = {}
    for raw in lines[1:end_idx]:
        if ":" not in raw:
            raise AssertionError(f"Invalid YAML frontmatter line: {raw!r}")
        key, value = raw.split(":", 1)
        key = key.strip()
        value = value.strip()
        if key in meta:
            raise AssertionError(f"Duplicate YAML key: {key}")
        meta[key] = value
    body = "\n".join(lines[end_idx + 1 :])
    return meta, body


class CuratedSkillsTests(unittest.TestCase):
    def test_all_curated_skills_exist_with_strict_frontmatter_and_attribution(self):
        for skill_name in CURATED_SKILLS:
            path = SKILLS_DIR / skill_name / "SKILL.md"
            self.assertTrue(path.is_file(), f"Missing curated skill: {path}")
            text = path.read_text(encoding="utf-8")
            meta, body = parse_strict_frontmatter(text)
            self.assertEqual(set(meta.keys()), {"name", "description"}, f"{skill_name} has extra/missing YAML keys")
            self.assertEqual(meta["name"], skill_name, f"{skill_name} frontmatter name mismatch")
            desc = meta["description"].strip().strip('"').strip("'")
            self.assertTrue(len(desc) >= 10, f"{skill_name} description too short")
            self.assertNotIn("\n", desc, f"{skill_name} description must be single-line")

            first_non_empty = next((line.strip() for line in body.splitlines() if line.strip()), "")
            self.assertTrue(
                first_non_empty.startswith("> 开源参考适配自："),
                f"{skill_name} must place open-source attribution immediately below frontmatter",
            )

    def test_command_skills_exist_with_valid_frontmatter(self):
        for skill_name in COMMAND_SKILLS:
            path = SKILLS_DIR / skill_name / "SKILL.md"
            self.assertTrue(path.is_file(), f"Missing command skill: {path}")
            text = path.read_text(encoding="utf-8")
            meta, _body = parse_strict_frontmatter(text)
            self.assertEqual(set(meta.keys()), {"name", "description"}, f"{skill_name} has extra/missing YAML keys")
            self.assertEqual(meta["name"], skill_name, f"{skill_name} frontmatter name mismatch")
            desc = meta["description"].strip().strip('"').strip("'")
            self.assertTrue(len(desc) >= 10, f"{skill_name} description too short")
            self.assertNotIn("\n", desc, f"{skill_name} description must be single-line")

    def test_curated_skill_snippets_run(self):
        for skill_name in CURATED_SKILLS:
            path = SKILLS_DIR / skill_name / "SKILL.md"
            text = path.read_text(encoding="utf-8")
            blocks = [textwrap.dedent(m.group(1)) for m in re.finditer(r"```python\n(.*?)```", text, re.S)]
            self.assertGreaterEqual(len(blocks), 1, f"{skill_name} should contain at least 1 Python snippet")
            for idx, code in enumerate(blocks):
                ns = synthetic()
                cwd = os.getcwd()
                tmp = tempfile.mkdtemp()
                os.chdir(tmp)
                try:
                    with contextlib.redirect_stdout(io.StringIO()):
                        exec(compile(code, f"{skill_name}#{idx}", "exec"), ns)
                finally:
                    os.chdir(cwd)


if __name__ == "__main__":
    unittest.main()
