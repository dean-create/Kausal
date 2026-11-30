# Kausal

面向实证研究者的本机 Web 研究工作台：用户自带模型与算力，数据与计算留在本机。它交付的不是一段代码，而是一份别人能重跑、能审计的研究结果——多表 CSV/Excel → OLS/固定效应 → 诊断与稳健性 → 论文表图与可独立重跑的复现包，并记录“谁在什么时候决定了什么”。

当前唯一现役产品位于 [killstata_harness/](killstata_harness/)（Kausal `0.2.0-beta.1` 本机 Web 研究工作台）。

## 架构

```text
浏览器 → Gateway（HTTP/SSE，本机认证）→ codex app-server（stdio JSON-RPC）→ 模型适配层 → Provider
                │
                └→ Python 计量引擎（受限权限档案内执行；原始输入只读）
```

对话、线程、压缩与恢复以 [Codex](https://github.com/openai/codex) 为准；Gateway 不另建研究状态机；运行版本见 `killstata_harness/codex.lock`，许可声明见 `killstata_harness/licenses/`。

## 立即体验与下载

- **在线交互预览（免安装）**：[Kausal 在线录制演示（GitHub Pages）](https://dean-create.github.io/Kausal/?demo=1)（纯静态合成数据录制回放，无需 API 密钥）
- **Windows x64 离线完整包 & Web 预构建包**：前往 [GitHub Releases (`v0.2.0-beta.1`)](https://github.com/dean-create/Kausal/releases/tag/v0.2.0-beta.1) 下载：
  - `Kausal-win-x64.zip`（约 462 MB，内置 `Kausal.exe`、免安装 Python 3.12 与全部 72 个离线科学计算轮子，**无需预装 Python/Node、无需梯子**，解压双击 `Kausal.exe` 约 15 秒自动打开本机网页工作台）
  - `Kausal-web-dist.zip`（预构建前端静态产物 `apps/web/dist` 与跨平台本地启动器 `cli.mjs`）
  - 随附 `SHA256SUMS.txt`、安装指南 [killstata_harness/docs/install.md](killstata_harness/docs/install.md) 与 [《Windows 实机终验清单》](killstata_harness/docs/windows-acceptance-checklist.md)

## 从源码启动（在 `killstata_harness/` 下运行）

```bash
cd killstata_harness
bun run setup        # 固定版本 Codex、独立 Python 3.12、引擎与 Web 依赖及构建
bun run doctor       # 逐项体检
DEEPSEEK_API_KEY=你的密钥 bun run start    # 或在设置页填写；打开终端打印的一次性启动链接
bun run test:public  # 公开测试；构建与发行见 docs/install.md
```

## 当前验证状态

- macOS arm64：本地发行构建与干净用户目录全链路通过（安装 → 多表导入 → 确认 → 估计 → 报告 → 下载复现包 → 脱离主程序独立重跑 13/13 逐字节一致；该次使用本地模拟上游）；全量 38/38 Playwright E2E（含 Chromium + Firefox 与浅/深色 41/41 × 2 视觉基准）、2,082 项 TS 单测、1,016 项公开 Python 引擎单测、57/57 `test/kausal_e2e/` 端到端测试与 36 题双实现 `/eval/` 离线门禁均已通过。
- 官方 DeepSeek（`deepseek-chat` / `deepseek-flash`）：多表 CSV、Excel 两题受管验收均四区 `matched`（23 请求 / 423,909 token）；受控实测 `p01-city-did-real`、`j01-panel-psm-trap` 与 `Q1`/`Q3`/`Q4`（`free` 强重放交付 + `managed` 自动跨库复算 `verified`）全部通过。
- Windows x64：**已完成 macOS 跨平台构建与模拟兼容验证，待 Windows 实机终验**——已提供离线发行包（`Kausal-win-x64.zip`、`Kausal.exe`、`SHA256SUMS.txt`）与跨平台兼容测试；需在 Windows 10/11 x64 实机按 [《Windows 实机终验清单》](killstata_harness/docs/windows-acceptance-checklist.md) 完成最终启动、SmartScreen、断网首启与页面核验。
- 未验证：Linux 发行、WSL2；S07/S08/S09/S10/S12 的部分续作项。
- 复现一致只说明程序能重跑得到相同文件，不说明研究识别成立。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| `killstata_harness/` | 核心产品源码（简称 `ksh`）：`apps/web`、`apps/gateway`、`packages/*`、`engine/`、`skills/`、`config/`、`docs/`、`evals/`、`licenses/`、`scripts/` |
| `eval/` | 独立于 Harness 的 36 题实证计量评测基准与双实现 Oracle |
| `test/kausal_e2e/` | 独立不透明盒端到端测试套件（57 项跨 Tiers 0–4 用例） |
| `e.md` | 计量方法合计与登记（新增方法须更新；未经真实数据与独立证据验收标为实验实现） |
| `.github/workflows/` | GitHub Pages 在线演示自动构建与部署工作流 |
| `AGENTS.md` | 开发与协作规则入口 |

## 进一步阅读

- 产品文档导航：[killstata_harness/README.md](killstata_harness/README.md)
- 安装与发行说明：[killstata_harness/docs/install.md](killstata_harness/docs/install.md)
- 计量方法登记：[e.md](e.md)
- 开发规则：[AGENTS.md](AGENTS.md)、[killstata_harness/AGENTS.md](killstata_harness/AGENTS.md)

许可证见 [LICENSE](LICENSE)。
