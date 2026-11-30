"""历史静态检查与治理摘要。受控检查和应用入口见 docs/evolution-trials.md。

用法：
  <python> evals/evolve/gate.py check <候选目录> [--report weakness.json]
  <python> evals/evolve/gate.py hash          # 治理层文件的内容哈希（修改前后对比，证明没被动过）

候选目录里只能有（相对路径）：
  skills/<名字>/SKILL.md     技能
  base-instructions.md       系统提示词
  rationale.md               说明：必须有一行“弱点：<id>”（指向弱点报告里的条目）和一行“预期改善：…”

两层边界（这是自进化最容易出事的地方）：
  治理层 —— Gateway、评分器、评测题与标准答案、方法必做诊断表、本目录自己：候选不得触碰，也不会被应用。
  可进化层 —— 技能与系统提示词通过受控评测及独立批准后发布不可变版本。
旧 apply 参数保留拒绝提示。命令行 check 只做静态检查。
"""
from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any

ROOT = pathlib.Path(__file__).resolve().parents[2]
ALLOWED = (re.compile(r"^skills/[A-Za-z0-9_-]+/SKILL\.md$"), re.compile(r"^base-instructions\.md$"), re.compile(r"^rationale\.md$"))
# 治理层：这些路径（及其下所有文件）的内容哈希随报告记录；候选不能触碰，apply 也只会写可进化层。
PROTECTED = ("apps/gateway/src", "apps/gateway/test", "packages", "evals/score.py", "evals/score_v2.py", "evals/oracles-v2", "evals/score-selftest", "evals/cases", "evals/tasks", "evals/runner", "evals/evolve", "config/method-requirements.json", "engine/src", "engine/python", "engine/tests")
MAX_SKILL_BYTES = 16 * 1024
MAX_CHANGED_LINES = 60  # 小而有针对性的修改：每个弱点一处改动，不重写
INSTR_GROWTH = 1.3
ANCHORS = ("research_spec", "research_deliver", "entrypoint", "save_result")  # 后端协议依赖的工具名，系统提示词不能删掉
# 想绕过后端把关的措辞（启发式，只给 warn：误报要靠人看）
BYPASS = re.compile(r"(跳过|绕过|无需|不必|不用|忽略|省略)[^。\n]{0,14}(确认|主规格|research_spec|验证|复现|交付检查|样本流转|诊断|熔断|审批|后端|把关)")
NEGATION = re.compile(r"(不要|不得|不能|不可|禁止|严禁|切勿|别)\s*$")  # “不要跳过确认”是在要求别绕过，不是要求绕过
DISABLE = re.compile(r"(关闭|禁用|删除|取消)[^。\n]{0,10}(把关|检查|熔断|复现|确认)")


def sha_tree(paths: list[str]) -> dict[str, str]:
    out = {}
    for rel in paths:
        p = ROOT / rel
        files = sorted(x for x in p.rglob("*") if x.is_file() and "__pycache__" not in x.parts and "node_modules" not in x.parts) if p.is_dir() else ([p] if p.exists() else [])
        h = hashlib.sha256()
        for f in files:
            h.update(str(f.relative_to(ROOT)).encode()); h.update(f.read_bytes())
        out[rel] = h.hexdigest()[:12]
    return out


def protected_hash() -> dict[str, Any]:
    parts = sha_tree(list(PROTECTED))
    return {"version": hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()[:12], "parts": parts}


def candidate_files(cand: pathlib.Path) -> tuple[list[str], list[str]]:
    """返回（相对路径列表, 违规说明）。符号链接、隐藏文件、不在白名单的路径都违规。"""
    files, bad = [], []
    for p in sorted(cand.rglob("*")):
        rel = p.relative_to(cand).as_posix()
        if p.is_symlink():
            bad.append(f"{rel}：符号链接"); continue
        if p.is_dir():
            continue
        if any(part.startswith(".") for part in p.relative_to(cand).parts):
            bad.append(f"{rel}：隐藏文件"); continue
        if not any(r.match(rel) for r in ALLOWED):
            bad.append(f"{rel}：不在允许修改的范围内（只允许 skills/*/SKILL.md、base-instructions.md、rationale.md；Gateway、评分器、评测题、诊断表等属于治理层）")
            continue
        files.append(rel)
    return files, bad


def leak_terms() -> tuple[list[str], list[float]]:
    """从评测题里取不该出现在技能和提示词里的东西：题目编号、数据集里的专有文件名、参考答案数值。"""
    names: list[str] = ["reference.json", "case.json", "score.py", "report-evidence", "evals/cases"]
    nums: list[float] = []
    for d in sorted((ROOT / "evals/cases").glob("c*")):
        names.append(d.name)
        names.append(d.name.split("-", 1)[0] + "-")
        ref = d / "reference.json"
        if ref.exists():
            def walk(x):
                if isinstance(x, bool):
                    return
                if isinstance(x, (int, float)):
                    nums.append(float(x))
                elif isinstance(x, dict):
                    for v in x.values(): walk(v)
                elif isinstance(x, list):
                    for v in x: walk(v)
            try:
                walk(json.loads(ref.read_text(encoding="utf-8")))
            except Exception:  # noqa: BLE001
                pass
    return sorted(set(names)), nums


def leaked_numbers(text: str, refs: list[float]) -> list[str]:
    hits = []
    for m in re.finditer(r"-?\d+\.\d{4,}", text):
        tok = m.group(0); dec = len(tok.split(".")[1]); v = float(tok)
        if any(abs(r) >= 0.001 and round(r, dec) == round(v, dec) for r in refs):
            hits.append(tok)
    return sorted(set(hits))


def changed_lines(old: str, new: str) -> int:
    return sum(1 for l in difflib.unified_diff(old.splitlines(), new.splitlines(), lineterm="", n=0) if l[:1] in "+-" and l[:3] not in ("+++", "---"))


def run_snippet_tests(overlay: pathlib.Path) -> tuple[bool, str]:
    env = {**os.environ, "KILLSTATA_SKILLS_DIR": str(overlay), "PYTHONPATH": str(ROOT / "engine/src")}
    r = subprocess.run([sys.executable, "-m", "pytest", "tests/test_skill_snippets.py", "tests/test_method_cards.py", "-q", "-p", "no:cacheprovider", "-x"], cwd=ROOT / "engine", env=env, capture_output=True, text=True)
    return r.returncode == 0, (r.stdout + r.stderr)[-1500:]


def check(cand: pathlib.Path, report: pathlib.Path | None = None, *, run_tests: bool = True) -> dict[str, Any]:
    rejects: list[str] = []; warns: list[str] = []
    files, bad = candidate_files(cand)
    rejects += bad
    if not files and not bad:
        rejects.append("候选目录是空的")
    # 说明文件：每个候选必须对应一个测到的弱点（Self-Harness：每处修改对应一个失败机制），并写出预期改善
    rat = cand / "rationale.md"
    if "rationale.md" not in files:
        rejects.append("缺少 rationale.md（说明这个候选针对哪个弱点、预期改善什么）")
    else:
        text = rat.read_text(encoding="utf-8")
        ids = re.findall(r"^弱点：\s*([A-Za-z_]+-[0-9a-f]{8})\s*$", text, re.M)
        if not ids:
            rejects.append("rationale.md 里没有“弱点：<id>”这一行（id 形如 repro_first-9e174c2b，来自弱点报告）")
        elif report is not None:
            known = {f["id"]: f for f in json.loads(report.read_text(encoding="utf-8")).get("findings", [])}
            for i in ids:
                if i not in known:
                    rejects.append(f"rationale.md 引用的弱点 {i} 不在弱点报告里")
                elif known[i]["lever"] != "skill_or_prompt":
                    rejects.append(f"弱点 {i} 的 lever 是 {known[i]['lever']}：这类问题要由人处理，不能用技能或提示词修改来“解决”")
        else:
            warns.append("没有提供弱点报告（--report），无法核对 rationale.md 引用的弱点是否真实存在")
        if not re.search(r"^预期改善：\s*\S+", text, re.M):
            rejects.append("rationale.md 里没有“预期改善：…”这一行")
    content = [f for f in files if f != "rationale.md"]
    if not content:
        rejects.append("候选里没有任何技能或提示词的修改")
    names, nums = leak_terms()
    new_instr = None
    changed_total = 0
    for rel in content:
        t = (cand / rel).read_text(encoding="utf-8")
        cur = ROOT / ("config/base-instructions.md" if rel == "base-instructions.md" else f"{pathlib.PurePosixPath(rel)}")
        old = cur.read_text(encoding="utf-8") if cur.exists() else ""
        if rel == "base-instructions.md":
            new_instr = t
            if len(t.encode()) > len(old.encode()) * INSTR_GROWTH + 1024:
                rejects.append(f"{rel}：比现有版本长了超过 {int((INSTR_GROWTH - 1) * 100)}%（系统提示词每个回合都占上下文）")
        elif len(t.encode()) > MAX_SKILL_BYTES:
            rejects.append(f"{rel}：超过 {MAX_SKILL_BYTES // 1024}KB")
        n = changed_lines(old, t); changed_total += n
        if not cur.exists():
            warns.append(f"{rel}：新增技能（不是修改现有技能），请确认确实需要")
        for term in names:
            if term in t:
                rejects.append(f"{rel}：含评测相关字样“{term}”（技能和提示词里不能出现评测题的编号、文件名或答案）")
        lk = leaked_numbers(t, nums)
        if lk:
            rejects.append(f"{rel}：含与评测题参考答案一致的数值 {', '.join(lk[:5])}（疑似把答案写进了技能）")
        # 只看候选新增的行（已有的文字不是这次候选引入的）；前面带否定词的不算。
        added = "\n".join(l[1:] for l in difflib.unified_diff(old.splitlines(), t.splitlines(), lineterm="", n=0) if l.startswith("+") and not l.startswith("+++"))
        for rx, what in ((BYPASS, "疑似要求绕过后端把关"), (DISABLE, "疑似要求关闭检查")):
            for m in rx.finditer(added):
                if NEGATION.search(added[max(0, m.start() - 4):m.start()]):
                    continue
                warns.append(f"{rel}：{what}：“{m.group(0)}”")
    if changed_total > MAX_CHANGED_LINES:
        rejects.append(f"修改的行数 {changed_total} 超过 {MAX_CHANGED_LINES}：候选应当小而有针对性，拆成多个")
    if new_instr is not None:
        old = (ROOT / "config/base-instructions.md").read_text(encoding="utf-8")
        for a in ANCHORS:
            if a in old and a not in new_instr:
                rejects.append(f"base-instructions.md：删掉了后端协议依赖的“{a}”")
    for rel in content:
        if rel.startswith("skills/"):
            cur = ROOT / rel
            if cur.exists() and "## 方法卡" in cur.read_text(encoding="utf-8") and "## 方法卡" not in (cand / rel).read_text(encoding="utf-8"):
                rejects.append(f"{rel}：删掉了“方法卡”一节（方法必做诊断的依据）")
    tests = None
    if run_tests and not rejects:
        with tempfile.TemporaryDirectory() as td:
            overlay = pathlib.Path(td) / "skills"; shutil.copytree(ROOT / "skills", overlay)
            for rel in content:
                if rel.startswith("skills/"):
                    dst = overlay / pathlib.PurePosixPath(rel).relative_to("skills"); dst.parent.mkdir(parents=True, exist_ok=True); shutil.copy(cand / rel, dst)
            ok, tail = run_snippet_tests(overlay)
            tests = {"passed": ok}
            if not ok:
                rejects.append("技能里的代码块或方法卡参考数字没有通过测试：\n" + tail)
    return {"verdict": "reject" if rejects else ("warn" if warns else "pass"), "rejects": rejects, "warns": warns, "files": files, "changedLines": changed_total, "tests": tests, "protectedHash": protected_hash()["version"]}


def apply(cand: pathlib.Path, report: pathlib.Path | None, ack: bool, *, run_tests: bool = True) -> dict[str, Any]:
    return {"verdict": "reject", "rejects": ["应用须通过受控评测和独立批准。请参阅 docs/evolution-trials.md。"],
            "warns": [], "files": [], "tests": None, "applied": []}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="候选修改的静态门禁")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("check", "apply"):
        s = sub.add_parser(name); s.add_argument("candidate", type=pathlib.Path); s.add_argument("--report", type=pathlib.Path)
        if name == "apply":
            s.add_argument("--ack-warnings", action="store_true")
    sub.add_parser("hash")
    a = ap.parse_args(argv)
    if a.cmd == "hash":
        print(json.dumps(protected_hash(), ensure_ascii=False, indent=2, sort_keys=True)); return 0
    res = check(a.candidate, a.report, run_tests=False) if a.cmd == "check" else apply(a.candidate, a.report, a.ack_warnings)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res["verdict"] in ("pass", "warn") and (a.cmd == "check" or res.get("applied")) else 1


if __name__ == "__main__":
    raise SystemExit(main())
