<div align="center">

<img src="assets/readme/kausal-logo.png" alt="Kausal Logo" width="88" height="88" />

# Kausal

**本地优先、可审计、可逐字节复现的 AI 实证研究工作台**

**简体中文** · [English](README.en.md)

[![Version](https://img.shields.io/badge/version-v0.2.19-2563eb?style=flat-square)](https://github.com/dean-create/Kausal/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon%20.dmg-111827?style=flat-square&logo=apple)](https://github.com/dean-create/Kausal/releases/latest)
[![Windows](https://img.shields.io/badge/Windows-x64%20Setup%20.exe%20%2F%20.zip-0078d4?style=flat-square&logo=windows)](https://github.com/dean-create/Kausal/releases/latest)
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
| **本地优先，原始数据只读** | 所有数据与计算留在本机，原始输入文件只读保护；BYOK 直连 **26 家**内置厂商（DeepSeek、Agnes AI、OpenAI、Anthropic、Gemini、OpenRouter、阿里云百炼、火山方舟、Ollama 等），内嵌免费额度快速入口与各厂商 API Key 直达链接，零中转。 |
| **专业计量引擎底座** | 内置隔离 Python 3.12 计量栈（`pyfixest`、`linearmodels`、`statsmodels`、`statspai`、`rdrobust`、`duckdb`、`pyarrow` 等），覆盖面板固定效应、现代交错 DID、IV/2SLS、RDD、PSM、合成控制、空间计量等 1,000+ 方法；10 万行面板 CSV 矢量化快路径读取提速 **13–23×**；可选内置 Stata / R MCP 跨栈对账。 |
| **10× 学者精修工作室** | **零 Token 图表精修室（PlotStudio）** 16ms 实时切换顶刊配色/置信水平/基准线并导出 600 DPI PNG / SVG / 矢量 PDF；**活论文草稿**绑定 Word / LaTeX 槽位，重跑回归一键刷新全文数字并出具红绿《变动审计单》；内置**交互因果 DAG**（确定性 d-separation 标红碰撞与坏控制）、**独立匿名审稿模拟**、祖传 Stata `.do` 反向迁徙与论文 PDF 复现矩阵。 |
| **可审计、可逐字节重放复现** | 干净目录无网重跑校验、样本筛选血缘追踪（`sample_flow.json`）、L1 / L2 / L3（含面板/嵌套聚类块自举）可信度定级、6 大顶刊体例三线表（《经济研究》《管理世界》、AER、QJE、JPE）与可脱离主程序独立重跑的 `package.zip`。 |

## 界面一览

<table>
  <tr>
    <td width="50%">
      <img src="assets/readme/feature-demo-result.png" alt="双向固定效应交付与干净目录复现校验" />
      <p align="center"><sub><b>结构化实证交付</b> · 论文三线表与干净目录 4/4 逐字节复现校验</sub></p>
    </td>
    <td width="50%">
      <img src="assets/readme/feature-plot-studio.png" alt="零 Token 顶刊图表精修室 PlotStudio" />
      <p align="center"><sub><b>零 Token 图表精修室</b> · 实时调配色/置信水平，导出 600 DPI PNG / SVG / PDF</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/readme/feature-causal-dag.png" alt="交互因果 DAG 与碰撞变量拦截" />
      <p align="center"><sub><b>交互因果 DAG</b> · 本地确定性 d-separation 标红碰撞偏误与过度控制</sub></p>
    </td>
    <td width="50%">
      <img src="assets/readme/feature-live-manuscript.png" alt="活论文草稿与红绿变动审计单" />
      <p align="center"><sub><b>活论文草稿</b> · Word / LaTeX 槽位同步刷新与红绿《变动审计单》</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/readme/feature-journal-settings.png" alt="顶刊排版预设与实时三线表预览" />
      <p align="center"><sub><b>期刊排版中心</b> · 《经济研究》/ AER / QJE / JPE 体例与实时三线表预览</sub></p>
    </td>
    <td width="50%">
      <img src="assets/readme/feature-models-free.png" alt="26 家模型直连与 Agnes AI 免费体验入口" />
      <p align="center"><sub><b>零门槛模型接入</b> · 内置 Agnes AI 免费体验引导与 26 家厂商 Key 直达链接</sub></p>
    </td>
  </tr>
</table>

## 快速开始

### 方式一：在线交互演示（免安装、免密钥）

直接打开 [https://dean-create.github.io/Kausal/?demo=1](https://dean-create.github.io/Kausal/?demo=1)，即可在浏览器中完整回放一次多表合并、双向固定效应估计、论文三线表与复现校验流程（纯静态合成数据，无需配置任何密钥）。

### 方式二：下载桌面安装包（推荐）

前往 [GitHub Releases](https://github.com/dean-create/Kausal/releases/latest) 下载对应平台安装包：

- **macOS（Apple Silicon `arm64`）**：下载轻量原生桌面包 `Kausal-macOS-arm64.dmg` → 拖入「应用程序」→ 双击 **Kausal** 直接进入独立桌面窗口（秒开不跳转浏览器，支持深浅色一体化标题栏、原生文件选择与按需两层复用/隔离安装本机 Python 3.12+ 计量环境）。
- **Windows（x64 原生桌面安装向导，推荐）**：下载轻量安装包 `Kausal-Setup-x64.exe`（不再捆绑 300MB+ 离线轮子，全程零黑框弹窗）→ 双击按向导自由选择安装到 C 盘/D 盘等任意目录，直接以独立原生桌面应用运行；启动后仅做毫秒级只读探测，优先复用本机 Python 3.12+ 或已就绪的 Conda/venv 环境，缺包时可在应用内一键图形化隔离补齐。

<details>
<summary><b>首次打开如遇 macOS / Windows「未知开发者」安全提示（10 秒放行指南）</b></summary>

开源项目初期桌面安装包尚未购买商业 EV 代码签名证书，首次打开可能触发系统常规拦截，按以下两步即可放行：

- **macOS（提示“无法验证开发者”或“已损坏”）**：
  1. **图形方式**：先点击「取消」→ 打开「系统设置 → 隐私与安全性」→ 向下滚动找到 **“仍要打开”** 按钮并确认；
  2. **终端一键方式**（拖入应用程序后执行）：
     ```bash
     xattr -cr /Applications/Kausal.app
     ```
- **Windows（蓝屏 SmartScreen 提示“Windows 已保护你的电脑”）**：
  - 点击弹窗左侧的 **「更多信息」** → 点击右下角出现的 **「仍要运行」** 即可进入安装向导。

> 所有发行包均在公开 GitHub Actions 流水线原生构建并附带 `SHA256SUMS.txt`，可在安装前核验文件哈希。

</details>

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
原生桌面应用（Tauri 2）/ 浏览器（React + KaTeX + 4 标签研究画布）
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
