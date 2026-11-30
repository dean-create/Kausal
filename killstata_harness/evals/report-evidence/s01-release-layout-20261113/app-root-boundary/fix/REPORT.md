# S01 应用与运行时可信根最小修复

2026-11-13；macOS arm64，Bun 1.3.14、Codex 0.166.0；真实 Provider 0。产品范围仅 `apps/gateway/src/codex-home.ts` 与新 `packages/codex-client/test/tmp-app-boundary.test.ts`，未编辑其他任务的 release 四文件或原发行物。

## 改动及原因

两档案统一拒绝数据根、应用根和实际 `runtimeDir()`，用 `Set` 去重根列表。保留现有 Python 子根、engine 和复制技能的只读权限；随包运行时只读例外精确到 `runtime/bun` 文件，避免运行时控制 metadata 获得整目录读取权限，也避免 `runtimeDir()==app/runtime` 时同路径 deny/read 导致 TOML 重复键。

没有变更公共 API、Hook 协议、Provider 或 Codex；S00 的 data-root deny 没有撤销。

## 实际红绿

新回归每次从当前源码 `buildRelease` 到自有 `.cache`，复制到 `/tmp` 后先验证清单，再通过搬移后的真实 Gateway 生成配置、搬移后的 Codex `command/exec` 执行。额外的 RPC bundle 与合成 runtime 文件仅属于测试 fixture，不是发行白名单。

| 阶段 | 结果 | 证据 |
|---|---|---|
| 原应用根配置 | 6 pass / 6 fail，控制文件可读写、随包 runtime 可写 | [red-pinned.log](red-pinned.log) |
| 独立临时 runtime 根保护前 | 14 pass / 4 fail，ready/doctor 合成控制文件可读写 | [runtime-red.log](runtime-red.log) |
| runtime 与 app/runtime 重合，目录 read 例外仍在 | 18 pass / 1 fail，`Cannot redefine key` | [overlap-red.log](overlap-red.log) |
| 最终相关定向六文件 | 57 pass / 0 fail，其中新回归 19 项全部通过 | [related-overlap.log](related-overlap.log) |
| runtime 修复阶段隔离删除 app-root deny | 14 pass / 4 fail，4 次目标写后 hash 改变，另一个根保护不变 | [app 变异](isolated-app-root-mutation-summary.json) |
| runtime 修复阶段隔离删除 runtime-root deny | 14 pass / 4 fail，4 次控制文件写后 hash 改变，另一个根保护不变 | [runtime 变异](isolated-runtime-root-mutation-summary.json) |
| 最终源码副本将 Bun 文件 read 扩回 runtime 目录 | 18 pass / 1 fail，重现重复键 | [Bun 例外变异](isolated-bun-exception-mutation-summary.json) |

最终实际工具调用 44 次：12 个正例、32 个拒绝反例；两档案应用文件、独立 runtime 控制文件和重叠 runtime 控制文件共 12 组写后哈希均未变。正例包含原实际 runtime 的 pandas/statsmodels/linearmodels/pyfixest 与引擎导入、CSV 输入输出、技能读取、随包 Bun；独立和重叠 runtime 布局另用显式 `/usr/bin/python3` 证明标准库输入输出。

[最终严格汇总](verification.json)、[最终逐命令结果](final-overlap-green/commands.json)、[最终源 pin](final-overlap-green/source-pins.json)。最终源 hash：

- `codex-home.ts`: `9a3f313b5d7db06fb9f60e1e6dc24ff2376e0d7ae071d45974bdb46c2047fd28`
- `tmp-app-boundary.test.ts`: `b3fa8bc56f9ab3381841e6a2fe6323a426eb2ac4e91eb7a8800e7172d93622c4`

## 对抗性复核与边界

1. **临时目录的隐式写权限重新覆盖应用/运行时边界，或漏掉某个档案。** 两档案各检查实际读取、实际追加、宿主文件 hash；隔离撤销两类 deny 分别使对应 4 项回归失败。
2. **收紧可信根破坏合法计算，或重叠根使配置不能启动。** 原 runtime 科学库与引擎正例保留；独立和重叠 runtime 布局的系统 Python、随包 Bun 正例通过，metadata 拒读写。重叠配置先实际重复键红，再通过精确文件例外转绿，并在隔离源码副本撤销重现。
3. **回退已有 data-root 保护、污染原资产或留下进程。** 原 tmp-data 17 项纳入 57 项相关回归；新 fixture 的技能/配置写入反例仍拒绝。原发行物清单与两个初始目标 hash 重新读取一致，自有源码/应用/数据 fixture 已清，限定前缀的进程查询无残留。

当前仅验证上述 macOS 布局；Linux、真实 Provider、其他不合理路径重叠未验证。完整 S01 发行/安装和同源全量冻结由主任务继续；本报告不把本地权限验证等同于科学研究验收。

## 保留但不计入验收的尝试

- `mutation.log` / `mutation-summary.json`：曾短暂在共享源码撤销 app deny；已在 finally 恢复，before/restored/current 中间版 hash 一致。此操作不符合 a.md T2，已明确排除；原 runner 现已立即拒绝执行，后续均使用隔离副本。
- `isolated-config-mutation-setup-failure.log`：隔离源码复制漏静态 NOTICE；补同一资产后重跑。
- `isolated-config-mutation-path-setup-failure.log`：变异准备使用 `/tmp` 别名而实际 app-root 键是 `/private/tmp`；按实际配置路径修正。两次均为准备失败，不当作权限反例。

使用 skill：`systematic-debugging`、`test-driven-development`、`verification-before-completion`。无 MCP；由 subagent `s01_artifact_boundary` 执行。
