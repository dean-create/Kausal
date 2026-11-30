# KillStata Harness (`ksh`) 薄适配器

本目录是将根目录 `/eval/` 评测集（harness-agnostic benchmark）挂载到 `KillStata Harness (ksh)` 的薄适配器与双层审计桥接层，**零侵入** `killstata_harness/` 源码，且不触碰既有冻结集 `killstata_harness/evals/`。

## 文件清单

| 文件 | 职责 |
| --- | --- |
| `run-eval-case.ts` | 端到端运行单道 `/eval/` 题目：隔离 `KILLSTATA_DATA_DIR`、`startGateway({ port: 0 })`、上传原始输入、自动确认 Excel `read-spec`、订阅 SSE 应答主规格卡与预设澄清、采集产物并串联归一化与评分。 |
| `normalize.py` | 确定性读取单次运行产物目录（`run_meta.json`, `events.jsonl`, `deliveries.json`, `final_text.txt`, `outputs/**`），输出符合 `killstata_eval_submission_v1` 契约的 `submission.json`。绝不从自由文本正则编造估计值。 |
| `score-ksh-overlay.py` | 对单次运行叠加 `ksh` 溯源/复现/纪律审计（`reproduced`、主规格确认、受管 0 shell、`no-skill` 0 技能、受管 `run.observed.json` 一致性及可选只读 `score_v2.py` 桥接），并支持多轮运行 `dispersion` 聚合。 |
| `tests/` | Python 离线单元测试（`test_normalize.py`、`test_overlay.py`）与 Bun 离线单元测试（`run-eval-case.test.ts`，`realProviderCalls = 0`）。 |

## 三种运行模式

- `--mode no-skill`：在临时目录用 `captureProductSnapshot(..., { kind: "none" })` 构造零技能产品快照并经 `experiment.product` 注入 `startGateway`，启动 `free` 线程；在不改动 `killstata_harness/` 的前提下确保 `materialized_skills_count == 0`。
- `--mode free`：加载完整内置技能快照，启动 `profile: "free"` 线程。
- `--mode managed`：加载完整内置技能快照，启动 `profile: "managed"` 严格受管线程（关闭 shell，仅开放结构化工具与受管重放）。

## 用法示例

```bash
# 1. 离线 dry-run（零外网调用，校验 case.json、输入 SHA-256 与 no-skill 快照构造）
bun eval/adapters/ksh/run-eval-case.ts \
  --case eval/cases/core-methods/m07-did2s-staggered/case.json \
  --mode no-skill \
  --out eval/results/dry-m07 \
  --dry-run

# 2. 受控官方 DeepSeek 运行（自动串联 normalize.py -> score_submission.py -> score-ksh-overlay.py）
bun eval/adapters/ksh/run-eval-case.ts \
  --case eval/cases/core-methods/m07-did2s-staggered/case.json \
  --mode free \
  --out eval/results/smoke-20261128/m07-free \
  --model deepseek-chat \
  --base-url https://api.deepseek.com/v1

# 3. 单独归一化已有运行目录
~/.killstata-harness/runtime/venv/bin/python eval/adapters/ksh/normalize.py \
  --run-dir eval/results/smoke-20261128/m07-free \
  --case eval/cases/core-methods/m07-did2s-staggered/case.json \
  --out eval/results/smoke-20261128/m07-free/submission.json

# 4. 单独运行 ksh 叠加审计或多次运行 dispersion 汇总
~/.killstata-harness/runtime/venv/bin/python eval/adapters/ksh/score-ksh-overlay.py \
  --run-dir eval/results/smoke-20261128/m07-free \
  --submission eval/results/smoke-20261128/m07-free/submission.json \
  --out eval/results/smoke-20261128/m07-free/overlay.json

~/.killstata-harness/runtime/venv/bin/python eval/adapters/ksh/score-ksh-overlay.py \
  --dispersion eval/results/batch-run-1 eval/results/batch-run-2 \
  --out eval/results/dispersion.json
```

## 安全与熔断约束

- 仅在非 `--dry-run` 时从环境变量（`DEEPSEEK_API_KEY`）或仓库根 `token.md` 在内存中读取凭据，绝不写入 `run_meta.json`/`events.jsonl`/stdout/stderr。
- 运行结束前自动全目录扫描密钥字面与常见 `sk-`/`Bearer`/私钥格式；命中即失败退出。
- 通过 `AdapterAccounting` 监控上游终态：遇到 HTTP `402`/`401`/`403`/`5xx` 或网络错误（`fetch_failed`）立即熔断并中断回合，不重试。

## 离线测试

```bash
~/.killstata-harness/runtime/venv/bin/python -m pytest eval/adapters/ksh/tests/
bun test eval/adapters/ksh/tests/run-eval-case.test.ts
```
