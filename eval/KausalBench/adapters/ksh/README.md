# Kausal (`ksh`) Adapter for KausalBench-120

本目录负责将 `KausalBench-120` 题卡对接至 `killstata_harness`（`ksh`），支持 `no-skill` / `free`（标准主赛道）/ `managed`（严格受管零 Shell 安全子轨）三种模式。

## 常用命令

```bash
PY=~/.killstata-harness/runtime/venv/bin/python

# Tier-0：零 Token 全量离线门禁（120 题 Schema + SHA-256 + 双实现重跑 + 全部单测）
$PY eval/KausalBench/adapters/ksh/run_tier.py --tier 0 --rerun-builders

# Tier-1：Canary-20 零 Token 干跑演练
$PY eval/KausalBench/adapters/ksh/run_tier.py --tier 1 --mode free --dry-run

# Tier-2：指定切分/模块批量跑分并输出六维帕累托看板（默认盲盒隔离 holdout）
$PY eval/KausalBench/adapters/ksh/run_tier.py --tier 2 --split dev --mode free --out-dir eval/KausalBench/results/dev-free
```
