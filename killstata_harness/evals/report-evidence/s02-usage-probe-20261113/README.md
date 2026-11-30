# npm Codex 0.166.0 用量与身份头实测

2026-11-13。实际运行 `codex-cli 0.166.0`，使用独立 `.cache` 数据与 CODEX_HOME，复用真实 `CodexRpc`、`prepareCodexHome` 和适配器。链路为 Codex → 本机只转发代理 → 真实适配器 → 127.0.0.1 假 Chat 上游。6 次假请求，真实 Provider 0，未执行工具或数据研究，未修改实验预算。

只导出白名单身份和假 usage；不导出授权头、适配器令牌、请求消息、原提示词、原 RPC、工作区路径或原模型回复。metadata 仅保存 `turn_id` 值和字段名列表，其余值未保存。Codex 自身隔离运行状态留在 `.cache`，没有复制到 evidence。

## 身份实测

| 场景 | RPC thread | RPC turn | 入站 thread-id / metadata.turn_id |
|---|---|---|---|
| A 首轮完整 usage | `01a1d6c3-aad4-7df0-817d-0878d6226900` | `01a1d6c3-abbd-7322-8ae9-5a18333b3e08` | 两项精确相等 |
| A 第二轮缺 usage | 同 A | `01a1d6c3-ac46-72a1-a236-4f58de11a673` | 两项精确相等 |
| B 首轮部分 usage | `01a1d6c3-ab9e-79e1-8e77-71fa310d63a8` | `01a1d6c3-ac5d-77f0-9f81-94efa4657726` | 两项精确相等 |
| B 第二轮空 usage | 同 B | `01a1d6c3-ac9d-7c70-bb72-5ae0095cec91` | 两项精确相等 |
| A 显式 compact | 同 A | `01a1d6c3-acb7-7ab3-94e5-1ac18c76610b` | 两项精确相等；compact 有独立回合 |
| A 压缩后完整 usage | 同 A | `01a1d6c3-acce-7561-8b8d-a067d876d827` | 两项精确相等 |

本次六请求均存在 `thread-id` 与合法 JSON `x-codex-turn-metadata`，后者 `turn_id` 与实际 RPC 回合一致。可据此实现**经过认证并核验线程所属工作区后的归属**；不能接受任意本机请求自报身份，也不能在字段缺失时猜当前线程。本次只有顺序请求，未证明并发/重试的全部行为。

## 用量实测

模型窗口为996147，所有状态均 completed；共8条 `thread/tokenUsage/updated`。

| 场景与假上游报数 | 实际通知 |
|---|---|
| A1：input100/output7/total107/cache30/reasoning2 | total、last 都为相同完整计数 |
| A2：完全没有 usage | 新 A2 turnId 下，total 与 last 仍完整复用 A1 的107/100/30/7/2；不能视作新一轮107消耗 |
| B1：仅 `{prompt_tokens:17}` | total 与 last 均为 input17、total0、output/cache/reasoning0；缺失性已经丢失 |
| B2：usage=`{}` | total.input17 保留；last 全0；不能据此声明免费或已知0消耗 |
| compact：input80/output9/total89/cache20 | 同一 compact turn 依次出现 `(total.totalTokens,last.totalTokens)` = `(107,107)` → `(196,89)` → `(196,2085)`；最后 last 其余计数全0 |
| A3：input40/output3/total43/cache5 | total239/input220/output19/cache55；last43。239=107+89+43，没有把本地2085估计加进累计 |

由真实二进制实证：身份头可以准确归属这六个请求，但 Codex 的用量通知仍混合消费、旧快照与上下文重算。需要在转换补0之前保存 provider 字段存在性；不能单凭通知推断本轮实际用量或预算结算。

## 验证与边界

- `probe-result.json`：实际 RPC ID、入站身份投影、假上游 usage 和通知样本。SHA-256 `e1d8cff3c73c1706f6dd96b24dcc3c5992b50d5cd89b3724fab5fb719b67f9bc`。
- `checks.json`：11项离线精确检查；包括故意改错 turnId 会被拒绝，不只校 threadId。
- `probe.ts.txt` / `check.ts.txt`：实际执行脚本及独立结果检查器。探针自身只断言 thread 匹配，随后检查器与独立代理补验了六个 turnId 和具体 usage；没有为补断言重调模型。
- `probe-attempt1.log`：首轮直接通过；9个相关源文件与共享演示 manifest 前后零漂移。
- 独立代理 `recording_review` 只读检查链路与数据，再单独断言；三类误判为线程/回合混淆、缺失即0、压缩估计即消费，均以实测样本验证。

未验证：并发、多响应工具回合、429/重试、恢复重播、自动压缩、context-full 错误、其他平台/版本。context-full 改写累计仍只有参考源码证据，本实验不把它列为二进制已验。未读 `.env` 或用户凭据，未改生产代码/contract/共享素材，无真实 Provider 请求。
