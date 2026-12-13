<div align="center">

<img src="assets/readme/kausal-logo.png" alt="Kausal Logo" width="88" height="88" />

# Kausal

**本地优先、可审计、可逐字节复现的 AI 实证研究工作台**

**简体中文** · [English](README.en.md)

[![Version](https://img.shields.io/badge/version-v0.2.10-2563eb?style=flat-square)](https://github.com/dean-create/Kausal/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon%20.dmg-111827?style=flat-square&logo=apple)](https://github.com/dean-create/Kausal/releases/latest)
[![Windows](https://img.shields.io/badge/Windows-x64%20Offline%20.zip-0078d4?style=flat-square&logo=windows)](https://github.com/dean-create/Kausal/releases/latest)
[![Online Demo](https://img.shields.io/badge/Online%20Demo-免安装在线体验-7c3aed?style=flat-square)](https://dean-create.github.io/Kausal/?demo=1)

[在线交互演示（免安装）](https://dean-create.github.io/Kausal/?demo=1) · [下载安装包（macOS / Windows）](https://github.com/dean-create/Kausal/releases/latest) · [快速开始](#快速开始) · [从源码运行](#从源码运行)

</div>

---

> **Kausal 交付的不是一段临时脚本，而是一份别人能重跑、能审计、可直接进论文的实证研究结果。**
> 用户自带模型密钥与本机算力，研究数据与计算全程留在本机：多表合并与数据画像 → 变量字典与主规格确认 → 计量估计与稳健性诊断 → 顶刊论文三线表与系数图 → 可脱离主程序独立重跑的复现包 `package.zip`。

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/workbench-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/workbench-light.png" />
    <img src="assets/readme/workbench-light.png" alt="Kausal 实证研究工作台" width="100%" />
  </picture>
</div>

## 交互演示

<div align="center">
  <img src="assets/readme/kausal-demo.gif" alt="Kausal 工作流演示" width="100%" />
  <br />
  <sub>
    点击查看高清演示视频：<a href="assets/readme/kausal-demo.mp4">kausal-demo.mp4</a> ·
    或直接体验 <a href="https://dean-create.github.io/Kausal/?demo=1">在线交互演示（无需 API 密钥）</a>
  </sub>
</div>

## 核心特性

| 特性 | 说明 |
| --- | --- |
| **本地优先，原始数据只读** | 所有数据与计算留在本机；原始输入文件只读保护，绝不篡改源数据；BYOK 自带模型密钥，直连 26 家主流模型服务商或本地 Ollama，零中转。 |
| **专业计量引擎底座** | 内置隔离的 Python 3.12 科学计算与计量环境（`pyfixest`、`linearmodels`、`statsmodels`、`statspai`、`duckdb` 等），覆盖面板固定效应、现代交错 DID、IV/2SLS、RDD、PSM、合成控制、空间计量等 1,000+ 实证方法。 |
| **可审计、可逐字节重放复现** | 干净目录无网重跑校验、跨表合并样本血缘追踪（`sample_flow.json`）、L1/L2/L3 可信度定级、一键打包可携带复现包 `package.zip` 与静态伴随 Stata `.do` 参考脚本。 |
| **一键顶刊论文表图** | 直接导出 Word（`.docx`）、LaTeX（`.tex`）、Markdown、Excel 论文三线表与高清系数图，内置《经济研究》《管理世界》、AER、QJE、JPE 排版预设与论文证据矩阵。 |

## 界面一览

<table>
  <tr>
    <td width="50%">
      <img src="assets/readme/workbench-light.png" alt="浅色研究工作台与数据画像" />
      <p align="center"><sub>浅色工作台 · 示例数据与自动数据画像</sub></p>
    </td>
    <td width="50%">
      <img src="assets/readme/workbench-dark.png" alt="深色研究工作台" />
      <p align="center"><sub>深色工作台 · 沉浸式长周期实证分析</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/readme/feature-demo-result.png" alt="双向固定效应交付与复现校验" />
      <p align="center"><sub>结构化实证交付 · 三线表与干净目录复现校验</sub></p>
    </td>
    <td width="50%">
      <img src="assets/readme/feature-journal-settings.png" alt="顶刊排版预设与实时三线表预览" />
      <p align="center"><sub>期刊排版中心 · 顶刊体例预设与 KaTeX 实时预览</sub></p>
    </td>
  </tr>
</table>

## 快速开始

### 方式一：在线交互演示（免安装、免密钥）

直接打开 [https://dean-create.github.io/Kausal/?demo=1](https://dean-create.github.io/Kausal/?demo=1)，即可在浏览器中完整回放一次多表合并、双向固定效应估计、论文三线表与复现校验流程（纯静态合成数据，无需配置任何密钥）。

### 方式二：下载桌面安装包（推荐）

前往 [GitHub Releases](https://github.com/dean-create/Kausal/releases/latest) 下载对应平台安装包：

- **macOS（Apple Silicon `arm64`）**：下载 `Kausal-macOS-arm64.dmg` → 拖入「应用程序」→ 双击 **Kausal** 启动（常驻顶部菜单栏，首次启动自动配置独立 Python 3.12 环境并打开本机工作台）。
- **Windows（x64 图形安装向导，推荐）**：下载 `Kausal-Setup-x64.exe`（内置免安装 Python 3.12 与离线科学计算轮子，无需预装 Python/Node）→ 双击按向导自由选择安装到 C 盘/D 盘等任意目录，自动创建桌面快捷方式并支持常规卸载；另提供绿色便携版 `Kausal-win-x64.zip`（完整解压后双击 `Kausal.exe` 或 `start.bat` 启动）。

> 详细安装与校验说明见 [killstata_harness/docs/install.md](killstata_harness/docs/install.md)。

### 方式三：从源码运行

需要本机已安装 [Bun](https://bun.sh/)（≥ 1.3）与 Python 3.12：

```bash
git clone https://github.com/dean-create/Kausal.git
cd Kausal/killstata_harness
bun run setup          # 准备锁定版本 Codex、独立 Python 3.12 引擎与 Web 构建
bun run doctor         # 运行环境自检
bun run start          # 启动本机工作台，在网页「设置 → 模型」填写 API 密钥即可开始
```

## 架构概览

```text
浏览器（React + KaTeX + 4 标签研究画布）
   │  HTTP / SSE（本机回环 127.0.0.1 + 一次性令牌会话认证）
   ▼
Gateway（apps/gateway）──▶ codex app-server（JSON-RPC）──▶ Model Adapter ──▶ 26 家模型服务商 / Ollama
   │
   └─▶ Python 3.12 计量引擎（原始数据只读 · 干净目录字节重放 · 9 格式表图导出）
```

对话、线程、压缩与恢复基于 [Codex](https://github.com/openai/codex)；运行版本锁定于 `killstata_harness/codex.lock`，第三方许可声明见 `killstata_harness/licenses/`。

## 数据格式与模型支持

- **数据与参考格式**：`.csv`（自动编码检测与切换）、`.xlsx` / `.xls`、`.dta`（含 Stata 变量/值标签）、`.sav` / `.zsav`、`.parquet`（DuckDB 大表只读查询）、以及 `.pdf` / `.docx` 研究参考锚点。
- **模型接入（BYOK）**：内置支持 DeepSeek、Agnes AI、OpenAI、Anthropic、Google Gemini、OpenRouter、阿里云百炼、火山方舟、智谱、月之暗面、硅基流动、魔搭社区、超算互联网、Ollama 等 26 家服务商，并支持自定义 OpenAI / Anthropic 兼容端点。

## 重要说明

- **复现一致 ≠ 识别成立**：通过干净目录 100% 字节重放与 L1/L2/L3 校验代表计算过程可追溯、可复现，但因果识别假设与经济含义仍须由研究者本人判断。
- **许可协议**：本项目基于 [MIT License](LICENSE) 开源。
