# S10 E2 独立审查

状态：有限独审已收口，无待修产品发现。三类负控已有通过证据，104 生产/原 preview pins 两次复核 0 漂移；Root 最终 10 项集成 pin 已实际核对，HTTP/DEV/worker diff 静态复核完成，没有重跑绿组。

## 边界

- 本目录是本审查唯一写入范围。主树、其他 cache、旧夹具、owner、key 只读。
- 不开 Native、Provider、Web，不新增研究 fit，不重跑作者绿色批次。
- 实际命令终态及本 app-server 退出是本片 close 的承诺；任意恶意 fork 全灭未验证。
- 内部 used sample 保持 unknown；同输入 matched 不等于新数据 oracle 资格，不生成 completed/D3。

## 已读真实链

1. 根 PLAN/PROGRESS 与 Harness AGENTS/PROGRESS，E2 SPEC。
2. `ledger.readApprovedManagedSpec` → 当前 user main_spec → `assertManagedApprovalCurrent` → 固定读法、输入、线程指令及当前 codeRef。
3. `candidate-code` → workspace_python 或启用的确切方法包 → E1 只读完整快照与私有 receipt；快照不执行也不授批准。
4. `data-changes` → 完整原始 preview blob 的严格 validator → 当前 inputs/code/python/source 复核；`managed-source` 仅选择当前/branch 私有 engine，不改签来源。
5. `startMethodCheckWorker` → 独占 probe → 原 `research/repro` 命名 profile；probe 不继承 engine/skills，只授予 Python read roots、probe inputs 读、repro 写、network false。
6. `runVerificationCommand` → 原 RPC/processId、有限输出、同步 current 检查、abort/原 process terminate；`closeProbeAndWait` → 封闭 probe 并等待其 app-server。
7. 当前旧 `runManagedExecution` 显式拒 codeRef；新 `CandidateRunService` 的候选草稿和最终差异已读，候选 close → 固定原值 → 新 reference、失败 unknown、experimental/未知样本边界符合 SPEC。
8. Python 两份候选已读：prepare 不 import 候选，原整数先 `_vector`；environment 只读固定 helper；run 只调用一次候选 ABI；reference 只收固定 request/frame，用原受信桥。

## 已核候选 pins

- Node service：`3b0f53073ca3fbe7dcee98aebd7624f1239f9ad12d4ea09b05c2bec163f4f98a`
- Python driver：`4df4b5e34d44b38a38020ee40f5807993b0e0d29e0d38ef97f4aa106fbcefbdc`
- Python input/reference：`e001536ff6f916dba7abd3a0485da82b850b03319bc03d256b07fe5eef92b496`

仅使用候选源码与 pins；未运行或借用作者绿色计数。Root 已同步工具说明/内置提示词，明确 codeRef 内部用行未知，不授正式或独立资格；该事实边界提醒不列 bug。

## 最多三类独立负控

1. 无批准、源变化或 untrusted 输出：新服务必须拒绝，不签实际样本/完成来源。
2. 取消、迟到 scope/RPC、close 失败：reference 调用数为 0，公共结果不发布，未知 exit 不补 0。
3. 同 N 错 CI：候选 raw 保留，比较 mismatch；reference stage 没有 candidate 代码，启动必须严格晚于 candidate close。

实际权限/Native/Web与模型0由 Root 按一次冻结验收。最终记录精确 pins、命令、失效方式和未验证项。

## 本次负控证据

- 首轮：`bun --no-env-file test ./.cache/s10-candidate-run-review-20261116/independent.test.ts`，自然 exit 1；2 pass / 1 timeout / 725 assertions，日志 `negative-first.log`。第 1/3 类通过，第 2 类为三个完整 FS 子例累计 65.5s 超过脚本总时限 60s。
- 原第 2 类三个私有终态均符合预期：cancelled 16.3s、source_changed 14.9s、cleanup_unconfirmed 19.9s，reference exit 全 null；不是生产 120s 超时，也无失败断言。
- 仅把第 2 类脚本总时限改为 120s；定向 `-t '2. Cancellation'`，exit 0；1 pass / 0 fail / 276 assertions / 51.2s，日志 `negative-timeout-target.log`。第 1/3 绿组未重跑；初始脚本另存 `independent-before-timeout.ts`。
- 三类共 7 个场景，全部通过记录保留；不是整套首次全绿。每次执行的唯一 Python 前缀探测尝试均被 execFileSync 毒丸拦截，没有实际研究 Python、Native、Provider 或 fit。
- `pins-before.json`、`pins-after-first.json`、`pins-after-target.json`：104 pins，0 漂移。两个 `observations-*.json` 保存各场景、顺序、比较与调用数。

## 三种失效方式及实际结果

1. 缺批准、确认后改代码、候选自报 passed/used_rows/known：真实批准链或严格结果 parser 拒绝，reference 0、无公共发布；自报字段原 raw 留 private，不签来源。
2. 自有 service close 取消、候选 close 时原 scope 失效、candidate close 抛错：正确固定错误、reference 0/exit null、无公共发布；cleanup 失败 sticky，不伪记退出或继续比较。
3. 同 N 错 CI：比较 mismatched，public raw SHA/bytes 等于候选原件；候选 stdout 中较好数值没有替换它。候选 close 严格早于新 reference 创建，reference 完整 stage 字节无候选 sentinel；明确 runId/mainResult 的 D3 检查仍因无 completed 为 unknown。

本组只是严格 Node 批准/preview/FS 与有限执行替身的编排检查；不证明真正 OS 权限、Native 生命周期或独立数学/新数据 oracle。内部用行仍 unknown、独立资格仍 unverified，不生成 completed/D3，也不声称恶意 fork 已全部清除。

## 最终集成静态复核

`integration-pins-verified.json` 固定 Root 的 10 项 SHA，实际源码全部匹配，0 漂移。HTTP 只按当前同 specId 的 codeRef 选择候选服务，服务仍重新走真实 user 批准；无 ref 保持原受管路径。可信准备回调经过原 Worker/current scope 的 `runVerificationCommand`，probe factory 继承 experiment denied roots；Gateway/main 关闭链聚合并等待候选 service 的自有任务。DEV 只增加本片 service/比较器/driver/input，Worker 和内置提示词明确 unknown/experimental，不授正式来源。此处仅静态复核，不代替 Root 实际 Native/Web 验收。

使用 skills：verification-before-completion、systematic-debugging。未改主树、其他 cache、旧夹具、owner 或 key。
