# KillStata Harness

基于 [Codex](https://github.com/openai/codex) App Server 的计量实证研究助手（本机 Web）。浏览器 → Gateway → `codex app-server` → 模型适配层 → 国产模型。

## 快速开始

```bash
bun run setup        # Codex（npm 固定版本）、独立 Python 3.12（uv）、引擎依赖、Web 依赖与构建；可重复运行
bun run doctor       # 逐项检查环境并给出修复提示
DEEPSEEK_API_KEY=你的密钥 bun run start     # 或在设置页填写密钥
```

打开终端打印的启动链接（一次性令牌，换取 HttpOnly 会话 cookie）。默认只监听 `127.0.0.1:3090`。

## 数据与目录

| 位置                                      | 内容                                                                                             |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `~/.killstata-harness/runtime`          | 独立 Python 环境（不依赖旧项目目录）                                                                         |
| `~/.killstata-harness/workspaces/<id>/` | `inputs/`（原始数据，只读）、`outputs/`、`deliveries/`（冻结的交付）、`codex-home/`（该工作区独立的 Codex 配置与线程）、`trash/` |
| `~/.killstata-harness/trash/`           | 被删除的工作区（带时间戳，可手动恢复）                                                                            |
| `~/.killstata-harness/credentials.json` | 模型密钥，权限 0600，优先级低于环境变量                                                                         |

可用环境变量：`KILLSTATA_DATA_DIR`、`KILLSTATA_RUNTIME_DIR`、`KILLSTATA_PYTHON`、`KILLSTATA_MODEL`、`PORT`、`KILLSTATA_MAX_UPLOAD`（上传上限字节）、`KILLSTATA_REPRO_TIMEOUT_MS`。**不读写 `~/.codex`。**

## 架构

```text
apps/web            React 19 + Vite + Tailwind 4（对话、提问/审批卡片、交付与预览、设置）
apps/gateway        Bun：HTTP/SSE、认证、每工作区一个 app-server、事件白名单投影、
                    research_deliver 工具（冻结 + 复现）、设置/凭据/厂商、文件上传下载
packages/codex-client   app-server JSON-RPC 客户端、权限档案、模型目录
packages/model-adapter  Responses ⇄ Chat Completions（图片、自由文本工具、思考内容、重试语义）
packages/contract       Gateway 与 Web 共用的类型
engine/             计量引擎（自旧项目迁入）+ save_result
skills/             研究技能（短配方，代码块受测试约束）
config/             基础提示词、模型目录模板、Codex 配置模板
```

要点：

- **对话与线程以 Codex 为准**，Gateway 不另建研究状态机；线程绑定创建时的厂商，换厂商只能新建研究。
- **风险限制在后端与沙箱强制**，不靠提示词：`research` 权限档案（输入只读、仅输出目录可写、默认无网络）；审批与提问只回到原请求 ID；交付路径经符号链接校验。
- **交付**冻结文件并记录哈希；提供入口脚本时，在 `repro` 档案下于干净目录重跑并比较哈希。“已复现”只说明程序能重跑得到相同文件，**不说明研究结论成立**。

## 测试

```bash
bun run test                 # TS（真实 Codex + 假模型）与引擎 Python 测试
bun run test:e2e    # 真实浏览器：主流程、重连、管理、交付、设置、无障碍(axe)、长对话性能
```

`test:e2e` 默认使用 `~/.killstata-harness/browsers` 下的 Chromium（`bun run setup browser` 安装，不依赖旧项目），也可用 `CHROME_PATH` 指定；两者都没有时输出 `SKIPPED` 并以 0 退出（**这不是通过**）。获取与 playwright-core 1.49.1 配套的 Chromium（放在本项目目录，不依赖旧项目）：`cd apps/web && PLAYWRIGHT_BROWSERS_PATH=~/.killstata-harness/browsers ./node_modules/.bin/playwright-core install chromium`，之后 `CHROME_PATH=~/.killstata-harness/browsers/chromium-1148/chrome-mac/Chromium.app/Contents/MacOS/Chromium`。若安装程序在代理下卡住，可用 curl 走代理下载 `https://cdn.playwright.dev/dbazure/download/playwright/builds/chromium/1148/chromium-mac-arm64.zip` 并解压到同一位置。真实模型连通脚本（需要密钥，未设置时 `SKIPPED`）：`packages/model-adapter/test/real-*.ts`。

## 已知限制

- 仅在 macOS/arm64 验证；Linux/Windows 的沙箱与路径未验证。
- 只有 DeepSeek 做过真实连通；Kimi、通义千问、智谱、MiniMax 为“未实测”配置。
- Codex 的 `dynamicTools`、`default_mode_request_user_input` 等接口为实验性，升级 Codex 前需复测。
- 超长对话（约 8000 项以上）流式输出时会有一次明显停顿；2000 项内流畅（见 PROGRESS.md 的实测数据）。
- 业务评测（研究任务成功率、标准误口径等）尚未开始。

## 第三阶段新增能力（H1–H6）

- **研究专用压缩模板**（`config/compact-prompt.md`）：压缩时必须保留样本、变量、设定、用户选择原文等，不确定写“未确定”。
- **工具输出限长与前缀缓存**：单次工具输出上限 8000 token（中间截断并提示）；适配层请求前缀逐字节稳定，缓存命中数透传。
- **运行中补充**：研究进行时可补一句话（`turn/steer`）；回合刚结束则自动作为新回合发送。
- **交付闸门**：最终回答像估计结果却没有 `research_deliver` 时，Stop Hook 要求继续一次；仍未交付则在回答旁标出“未交付、未复现”。
- **研究计划**：模型用 `update_plan` 给出的计划显示在输入框上方，刷新后可恢复。
- **研究约定**：每个工作区一份用户编辑的约定（≤8KB），新建研究时注入；修改只对新研究生效。口径内容由用户填写，系统不预填。
