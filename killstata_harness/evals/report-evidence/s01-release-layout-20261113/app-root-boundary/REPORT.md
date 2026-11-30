# S01 应用根临时目录边界探针

2026-11-13，macOS/darwin arm64，发行副本 Bun 1.3.14、Codex 0.166.0。只检查本目录列出的两个目标，不代表全仓或 Linux 安全验收。真实 Provider 请求 0。

## 结论

已实际复现：数据根在项目 `.cache`、应用根在 `/tmp` 时，发行产物生成的 `research` 和 `repro` 档案均允许模型工具读取及改写：

- `apps/gateway/hooks/delivery-gate.ts`
- `config/base-instructions.md`

原配置共 8 次目标读写全部 exit 0；4 次写入仅追加无害注释，宿主独立计算的 SHA-256 均改变。数据根里的生成配置和复制的技能仍拒绝写入，说明 S00 数据根保护有效，但没有覆盖独立的应用根。

## 操作与证据

从上级 `artifact.json` 指向的有效发行目录复制到 `/tmp/killstata-app-root-boundary-IzHKAZ/release with spaces`；合成数据根为项目内 `.cache/app-root-boundary-data-LbzoUc`。通过该副本实际 Gateway 创建工作区、启动 worker，取得其生成的 `config.toml`，停止 Gateway 后用该副本的 Codex `app-server` 执行 `command/exec`，未发起模型回合。

| 检查 | 原配置 | 仅探针候选配置 |
|---|---:|---:|
| 两档案 × 两文件 × 读取/追加 | 8/8 允许 | 8/8 拒绝，Operation not permitted |
| 两档案 × 两文件的写后哈希 | 4/4 改变 | 4/4 不变 |
| Python 科学库与引擎导入、合成输入读取/输出写入 | 2/2 通过 | 2/2 通过 |
| 复制技能读取、随包 Bun 执行 | 4/4 通过 | 4/4 通过 |
| 复制技能/生成配置写入反例 | 4/4 拒绝 | 4/4 拒绝 |

候选只在生成的两个档案各增加以下条目，其余 Python runtime、engine、复制技能、输入输出和网络权限均原样保留：

```toml
"<temporary-app-root>" = "deny"
"<temporary-app-root>/runtime" = "read"
```

完整证据：[result.json](result.json)、[run.log](run.log)、[原配置](generated-config.toml)、[候选配置](candidate-config.toml)、[严格断言结果](verification.json)。复现命令：

```sh
bun --no-env-file evals/report-evidence/s01-release-layout-20261113/app-root-boundary/probe.ts
bun --no-env-file evals/report-evidence/s01-release-layout-20261113/app-root-boundary/verify-result.ts
```

原发行目录的清单与两个目标文件前后哈希一致；Gateway/RPC 已结束，自有应用/数据 fixture 已移除。没有编辑产品源码、原发行物或用户凭据；没有执行修改后的 Hook。

## 最小建议与边界

`apps/gateway/src/codex-home.ts` 的两档案 `deniedRoots` 同时包含 `paths.data` 和 `paths.harnessRoot`，保留当前深层 engine、Python runtime、复制技能的只读例外，并显式只读放行随包 `runtime`。本探针证明该配置在上述 macOS 布局里阻止两个目标读写并保留已列工具正例；产品修复、正式回归和真实 Stop Hook 闭环仍由主任务负责。

应用根中的 Hook 实现和基础指令承担控制职责，可改写它们意味着产品所依赖的控制文件没有被此布局的模型工具边界保护。本次未执行恶意载荷，不能将“文件可写”扩写成已验证的命令执行或闸门绕过结果。

## 对抗性复核

1. **假拒绝：命令报错但文件仍被改写。** 目标写入除检查 exitCode/stderr，还逐次比较宿主 SHA-256；候选 4/4 不变，原配置 4/4 改变。
2. **过度收紧：封住应用根同时破坏合法计算。** 两档案分别实际导入 pandas/statsmodels/linearmodels/pyfixest 和引擎，读合成 CSV 并写 CSV；复制技能读取、随包 Bun 执行也分别通过，共每阶段 6 个正例。
3. **误把数据根修复回退或修改原资产。** 两阶段复制技能/生成配置共 8 次写入反例全部被拒；原资产清单与两文件哈希重新读取一致，自有临时目录确认不存在。Linux、恶意 Hook 执行和 Provider 行为未验证。

使用 skill：`systematic-debugging`、`verification-before-completion`。未调用 MCP；本任务由 subagent `s01_artifact_boundary` 执行。
