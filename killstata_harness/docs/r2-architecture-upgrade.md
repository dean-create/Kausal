# R1/R2 架构升级方案与落地总览（M1–M5）

> **日期**：2026-11-26 | **基线提交**：`18871384`（Phase E）+ 工作区 M1–M4 / E2E / M5.1–M5.3 改动与收口复验

本文档总结对照讨论构想与现役 `killstata_harness/` 的 R1 实事求是评估结论，以及已合入生产代码的 R2 架构升级（M1–M4）、M5 对抗硬化与全链路验收结果。

---

## 1. R1 评估结论：采纳 vs 舍弃

| 类别 | 构想 | 结论 | 依据 |
|---|---|---|---|
| **采纳（M1）** | 6 维确定性数据画像、字典-画像一致性交叉核对、受管清洗算子扩展、建模前数据质量门禁、Workspace 历史字段建议、大面板 `state_limit` 卸载 | **已落地** | 全部为可确定性复算/静态审计的数据工程增强，不破坏 Codex 会话主轴与只读原始数据边界 |
| **采纳（M2）** | `retrieveProductSkills` 生产路由、有界只读工作流阶段投影（`workflowStage`/`dataQualityGate`/`pendingValidators`）、结构化诊断校验替代 `/\d/` | **已落地** | 保持“Codex 为会话唯一状态机、Gateway 不另建状态机”，同时把软文本门禁升级为可校验结构化契约 |
| **采纳（M3）** | `verification.py` FWL/稀疏双向固定效应与 `ssc` 自由度对齐；`did`/`iv`/`rdd`/`psm`/自由 OLS 独立统计 oracle 升入运行时 | **已落地** | 严格隔离目标实现库，独立复算输出只回答数值/规范可比性，不越界宣称因果识别成立 |
| **采纳（M4）** | `evolution_snippet.py`、`killstata_diagnostics_export` → `collect_diagnostics.py` → `mine_v2.py --collect-diagnostics` 离线闭环、`<Diagnostics />` 前端挂载、`scaffoldMethodDraft` | **已落地** | 严格保持离线聚合与人工批准边界（`proposalEligible: False`、`grantsExecution: false`） |
| **舍弃** | 研究会话中在线改写 `SKILL.md` / 提示词 | **拒绝** | 违反可复现与受控自进化边界；技能修改必须经离线检验与独立批准应用流程 |
| **舍弃** | 打开 `multi_agent=true` 或用多代理拆分替代单研究主链 | **拒绝** | 现役 `codex app-server` 单线程 + `research` 沙箱契约已明确边界，避免多代理状态漂移 |
| **舍弃** | 按模型/自信度动态放松 HITL 主规格或数据确认门槛 | **拒绝** | 主规格确认、读取确认与受管清洗确认属于不可妥协的人类核准门禁 |
| **舍弃** | 维护 Harness Tree 或按厂商/模型分叉多套 `SKILL.md` | **拒绝** | 技能只保留单一产品源，按 `retrieveProductSkills` 确定性裁剪并在 `experiment` 锁定 `static` |

---

## 2. M1–M4 核心改动与契约摘要

- **M1 数据智能与大面板修复**：
  - `apps/gateway/src/research-state.ts`：大产物（`expected-preview.json`、`preview.json`、`*.{frame,step}.json`）改走 `BLOB`（64 MiB）并压缩行数组（`ROW_ARRAY_LIMIT=64`），消除 4,709+ 行面板触发 `state_limit` 400 的问题。
  - `engine/src/killstata_econometrics_engine/data_profile.py`：`PROFILER_VERSION = "2.0.0"`，新增 `6dim-v1` 确定性规则（哨兵值、IQR/偏度异常、面板缺口、常量列、空白/大小写漂移）。
  - `managed_data.py` & `data_changes.py` & `data-changes.ts`：新增 `coerce_numeric`、`pad_code`、`deduplicate`、`dropna` 算子与 `units_by_frame`（`unitsByFrame`）实改量纲追踪；`evaluate_quality_gate` / `enforce_quality_gate` / `check_composite_key_uniqueness` 与 `composite-key-check.json`（`0o600`）守卫组合主键与样本流失。
  - `data-dictionary.ts` / `dictionary-service.ts` / `http.ts`：输出只读 `consistencyIssues` 与跨工作区历史 `suggestions`（`source: "suggested"`）。
- **M2 动态 Harness 组装与结构化验证**：
  - `codex-home.ts` / `workspaces.ts` / `execution-snapshot.ts`：生产接入 `retrieveProductSkills`（支持 `KILLSTATA_SKILL_ROUTING=static` / `KILLSTATA_SKILL_SELECTION=static` 回退，`experiment` 线程强制 `"static"`）。
  - `research-state.ts` / `http.ts` / `worker.ts`：在 `/state` 与上下文投影只读、有界（`<= 400` 字符 `formatStageContextGuidance`）的 `workflowStage` / `dataQualityGate` / `pendingValidators`。
  - `ledger.ts` & `config/method-requirements.json`（`version: 2`）：`validateDiagnosticFile` 按 JSON schema/数值约束、CSV 词元化表头（M5.1 硬化防短词子串误匹配）与 UTF-8 安全切片（M5.1 硬化）校验诊断文件；`assessDelivery` 统一规范别名（如 `overid_or_exclusion` → `overid_test`）。
- **M3 独立统计 Oracle 扩展**：
  - `engine/.../verification.py`：引入 FWL/稀疏高维双向固定效应投影与 `ssc`（`k_adj` / `k_fixef` / `G_adj` / `G_df`）自由度对齐，使大面板 FE/聚类标准误可准确核对为 `comparable`。
  - `engine/.../verification_oracles.py` & `verifications.ts` & `method-package-checks.ts`：将 6 类运行时独立 oracle（`did_static`、`did2s`、`iv_2sls`/`iv_test`、`rdd_sharp`、`psm_matching`、`free_ols`，零目标实现库导入）接入运行时 `ORACLE_POLICIES` 与 `harness-oracle-verifications/`；M5.2 完成 `verification_oracles.py` Tier 5 对抗边界硬化（Policy SHA-256 不变），M5.3 将 `verifications.ts`/`verification_cli.py` 中 `expected-preview.json`/`observed.json`/`preview.json` 的上限由 2 MiB `META` 对齐至 64 MiB `DATA`/`SAMPLE`（消除 `did.xlsx` 4,709 行复算 409）。
- **M4 受控自进化闭环与方法草稿**：
  - `evals/evolve/evolution_snippet.py`：补齐 `plan_snippet` 与 `verify_observation` 契约，解决 `test_evolution_snippet.py` 原 3 例基线失败（现 6/6 通过）。
  - `evals/evolve/collect_diagnostics.py` → `mine_v2.py --collect-diagnostics`：离线脱敏聚合前端/Gateway 导出的 `killstata_diagnostics_export` v1，严格强制 `proposalEligible: False`。
  - `apps/web/src/components/Canvas.tsx`（`审计` 页签）挂载 `<Diagnostics variant="card" />`；`method-packages.ts` / `method-package-http.ts` / `DeliveryPanelCard` 新增 `scaffoldMethodDraft`（`POST .../method-packages/scaffold`，`grantsExecution: false`），并在 M5.2/M5.3 迭代 1–20 中将密钥脱敏扫描器收口为显式堆栈组合式 `O(n)` RHS 表达式与 32 级容器代数解析器（覆盖 `Tier 5 R1–R52`、Python 3.12 `-W error ast.parse`、`[MASK]` 幂等及 `1.6MB` 线性基准，`method-scaffold.test.ts` `39/39`、`method-package-checks.test.ts` `14/14`）。
- **离线与 `KILLSTATA_E2E_UPGRADE_STRICT=1` 门禁（零外网、零真模型消耗）**：
  - 覆盖 154 项盲盒 E2E 断言（`e2e_upgrade_pipeline.test.ts` 73 项、`test_e2e_upgrade_oracles.py` 60 项、`test_e2e_evolve_upgrade.py` 20 项、`scripts/e2e.ts upgrade-diagnostics` 1 脚本/16 项严格检查）、全量 TS/Python 单测（含 `method-scaffold.test.ts` `39/39`、`method-package-checks.test.ts` `14/14`、`verifications.test.ts` `13/13`、`test_verification_cli.py` `12/12`、`7/7` Policy SHA-256）、`ui-strings --check`、Biome/Ruff 双侧 Lint、`typecheck:release`、`apps/web` 类型检查与 `build:web`。
- **受控真实模型与真实 Excel 五阶段端到端验收（M5.3 已通过）**：
  - 使用官方 `https://api.deepseek.com/v1`（`deepseek-flash`，共 2/4 轮受控对话）与只读 `data/{did,gf,test_datasets}.xlsx` 临时副本完成全链路验收：`409 inputs_unconfirmed` 拦截、6 维 `DataProfile`（`4709×34`/`9545×11`/`9683×8`）、字典一致性与跨工作区 `suggestions`、受管 `did.xlsx` 4,709 行 `reproduced` + `VerificationService.create` `21/21` `matched`、自由合并 `gf+test_datasets` `free_ols`（9,545 行）`14/14` `matched`、`DataQualityGate` 正反校验、`outcomes/*.jsonl` → `diagnostics/export`（`s11-a@1`）→ `collect_diagnostics.py` → `mine_v2.py`（`proposalEligible: false`）与 `scaffoldMethodDraft`（`grantsExecution: false`）；`data/*.xlsx` SHA-256 保持不变且零密钥泄露。
