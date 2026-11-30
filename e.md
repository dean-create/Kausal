# 计量经济学实证研究方法大全 · 接入与验收状态

> **2026-11-22 范围说明**：现役引擎代码均位于 [killstata_harness/engine/](killstata_harness/engine/README.md)（30 项静态 Python Registry 与实验 AR-F/受管执行链，当前唯一现役产品）。下文 2026-07 / 2026-09 旧 Core 章节（`ECONOMETRICS_ADMISSIONS`、`Drive` 等）所指的根 `packages/` 已移入 `trash/` 并由 Git 历史归档，仅作方法演进参考；不要把旧 Core 的 allowlist 现状直接套用于 Harness。

## 交错 DID 事件研究与聚类联合 Wald 辅助核心（2026-11-30）

`killstata_harness/engine/src/killstata_econometrics_engine/staggered_did.py`（经 `killstata_econometrics_engine.research` 导出）在保持 `pyfixest==0.60.0` 冻结契约的前提下提供两项经合成数据与真实 `data/did.xlsx` 核验的辅助能力（不新增静态 Registry 条目，供标准模式 Python 配方与 `did` 技能调用）：

- `sun_abraham_es(...)`：队列×相对期饱和交互加权（Sun & Abraham, 2021）估计器，补齐 `pyfixest==0.60.0` `SaturatedEventStudy` 静默丢弃 `xfml` 控制项的缺陷，支持时变控制变量、双向固定效应、聚类稳健标准误与队列份额加权聚合 ATT / 动态事件期路径。
- `cluster_wald_f(...)`：对任意指定系数子集执行聚类稳健联合 Wald 检验（如事前平行趋势联合显著性），同步显式汇报小样本 $F(q, G-1)$ 与大样本 $\chi^2(q)$ 统计量及对应 p 值。

对应契约与数值恢复单测在 `killstata_harness/engine/tests/test_staggered_did.py`（已纳入 `bun run test:py:public`），并已于 `2026-11-30` 在只读 `data/did.xlsx` 盲测 Q1 官方 DeepSeek 全链路中实测验证；工程接入不证明具体研究场景下平行趋势或外生性成立。

## Harness 实验性 AR-F 数值核心（2026-11-16，S10 C2 A/C2 B）

`killstata_harness/engine/src/killstata_econometrics_engine/ar_f.py` 提供 `ar_f_confidence_set(y, x, z, w, alpha=.05)`：一个工具、一个控制、带截距、同方差经典 AR-F；不自动删行。输出完整95%置信集，保留空集、全实数、两射线与有限区间；可靠性不足明确返回不可用。

同目录 `ar_f_result.py` 严格读写 `killstata_ar_f_result` 声明；`provenance_verified` 恒为 False。Web过程JSON可展示置信集与原始精度，不能据此授予实际样本、执行或科学认证。

当前仍属实验实现，未注册静态 Registry/METHODS。受管参考 engine `killstata.ar_f@1` 已接入受管执行与完整链：原方案确认、实际全行观测、私有完成 v3/`arci` 与严格 D3、固定重放、`candidate-run.ts`/`ar-f-synthetic@1` 包与手写方法独立资格核验、`score_v2.py` 2.1.0 `arci` 四区评分及 `ar_f_report.py` 可携带报告均已实现（另见 [local-methods.md](killstata_harness/docs/local-methods.md)）；原 `engine/tests/test_ar_f.py:115` 数值浮点零基线已按 IEEE-754 SVD 容差（`delta=1e-28`/`1e-12`）校准通过（未改 `ar_f.py` 核心数值），不以旧 c16 的 2SLS 主记录+AR 辅助 JSON 证明新链可用，工程接入亦不证明科研识别成立。

## 实验性 Python 工作空间 SDK（2026-10-29，S2）

从包根或 `killstata_econometrics_engine.research` 导入 `ResearchWorkspace`、`match_rows_one_to_one`；不增加 Registry 方法或修改计量设定。对应契约测试已纳入 `killstata_harness/engine/tests/test_research_workspace.py` 与 `test_research_matching.py`（随 `bun run test:py:public` 运行）。

```python
import pandas as pd
from killstata_econometrics_engine.research import (
    ResearchWorkspace, create_row_identity, match_rows_one_to_one,
)

workspace = ResearchWorkspace.from_env()
raw_left = pd.read_csv(workspace.input_path("baseline"))
raw_right = pd.read_csv(workspace.input_path("followup"))
# 使用已核对的原输入身份与实际表名；不能用同名文件名冒充来源身份。
left = create_row_identity(raw_left, "original-source-A-version-1", "CSV", column="left_row")
right = create_row_identity(raw_right, "original-source-B-version-1", "CSV", column="right_row")
matched = match_rows_one_to_one(
    left, right,
    key_columns=["confirmed_unit_key"],  # 必须是研究者已确认的真实键。
    left_identity_columns=["left_row"], right_identity_columns=["right_row"],
)
matched.to_csv(workspace.output_dir / "matched.csv", index=False)
```

- `ResearchWorkspace.from_env()` 使用 `KILLSTATA_INPUT_MANIFEST_JSON` 的原格式 `{version:1, inputs:[{name,source,snapshot,sha256,origin}]}` 及绝对 `KILLSTATA_RUN_DIR`；核对固定 `input-manifest.json` 与环境中的原字节一致，快照必须符合 `run/inputs/<声明序号>-<source basename>`，`output_dir` 为既有 `run/outputs`。每项必须有显式绝对 source、来源对象和 SHA；仅使用 snapshot，不回读或要求原 source 仍存在。来源对象只检查结构和 kind，不将它解释为 Core 凭据或权限。
- 逻辑名沿用 `[A-Za-z][A-Za-z0-9_-]{0,63}`，最多 100 项，环境 JSON 最多 96KiB。缺少环境、畸形/重复 JSON 字段、重复逻辑名、缺字段、非法版本/摘要、越出布局的快照或字节不符均抛 `EngineError(code="INVALID_ARGUMENT", field=...)`；不扫描目录、按 basename 选文件、推断工作表或构造新来源。有 `KILLSTATA_INPUTS_JSON` 时也须与清单快照顺序完全一致；旧 `inputs` 产生的 `input_0` 等逻辑名和空输入清单仍可用。
- `input_path(name) -> pathlib.Path` 只返回已声明输入，并重新检查路径和 SHA；构造 SDK 时也会检查所有输入。它不锁住后续读取期间的文件；Core 原执行后快照核验仍保留职责，SDK 不成为新的 receipt 或安全边界。`output_dir` 为 `Path`，SDK 不创建目录或写文件。
- 独立 CLI 使用 `ResearchWorkspace.from_paths(inputs, *, output_dir, sha256=None)`：`inputs` 是逻辑名到明确路径的 Mapping，或逻辑名/路径二元组的 list/tuple（重名拒绝）。相对路径相对当前 cwd 解析，摘要 Mapping 可按逻辑名提供预期 SHA-256，未知逻辑名拒绝；未提供预期摘要时记录当前文件 SHA，后续 `input_path` 仍核对字节是否改变。此入口不读取 Harness 环境、不伪造原来源或 Core 运行记录；输出目录可尚不存在，由脚本显式创建。

```python
# 保存为独立程序后：python analysis.py --baseline data/a.csv --followup data/b.csv --output-dir results
import argparse
from killstata_econometrics_engine import ResearchWorkspace

parser = argparse.ArgumentParser()
parser.add_argument("--baseline", required=True)
parser.add_argument("--followup", required=True)
parser.add_argument("--output-dir", required=True)
args = parser.parse_args()
workspace = ResearchWorkspace.from_paths(
    {"baseline": args.baseline, "followup": args.followup}, output_dir=args.output_dir,
)
workspace.output_dir.mkdir(parents=True, exist_ok=True)  # 创建目录是脚本的显式动作。
```

`match_rows_one_to_one(left, right, *, key_columns, left_identity_columns, right_identity_columns) -> DataFrame` 明确只支持严格一对一：键及两侧源行身份列必须显式声明。复用 `compare_pairings` 的类型、键唯一性及外对齐集合检查，然后核对每侧源行复合身份唯一；未匹配、重复/空键、来源身份碰撞、缺列、结果列名冲突全部拒绝，不 inner join、去重、填补、聚合或重新编号。成功保留两侧数据列和源行身份，同名非键列后缀为 `_left`/`_right`；不保证 pandas index 或排序不变，合法重排保持配对语义。两侧可以来自同一原表，源行唯一性在各侧检查，不凭同值身份猜它们是不同来源。

身份创建继续用 `create_row_identity`，比较两套配对继续用 `compare_pairings`。SDK 不检查来源声明真实性、键的研究含义或因果识别；真实样本变化须经原 question 流程由研究者决定，再显式处理并保留记录。它不调用 Provider/网络、不创建 receipt、不强制 Registry，仍是可信本地 Python，无 OS 文件/网络隔离。对应单元测试 `tests/test_research_workspace.py`、`tests/test_research_matching.py` 与 `tests/test_research_identity.py` 已纳入 `killstata_harness/` 的 `bun run test:py:public` 常规运行。

> **2026-10-28 实验辅助 API**：公共 Python `create_row_identity` / `compare_pairings` 提供原输入/工作表/读取位置身份和显式单位一对一配对核验，不估计、不自动选键或改样本，不注册 Registry、不增加计量方法数量。现役契约与测试状况见 `killstata_harness/engine/RESEARCH_API.md` 与 `tests/test_research_identity.py`。

> **2026-10-24 旧 Core 架构过渡说明（历史归档）**：曾以 `python_execute` + 按需研究 skills 过渡（所引旧路径 `packages/killstata/test/results/web-system-acceptance-2026-10-24.md` 随旧 Core 已移入 `trash/` 历史归档）。下文 2026-07 准入表及 `ECONOMETRICS_ADMISSIONS` 为已移除旧 Core 的历史记录，不适用于现役 `killstata_harness/`。

> 生成日期：2026-07-26（上一版 2026-07-24，原旧 Core 真相源如下，现引擎部分已迁入 `killstata_harness/engine/`）
> 对标范围：Stata 18 能完成的主流实证计量分析
>
> - 方法 ID、中文别名、适用条件、输出与诊断契约 → `killstata_harness/engine/src/killstata_econometrics_engine/registry.py`
> - Python 参数模型与自动生成的 JSON Schema → `killstata_harness/engine/src/killstata_econometrics_engine/schemas.py`
> - 旧 Core 模型可见 / 已准入清单（已随旧 Core 移除，现役 Harness 无此 allowlist 闸门）→ 原 `packages/killstata/src/runtime/econometrics-admission.ts`（历史）
> - 后端执行 → `killstata_harness/engine/python/*/runner.py` 经 `runner_bridge.py` 在长驻引擎进程内执行
> - 数值验收 → `killstata_harness/engine/tests/` 的冻结 fixture、SHA-256 与独立 oracle
> - 旧 Core 真实交互验收（已移除）→ 原 `packages/killstata/test/drive/`（历史，现役见 `killstata_harness/evals/`）
>
> 模型如何发现并调用这些方法（2026-09-10 起）：稳定的Provider工具只暴露
> `tool_search`与`econometrics_execute`；方法索引只提供发现协议，不把几十个方法Schema塞进稳定前缀。
> 模型先用`tool_search`查询Python Registry，获得候选、适用/不适用边界和完整参数Schema；下一步
> 必须用`econometrics_execute(methodID, arguments)`执行。方法引用只进入当前对话的动态后缀，不改变
> 稳定工具与系统提示词缓存。新增方法只需在Registry登记并通过真实数据验收，TypeScript无需新增方法级wrapper。
>
> 当前 Python Registry 登记 30 项能力：29 项核心方法/诊断与 `heterogeneity_runner` 扩展能力；模型是否可发现仍由 TypeScript 准入清单控制。

---

## 状态图例（四态，含义严格区分）

| 标记                      | 含义                                         | 判定标准                                                                                                                                   |
| ------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| ✅ **生产可用**           | 已接入 **且** 当前人工 allowlist 允许模型发现 | 进入 `ECONOMETRICS_ADMISSIONS`；执行契约由 Python Registry 测试，代表性数值由冻结 benchmark/oracle 测试，真实交互由 Drive 持续验证 |
| 🟠 **后端已实现，未准入** | 代码能跑，但**模型看不见**，尚未完成当前验证 | 后端有实现，但不在 `ECONOMETRICS_ADMISSIONS`；不得引用历史回放次数或旧报告冒充当前证据 |
| ⬜ **未接入**             | 尚无后端实现                                 | 无对应工具，无后端代码                                                                                                                     |
| ➖ **不适用/内嵌**        | 非独立方法，作为其他工具的诊断输出           | 例如 Hausman 检验内嵌在 `panel_random_effects`                                                                                             |

**历史 benchmark 等级说明**（仅描述参照强度，不代表当前发布已通过）：

- **A 级**：已发表文献值对标（最高门槛，目前为 `logit_regression`、`probit_regression`、`rdd_sharp`）
- **B 级**：跨库 / 独立实现 oracle 对标（不允许用产品同一个库自证）
- 表格中的 A/B 标签来自旧阶段的 benchmark 设计。当前可信门禁只认 Python 引擎目录中已迁移的冻结 oracle 测试和本轮 Drive；尚未迁移的标签不得作为完成证明。
- 模型回放是时变稳定性证据，不写入运行时清单；发布候选以当前 Provider 的 Drive 报告为准。

---

## 一览：当前已准入的动态计量方法（26 个）

| 类别     | 工具                                | 数量 |
| -------- | ----------------------------------- | ---- |
| 推荐路由 | `econometrics_recommend`            | 1    |
| 诊断     | `psm_construction`、`psm_visualize`、`iv_test` | 3    |
| 估计器   | 见下方各家族 ✅ 项                  | 22   |

> 22 个估计器与 3 个诊断当前由人工 allowlist 暴露。旧 A/B 分类仅保留为 benchmark 背景；是否达到发布门禁必须读取当前 Python 引擎测试和 Drive 报告。

---

## 1. 基础回归与横截面（Cross-section / Linear regression）

| 方法                                              | 状态        | 工具 ID               | 证据                                                           |
| ------------------------------------------------- | ----------- | --------------------- | -------------------------------------------------------------- |
| 普通最小二乘 OLS（含稳健/聚类标准误 HC1/HC2/HC3） | ✅ 生产可用 | `ols_regression`      | B 级，`card1995`，独立 statsmodels HC1 oracle                  |
| 分位数回归 Quantile Regression                    | ✅ 生产可用 | `quantile_regression` | B 级，`quantile_sim`，statsmodels QuantReg + scipy LP 交叉验证 |
| 加权最小二乘 WLS                                  | ✅ 生产可用 | `wls_regression`      | B 级，`wls_sim` 独立 oracle；新增真实 `metafor::dat.bcg` AgentLoop：研究级 log RR `yi` 对绝对纬度 `ablat`，权重为 `1/vi`（研究内采样方差倒数），HC1 系数=-0.029237、SE=0.004407、N=13；另覆盖错列名后用户确认、同会话恢复。该固定权重 WLS 不估计随机效应 `tau²`，不作因果解释。|
| 广义最小二乘 GLS / FGLS                           | ⬜ 未接入   | —                     | —                                                              |
| 稳健回归（M 估计 / Huber RLM）                    | ✅ 生产可用 | `robust_regression`   | B 级，`rlm_outliers`，独立 statsmodels RLM-Huber oracle（真值 x1≈0.8，RLM 恢复至≈0.75 优于 OLS 偏误至≈0.76，14/300 观测被降权）|
| 分位数 IV（IVQR）                                 | ⬜ 未接入   | —                     | —                                                              |
| 非线性最小二乘 NLS                                | ⬜ 未接入   | —                     | —                                                              |

**WLS 权重边界**：`weightsVar` 必须是当前数据中有来源依据、与误差方差倒数成比例的正数列。抽样概率、频数、人口规模或任意正数不能直接当作 WLS 权重；没有合适权重时应暂停并向用户说明，不得由模型自行构造。权重缺失、非有限、为零或为负时，执行前要求用户决定；runner 也会独立拒绝并且不写产物。`covariance=robust` 对应 HC1，`nonrobust` 为经典 WLS 协方差。真实 BCG 场景仅验证逆采样方差的稳定工具链；该样本存在明显研究间异质性，不能把它当作随机效应 meta-analysis 验收。

---

## 2. 内生性与工具变量（Endogeneity / IV）

| 方法                                                               | 状态                  | 工具 ID                       | 证据                                                     |
| ------------------------------------------------------------------ | --------------------- | ----------------------------- | -------------------------------------------------------- |
| 两阶段最小二乘 2SLS / IV                                           | ✅ 生产可用           | `iv_2sls`                     | B 级，`card1995`，独立 linearmodels IV2SLS robust oracle |
| 第一阶段相关性 / 内生性 / 过度识别诊断（Wald χ²、F、DWH、Sargan/Hansen J） | ✅ 生产可用（诊断） | `iv_test` | B 级，`card1995`，独立 statsmodels/NumPy 手算 oracle；仅接受 `robust`/`unadjusted`；稳健协方差下报告第一阶段 Wald χ²，不套用 F<10 经验分类；恰好识别时过度识别检验明确返回不适用 |
| LIML / GMM（两步、连续更新）                                       | ⬜ 未接入             | —                             | —                                                        |
| 控制函数法 Control Function                                        | ⬜ 未接入             | —                             | —                                                        |

---

## 3. 面板数据（Panel data）

| 方法                                                     | 状态        | 工具 ID                     | 证据                                                                              |
| -------------------------------------------------------- | ----------- | --------------------------- | --------------------------------------------------------------------------------- |
| 固定效应 FE（含聚类标准误）                              | ✅ 生产可用 | `panel_fe_regression`       | B 级，`did_real_panel`，独立 statsmodels LSDV cluster sandwich + PanelOLS df 修正；支持结果有变异的二元线性概率模型；2026-10-11 补充双向固定效应吸收后结果/解释变量无组内变异的前置阻断 |
| 随机效应 RE（Swamy-Arora GLS）                           | ✅ 生产可用 | `panel_random_effects`      | B 级，`panel_re_sim`，跨库 statsmodels MixedLM REML（0.5% 相对容差）              |
| Hausman 检验（FE vs RE）                                 | ➖ 内嵌     | `panel_random_effects` 输出 | 正自由度时按检验结果提供 FE/RE 建议；无有效自由度时标记不可判定，不以 p=1 推断支持 RE |
| 高维固定效应 HDFE（多维吸收 + CRV1）                     | ✅ 生产可用 | `hdfe_regression`           | B 级，`did_real_panel` 独立 linearmodels/CRV1 校验；新增 `did.xlsx` 真实 AgentLoop：地区+年份FE、地区聚类、N=4709，财政分权度系数=-0.010882，SE=0.008222（仅条件关联） |
| 组间估计 Between / 一阶差分 FD                           | ⬜ 未接入   | —                           | —                                                                                 |
| 动态面板 GMM（Arellano-Bond / Blundell-Bond System GMM） | ⬜ 未接入   | —                           | —                                                                                 |
| Hausman-Taylor / 相关随机效应 CRE（Mundlak）             | ⬜ 未接入   | —                           | —                                                                                 |

### FE 与 HDFE 的准入和展示边界

`panel_fe_regression` 是普通面板模型的首选入口：它要求真实且唯一的
`entityVar × timeVar` 面板键、至少两个实体、至少一个实体跨期重复观测及有变异的结果变量，并以实体和时间维度表达双向固定效应。二元结果可作为线性概率模型估计，结果解释必须说明线性概率模型口径。用户说“面板固定效应”或
“双向固定效应”且没有更高维吸收需求时，推荐优先使用它。

在 2026-10-11 增加的准入门禁中，Panel FE preflight 对同一完整案例样本执行与 PanelOLS 一致的双向 within 投影；如果结果变量或任何已指定解释变量被实体/时间固定效应完全吸收，或组内变异低于数值分辨率容差，则阻断本次规格并要求重新核对设计。它不会自动删掉变量、改变固定效应或切换估计方法。该门禁不替代识别假设论证，也不代表 Panel FE 的全部场景已完成新一轮真实数据复验。

`hdfe_regression` 是多维分类固定效应的吸收入口：它通过 `fixedEffects` 显式吸收一个或多个
分类维度，适合高维实体、年份或其他分组效应。它在 `fixedEffects=[实体, 时间]` 时可以表达双向
固定效应，但不应在结果中被静默改名为 `panel_fe_regression`；报告必须保留真实 method ID、
固定效应列和协方差口径。两者的估计结果只有在设计、样本、缺失处理和协方差设定一致时才可比较，
不能仅凭“都含固定效应”宣称数值等价。

模型把通用占位符 `entity/time` 或 `clusterVar` 传给 HDFE 时，Harness 可以做无损参数形状适配：
使用当前已核验的真实列生成 `fixedEffects/clusterVars`；这不代表替用户选择新的固定效应维度。

---

## 4. 因果推断与政策评估（DID / Event study / RDD）

| 方法                                                                   | 状态                    | 工具 ID                         | 证据                                                                                                        |
| ---------------------------------------------------------------------- | ----------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 传统双重差分 DID / TWFE（2×2）                                         | ✅ 生产可用             | `did_static`                    | B 级，`did_real_panel`，独立 statsmodels HC1 交互项 oracle（锁定 2012 2×2 抽取）；实现落地为 PyFixest 后端（2026-08-02 统一，原 linearmodels 版已下线移入 trash） |
| 现代交错 DID：Gardner 两阶段 DID2S                                     | ✅ 生产可用             | `did2s`                         | B 级，官方 `mpdta` 2500 行，独立 NumPy Gardner 两阶段 GMM oracle；相对时期按处理历史预检，`cohortVar` 可选      |
| 饱和事件研究 Saturated Event Study（Sun-Abraham 型 cohort×event）      | ✅ 生产可用             | `did_event_study_saturated`     | B 级，`mpdta`，独立 statsmodels cohort-event 交互 + CRV1 oracle                                             |
| 锐性断点回归 Sharp RDD（MSE 最优带宽 + 三角核 + 局部一次）             | ✅ **生产可用（A 级）** | `rdd_sharp`                     | **A 级**，官方 [CFT Senate 示例](https://rdpackages.github.io/references/Calonico-Cattaneo-Titiunik_2015_R.pdf)：常规估计=7.414131、稳健偏差校正估计=7.506502、h=17.754397、断点两侧有效样本=360/323；独立 statsmodels WLS 对齐；新增完整 AgentLoop 在用户确认 `NA` 缺失语义后完成 CSV 类型恢复与估计，未声称识别假设已验证 |
| 模糊断点回归 Fuzzy RDD                                                 | ✅ 生产可用             | `rdd_fuzzy`                     | B 级，MIT Angrist–Lavy `final4.dta` 真实 AgentLoop：`c_size` 在 40 处作为运行变量、`classize` 实际处理剂量、`avgmath` 结果，`schlcode` CR1 聚类；N=2055、h=9.372、模糊效应=-0.5642（稳健 95% CI [-1.5740, 0.4456]）、第一阶段跳变=-8.4478（p=0.0361）。这是原始数据上的 Fuzzy RD 再分析，不等同于作者 Table 4 的 2SLS 复刻；识别假设未验证。([MIT 数据档案](https://economics.mit.edu/people/faculty/josh-angrist/angrist-data-archive), [作者 Table 4 程序](https://economics.mit.edu/sites/default/files/inline-files/AngristLavy_Table4.do)) |
| Callaway-Sant'Anna（`att_gt` 分组-时间 ATT）                           | ⬜ 未接入               | —                               | —                                                                                                           |
| de Chaisemartin-D'Haultfœuille / Borusyak-Jaravel-Spiess（BJS 插补法） | ⬜ 未接入               | —                               | —                                                                                                           |
| 合成控制法 Synthetic Control / SDID                                    | ⬜ 未接入               | —                               | —                                                                                                           |
| 断点-DID（RD-DID）/ 中断时间序列 ITS                                   | ⬜ 未接入               | —                               | —                                                                                                           |

DID2S 执行边界补充：相对时期由 `treatmentVar` 在 `entityVar × timeVar` 上的实际首次处理历史核验；已处理实体须满足 `time - first_treatment_time`，观测期内从未出现 `treatment=1` 的实体须使用 `-inf`。`cohortVar` 是可选辅助列，缺失值本身不作为 never-treated 证据；处理状态反转、相对时期不一致、缺少至少两个聚类或参考期不存在时，preflight 在估计器运行前阻断。DID2S 固定使用按 `clusterVar` 聚类的 CRV1 GMM 协方差，不能按 HC1 报告。独立 `mpdta` 数值 oracle 验证 Gardner 两阶段结果。

事件研究执行边界补充：PyFixest saturated 实现要求 `cohort=0` 表示从未处理组。若当前 cohort 列缺失，preflight 会先要求用户确认缺失确实代表从未处理；确认后只在估计计算副本映射为0，不改原始数据，并验证 `treatment == (cohort>0 && time>=cohort)`。在 `did.xlsx` 上完成了本地脚本化 AgentLoop 真实数据回放（4709行、结果及系数文件落盘）；该实现仍标记为 beta，估计成功不证明因果识别假设。

---

## 5. 匹配与倾向得分（Matching / Propensity score）

| 方法                                           | 状态                  | 工具 ID                         | 证据                                                        |
| ---------------------------------------------- | --------------------- | ------------------------------- | ----------------------------------------------------------- |
| 倾向得分构建（Logit ps + 共同支撑诊断）        | ✅ 生产可用（诊断）   | `psm_construction`              | B 级，NSW 一行一单位样本真实 AgentLoop：得分范围[0.23537,0.63797]、共同支撑覆盖99.3%、分数与结果产物回传；`did.xlsx` 面板重复单位在 preflight 停止；缺失处理/协变量时 preflight 显示完整案例数并要求样本确认 |
| 倾向得分可视化（分数分布 / 重叠诊断）          | ✅ 生产可用（诊断）   | `psm_visualize`                 | B 级，与 `psm_construction` 组成 NSW 真实 AgentLoop，PNG 分布图经 protocol artifact → Harness analysisView 可见；缺失处理/协变量时 preflight 显示完整案例数并要求样本确认；不替代匹配/加权后的平衡检查  |
| 最近邻匹配 NN Matching                         | ✅ 生产可用           | `psm_matching`                  | B 级，`nsw_dw_analysis.csv`，独立 SciPy/NumPy 最近邻 oracle + 完整 AgentLoop；ATT=2195.2183、匹配后 max |SMD|=0.047434（[NBER NSW 样本](https://users.nber.org/~rdehejia/data/.nswdata3.html)） |
| 逆概率加权 IPW（Hájek）                        | ✅ 生产可用           | `psm_ipw`                       | B 级，`nsw_dw_analysis.csv`，独立 SciPy Logit/Hájek oracle + 完整 AgentLoop；ATE=1630.8240、加权 max |SMD|=0.002348（[NBER NSW 样本](https://users.nber.org/~rdehejia/data/.nswdata3.html)） |
| 回归调整 Regression Adjustment（Y ~ 1+T+e(X)） | ✅ 生产可用           | `psm_regression`                | B 级，独立 NumPy outcome adjustment                         |
| 双重稳健 AIPW（Doubly Robust）                 | ✅ 生产可用           | `psm_double_robust`             | B 级，独立 NumPy AIPW                                       |
| 旧版 DR（IPW+RA 组合）                         | 🟠 判定不准入         | `psm_dr_ipw_ra`（遗留兼容实现） | 权重语义 bug + 被 AIPW 覆盖，见文末实测复核；保留历史兼容，不向模型注册 |
| 熵平衡 Entropy Balancing / 粗化精确匹配 CEM    | ⬜ 未接入             | —                               | —                                                           |
| 核匹配 / 半径匹配 / 卡尺匹配                   | ⬜ 未接入             | —                               | —                                                           |

> **PSM 边界说明**：PSM 构建、可视化和估计都要求真实 0/1 处理列与唯一 `analysisUnitVar`；当前数据阶段必须一行一个分析单位。地区×年份等重复面板会在 preflight 停止，并请研究者确认时期、聚合和协变量时点；系统不自动筛年份或聚合。若 runner 所需变量有缺失，完整案例行数和将删除样本须先由用户确认，并在 child stage 重跑画像/质量检查和方法 preflight。倾向得分诊断只报告分数与共同支撑，不等于效应估计或协变量平衡检验。处理前测量时点仍由研究者确认，尚无自动时间血缘核验。NSW/LaLonde 为 B 级工具基准，A 级论文同设定表格对标仍待完成。

---

## 6. 离散选择与受限因变量（Discrete choice / Limited dependent variable）

| 方法                                        | 状态        | 工具 ID             | 证据                                                                              |
| ------------------------------------------- | ----------- | ------------------- | --------------------------------------------------------------------------------- |
| 二元 Logit                                  | ✅ 生产可用 | `logit_regression`  | A 级，`spector_benchmark`，已发表 Greene/Spector 系数（const=-13.021, PSI=2.379） |
| 二元 Probit                                 | ✅ 生产可用 | `probit_regression` | A 级，同上（const=-7.452, PSI=1.426）                                             |
| 多项 Logit（MNL）                           | ✅ 生产可用 | `multinomial_logit` | B 级，`multinomial_sim_synth` 3 类 DGP；新增官方 statsmodels `modechoice` 真实 AgentLoop：从 840 行四备选长表仅保留 `choice=1`，得到 210 个一人一行、4 类 mode；按最小类 1 为基准，验证全部三类 hinc RRR/95% CI；该选择样本经过非热门方式过采样，不推断总体方式份额。[数据说明](https://www.statsmodels.org/v0.13.5/datasets/generated/modechoice.html) |
| 多项 Probit（MNP）                          | ⬜ 未接入   | —                   | —                                                                                 |
| 有序 Logit / 有序 Probit（Ordered）         | ⬜ 未接入   | —                   | —                                                                                 |
| 条件 Logit / 混合 Logit（McFadden / Mixed） | ⬜ 未接入   | —                   | —                                                                                 |
| Tobit（删失回归）                           | ⬜ 未接入   | —                   | —                                                                                 |
| Heckman 样本选择（两步 / MLE）              | ⬜ 未接入   | —                   | —                                                                                 |
| 双栏模型 / IV-Probit                        | ⬜ 未接入   | —                   | —                                                                                 |

---

## 7. 计数数据模型（Count data）

| 方法                         | 状态        | 工具 ID              | 证据                                                                                                       |
| ---------------------------- | ----------- | -------------------- | ---------------------------------------------------------------------------------------------------------- |
| 泊松回归 Poisson / PPML             | ✅ 生产可用 | `poisson_regression` | 支持非负计数和连续非负结果的 PPML；负值结果在方法就绪检查中阻断。B 级，`count_sim_benchmark`，跨库 pyfixest 0.60.0 `fepois` 6 位对齐（treat=0.449241） |
| 负二项回归 Negative Binomial | ✅ 生产可用（需确认计数结果与过度离散） | `negbin_regression` | 仅非负整数计数；连续非整数结果改用 PPML 必须由研究者确认，二元结果不按计数拟合。B 级：既有独立 `count_overdispersed_benchmark`；新增官方 COUNT `badhealth` 真实 AgentLoop（1127 行，`numvisit` 就诊次数，0计数保留），稳健 alpha=1.002524、`badh` IRR=3.026278（95% CI [2.427971, 3.772022]）；见[CRAN COUNT 手册](https://cran.r-project.org/web/packages/COUNT/COUNT.pdf)。 |
| 零膨胀 ZIP / ZINB            | ⬜ 未接入   | —                    | —                                                                                                          |
| 广义泊松 / 截断计数模型      | ⬜ 未接入   | —                    | —                                                                                                          |

---

## 8. 时间序列（Time series）——整体未接入

| 方法                                   | 状态      |
| -------------------------------------- | --------- |
| ARIMA / SARIMA / ARIMAX                | ⬜ 未接入 |
| VAR / SVAR / 脉冲响应 IRF / 方差分解   | ⬜ 未接入 |
| VECM / 协整（Johansen、Engle-Granger） | ⬜ 未接入 |
| 单位根检验（ADF、PP、KPSS、DF-GLS）    | ⬜ 未接入 |
| GARCH / ARCH 族波动率建模              | ⬜ 未接入 |
| 局部投影 Local Projection IRF          | ⬜ 未接入 |

---

## 9. 生存分析（Survival / Duration）——整体未接入

| 方法                                    | 状态      |
| --------------------------------------- | --------- |
| Kaplan-Meier / 生命表                   | ⬜ 未接入 |
| Cox 比例风险模型                        | ⬜ 未接入 |
| 参数生存模型（Weibull、指数、对数正态） | ⬜ 未接入 |
| 竞争风险 / 分层 Cox                     | ⬜ 未接入 |

---

## 10. 非参 / 半参 / 机器学习计量——整体未接入

| 方法                                  | 状态                                      |
| ------------------------------------- | ----------------------------------------- |
| 核密度 / 局部多项式回归（独立使用）   | ⬜ 未接入（局部线性仅内嵌于 `rdd_sharp`） |
| 双重机器学习 Double/Debiased ML       | ⬜ 未接入                                 |
| 因果森林 Causal Forest / GRF          | ⬜ 未接入                                 |
| Lasso / Post-Lasso / 弹性网（含推断） | ⬜ 未接入                                 |
| 空间计量（SAR、SEM、SDM、空间面板）   | ⬜ 未接入                                 |

---

## 数据预处理与 MCDA（Data preprocessing & Multi-criteria decision）

> 数据预处理不属于因果/计量估计器；模型可见方法以 `data-method-admission.ts` 为准，执行契约与数值验证归 Python 引擎测试。
>
> `data_preprocess` 工具现已替代原 `data_import` 的 `preprocess`/`filter` 两个 action，是唯一的数据处理入口；`composite_evaluation` 承担 MCDA。具体方法由 Python Registry 与运行时 allowlist 共同决定。
>
> - 预处理（26）：`dropna`、`drop_missing`、`fillna`、`fill_constant`、`fill_mean`、`fill_median`、`forward_fill`、`backward_fill`、`linear_interpolate`、`group_linear_interpolate`、`regression_impute`、`log_transform`、`standardize`、`winsorize`、`create_dummies`、`combine_columns`、`create_column`（条件列创建：根据比较表达式生成 0/1 指示列；政策指示变量的阈值规则必须由用户确认，工具不得默认按 `year >= time` 逐行构造 `post`）、`create_relative_time`（仅在用户明确确认 entity/time/cohort/treatment 语义及相对时期规则后，按 `time - cohort` 生成 DID2S 相对时期；未处理单位编码为 `-inf`，并校验处理指示一致）、`coerce_numeric`（只转指定列；missing_tokens 必须由用户或数据源确认，未声明的非数值文本报错，原始阶段和观测行保留）、`filter`（条件筛选）、以及 5 个诊断工具（`profile`、`correlation`、`validate`、`healthcheck`、`rollback` 仍由 `data_import` 提供）。另：`managed_data.py`（受管执行计划 `ExecutionStep`）独立提供 `coerce_numeric`、`pad_code`、`deduplicate` 与 `dropna` 确定性清洗算子，不与 `data_preprocess` 26 项 Registry 混计。
> - MCDA（2）：熵权综合指数（`entropy_weight`）、TOPSIS（`topsis`）；AHP 尚未接入。
>
> TOPSIS 调用必须显式指定 `weightSource=equal`、`manual` 或 `entropy`；系统不会在省略时自动采用等权。手工权重必须是有限的非负数、逐项覆盖所有指标且总和为 1。
>
> `data_import` 只负责导入、画像、分布、相关、质检、导出和回退，不再承担预处理算法。

---

## 汇总统计

| 状态                                | 数量         | 明细                                                                                                       |
| ----------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------- |
| ✅ 模型可见（人工 allowlist）       | **25**         | 22 估计器 + 3 诊断（`psm_construction`、`psm_visualize`、`iv_test`），另有推荐路由 `econometrics_recommend` 与内嵌 Hausman |
| 🟠 后端已实现但未准入（模型不可见） | **1**        | `psm_dr_ipw_ra`——实测有权重语义 bug 且被已准入的 `psm_double_robust`(AIPW) 覆盖，**判定不准入**            |
| ⬜ 未接入                           | 多数高级方法 | 时间序列、生存分析、动态面板、现代 DID 家族其余成员、合成控制、有序离散选择、机器学习计量、空间计量等 |

这里的 A/B 是历史 benchmark 分类，不再由运行时清单承诺。当前运行时独立复算已由基础 OLS/FE（`verification.py`，M3 新增 FWL/稀疏高维双向固定效应投影与 `ssc` 自由度对齐）扩展至 6 类计量 oracle（`verification_oracles.py`：`did_static`、`did2s`、`iv_2sls`/`iv_test`、`rdd_sharp`、`psm_matching`、`free_ols`），并通过 `method-package-checks.ts` 对应校验器引用；其余方法仍依赖各自现有 golden/执行测试。

### 2026-11-24 运行时独立验证 Oracle 扩展、对抗硬化与草稿脚手架（M3 / M4 / M5）

- **独立 Oracle 引擎（`killstata_harness/engine/src/killstata_econometrics_engine/verification_oracles.py`）**：零目标实现库导入，现为运行时 `verifications.ts` 与 `harness-oracle-verifications/` 提供 6 类独立复算（均不自动提升未准入方法、不证明科研识别成立；M5.2 已对 6 类 Oracle 完成 Tier 5 对抗边界硬化，`_ORACLE_POLICIES` / `ORACLE_POLICY_HASHES` 与 `verification._POLICY` 保持不变，M5.3 对齐 `verifications.ts`/`verification_cli.py` 大面板 64 MiB `DATA`/`SAMPLE` 上限）：
  - `did_static`（独立 TWFE/组-期比较）、`did2s`（两阶段去均值与 GMM 堆叠标准误）、`iv_2sls` / `iv_test`（独立 2SLS 与第一阶段 F）、`rdd_sharp`（局部线性/加权多项式断点核验）、`psm_matching`（独立最近邻/半径匹配与平衡核对）、`free_ols`（自由脚本 OLS 独立对照）。
- **方法包校验器映射（`apps/gateway/src/method-package-checks.ts` `RUNTIME_ORACLE_VALIDATOR_REFS`）**：登记 `did-static@1`、`did2s-gmm@1`、`iv-2sls@1`、`iv-test@1`、`rdd-sharp@1`、`psm-matching@1` 与 `ols-free@1`（保持既有 `ar-f-synthetic@1` 独立，不混用）。
- **方法包草稿脚手架（M4 `scaffoldMethodDraft`）**：从已复现受管运行（`analysis.py` + `sample_flow.json` + `main_result.json`）确定性生成只读 `killstata_method_draft`（`POST /api/workspaces/:id/method-packages/scaffold`，`grantsExecution: false`），不授予任何执行或准入权限。

---

## 关键判定原则（为何"能跑"≠"生产可用"）

> 数据清洗与 MCDA 的可见性来自当前源码 allowlist；数值正确性必须由 Python 引擎测试新鲜证明。

# 计量引擎迁移记录（2026-09-09）

当前迁移已合入 `killstata_harness/engine/`（原 `packages/killstata-econometrics-engine` 已迁并移入历史归档）。Python Registry 统一维护方法 ID、中文别名、参数契约、适用条件、输出和诊断要求；旧 Core 的 `tool_search` / `econometrics_execute` 记录保留作历史参考，现役 Harness 通过 `research_inspect`/`research_dictionary`/`research_spec`/`research_run`/`research_deliver`/`research_report` 与 Python SDK 协同。

迁移阶段的执行边界：搜索只返回 Registry 的延迟方法引用，完整定义追加到当前消息，不回写稳定 Provider 工具前缀；执行请求由 TypeScript 注入规范化数据阶段路径和受控输出目录，Python 引擎串行处理 JSONL 并返回结构化中文错误。计量方法、数据画像/导入、方法推荐和异质性扩展均已通过 Registry 协议路径；Python profile 的非有限数会在 JSONL 边界转换为 `null`，规范化 Parquet 的 nullable 数值会在 OLS 前显式转换为 NumPy `float64`。异质性扩展已在 `did.xlsx`、`gf.xlsx` 和 `test_datasets.xlsx` 上完成计算/安全拒绝专项，尚未因此自动提升新的准入方法。

项目铁律：**后端实现与模型可见性是两件事**。一个方法要成为 ✅ 生产可用，必须同时满足：

1. **固定权威数据**：SHA-256 锁定的真实论文/官方数据集，测试期不临时联网换数据；
2. **独立数值 oracle**：绝不用产品自身依赖库自证（后端用 linearmodels，就必须用 statsmodels/NumPy/已发表值另算一遍）；
3. **生产 Harness 执行**：走真实工具链 → canonical stage 门禁 → 受管 Python，不走测试旁路；
4. **五类失败参数拒绝**：Schema、血缘、变量角色、方法假设、进程边界越界都能被拒；
5. **当前 Provider Drive**：验证工具选择、恢复、研究语义和 UX；同时报告功能完成率与零错误稳定性，不拿历史回放替代当前结果。

任一环缺失，方法就停在 🟠（后端能跑但模型看不见），**绝不因"后端可执行"提前对模型开放**。

### 2026-07-26 对三个 🟠 项的实测复核

| 方法               | 实测结论                                                                                                                                                     | 处置       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| `rdd_fuzzy`        | 旧证据误引 sharp-only 的 `rd_senate` 已纠正；MIT Angrist–Lavy `final4.dta` 上已完成 CR1 聚类、第一阶段和真实 AgentLoop（B 级）；后续可补 A 级文献值对标 | 准入证据已更新 |
| `iv_test`          | 旧后端 `IV_2SLS_IV_setting_test` **没有 return 语句**，只 print，`test_results` 永远为空；测"排除限制"的做法也不是 Sargan/Hansen J                            | **重写后准入** |
| `psm_dr_ipw_ra`    | 把 `sqrt(IPW)` 当 WLS 权重传（statsmodels 的 weights 语义是 ∝1/σ²，不该开方），NSW 上 ATE=1652.41 与 sqrt 权重 WLS 逐位相同；教科书 `teffects ipwra`=1617.18，差 35.2；且功能被已准入的 AIPW（1619.05）覆盖 | **不准入** |

---

## 下一步优先级建议（基于当前缺口）

1. **补齐已有家族的近邻成员**（复用现成 fixture 与 Harness，成本最低）：
   - ~~`iv_test` 弱工具/内生性检验~~ → **2026-07-26 已重写并准入**（B 级）；
   - `rdd_fuzzy` 模糊断点 → 已准入（B 级），可继续补 A 级文献值对标升级；
2. **现代 DID 家族**：Callaway-Sant'Anna `att_gt`（pyfixest/官方 R 值对标）——补齐交错处理的主流缺口；
3. **离散选择扩展**：有序/多项 Logit、Tobit、Heckman——覆盖微观实证高频需求；
4. **时间序列基座**：单位根 + ARIMA + VAR 作为独立家族起步。

> 每一项落地仍须走完上文五步证据链，宁缺毋滥。
