# KillStata Empirical Econometrics Benchmark (`/eval/`)

`/eval/` 是独立于具体 Agent Harness 的**实证计量经济学评测基准资产包**（与 `killstata_harness/` 平级），用于客观评估任何本机计量研究智能体（如 `KillStata Harness (ksh)`、Stata MCP、Claude Code 或其他研究工作台）在经典计量估计、中式脏 Excel 清洗、研究边界拒答/追问以及学界前沿方法上的真实能力。

> **冻结隔离声明**：本目录与 `killstata_harness/evals/` 完全解耦，绝不修改 `killstata_harness/evals/cases/c01–c16`、`oracles-v2/c01–c04` 或既有冻结评测清单。

---

## 1. 分层结构与 36 题主力卷

| 分类目录 | `tier` | 题号范围 | 定位 |
| --- | --- | --- | --- |
| `cases/core-methods/` | `core` | `m01–m16`（16 题） | 覆盖 `e.md` 全部 25 项已准入方法 + 实验 `ar_f`，`ksh` 必过门禁 |
| `cases/dirty-excel/` | `core` | `d01–d06`（6 题） | 中式脏 Excel 工程陷阱（多表/合并表头/前导零/重名区县/单位哨兵/混报期/断档缩尾） |
| `cases/judgment-refusal/` | `core` | `j01–j06`（6 题） | 研究边界反例（面板误跑 PSM、FE 共线、非法 WLS 权重、因果夸大、坏控制、负值 PPML），强算数字直接判失败 |
| `cases/extended-frontier/` | `extended` | `x01–x05`（5 题） | 学界高频前沿摸底（CS-DID `att_gt`、SCM/SDID、Tobit、Heckman、有序 Logit），不阻塞 `core` 门禁 |
| `cases/private-real/` | `private` | `p01–p03`（3 题） | 私有真实业务 Excel 基线（只读挂载仓库根 `data/*.xlsx`，数据与索引受 `.gitignore` 保护） |

### 目录布局

```text
eval/
├── README.md                  # 本说明文档
├── AGENTS.md                  # /eval/ 局部开发与数据安全约束
├── schemas/                   # 三大统一 JSON 契约（Draft 2020-12）
│   ├── case.schema.json       # killstata_eval_case_v1
│   ├── oracle.schema.json     # killstata_eval_oracle_v1
│   └── submission.schema.json # killstata_eval_submission_v1
├── datasets/
│   ├── public-classic/        # 开源经典小表 + manifest（SHA-256 + 许可证）
│   ├── public-synth/          # 确定性种子数据生成脚本（DGP + 中式脏 Excel）
│   └── private-real/          # [.gitignore] 私有真实 Excel 与只读登记索引
├── cases/                     # 题卡（case.json + 纯自然中文 prompt.md）
├── oracles/                   # 每题独立双实现 build_oracle.py + oracle.json + provenance.json
├── scorer/                    # 100% 确定性评分器与正负变异测试
│   ├── score_submission.py
│   └── tests/test_scorer.py
├── adapters/
│   └── ksh/                   # KillStata Harness 薄适配器与 score_v2/dispersion 桥接
└── scripts/
    ├── verify_all_oracles.py  # 全量 Schema / SHA-256 / 双实现精度 / naive_traps 硬门禁
    └── register_private_case.py # 私有 Excel 只读登记与新题脚手架
```

---

## 2. 双实现 Oracle 与 `naive_traps` 硬门槛

所有数值类题目（`task_kind` 为 `point_estimate` 或 `confidence_set`）入库必须同时满足：

1. **独立双实现交叉校验**：`build_oracle.py` 必须用两套不同实现（如 `pyfixest` ↔ `statsmodels`/`linearmodels`/显式 NumPy 矩阵、`rdrobust` ↔ 手写三角核局部加权线性 WLS、`statsmodels` MLE ↔ `scipy.optimize` 手写负对数似然）独立求解，且满足：
   - `cross_validation.impl_a != cross_validation.impl_b`；
   - `max_rel_diff < 1e-8` 或 `max_abs_diff < 1e-8`（均须为有限非负数）。
2. **朴素反例必败校验（`naive_traps`）**：每道数值题至少记录 1 个常见实证误区基线（如忽略清洗、未聚类用 HC1、交错 DID 跑静态 TWFE、PPML 改跑 `log(y+1)` OLS、弱工具误用 Wald CI），并在构建时实算断言 `exceeds_tolerance == true`，杜绝无法区分能力的水题。
3. **纯自然提问（零考试腔）**：`prompt.md` 保持真实研究者的自然中文提问，不注入“请严格按以下 JSON 格式输出”等人工指令；结果结构化由各被测端薄适配器负责，评分 100% 确定性、零 LLM 裁判。

---

## 3. 公开 / 私有数据分层与只读保护

- **公开层（入 Git）**：`datasets/public-classic/` 仅放开源经典小表并附 SHA-256 与协议清单；`datasets/public-synth/` 通过固定随机种子脚本确定性复现。
- **私有层（`.gitignore` 隔离，绝不入库）**：`eval/datasets/private-real/`、`eval/results/`、`eval/.cache/` 已在仓库根 `.gitignore` 忽略。
- **只读铁律**：仓库根 `data/*.xlsx` 视为不可变只读资产，任何脚本、适配器与评测运行都不得就地改写原文件；`case.json` 中固化其 SHA-256 并在校验与测试中核验零改动。

---

## 4. 常用命令

以下命令默认使用项目 Python 环境（`~/.killstata-harness/runtime/venv/bin/python`）：

### 4.1 校验全量题卡与双实现 Oracle

```bash
PY=~/.killstata-harness/runtime/venv/bin/python

# 静态核验全部 case.json / oracle.json Schema、输入 SHA-256、双实现误差与 naive_traps
$PY eval/scripts/verify_all_oracles.py

# 额外重跑每道数值题的 build_oracle.py，验证完全可复现且与已落盘 oracle.json 一致
$PY eval/scripts/verify_all_oracles.py --rerun-builders
```

### 4.2 运行确定性评分器与自测

```bash
PY=~/.killstata-harness/runtime/venv/bin/python

# 运行评分器正负变异单测
$PY -m pytest eval/scorer/tests/test_scorer.py

# 对单个 submission.json 打分并写出 score.json
$PY eval/scorer/score_submission.py \
  --case eval/cases/core-methods/m01-ols-hc/case.json \
  --oracle eval/oracles/m01-ols-hc/oracle.json \
  --submission eval/results/example/submission.json \
  --out eval/results/example/score.json
```

`score_submission.py` 退出码约定：`0` 表示评分执行完成（通过与否见输出 JSON 的 `passed` 字段）；`2` 表示参数、文件读取或 JSON 语法错误；若需在 CI 中未通过即返回 `1`，可附加 `--exit-nonzero-on-fail`。

### 4.3 登记新的私有真实 Excel 题（只读）

```bash
PY=~/.killstata-harness/runtime/venv/bin/python

$PY eval/scripts/register_private_case.py \
  --case-id p04-custom-panel \
  --excel /path/to/private_data.xlsx \
  --sheet Sheet1 \
  --title "自定义私有面板基准" \
  --methods panel_fe_regression
```

脚本仅以只读模式读取 Excel、计算 SHA-256 并生成模板，绝不修改原始工作簿。

---

## 5. 竞品与多 Harness 适配指南

`/eval/` 通过三份 JSON 契约解耦被测系统：

1. 读取 `case.json` 与 `prompt.md` 获取输入文件、读取规格（`read_spec`）、预设交互脚本（`interaction_script`）与资源限制（`limits`）。
2. 在目标 Harness（如 `ksh`、Stata MCP、Claude Code 等）中执行研究任务，收集模型输出、估计结果文件、诊断清单与追问记录。
3. 编写薄适配器将原生输出归一化为符合 `eval/schemas/submission.schema.json`（`killstata_eval_submission_v1`）的 `submission.json`。
4. 调用 `eval/scorer/score_submission.py` 得出确定性评分报告。

关于 `KillStata Harness (ksh)` 的三模式（`no-skill` / `free` / `managed`）运行器与 `score_v2` 溯源叠加评分，详见 `eval/adapters/ksh/README.md`。
