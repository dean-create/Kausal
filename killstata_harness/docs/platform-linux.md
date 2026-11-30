# Linux 容器与沙箱验证（P1.1）

状态：未验收，暂不宣称 Linux 支持。2026-11-16 历史实测中默认容器的 bubblewrap 命名空间创建被拒；构建成功、容器启动或单个拒绝均不代表本页验收通过。当前支持矩阵见 [install.md](install.md)，OCI 固定资源探针见 `evals/report-evidence/s12-linux-resource-20261116/SUMMARY.md`。

## 运行环境与命令

- 用户安装的 Docker Desktop 4.99.0；Engine 29.9.3；Compose 5.7.0；Linux VM 内核 `7.0.14-linuxkit`、aarch64、10 CPU、约 7.75 GiB RAM。
- `deploy/Dockerfile.alpha`：Debian Bookworm、Node 24、Bun 1.3.14、uv 0.11.26；由 `codex.lock` 安装 npm Codex 0.166.0，Python/科学库由现有锁文件安装。
- 容器以非 root 的 `node` 用户运行，丢弃全部容器 capabilities，设置 no-new-privileges；Gateway 仍绑定容器内回环地址，没有发布宿主端口。
- 构建在已跟踪源码的干净导出加本切片部署文件中进行；只放合成 `.env`、缓存和数据哨兵验证排除规则。本机 `.env` 与用户原始数据不会交给 Docker 构建。引擎既有数值基线夹具仅在 Python 测试时只读挂载。

从 Harness 目录运行：

```sh
bun --no-env-file test ./deploy/platform-linux.test.ts
```

该测试按顺序构建镜像、运行沙箱探针、完整 Gateway/包 TS 测试、引擎 Python 测试，再运行 flow 与 delivery 浏览器套件。任何一步失败即停止后续步骤。镜像中安装真实 Chromium，浏览器没有安装成功时不得计为通过。

## 验收矩阵

| 项目 | 正对照与要求 | Linux 实际结果 |
|---|---|---|
| 构建内容保护 | 导出中存在三类合成哨兵，镜像中均不存在 | P1.1 历史运行于后续沙箱步前中止（`exit 1`，`error: sandbox`） |
| 沙箱外读取拒绝 | 普通进程能读已知内容，沙箱内 cat 失败且不返回内容 | 沙箱步失败（bubblewrap 命名空间被拒）；未重跑 |
| 原始输入改/删拒绝 | 输入在普通进程中可写，沙箱写入与删除均失败，原字节保持 | 同上（未完成沙箱验收） |
| 输出外写入拒绝 | 普通进程能写的外部目录，沙箱写入失败且无新文件 | 同上（未完成沙箱验收） |
| 网络拒绝 | 普通 fetch 可读本容器测试服务，沙箱 curl 与 Python urllib 均无法连接 | 同上（未完成沙箱验收） |
| 研究正例 | Python 科学库可导入，读取输入、写出文件且内容正确 | 同上（未完成沙箱验收） |
| apply_patch 正例 | 现有 gateway 回环测试中，真实 Codex 经假模型在输出目录写文件 | 同上（未完成沙箱验收） |
| 进程树/资源 | 真实 procps 后代 PID/RSS；现有熔断集成中的内存、CPU、清理和迟到隔离 | 同上（另见 `s12-linux-resource-20261116/SUMMARY.md` 固定资源探针） |
| TS 合并 | `bun test packages apps/gateway` | 未到达（沙箱步失败后中止） |
| Python 合并 | `bun run test:py`，既有测试夹具只读挂载 | 未到达（沙箱步失败后中止） |
| 浏览器 | flow、delivery 两套实际运行，检查 skip 和退出码 | 未到达（沙箱步失败后中止） |

## 固定 Codex 源码核对（仅静态）

参考提交为 `codex.lock` 的 `3026a8e54e0f48c4d8074cd700f35b0697abc329`；运行二进制仍是 npm 0.166.0，未修改或编译 Codex。

- `codex-rs/linux-sandbox/README.md` 和 `src/linux_run_main.rs`：默认使用 bubblewrap 构造文件系统和 namespace，再应用 no-new-privileges 与 seccomp；受限文件系统不能用旧 Landlock 路线替代。
- `src/bwrap.rs`：显式创建 user、PID、IPC namespace，禁网时创建 network namespace，最后丢弃 capabilities。要求 Linux 内核和容器运行策略允许这些 namespace 与 seccomp 操作；本次不凭源码推出一个统一的最低内核版本，以实际 VM 内核及探针为准。
- 默认容器 seccomp 或宿主 AppArmor/user-namespace 限制可能阻止 bubblewrap 启动。正例必须成功，不能把整个沙箱启动失败视为安全反例成立；若无法保留 Codex 内层沙箱，需用户决定 a.md 所列的独立容器退路，不能自动关闭它。
- Windows 源码提供 RestrictedToken（elevated/unelevated）和 MXC 选择。旧 `experimental_windows_sandbox`/`elevated_windows_sandbox` feature 标为 Removed，`windows_sandbox_service`/`prefer_mxc` 为 UnderDevelopment、默认 false。这里只记录参考源码状态，未验证 Windows 运行时。

## 证据与限制

2026-11-16 P1.1 历史运行日志保留在 `evals/report-evidence/p1.1-linux/red.log` 与 `initial-linux.log`（873.87s，`exit 1 / error: sandbox`）。注：`deploy/Dockerfile.alpha` 另有 P1 已知构图缺口（需补充复制 `packages/launcher/package.json`）。当前阶段 Linux 发行尚未验收，暂不宣称支持。

Docker VM 上的结果不能自动外推到其他发行版、云主机的 seccomp/AppArmor 配置或 Windows。本切片不验证真实研究数值之外的识别假设。
