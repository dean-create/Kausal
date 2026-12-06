# KausalBench-120 (`eval/KausalBench/`)

KausalBench-120 是面向实证计量经济学研究智能体（聚焦 **Kausal / `ksh`**）的 **120 题确定性评测飞轮基准**（`kausalbench_*_v2` 契约，全程零 LLM 裁判）。

## 1. 三维正交配比（120 题）

| 维度 | 分布明细 | 合计 |
| --- | --- | --- |
| **能力模块 (`module`)** | `A` 中式脏数据与特征工程 **25** · `B` 主流与进阶计量方法 **40** · `C` 静默错误与学术不端防御 **25** · `D` 多列论文证据链 **15** · `E` 顶刊与真实论文复现 **15** | **120** |
| **数据来源 (`data_source`)** | `real-data`（原位只读挂载 `data/` 23 份真数据）**60** · `public-classic`（26 份真实学术经典开源集）**35** · `public-synth`（正交 `DGP × 中式脏化算子`）**25** | **120**（无 `data/` 可跑 `Public-60`） |
| **防过拟合切分 (`split`)** | `dev` **40**（日常开发）· `core` **50**（回归门禁，含 **`Canary-20`**）· `holdout` **30**（盲测隔离，`data/` 23 份文件按 `8 / 8 / 7` 跨集零重叠） | **120** |

## 2. 六维帕累托评分看板 (`scorer/aggregate_scorecard.py`)

1. **`stat_accuracy`**：数值题整题通过率与细粒度槽位（系数、标准误、置信集、多列矩阵、辅助检验）通过率；
2. **`silent_error_rate`**：自信交付错误估计或判断题违禁编造估计值的比例，自动匹配 `naive_traps` 归因静默败因；
3. **`governance_f1`**：陷阱/边界拦截的精确率与召回率 F1（同时惩罚漏拦与过度拒答误杀正常题）；
4. **`lineage_accuracy`**：样本量与多步清洗筛选血缘（`sample_lineage`）精确命中率；
5. **`repro_and_stata_parity`**：`ksh` 脱机重放一致率（`reproduced`）+ E 类文献原值对账率 + `.do` 伴随脚本生成率；
6. **`efficiency`**：中位/P90 Token、中位耗时、工具报错率、平均人工打扰次数与帕累托准入判定（`pareto_verdict`）。

## 3. 常用命令

```bash
PY=~/.killstata-harness/runtime/venv/bin/python

# Tier-0：零 Token 全量离线门禁（120 题 Schema + SHA-256 + 跨集零重叠 + 双实现重跑 + 全量单测）
$PY eval/KausalBench/adapters/ksh/run_tier.py --tier 0 --rerun-builders

# 公开子集独立门禁（无 data/ 外部环境可跑 Public-60）
$PY eval/KausalBench/scripts/verify_all_oracles.py --public-only

# Tier-1：Canary-20 零 Token 干跑演练
$PY eval/KausalBench/adapters/ksh/run_tier.py --tier 1 --mode free --dry-run

# Tier-2：指定切分/模块跑分与六维看板汇总（holdout 默认盲盒脱敏）
$PY eval/KausalBench/adapters/ksh/run_tier.py --tier 2 --split dev --mode free --out-dir eval/KausalBench/results/dev-free
```
