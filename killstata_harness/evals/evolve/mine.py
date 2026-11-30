"""弱点挖掘：把评测运行目录和 Gateway 的结果记录汇总成“弱点报告”，给人（或提案者）看哪里反复出问题。

用法：<python> evals/evolve/mine.py --grouped-v2 selection.json [--out <输出目录>]
兼容：<python> evals/evolve/mine.py --legacy <运行目录根...> [--outcomes <jsonl文件或目录>...] [--out <输出目录>]
  运行目录根：下面每个子目录有 result.json（可选 score.json），如 evals/report-evidence/e1-933ae4ca。
  --outcomes：Gateway 写的 outcomes/<线程>.jsonl（真实使用的记录）。
只读已有产物，不调用任何模型；输出不含时间戳，同样的输入得到逐字节相同的报告。

每条弱点有稳定的 id（类别 + 签名哈希）和 lever：
  skill_or_prompt   技能或系统提示词有可能改善（可进化层）
  environment       沙箱环境或引擎（要人来改，不进自动提案范围）
  backend           Gateway 的把关或熔断（治理层，永远不由提案修改）
只统计名称、计数与我们自己生成的原因文字；不引用模型的正文、提示词或数据内容；字符串限长并脱敏。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import re
import statistics
import sys
from collections import Counter, defaultdict
from typing import Any

SECRET = re.compile(r"sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{20,}")
LEVERS = ("skill_or_prompt", "environment", "backend")


def red(s: Any, n: int = 160) -> str:
    return SECRET.sub("<密钥>", str(s))[:n]


def signature(s: str) -> str:
    """把一条原因归一：数字、十六进制、路径统一抹掉，这样“同一种问题”能被归到一起。"""
    t = re.sub(r"0x[0-9a-f]+", "#", str(s).strip().lower())
    t = re.sub(r"(?:/[\w.@+~-]+){2,}", "<path>", t)
    t = re.sub(r"\d+", "#", t)
    return re.sub(r"\s+", " ", t)[:90]


def fid(category: str, sig: str) -> str:
    return f"{category}-{hashlib.sha1(sig.encode('utf-8')).hexdigest()[:8]}"


def read_json(p: pathlib.Path) -> Any:
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001  坏文件当作没有
        return None


def iter_runs(roots: list[pathlib.Path]):
    for root in roots:
        for d in sorted(p for p in root.iterdir() if p.is_dir()):
            res = read_json(d / "result.json")
            if not isinstance(res, dict):
                continue
            case = str(res.get("id") or d.name.rsplit("-", 1)[0])
            yield {"name": f"{root.name}/{d.name}", "case": case, "result": res, "score": read_json(d / "score.json") or {}}


def iter_outcomes(paths: list[pathlib.Path]):
    files: list[pathlib.Path] = []
    for p in paths:
        files += sorted(p.rglob("*.jsonl")) if p.is_dir() else [p]
    for f in files:
        for line in f.read_text(encoding="utf-8").splitlines():
            if line.strip():
                try:
                    yield json.loads(line)
                except Exception:  # noqa: BLE001
                    continue


class Findings:
    def __init__(self):
        self.items: dict[str, dict[str, Any]] = {}

    def add(self, category: str, label: str, lever: str, run: str, sig: str | None = None, example: str | None = None, version: str = "unknown"):
        assert lever in LEVERS
        key = fid(category, sig or label)
        f = self.items.setdefault(key, {"id": key, "category": category, "label": red(label, 120), "lever": lever, "count": 0, "byVersion": {}, "runs": [], "examples": []})
        f["count"] += 1
        f["byVersion"][version] = f["byVersion"].get(version, 0) + 1
        if run not in f["runs"]:
            f["runs"].append(run)
        if example and len(f["examples"]) < 3 and example not in f["examples"]:
            f["examples"].append(red(example))

    def result(self):
        out = sorted(self.items.values(), key=lambda f: (-f["count"], f["id"]))
        for f in out:
            f["runs"] = sorted(f["runs"])[:20]; f["byVersion"] = dict(sorted(f["byVersion"].items()))
        return out


def first_delivery(res: dict) -> dict | None:
    ds = sorted(res.get("deliveries") or [], key=lambda d: d.get("createdAt", 0))
    return ds[0] if ds else None


def repro_lever(result: str, path: str) -> str:
    # 手写文件“没生成”→ 提示词/技能可改；字节不同（可能是数值不确定）→ 先查环境；复现脚本直接失败 → 提示词/技能
    return "environment" if result == "mismatch" and re.search(r"\.(json|csv)$", path) else "skill_or_prompt"


def mine(runs: list[dict], outcomes: list[dict]) -> dict:
    F = Findings()
    metrics: dict[str, Any] = {"runs": len(runs), "passed": 0, "firstDeliveryReproduced": 0, "withDelivery": 0, "extraDeliveries": 0}
    tokens: dict[str, list[tuple[int, str]]] = defaultdict(list)
    versions: Counter = Counter()
    vers_by_run: dict[str, str] = {}
    for r in runs:
        res, sc, name = r["result"], r["score"], r["name"]
        ver = str((res.get("codeVersion") or {}).get("head") or "unknown"); versions[ver] += 1; vers_by_run[name] = ver
        if sc.get("pass_all_auto"):
            metrics["passed"] += 1
        for it in sc.get("items") or []:
            if not it.get("pass"):
                n = str(it.get("name"))
                lever = "backend" if n == "run_completed" else "skill_or_prompt"
                F.add("score_item", f"评分项没过：{n}", lever, name, sig=n, example=f"{r['case']}：{it.get('why')}", version=ver)
        if res.get("failure"):
            F.add("run_failure", f"运行失败：{signature(res['failure'])[:60]}", "backend" if str(res["failure"]).startswith(("timeout", "runner_error")) else "skill_or_prompt", name, sig=signature(res["failure"]), version=ver)
        ds = sorted(res.get("deliveries") or [], key=lambda d: d.get("createdAt", 0))
        if ds:
            metrics["withDelivery"] += 1
            metrics["extraDeliveries"] += len(ds) - 1
            rep = (ds[0].get("reproduction") or {})
            if rep.get("status") == "reproduced":
                metrics["firstDeliveryReproduced"] += 1
            else:
                bad = [f for f in rep.get("files") or [] if f.get("result") in ("mismatch", "missing")]
                for f in bad[:8]:
                    ext = pathlib.PurePosixPath(str(f.get("path"))).suffix or str(f.get("path"))
                    F.add("repro_first", f"首次交付复现：{f.get('result')} {ext} 文件", repro_lever(f.get("result"), str(f.get("path"))), name, sig=f"{f.get('result')}:{ext}", example=f"{r['case']}：{f.get('result')}:{f.get('path')}", version=ver)
                if not bad:
                    F.add("repro_first", f"首次交付复现：{rep.get('status')}", "skill_or_prompt", name, sig=f"status:{rep.get('status')}", example=f"{r['case']}：{rep.get('reason')}", version=ver)
            if len(ds) > 1:
                F.add("extra_delivery", "同一研究交付了多次（返工）", "skill_or_prompt", name, sig="extra", example=f"{r['case']}：{len(ds)} 次交付", version=ver)
        t = (res.get("usage") or {}).get("total", {}).get("totalTokens")
        if isinstance(t, int):
            tokens[r["case"]].append((t, name))
    seen_thread: set[str] = set()
    for o in sorted(outcomes, key=lambda x: x.get("at", 0)):
        k, th = o.get("kind"), str(o.get("threadId"))
        run = f"outcomes/{th[:8]}"; ver = str(o.get("harnessVersion") or "unknown")
        if k == "delivery_refused":
            F.add("delivery_refused", f"交付被拒：{signature(o.get('reason', ''))[:70]}", "skill_or_prompt", run, sig=signature(o.get("reason", "")), example=o.get("reason"), version=ver)
        elif k == "turn_halted":
            F.add("halted", f"回合被熔断：{o.get('haltKind')}", "backend", run, sig=str(o.get("haltKind")), example=o.get("message"), version=ver)
        elif k == "delivery_created" and th not in seen_thread:
            seen_thread.add(th)
            if o.get("reproduction") != "reproduced":
                for bf in (o.get("badFiles") or [])[:8]:
                    res_, _, p = str(bf).partition(":")
                    ext = pathlib.PurePosixPath(p).suffix or p
                    F.add("repro_first", f"首次交付复现：{res_} {ext} 文件", repro_lever(res_, p), run, sig=f"{res_}:{ext}", example=bf, version=ver)
    cost = []
    for case, rows in sorted(tokens.items()):
        vals = [t for t, _ in rows]
        med = statistics.median(vals)
        cost.append({"case": case, "runs": len(vals), "medianTokens": int(med), "maxTokens": max(vals)})
        if len(vals) >= 2:
            for t, name in rows:
                if t > 2 * med:
                    F.add("cost_outlier", "token 超过同题中位数 2 倍", "skill_or_prompt", name, sig="cost", example=f"{case}: {t} vs 中位数 {int(med)}", version=vers_by_run.get(name, "unknown"))
    metrics["byCodeVersion"] = dict(sorted(versions.items()))
    return {"schema": "weakness_report", "version": 1, "metrics": metrics, "cost": cost, "findings": F.result()}


def render_md(rep: dict) -> str:
    m = rep["metrics"]
    lines = ["# 弱点报告", "",
             f"- 运行 {m['runs']} 次，自动评分通过 {m['passed']} 次；有交付 {m['withDelivery']} 次，其中首次交付直接复现 {m['firstDeliveryReproduced']} 次，多交付（返工）合计 {m['extraDeliveries']} 次。",
             f"- 被测代码版本：{', '.join(f'{k}×{v}' for k, v in m['byCodeVersion'].items()) or '无'}", "",
             "说明：这只是汇总与线索，不是结论；样本越少越不可靠。**不同代码版本的运行会混在一起统计，用“按版本”列区分；已经修掉的问题只会出现在旧版本里。评测工具自身出错的运行（如应答规则无法编译导致的超时）也会被当作普通运行，请不要把它们放进输入目录。**lever 表示谁有可能改善它：skill_or_prompt 可进候选修改，environment 与 backend 要由人处理（治理层不由提案修改）。", "",
             "| id | 类别 | 描述 | lever | 次数 | 按版本 | 例子 |", "|---|---|---|---|---:|---|---|"]
    for f in rep["findings"]:
        lines.append(f"| {f['id']} | {f['category']} | {f['label']} | {f['lever']} | {f['count']} | {', '.join(f'{k}×{v}' for k, v in f['byVersion'].items())} | {'；'.join(f['examples'])[:120].replace('|', '/')} |")
    if rep["cost"]:
        lines += ["", "| 题 | 运行数 | token 中位数 | token 最大 |", "|---|---:|---:|---:|"] + [f"| {c['case']} | {c['runs']} | {c['medianTokens']} | {c['maxTokens']} |" for c in rep["cost"]]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="弱点挖掘（只读，不调用模型）")
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--grouped-v2", type=pathlib.Path, help="按显式选择的pin链分组；缺来源保留unknown，不执行所选代码")
    mode.add_argument("--legacy", action="store_true", help="显式兼容旧混版本统计；不是严格成功率或实际费用")
    ap.add_argument("roots", nargs="*", type=pathlib.Path)
    ap.add_argument("--outcomes", nargs="*", type=pathlib.Path, default=[])
    ap.add_argument("--out", type=pathlib.Path)
    a = ap.parse_args(argv)
    if a.grouped_v2:
        if a.roots or a.outcomes:
            ap.error("--grouped-v2不能混用旧运行目录或--outcomes")
        import mine_v2
        try:
            rep = mine_v2.grouped(a.grouped_v2)
        except mine_v2.MineInputError as error:
            ap.error("分组输入拒绝："+error.code)
        markdown = mine_v2.render_md(rep)
    else:
        runs = list(iter_runs(a.roots))
        outcomes = list(iter_outcomes(a.outcomes))
        rep = mine(runs, outcomes)
        markdown = render_md(rep)
    if a.out:
        a.out.mkdir(parents=True, exist_ok=True)
        (a.out / "weakness.json").write_text(json.dumps(rep, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        (a.out / "weakness.md").write_text(markdown, encoding="utf-8")
    sys.stdout.write(markdown)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
