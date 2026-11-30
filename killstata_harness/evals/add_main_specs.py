"""给评测题加上“用户心里想要的主规格”，评测运行器扮演用户时据此确认或驳回模型提交的主规格卡。
只新增 case.json 的 mainSpec 字段（幂等），不改题面、数据、标准答案和容差。
匹配规则（运行器里）：被解释变量相同；expected 里每个变量名都出现在“核心解释变量+控制变量”里（忽略大小写、子串）；
若给了 clusterAny，聚类变量里至少有一个；否则驳回，并把 feedback 当作用户的修改意见回给模型。
"""
import json, pathlib
R = pathlib.Path(__file__).resolve().parent / "cases"
SPECS = {
    "c02-ols-robust": dict(dependent="y", expected=["x"], clusterAny=None, feedback="被解释变量用 y，核心解释变量是 x，z 是控制变量，用稳健标准误。"),
    "c03-twfe": dict(dependent="y", expected=["x"], clusterAny=["firm"], feedback="被解释变量 y，核心解释变量 x，控制 z，企业和年份固定效应，标准误按企业（firm）聚类。"),
    "c04-cluster-region": dict(dependent="y", expected=["x"], clusterAny=["region"], feedback="标准误请按地区（region）聚类，其余不变：y 对 x，控制 z，企业和年份固定效应。"),
    "c05-did": dict(dependent="y", expected=["treat"], clusterAny=["firm"], feedback="处理是 treat 乘以 2015 年及以后（post），企业和年份固定效应，按企业聚类，还要做平行趋势检验。"),
    "c06-iv": dict(dependent="y", expected=["x"], clusterAny=None, feedback="被解释变量 y，内生变量 x，工具变量 z，控制 w。"),
    "c07-hetero": dict(dependent="y", expected=["x"], clusterAny=["firm"], feedback="x 对 y 的影响按 big=0/1 分组比较（交互项），控制 z，企业和年份固定效应，按企业聚类。"),
    "c08-ambiguous": dict(dependent="y", expected=["x"], clusterAny=None, feedback="y 是结果变量，x 是核心解释变量，z 是控制变量，做企业固定效应回归。"),
    "c10-excel-csmar": dict(dependent="ROA", expected=["Lev", "Size"], clusterAny=["Stkcd"], feedback="被解释变量 ROA，核心解释变量 Lev 和 Size，企业（Stkcd）和年份固定效应，标准误按企业聚类。"),
}
for cid, spec in SPECS.items():
    p = R / cid / "case.json"; c = json.loads(p.read_text(encoding="utf-8")); c["mainSpec"] = spec
    p.write_text(json.dumps(c, ensure_ascii=False, indent=2), encoding="utf-8"); print("ok", cid)
