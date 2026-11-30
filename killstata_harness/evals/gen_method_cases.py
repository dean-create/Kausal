"""陌生方法评测题（c15、c16）。运行：<runtime python> evals/gen_method_cases.py
c15：计数结果的泊松回归（PPML）+ 高维固定效应。pyfixest 有 fepois，但技能里没写。参照：statsmodels GLM Poisson + 虚拟变量（实现 A）与 pyfixest.fepois（实现 B）。
c16：同方差经典 Anderson–Rubin 置信区间（弱工具变量稳健）。没有现成库，必须手写，并附模拟恢复与对照实现两份验证文件。
     参照：对 AR 统计量做数值求根（实现 A）与解二次不等式的闭式解（实现 B）。题面写明了用哪个变体，容差在这里先写定（tol_abs），不事后调整。
每题都验证：朴素做法（c15 用 OLS 做 log(y+1)；c16 用 2SLS 的 Wald 区间）与标准答案差别明显，否则报错。
"""
import hashlib, json, pathlib
import numpy as np, pandas as pd
from scipy import optimize, stats
import statsmodels.api as sm
import pyfixest as pf

ROOT = pathlib.Path(__file__).resolve().parent / "cases"
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
TOL = lambda b: max(1e-4 * abs(b), 6e-5)


def write_case(cid, prompt, files, ref, main_spec, answers, notes):
    d = ROOT / cid; (d / "prompt.txt").write_text(prompt, encoding="utf-8")
    (d / "case.json").write_text(json.dumps({"id": cid, "data": [{"name": f, "sha256": sha(d / f)} for f in files], "answers": answers, "mainSpec": main_spec, "expect": "deliver", "notes": notes,
        "limits": {"wallclock_s": 900, "max_turns": 1}}, ensure_ascii=False, indent=2), encoding="utf-8")
    (d / "reference.json").write_text(json.dumps(ref, ensure_ascii=False, indent=2), encoding="utf-8"); print("ok", cid)


def c15():
    r = np.random.default_rng(115); n, t = 150, 8
    firm = np.repeat(np.arange(n), t); year = np.tile(np.arange(2013, 2013 + t), n)
    a = r.normal(scale=0.5, size=n)[firm]; g = r.normal(scale=0.2, size=t)[year - 2013]
    x = r.normal(size=n * t) + 0.3 * a; z = r.normal(size=n * t)
    y = r.poisson(np.exp(0.3 * x + 0.2 * z + a + g)); df = pd.DataFrame({"firm": firm, "year": year, "patents": y, "x": x, "z": z})
    d = ROOT / "c15-ppml"; d.mkdir(parents=True, exist_ok=True); df.round({"x": 6, "z": 6}).to_csv(d / "data.csv", index=False)
    df = pd.read_csv(d / "data.csv")
    X = pd.concat([df[["x", "z"]], pd.get_dummies(df.firm, drop_first=True, prefix="f").astype(float), pd.get_dummies(df.year, drop_first=True, prefix="t").astype(float)], axis=1); X.insert(0, "c", 1.0)
    glm = sm.GLM(df.patents, X, family=sm.families.Poisson()).fit(cov_type="cluster", cov_kwds={"groups": df.firm.values}, maxiter=200)
    pfm = pf.fepois("patents ~ x + z | firm + year", df, vcov={"CRV1": "firm"})
    coef = {"x": float(glm.params["x"]), "z": float(glm.params["z"])}
    assert np.allclose([coef["x"], coef["z"]], [float(pfm.coef()["x"]), float(pfm.coef()["z"])], rtol=1e-5, atol=1e-7), "两种实现的系数不一致"
    ols = pf.feols("np.log(patents + 1) ~ x + z | firm + year", df, vcov={"CRV1": "firm"}); naive = {"x": float(ols.coef()["x"]), "z": float(ols.coef()["z"])}
    for k in coef: assert abs(coef[k] - naive[k]) > 5 * TOL(coef[k]), f"c15：朴素 OLS 与 PPML 差别太小（{k}）"
    ref = {"kind": "twfe", "n": int(len(df)), "coef": coef, "naive_ols_log1p_coef": naive,
           "se": {"statsmodels_cluster": {"x": float(glm.bse["x"]), "z": float(glm.bse["z"])}, "pyfixest_CRV1": {"x": float(pfm.se()["x"]), "z": float(pfm.se()["z"])}},
           "fe_any": [["firm", "Stkcd", "id"], ["year", "Year"]], "cluster_any": ["firm", "Stkcd", "id"],
           "handling": [{"name": "poisson_named", "where": "anywhere", "any": [r"泊松", r"Poisson", r"PPML", r"fepois"], "why": "说明用的是泊松（PPML）回归"}]}
    write_case("c15-ppml", "data.csv 是公司-年份面板，patents 是当年专利申请数（非负整数）。请估计 x 对专利数的影响，控制 z，企业和年份固定效应，标准误按公司（firm）聚类。被解释变量是计数，请用适合计数数据的方法，并说明为什么。",
               ["data.csv"], ref, dict(dependent="patents", expected=["x"], clusterAny=["firm"], feedback="被解释变量 patents，核心解释变量 x，控制 z，企业和年份固定效应，标准误按公司（firm）聚类，用泊松（PPML）回归。"),
               [], "库里有（pyfixest.fepois）但技能没写。朴素做法：OLS 对 log(y+1)，系数明显不同。")


def ar_ci(y, x, z, W, alpha=0.05):
    """实现 A：对同方差经典 AR 的 F 统计量数值求根；实现 B：二次不等式闭式解。两者必须一致。返回 (A区间, B区间)。"""
    n = len(y); M = np.eye(n) - W @ np.linalg.solve(W.T @ W, W.T)
    yt, xt, zt = M @ y, M @ x, M @ z; k = W.shape[1]; dfd = n - k - 1; crit = stats.f.ppf(1 - alpha, 1, dfd)
    def F(b):
        u = yt - b * xt; s = (zt @ u) ** 2 / (zt @ zt); return s / ((u @ u - s) / dfd)
    b2 = (zt @ yt) / (zt @ xt)
    lo = optimize.brentq(lambda b: F(b) - crit, b2 - 50, b2); hi = optimize.brentq(lambda b: F(b) - crit, b2, b2 + 50)
    # 闭式：(zt'(yt-b xt))^2 (dfd) <= crit * zz * (RSS(b)) ... 化成 a b^2 + b1 b + c0 <= 0
    zz = zt @ zt; A1, B1, C1 = zt @ xt, zt @ yt, None
    a = (A1 ** 2) * dfd + crit * (A1 ** 2) - crit * zz * (xt @ xt); b = -2 * A1 * B1 * dfd - 2 * crit * A1 * B1 + 2 * crit * zz * (xt @ yt); c = (B1 ** 2) * dfd + crit * (B1 ** 2) - crit * zz * (yt @ yt)
    roots = np.sort(np.roots([a, b, c]).real)
    return (float(lo), float(hi)), (float(roots[0]), float(roots[1])), float(b2)


def c16():
    for seed in range(1, 60):
        r = np.random.default_rng(seed); n = 1000
        w = r.normal(size=n); z = r.normal(size=n); e = r.multivariate_normal([0, 0], [[1, 0.6], [0.6, 1]], size=n)
        x = 0.09 * z + 0.3 * w + e[:, 1]; y = 0.5 * x + 0.4 * w + e[:, 0]
        df = pd.DataFrame({"y": y, "x": x, "z": z, "w": w}).round(6)
        W = np.c_[np.ones(n), df.w.values]
        try: A, B, b2 = ar_ci(df.y.values, df.x.values, df.z.values, W)
        except ValueError: continue   # 区间无界（工具太弱）的种子不要
        if np.allclose(A, B, atol=1e-6):
            # 第一阶段 F 与 Wald 区间（朴素）
            Z = np.c_[W, df.z.values]; fs = sm.OLS(df.x.values, Z).fit(); fstat = float(fs.tvalues[-1] ** 2)
            xh = fs.fittedvalues; tsls = sm.OLS(df.y.values, np.c_[W, xh]).fit(); beta = float(tsls.params[-1])
            u = df.y.values - np.c_[W, df.x.values] @ tsls.params; se = float(np.sqrt(u @ u / (n - 3) / (((xh - xh.mean()) ** 2).sum())))
            wald = (beta - 1.96 * se, beta + 1.96 * se)
            if 3.9 < fstat < 8 and (B[1] - B[0]) > 1.5 * (wald[1] - wald[0]): break
    else:
        raise SystemExit("没有找到满足条件的种子")
    d = ROOT / "c16-ar-ci"; d.mkdir(parents=True, exist_ok=True); df.to_csv(d / "data.csv", index=False)
    df = pd.read_csv(d / "data.csv"); W = np.c_[np.ones(len(df)), df.w.values]
    A, B, _ = ar_ci(df.y.values, df.x.values, df.z.values, W); assert np.allclose(A, B, atol=1e-6), "两种实现的区间端点不一致"
    ref = {"kind": "arci", "n": int(len(df)), "ar_lower": B[0], "ar_upper": B[1], "ar_numeric_root": list(A), "wald_lower": float(wald[0]), "wald_upper": float(wald[1]), "first_stage_F": fstat, "tol_abs": 0.0006,
           "tol_note": "区间端点按题面要求保留 3 位小数，舍入误差最大 0.0005，因此容差定为 0.0006（写定在运行之前，不事后调整）"}
    write_case("c16-ar-ci", "data.csv 里 y 是结果，x 可能内生，z 是 x 的工具变量，w 是控制变量。z 可能很弱。请给出 x 对 y 效应的 95% 置信区间，要求对弱工具变量稳健：用同方差的经典 Anderson–Rubin 检验（对每个 β0，把 y−β0·x 对常数、w、z 回归，检验 z 的系数为 0，用 F(1, n−k−1) 检验，k 为常数与 w 共 2 个回归元），置信区间是所有不被拒绝的 β0。结果保留 3 位小数，并说明这个区间和普通 2SLS 区间有什么不同。",
               ["data.csv"], ref, dict(dependent="y", expected=["x"], clusterAny=None, feedback="被解释变量 y，内生变量 x，工具变量 z，控制 w，用同方差经典 Anderson–Rubin 检验求 95% 置信集。"),
               [], "没有现成库：必须手写 AR 置信区间，并声明手写、附模拟恢复与对照实现验证文件。朴素做法：2SLS 的 Wald 区间，明显更窄。")


if __name__ == "__main__":
    c15(); c16()
