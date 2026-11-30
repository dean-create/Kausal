# Kausal 本地Web启动器（0.2.0-beta.1）

此包只在 Node（>= 22）上运行，也可交叉编译为独立原生启动器 `Kausal.exe`，不要求使用者预装 Bun、uv 或 Python。完整发行物随附 Bun、锁定 Codex、uv、Web 及计量引擎；Windows 离线发行包 `Kausal-win-x64.zip` 额外随附免安装 Windows x64 Python 3.12 与离线 `win_amd64` wheelhouse，可在无预装 Python、无外网环境下 100% 离线初始化运行环境。

```sh
kausal run --from <本地发行目录> --manifest-sha <可信清单摘要>
kausal run --archive <本地路径或HTTPS URL> --archive-sha <可信ZIP摘要> --manifest-sha <可信清单摘要>
kausal run
kausal --install
kausal rollback
kausal repair
```

（同时保留 `killstata-harness` 命令别名用于旧脚本兼容。）

## Windows 便携双击与安装模式

- **便携双击模式**：解压 `Kausal-win-x64.zip` 后，直接双击目录中的 `Kausal.exe`（不带 `--from` / `--archive` 参数且同目录存在 `release-manifest.json`），启动器会就地校验发行包、在 `%LOCALAPPDATA%\Kausal\runtime` 下解压随包 Python 3.12 并离线安装全部计量依赖，随后启动本机 Gateway 并通过系统默认浏览器打开工作台。
- **安装模式（`--install`）**：运行 `Kausal.exe --install` 可将当前发行包安装至 `%LOCALAPPDATA%\Kausal\versions\<sha>`、初始化独立运行环境并激活 `current.json`，同时在开始菜单与桌面创建 `Kausal.lnk` 快捷方式（传入 `--no-shortcut` 可跳过创建快捷方式）。
- **国内镜像自动回退**：当发行包未携带随包 Python / 离线 wheelhouse 或离线校验需联网补齐时，会优先尝试国内镜像（`npmmirror` Python 镜像与清华 TUNA PyPI `https://pypi.tuna.tsinghua.edu.cn/simple`），失败后自动回退至官方源，全程输出清晰中文进度提示。

## 默认目录与运行边界

- **macOS / Linux**：默认应用目录为 `~/.kausal-app`，研究数据目录为 `~/.kausal`（若新目录尚不存在且检测到旧版 `~/.killstata-harness-app` / `~/.killstata-harness`，将自动兼容回退读取）。
- **Windows**：默认应用目录为 `%LOCALAPPDATA%\Kausal`（兼容回退旧版 `%USERPROFILE%\.kausal-app` / `.killstata-harness-app`），研究数据目录为 `%USERPROFILE%\.kausal`（兼容回退 `.killstata-harness`），便携运行时目录位于 `%LOCALAPPDATA%\Kausal\runtime`。
- 可使用 `--install-dir`、`--data-dir` 覆盖默认目录；`--no-open` 只打印启动链接；`--port 0` 让系统选择空闲端口。设置页管理模型服务，启动器不保存启动 token，不代填或打印密钥。

先准备并检查独立环境，再启动回环 Gateway（POSIX 经专用 FD 3、Windows 经原子临时就绪文件握手），收到就绪通知后切换当前版本。Ctrl+C（及 Windows `SIGBREAK`）等待本次服务及自有进程组/进程树退出。已有运行实例会拒绝重复启动；中断后 `repair` 只清除确认已退出进程的自有锁，活进程或状态不明会拒绝，不盲杀进程。回退保留研究文件；旧研究执行语义还需按具体运行快照核对。

当前 macOS arm64 已完成本地安装实测；Windows x64 启动器路径、进程树、离线 Python/wheelhouse 与就绪协议已完成跨平台模拟与单元测试，待 Windows 实机终验；Linux / WSL2 未验证。完整边界与指引见仓库 `docs/install.md`。
