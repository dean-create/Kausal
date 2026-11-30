# S02b/S02c 用量与活动时间规格

> **2026-11-22 现状对齐**：S02b/S02c 后端用量快照与计时投影已接入主树；前端主对话底栏现已按用户要求移除 `<Usage />` 展示（保留后端快照、Gateway 诊断导出与开发画廊预览）。先交付后端可恢复的版本化投影，再按需决定 Web 端呈现。权限/回合事实仍由Codex与Gateway现有pending/active决定；这里不建立第二个执行状态机，也不承担S02c实验预算结算。

## 已观测边界

锁定npm Codex0.166.0的首轮6个本机fake请求已实测：普通/第二回合/另一线程/显式compact/压缩后，thread-id和x-codex-turn-metadata.turn_id均与RPC身份相同。缺usage的新回合仍报告上一轮107；partial prompt17被投影为output0/total0；compact把last从89再改为本地估计2085。证据s02-usage-probe-20261113/，真Provider0；首轮未覆盖的协议场景由下述后续测试补验。

后续固定0.166+Adapter.observe实测新增3项/48断言：并发线程、429重试、自动compact及rpc重启resume，身份与turn/started精确相等；压缩额外请求也被观察，重试requestId独立，失败终态unknown，resume不重放旧请求。见packages/model-adapter/test/codex-usage-identity.test.ts与s02-provider-usage-20261113/identity-first.log；真实Provider仍0。它补足这几个协议场景，不代表其他版本/平台或真实模型能力。

因此Codex通知只作为codexContext观察值，不能把last叫本轮消耗或用total差值结算。S02c已接转换前raw请求观察器与持久journal，合法终态才填provider_reported，缺字段不补0。普通用户统计和已有单回合限额不使用开发实验 owner；fresh/legacy/覆盖缺口及完整度边界见[原始事实规格](provider-usage.md)。

## Contract（主维护）

ThreadUsageSnapshot v1：schema/version、threadId、revision、updatedAt、availability；codexContext保存原通知turnId、total/last各input/output/total/cachedInput与contextWindow。每字段number|null，负数/字符串/溢出不接受。消费另列turn/cumulative/source/complete，无完整raw证据时保持unknown/null。

timing保存turnId、running/waiting/ended/unknown、startedAt/phaseSince、activeMs/waitingMs/observedAt。活动时长包括模型等待、工具与网络重试，排除等待用户决定的时间，不叫CPU时间。

- 新thread.usage.snapshot事件；保留旧thread.usage兼容旧录像，增加turnId为可选。
- /state返回同一usage快照数组；Health可选turnLimits v1返回当前limits()，不暴露密钥或实验额度。
- Web按thread/revision替换，不能本地累加token。刷新/多标签读后端；resync清除旧投影并用请求代次拒旧HTTP响应，防旧状态覆盖新SSE。

## 实施顺序与错误路径

1. S02b1纯snapshot/persistence：工作区根usage/、模型不可写；每线程原子写、revision跨重启单调。新源缺字段为null，重复不新增消费；旧回合晚到的context不覆盖当前回合。损坏/未知版本保留原文件，显示unavailable/unknown，不把坏历史或outcomes数字补成已知。统计写失败不阻止普通研究，但必须明确不可用，不能悄悄报0。
2. S02b2 Gateway计时与投影：复用TurnMonitor同一时钟，在等待开始/结束、读快照和回合结束推进，补最后不足两秒片段；pending按同线程集合非空的并集计时，重叠不重复算。进程重启期间不假算活动时间，恢复未结束记录标unknown。生命周期事件只用权威thread/turn身份，不猜active。
3. Web：本轮/累计实际消费以及输入/输出/缓存明细取自后端raw投影，未知时直说；上下文另标“非实际消费”，活动/等待/限额来源后端。缺缓存不能拿Codex补出的0替代；演示只读/API0边界保留。

主要测试：纯函数缺失/partial/负数/字符串/溢出/重复/乱序/坏文件/写失败；假时钟等待重叠/回答/撤销/停止/退出/不足两秒尾段；真实0.166+fake usage/无usage/partial/compact；刷新、多标签、SSE与/state竞态、重启/resync。错误输入要确实拒绝，未知不能变0。

改动范围：主维护packages/contract、worker/circuit/http；usage.ts及其测试可独立作者；Web api/store/Thread与usage测试可独立作者。不改研究设定/样本、模型凭据、provider选择或普通回合授权；真实批次仍须D7。
