---
name: causal-mixtape
description: "现代因果推断实证工具箱：TWFE 对比 CS-DID/SA/BJS、合成双重差分 sdid、交互固定效应 gsynth、Oster 敏感性边界、随机化推断 ri_test 与分组交互陷阱。"
---
> 开源参考适配自：`Jill0099/causal-inference-mixtape`（Scott Cunningham《Causal Inference: The Mixtape》）与世界银行 DIME Analytics 实证指南（已按 Kausal `pyfixest`/`statspai` 引擎适配）。

# 现代因果推断实证工具箱

面对交错处理、潜在遗漏变量或小样本政策冲击，单靠静态 TWFE 不足以支撑因果结论，应按设计选用异质性稳健估计量与敏感性分析。

## 1. TWFE vs. 异质性稳健估计量（CS-DID / SA / BJS）

- 多处理队列（staggered adoption）下，静态 TWFE 隐含“已处理组作为晚处理组对照”的负权重比较。
- 必须并行报告 `sp.callaway_santanna`（CS-DID）、`sp.sun_abraham`（SA）或 `sp.did_imputation`（BJS）作为主估计或核心稳健性对照，并用 `save_result` 分别保存。

```python
import pyfixest as pf
import statspai as sp
from killstata_econometrics_engine.research import save_result

twfe = pf.feols("y ~ treat:post + c1 | entity + year", df, vcov={"CRV1": "entity"})
cs = sp.aggte(sp.callaway_santanna(df, y="y", g="first", t="year", i="entity", bstrap=False), type="simple")
bjs = sp.did_imputation(df, y="y", group="entity", time="year", first_treat="first", cluster="entity")
sa = sp.sun_abraham(df, y="y", g="first", t="year", i="entity", cluster="entity")
save_result(twfe, "twfe_ref.json", data=df, label="Static TWFE")
save_result(cs, "cs_att.json", data=df, label="CS-DID ATT")
save_result(bjs, "bjs_att.json", data=df, label="BJS Imputation")
save_result(sa, "sa_att.json", data=df, label="Sun-Abraham")
```

## 2. 合成双重差分（`sdid`）与广义合成控制（`gsynth`）

- 当平行趋势存疑或处理单位较少时，使用 `sp.sdid`（Arkhangelsky et al. 2021）结合个体与时间权重，或 `sp.gsynth`（Xu 2017）吸收交互固定效应。
- 务必固定 `seed`（或使用解析/无推断模式先做冒烟检查），保证重放一致。

```python
import statspai as sp

d_sd = df.assign(treated=(df["treat"] * df["post"]).astype(int))
res_sdid = sp.sdid(
    d_sd,
    outcome="y",
    unit="entity",
    time="year",
    treat="treated",
    se_method="placebo",
    n_reps=20,
    seed=42,
)
res_gs = sp.gsynth(
    d_sd,
    outcome="y",
    unit="entity",
    time="year",
    treat="treated",
    n_factors=1,
    min_T0=3,
    placebo=False,
    seed=42,
)
print(res_sdid.estimate, res_gs.estimate)
```

## 3. Oster (2019) 遗漏变量敏感性与随机化推断（`ri_test`）

- **Oster 边界**：通过对比短/长回归的系数与 $R^2$ 变动，评估不可观测选择强度 $\delta$ 与识别集合 $[\beta^*, \tilde{\beta}]$ 是否跨零。
- **随机化推断**：在随机分配或少量处理聚类下，用 `sp.ri_test` 置换处理分配获取精确 Fisher p 值（固定 `seed`）。

```python
import statspai as sp

ob = sp.oster_bounds(data=df, y="y", treat="x", controls=["c1", "c2"], delta=1.0)
ri = sp.ri_test(
    data=df,
    y="y",
    treat="treat",
    interact="post",
    absorb=["entity", "year"],
    stat="ols",
    cluster="entity",
    n_perms=100,
    seed=42,
)
print(ob.delta_star, ob.beta_adjusted, ri["p_value"])
```

## 4. 异质性分析陷阱：交互项 vs. 分组回归（Split-sample）

- **严禁直接目测两个子样本回归的显著性差异**（“A 组显著、B 组不显著”不等于两组效应存在统计差异）。
- 必须用全样本交互项模型检验组间差异系数 $\gamma$ 的显著性；若固定效应或控制变量在不同子组间结构不同，需使用完全交互（fully interacted）模型，而非仅交互核心处理变量。
