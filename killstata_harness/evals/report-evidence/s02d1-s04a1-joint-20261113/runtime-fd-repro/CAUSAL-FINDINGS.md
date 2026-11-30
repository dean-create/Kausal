# 无项目有界因果控制

原failure-1、两原脚本与pin全部保留。本补组只在自有.cache、每行fresh Bun worker运行，未调用项目/Codex/Provider；固定extra3子进程为Bun，Node仅驱动、桥或独立客户端。每个控制3次即停。

- 无child：纯open/close占位，FD10直接复用为listener10；3/3跨JS回合GC后新node:http及独立Node均200，lsof监听FD10。
- 旧child强引用：实际旧extra3 FD8直接复用为listener8。持有child/channel时WeakRef均alive，3/3新HTTP正常。置空并跨回合GC后3/3两个WeakRef均dead、两个FinalizationRegistry回调均已触发；pooled fetch仍200，新node:http与独立真实Node均ECONNREFUSED，lsof无监听FD。采样在显式cleanup之前，stopCalled=false/listening=true/closeEvents=0。
- Node桥：Bun父仅stdio012→Node持extra3→固定Bun child。3/3桥ready/close/exit正常，父child/stdout确认回收，新HTTP与独立Node仍200、lsof监听FD4。但Bun stdout未公开fd，记录null，没有强制直接复用，故不能作为‘同FD canary通过’。

由控制可将外部现象限定到旧Bun child/channel对象可回收的生命周期，排除了本组一般GC和纯占位自身（no-child数字10、held-child数字8，未声称是完全相同数字的对照）。仍未定位Bun native具体close/finalizer代码行，也未证明项目原失败发生相同物理链路；不据此独自改生产或业务断言。

对抗性核对：连接池可能掩盖listener失联，故使用fresh node:http、独立真实Node与lsof；强引用可能使GC控制失效，故核WeakRef与FinalizationRegistry；上一轮server可能污染本轮，故每行fresh worker并在cleanup之前记录。桥未命中直接复用明确保留为验证缺口，不补跑扩大次数。

白名单数据见causal-comparison.json；源、逐行结果和摘要哈希见causal-pin.json。旧原始结果的FINDINGS/comparison/export不改。
