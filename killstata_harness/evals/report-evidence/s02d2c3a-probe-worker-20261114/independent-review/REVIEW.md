# d2c3a 私有 ProbeWorker 独立审查

结论：在本次冻结切片与离线假上游范围内，未发现有明确证据、实际影响且值得修复的问题；可由 Root 按 pin 精确应用。不是完整能力自检或真实 Provider 验收。

- 候选 pin `9f6f4c71244430a17fdf7b9149d689fed917895bdfbfab82504242817717619f`、patch `8805f469244ddf28a701dc750a35f5c6b78a1e470f9c2bfd7fb4fb74d4af780a`均独立核对一致。118 实际基线、121 候选与自有副本收尾均 0 漂移，8 目标无新路径冲突。
- AST：普通 workspaces 的所有旧声明未变；Worker 仅 8 个预期方法改变，版本合法性检查、init 后 exact 版本核和失败等 child 退出链保留。RuntimeIdentity 生产与 fixture 仅 DEV 集合增加真实 workspaces 来源；公共 contract/HTTP/SDK未改。
- 作者 normal home 6 字段快照逐字段原字节一致：rendered/config/catalog/hooks/skills/threadParams。源码普通分支与普通相关回归亦已核；本审查未重复生成该历史 before 快照。

## Fresh 验证

自有 HOME、空宿主环境、PATH 白名单，KILLSTATA_PYTHON 与 KILLSTATA_RUNTIME_DIR 同时指向现有 runtime。精确命令与退出码见 verification-result.json。

- 相关选择：77 pass / 0 fail / 762 assertions，11 文件，27.62s。
- 完整 Gateway settings/h4：14 pass / 0 fail / 58 assertions，2 文件，3.28s。
- strict TypeScript：exit 0。
- 自有独立反例：2 pass / 0 fail / 16 assertions。验证同 ID 普通附件与私有 probe 隔离、碰撞保字节；拒绝立即封住 ensure、等待关闭终态、晚到请求不覆盖首因或制造 pending。
- 成功日志无 unhandled 或合成 secret 命中，实际源码和候选未改。

首次副本复制排除了 apps/gateway/node_modules，致 settings/h4 和 types 缺 fflate，在模块加载阶段失败；保留 *-before-dependency-map.log 和 verification-result-before-dependency-map.json。仅在自有副本补回到现有依赖的 symlink 后重跑这两项通过，未修改生产或测试断言。

## 对抗性审查的三种失败方式

1. 私有 probe 借用普通工作区或附件：路径非法 ID、run/父 symlink/已有文件真拒与保字节测试通过；普通 list/exists 不登记 probe；同 ID 独立反例通过。作者 ordinary-paths 单行变异 diff 与日志已核，失败发生于预期 probes/workspaces 业务断言。
2. probe 恢复研究 tools/skills/hooks/约定或突破命名权限：fresh 真实 Codex + 127 假上游短回合实际工具包含 exec_command、不含两 Domain tools，且不调用 hooks/config 信任；双 research/repro 档案均可读合成 input、写自有 output，普通/控制目录读取及 input 写入真拒、原字节保留。作者 restore-domain-tools 单行变异在空工具业务断言真红。
3. 额外交互获得授权、制造 pending/研究副作用或 child 留存：六类有限注入结果分别 decline/空授权/动态工具 false/有限 RPC 拒绝，有限首因不抄正文；六类真实 child 的拒绝后实际退出与不可重开均 fresh 通过，研究 ledger/results/delivery 跳过测试通过。独立延迟关闭/晚到请求反例通过。作者 accept-command-approval 单行变异在 decline/accept 业务断言真红。

真实 child 证明本机 Codex 初始化与退出；交互触发是直接有限注入，不能称六种真实模型交互协议均已端到端触发。权限正负控仅当前 Mac；未用实际 key/Provider、token.md、私有 Excel；未安装依赖、未运行全大门禁、未启动下级 agent。Target factory、controller、HTTP、四探针接线不在此切片。

使用技能：requesting-code-review、verification-before-completion。审查 agent：private_probe_review。
