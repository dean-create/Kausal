# S09 A2 Native读取与空分支持久化闭合

2026-11-15。Root最终产品HTTP已验证创建→空历史→本机假回复→非空历史→重启同ID读取；Web、批准沿用、缓存、比较仍未实现。本片不是真实模型能力或科研数值验收。

## 根因与被否决的候选

- 原Worker `1c2912a9…`默认创建paginated线程。Root第一次真实创建201/origin200后立即full read500：`list_turns is not supported yet`；该失败及重启200保在`.cache/s09-native-20261115/`。
- 固定0.166官方本地schema声明分页，并不证明安装二进制支持该后台实现。第一次0模型直接探针先metadata再turns/list，得“首条消息前尚未物化”；据此形成25c分页候选，合成6/78、作者相关26/292、独审3/25通过。
- **25c未修实际阻断**：Root完整HTTP第二次仍是full read unsupported→metadata200→turns/list unsupported，未发本机假请求。原件`.cache/s09-native-history-accept-20261115/`，Native4341 exit0，远程/本机模型0、源与原件不变。旧候选/测试/审查全部保留，未把绿mock当真验收。
- probe02控制metadata.path等待与full read：默认paginated路径等5秒未出现，full read自身触发持久化后报unsupported，随后turns/list也unsupported；显式legacy的full read给精确includeTurns before-first错误。由当前二进制实证区分读取副作用与自然时序。源码只解释，不冒称与二进制同pin。

## 最终最小修改

- Worker `daf0655e5db1e48220aa6031d700c25cd97fb1639036759275fab8b3472d71a5`：相对原1c，仅thread/start增加`historyMode: legacy`，保原research/on-request权限、路径、指令、工具；全文读取保持原参数/字段。
- 约20行共用helper只对**同threadID的精确includeTurns首条消息前未物化**错误读取metadata，并要求同ID/空turns；unsupported/错ID/非空或损坏metadata仍拒绝。每次await检查原RPC与事实scope，没有伪造历史、resume、切旧线程mode或授批准。
- 取消25c推测分页实现，新旧候选分别留档。已有paginated热线程的unsupported仍明确错误，本片不迁移/重写旧Native历史；不能声称兼容所有旧线程模式。
- HTTP branch工厂接真实分支名称，经现有`renameThread/thread/name/set`让Core合法持久化空线程；每次await后检查原signal，取消后不为rename重开进程。controller只向工厂多传真实名称，创建仍不开始研究/估计或继承父批准。

## 实际验证

1. 作者revision03原1c基线1pass/4fail→新5+原20相关一次**25pass/279断言**、strict0；源与旧证据保`.cache/s09-native-history-20261115/revision-03/`。
2. Root名称传递先红（undefined）再绿1/20；最终主树Worker新5+controller7+HTTP3：**15pass/178断言/0fail**、限定strict exit0，`.cache/s09-native-history-final-20261115/{main-gate.log,strict.log}`。S09 source8/284与DEV4/16未因无相关变化重复运行。
3. [revision03独审](../../../.cache/s09-history-review-20261115/revision03/REVIEW.md)：原例红0/1，当前3/43通过；旧原文CRLF/完整工具output与exitCode不变，unsupported与错ID拒绝，RPC/active turn/cancel变化实拒，新RPC0，source SHA稳定。
4. **空线程无用户回合持久化**：probe03只用legacy start→真实name/set→热full read→关闭→第二Native冷full read，同ID/name/mode/空turns均保持；1start/1name/2reads、0model。Native7754/7806及后代均消失，假监听实际ECONNREFUSED；原件`.cache/s09-native-history-20261115/probe03/`。
5. **最终真实产品HTTP链**，`.cache/s09-native-history-final-20261115/RESULT.json`：basis200→create201→origin200→空read200→POST一个合成用户回合202→非空read200→关闭Native→同ID冷read200。原始user/assistant items、turn身份/状态/失败信息/顺序均核对，完整turn对象规范比较也相同（warmColdRawEqual=true）。

最终child workspace `12e56dce-b1a3-446f-acb1-17198abbd6dc`、thread `01a1e149-9134-7873-9159-f3a84cf39745`；原N48/result SHA仍`3fd7608b…d8866b`。父与原夹具所有已有文件、当时源码pins不变；templateEquivalent=false来自测试私有定位重建，不伪作沿用批准。Native10709/10777均exit0，Gateway/上游本机监听已关闭。

仅**1个本机假模型请求、0真实Provider请求、0研究Python/fit**；假usage100+10=110仅用于协议，不是计费消耗，不计入真实owner。解释器base_prefix配置探测另计1。GLM已知18318/旧4unknown及预留4016384不变，未读token.md或真实Excel。

## 三类对抗风险

- 错误吞空/丢原历史：精确状态+同ID+空metadata才可空；unsupported/foreign/近似错误及非空metadata均实际拒；真实非空与重启历史完整匹配。
- 取消后串RPC或旧决定被采用：各full/metadata成功与错误边界换RPC/active/cancel均state_changed；新线程权限/工具未变化，creationGrantsExecution仍false。
- 伪持久化或证据被重写：空线程独立冷读与最终真实非空冷读均由Core返回同ID；两个失败方案与原日志保留，原文件与源码逐SHA核对。未覆盖旧paginated热线程迁移、Native挂起启动的真实取消、Web可见行为或模型研究能力。

技能：test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。subagent：s09_native_history、s09_history_review。此前A2来源/创建独审见上一索引。未用MCP或浏览器。
