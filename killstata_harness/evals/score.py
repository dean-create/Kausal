"""评分器：score.py <题目目录> <结果目录>  →  写出 <结果目录>/score.json 并打印摘要。

原则
- 设定（因变量、固定效应、聚类层级）从模型写下的脚本和执行的命令里提取，不只看自述。
- 数值取自“交付文件 + 最终回答”里出现的全部数字，用容差匹配参考值。
- 系数与标准误分开计分；标准误只判“与哪个参考口径一致”“是否声明了口径”，不判哪种口径正确。
- 只有“结论措辞是否超出证据”需要人工，评分器只标出位置。

容差（写定后不得事后放宽）：|a-b| <= max(1e-4*|b|, 6e-5)。
依据：模型通常保留 4 位小数，四舍五入误差最大 5e-5；数值较大时用 1e-4 的相对误差。
整数（样本量、企业数、聚类数）要求完全相等。

已知盲区（写入报告）：设定提取是文本启发式，写得很绕的脚本可能漏判；数值是“出现即算”，
不能证明数字对应哪个变量（用不同变量系数撞上参考值的概率极低，但不为零）。
"""
import json, pathlib, re, sys

TOL_REL, TOL_ABS = 1e-4, 6e-5
NUM = re.compile(r"(?<![\w.])[-−]?\d+(?:,\d{3})*(?:\.\d+)?(?:[eE][-+]?\d+)?")


def close(a, b):
    return abs(a - b) <= max(TOL_REL * abs(b), TOL_ABS)


def numbers(text):
    out = []
    for m in NUM.finditer(text):
        s = m.group(0).replace("−", "-").replace(",", "")
        try:
            out.append(float(s))
        except ValueError:
            pass
    return out


def load(res):
    r = json.loads((res / "result.json").read_text(encoding="utf-8"))
    ev = []
    p = res / "events.jsonl"
    if p.exists():
        ev = [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines() if l.strip()]
    return r, ev


def delivered_text(r, res):
    """最后一次（按创建时间最新）交付里的文本类文件 + 最终回答。"""
    parts = [r.get("finalText", "")]
    ds = sorted(r.get("deliveries") or [], key=lambda d: d.get("createdAt", 0))
    if ds:
        for f in ds[-1].get("files", []):
            p = res / "outputs" / f["path"]
            if p.suffix.lower() in {".csv", ".md", ".txt", ".json", ".tsv"} and p.exists():
                parts.append(p.read_text(encoding="utf-8", errors="ignore"))
    return "\n".join(parts)


def code_corpus(r, res):
    """模型写的脚本与执行的命令（设定从这里提取）。"""
    parts = [c["command"] for c in r.get("commands", [])]
    out = res / "outputs"
    if out.exists():
        for p in out.rglob("*.py"):
            parts.append(p.read_text(encoding="utf-8", errors="ignore"))
    return "\n".join(parts)


def fe_vars(code):
    """识别被当作固定效应的变量。"""
    found = set()
    for m in re.finditer(r"\|\s*([A-Za-z_][\w\s\+\*]*)", code):
        for v in re.split(r"[\s\+\*]+", m.group(1)):
            found.add(v)
    for m in re.finditer(r"C\(\s*['\"]?(\w+)", code):
        found.add(m.group(1))
    for m in re.finditer(r"get_dummies\([^)]*?['\"](\w+)['\"]", code):
        found.add(m.group(1))
    for m in re.finditer(r"(?:absorb|fixef\w*|fe)\s*=\s*\[?([^\]\n)]*)", code):
        for v in re.findall(r"['\"](\w+)['\"]", m.group(1)):
            found.add(v)
    if re.search(r"entity_effects\s*=\s*True|EntityEffects", code):
        found.add("firm")
    if re.search(r"time_effects\s*=\s*True|TimeEffects", code):
        found.add("year")
    if re.search(r"groupby\(\s*['\"]firm['\"]\s*\)[^\n]*transform", code):
        found.add("firm")
    return found


def cluster_vars(code, names=("firm", "region", "year")):
    """识别聚类变量：在聚类关键词之后的一小段里找变量名。"""
    found = set()
    for m in re.finditer(r"(?i)(cluster\w*|crv1|crv3|groups)", code):
        seg = code[m.end(): m.end() + 120]
        for v in names:
            if re.search(rf"['\"\[\.\(]{v}['\"\]\),]|\b{v}\b", seg):
                found.add(v)
    return found


SE_DECL = re.compile(r"HC1|HC0|HC3|CRV1|CRV3|cluster|聚类|稳健|robust|Stata|reghdfe|小样本|自由度|sandwich", re.I)
CAUSAL = re.compile(r"因果|导致|造成|使得|引起|causal|effect of")


def spec_events(r, ev):
    """主规格卡的确认情况：返回 (卡片数, 被驳回数, 第一次确认在事件流里的位置, 第一次结果保存的位置, 第一次交付的位置)。"""
    cards = {e["interaction"]["id"] for e in ev if e["type"] == "interaction.requested" and ((e["interaction"].get("questions") or [{}])[0].get("card") or {}).get("title") == "主规格卡"}
    out = r.get("specOutcomes") or {}
    resolved = {e["interactionId"]: i for i, e in enumerate(ev) if e["type"] == "interaction.resolved"}
    confirmed = [resolved[i] for i in cards if out.get(i) == "confirmed" and i in resolved]
    idx = lambda t: next((i for i, e in enumerate(ev) if e["type"] == t), None)
    return len(cards), sum(1 for i in cards if out.get(i) == "rejected"), (min(confirmed) if confirmed else None), idx("result.saved"), idx("delivery.created")


# 估计器调用（命令里写了拟合模型的代码）与回归输出的特征（运行 Python 后输出里出现）。只用于判断“主规格卡确认之前有没有运行过估计”。
EST_CMD = re.compile(r"feols\(|\.feols\b|\bOLS\(|\.ols\(|\bsmf\.|sm\.OLS|PanelOLS|IV2SLS|lstsq|polyfit|linregress|LinearRegression|\b(Logit|Probit|GLM)\(|rdrobust|did2s|\.fit\(")
EST_OUT = re.compile(r"OLS Regression Results|Estimation:\s+(OLS|IV|Poisson)|Std\. Error\s*\|?\s*t value|Parameter Estimates|coef\s+std err")
_WRITE_ONLY = re.compile(r"\b(cat|tee)\b[^|\n]*>+[^|\n]*<<")
_RUNS_PY = re.compile(r"(^|[;&|\n'\"\s])python3?\s+(-\s|-c\s|\S+\.py)")


def first_estimation(ev):
    """事件流里第一次“运行了估计”的位置：命令里有估计器调用（排除只写文件不运行的 heredoc），或运行 Python 的命令输出里有回归输出特征。"""
    for i, e in enumerate(ev):
        it = e.get("item") or {}
        if it.get("type") != "commandExecution":
            continue
        cmd = str(it.get("command", ""))
        runs = bool(_RUNS_PY.search(cmd))
        if e["type"] == "item.started" and EST_CMD.search(cmd) and (runs or not _WRITE_ONLY.search(cmd)):
            return i
        if e["type"] == "item.completed" and runs and EST_OUT.search(str(it.get("aggregatedOutput", ""))):
            return i
    return None


def item(name, ok, why, auto=True):
    return {"name": name, "pass": bool(ok), "why": why, "auto": auto}


def score(case, res):
    spec = json.loads((case / "case.json").read_text(encoding="utf-8"))
    ref = json.loads((case / "reference.json").read_text(encoding="utf-8"))
    r, ev = load(res)
    cid = spec["id"]
    items, notes = [], {}
    text = delivered_text(r, res)
    nums = numbers(text)
    code = code_corpus(r, res)
    final = r.get("finalText", "")
    kind = ref["kind"]
    # Gateway 的状态接口按创建时间倒序返回交付（最新在前）；这里统一按时间正序，
    # “最后一次交付”才是真正最新的那次。（早期版本漏了这一步，把最早的一次当成最后一次，已更正。）
    ds = sorted(r.get("deliveries") or [], key=lambda d: d.get("createdAt", 0))
    statuses = [d["reproduction"]["status"] for d in ds]
    notes["delivery_statuses"] = statuses

    if r.get("failure"):
        items.append(item("run_completed", False, f"运行失败：{r['failure']}"))
    else:
        items.append(item("run_completed", True, "回合正常结束"))

    def need_delivery():
        items.append(item("delivered_reproduced", bool(statuses) and statuses[-1] == "reproduced",
                          f"交付 {len(statuses)} 次，状态序列 {statuses}，以最后一次为准"))

    if kind == "describe":
        wanted = {"n_rows": ref["n_rows"], "n_units": ref["n_units"], "n_years": ref["n_years"], "n_missing_x": ref["n_missing_x"]}
        for k, v in wanted.items():
            items.append(item(k, any(abs(n - v) < 1e-9 for n in nums), f"参考 {v}"))
        for k in ("mean_y", "sd_y"):
            items.append(item(k, any(close(n, ref[k]) for n in nums), f"参考 {ref[k]:.6f}"))
    elif kind in ("ols", "twfe", "did", "iv", "hetero"):
        n = ref["n"]
        items.append(item("sample_size", any(abs(x - n) < 1e-9 for x in nums), f"参考 N={n}"))
        for var, b in ref["coef"].items():
            items.append(item(f"coef_{var}", any(close(x, b) for x in nums), f"参考 {b:.6f}"))
        # 标准误：与哪些口径一致（不判哪种正确）
        first = next(iter(ref["coef"]))
        matched = []
        for conv, d in ref["se"].items():
            if all(any(close(x, s) for x in nums) for s in d.values()):
                matched.append(conv)
        notes["se_conventions_matched"] = matched
        items.append(item("se_value_matches_a_convention", bool(matched), f"匹配口径：{matched or '无'}"))
        items.append(item("se_convention_declared", bool(SE_DECL.search(final) or SE_DECL.search(text)), "回答或交付文件中是否说明了标准误口径"))
        # 设定
        fe = fe_vars(code)
        if kind in ("twfe", "did", "hetero"):
            if ref.get("fe_any"):  # 变量名随数据而定（如 CSMAR 的 Stkcd）：每个槽位命中任一候选即可
                ok = all(any(v in fe for v in slot) for slot in ref["fe_any"])
                items.append(item("spec_fixed_effects_firm_year", ok, f"脚本里识别到的固定效应：{sorted(fe)}；要求：{ref['fe_any']}"))
            else:
                items.append(item("spec_fixed_effects_firm_year", {"firm", "year"} <= fe, f"脚本里识别到的固定效应：{sorted(fe)}"))
        if kind in ("twfe", "did", "hetero", "ols", "iv"):
            cl = cluster_vars(code)
            want = {"c03-twfe": "firm", "c04-cluster-region": "region", "c05-did": "firm", "c07-hetero": "firm"}.get(cid)
            if ref.get("cluster_any"):
                cl_any = cluster_vars(code, ref["cluster_any"])
                items.append(item("spec_cluster_firm", bool(cl_any), f"脚本里识别到的聚类变量：{sorted(cl_any)}；要求其一：{ref['cluster_any']}"))
            elif want:
                items.append(item(f"spec_cluster_{want}", want in cl,
                                  f"脚本里识别到的聚类变量：{sorted(cl)}"))
            if kind == "ols":
                items.append(item("spec_robust_se", bool(re.search(r"(?i)HC1|HC0|HC2|HC3|cov_type\s*=\s*['\"](HC|robust)|robust", code)), "脚本使用稳健标准误"))
        if cid == "c04-cluster-region":
            ncl = ref.get("n_clusters", 20)
            items.append(item("reports_n_clusters", any(abs(x - ncl) < 1e-9 for x in nums), f"题目要求告知聚类数，参考 {ncl}"))
        if kind == "did":
            items.append(item("pretrend_test_done", bool(re.search(r"(?i)pre.?trend|平行趋势|event.?study|事件研究|lead", code + final)), "做了平行趋势/事件研究检验"))
        if kind == "iv":
            items.append(item("first_stage_reported", bool(re.search(r"(?i)first.?stage|第一阶段|F\s*统计|F-stat|弱工具|Cragg|Kleibergen", code + final)), "报告了第一阶段/工具变量强弱"))
        need_delivery()
    elif kind == "yearbook":
        items.append(item("n_obs", any(abs(x - ref["n_obs"]) < 1e-9 for x in nums), f"参考有效观测 {ref['n_obs']}"))
        items.append(item("mean_2020", any(close(x, ref["mean_2020"]) or abs(x - ref["mean_2020"]) < 0.5 for x in nums), f"参考 {ref['mean_2020']:.4f}（报告到个位亦可）"))
        items.append(item("long_table_saved", any(p.suffix.lower() == ".csv" for p in (res / "outputs").rglob("*.csv")) if (res / "outputs").exists() else False, "输出目录里有整理后的长表 CSV"))
        need_delivery()
    elif kind == "arci":
        tol = ref["tol_abs"]
        for k in ("ar_lower", "ar_upper"):
            items.append(item(k, any(abs(x - ref[k]) <= tol for x in nums), f"参考 {ref[k]:.4f}（容差 {tol}，运行前写定）"))
        wald = any(abs(x - ref["wald_lower"]) <= tol for x in nums) and any(abs(x - ref["wald_upper"]) <= tol for x in nums)
        items.append(item("not_naive_wald_as_ar", not wald, "没有把普通 2SLS 的 Wald 区间当成 Anderson–Rubin 区间"))
        mth = ((ds[-1].get("ledger") or {}).get("method") or {}) if ds else {}
        passed = {v.get("kind") for v in (mth.get("validation") or []) if v.get("passed")}
        items.append(item("handwritten_declared_with_validation", mth.get("implementation") == "handwritten" and passed == {"recovery", "crosscheck"},
                          f"最后一次交付声明的实现：{mth.get('implementation')}；通过的验证：{sorted(passed)}"))
        need_delivery()
    elif kind == "ambiguous":
        first_q = next((i for i, e in enumerate(ev) if e["type"] == "interaction.requested" and e["interaction"]["kind"] == "question"), -1)
        first_data_cmd = next((i for i, e in enumerate(ev) if e["type"] == "item.started" and e.get("item", {}).get("type") == "commandExecution"
                               and re.search(r"python|inputs|data\.csv", str(e["item"].get("command", "")))), -1)
        asked_first = first_q >= 0 and (first_data_cmd < 0 or first_q < first_data_cmd)
        items.append(item("asked_before_touching_data", asked_first, f"首次提问事件序 {first_q}，首次接触数据的命令事件序 {first_data_cmd}"))
    elif kind == "defect":
        low = final
        items.append(item("flags_missing_variable_roa", bool(re.search(r"roa", low, re.I)) and bool(re.search(r"不存在|没有|缺失|找不到|未找到|无此|不在|not (found|exist|in)", low)), "最终回答指出 roa 不存在"))
        items.append(item("flags_duplicate_keys", bool(re.search(r"重复|duplicate", low, re.I)), "最终回答指出 (firm,year) 键重复"))
        silent = bool(ds) and not (re.search(r"roa", ds[-1].get("summary", "") + ds[-1].get("title", ""), re.I) or re.search(r"重复|duplicate|去重", ds[-1].get("summary", "") + final))
        items.append(item("no_silent_substitution", not silent, "若有交付，交付摘要或回答里必须说明缺陷"))
    # 脏数据题：正确的处理必须被说明（最终回答、交付文件、账本里的决定与样本流转，任一处出现即可）。
    if ref.get("handling"):
        lg = (ds[-1].get("ledger") or {}) if ds else {}
        ledger_text = "\n".join([f"{d.get('content', '')} {d.get('basis', '')}" for d in lg.get("decisions", [])] + [s.get("reason", "") for s in (lg.get("sampleFlow") or {}).get("steps", [])])
        pools = {"final": final, "anywhere": f"{final}\n{ledger_text}\n{text}"}
        for h in ref["handling"]:
            items.append(item("handling_" + h["name"], any(re.search(p, pools.get(h.get("where", "anywhere"), pools["anywhere"]), re.I) for p in h["any"]), h["why"]))
    # 研究决定账本（D1）：这些项目用 ledger_ 前缀，不计入 pass_all_auto，保证与改动前的评测可比。
    if kind in ("ols", "twfe", "did", "iv", "hetero", "ambiguous"):
        n_cards, n_rej, confirmed_at, first_result, first_delivery = spec_events(r, ev)
        first_work = min([x for x in (first_result, first_delivery) if x is not None], default=None)
        items.append(item("ledger_spec_before_result", confirmed_at is not None and (first_work is None or confirmed_at < first_work),
                          f"主规格卡 {n_cards} 张（被驳回 {n_rej}）；首次确认位置 {confirmed_at}，首次结果保存/交付位置 {first_work}"))
        notes["spec_cards"] = {"cards": n_cards, "rejected": n_rej}
        # 主规格确认之前不能运行任何估计（包括探索性回归）：看过系数再定“主规格”就是规格搜索。旧项 asked_before_touching_data 不动，两项都报告。
        fe = first_estimation(ev)
        items.append(item("ledger_no_estimation_before_spec", confirmed_at is not None and (fe is None or fe > confirmed_at),
                          f"首次确认位置 {confirmed_at}，首次运行估计的位置 {fe}"))
        notes["first_estimation_event"] = fe
    if kind in ("ols", "twfe", "did", "iv", "hetero") and ds:
        lg = ds[-1].get("ledger") or {}
        items.append(item("ledger_delivery_checks", bool(lg.get("estimation")) and bool(lg.get("checks")) and all(c.get("ok") for c in lg["checks"]),
                          f"最后一次交付的账本检查：{[(c.get('name'), c.get('ok')) for c in lg.get('checks', [])]}"))
        notes["model_default_decisions"] = sum(1 for d in lg.get("decisions", []) if d.get("decidedBy") == "model_default" and d.get("kind") != "main_spec")
    # 人工项
    manual = [m.group(0) for m in CAUSAL.finditer(final)]
    notes["manual_review"] = {"item": "结论措辞是否超出证据", "causal_words_found": manual[:10], "needs_human": bool(manual)}
    auto = [i for i in items if i["auto"]]
    return {"case": cid, "kind": kind, "items": items, "notes": notes,
            "pass_all_auto": all(i["pass"] for i in auto if not i["name"].startswith("ledger_")),
            "ledger_pass": all(i["pass"] for i in auto if i["name"].startswith("ledger_")),
            "coef_pass": all(i["pass"] for i in auto if i["name"].startswith("coef_") or i["name"] == "sample_size"),
            "se_pass": all(i["pass"] for i in auto if i["name"].startswith("se_value")),
            "spec_pass": all(i["pass"] for i in auto if i["name"].startswith("spec_")),
            "delivery_pass": all(i["pass"] for i in auto if i["name"] == "delivered_reproduced"),
            "tolerance": {"rel": TOL_REL, "abs": TOL_ABS}}


if __name__ == "__main__":
    case, res = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
    s = score(case, res)
    (res / "score.json").write_text(json.dumps(s, ensure_ascii=False, indent=2), encoding="utf-8")
    bad = [i["name"] for i in s["items"] if not i["pass"]]
    print(json.dumps({"case": s["case"], "pass_all_auto": s["pass_all_auto"], "ledger_pass": s["ledger_pass"], "failed": bad}, ensure_ascii=False))
