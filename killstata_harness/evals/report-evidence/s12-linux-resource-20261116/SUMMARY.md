# S12 Linux 独立离线环境能力

Docker Desktop 本机 Unix context 使用已有的 Linux arm64 镜像 SHA `a8a291c4…3c58`，环境为 Engine 29.9.3。复用镜像只启动本次带独立标记的临时容器，无拉取、重建或 daemon 配置变更。旧 P1.1 首评与镜像留存。 [Docker 容器运行参数](https://docs.docker.com/reference/cli/docker/container/run/)

## 两条实测路径

- NamedProfile 对照。第一次宿主 bind 尝试没有创建出容器或 stdout，取消了确切自有 CLI，exit 143。无挂载容器内 Python 正例先通过。改走 STDIN 固定归档，首次缺 `config/model-catalog.template.json` 定位为测试归档漏项，补齐后固定 Native 初始化为 `0.166.0`。`repro` 真实命令返回 bubblewrap 创建命名空间被拒，exit 1，科学正例未执行，清理与零回环模型请求已确认。未提升权限，也未执行旧 P1.1 全套。
- 独立 OCI 探针。固定镜像 ID、只读 root、非 root、drop ALL/no-new-privileges、无宿主挂载、遮蔽 `/app`、有界 tmpfs，限制 1 CPU、768 MiB 和 16 PID。真实 NumPy/pandas 合成系数 `2.0`，根目录和被遮蔽的项目目录拒绝写入，`fork` 和 `spawn` 拒绝，单文件到 1 MiB 后下一字节 EFBIG。最终探针两容器分别 exit 0 和 137，OOM=false，`cleanup=true`，容器列表无本轮残留。[最终报告](16-oci-final.json)
- CPU 独立复核。同镜像和容器限制，可信父进程用 `wait4` 观察唯一直接子进程执行固定 C0。软信号见 `0.998560` 秒，退出信号 9，内核累计 `1.998668` CPU 秒。该证据与配置的 2 秒硬限一致。退出码 137 本身也可能来自其他 SIGKILL 来源。[本地原始记录](20-wait4.log) · [Docker 退出码说明](https://docs.docker.com/reference/cli/docker/container/ls/#filter-by-exit-signal)

## 对抗性复验

| 可能出错 | 实际结果 |
| --- | --- |
| 把沙箱启动失败当隔离有效 | 保留 bubblewrap 原始错误和 exit 1。独立 OCI 的同一公共科学正例返回 2.0，文件与进程负例另有实际结果。 |
| 隧道设备或错误终态被误作能力证据 | Linux namespace 实际列出默认隧道设备，改核 `IFF_UP` 和非回环标志，并做不发包的 IPv4、IPv6 路由查询。合成活动非回环设备和可路由 IPv6 真拒；OOM、缺软信号、普通退出、清理未知亦真拒。 |
| 清错容器、误签创建超时、脚本摘要与实际提交不一致 | 独审隔离替身原 3 项失败。改为沿 create 返回的确切 ID 和同一任务标签观察与清理，创建未知不签清理，脚本一次读字节并提交同份内容。三个原例复验通过。 |

主树 Bun 20 个用例、123 个断言，Python 13 项，限定 strict TypeScript 通过。独立控制流原 3 个失败、61 断言，修后同例 3 个通过、55 断言。固定 OCI CLI 仅发能力观察，`authority=none`。本片真实 Provider 与候选代码运行各 0，当前 macOS Native 硬 CPU 证据不变。下一步需绑定只含公开运行依赖的环境，执行确切冻存候选片段，再用独立检查回执连到 S12 准入。
