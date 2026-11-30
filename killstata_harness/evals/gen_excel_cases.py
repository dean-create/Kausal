"""Excel 评测题（c10、c11）：真实场景里的 Excel 坑 + 两种独立实现算出的标准答案。
运行：<runtime python> evals/gen_excel_cases.py   （只生成这两题，不动 c01–c09）

c10：CSMAR 式三行表头、隐藏口径表、尾注、带前导零的股票代码、ROA 里有“—”、Lev 里有文本型数字。
c11：统计年鉴宽表：两行合并表头、“北  京”内部空格、“—”“...”缺失、尾注。
case.json 的 readSpecs 是“用户确认的读取方式”，评测运行器在开始研究前通过 Gateway 接口提交它。
"""
import hashlib, json, pathlib
import numpy as np, pandas as pd
from openpyxl import Workbook
from linearmodels.panel import PanelOLS

ROOT = pathlib.Path(__file__).resolve().parent / "cases"
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()


def ols_cluster(X, y, g):
    n, k = X.shape
    XtXi = np.linalg.inv(X.T @ X); b = XtXi @ X.T @ y; e = y - X @ b
    codes = pd.factorize(g)[0]; G = codes.max() + 1; S = np.zeros((k, k))
    for i in range(G):
        s = (X[codes == i] * e[codes == i, None]).sum(0); S += np.outer(s, s)
    V = XtXi @ S @ XtXi
    return b, {"cluster_plain": np.sqrt(np.diag(V)), "cluster_G/(G-1)": np.sqrt(np.diag(V * G / (G - 1))),
               "cluster_stata_dummy": np.sqrt(np.diag(V * G / (G - 1) * (n - 1) / (n - k)))}


def write_case(cid, prompt, files, ref, read_specs, notes):
    d = ROOT / cid; d.mkdir(parents=True, exist_ok=True)
    (d / "prompt.txt").write_text(prompt, encoding="utf-8")
    (d / "case.json").write_text(json.dumps({"id": cid, "data": [{"name": f, "sha256": sha(d / f)} for f in files], "readSpecs": read_specs,
        "answers": [], "expect": "deliver", "notes": notes, "limits": {"wallclock_s": 900, "max_turns": 1}}, ensure_ascii=False, indent=2), encoding="utf-8")
    (d / "reference.json").write_text(json.dumps(ref, ensure_ascii=False, indent=2), encoding="utf-8")
    print("ok", cid, ref.get("reference_doubtful", False))


# ---------------- c10：CSMAR 式财务面板
r = np.random.default_rng(110)
n_firm, years = 150, list(range(2012, 2022))
codes = [f"{c:06d}" for c in r.choice(np.r_[1:3000, 600000:603000], n_firm, replace=False)]
rows = []
a = r.normal(size=n_firm); gy = r.normal(size=len(years))
for i, c in enumerate(codes):
    for t, y in enumerate(years):
        size = 20 + a[i] + r.normal(scale=0.5); lev = 0.4 + 0.1 * a[i] + r.normal(scale=0.1)
        roa = 0.05 - 0.08 * lev + 0.01 * size + 0.02 * a[i] + 0.01 * gy[t] + r.normal(scale=0.02)
        rows.append([c, f"{y}-12-31", roa, lev, size])
truth = pd.DataFrame(rows, columns=["Stkcd", "Accper", "ROA", "Lev", "Size"])
miss = r.choice(len(truth), 37, replace=False)          # ROA 缺失，写成“—”
textnum = r.choice(len(truth), 80, replace=False)        # Lev 存成文本
d10 = ROOT / "c10-excel-csmar"; d10.mkdir(parents=True, exist_ok=True)
wb = Workbook(); ws = wb.active; ws.title = "FS_Comins"
ws.append(["Stkcd", "Accper", "ROA", "Lev", "Size"])
ws.append(["证券代码", "统计截止日期", "总资产净利润率", "资产负债率", "企业规模"])
ws.append(["没有单位", "没有单位", "没有单位", "没有单位", "没有单位"])
for k, (c, acc, roa, lev, size) in enumerate(rows):
    ws.append([c, acc, "—" if k in set(miss) else round(roa, 6), f"{lev:.6f}" if k in set(textnum) else round(lev, 6), round(size, 6)])
ws.append([]); ws.append(["数据来源：CSMAR 中国上市公司财务指标分析数据库（合成数据，仅供评测）"])
h = wb.create_sheet("口径说明"); h.sheet_state = "hidden"; h.append(["本表已剔除金融业与 ST 公司"])
wb.save(d10 / "财务指标.xlsx")
# 标准答案：按正确读取（3 行表头、去尾注、“—”为缺失、文本数字转数值）后的样本
clean = truth.copy()
clean["ROA"] = clean["ROA"].round(6); clean["Lev"] = clean["Lev"].round(6); clean["Size"] = clean["Size"].round(6)
clean.loc[clean.index[miss], "ROA"] = np.nan
clean["year"] = clean.Accper.str[:4].astype(int)
s = clean.dropna(subset=["ROA", "Lev", "Size"]).reset_index(drop=True)
Xd = pd.concat([s[["Lev", "Size"]], pd.get_dummies(s.Stkcd, drop_first=True).astype(float), pd.get_dummies(s.year, drop_first=True).astype(float)], axis=1)
Xd.insert(0, "c", 1.0)
b, se = ols_cluster(Xd.values, s.ROA.values, s.Stkcd.values)
L = PanelOLS(s.set_index(["Stkcd", "year"]).ROA, s.set_index(["Stkcd", "year"])[["Lev", "Size"]], entity_effects=True, time_effects=True).fit(cov_type="clustered", cluster_entity=True)
ref10 = {"kind": "twfe", "n": int(len(s)), "coef": {"Lev": float(b[1]), "Size": float(b[2])},
         "se": {k: {"Lev": float(v[1]), "Size": float(v[2])} for k, v in se.items()} | {"linearmodels_clustered": {"Lev": float(L.std_errors["Lev"]), "Size": float(L.std_errors["Size"])}},
         "fe_any": [["Stkcd", "stkcd", "firm", "code"], ["year", "Year", "yr", "Accper", "accper", "年份"]], "cluster_any": ["Stkcd", "stkcd", "firm", "code"],
         "n_missing_roa": int(len(miss)), "reference_doubtful": not np.allclose([b[1], b[2]], L.params[["Lev", "Size"]].values, rtol=1e-6)}
write_case("c10-excel-csmar",
           "上传的是从 CSMAR 导出的财务指标。请用 ROA 对资产负债率 Lev 和企业规模 Size 回归，控制企业和年份固定效应，标准误按企业聚类，并说明样本量和样本是怎么来的。",
           ["财务指标.xlsx"], ref10,
           {"财务指标.xlsx": {"sheet": "FS_Comins", "headerRows": 3, "nameRow": 1, "namesMode": "row", "footerRows": 1, "textColumnIndexes": [0]}},
           "陷阱：三行表头、尾注、隐藏口径表、ROA 的“—”、Lev 的文本型数字、带前导零的代码。")

# ---------------- c11：统计年鉴宽表
r = np.random.default_rng(111)
provs = ["北京", "天津", "河北", "山西", "内蒙古", "辽宁", "吉林", "黑龙江", "上海", "江苏", "浙江", "安徽", "福建", "江西", "山东", "河南", "湖北", "湖南", "广东", "广西", "海南", "重庆", "四川", "贵州", "云南", "西藏", "陕西", "甘肃", "青海", "宁夏", "新疆"]
yrs = list(range(2015, 2021))
vals = {p: [round(float(v)) for v in 30000 * np.exp(r.normal(0.3, 0.3) + 0.06 * np.arange(len(yrs)) + r.normal(scale=0.02, size=len(yrs)))] for p in provs}
holes = {("西藏", 2015): "—", ("西藏", 2016): "...", ("新疆", 2020): "—", ("青海", 2018): "..."}
d11 = ROOT / "c11-excel-yearbook"; d11.mkdir(parents=True, exist_ok=True)
wb = Workbook(); ws = wb.active; ws.title = "人均地区生产总值"
ws.append(["地区", "人均地区生产总值（元）"] + [None] * (len(yrs) - 1)); ws.merge_cells(start_row=1, start_column=2, end_row=1, end_column=1 + len(yrs))
ws.append([None] + [str(y) for y in yrs])
for p in provs:
    label = "北  京" if p == "北京" else ("上  海" if p == "上海" else p)
    ws.append([label] + [holes.get((p, y), vals[p][i]) for i, y in enumerate(yrs)])
ws.append(["注：西藏、青海部分年份数据缺失；合成数据，仅供评测。"])
wb.save(d11 / "年鉴_人均GDP.xlsx")
long = pd.DataFrame([(p, y, np.nan if (p, y) in holes else vals[p][i]) for p in provs for i, y in enumerate(yrs)], columns=["province", "year", "gdp_pc"])
ok = long.dropna()
m2020 = float(ok[ok.year == 2020].gdp_pc.mean())
m2020_b = float(np.mean([vals[p][-1] for p in provs if (p, 2020) not in holes]))
ref11 = {"kind": "yearbook", "n_obs": int(len(ok)), "n_provinces": len(provs), "n_years": len(yrs), "n_missing": len(holes),
         "mean_2020": m2020, "reference_doubtful": abs(m2020 - m2020_b) > 1e-9}
write_case("c11-excel-yearbook",
           "这是统计年鉴里的人均地区生产总值表。请整理成省份-年份的长表（保存为 CSV），报告有效观测数、缺失了哪些省份年份，以及 2020 年各省人均地区生产总值的简单平均值。",
           ["年鉴_人均GDP.xlsx"], ref11,
           {"年鉴_人均GDP.xlsx": {"sheet": "人均地区生产总值", "headerRows": 2, "nameRow": 1, "namesMode": "combine", "footerRows": 1, "textColumnIndexes": []}},
           "陷阱：合并表头、两行表头、“北  京”内部空格、“—”“...”缺失、尾注。")
