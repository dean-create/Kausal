"""给 reference.json 增加一个标准误口径 pyfixest_CRV1（pyfixest 自己的聚类 SE）。
原因：参考口径原先没有 pyfixest 的值，而它是研究者最常用的实现之一；缺它属于评测集缺口。
只新增口径键，不改系数、不改容差、不改已有口径的值；幂等。
"""
import json, pathlib
import pandas as pd, pyfixest as pf
R = pathlib.Path(__file__).resolve().parent / "cases"
def upd(cid, formula, vcov, terms):
    p = R / cid / "reference.json"; ref = json.loads(p.read_text(encoding="utf-8"))
    df = pd.read_csv(R / cid / "data.csv")
    m = pf.feols(formula, df, vcov=vcov)
    se = {k: float(m.se()[k]) for k in terms}
    # 系数必须与已有参考一致，否则不写入
    for k in terms:
        assert abs(float(m.coef()[k]) - ref["coef"][k]) <= 1e-8 * max(1, abs(ref["coef"][k])), (cid, k)
    name = "pyfixest_HC1" if vcov == "HC1" else "pyfixest_CRV1"
    ref["se"][name] = se
    p.write_text(json.dumps(ref, ensure_ascii=False, indent=2), encoding="utf-8"); print(cid, name, se)
upd("c02-ols-robust", "y ~ x + z", "HC1", ["x", "z"])
upd("c03-twfe", "y ~ x + z | firm + year", {"CRV1": "firm"}, ["x", "z"])
upd("c04-cluster-region", "y ~ x + z | firm + year", {"CRV1": "region"}, ["x", "z"])
df5 = pd.read_csv(R / "c05-did" / "data.csv"); df5["did"] = df5.treat * df5.post; df5.to_csv(R / "c05-did" / "_tmp.csv", index=False)
m = pf.feols("did ~ 1 | firm + year", df5.assign(y=df5.y), vcov={"CRV1": "firm"}) if False else None
p5 = R / "c05-did" / "reference.json"; r5 = json.loads(p5.read_text(encoding="utf-8"))
m = pf.feols("y ~ did | firm + year", df5, vcov={"CRV1": "firm"})
r5["se"]["pyfixest_CRV1"] = {"did": float(m.se()["did"])}; assert abs(float(m.coef()["did"]) - r5["coef"]["did"]) < 1e-8
p5.write_text(json.dumps(r5, ensure_ascii=False, indent=2), encoding="utf-8"); (R / "c05-did" / "_tmp.csv").unlink(); print("c05-did pyfixest_CRV1", r5["se"]["pyfixest_CRV1"])
d7 = pd.read_csv(R / "c07-hetero" / "data.csv"); p7 = R / "c07-hetero" / "reference.json"; r7 = json.loads(p7.read_text(encoding="utf-8"))
m = pf.feols("y ~ x + xb + z | firm + year", d7, vcov={"CRV1": "firm"})
for k in ("x", "xb"): assert abs(float(m.coef()[k]) - r7["coef"][k]) < 1e-8
r7["se"]["pyfixest_CRV1"] = {k: float(m.se()[k]) for k in ("x", "xb")}
p7.write_text(json.dumps(r7, ensure_ascii=False, indent=2), encoding="utf-8"); print("c07 pyfixest_CRV1", r7["se"]["pyfixest_CRV1"])
