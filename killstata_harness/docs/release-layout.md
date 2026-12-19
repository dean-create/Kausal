# Kausal 发行目录结构与资产清单规范（0.2.14）

> **现状对齐说明**：本文原记录 S01a1/a2 阶段构建规范；现已对齐 **Kausal `0.2.14`**（支持 `macOS arm64` 与 `Windows x64` 离线包及图形向导安装器 `Kausal-Setup-x64.exe` 交付）。`macOS arm64` 已完成本地发行与干净用户目录全链路验收（见 [install.md](install.md) 与 [phase4-clean-install-20261122/SUMMARY.md](../evals/report-evidence/phase4-clean-install-20261122/SUMMARY.md)）；`Windows x64` 已在 macOS 完成交叉打包、离线 Python 3.12 + 77 个 `win_amd64` wheelhouse 装配与跨平台模拟测试，待 Windows 实机终验（见 [《Windows 实机终验清单》](windows-acceptance-checklist.md)）；`Linux` 仍未验收。

## 构建前提与命令

从 `killstata_harness/` 目录运行，先准备锁定版 Codex、Web 构建及现有依赖。构建不读取模型密钥、不调用真实模型，也不执行安装下载。

~~~sh
# 当前宿主平台构建与校验（macOS / Linux）
bun --no-env-file scripts/release.ts build --out .cache/releases/local-001 --bun-notice <当前Bun版本的官方LICENSE.md>
bun --no-env-file scripts/release.ts verify .cache/releases/local-001

# Windows x64 交叉打包与产物汇编（在 macOS 宿主执行，产出 Kausal.exe、Kausal-win-x64.zip 与 SHA256SUMS.txt）
bun --no-env-file scripts/release-win.ts
~~~

输出目录必须是源码 `.cache` 下尚不存在的新目录；不会覆盖已有运行或研究目录。缺少必要文件、非法资产类型或符号链接输入时构建拒绝。失败构建目录保留用于诊断，只有写完并验证 `release-manifest.json` 后才算本地产物生成成功。

Bun 许可输入须由构建者从对应版本的官方来源取得并核实。当前仓库对齐 `Bun 1.4.5`（兼容 `1.3.14` 历史验收基准）、`Codex 0.179.0` 与 `uv 0.11.26`（`s01` 初始验证来源记录在 `evals/report-evidence/s01-release-layout-20261113/inputs/bun-license-source.json`）。工具只保存其原字节及摘要，不能自行判断输入是否履行了全部二进制再分发义务。

当前源码仓库中的产品 `LICENSE`、`codex/LICENSE`/`NOTICE`、模型适配来源声明和 `fflate LICENSE` 也列入构建输入；Codex 所选平台 vendor 的资源和附带许可一并保留；Windows x64 离线包随包分发免安装 Python 3.12 与 wheelhouse 时一并附带对应第三方许可与来源说明。实际公开发行前仍需核对全部第三方分发义务，尤其 Bun、Python 与 Codex 附带的库。

## 目录与运行入口

### Windows x64 离线发行包布局（`Kausal-win-x64.zip`）

~~~text
Kausal.exe                     原生交叉编译启动引导器（PE32+ x86-64）
start.bat                      Windows CMD 启动脚本
start.ps1                      Windows PowerShell 启动脚本
install.md                     安装与快速启动说明（随包附带时无敏感环境变量引用）
windows-acceptance-checklist.md 《Windows 实机终验清单》
release-manifest.json
runtime/
  bun.exe                      Windows x64 Bun 运行时（1.3.14）
  uv.exe                       Windows x64 uv 工具（0.11.26）
  python-3.12-win32-x64.zip    免安装独立 Windows x64 Python 3.12 压缩包（零软链）
  wheelhouse/                  77 个 win_amd64 / none-any 离线 .whl 轮子库
apps/
  gateway/src/main.js          Gateway ESM 打包产物
  gateway/hooks/delivery-gate.ts  Stop Hook ESM 打包产物
  gateway/hooks/pretool-guard.ts  PreToolUse 前置阻断 Hook ESM 打包产物
  web/dist/...                 Web 前端静态资源（<title>Kausal</title>）
engine/
  src/killstata_econometrics_engine/...  Python 引擎源码
  python/...                   引擎已有 JSONL 方法
  requirements.lock            锁定 18 个核心科学计算与计量依赖
  pyproject.toml
  README.md
skills/*/SKILL.md
config/{base-instructions,compact-prompt,model-catalog.template,method-requirements}.*
.cache/npm-codex/node_modules/@openai/codex/{package.json,bin/codex.js}
.cache/npm-codex/node_modules/@openai/codex-win32-x64/{package.json,vendor/x86_64-pc-windows-msvc/...}
codex.lock
LICENSE
licenses/...
~~~

### macOS / Linux 发行目录布局

~~~text
release-manifest.json
start.sh
runtime/bun
runtime/uv
apps/gateway/src/main.js
apps/gateway/hooks/delivery-gate.ts
apps/gateway/hooks/pretool-guard.ts
apps/web/dist/...
engine/src/...                 Python 引擎源码
engine/python/...              引擎已有 JSONL 方法
engine/requirements.lock
skills/*/SKILL.md
config/{base-instructions,compact-prompt,model-catalog.template,method-requirements}.*
.cache/npm-codex/node_modules/.bin/codex
.cache/npm-codex/node_modules/@openai/codex/...
.cache/npm-codex/node_modules/@openai/codex-<platform>-<arch>/vendor/...
LICENSE
licenses/...
~~~

Gateway 与 Hook 分别用 Bun 打成 ESM，并维持根目录下三层的已知路径布局；没有将 Gateway 编译成代替 Bun 解释器的独立可执行文件。随包 `runtime/bun`（Windows 为 `runtime/bun.exe`）负责运行两者。Windows 下 `Kausal.exe` 作为原生引导器负责便携双击模式或 `--install` 安装模式、离线解压随包 Python 与 wheelhouse 初始化本地 `venv\Scripts\python.exe`，再拉起 `runtime/bun.exe apps/gateway/src/main.js`。

运行目录与研究数据由 `KAUSAL_DATA_DIR` / `KAUSAL_RUNTIME_DIR` / `KAUSAL_PYTHON` 控制（保留 `KILLSTATA_*` 环境变量兼容回退），不写进发行目录。默认用户数据保存在 `~/.kausal`（Windows `%USERPROFILE%\.kausal`），自动兼容旧版 `.killstata-harness`。

在 Windows 发行包中，Python 3.12 压缩包与 77 个 `win_amd64` `.whl` 已内嵌在 `runtime/` 下，首次启动零预装 Python、零外网即可在约 10–20 秒内于 `%LOCALAPPDATA%\Kausal\runtime` 完成私有 `venv` 构建；标准模式下若通过 `research_packages` 安装工作区隔离扩展包（`<workspace>/pydeps`），或在无离线资产的兜底场景在线安装，自动优先走清华 TUNA 镜像并回退官方 PyPI。

## 清单接口

`scripts/release-manifest.ts` 是没有 CLI/Bun 副作用的纯 Node 共享模块，导出 `ReleaseManifest`、`ReleaseAsset`、`VerifyOptions` 和 `verifyRelease`；Node 启动器和其他 bundle 消费者应导入它。`scripts/release.ts` 负责 Bun 构建/CLI，并 re-export 同一套类型和校验 API：

- `buildRelease({ outDir, sourceRoot?, bunNoticePath, uvBinPath?, uvNoticePath?, ... })`：返回 `ReleaseManifest`；支持当前宿主平台构建及 Windows x64 交叉组装参数。uv 两个输入必须同时出现或同时省略。
- `verifyRelease(directory, { expectedManifestSha256? })`：异步验证并返回同一结构；校验过程只使用 Node 标准库。提供可信摘要时，对自己读取并实际解析的同一份 manifest bytes 先核 SHA-256，避免调用者先读一次摘要再另读解析而混用两个版本。
- `ReleaseManifest` 与 `ReleaseAsset` 类型。

`schema` 为 `killstata_release`，`version=1` 只表示清单格式版本，不是产品发布身份（对外产品版本为 `Kausal 0.2.2`）；安装层用整个 manifest 的可信 SHA-256 作为不可变产物 ID。字段含 `platform`（`"darwin" | "linux" | "win32"`）、`arch`（`"arm64" | "x64"`）、`entrypoint`（`"apps/gateway/src/main.js"`）；`bun.path/version`；`codex.path/version/platformPackage`；`python.status/requestedVersion/requirements/requirementsSha256`（以及可选 `bundledPython` / `wheelhouse` / `provisioner`）；`files` 中每项含相对 `path`、`size`、`sha256`、`mode`。资产清单不含本机绝对路径、模型密钥、原始输入、工作区、测试和评测记录。

校验器固定 Gateway/Bun/Codex/requirements 入口；`UV_TARGETS` 覆盖 macOS、Linux（GNU/musl）与 Windows（`x86_64-pc-windows-msvc` / `aarch64-pc-windows-msvc`）。在 `win32` 宿主执行 `verifyRelease` 时，因 NTFS 无 POSIX `0o755`/`0o644` 权限位，跳过磁盘 `(mode & 0o777)` 相等断言，保留只读位/路径穿越/符号链接/大小与 SHA-256 严格核验。校验不会为了检查版本而运行不受信的二进制；跨平台 Windows 打包在 macOS 宿主使用 PE32+ x64 文件头校验替代执行 `uv.exe --version`。

`verifyRelease` 拒绝元数据篡改、路径穿越、绝对/重复路径、符号链接、缺失文件、哈希/大小/（POSIX 下）模式变化，以及清单之外的文件。默认只证明目录和指定清单一致，清单本身不构成认证；下载/安装层必须传入可信 `expectedManifestSha256`，不能靠未锚定清单防住同时重写文件与清单的攻击者。

## 显式 uv provisioner（S01a2 延续）

当前固定兼容 `uv 0.11.26`。构建者提供可信本地 uv 二进制与对应许可输入，复制为 `runtime/uv`（Windows 为 `runtime/uv.exe`）与 `licenses/uv-NOTICE.md`。macOS/Linux 本地构建时以 `--no-config --version` 核版本和构建 target；Windows 交叉打包时通过 PE32+ x86-64 文件头与预期摘要核验。

~~~sh
bun --no-env-file scripts/release.ts build --out .cache/releases/local-with-uv --bun-notice <Bun-LICENSE.md> --uv-bin <可信uv绝对路径> --uv-notice <uv-NOTICE.md>
~~~

同一 v1 清单包含可选 `python.provisioner`：

~~~text
{ kind: "uv", path: "runtime/uv" | "runtime/uv.exe", version: "0.11.26",
  target: "aarch64-apple-darwin" | "x86_64-pc-windows-msvc" | ..., notice: "licenses/uv-NOTICE.md" }
~~~

`UV_VERSION`/`UV_TARGETS` 在纯 Node 清单模块统一。`verifyRelease` 只读校验，绝不执行待验证二进制。

历史来源记录：本次 `uv` 从官方 `396ef7ce44e343095f3a5a5e8bc4b0b670ed0f5b` 取得 `LICENSE-MIT` 和 `LICENSE-APACHE` 原文；输入和来源在 `evals/report-evidence/s01-release-layout-20261113/uv-inputs/`，不据此替代完整公开分发义务审查。

## 验证与证据

~~~sh
bun --no-env-file test ./scripts/release.test.ts
~~~

定向测试与产物审计覆盖：

1. 缺必要源码/资产、输出指向既有源码目录时拒绝；源 `.cache` 中合成凭据和环境变量配置文件哨兵不进产物。
2. 目录移动到含中文和空格的新位置，以其他 cwd、仅系统 PATH 启动随包 Bun；401 边界、一次性链接、健康、Web 和工作区均经过真实 HTTP。
3. 真实 Codex 经本机假上游执行 Python、写文件、回传工具结果；结果表使实际 Stop Hook 要求继续一次，第三次模型请求含其提示，原 `.blocked` 标记存在。
4. 纯校验模块由实际 Node 消费者 import 后 bundle，直接执行 `consumer.mjs` 并完成目录校验；它不会误触发 CLI。另保留原 Node 动态 import 回归。
5. 修改资产、移走资产、清单 `../` 路径、追加 `credentials.json` 分别被拒；恢复后再次验证目录可用。
6. 仅改 Python 状态/请求版本/requirements hash、平台/架构、Bun 版本或固定入口、Codex 版本/包名，以及一并重算资产摘要后偷改 Codex package/lock，均有独立拒绝反例；可信 manifest 摘要不符也拒绝。
7. uv 输入成对、版本/target 合法、缺项/篡改/错误模式拒绝；Windows 发行包通过 PE32+ 头校验、ZIP 零软链/零泄露扫描与 `SHA256SUMS.txt` 严格校验，实机终端项见 [windows-acceptance-checklist.md](windows-acceptance-checklist.md)。

证据目录：`evals/report-evidence/s01-release-layout-20261113/`（记录 S01a1/a2 初始切片构建、红例与 smoke）。完整干净安装、浏览器自动化与脱离主程序 13/13 重跑验收见 `evals/report-evidence/phase4-clean-install-20261122/SUMMARY.md` 与 [install.md](install.md)。
