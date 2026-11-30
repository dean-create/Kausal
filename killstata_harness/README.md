# Kausal

面向实证研究者的本机 Web 工作台（`0.2.0-beta.1`），基于 [Codex](https://github.com/openai/codex) App Server。浏览器 → Gateway → `codex app-server` → 模型适配层 → 国产与本地模型。

## 快速开始

```bash
bun run setup        # Codex（npm 固定版本）、独立 Python 3.12（uv）、引擎依赖、Web 依赖与构建；可重复运行
bun run doctor       # 逐项检查环境并给出修复提示
DEEPSEEK_API_KEY=你的密钥 bun run start     # 或在设置页填写密钥
```

打开终端打印的启动链接（一次性令牌，换取 HttpOnly 会话 cookie）。默认只监听 `127.0.0.1:3090`。

在设置「模型」页可内联展开内置或自定义模型提供商，填入 API 密钥并拉取 `/models` 列表测试连通、选择模型及声明驱动的推理档位与上下文窗口（`256K / 512K / 1M`）。当前本地 Native/Web 验证及真实模型能力边界见[自检证据](evals/report-evidence/s02-four-probes-20261116/SUMMARY.md)。

## 数据与目录

Gateway 保留线程与单轮诊断读取及脱敏导出能力（主界面对话底栏已移除 `<Usage />`，`<Diagnostics variant="card" />` 现已挂载于画布 `审计` 页签，同时保留 Gateway 诊断读取/脱敏导出接口及开发画廊 `?ks-gallery=1` 预览）；导出不含对话、原数据、路径或密钥且不自动上传，消费快照与上游报数会标明是否核账。[读取与导出](evals/report-evidence/s11-diagnostics-20261116/SUMMARY.md)、[去重观察与分组证据](evals/report-evidence/s11-observability-20261116/SUMMARY.md)。

| 位置                                      | 内容                                                                                             |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `~/.kausal/runtime`（Windows `%USERPROFILE%\.kausal\runtime`） | 独立 Python 环境（自动兼容回退旧 `~/.killstata-harness/runtime`） |
| `~/.kausal/workspaces/<id>/` | `inputs/`（原始数据，只读）、`outputs/`、`deliveries/`（冻结的交付）、`codex-home/`（该工作区独立的 Codex 配置与线程）、`trash/` |
| `~/.kausal/trash/` | 被删除的工作区（带时间戳，可手动恢复） |
| `~/.kausal/credentials.json` | 模型密钥，权限 0600，本地文件优先于启动环境变量（自动兼容回退旧 `~/.killstata-harness/credentials.json`） |

可用环境变量（`KAUSAL_*` 优先，兼容 `KILLSTATA_*`）：`KAUSAL_DATA_DIR`、`KAUSAL_RUNTIME_DIR`、`KAUSAL_PYTHON`、`KAUSAL_MODEL`、`PORT`、`KAUSAL_MAX_UPLOAD`（上传上限字节）、`KAUSAL_REPRO_TIMEOUT_MS`。**不读写 `~/.codex`。**

## 架构

```text
apps/web            React 19 + Vite + Tailwind 4（对话、提问/审批卡片、交付与预览、设置）
apps/gateway        Bun：HTTP/SSE、认证、每工作区一个 app-server、事件白名单投影、
                    research_deliver / research_run / research_report / research_inspect 工具、设置与文件导入
packages/codex-client   app-server JSON-RPC 客户端、权限档案、模型目录
packages/model-adapter  Responses ⇄ Chat Completions（图片、自由文本工具、思考内容、重试语义、用量记账）
packages/contract       Gateway 与 Web 共用的类型
packages/launcher       Kausal 本地启动器与 Windows 引导入口
engine/             计量引擎（src + python/*/runner.py）+ save_result + 报告/复算/AR-F
skills/             研究技能（短配方，代码块受测试约束）
config/             基础提示词、模型目录模板、Codex 配置与可携带重放入口
deploy/             Linux alpha 容器与沙箱验证脚本
licenses/           发行随附第三方许可输入与来源清单
scripts/            安装、体检、打包构建、协议与文案守卫脚本
docs/ & evals/      专题设计文档与合成评测/自进化套件
```

要点：

- **对话与线程以 Codex 为准**，Gateway 不另建研究状态机；支持同一研究内无缝切换厂商或模型续接对话（进行中的回合保持原始上游配置隔离）。
- **风险限制在后端与沙箱强制**，不靠提示词：`research` 权限档案（输入只读、仅输出目录可写、默认无网络）；审批与提问只回到原请求 ID；交付路径经符号链接校验。
- **交付**冻结文件并记录哈希；提供入口脚本时，在 `repro` 档案下于干净目录重跑并比较哈希。“已复现”只说明程序能重跑得到相同文件，**不说明研究结论成立**。
- **严格受管研究**（线程档位 `managed`；前端现默认通过「新建研究」创建普通探索线程，Gateway 与评测保留完整 `profile: managed` 能力与历史受管线程标记）：关闭 shell；确认前仅开放只读检查（`research_inspect`）、字典与主规格卡；完整处理方案确认一次后经 `research_run` 在固定代码上估计，`research_deliver` 只冻结 4 份可重放核心产物，`research_report` 生成 9 份论文表图，并可下载脱离主程序独立重跑的完整复现包。关键来源缺失时拒绝正式交付。
- 整页刷新后，Codex 原生 `dynamicToolCall` 条目虽不重现，但前端 `Thread.tsx` 会依据 Gateway `deliveries` 权威状态兜底渲染内联 `DeliverySummaryCard`（「查看结果」入口），同时可在画布「产物」标签页查看与下载完整结果（见下方已知限制）。

## 测试

开发者可从明确选定的冻结证据生成[分组弱点报告](docs/developer-mining.md)，不同模型、执行版本和评分器分别统计。该工具不调用模型、不运行所选代码或应用候选；普通用户无需安装评测题库。

```bash
bun run test:public          # 公开克隆：TS（真实 Codex + 假模型）与公开引擎测试
bun run test:ts              # 仅 TS 套件；bun run test:py:public 仅公开 Python
bun run test                 # 本机完整套件，另需获授权的原Excel基线文件（test:py:private）
bun run test:e2e             # 真实浏览器：主流程、重连、管理、交付、设置、无障碍(axe)、长对话性能
bun run typecheck:release    # 发行范围类型检查
```

公开/原数据套件的范围、准备方式和发现清单核对见[测试说明](docs/testing.md)。公开套件会明确报告原Excel基线未运行；原完整入口缺文件会失败，不静默跳过。

`test:e2e` 默认使用 `~/.kausal/browsers`（兼容旧 `~/.killstata-harness/browsers`）下的 Chromium（`bun run setup browser` 安装，不依赖旧项目），也可用 `CHROME_PATH` 指定；两者都没有时输出 `SKIPPED` 并以 0 退出（**这不是通过**）。获取与 playwright-core 1.49.1 配套的 Chromium（放在本项目目录，不依赖旧项目）：`cd apps/web && PLAYWRIGHT_BROWSERS_PATH=~/.kausal/browsers ./node_modules/.bin/playwright-core install chromium`，之后 `CHROME_PATH=~/.kausal/browsers/chromium-1148/chrome-mac/Chromium.app/Contents/MacOS/Chromium`。若安装程序在代理下卡住，可用 curl 走代理下载 `https://cdn.playwright.dev/dbazure/download/playwright/builds/chromium/1148/chromium-mac-arm64.zip` 并解压到同一位置。真实模型评测使用冻结、获批的 `evals/runner/run-all.ts` 批次；旧 `real-*.ts` 入口保留为历史并拒绝直接调用，详见 [实验台账规格](docs/experiment-budget.md)。

## 已知限制与平台支持

详细安装步骤、平台支持矩阵与当前发行物校验和见 [本地发行与安装说明](docs/install.md)、[《Windows 实机终验清单》](docs/windows-acceptance-checklist.md) 及 [macOS arm64 干净安装验收证据](evals/report-evidence/phase4-clean-install-20261122/SUMMARY.md)、[官方 DeepSeek `Source-04` 受管验收证据](evals/report-evidence/deepseek-official-managed-20261122/SUMMARY.md)。

- **平台支持**：`macOS arm64` 已在冻结提交 `3f6cd64e` 上完成本地发行构建与干净用户目录全链路验收（含脱离主程序 `python bundle.zip` 13/13 逐字节重跑，本地模拟上游，`realProviderCalls = 0`）；`Windows x64` **已完成 macOS 交叉编译与跨平台模拟验证，待 Windows 实机终验**——提供完整离线发行包（`Kausal-win-x64.zip`，解压后双击 `Kausal.exe` 便携启动或运行 `Kausal.exe --install` 安装，内置独立 Python 3.12 与离线 wheelhouse，默认本机打开 `http://127.0.0.1:3090/`），需由用户在 Windows 10/11 x64 实机按 [docs/windows-acceptance-checklist.md](docs/windows-acceptance-checklist.md) 完成最终核验；`Linux` 与 `WSL2` 未作为发行版验收。
- **真实模型验收**：在冻结提交 `3f6cd64e` 上，官方 `deepseek-flash`（`Source-04`）已顺序完成多表 CSV（10 请求 / `207,723` token）与多表 Excel（13 请求 / `216,186` token）严格受管验收，两题均 `N=48, x=2.5`、`reproduced` 且 `score_v2` 四区全 `matched`（`newUnknown = 0, pending = 0`）；其它模型及 S07/S08/S09/S10/S12 其余续作不自动等同通过。详见 [Source-04 证据](evals/report-evidence/deepseek-official-managed-20261122/SUMMARY.md)。
- **刷新后内联交付卡**：因 Codex `0.166.0` `historyMode: "legacy"` 不持久化 `dynamicToolCall` rollout 事件，整页刷新后原工具条目本身不重现；后端权威交付与表图完整持久化，现已由前端 `Thread.tsx` 依据 Gateway `deliveries` 在对话末尾兜底恢复内联 `DeliverySummaryCard`（「查看结果」），并可通过画布「产物」标签页查看与下载完整复现包。
- **兼容性与既有测试限制**：Codex 的 `dynamicTools`、`default_mode_request_user_input` 等接口为实验性，升级 Codex 前需复测；超长对话（约 8000 项以上）流式输出会有一次明显停顿（2000 项内流畅）；受前端极简 UI 收敛及去 `<Usage />` 影响，陈旧 E2E 夹具（`delivery`/`ledger`/`onboarding`/`usage`/`agent`/`sidebar`/`flow`/`gallery`）保留待后续对齐（原 `test_ar_f.py:115` 浮点容差与 `evolution_snippet` 基线失败已解决）。
- **评测声明**：已有按固定提交进行的合成研究任务评测，范围与局限见[评测报告](evals/REPORT.md)；不能把某一版本的小样本结果当作当前版本稳定成功率或真实研究有效性证明。

## 第三阶段新增能力（H1–H6）

- **研究专用压缩模板**（`config/compact-prompt.md`）：压缩时必须保留样本、变量、设定、用户选择原文等，不确定写“未确定”。
- **工具输出限长与前缀缓存**：单次工具输出上限 8000 token（中间截断并提示）；适配层请求前缀逐字节稳定，缓存命中数透传。
- **运行中补充**：研究进行时可补一句话（`turn/steer`）；回合刚结束则自动作为新回合发送。
- **交付闸门**：最终回答像估计结果却没有 `research_deliver` 时，Stop Hook 要求继续一次；仍未交付则在回答旁标出“未交付、未复现”。
- **研究计划**：模型用 `update_plan` 给出的计划显示在输入框上方，刷新后可恢复。
- **研究约定**：每个工作区一份用户编辑的约定（≤8KB），新建研究时注入；修改只对新研究生效。口径内容由用户填写，系统不预填。

## 本地方法包

“本地方法”支持保存、选择确切版本、启用、只读加载与显式自检。当前 AR-F 实验候选可在完整主规格确认后实际运行，保留原始输出和候选退出后的同输入参考比较；内部样本未知与独立资格未核验会如实显示。代码或选择变化使旧确认失效，历史快照仍可查看。[使用与当前边界](docs/local-methods.md)。

## 文档导航

| 需要 | 入口 |
| --- | --- |
| 安装、发行物、平台矩阵 | [docs/install.md](docs/install.md)、[docs/windows-acceptance-checklist.md](docs/windows-acceptance-checklist.md)、[docs/release-layout.md](docs/release-layout.md)、[docs/platform-linux.md](docs/platform-linux.md) |
| 测试与 E2E | [docs/testing.md](docs/testing.md) |
| 数据：画像、字典、变更、行身份 | [docs/data-profile.md](docs/data-profile.md)、[docs/data-dictionary.md](docs/data-dictionary.md)、[docs/data-changes.md](docs/data-changes.md)、[docs/row-identity.md](docs/row-identity.md) |
| 结果、评分、复算与复现 | [docs/result-v2.md](docs/result-v2.md)、[docs/score-v2.md](docs/score-v2.md)、[docs/verification.md](docs/verification.md)、[docs/report-reproduction.md](docs/report-reproduction.md)、[docs/portable-reproduction.md](docs/portable-reproduction.md) |
| 执行快照、缓存与研究状态 | [docs/execution-snapshot.md](docs/execution-snapshot.md)、[docs/processing-cache.md](docs/processing-cache.md)、[docs/research-state.md](docs/research-state.md)、[docs/research-branches.md](docs/research-branches.md) |
| 用量与预算 | [docs/usage.md](docs/usage.md)、[docs/experiment-budget.md](docs/experiment-budget.md) |
| 方法包与自进化 | [docs/local-methods.md](docs/local-methods.md)、[docs/evolution-trials.md](docs/evolution-trials.md)、[docs/r2-architecture-upgrade.md](docs/r2-architecture-upgrade.md) |
| 仓库总览与方法登记 | [../README.md](../README.md)、[../e.md](../e.md) |
