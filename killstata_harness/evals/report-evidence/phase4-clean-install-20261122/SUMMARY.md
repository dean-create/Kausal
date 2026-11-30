# Phase 4 干净用户目录 macOS arm64 发行验收证据

2026-11-22，冻结源码提交：`3f6cd64e110f224db9721e9ab737c899977a0494`（Phase 4 保持产品源码零改动，与同源离线门禁、发行构建及 `Source-04` 冻结源完全一致）。

> **真实调用边界声明**：本轮干净安装全链路使用**本地模拟 OpenAI SSE 上游**（`realProviderCalls = 0`，未读取 `token.md` 或触碰宿主评测控制目录 `~/.killstata-harness/eval-control/`）。本文件执行时 `Source-04` 官方 DeepSeek（CSV → Excel）冻结包已完成只读核验、尚未运行（此后在同一提交 `3f6cd64e` 上已获用户批复并顺序通过四区严格验收，详见 [../deepseek-official-managed-20261122/SUMMARY.md](../deepseek-official-managed-20261122/SUMMARY.md)）；本文件仍仅代表本地受控发行与脱离主程序重跑验收。

## 1. 本地发行产物清单（macOS arm64）

- 发行目录：`.cache/releases/killstata-harness-20261122-arm64`（`177` 文件，含随包 `runtime/bun` `1.3.14`、`codex` `0.166.0`、`runtime/uv` `0.11.26`、`engine/src/killstata_econometrics_engine/inspect_tool.py`、`apps/gateway/src/main.js`、`apps/web/dist/index.html`）
  - `release-manifest.json` SHA-256：`25e73e647e0c883b1a4a4b63211c9b0bc94506b4572075620bab00d8ad1f5103`
- 发行压缩包：`.cache/releases/killstata-harness-20261122-arm64.zip`
  - 大小：`200,138,463` 字节，SHA-256：`3fa6f519c0303313699787e62af43cd0c2b7e0bbfcf8219634f1f1c170a8cb0b`
- 独立 Node 启动器：`.cache/releases/killstata-launcher-0.0.0-local.tgz`
  - 大小：`23,774` 字节，SHA-256：`e9d942e4c7b0be90a9078e8c48db717b79a4ab75bb12b4391c815be234b5db8e`

## 2. 干净用户目录实测（`run-clean-install.ts`）

- **隔离环境**：临时 `HOME` / `install` / `data` / `downloads` / `standalone` 均位于 `tmpdir()`；`PATH` 仅包含 `node`/`npm`/`npx` 符号链接与 `/usr/bin:/bin`（无全局 `bun`、`uv`、`python3`）。
- **安装与引导**：通过 `npx --yes --package killstata-launcher-0.0.0-local.tgz killstata-harness run --archive ... --archive-sha ... --manifest-sha ...` 自动解压校验并由随包 `uv 0.11.26` 创建独立 Python `3.12.13`（`73` 个已安装包，`environmentId = 8d0a331238d4009a67ecd74f33f32f827baa8efea3ff5eb8a2a6b75b4ee6c48b`），耗时 `102,651ms`（约 102.7s）完成健康检查并输出一次性启动链接。
- **网页受管全流程**（真实 Chromium，`1360x900`）：
  1. 点击「新建受管研究」，上传两份公开面板 CSV（`synthetic_panel_predictors.csv` + `synthetic_panel_outcomes.csv`）。
  2. 模拟模型共 `6` 轮请求，全部请求核实工具列表不含 `exec_command` / `write_stdin`。
  3. 确认前调用 `research_inspect(merge_check)` 返回 `matchedKeys = 48`、`1:1`；提交 `research_spec` 后在网页点击「确认，按此规格执行」并提交。
  4. `research_run` 完成：`nobs = 48`、`xEstimate = 2.5`（`xStdError = 0.19393247150305387`），生成 `4` 份受管产物；`research_deliver` 返回 `reproduction.status = "reproduced"`；`research_report` 生成 `9` 份论文表图文件（`table.{json,md,csv,tex,docx,xlsx}`、`report.md`、`coefficients.svg`、`derivation.json`）。
  5. 点击「查看结果」打开右侧画布与「完整复现包（含此报告与原始输入）」下载按钮（截图见 [installed-managed-report.png](installed-managed-report.png)），完成下载。
  6. **整页刷新行为实测**：`page.reload()` 后正常恢复对话消息、确认回答与结果卡，`inlineDeliveryCardAfterReload = false`（因 Codex `0.166.0` `historyMode: "legacy"` 不持久化 `dynamicToolCall` rollout 事件，对话流内联「查看结果」交付卡在刷新后不重现，属于已知限制），但点击右上角「打开交付与文件」后在画布「交付」标签页完整恢复「已复现」、4 份文件与「完整复现包（含此报告与原始输入）」（`reloadedCanvasDeliveryRestored = true`，截图见 [installed-reloaded-canvas.png](installed-reloaded-canvas.png)），全程 `browserErrors = 0`。
- **退出与独立重跑**：
  - 向启动器发送 `SIGINT` 后干净退出（`launcherExit = { code: 0, signal: null }`，无残留 Gateway/子进程）。
  - 下载的完整复现包（`599,068` 字节，SHA-256 `c49bc5130f3df0d4ace4b3fa5927d97e5165385567436f11ec7db6f7866c7056`）复制为只读权限 `0444`，在脱离主程序、仅保留 `/usr/bin:/bin` 与独立 `HOME` 下由受管 Python 直接运行 `python bundle.zip --output ...`：
  - 返回 `exit 0`，`replay-result.json` 状态 `strict_bytes_match`（`reason = "analysis_and_report_artifacts_match"`），**4 份分析产物 + 9 份报告文件共 13/13 全部逐字节匹配**，`credentialLeakHits = 0`。
- **完整机器回执**：[VERIFICATION.json](VERIFICATION.json)
