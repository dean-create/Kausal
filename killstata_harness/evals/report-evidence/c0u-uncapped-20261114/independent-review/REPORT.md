# c0u 独立离线审查

结论：未发现本片新增、具有明确实害且值得修复的问题。四目标符合当前 c0u SDD；可交 Root 按既定权限串行应用。本报告不应用真实树，也不代表真实 Provider 或完整阶段验收。

## 范围与身份

- 原候选：`../c0u-uncapped-20261114/harness`；审查副本：本目录 `harness/`。
- 仅生产 `evals/runner/budget.ts`、`experiment.ts` 与两新增 uncapped 测试属于候选差异。四目标 pin 全部匹配；重构出的 unified diff 与 `candidate.patch` 逐字相等。
- patch SHA256：`4add9d74e3169ffa0b7ac4b3629e5b9c60d46174a33f1ac2d7777d23cecaa58e`。
- 预算 after：`38714871a5a5d86d8110933fca062601006f75718fb602951114f9afd321fa73`；factory after：`43d94b59032464fc4e20e877d2d1a68c3359bbfc99af7bdc41761a70216c55fa`。
- 作者候选 1267 文件、审查副本同 1267 文件前后均 0 漂移。真实树对作者 1265 旧基线首次有 11、最终有 19 项并行 Web UI/视觉资产漂移，相关预算/factory/Adapter/CLI 调用链 0 漂移。没有覆盖或评论别窗 UI；不能将整个旧真实基线称当前 0 漂移。详 `pin-check.json`、`source-after-check.json`。
- 先读根 AGENTS/PLAN/PROGRESS、Harness AGENTS、a.md 第 8 节新授权与 budget 文档末尾 c0u SDD。仅自有 cache 写入；未读 token.md、真实 owner、凭据，未运行真实 Codex CLI、Provider 或 `runner.test.ts`。

## 实际验证

- 指定 8 文件相关测试仅运行一次：**89 pass / 0 fail / 688 assertions**。原正数模式、null 新模式、CLI 纯拒绝路径、Adapter accounting/request-guard/raw usage 均在内。见 `related-result.json`、`logs/related.log`。
- 独立反例：**3 pass / 0 fail / 26 assertions**。见 `harness/evals/runner/independent-uncapped.test.ts`、`independent-result.json`、`logs/independent.log`。
- strict 最终 **exit 0**，包含预算/factory/旧新测试/独立测试、run-one/all 源码及 Adapter 相关测试；没有执行 runner.test。见 `types-result.json`、`logs/types.log`。
- 所有运行均白名单环境、不继承宿主 env、自有 HOME/TMPDIR，Bun `--no-env-file`；上游只用 127.0.0.1 假服务。完整命令、cwd、环境、退出码和时间保存在 result 文件。
- 作者四个变异只读核精确替换与完整失败日志，未重跑：撤请求次数/逐次 revalidate 各导致预期 409 实际 200；撤范围/版本校验各导致预期 throw 实际不抛。是业务断言真红，非启动或编译失败。

## 三类失效方式及验证

1. **旧账被无总额模式误读或重写。** 独立手工编写固定时间戳 v1 owner/grant/reserve/known 行，打开、重复 known 结算保持原字节；新追加仍全部 version 1。expected null 与混入 v2 行均精确报 CORRUPT_LEDGER 并保原字节。作者测试另覆盖 null/v2 与坏 limit/未知版本、pending 重开。
2. **取消总额后计数舍入或有限批次门禁消失。** 独立在 null 与 MAX_SAFE 有限 mode 下把已知累计精确结算到 MAX_SAFE_INTEGER，重复式终态幂等；下一预留分别报 RANGE_EXCEEDED / LIMIT_EXCEEDED 且不追加，重开仍精确。作者真实假上游两批各两次、累计 24M 后对应第三请求 409，上游总数恰为 4；output/输入上限实际拒绝。范围/count 变异已真红。
3. **unknown 洗账、丢弃仍在途 known 或新 Adapter 绕过停排。** 独立让两个真实假 fetch 同时在途：第一请求无终态 usage 后账为 unknown 且保留 40；第二合法 known 仍结算出 known 14、未知预留 20。随后新 Adapter 返回 409，上游计数保持 2；重开仍 blocked，换 experiment/新 grant 均 HALTED。作者另以缺 usage/402、审批/源码/case/过期逐次变更验证上游 0 新增。

## 源码边界

只有显式 null 代表 uncapped，v2 记录与显式 expectedLimit 对应；数值 v1 保留，不迁移或重置。null 仅去掉总额度比较；BigInt 检查数字表示范围，unknown/conflict/写失败锁、同步 reserve→持久化→fetch、幂等及 pending 重开保预留仍在。snapshot 的 null 总额与 blocked 状态分开。

factory 仍先看 blocked、逐请求 revalidate、模型/端点/字节/输出/次数/批准/source/case 约束；estimatedTokens 仍正安全整数。PLAN_LIMIT 为 null，但 owner ID/控制目录/官方 endpoint 默认、原 AdapterAccounting/raw usage、CLI 不允许 owner/limit 覆写及 readKey 前校验均保持。无新增凭据来源、自动 token.md 加载、HTTP/Web 公共契约或任意端点授权。

## 审查自身失败与限制

- 第一次预检因并行 Web 漂移在复制/测试前主动停。第二次预检对已被别窗移走的 runClock.ts 直接 read_bytes 导致 FileNotFoundError，随后的缺 checks.py 也发生在测试启动前；修正为仅允许无关 Web 缺失并记录，未改产品源码。
- strict 首轮 TS2307 无法解析 fflate。核实作者副本已有 Gateway node_modules 链接，而审查复制仅补顶层/Web 链接；真实 fflate 位于 Gateway 本地依赖。只补该既有只读链接后 strict 通过，初次失败与原因保留 `before-gateway-deps/`。不是候选产品失败，未安装依赖或修补源码。
- 不外推真实鉴权、真实用量/端点能力、研究科学正确性、全项目门禁、平台兼容或完整 S12。真实树串行应用及应用后相关门禁由 Root 负责。
- 使用 skills：`requesting-code-review`、`verification-before-completion`、`systematic-debugging`。静态交叉核 subagent：`/root/uncapped_budget_review/static_contract`（只读，无新增实害）；未使用 MCP。
