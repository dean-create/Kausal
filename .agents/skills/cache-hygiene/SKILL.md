---
name: cache-hygiene
description: >-
  Safely prunes disposable test caches under killstata_harness/.cache/ while preserving runtime, release, static fixture, doc, empty-parent, and symlink dependencies; also guides frozen-boundary-safe repository context cleanup. Use when tests bloat disk usage, before release verification, or during full-repo tidying.
---

# Cache Hygiene & Repo Cleanup Guard

用于在磁盘空间紧张、测试反复产生 `.cache/` 临时目录，或进行全仓库文件夹清理对齐时提供确定性守卫与一键回收。

## 快速命令（均在仓库根目录运行）

- 预览当前可清理缓存与释放估算（只读不删）：
  `python3 .agents/skills/cache-hygiene/scripts/prune_cache.py --dry-run`
- 按默认阈值执行自动清理（达标且无活跃测试进程时永久删除非白名单测试目录）：
  `python3 .agents/skills/cache-hygiene/scripts/prune_cache.py --auto`
- 强制全面清理 `.cache/`（仅保留 26 项白名单 + 2 个空父目录 + 仓内软链动态保护目标，及清理 `engine/.cache/`）：
  `python3 .agents/skills/cache-hygiene/scripts/prune_cache.py --apply`
- 临时跳过自动清理（如排查失败测试现场时）：在环境变量中设置 `KAUSAL_KEEP_TEST_CACHE=1`（兼容 `KILLSTATA_KEEP_TEST_CACHE=1`）。

## 强制安全守卫

1. **白名单分层**：脚本内置 26 项完整保留（含 `releases` 如 `.cache/releases/Kausal-win-x64/` 及 `win-staging` Windows 离线构建暂存目录）+ 2 个清空但保留空目录的父目录（`s09-branch-source-20261115`、`s12-proposer-20261116`）；`s05-fixture-migration-20261115`、`policy-fixture-migration-20261115` 等可自动重建的缓存目录可安全清理。
2. **动态软链扫描**：清理前自动扫描仓内指向 `.cache/` 的符号链接（排除 `node_modules/.bun` 与 `codex/`），若存在活跃指向目标则自动加入本轮豁免清单，避免类似 `packages/launcher/node_modules` 断链。
3. **只读安全与不穿透 symlink**：仅在 `os.path.realpath` 严格处于 `.cache/` 内时清理；遇到 symlink 只解绑链接本身，不对目标 chmod/递归；对受管 `0444`/`0555` 目录仅对非 symlink 项调整权限后删除。
4. **进程锁保护**：检测到活跃 `KillStata`、`codex app-server`、`bun test`、`pytest` 或 `apps/gateway` 进程时跳过清理。
5. **非缓存文件禁令**：源码、文档、证据与旧资产绝不由本脚本永久删除，须先查零引用且核对 `evals/runner/experiment.ts:260` 冻结 `sourcePaths`、SHA-256 演示文档与 `docs/protocol-coverage.md` 后移入根 `trash/`。

## 清理后标准验证

```bash
cd killstata_harness && bun --no-env-file scripts/doctor.ts && bun --no-env-file run typecheck:release && bun --no-env-file scripts/release.ts verify .cache/releases/killstata-harness-20261122-arm64
```
