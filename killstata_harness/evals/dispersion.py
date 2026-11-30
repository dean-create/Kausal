"""多分析者离散度：同一道题的多次独立运行，核心系数的离散程度相对标准误是多少倍。
用法：<runtime python> evals/dispersion.py <结果根目录...>   （只读已有的运行产物，不调用任何模型）
灵感：Huntington-Klein 等（Economic Inquiry 59(3)，2021）发现同一数据同一问题，估计值的标准差是通常报告标准误的 3–4 倍。
抽取方式：有账本的运行用后端核对过的 mainResult；没有账本的旧运行取交付的第一个匹配的 save_result JSON（可能是稳健性规格而不是主规格，所以只作参考）；再看交付的 save_result JSON（被解释变量对得上、含核心变量），再看交付的 CSV 表（含核心变量一行和 coef/se 列）。
抽不到的运行如实列为“未抽取”，不估计、不补。核心变量取自 case.json 的 mainSpec.expected[0]。
"""
import collections, json, pathlib, statistics, sys
import pandas as pd

CASES = pathlib.Path(__file__).resolve().parent / "cases"
COEF = ("coef", "coefficient", "estimate", "beta", "系数", "估计值")
SE = ("se", "std_error", "stderr", "std.err", "标准误", "robust_se", "se_cluster")


def from_json(p, dep, var):
    try:
        j = json.loads(p.read_text(encoding="utf-8"))
        names = j["coefficients"]["names"]; i = next(k for k, n in enumerate(names) if n == var or n.startswith(var + "["))
        if str(j.get("dependent", "")).lower() != dep.lower(): return None
        return float(j["coefficients"]["estimate"][i]), float(j["coefficients"]["std_error"][i]), str(p.name)
    except Exception:
        return None


def from_csv(p, var):
    try:
        df = pd.read_csv(p)
        lc = {c.lower().strip(): c for c in df.columns}
        cc = next((lc[k] for k in COEF if k in lc), None); sc = next((lc[k] for k in SE if k in lc), None)
        if cc is None or sc is None: return None
        key = next((c for c in df.columns if df[c].astype(str).str.strip().eq(var).any()), None) or None
        if key is None: return None
        row = df[df[key].astype(str).str.strip() == var].iloc[0]
        return float(row[cc]), float(row[sc]), str(p.name)
    except Exception:
        return None


def extract(run, dep, var):
    r = json.loads((run / "result.json").read_text(encoding="utf-8"))
    ds = sorted(r.get("deliveries") or [], key=lambda d: d["createdAt"])
    delivered = [f["path"] for f in (ds[-1]["files"] if ds else [])]
    out = run / "outputs"
    main_result = ((ds[-1].get("ledger") or {}).get("mainResult") if ds else None)   # 有账本的新运行：直接用后端核对过的主规格结果
    cand = ([out / main_result] if main_result else []) or [out / p for p in delivered if p.endswith(".json")] or sorted(out.rglob("*.json"))
    for p in cand:
        if p.exists():
            x = from_json(p, dep, var)
            if x: return x
    for p in [out / p for p in delivered if p.endswith(".csv")] or sorted(out.rglob("*.csv")):
        if p.exists():
            x = from_csv(p, var)
            if x: return x
    return None


def main(roots):
    by = collections.defaultdict(list)
    for root in map(pathlib.Path, roots):
        for run in sorted(root.glob("*-[0-9]*")):
            if not (run / "result.json").exists(): continue
            case = run.name.rsplit("-", 1)[0]; cj = CASES / case / "case.json"
            if not cj.exists(): continue
            spec = json.loads(cj.read_text(encoding="utf-8")).get("mainSpec")
            if not spec: continue
            r = json.loads((run / "result.json").read_text(encoding="utf-8"))
            if r.get("failure"): by[case].append((run.name, None, "运行被中断")); continue
            x = extract(run, spec["dependent"], spec["expected"][0]); by[case].append((run.name, x, None if x else "没抽到系数"))
    print(f"{'题':20s} {'核心变量':8s} 抽到/运行  均值      标准差    极差      报告SE(中位)  离散度/SE   与参考最大偏差")
    rows = []
    for case, runs in sorted(by.items()):
        spec = json.loads((CASES / case / "case.json").read_text(encoding="utf-8"))["mainSpec"]; var = spec["expected"][0]
        ref = json.loads((CASES / case / "reference.json").read_text(encoding="utf-8")); rc = (ref.get("coef") or {}).get(var)
        est = [x[0] for _, x, _ in runs if x]; ses = [x[1] for _, x, _ in runs if x]
        if len(est) >= 2:
            sd = statistics.stdev(est); mse = statistics.median(ses)
            dev = f"{max(abs(e - rc) for e in est):.2e}" if rc is not None else "—"
            print(f"{case:20s} {var:8s} {len(est)}/{len(runs)}      {statistics.mean(est):+.5f} {sd:.2e}  {max(est) - min(est):.2e}  {mse:.5f}       {sd / mse:.3f}       {dev}")
            rows.append({"case": case, "var": var, "n": len(est), "runs": len(runs), "mean": statistics.mean(est), "sd": sd, "median_se": mse, "ratio": sd / mse, "max_dev_from_reference": None if rc is None else max(abs(e - rc) for e in est)})
        else:
            print(f"{case:20s} {var:8s} {len(est)}/{len(runs)}      （不足 2 个，无法计算）  未抽取原因：{[w for _, _, w in runs if w]}")
    print(json.dumps(rows, ensure_ascii=False))


if __name__ == "__main__":
    main(sys.argv[1:])
