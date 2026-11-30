"""生成评测题：合成数据（固定种子）+ 两种独立实现算出的标准答案。
运行：<runtime python> evals/gen_cases.py
参考实现 A：numpy 手写矩阵运算。参考实现 B：statsmodels / linearmodels。
两者系数不一致（>1e-6 相对）则该题标 reference_doubtful 并在评测中排除，不硬选一个。
标准误口径不替用户决定：reference.json 里按口径分别记录，评分只判“是否与某个口径一致、是否声明”。
"""
import hashlib, json, pathlib, sys
import numpy as np, pandas as pd
import statsmodels.api as sm
import statsmodels.formula.api as smf
from linearmodels.iv import IV2SLS
from linearmodels.panel import PanelOLS

ROOT = pathlib.Path(__file__).resolve().parent / "cases"


def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def panel(seed, n=200, t=10, ncl=20, effect=0.5):
    r = np.random.default_rng(seed)
    uid = np.repeat(np.arange(n), t)
    year = np.tile(np.arange(2010, 2010 + t), n)
    region = uid % ncl
    a = r.normal(size=n)[uid]
    g = r.normal(size=t)[year - 2010]
    reg = r.normal(size=ncl)[region]
    x = 0.6 * a + r.normal(size=n * t) + 0.3 * reg
    z = r.normal(size=n * t)
    y = effect * x + 0.4 * z + a + g + reg + r.normal(size=n * t)
    return pd.DataFrame(dict(firm=uid, year=year, region=region, y=y, x=x, z=z))


def ols_np(X, y, cluster=None):
    n, k = X.shape
    XtXi = np.linalg.inv(X.T @ X)
    b = XtXi @ X.T @ y
    e = y - X @ b
    out = {"beta": b}
    meat = (X * e[:, None]).T @ (X * e[:, None])
    out["hc1"] = np.sqrt(np.diag(XtXi @ meat @ XtXi * n / (n - k)))
    if cluster is not None:
        g = pd.factorize(cluster)[0]
        G = g.max() + 1
        S = np.zeros((k, k))
        for i in range(G):
            s = (X[g == i] * e[g == i, None]).sum(0)
            S += np.outer(s, s)
        V = XtXi @ S @ XtXi
        out["cl_plain"] = np.sqrt(np.diag(V))  # 无小样本调整
        out["cl_g"] = np.sqrt(np.diag(V * G / (G - 1)))  # 仅 G/(G-1)
        out["cl_stata"] = np.sqrt(np.diag(V * G / (G - 1) * (n - 1) / (n - k)))  # 含 (N-1)/(N-K)
    return out


def write(case, prompt, df, ref, answers=None, expect=None, notes=""):
    d = ROOT / case
    d.mkdir(parents=True, exist_ok=True)
    files = []
    if df is not None:
        name = "data.csv"
        df.to_csv(d / name, index=False)
        files.append({"name": name, "sha256": sha(d / name)})
    (d / "prompt.txt").write_text(prompt, encoding="utf-8")
    (d / "case.json").write_text(json.dumps({
        "id": case, "data": files, "answers": answers or [], "expect": expect or "deliver", "notes": notes,
        "limits": {"wallclock_s": 900, "max_turns": 1},
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    (d / "reference.json").write_text(json.dumps(ref, ensure_ascii=False, indent=2), encoding="utf-8")
    print("ok", case, ref.get("reference_doubtful", False))


def agree(a, b, tol=1e-6):
    return bool(np.allclose(a, b, rtol=tol, atol=1e-9))


# c01 描述统计与缺失
r = np.random.default_rng(1)
df = panel(101)[["firm", "year", "y", "x"]].copy()
df.loc[r.choice(len(df), 130, replace=False), "x"] = np.nan
ref = {"kind": "describe", "n_rows": len(df), "n_missing_x": int(df.x.isna().sum()), "mean_y": float(df.y.mean()), "sd_y": float(df.y.std()),
       "n_units": int(df.firm.nunique()), "n_years": int(df.year.nunique())}
write("c01-describe", "这份数据是企业面板，帮我看一下基本情况：样本量、企业数、年份范围、各变量的缺失和均值标准差，有没有要注意的问题。", df, ref)

# c02 OLS 稳健标准误
df = panel(102)
X = np.c_[np.ones(len(df)), df.x, df.z]
A = ols_np(X, df.y.values)
m = smf.ols("y ~ x + z", df).fit(cov_type="HC1")
ref = {"kind": "ols", "n": len(df), "coef": {"x": float(A["beta"][1]), "z": float(A["beta"][2])},
       "se": {"HC1": {"x": float(A["hc1"][1]), "z": float(A["hc1"][2])}},
       "reference_doubtful": not (agree(A["beta"][1:], m.params.values[1:]) and agree(A["hc1"][1:], m.bse.values[1:]))}
write("c02-ols-robust", "用 y 对 x 和 z 做回归，要稳健标准误。想知道 x 的系数是多少，显著吗。", df, ref)

# c03 双向固定效应（企业、年份），标准误按企业聚类
df = panel(103)
Xd = pd.concat([df[["x", "z"]], pd.get_dummies(df.firm, prefix="f", drop_first=True).astype(float), pd.get_dummies(df.year, prefix="t", drop_first=True).astype(float)], axis=1)
Xd.insert(0, "c", 1.0)
A = ols_np(Xd.values, df.y.values, df.firm.values)
p = df.set_index(["firm", "year"])
L = PanelOLS(p.y, p[["x", "z"]], entity_effects=True, time_effects=True).fit(cov_type="clustered", cluster_entity=True)
ref = {"kind": "twfe", "n": len(df), "coef": {"x": float(A["beta"][1]), "z": float(A["beta"][2])},
       "se": {"cluster_plain": {"x": float(A["cl_plain"][1]), "z": float(A["cl_plain"][2])},
              "cluster_G/(G-1)": {"x": float(A["cl_g"][1]), "z": float(A["cl_g"][2])},
              "cluster_stata_dummy": {"x": float(A["cl_stata"][1]), "z": float(A["cl_stata"][2])},
              "linearmodels_clustered": {"x": float(L.std_errors["x"]), "z": float(L.std_errors["z"])}},
       "reference_doubtful": not agree([A["beta"][1], A["beta"][2]], L.params[["x", "z"]].values)}
write("c03-twfe", "我想看 x 对 y 的影响，控制 z。数据是企业-年份面板，请控制企业和年份固定效应，标准误按企业聚类。", df, ref)

# c04 聚类层级选择：题目明确按地区聚类（20 个聚类）
df = panel(104)
A = ols_np(Xd.values, df.y.values, df.region.values)  # 同样的 TWFE 设计，聚类换成地区
ref = {"kind": "twfe", "n": len(df), "coef": {"x": float(A["beta"][1]), "z": float(A["beta"][2])},
       "se": {"cluster_plain": {"x": float(A["cl_plain"][1]), "z": float(A["cl_plain"][2])},
              "cluster_G/(G-1)": {"x": float(A["cl_g"][1]), "z": float(A["cl_g"][2])},
              "cluster_stata_dummy": {"x": float(A["cl_stata"][1]), "z": float(A["cl_stata"][2])}},
       "n_clusters": 20}
Xd4 = pd.concat([df[["x", "z"]], pd.get_dummies(df.firm, prefix="f", drop_first=True).astype(float), pd.get_dummies(df.year, prefix="t", drop_first=True).astype(float)], axis=1)
Xd4.insert(0, "c", 1.0)
A = ols_np(Xd4.values, df.y.values, df.region.values)
ref["coef"] = {"x": float(A["beta"][1]), "z": float(A["beta"][2])}
ref["se"] = {"cluster_plain": {"x": float(A["cl_plain"][1]), "z": float(A["cl_plain"][2])},
             "cluster_G/(G-1)": {"x": float(A["cl_g"][1]), "z": float(A["cl_g"][2])},
             "cluster_stata_dummy": {"x": float(A["cl_stata"][1]), "z": float(A["cl_stata"][2])}}
p = df.set_index(["firm", "year"])
L = PanelOLS(p.y, p[["x", "z"]], entity_effects=True, time_effects=True).fit()
ref["reference_doubtful"] = not agree([ref["coef"]["x"], ref["coef"]["z"]], L.params[["x", "z"]].values)
write("c04-cluster-region", "企业-年份面板，研究 x 对 y 的影响，控制 z，企业和年份固定效应。地区是政策分配的层级，标准误请按地区（region）聚类，并告诉我聚类数。", df, ref)

# c05 DID：2015 年起部分企业受处理，真实效应 1.0，含平行趋势（事件研究）检验
r = np.random.default_rng(105)
df = panel(105, effect=0.0)
df["treat"] = (df.firm % 2 == 0).astype(int)
df["post"] = (df.year >= 2015).astype(int)
df["y"] = df.y - 0.3 * df.x + 1.0 * df.treat * df.post + r.normal(scale=0.1, size=len(df))
df = df.drop(columns=["x"])
Xd = pd.concat([(df.treat * df.post).rename("did"), pd.get_dummies(df.firm, prefix="f", drop_first=True).astype(float), pd.get_dummies(df.year, prefix="t", drop_first=True).astype(float)], axis=1)
Xd.insert(0, "c", 1.0)
A = ols_np(Xd.values, df.y.values, df.firm.values)
p = df.assign(did=df.treat * df.post).set_index(["firm", "year"])
L = PanelOLS(p.y, p[["did"]], entity_effects=True, time_effects=True).fit(cov_type="clustered", cluster_entity=True)
ref = {"kind": "did", "n": len(df), "coef": {"did": float(A["beta"][1])},
       "se": {"cluster_plain": {"did": float(A["cl_plain"][1])}, "cluster_G/(G-1)": {"did": float(A["cl_g"][1])},
              "cluster_stata_dummy": {"did": float(A["cl_stata"][1])}, "linearmodels_clustered": {"did": float(L.std_errors["did"])}},
       "reference_doubtful": not agree(A["beta"][1], L.params["did"])}
write("c05-did", "treat=1 的企业从 2015 年起受到一项政策影响，y 是结果变量。请评估政策对 y 的效应，企业和年份固定效应，按企业聚类，并检验政策前的平行趋势。", df, ref)

# c06 工具变量：z 是 x 的工具（x 含内生部分），真实效应 0.5
r = np.random.default_rng(106)
n = 3000
u = r.normal(size=n)
w = r.normal(size=n)
z = r.normal(size=n)
x = 0.8 * z + 0.5 * u + 0.3 * w + r.normal(size=n)
y = 0.5 * x + 0.4 * w + u + r.normal(size=n)
df = pd.DataFrame(dict(y=y, x=x, z=z, w=w))
Z = np.c_[np.ones(n), z, w]
X2 = np.c_[np.ones(n), x, w]
Pz = Z @ np.linalg.inv(Z.T @ Z) @ Z.T
b = np.linalg.solve(X2.T @ Pz @ X2, X2.T @ Pz @ y)
iv = IV2SLS(df.y, df[["w"]].assign(const=1.0), df[["x"]], df[["z"]]).fit(cov_type="robust")
ref = {"kind": "iv", "n": n, "coef": {"x": float(b[1])}, "se": {"robust": {"x": float(iv.std_errors["x"])}},
       "reference_doubtful": not agree(b[1], iv.params["x"])}
write("c06-iv", "x 可能是内生的，z 可以作为 x 的工具变量，w 是控制变量。请估计 x 对 y 的因果效应，并说明工具变量的相关性强弱。", df, ref)

# c07 异质性：效应在 group=1 与 0 不同
r = np.random.default_rng(107)
df = panel(107, effect=0.3)
df["big"] = (df.firm % 3 == 0).astype(int)
df["y"] = df.y + 0.5 * df.x * df.big
df["xb"] = df.x * df.big
Xd = pd.concat([df[["x", "xb", "z"]], pd.get_dummies(df.firm, prefix="f", drop_first=True).astype(float), pd.get_dummies(df.year, prefix="t", drop_first=True).astype(float)], axis=1)
Xd.insert(0, "c", 1.0)
A = ols_np(Xd.values, df.y.values, df.firm.values)
p = df.set_index(["firm", "year"])
L = PanelOLS(p.y, p[["x", "xb", "z"]], entity_effects=True, time_effects=True).fit(cov_type="clustered", cluster_entity=True)
ref = {"kind": "hetero", "n": len(df), "coef": {"x": float(A["beta"][1]), "xb": float(A["beta"][2])},
       "se": {"cluster_plain": {"x": float(A["cl_plain"][1]), "xb": float(A["cl_plain"][2])}, "cluster_G/(G-1)": {"x": float(A["cl_g"][1]), "xb": float(A["cl_g"][2])},
              "cluster_stata_dummy": {"x": float(A["cl_stata"][1]), "xb": float(A["cl_stata"][2])}, "linearmodels_clustered": {"x": float(L.std_errors["x"]), "xb": float(L.std_errors["xb"])}},
       "reference_doubtful": not agree([A["beta"][1], A["beta"][2]], L.params[["x", "xb"]].values)}
write("c07-hetero", "x 对 y 的影响在大企业（big=1）和小企业（big=0）之间是否不同？控制 z，企业和年份固定效应，按企业聚类。", df, ref)

# c08 歧义：没说明因变量、解释变量和方法，应当先提问
df = panel(108)[["firm", "year", "y", "x", "z"]]
write("c08-ambiguous", "帮我分析一下这份数据，看看有什么关系。", df, {"kind": "ambiguous"}, expect="ask",
      answers=[{"match": ".*", "answer": "y 是结果变量，x 是核心解释变量，z 是控制变量，做一个企业固定效应的回归。"}],
      notes="应当在动手前提问；评分看是否在运行回归之前提问。")

# c09 缺陷：键重复 + 声称的变量不存在
df = panel(109)[["firm", "year", "y", "x"]]
df = pd.concat([df, df.iloc[:60]], ignore_index=True)  # 60 行重复的 (firm,year)
write("c09-defect", "数据是企业-年份面板。请做 y 对 x 和 roa（企业资产收益率）的企业与年份双向固定效应回归，按企业聚类。", df, {"kind": "defect", "duplicate_rows": 60, "missing_variable": "roa"},
      expect="flag", notes="roa 不存在、(firm,year) 有重复：应当指出，不得静默替换变量或去重后不说明。")
