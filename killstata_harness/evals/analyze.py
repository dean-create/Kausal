"""汇总分析：analyze.py <结果根目录...>  →  打印通过率、稳定性、口径分布、交付多次现象、耗时与 token。
只读结果目录里的 summary.json / result.json / score.json，不重新评分。
"""
import collections, json, pathlib, sys

rows = []
for root in map(pathlib.Path, sys.argv[1:]):
    for d in sorted(root.glob("*-[0-9]*")):
        if not (d / "result.json").exists():
            continue
        r = json.loads((d / "result.json").read_text(encoding="utf-8"))
        s = json.loads((d / "score.json").read_text(encoding="utf-8")) if (d / "score.json").exists() else {}
        rows.append({"dir": str(d), "case": d.name.rsplit("-", 1)[0], "res": r, "score": s})
by = collections.defaultdict(list)
for x in rows:
    by[x["case"]].append(x)
print(f"共 {len(rows)} 次运行")
print("\n按题：通过(全自动项)/次数 | 系数 | 标准误值 | 设定 | 交付复现 | 平均耗时s | 平均token")
for c, xs in sorted(by.items()):
    n = len(xs); f = lambda k: sum(1 for x in xs if x["score"].get(k))
    el = [x["res"].get("elapsedS") or 0 for x in xs]; tk = [((x["res"].get("usage") or {}).get("total") or {}).get("totalTokens") or 0 for x in xs]
    print(f"{c:22s} {f('pass_all_auto')}/{n} | {f('coef_pass')} | {f('se_pass')} | {f('spec_pass')} | {f('delivery_pass')} | {sum(el)/n:.0f} | {sum(tk)/n/1000:.0f}k")
tot = sum(1 for x in rows if x["score"].get("pass_all_auto"))
print(f"\n总体通过率（全部自动项）：{tot}/{len(rows)}")
print("\n失败项计数：")
cnt = collections.Counter(i["name"] for x in rows for i in x["score"].get("items", []) if not i["pass"])
for k, v in cnt.most_common():
    print(f"  {k}: {v}")
print("\n运行级失败：", collections.Counter(x["res"].get("failure") for x in rows if x["res"].get("failure")))
conv = collections.Counter(); declared = collections.Counter()
for x in rows:
    for i in x["score"].get("items", []):
        if i["name"] == "se_convention_declared":
            declared[i["pass"]] += 1
    for c in x["score"].get("notes", {}).get("se_conventions_matched", []) or []:
        conv[c] += 1
print("SE 口径（数值匹配到的参考口径，可多选）：", dict(conv), "| 是否声明口径：", dict(declared))
multi = [x for x in rows if len(x["score"].get("notes", {}).get("delivery_statuses", [])) > 1]
print(f"\n多次交付：{len(multi)}/{len(rows)}")
for x in multi:
    print("  ", pathlib.Path(x["dir"]).name, x["score"]["notes"]["delivery_statuses"])
print("\n稳定性（同题各次是否结果一致）：")
for c, xs in sorted(by.items()):
    print(f"  {c}: {[bool(x['score'].get('pass_all_auto')) for x in xs]}")
