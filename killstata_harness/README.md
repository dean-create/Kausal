# Kausal Harness (`killstata_harness/`)

Kausal `0.2.19` 本机桌面与 Web 实证研究工作台的核心源码目录。完整产品介绍、界面演示与下载入口请见仓库根 [README.md](../README.md)（[English](../README.en.md)）。

## 目录结构

| 目录 | 职责 |
| --- | --- |
| `apps/web/` | React + Vite + Tailwind + KaTeX 前端研究工作台 |
| `apps/gateway/` | 本机回环 HTTP/SSE 网关、会话认证、工作区隔离与复现门禁 |
| `packages/contract/` | 前后端共享通信契约类型 |
| `packages/codex-client/` | `codex app-server` stdio JSON-RPC 客户端 |
| `packages/model-adapter/` | OpenAI / Anthropic 协议适配与精确用量采集 |
| `packages/launcher/` | 跨平台本地启动器与便携版引导器（`kausal` / `Kausal.exe`） |
| `engine/` | 锁定 Python 3.12 实证计量引擎与 9 格式论文表图导出 |
| `skills/` & `config/` | 产品内置实证研究方法技能与引擎配置 |
| `scripts/` | 环境安装（`setup.ts`）、体检（`doctor.ts`）、Windows/macOS 发行打包（`release-win.ts`、`release-mac.ts`） |
| `docs/` | 安装与发行说明（[install.md](docs/install.md)、[release-layout.md](docs/release-layout.md)、[portable-reproduction.md](docs/portable-reproduction.md)） |

## 常用开发命令

```bash
bun run setup          # 准备锁定版本 Codex、独立 Python 3.12 引擎与 Web 构建
bun run doctor         # 运行环境自检
bun run start          # 启动本机网关（默认 http://127.0.0.1:3090/）
bun run build:web      # 重新构建前端产物
bun run release:win    # 构建 Windows x64 离线完整包（Kausal-win-x64.zip）
bun run release:mac    # 构建 macOS 原生 Kausal.app 与签名/公证 .dmg
bun run test:public    # 运行公开自动化测试套件
```
