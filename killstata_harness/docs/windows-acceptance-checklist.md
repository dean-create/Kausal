# Kausal Windows 实机终验清单（0.2.0-beta.1）

本清单用于规范 **Kausal `0.2.0-beta.1`** 在 **Windows 10/11 x64 实机** 上的最终开箱验收。受限于当前构建与自动化测试在 macOS arm64 宿主完成，本清单明确区分「已完成跨平台构建与模拟验证」与「必须在 Windows 实机逐项核验」两部分。

---

## A. 已在 macOS 环境完成的跨平台构建与自动化模拟验证

以下项目已在 macOS 宿主通过交叉编译、二进制结构审计与 `win32`/`nt` 平台参数化模拟单测（**不等同于 Windows 实机通过**）：

- **原生可执行文件交叉编译**：使用 `bun build --compile --target=bun-windows-x64` 生成 `Kausal.exe`（PE32+ x86-64 Windows 控制台可执行文件，零凭据泄露；注：macOS 交叉编译不支持 `--windows-icon` 与 `--windows-title`，故默认使用通用控制台图标）。
- **离线发行包结构与安全审计**：`Kausal-win-x64.zip` 中央目录与解压审计通过——零符号链接、零路径穿越、零禁用目录/文件（无测试数据、无评测库、无本机凭据文件与环境变量配置文件），`apps/web/dist/index.html`、`release-manifest.json` 与启动脚本不含内部开发残留。
- **摘要校验文件**：生成并严格核对 `SHA256SUMS.txt`（覆盖 `Kausal.exe` 与 `Kausal-win-x64.zip`）。
- **零预装 Python 离线资产预置**：包内预置免安装 Windows x64 Python 3.12（`runtime/python-3.12-win32-x64.zip`）、锁定 `engine/requirements.lock` 全部 14 个核心依赖解析出的 72 个 `win_amd64` / `none-any` 离线 `.whl` 轮子库（`runtime/wheelhouse/`）、`runtime/bun.exe`、`runtime/uv.exe` 与 `@openai/codex-win32-x64`（`codex.exe`）。
- **跨平台模拟单测**：TS 侧（`file-safety`、`env-win`、`codex-home-win`、`gate-win`、`launch-ready-file`、`circuit`、`local-files`、`runtime-identity`、`codex-client`、`launcher`、`hygiene`）与 Python 侧（`test_fs_safety.py`、`portable-repro.py`）的 `win32`/`nt` 路径、环境变量、CRT 引号转义、脱敏与只读逻辑模拟单测均已通过。

---

## B. 须在 Windows 10/11 x64 实机终验的项目与操作步骤

请准备一台**干净的 Windows 10 或 Windows 11（x64）实机**（建议未预先安装全局 Python 或 Node.js），按以下 4 个阶段逐项实测并勾选。

### 1. 产物核验与 SmartScreen / 安全拦截

- [ ] **1.1 核对 SHA-256 摘要**
  - 在包含发行产物的目录打开 PowerShell 或命令提示符，执行：
    ```powershell
    certutil -hashfile Kausal-win-x64.zip SHA256
    certutil -hashfile Kausal.exe SHA256
    ```
  - 确认输出哈希值与随附 `SHA256SUMS.txt` 完全一致。
- [ ] **1.2 解压到标准路径与含中文/空格路径**
  - 将 `Kausal-win-x64.zip` 解压至普通用户可写目录（例如 `C:\Users\<用户名>\Kausal`；另准备一份解压至含中文和空格的路径，例如 `C:\Users\<用户名>\实证 测试\Kausal`）。
  - 确认目录内包含 `Kausal.exe`、`release-manifest.json`、`start.bat`、`start.ps1`、`runtime\bun.exe`、`runtime\uv.exe`、`runtime\python-3.12-win32-x64.zip`、`runtime\wheelhouse\` 与 `apps\web\dist\index.html`。
- [ ] **1.3 Windows Defender SmartScreen 与杀毒拦截处理**
  - 首次双击未代码签名的 `Kausal.exe` 时，若弹出 **Windows Defender SmartScreen**「Windows 已保护你的电脑」拦截提示，点击**「更多信息」→「仍要运行」**。
  - 若第三方杀毒软件或 Windows 安全中心对 `Kausal.exe`、`bun.exe`、`uv.exe` 或 `codex.exe` 触发实时保护拦截，将其所在目录加入杀毒信任区/白名单后重新启动。

### 2. 零预装 Python / 断网首启与安装模式

- [ ] **2.1 断网环境便携双击启动（零预装 Python）**
  - **断开网络连接**（关闭 Wi-Fi / 拔掉网线），确认本机无全局 Python 与 Node.js（`where python`、`where node` 均无有效输出）。
  - 直接双击解压目录中的 `Kausal.exe`。
  - **预期结果**：控制台输出中文准备进度（`检查发行物与环境…` → `准备独立Python…` → `安装科学计算依赖…` → `验证Python与引擎…` → `环境已就绪…`），约 10–20 秒内离线解压随包 Python 3.12 并通过 `uv.exe` 从 `runtime\wheelhouse` 安装全部 72 个轮子，生成 `%LOCALAPPDATA%\Kausal\runtime\environments\<envId>\venv\Scripts\python.exe`，期间**无外网请求、无 Winsock `10106` 崩溃**。
- [ ] **2.2 就绪握手与默认浏览器自动访问 `127.0.0.1:3090`**
  - **预期结果**：控制台打印 `Kausal 已启动，请打开：http://127.0.0.1:3090/?token=...`，随后 `Kausal.exe` 通过 `rundll32.exe` 自动打开 Windows 默认浏览器访问 `http://127.0.0.1:3090/`；一次性令牌正常兑换为 HttpOnly 会话 Cookie，页面标题显示 `Kausal`，版本为 `0.2.0-beta.1`，临时 `KAUSAL_READY_FILE` 已清理；刷新页面后界面仍保持可用。
- [ ] **2.3 含中文与空格路径启动复核**
  - 在含中文与空格的解压路径（如 `C:\Users\<用户名>\实证 测试\Kausal`）重复运行 `Kausal.exe`，核验 `KAUSAL_APP_ROOT` 解析、Python 运行与网页加载均正常。
- [ ] **2.4 可选 `--install` 安装模式与快捷方式**
  - 在终端运行 `Kausal.exe --install`（或指定 `--from` 安装）。
  - **预期结果**：发行目录安装到 `%LOCALAPPDATA%\Kausal\versions\<manifestSha256>` 并激活 `current.json`，同时在开始菜单创建 `Kausal.lnk` 快捷方式；从开始菜单点击 `Kausal` 可正常启动并打开 `http://127.0.0.1:3090/`。

### 3. 模型配置与实证全链路（M1/M2 实机覆盖项）

- [ ] **3.1 免密钥本地模型（`Ollama`）连通**
  - 若本机已运行 `Ollama`（默认端口 `http://127.0.0.1:11434/v1`），进入工作台「设置 → 模型」，选择内置 **Ollama** 预设。
  - **预期结果**：无需填写 API 密钥即可拉取本地模型列表并点击「测试连接」通过。
- [ ] **3.2 在线 API 密钥配置（`DeepSeek`）与本机存储**
  - 恢复联网，在「设置 → 模型」选择 **DeepSeek**（`https://api.deepseek.com/v1`），填入有效 API 密钥并点击「测试连接」。
  - **预期结果**：连通测试成功；核对磁盘 `%USERPROFILE%\.kausal\credentials.json` 已落盘（若已有旧版 `%USERPROFILE%\.killstata-harness\credentials.json` 亦可兼容读取），界面、控制台与诊断导出中均无明文密钥。
- [ ] **3.3 `did.xlsx` 双模式全链路（标准模式 `free` 与严格受管 `managed`）**
  - 新建工作区并导入实证 Excel 数据（例如 `did.xlsx`），完成数据读取确认（ReadConfirm）与主规格确认，分别完整跑通**标准模式**与**严格受管模式**研究：
    - [ ] **Codex 进程与环境继承**：`codex.exe app-server --listen stdio://` 正常启动并完成多轮工具调用，默认省略 `[windows]` 沙箱可稳定执行。
    - [ ] **Stop Hook（`cmd.exe /C`）**：模型未交付直接结束回合时，`gate.ts` 通过 `cmd.exe /C` 调用 `bun.exe` 执行 `apps\gateway\hooks\delivery-gate.ts` 正常拦截或提示续跑。
    - [ ] **NTFS 目录联接（`"junction"`）与 `0o444` 只读文件删除**：`repro.ts` 在干净重放目录创建 `"junction"` 联接不报错；交付/缓存/工作区中生成的 `0o444` 只读文件（NTFS `FILE_ATTRIBUTE_READONLY`）在清理或删除工作区时先清除只读位再执行删除，不出现 `EPERM` 权限错误（原始输入文件保持只读不变）。
- [ ] **3.4 工作区隔离扩展包（`research_packages` + 清华 TUNA 镜像）**
  - 在**标准模式**下让模型通过 `research_packages` 申请安装一个底座未包含的扩展计量包（如 `lifelines` 或 `wildboottest`）。
  - **预期结果**：前端弹出人工审批卡，点击批准后由 Gateway 宿主调用随包 `uv.exe`（优先清华 TUNA 镜像 `https://pypi.tuna.tsinghua.edu.cn/simple`，失败自动回退官方 PyPI）带 `--only-binary=:all:` 安装至工作区隔离目录 `<workspace>\pydeps` 并写入 `pydeps.json`；底座 `venv` 保持只读不变，研究与复现沙箱可直接 `import` 该扩展包。
- [ ] **3.5 脱机重跑复现包（`package.zip`）**
  - 在画布「产物」页签下载 `package.zip`（复现包），解压至一个干净临时目录并运行：
    ```powershell
    %LOCALAPPDATA%\Kausal\runtime\environments\<envId>\venv\Scripts\python.exe portable-repro.py
    ```
  - **预期结果**：Windows Python 下 `portable-repro.py`（`WindowsPath`、`O_BINARY`、`;` 分隔 `PATH`、`TEMP`/`TMP`）无需主程序即可重跑，产出结果与 `sample_flow.json` 逐字节一致。
- [ ] **3.6 资源管理器打开与 Windows 路径脱敏**
  - 在画布「产物」页签点击「打开文件夹」（**在资源管理器中打开**），核验系统调用 `explorer` 正确弹出工作区目录。
  - 故意触发一次数据读取或运行报错，并在设置页底部导出「运行排错日志」，核验 Windows 盘符路径（含中文/空格目录）与 UNC 路径均已正确脱敏，不泄露本机用户名与绝对路径。

### 4. 进程终止与退出清理

- [ ] **4.1 优雅退出与 `SIGBREAK` 处理**
  - 分别在控制台窗口测试按下 `Ctrl+C`、`Ctrl+Break`（`SIGBREAK`）以及直接关闭控制台窗口。
  - **预期结果**：Gateway 与子进程停止，已保存的研究工作区与交付文件完好保留。
- [ ] **4.2 子进程树清理与零残留检查**
  - 运行期间若触发任务取消或超时终止，确认 `powershell.exe -Command "Get-CimInstance Win32_Process ..."` 与 `taskkill /PID <pid> /T /F` 能正确终止整棵子进程树。
  - 退出 Kausal 后打开任务管理器或运行以下命令，确认**无任何残留进程**：
    ```powershell
    tasklist /FI "IMAGENAME eq bun.exe"
    tasklist /FI "IMAGENAME eq codex.exe"
    tasklist /FI "IMAGENAME eq uv.exe"
    tasklist /FI "IMAGENAME eq python.exe"
    ```
  - 再次双击 `Kausal.exe` 能立即正常启动，无残留锁文件阻塞。

---

## C. 实机验收签收记录

| 验收环境信息 | 填写内容 |
| --- | --- |
| Windows 版本与架构 | `Windows 10 / 11 x64（版本：          ）` |
| 发行包校验摘要核对 | `PASS / FAIL` |
| 阶段 1–4 实机通过情况 | `PASS / FAIL（异常项编号：          ）` |
| 验收人 / 日期 | `                  / 2026-  -  ` |
