# Kausal 安装与发行指南（0.2.17）

Kausal 对外正式版（`0.2.17`）提供 Windows x64 向导式安装程序（`Kausal-Setup-x64.exe`）、离线完整发行包（`Kausal-win-x64.zip` / `Kausal.exe`）、macOS Apple Silicon 磁盘映像（`Kausal-macOS-arm64.dmg`）与本机启动器（`kausal`）。`macOS arm64` 已在冻结提交 `3f6cd64e110f224db9721e9ab737c899977a0494` 上完成本地发行构建与干净用户目录全链路验收（本地模拟上游，`realProviderCalls = 0`）；Windows x64 已在 macOS 宿主完成交叉编译、离线资产装配、安全审计与跨平台模拟单测，须在 Windows 实机完成最终开箱核验（见[《Windows 实机终验清单》](windows-acceptance-checklist.md)，不能把 macOS 实测或模拟测试直接等同于 Windows 实机通过）。

## 当前发行产物参考

- **Windows x64 内测离线包**：`Kausal-win-x64.zip`（内置 `Kausal.exe`、`start.bat`、`start.ps1`、`runtime/bun.exe`、`runtime/uv.exe`、免安装 Windows x64 Python 3.12 压缩包与锁定 18 个核心依赖解析出的 77 个 `win_amd64` 离线 wheelhouse、`@openai/codex-win32-x64`、`apps/web/dist`、`engine/`、`skills/`、`config/`、`licenses/`，配套 `SHA256SUMS.txt`；零预装 Python、零科学上网即可断网首启并在本地浏览器打开网页版）
- **独立 Node 启动器**：`packages/launcher`（CLI 命令 `kausal`，兼容别名 `killstata-harness`，版本 `0.2.17`）
- **历史 macOS arm64 验收基准（`3f6cd64e`）**：发行目录 `177` 文件（随包 `Bun 1.3.14`、`Codex 0.166.0`、`uv 0.11.26`；`release-manifest.json` SHA-256：`25e73e647e0c883b1a4a4b63211c9b0bc94506b4572075620bab00d8ad1f5103`）、发行 ZIP（`200,138,463` 字节，SHA-256：`3fa6f519c0303313699787e62af43cd0c2b7e0bbfcf8219634f1f1c170a8cb0b`）

## 使用发行包与启动器

### Windows x64 离线包安装与启动

1. **下载与哈希校验**：获取 `Kausal-win-x64.zip`（及可选单独分发的 `Kausal.exe`）和 `SHA256SUMS.txt`，在 PowerShell 或命令提示符校验摘要：
   ```powershell
   certutil -hashfile Kausal-win-x64.zip SHA256
   ```
2. **解压目录**：将压缩包解压至普通用户可写目录（如 `C:\Users\<你的用户名>\Kausal`，支持含中文与空格路径）。
3. **安全拦截与 SmartScreen 说明**：内测版 `Kausal.exe` 尚未附带商业代码签名。首次运行若弹出 **Windows Defender SmartScreen**「Windows 已保护你的电脑」拦截提示，在核对 `SHA256SUMS.txt` 无误后点击**「更多信息」→「仍要运行」**；如杀毒软件或安全中心拦截 `Kausal.exe`、`bun.exe`、`uv.exe` 或 `codex.exe`，请将其加入信任区白名单。
4. **便携双击启动或安装到本机**：
   - **便携模式**：直接双击解压目录中的 `Kausal.exe`。
   - **安装模式（可选）**：在终端执行 `Kausal.exe --install`，程序将把发行目录安装到 `%LOCALAPPDATA%\Kausal\versions\<manifestSha256>` 并创建开始菜单快捷方式 `Kausal.lnk`。
5. **零预装 Python 离线初始化与浏览器访问**：
   - 首次启动无需本机预装 Python 或 Node.js，亦可在断网环境下运行：启动器会输出中文准备进度，自动解压随包 Windows x64 Python 3.12 并通过 `uv.exe` 从本地 `runtime\wheelhouse` 离线安装核心依赖，在约 10–20 秒内建成私有 `%LOCALAPPDATA%\Kausal\runtime\environments\<envId>\venv\Scripts\python.exe`（后续若在标准模式按需通过 `research_packages` 安装工作区隔离扩展包，或在无离线轮子的兜底场景联网安装，会自动优先使用清华 TUNA 镜像 `https://pypi.tuna.tsinghua.edu.cn/simple` 并回退官方 PyPI）。
   - 环境就绪后，本地服务默认监听 `http://127.0.0.1:3090/`（或可用端口）并自动调起 Windows 默认浏览器打开一次性登录链接（兑换为 HttpOnly 会话 Cookie）。
6. **模型配置与数据隐私**：
   - 支持本地免密钥模型预设 **Ollama**（`http://127.0.0.1:11434/v1`）以及 DeepSeek、通义千问等在线厂商；研究数据与模型 API 密钥**仅保存在用户本机** `%USERPROFILE%\.kausal`（凭据存放在 `%USERPROFILE%\.kausal\credentials.json`，自动兼容读取旧版 `%USERPROFILE%\.killstata-harness`）。
   - 完整实机核验项请对照 [《Windows 实机终验清单》](windows-acceptance-checklist.md)。

### Node 启动器（macOS / CLI）

维护者交付当前平台的发行 ZIP、可信 `SHA-256` 摘要及清单摘要（只从不可信文件重算摘要不增加真实性保证）。使用者只需 Node 22 及以上，不必克隆仓库或安装全局 Bun、uv、Python；研究模型由用户自己在设置页配置并承担用量。

```sh
kausal run --archive /absolute/release.zip --archive-sha <可信ZIP摘要> --manifest-sha <可信清单摘要>
```

发行 ZIP 也可用 HTTPS 地址。每次跳转都要求 HTTPS，下载量、解压量、条数与单文件大小有上限；失败不发布完成文件，损坏或未知版本不会被默默采用。

启动器显示准备阶段，检查通过后打开本机网页（默认 `127.0.0.1:3090` 或系统分配端口）。链接只可兑换一次，随后使用浏览器的 HttpOnly 会话 cookie。需要再次进入时使用已打开的网页；服务重启后使用新链接。默认数据保存在 `~/.kausal`（Windows `%USERPROFILE%\.kausal`），应用及环境位于独立 `~/.kausal-app`（Windows 优先 `%LOCALAPPDATA%\Kausal`；若新目录尚不存在且检测到旧版 `~/.killstata-harness` / `~/.killstata-harness-app`，将自动兼容回退）。

以后运行 `kausal run` 启动当前版本；`rollback` 验证并启动前版，成功就绪后切换。升级先停止当前启动器，再提供新发行 ZIP 及可信摘要；旧版及研究保留。`--install-dir`、`--data-dir` 可分别指定，中文/空格路径须在 shell 中加引号。服务默认选择空闲端口；`--port` 可显式指定。`--no-open` 用于只打印链接或自动化验收。

## 失败和恢复

- Ctrl+C / SIGBREAK：准备时取消并等待子进程组退出；运行时停止本次 Gateway 与工作进程树，保留研究。
- 重复启动：返回现有窗口，先退出原启动器；启动器不会抢占或盲杀已运行进程。
- 进程被硬杀：运行 `repair`（Windows 可执行 `Kausal.exe repair`）。它检查父进程与持久记录的子进程组；仍活着、权限不足或启动窗口状态不明时保锁并报错，需要先查清进程状态。不要递归删除研究目录来“重装”。
- 依赖下载或 health 失败：当前版本不切换。可重试未就绪的自有环境；已就绪环境发生变化则拒绝原地修补，保留供检查。
- 端口占用：指定其他端口或用默认 0；现有监听者不会被停止。

Python 虚拟环境不能通过搬目录升级。运行时在最终位置创建，按请求 Python 版本、requirements、随包 Python/uv 字节及平台生成环境 ID；就绪回执记录实际 Python、全部安装包版本和解释器摘要。现有 requirements 锁定 18 个直接依赖，传递依赖及 Python 补丁版本在打包或首次准备时解析并记录；它不是跨时间逐字节相同环境的保证。

## 维护者构建

开发环境按原 `scripts/setup.ts` 准备后：预构建 Web，提供官方 Bun 许可及当前平台 uv 0.11.26 双许可 notice，运行白名单构建。仅开发者需要 Bun 及构建输入，不要求使用者运行 setup。

```sh
bun --no-env-file scripts/release.ts build --out .cache/releases/new-release --bun-notice /absolute/Bun-LICENSE.md --uv-bin /absolute/uv --uv-notice /absolute/uv-NOTICE.md
bun --no-env-file scripts/build-launcher.ts
```

Windows x64 离线发行包可在 macOS 宿主通过 `scripts/release-win.ts` 交叉编译 `Kausal.exe`、拉取离线 Python 3.12 与 `win_amd64` wheelhouse 并打包生成 `Kausal-win-x64.zip` 与 `SHA256SUMS.txt`（详见 [release-layout.md](release-layout.md)）。

本地包保持 private；pack 和最终发行物需完成测试与审查后交用户确认发布。许可文件仅记录已分发输入来源，不代替完整第三方义务核对。

## 平台支持矩阵与实测证据

| 平台 | 当前状态 | 已验证范围与限制 |
|---|---|---|
| `macOS arm64` | **本地发行+干净用户目录（mock）与 `Source-04` 官方 DeepSeek（CSV → Excel）均已实测通过** | 同源离线门禁与 `release.ts verify`（177 文件）通过；干净 `HOME`/`install`/`data`、最小 `PATH`（仅 `node`/`npm`/`npx` + `/usr/bin:/bin`）经 `npx` 自动引导随包 `uv 0.11.26` + Python `3.12.13`（73 包，102,651ms）；真实 Chromium 完成受管双 CSV→FE→交付→9 份表图→下载 `599,068B` 复现包→`SIGINT` 退出→脱离主程序运行 `python bundle.zip` 达成 `strict_bytes_match`（13/13 逐字节一致，`credentialLeakHits = 0`，`realProviderCalls = 0`）。同冻结提交 `3f6cd64e` 上，`Source-04` 官方 `deepseek-flash`（CSV → Excel）受管小批顺序通过四区严格评分（`N=48, x=2.5`、`reproduced`、`423,909` token、新增 unknown `0`）。**边界**：仍为本机 macOS arm64 实测，不等同于独立 VM 或跨平台支持。 |
| `Linux (x86_64 / arm64)` | **未作为发行版验收** | 仅保留历史 OCI 固定资源探针与旧任务日志（旧沙箱测试存在失败）；manifest 中虽区分 Linux GNU/musl，但未运行当前本地发行构建或端到端验收，**暂不宣称支持**。 |
| `Windows (x64 原生)` | **macOS 交叉打包与模拟单测已通过（待 Windows 实机终验）** | 已完成 TS/Python 路径、NTFS 只读清理、进程树与 CRT 引号兼容改造，交叉编译生成 `Kausal.exe`（PE32+ x86-64）与 `Kausal-win-x64.zip`（内置 Python 3.12 + 77 个 `win_amd64` 离线轮子 + `SHA256SUMS.txt`）并通过零泄露审计；受限于无 Windows 实机，实际启动、SmartScreen、断网首启与浏览器操作须按 [《Windows 实机终验清单》](windows-acceptance-checklist.md) 在实机确认。 |
| `WSL2` | **未验证** | 尚未在 WSL2 环境下执行独立端到端验收。 |

## 已知限制

- **真实 Provider 主链（`Source-04`）已通过，但仅覆盖受管核心场景**：官方 DeepSeek（`deepseek-flash`）已在 `3f6cd64e` 顺序通过 CSV 与 Excel 两题受管 `score_v2` 四区严格验收（`completeSuccess = true`，详见 `evals/report-evidence/deepseek-official-managed-20261122/SUMMARY.md`）；2026-11-29/30 并完成新回合实证复测（`p01-city-did-real`、`j01-panel-psm-trap` 与 `Q1`/`Q3`/`Q4`）；但仍不覆盖 S07/S08/S09/S10/S12 其余续作、私有 6 Excel 基线或其他未测试模型。
- **刷新后内联交付卡与交付恢复**：因 Codex `0.166.0` `historyMode: "legacy"` 不持久化 `dynamicToolCall` rollout 事件，整页刷新后原工具条目本身不重现；后端权威状态与交付/表图已完整持久化，现已由前端 `Thread.tsx` 依据 Gateway `deliveries` 在对话末尾兜底渲染内联 `DeliverySummaryCard`（「查看结果」），同时可点击右上角打开画布→「产物」查看「已复现」、图表预览与「下载论文表」/「下载复现包」（详细文件清单与分项包在「展开全部」抽屉内）。
- **macOS 交叉编译 `Kausal.exe` 图标限制**：由于 Bun 在 macOS 宿主交叉编译 `--target=bun-windows-x64` 时不支持 `--windows-icon` 与 `--windows-title`，交叉编译产出的 `Kausal.exe` 使用默认控制台图标；不影响功能与校验。

证据入口：`evals/report-evidence/deepseek-official-managed-20261122/SUMMARY.md`、`evals/report-evidence/phase4-clean-install-20261122/SUMMARY.md`、`evals/report-evidence/s01-release-layout-20261113/`、`s01-install-local-20261113/`、`s01-archive-20261113/` 和 `s01-start-20261113/`。真实 Provider 验收与本地模拟上游始终分列。
