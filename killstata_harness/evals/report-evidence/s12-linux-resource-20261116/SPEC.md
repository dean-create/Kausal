# S12 Linux 开发离线执行边界

原 Native NamedProfile 保留。另验证一个只用于 S12 开发评测的独立 Linux 容器。只接受本机 Unix Docker endpoint、明确的本地镜像 ID、两个固定探针。探针不执行候选，不读取真实工作区数据，不拉取镜像或改 Docker 设置。原 P1.1 镜像只读复用，新容器结算后仅清理自己的 ID。

容器固定无外网、非 root、read-only、drop ALL/no-new-privileges、独立 IPC/进程边界、1 CPU/768MiB/16 PID，受限 tmpfs。遮蔽旧镜像 `/app`，不挂载宿主目录。解释器白名单环境，先核 NonRoot/`NoNewPrivs`/CapEff/cgroup，无治理源字节、Provider 和宿主项目。固定脚本验证 NumPy/pandas 正对照、写入目录和文件单体限制、进程限制，再由另一独占容器实际见到可信 `armed`/`soft` + SIGKILL 终态与 OOM=false。两次都确认清理，不能用响应自述或 timeout 写成通过。

输出能力证据 `authority: none`。本片不给已完成的候选文本路径加新依赖，也不把 Docker 模式变成产品普通研究的回退模式。后续只在独立能力成立后，接冻结候选片段、独立检查者及离线回执封存。
