# Kausal Windows 实机终验清单（0.2.27）

本清单用于规范 **Kausal `0.2.27`**（Tauri 2 轻量原生桌面版，`Kausal-Setup-x64.exe`）在 **Windows 10/11 x64 实机** 上的最终开箱验收。云端 `windows-latest` 已完成实机构建、静默安装、随包 Gateway 鉴权握手与卸载冒烟；物理机实测重点核验桌面窗口渲染、用户交互、Python 两层复用按需补装与真实模型端到端交付。

- **正式 Release 下载页**：`https://github.com/dean-create/Kausal/releases/tag/v0.2.27`
- **Windows 安装包**：`Kausal-Setup-x64.exe`
- **官方校验文件**：同 Release 附带的 `SHA256SUMS.txt`

---

## A. 已在云端 `windows-latest` 与跨平台门禁完成的自动化验证

以下项目已在 GitHub Actions `Build and Release Kausal` 与本地跨平台门禁通过（**不等同于物理 Windows 实机 GUI 终验**）：

- **Tauri 2 原生瘦身 NSIS 安装包构建**：编译 `kausal-desktop.exe`（无黑框窗口 + Win32 Job Object 托管 + 单实例置前）与 `Kausal-Setup-x64.exe`（内嵌精简运行时 `runtime\bun.exe`、`runtime\uv.exe`、`@openai/codex-win32-x64`、Gateway 与 Web 静态包；**零离线 `.whl` 轮子与免打包 300MB+ Python 压缩包**）。
- **云端 Windows 实机静默安装与 Gateway 握手冒烟**：自动执行 `Kausal-Setup-x64.exe /S /D=<自定义目录>`，验证 `runtime\apps\gateway\src\main.js`、`bun.exe`、`uv.exe` 完整、无冗余 `.whl`，实际拉起随包 Gateway 完成 `KAUSAL_READY_FILE` 握手并确认未鉴权 `/api/health` 返回 HTTP `401`，最后静默执行 `uninstall.exe /S` 清理完毕。
- **跨平台测试基线**：Tauri Rust 单测 **16/16**（含 `on_navigation` 放行 `/api/` 附件下载不复位 `frontend_ready`）、Gateway/Model-Adapter/Web 单元测试全绿、引擎锁定 `statspai==1.65.1` 公开套件全绿、`Kausal CI (Ubuntu)` 全绿。

---

## B. 须在 Windows 10/11 x64 物理机逐项终验的操作步骤

请准备一台 **Windows 10/11 x64 物理机**（可先在有或无全局 Python 的环境下任选一种，建议记录本机环境），按以下 4 阶段实测勾选：

### 1. 下载核验、SmartScreen 与安装

- [ ] **1.1 核对 SHA-256 摘要**
  - 在下载目录打开 PowerShell，执行：
    ```powershell
    (Get-FileHash -Algorithm SHA256 .\Kausal-Setup-x64.exe).Hash.ToLower()
    ```
  - 确认输出与同 Release 页 `SHA256SUMS.txt` 中 `Kausal-Setup-x64.exe` 一行完全一致。
- [ ] **1.2 SmartScreen 放行与向导安装（含中文/空格路径抽检）**
  - 双击 `Kausal-Setup-x64.exe`；若弹出未签名 **Windows Defender SmartScreen** 拦截，点击「更多信息」→「仍要运行」。
  - 测试安装至默认目录或含中文/空格的自定义目录（如 `D:\实证 测试\Kausal`），确认安装顺利完成并在桌面/开始菜单生成 **Kausal** 快捷方式。

### 2. 秒开直达工作台、原生标题栏与单实例

- [ ] **2.1 首次双击启动直达完整工作台（无黑框、无演示门禁）**
  - 双击 **Kausal** 快捷方式：确认 1–3 秒内直接打开独立桌面窗口并**直达完整研究工作台**（不跳系统浏览器、不弹黑框控制台、不卡在「查看录制演示」欢迎页）。
  - 检查顶部一体化定制标题栏（窗口拖动、双击最大化/还原、最小化/最大化/关闭按钮、深浅色切换实时同步）无裁切或重叠。
- [ ] **2.2 单实例置前与快捷键对等**
  - 在 Kausal 已打开时再次双击桌面图标，确认原窗口置前复用而非拉起第二个 Gateway 实例。
  - 验证 `Ctrl+O`（原生系统文件夹选择框）、`Ctrl+Shift+J`（画布拆窗独立副窗 `?ks-canvas=1`）、`Ctrl+±/0` 界面缩放均生效。
- [ ] **2.3 拖入文件与文件关联打开**
  - 从资源管理器直接拖拽一份本地数据文件（如 `did.xlsx` 或 `.dta`）和一张截图到 Kausal 窗口，确认分别进入数据导入与对话附件。
  - 在「产物」页签点击附件下载（`/api/*`）后，再次拖入一份文件，确认文件拖放与打开方式仍正常响应。

### 3. Python 两层复用与实证全链路

- [ ] **3.1 Python 运行时探测与按需隔离补装**
  - 进入「设置 → 方法与环境」：
    - 若本机已有 Python 3.12+ 且核心库齐全，确认毫秒级只读探测直接复用（支持手选 Conda/venv）；
    - 若缺包或无本机 Python，点击「准备计算环境」或首次触发计算，确认应用内弹出图形化安装进度条，通过随包 `uv.exe` 在私有隔离 venv 内补齐依赖（不污染全局 Python）。
- [ ] **3.2 模型配置与凭据安全**
  - 在「设置 → 模型」配置 **DeepSeek** 或 **MiniMax**（或免密钥本地 **Ollama**），点击「测试连接」通过；确认界面与导出排错日志中均无明文密钥。
- [ ] **3.3 `did.xlsx` 完整实证交付与脱机复现包**
  - 导入 `did.xlsx`（或中文表头 Excel），确认工作表/表头读取确认（UTF-8 无乱码）、主规格确认、完整标准模式回归、`research_deliver` 干净目录逐字节重放（NTFS junction 与 `0o444` 只读文件删除无 `EPERM`）与论文三线表出图。
  - 在画布「产物」页签点击「在资源管理器中打开」确认弹出 `explorer.exe /select`，点击「拆出独立窗口」验证副屏画布同步，并下载 `package.zip` 验证脱机重跑一致。
- [ ] **3.4 工作区隔离扩展包（可选）**
  - 在标准模式下通过 `research_packages` 申请安装非底座扩展包，确认人工审批后装入 `<workspace>\pydeps`，底座 venv 保持只读不变。

### 4. 优雅退出、进程树零残留与卸载

- [ ] **4.1 关窗退出与繁忙保护**
  - 空闲时点击右上角关闭按钮，确认程序直接退出；研究运行中点击关闭，确认弹出极简确认提示而非强杀丢失状态。
- [ ] **4.2 零孤儿进程核验**
  - 退出 Kausal 后在 PowerShell 检查确认全部子进程已由 Win32 Job Object 回收：
    ```powershell
    Get-Process bun, codex, uv, python, kausal-desktop -ErrorAction SilentlyContinue
    ```
  - 再次打开 Kausal 正常启动；按需通过「设置 → 应用」测试卸载确认无残留服务或锁文件。

---

## C. 实机验收签收记录

| 验收环境信息 | 填写内容 |
| --- | --- |
| Windows 版本与架构 | `Windows 10 / 11 x64（版本：          ）` |
| SHA-256 核对（对齐 `SHA256SUMS.txt`） | `PASS / FAIL` |
| 阶段 1–4 实机通过情况 | `PASS / FAIL（异常项编号：          ）` |
| 验收人 / 日期 | `                  / 2026-  -  ` |
