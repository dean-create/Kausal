# 官方 DeepSeek 严格受管版（Source-04）CSV → Excel 验收证据

2026-11-22，冻结源码提交：`3f6cd64e110f224db9721e9ab737c899977a0494`（macOS arm64，Codex `0.166.0`，`pyfixest.feols@0.60.0`，`scorer_v2 2.1.0`）。

用户明确批准按 `killstata_harness/.cache/deepseek-official-managed-20261122/REVIEW.md` 顺序执行 `Source-04`：先准入并运行 CSV（`c9cec041bea0190f5567e18b6369729f21c29030dc5846a9b682ceecf5a1cad5`）；仅当四区严格 `matched`、`completeSuccess = true`、新增 unknown 为 `0`、pending 为 `0` 且 cleanup 确认后，才准入并运行 Excel（`b46c97d8df9b1d1067f4025a5ce9e94036a32c11c878a8a4b181dc4495408bdd`）。

## 1. 总结结果（两题全通过，四区严格 `matched`）

- **CSV（`glm-csv-fe-public`，先执行）**：`exitCode = 0`，耗时 `61.92s`，`completeSuccess = true`，`excelAllowed = true`。
- **Excel（`glm-excel-fe-public`，CSV 严格通过后自动准入执行）**：`exitCode = 0`，耗时 `66.526s`，`completeSuccess = true`。
- 两题均通过 `profile: "managed"` 与交付过滤机制闭合了 [Source-03 CSV 首评](../deepseek-official-report-csv-20261116/SUMMARY.md) 暴露的两项未知（`commands_count = 0` 消除确认前未分类命令；受管交付只冻结 4 份核心可重放产物，使 `delivery.reproduction.status = "reproduced"`）。
- 两题全程 `sourceDrift = []`（318 冻结文件零漂移）、`exactCredentialLeakHits = []`、`cleanup.confirmed = true`（worker 已退出、adapter 已关闭、SSE 流已关闭）。

## 2. 逐题明细与用账核对

| 指标 | 1 CSV（`glm-csv-fe-public`） | 2 Excel（`glm-excel-fe-public`） | 合计 / 结账后累计 |
| --- | --- | --- | --- |
| Manifest SHA-256 | `c9cec041bea0190f5567e18b6369729f21c29030dc5846a9b682ceecf5a1cad5` | `b46c97d8df9b1d1067f4025a5ce9e94036a32c11c878a8a4b181dc4495408bdd` | — |
| 运行状态 / 耗时 | `exitCode = 0` / `61.92s` | `exitCode = 0` / `66.526s` | 均无超时 / 重试 |
| 请求数 / 命令数 | `10` 请求 / `0` 命令 | `13` 请求 / `0` 命令 | 本批新增 `23` 请求 |
| 输入 Token（含缓存命中） | `200,646`（缓存 `181,120`） | `208,547`（缓存 `197,632`） | `409,193`（缓存 `378,752`） |
| 输出 / 推理（含于输出）/ 总 Token | `7,077` / `3,743` / `207,723` | `7,639` / `4,471` / `216,186` | `14,716` / `8,214` / `423,909` |
| 主规格确认 / 估计值 | 确认 1 次；`N = 48`，`x = 2.5`，`SE = 0.19393247150305387` | 确认 1 次；`N = 48`，`x = 2.5`，`SE = 0.19393247150305387` | — |
| 交付与工具链路 | `research_inspect`×8、`research_spec`、`research_run`、`research_deliver`（`reproduced`，4 文件）、`research_report` | `research_inspect`×4、`research_spec`、`research_run`、`research_deliver`（`reproduced`，4 文件）、`research_report` | 均成功交付且 `reproduced` |
| `score_v2` 四区结果 | `engineering` / `numerical` / `necessaryDecisions` / `delivery` 全 `matched` | `engineering` / `numerical` / `necessaryDecisions` / `delivery` 全 `matched` | `completeSuccess = true` |
| 同 owner 账本结账状态 | `seq = 115`，`totalKnownSpent = 739,660`，`newUnknown = 0`，`pending = 0` | `seq = 143`，`totalKnownSpent = 955,846`，`newUnknown = 0`，`pending = 0` | 原 45,513B 前缀（SHA `3cdeaf69...`）、5 笔旧 unknown 与 `5,020,480` 预留原样保留 |

## 3. 边界说明与归档索引

- 本目录仅保存脱敏后的只读聚合回执：[CSV-CLOSEOUT.json](CSV-CLOSEOUT.json)、[csv-summary-v2.json](csv-summary-v2.json)、[EXCEL-CLOSEOUT.json](EXCEL-CLOSEOUT.json)、[excel-summary-v2.json](excel-summary-v2.json)。
- 本批次验证范围限定于官方 `deepseek-flash`（`https://api.deepseek.com/v1`）在 macOS arm64 上对两份公开合成数据集的端到端严格受管运行；**不等于**对 S07/S08/S09/S10/S12 其余续作、私有 6 份 Excel 基线或 Linux/Windows 平台的自动验收。Source-02 与 Source-03 原首评与账本前缀均原样保留。
