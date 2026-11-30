# Launcher（本地发行安装器与启动器）

- 纯 Node（≥ 22）实现；`src/` 禁止使用 Bun 专有运行时 API，确保普通用户无需预装 Bun。
- 与 `scripts/release-manifest.ts` 共用纯 Node 清单解析；唯一打包依赖为 `fflate@0.8.2`（由 `scripts/build-launcher.ts` 内联进 `dist/`），本包本地 `node_modules/fflate` 指向 `../../../node_modules/.bun/fflate@0.8.2/node_modules/fflate`。
- 下载与解包严格校验 HTTPS、SHA-256、路径穿越与符号链接；`repair` 仅清理已确认退出的自有进程锁，绝不盲杀活进程；启动器不保存或打印启动令牌与 API 密钥。
- 当前 macOS arm64 已完成本地安装实测；Windows x64 已补齐跨平台路径/进程树/就绪文件/离线 Python 与测试模拟，待 Windows 实机终验；Linux/WSL2 不可按界面相同推断已支持（边界见 `docs/install.md`）。
