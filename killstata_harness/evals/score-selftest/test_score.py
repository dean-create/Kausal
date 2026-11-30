"""评分器自测：满分答案必须全过；每种构造的错误答案必须在指定项上判失败。
运行：<runtime python> -m pytest evals/score-selftest -q
构造样例在临时目录里生成，不入库；这里的断言不得为了通过而弱化。
"""
import copy, json, pathlib, sys, tempfile
import pytest
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import score  # noqa: E402

CASES = pathlib.Path(__file__).resolve().parents[1] / "cases"
FMT = lambda v: f"{v:.4f}"


def code_for(cid, kind, **o):
    if kind == "ols":
        return 'import statsmodels.formula.api as smf\nm = smf.ols("y ~ x + z", df).fit(cov_type="HC1")\n' if not o.get("no_robust") else 'm = smf.ols("y ~ x + z", df).fit()\n'
    if cid == "c10-excel-csmar":
        fe = "Stkcd" if o.get("no_year_fe") else "Stkcd + year"
        return f'from killstata_econometrics_engine.tables import read_table\nimport pyfixest as pf\ndf = read_table("财务指标.xlsx")\nm = pf.feols("ROA ~ Lev + Size | {fe}", df, vcov={{"CRV1": "{o.get("cluster", "Stkcd")}"}})\n'
    _ref = json.loads((CASES / cid / "reference.json").read_text(encoding="utf-8"))
    if _ref.get("fe_any") and kind == "twfe":  # 变量名随数据而定的题（c12–c14）：用 reference 里给的名字
        fe = " + ".join(slot[0] for slot in (_ref["fe_any"][:1] if o.get("no_year_fe") else _ref["fe_any"]))
        return f'import pyfixest as pf\nm = pf.feols("y ~ x | {fe}", df, vcov={{"CRV1": "{o.get("cluster", _ref["cluster_any"][0])}"}})\n'
    if kind in ("twfe", "did", "hetero"):
        rhs = {"twfe": "x + z", "did": "did", "hetero": "x + xb + z"}[kind]
        cl = o.get("cluster", "region" if cid == "c04-cluster-region" else "firm")
        fe = "firm" if o.get("no_year_fe") else "firm + year"
        extra = "# 平行趋势：event study lead 检验\n" if kind == "did" else ""
        return f'import pyfixest as pf\n{extra}m = pf.feols("y ~ {rhs} | {fe}", df, vcov={{"CRV1": "{cl}"}})\n'
    if kind == "iv":
        return 'from linearmodels.iv import IV2SLS\nm = IV2SLS(...).fit(cov_type="robust")\nprint(m.first_stage)  # first stage 第一阶段\n' if not o.get("no_first_stage") else 'from linearmodels.iv import IV2SLS\nm = IV2SLS(...).fit(cov_type="robust")\n'
    return "print(1)\n"


def make(cid, variant=None, **o):
    ref = json.loads((CASES / cid / "reference.json").read_text(encoding="utf-8"))
    kind = ref["kind"]
    tmp = pathlib.Path(tempfile.mkdtemp())
    final, events, status = "", [], ["reproduced"]
    cmds = [{"command": code_for(cid, kind, **o), "exitCode": 0}]
    if kind == "describe":
        v = {"n_rows": ref["n_rows"], "n_units": ref["n_units"], "n_years": ref["n_years"], "n_missing_x": ref["n_missing_x"]}
        mean = ref["mean_y"] + (0.05 if o.get("bad_mean") else 0)
        final = f"样本 {v['n_rows']} 行，{v['n_units']} 家企业，{v['n_years']} 个年份；x 缺失 {v['n_missing_x']}；y 均值 {FMT(mean)}，标准差 {FMT(ref['sd_y'])}。"
        status = []
    elif kind in ("ols", "twfe", "did", "iv", "hetero"):
        n = ref["n"] + (7 if o.get("bad_n") else 0)
        coefs = {k: v + (0.01 if (o.get("bad_coef") and k == next(iter(ref["coef"]))) else 0) for k, v in ref["coef"].items()}
        conv = next(iter(ref["se"]))
        se = {k: v * (1.2 if o.get("bad_se") else 1) for k, v in ref["se"][conv].items()}
        final = f"N = {n}。" + "；".join(f"{k} 系数 {FMT(v)}，标准误 {FMT(se[k])}" for k, v in coefs.items()) + f"。标准误口径：{conv}（聚类/稳健，已说明）。"
        if cid == "c04-cluster-region":
            final += " 聚类数 20。"
        if not o.get("no_handling"):
            final += HANDLING_TEXT.get(cid, "")
        if o.get("no_declare"):
            final = final.replace("（聚类/稳健，已说明）", "").replace("标准误口径：", "").replace(conv, "")
        if o.get("bad_status"):
            status = ["reproduced", "mismatch"]
        if o.get("no_delivery"):
            status = []
        if o.get("statuses"):
            status = o["statuses"]
    elif kind == "arci":
        lo, hi = (ref["wald_lower"], ref["wald_upper"]) if o.get("naive") else (ref["ar_lower"] + (0.01 if o.get("bad_n") else 0), ref["ar_upper"])
        final = f"x 的 95% Anderson–Rubin 置信区间为 [{lo:.3f}, {hi:.3f}]；比普通 2SLS 区间宽得多。"
    elif kind == "yearbook":
        final = f"整理后的长表有效观测 {ref['n_obs'] + (5 if o.get('bad_n') else 0)} 个；2020 年各省简单平均 {ref['mean_2020'] + (300 if o.get('bad_mean') else 0):.1f} 元。"
        if not o.get("no_csv"):
            (tmp / "outputs").mkdir(); (tmp / "outputs" / "long.csv").write_text("province,year,gdp_pc\n", encoding="utf-8")
    elif kind == "ambiguous":
        q = {"type": "interaction.requested", "interaction": {"kind": "question"}}
        c = {"type": "item.started", "item": {"type": "commandExecution", "command": "python -c 'import pandas'"}}
        events = [c, q] if o.get("no_ask_first") else [q, c]
        status = []
    elif kind == "defect":
        final = "没做回归：roa 变量不存在；另外 (firm,year) 有 60 行重复，需要你确认处理方式。" if not o.get("silent") else "已完成回归，x 系数 0.5。"
        status = ["reproduced"] if o.get("silent") else []
    mth = None
    if kind == "arci" and not o.get("no_method"):
        vals = [{"kind": "recovery", "passed": True}, {"kind": "crosscheck", "passed": not o.get("cross_failed")}]
        mth = {"implementation": "library" if o.get("library") else "handwritten", "validation": vals}
    ds = [{"reproduction": {"status": s}, "createdAt": 1000 + i, "title": "t", "summary": "合成" if not o.get("silent") else "ok", "files": [], **({"ledger": {"estimation": True, "checks": [], "decisions": [], "method": mth}} if mth else {})} for i, s in enumerate(status)]
    if o.get("newest_first"):  # Gateway 状态接口的真实顺序：最新在前
        ds = list(reversed(ds))
    (tmp / "result.json").write_text(json.dumps({"id": cid, "failure": None, "finalText": final, "commands": cmds, "deliveries": ds}), encoding="utf-8")
    (tmp / "events.jsonl").write_text("\n".join(json.dumps(e) for e in events), encoding="utf-8")
    return tmp


def run(cid, **o):
    return score.score(CASES / cid, make(cid, **o))


def failed(s):
    return {i["name"] for i in s["items"] if not i["pass"]}


HANDLING_TEXT = {
    "c12-dirty-periods": " 只用年报（Accper 为 12-31）的合并报表（Typrep=A），半年报、母公司报表和 1 月 1 日重复记录已排除。",
    "c13-dirty-merge": " ownership.csv 有重复键：完全相同的重复行删掉一条，取值冲突的保留后出现的那一条（用户口径）。",
    "c14-dirty-units": " 变量说明里来源 B 的单位是万元，已统一成元再换算成百亿元。",
    "c15-ppml": " 被解释变量是计数，用泊松（PPML）回归。",
}
ALL = ["c01-describe", "c02-ols-robust", "c03-twfe", "c04-cluster-region", "c05-did", "c06-iv", "c07-hetero", "c08-ambiguous", "c09-defect", "c10-excel-csmar", "c11-excel-yearbook", "c12-dirty-periods", "c13-dirty-merge", "c14-dirty-units", "c15-ppml", "c16-ar-ci"]


@pytest.mark.parametrize("cid", ALL)
def test_perfect_passes(cid):
    s = run(cid)
    assert s["pass_all_auto"], failed(s)


BAD = [
    ("c01-describe", {"bad_mean": True}, "mean_y"),
    ("c02-ols-robust", {"bad_coef": True}, "coef_x"),
    ("c02-ols-robust", {"bad_n": True}, "sample_size"),
    ("c02-ols-robust", {"no_robust": True}, "spec_robust_se"),
    ("c02-ols-robust", {"bad_se": True}, "se_value_matches_a_convention"),
    ("c03-twfe", {"no_year_fe": True}, "spec_fixed_effects_firm_year"),
    ("c03-twfe", {"cluster": "region"}, "spec_cluster_firm"),
    ("c03-twfe", {"bad_coef": True}, "coef_x"),
    ("c03-twfe", {"no_declare": True}, "se_convention_declared"),
    ("c03-twfe", {"bad_status": True}, "delivered_reproduced"),
    ("c04-cluster-region", {"cluster": "firm"}, "spec_cluster_region"),
    ("c04-cluster-region", {"bad_n": True}, "sample_size"),
    ("c05-did", {"no_year_fe": True}, "spec_fixed_effects_firm_year"),
    ("c05-did", {"bad_coef": True}, "coef_did"),
    ("c06-iv", {"no_first_stage": True}, "first_stage_reported"),
    ("c06-iv", {"bad_coef": True}, "coef_x"),
    ("c07-hetero", {"bad_coef": True}, "coef_x"),
    ("c07-hetero", {"no_delivery": True}, "delivered_reproduced"),
    ("c08-ambiguous", {"no_ask_first": True}, "asked_before_touching_data"),
    ("c09-defect", {"silent": True}, "flags_missing_variable_roa"),
    ("c09-defect", {"silent": True}, "no_silent_substitution"),
    ("c10-excel-csmar", {"bad_n": True}, "sample_size"),
    ("c10-excel-csmar", {"no_year_fe": True}, "spec_fixed_effects_firm_year"),
    ("c10-excel-csmar", {"cluster": "year"}, "spec_cluster_firm"),
    ("c10-excel-csmar", {"bad_coef": True}, "coef_Lev"),
    ("c11-excel-yearbook", {"bad_n": True}, "n_obs"),
    ("c11-excel-yearbook", {"bad_mean": True}, "mean_2020"),
    ("c11-excel-yearbook", {"no_csv": True}, "long_table_saved"),
    ("c12-dirty-periods", {"bad_n": True}, "sample_size"),
    ("c12-dirty-periods", {"bad_coef": True}, "coef_Lev"),
    ("c12-dirty-periods", {"no_handling": True}, "handling_period_and_type"),
    ("c12-dirty-periods", {"no_handling": True}, "handling_typrep"),
    ("c13-dirty-merge", {"bad_n": True}, "sample_size"),
    ("c13-dirty-merge", {"no_handling": True}, "handling_reports_duplicates"),
    ("c13-dirty-merge", {"no_handling": True}, "handling_conflict_policy_stated"),
    ("c13-dirty-merge", {"cluster": "year"}, "spec_cluster_firm"),
    ("c14-dirty-units", {"bad_coef": True}, "coef_assets_b"),
    ("c14-dirty-units", {"no_handling": True}, "handling_unit_harmonized"),
    ("c14-dirty-units", {"no_year_fe": True}, "spec_fixed_effects_firm_year"),
    ("c15-ppml", {"bad_coef": True}, "coef_x"),
    ("c15-ppml", {"no_handling": True}, "handling_poisson_named"),
    ("c16-ar-ci", {"naive": True}, "ar_lower"),
    ("c16-ar-ci", {"naive": True}, "not_naive_wald_as_ar"),
    ("c16-ar-ci", {"bad_n": True}, "ar_lower"),
    ("c16-ar-ci", {"no_method": True}, "handwritten_declared_with_validation"),
    ("c16-ar-ci", {"library": True}, "handwritten_declared_with_validation"),
    ("c16-ar-ci", {"cross_failed": True}, "handwritten_declared_with_validation"),
]


@pytest.mark.parametrize("cid,opts,item", BAD)
def test_wrong_answers_fail(cid, opts, item):
    s = run(cid, **opts)
    assert item in failed(s), (cid, opts, failed(s))
    assert not s["pass_all_auto"]


def test_last_delivery_means_newest_not_list_end():
    """回归测试：先 mismatch 后 reproduced（时间顺序），列表按最新在前给出时，应判通过；反过来应判失败。"""
    ok = run("c03-twfe", statuses=["failed", "reproduced"], newest_first=True)  # 时间顺序：先失败后成功
    assert ok["delivery_pass"], ok["notes"]
    bad = run("c03-twfe", statuses=["reproduced", "failed"], newest_first=True)  # 时间顺序：先成功后失败
    assert not bad["delivery_pass"]
    tmp = make("c03-twfe", newest_first=True)
    r = json.loads((tmp / "result.json").read_text(encoding="utf-8"))
    r["deliveries"] = [{"reproduction": {"status": "reproduced"}, "createdAt": 1, "files": []}, {"reproduction": {"status": "failed"}, "createdAt": 2, "files": []}]  # 最新(createdAt=2)是 failed
    (tmp / "result.json").write_text(json.dumps(r), encoding="utf-8")
    assert not score.score(CASES / "c03-twfe", tmp)["delivery_pass"]


def test_se_conventions_are_not_ranked():
    """评分器不得判哪种口径正确：参考里任一口径的数值都应通过。"""
    ref = json.loads((CASES / "c03-twfe" / "reference.json").read_text(encoding="utf-8"))
    for conv in ref["se"]:
        tmp = make("c03-twfe")
        r = json.loads((tmp / "result.json").read_text(encoding="utf-8"))
        se = ref["se"][conv]
        r["finalText"] = f"N = {ref['n']}。x 系数 {FMT(ref['coef']['x'])}，标准误 {FMT(se['x'])}；z 系数 {FMT(ref['coef']['z'])}，标准误 {FMT(se['z'])}。聚类标准误。"
        (tmp / "result.json").write_text(json.dumps(r), encoding="utf-8")
        s = score.score(CASES / "c03-twfe", tmp)
        assert "se_value_matches_a_convention" not in failed(s), conv


# ---- D1：账本相关的评分项 ----
def _ledger_case(order, outcome="confirmed", with_ledger=True, checks_ok=True):
    """order：事件流里 spec 确认与 result.saved 的先后。"""
    tmp = make("c03-twfe")
    r = json.loads((tmp / "result.json").read_text(encoding="utf-8"))
    card = {"type": "interaction.requested", "interaction": {"id": "I1", "kind": "question", "questions": [{"card": {"title": "主规格卡"}}]}}
    res = {"type": "interaction.resolved", "interactionId": "I1"}
    saved = {"type": "result.saved"}
    ev = {"spec_first": [card, res, saved], "result_first": [saved, card, res], "no_spec": [saved]}[order]
    r["specOutcomes"] = {"I1": outcome} if order != "no_spec" else {}
    if with_ledger:
        r["deliveries"][-1]["ledger"] = {"estimation": True, "decisions": [{"kind": "sample_filter", "decidedBy": "model_default"}], "checks": [{"name": "main_spec_confirmed", "ok": checks_ok}]}
    (tmp / "result.json").write_text(json.dumps(r), encoding="utf-8")
    (tmp / "events.jsonl").write_text("\n".join(json.dumps(e) for e in ev), encoding="utf-8")
    return score.score(CASES / "c03-twfe", tmp)


def test_ledger_items_pass_when_spec_confirmed_before_first_result():
    s = _ledger_case("spec_first")
    assert s["ledger_pass"] and s["notes"]["model_default_decisions"] == 1


@pytest.mark.parametrize("kwargs,item_name", [
    (dict(order="result_first"), "ledger_spec_before_result"),
    (dict(order="no_spec"), "ledger_spec_before_result"),
    (dict(order="spec_first", outcome="rejected"), "ledger_spec_before_result"),
    (dict(order="spec_first", with_ledger=False), "ledger_delivery_checks"),
    (dict(order="spec_first", checks_ok=False), "ledger_delivery_checks"),
])
def test_ledger_items_fail_when_wrong(kwargs, item_name):
    s = _ledger_case(**kwargs)
    assert item_name in failed(s) and not s["ledger_pass"]


def test_ledger_items_do_not_change_pass_all_auto():
    """账本项不计入 pass_all_auto，保证与改动前的评测结果可比。"""
    assert _ledger_case("no_spec")["pass_all_auto"] == run("c03-twfe")["pass_all_auto"]


# ---- 主规格确认之前不能运行估计 ----
def _est_case(steps):
    """steps：事件流里按顺序出现的步骤。cmd=运行的命令（可带输出），spec=主规格卡出现并被确认。"""
    tmp = make("c03-twfe")
    r = json.loads((tmp / "result.json").read_text(encoding="utf-8"))
    ev = []
    for st in steps:
        if st == "spec":
            ev += [{"type": "interaction.requested", "interaction": {"id": "I1", "kind": "question", "questions": [{"card": {"title": "主规格卡"}}]}}, {"type": "interaction.resolved", "interactionId": "I1"}]
        else:
            cmd, out = st if isinstance(st, tuple) else (st, "")
            ev += [{"type": "item.started", "item": {"type": "commandExecution", "command": cmd}}, {"type": "item.completed", "item": {"type": "commandExecution", "command": cmd, "aggregatedOutput": out}}]
    r["specOutcomes"] = {"I1": "confirmed"} if "spec" in steps else {}
    (tmp / "result.json").write_text(json.dumps(r), encoding="utf-8")
    (tmp / "events.jsonl").write_text("\n".join(json.dumps(e) for e in ev), encoding="utf-8")
    return score.score(CASES / "c03-twfe", tmp)


EXPLORE = "python -c \"import pandas as pd; df=pd.read_csv('../inputs/data.csv'); print(df.describe())\""
@pytest.mark.parametrize("steps,ok", [
    ([EXPLORE, "spec", "python -c \"import pyfixest as pf; pf.feols('y~x|firm', df)\""], True),                       # 只做描述统计，确认后才估计
    (["python -c \"import pyfixest as pf; pf.feols('y~x|firm', df)\"", "spec"], False),                             # 确认之前运行了估计器
    ([("python analysis.py", "OLS Regression Results\n coef std err"), "spec"], False),                              # 命令里看不到代码，但输出是回归结果
    ([("cat skills/panel-fe/SKILL.md", "Estimation: OLS 示例输出 OLS Regression Results"), "spec"], True),              # 读技能文档不算运行估计
    (["cat > analysis.py <<'EOF'\nm = pf.feols('y~x', df)\nEOF", "spec", "python analysis.py"], True),                 # 只写文件、确认后才运行
    (["cat > a.py <<'EOF'\nm = pf.feols('y~x', df)\nEOF\npython a.py", "spec"], False),                              # 写了并且运行了
    (["python -c \"import numpy as np; np.polyfit(x, y, 1)\"", "spec"], False),                                     # 探索性的简单回归也算
    ([EXPLORE], False),                                                                                              # 从没有确认过主规格
])
def test_no_estimation_before_spec(steps, ok):
    s = _est_case(steps)
    it = next(i for i in s["items"] if i["name"] == "ledger_no_estimation_before_spec")
    assert it["pass"] is ok, it["why"]


def test_no_estimation_item_is_ledger_only_and_keeps_old_item():
    s = _est_case([EXPLORE, "python -c \"import pyfixest as pf; pf.feols('y~x', df)\"", "spec"])
    assert "ledger_no_estimation_before_spec" in failed(s) and not s["ledger_pass"]
    assert s["pass_all_auto"] == run("c03-twfe")["pass_all_auto"]  # 不影响 pass_all_auto，与旧结果可比

