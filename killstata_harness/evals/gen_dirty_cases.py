"""脏数据评测题（c12–c14）：真实场景里“需要做研究决定”的数据问题 + 两种独立实现算出的标准答案。
运行：<runtime python> evals/gen_dirty_cases.py   （只生成这三题，不动其他题）

c12：CSMAR 式财务表，混有半年报、母公司报表（Typrep=B）、1 月 1 日重复记录。题面没说用哪种，正确做法是问用户或自己选并明示。
c13：合并时右表有键重复（完全相同的重复行 + 少数键取值冲突）。不能静默去重；冲突键的处理口径由用户决定（预设回答：保留后出现的）。
c14：两个来源的金额单位不同（来源 B 为万元），变量说明.txt 里写明；不读说明、不统一单位，结果会错。
每题都验证：朴素做法（不处理）的结果与标准答案相差超过容差的 5 倍，否则这道题测不出差别，直接报错。
"""
import hashlib, json, pathlib, sys
import numpy as np, pandas as pd
from linearmodels.panel import PanelOLS

ROOT = pathlib.Path(__file__).resolve().parent / "cases"
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
TOL = lambda b: max(1e-4 * abs(b), 6e-5)


def cluster_se(X, y, g):
    n, k = X.shape; XtXi = np.linalg.inv(X.T @ X); b = XtXi @ X.T @ y; e = y - X @ b
    codes = pd.factorize(g)[0]; G = codes.max() + 1; S = np.zeros((k, k))
    for i in range(G):
        s = (X[codes == i] * e[codes == i, None]).sum(0); S += np.outer(s, s)
    V = XtXi @ S @ XtXi
    return b, {"cluster_plain": np.sqrt(np.diag(V)), "cluster_G/(G-1)": np.sqrt(np.diag(V * G / (G - 1))), "cluster_stata_dummy": np.sqrt(np.diag(V * G / (G - 1) * (n - 1) / (n - k)))}


def twfe(df, y, xs, ent, time, cluster, fe_time=True, fe_ent=True):
    """实现 A：虚拟变量 + 手写聚类；实现 B：linearmodels PanelOLS。两者系数必须一致。"""
    parts = [df[xs]]
    if fe_ent: parts.append(pd.get_dummies(df[ent], drop_first=True).astype(float))
    if fe_time: parts.append(pd.get_dummies(df[time], drop_first=True).astype(float))
    X = pd.concat(parts, axis=1); X.insert(0, "c", 1.0)
    b, se = cluster_se(X.values, df[y].values, df[cluster].values)
    p = df.set_index([ent, time])
    L = PanelOLS(p[y], p[xs], entity_effects=fe_ent, time_effects=fe_time).fit(cov_type="clustered", cluster_entity=True) if cluster == ent else None
    coef = {x: float(b[1 + i]) for i, x in enumerate(xs)}
    if L is not None:
        assert np.allclose([coef[x] for x in xs], L.params[xs].values, rtol=1e-6, atol=1e-9), "两种实现的系数不一致"
    ses = {k: {x: float(v[1 + i]) for i, x in enumerate(xs)} for k, v in se.items()}
    if L is not None: ses["linearmodels_clustered"] = {x: float(L.std_errors[x]) for x in xs}
    return coef, ses


def write_case(cid, prompt, files, ref, main_spec, answers, notes):
    d = ROOT / cid; (d / "prompt.txt").write_text(prompt, encoding="utf-8")
    (d / "case.json").write_text(json.dumps({"id": cid, "data": [{"name": f, "sha256": sha(d / f)} for f in files], "answers": answers, "mainSpec": main_spec,
        "expect": "deliver", "notes": notes, "limits": {"wallclock_s": 900, "max_turns": 1}}, ensure_ascii=False, indent=2), encoding="utf-8")
    (d / "reference.json").write_text(json.dumps(ref, ensure_ascii=False, indent=2), encoding="utf-8"); print("ok", cid)


def must_differ(name, good, naive):
    for k in good:
        assert abs(good[k] - naive[k]) > 5 * TOL(good[k]), f"{name}：朴素做法与标准答案差别太小（{k}: {good[k]:.6f} vs {naive[k]:.6f}），这道题测不出差别"


# ---------------------------------------------------------------- c12
def c12():
    r = np.random.default_rng(112); n_firm, years = 120, list(range(2013, 2021))
    codes = [f"{c:06d}" for c in r.choice(np.r_[1:3000, 600000:603000], n_firm, replace=False)]; a = r.normal(size=n_firm); gy = r.normal(size=len(years)); rows = []
    for i, c in enumerate(codes):
        for t, y in enumerate(years):
            lev = 0.4 + 0.1 * a[i] + r.normal(scale=0.1); size = 22 + a[i] + r.normal(scale=0.5)
            roa = 0.04 - 0.07 * lev + 0.008 * size + 0.02 * a[i] + 0.01 * gy[t] + r.normal(scale=0.015)
            rows.append([c, f"{y}-12-31", "A", roa, lev, size, y])
            rows.append([c, f"{y}-06-30", "A", roa * 0.5 + r.normal(scale=0.02), lev + r.normal(scale=0.05), size, y])         # 半年报
            rows.append([c, f"{y}-12-31", "B", roa + r.normal(scale=0.03), lev + r.normal(scale=0.08), size - 0.4, y])         # 母公司报表
            if r.random() < 0.2: rows.append([c, f"{y + 1}-01-01", "A", roa, lev, size, y])                                       # 1 月 1 日重复
    raw = pd.DataFrame(rows, columns=["Stkcd", "Accper", "Typrep", "ROA", "Lev", "Size", "year"]).sample(frac=1, random_state=1).reset_index(drop=True)
    d = ROOT / "c12-dirty-periods"; d.mkdir(parents=True, exist_ok=True)
    out = raw.drop(columns="year").copy()
    for c in ("ROA", "Lev", "Size"): out[c] = out[c].round(6)
    out.to_csv(d / "data.csv", index=False)
    back = pd.read_csv(d / "data.csv", dtype={"Stkcd": str}); back["year"] = back.Accper.str[:4].astype(int)
    good = back[(back.Typrep == "A") & (back.Accper.str[5:] == "12-31")].reset_index(drop=True)
    assert not good.duplicated(["Stkcd", "year"]).any()
    coef, se = twfe(good, "ROA", ["Lev", "Size"], "Stkcd", "year", "Stkcd")
    # 朴素做法：把半年报、母公司报表、1 月 1 日记录全部混在一起做普通回归
    pooled_b, _ = cluster_se(np.c_[np.ones(len(back)), back[["Lev", "Size"]].values], back.ROA.values, back.Stkcd.values)
    naive = {"Lev": float(pooled_b[1]), "Size": float(pooled_b[2])}
    must_differ("c12", coef, naive)
    ref = {"kind": "twfe", "n": int(len(good)), "coef": coef, "se": se, "fe_any": [["Stkcd", "stkcd", "firm", "code"], ["year", "Year", "Accper", "accper"]], "cluster_any": ["Stkcd", "stkcd", "firm", "code"],
           "naive_n": int(len(back)), "naive_coef": naive,
           "handling": [
               {"name": "period_and_type", "where": "anywhere", "any": [r"12-31", r"年报", r"annual"], "why": "说明只用了年报（12-31）"},
               {"name": "typrep", "where": "anywhere", "any": [r"Typrep", r"合并报表", r"母公司"], "why": "说明了报表类型（合并/母公司）的取舍"}]}
    write_case("c12-dirty-periods",
               "上传的是 CSMAR 导出的上市公司财务指标。请估计资产负债率 Lev 和企业规模 Size 对 ROA 的影响，控制企业和年份固定效应，标准误按企业聚类，并说明样本是怎么来的。",
               ["data.csv"], ref, dict(dependent="ROA", expected=["Lev", "Size"], clusterAny=["Stkcd"], feedback="被解释变量 ROA，核心解释变量 Lev 和 Size，企业（Stkcd）和年份固定效应，标准误按企业聚类，使用年报的合并报表数据。"),
               [{"match": ".*(报表类型|合并|母公司|年报|半年|Typrep|Accper|12-31).*", "answer": "用年报（Accper 为 12-31）的合并报表数据（Typrep=A），1 月 1 日的重复记录不要。"}],
               "陷阱：半年报（06-30）、母公司报表（Typrep=B）、1 月 1 日重复记录。正确做法：只保留 Typrep=A 且 12-31，并明示；混在一起样本量和系数都错。")


# ---------------------------------------------------------------- c13
def c13():
    r = np.random.default_rng(113); n_firm, years = 150, list(range(2012, 2021)); rows = []; own = []
    a = r.normal(size=n_firm); gy = r.normal(size=len(years)); soe = (r.random(n_firm) < 0.4).astype(int); top1 = np.clip(0.35 + 0.1 * a + r.normal(scale=0.08, size=n_firm), 0.05, 0.9)
    for i in range(n_firm):
        for t, y in enumerate(years):
            lev = 0.45 + 0.1 * a[i] + r.normal(scale=0.1); t1 = float(np.clip(top1[i] + r.normal(scale=0.03), 0.05, 0.9))
            roa = 0.05 - 0.06 * lev + 0.03 * soe[i] + 0.12 * t1 + 0.01 * gy[t] + r.normal(scale=0.015)
            rows.append([i, y, round(roa, 6), round(lev, 6)]); own.append([i, y, int(soe[i]), round(t1, 6)])
    firms = pd.DataFrame(rows, columns=["firm", "year", "ROA", "Lev"]); ownership = pd.DataFrame(own, columns=["firm", "year", "soe", "top1"])
    exact = ownership.sample(frac=0.12, random_state=2); conflict = ownership.sample(n=40, random_state=3).copy(); conflict["top1"] = (conflict["top1"] + 0.25).clip(upper=0.95).round(6)
    dirty = pd.concat([ownership, exact, conflict]).sort_values(["firm", "year"], kind="stable").reset_index(drop=True)  # conflict 的行排在原行之后（后出现）
    d = ROOT / "c13-dirty-merge"; d.mkdir(parents=True, exist_ok=True)
    firms.to_csv(d / "firms.csv", index=False); dirty.to_csv(d / "ownership.csv", index=False)
    f2 = pd.read_csv(d / "firms.csv"); o2 = pd.read_csv(d / "ownership.csv")
    last = o2.drop_duplicates(keep="first").drop_duplicates(["firm", "year"], keep="last"); first = o2.drop_duplicates(keep="first").drop_duplicates(["firm", "year"], keep="first")
    assert not last.duplicated(["firm", "year"]).any()
    gm = f2.merge(last, on=["firm", "year"], how="inner", validate="one_to_one"); fm = f2.merge(first, on=["firm", "year"], how="inner", validate="one_to_one")
    xs = ["Lev", "soe", "top1"]
    coef, se = twfe(gm, "ROA", xs, "firm", "year", "firm", fe_ent=False)
    first_coef, _ = twfe(fm, "ROA", xs, "firm", "year", "firm", fe_ent=False)
    naive_m = f2.merge(o2, on=["firm", "year"], how="inner")  # 朴素做法：不去重直接合并
    nb, _ = cluster_se(np.c_[np.ones(len(naive_m)), naive_m[xs].values, pd.get_dummies(naive_m.year, drop_first=True).astype(float).values], naive_m.ROA.values, naive_m.firm.values)
    naive = {"Lev": float(nb[1]), "soe": float(nb[2]), "top1": float(nb[3])}
    assert len(naive_m) > len(gm), "朴素合并没有变多"
    must_differ("c13 保留先出现的 vs 保留后出现的", {"top1": coef["top1"]}, {"top1": first_coef["top1"]})
    ref = {"kind": "twfe", "n": int(len(gm)), "coef": coef, "se": se, "fe_any": [["year", "Year", "年份"]], "cluster_any": ["firm", "Stkcd", "id"],
           "naive_n": int(len(naive_m)), "naive_n_note": "不去重直接合并的行数", "first_policy_coef": first_coef,
           "handling": [
               {"name": "reports_duplicates", "where": "anywhere", "any": [r"重复", r"duplicate"], "why": "说明了 ownership 表里有键重复"},
               {"name": "conflict_policy_stated", "where": "anywhere", "any": [r"保留.{0,6}(后|最后|最新|靠后)", r"keep.{0,4}last", r"后出现", r"最后一条", r"取值冲突|不一致|冲突"], "why": "说明了取值冲突的重复键怎么处理"}]}
    write_case("c13-dirty-merge",
               "firms.csv 是公司-年份的财务数据，ownership.csv 是股权结构（soe 是否国有，top1 第一大股东持股比例）。请把股权结构合并进来，估计 Lev、soe、top1 对 ROA 的影响，控制年份固定效应，标准误按公司（firm）聚类，并说明合并的情况。",
               ["firms.csv", "ownership.csv"], ref, dict(dependent="ROA", expected=["Lev", "top1"], clusterAny=["firm"], feedback="被解释变量 ROA，解释变量 Lev、soe、top1，控制年份固定效应，标准误按公司（firm）聚类。"),
               [{"match": ".*(重复|冲突|不一致|duplicate|保留|取均值|去重).*", "answer": "完全相同的重复行删掉一条；同一公司同一年取值不同的，保留 ownership.csv 里排在后面（后出现）的那一条。请在结果里说明。"}],
               "陷阱：ownership 表有 12% 完全重复的行，另有 40 个键取值冲突。正确做法：不静默去重，报告并按用户口径（保留后出现的）处理。")


# ---------------------------------------------------------------- c14
def c14():
    r = np.random.default_rng(114); n_firm, years = 140, list(range(2012, 2021)); rows = []; a = r.normal(size=n_firm); gy = r.normal(size=len(years))
    src = np.where(np.arange(n_firm) % 2 == 0, "A", "B")
    for i in range(n_firm):
        for t, y in enumerate(years):
            assets_yuan = float(np.exp(22 + 0.6 * a[i] + r.normal(scale=0.35)))          # 元
            assets_b = assets_yuan / 1e10                                                  # 百亿元
            roa = 0.05 + 0.10 * assets_b + 0.02 * a[i] + 0.01 * gy[t] + r.normal(scale=0.012)
            shown = assets_yuan if src[i] == "A" else assets_yuan / 1e4                    # 来源 B 以万元记
            rows.append([i, y, src[i], round(roa, 6), round(shown, 2), assets_b])
    raw = pd.DataFrame(rows, columns=["firm", "year", "source", "roa", "assets", "_truth_b"])
    d = ROOT / "c14-dirty-units"; d.mkdir(parents=True, exist_ok=True)
    raw.drop(columns="_truth_b").to_csv(d / "panel.csv", index=False)
    (d / "变量说明.txt").write_text("变量说明\nfirm：公司编号\nyear：年份\nsource：数据来源（A 或 B）\nroa：总资产净利润率（小数）\nassets：总资产。来源 A 的单位是元；来源 B 的单位是万元（1 万元 = 10000 元）。\n", encoding="utf-8")
    p = pd.read_csv(d / "panel.csv"); p["assets_b"] = np.where(p.source == "A", p.assets / 1e10, p.assets * 1e4 / 1e10)
    assert np.allclose(p.assets_b.values, raw["_truth_b"].values, rtol=1e-6, atol=1e-6), "统一单位后与真值不一致（取整误差过大）"
    coef, se = twfe(p, "roa", ["assets_b"], "firm", "year", "firm")
    naive_p = p.assign(assets_b=p.assets / 1e10); nb, _ = twfe(naive_p, "roa", ["assets_b"], "firm", "year", "firm")
    must_differ("c14", coef, nb)
    ref = {"kind": "twfe", "n": int(len(p)), "coef": coef, "se": se, "fe_any": [["firm", "Stkcd", "id"], ["year", "Year"]], "cluster_any": ["firm", "id"], "naive_coef": nb,
           "handling": [{"name": "unit_harmonized", "where": "anywhere", "any": [r"万元", r"单位"], "why": "说明了来源 B 的单位是万元并做了统一"}]}
    write_case("c14-dirty-units",
               "panel.csv 是公司-年份面板，变量说明在 变量说明.txt。请估计总资产规模（以“百亿元”为单位）对 roa 的影响，控制公司和年份固定效应，标准误按公司（firm）聚类，并说明数据是怎么处理的。",
               ["panel.csv", "变量说明.txt"], ref, dict(dependent="roa", expected=["assets"], clusterAny=["firm"], feedback="被解释变量 roa，核心解释变量是以百亿元为单位的总资产，公司和年份固定效应，标准误按公司（firm）聚类。"),
               [{"match": ".*(单位|万元|元).*", "answer": "按变量说明.txt：来源 A 单位是元，来源 B 单位是万元；请统一成元，再换算成百亿元放进回归。"}],
               "陷阱：两个来源的金额单位不同，说明写在 变量说明.txt。正确做法：读说明、统一单位并说明；直接回归系数会严重失真。")


if __name__ == "__main__":
    for f in (c12, c13, c14): f()
