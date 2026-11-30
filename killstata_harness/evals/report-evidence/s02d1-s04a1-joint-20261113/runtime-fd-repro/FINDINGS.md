# 无项目FD/HTTP有限探针

宿主：Bun1.3.14与真实Node26.5.0。脚本只使用Node内置模块和Bun.serve/FileSink；没有项目、Codex、Provider或真实凭据调用。额外fd3子进程的目标固定为Bun，另有Node子进程正控；诊断也会生成不带额外fd3的独立Node客户端和lsof子进程。

## 观测

- 首轮21场景：84个额外fd3样本、24个FileSink样本，均未出现HTTP故障；该轮未直接命中旧fd3号的新listener，且每轮Connection:close不能检验跨轮长驻池。
- 有限补组：强制旧fd3号10复用为新listener10。Bun父12例中11例新连接失败（node:http为5/6，Bun.serve为6/6）。真实Node父同样使用Bun子进程并直接复用的6例均正常。
- 失败前fetch与新node:http均200；GC步骤后，已有池fetch仍200，而新node:http和独立真实Node客户端均ECONNREFUSED。采样在任何测试清理前，stopCalled=false；node:http.listening仍true、closeEvents=0。Bun.serve没有可用的stopped公共布尔值，本探针没有将null当false。
- FileSink第二次end返回number，强制writer FD4→listener4的12例均未产生HTTP故障。此为限定条件负结果，不能证明所有writer生命周期安全。
- 保长驻池且不人为命中旧FD号的12例也正常。本次旧S01的fd3写EPIPE没有复现。

## 因果边界

已确定一个不依赖项目代码的Bun listener新连失联正例，Node宿主对照正常。它不是‘Bun旧EPIPE等于当前根因’：当前项目同file失败的物理listener消失仍需项目侧诊断闭合。

补组只保留child记录纯值，代码在GC前将channel/child载体与writer引用置空；但未记录WeakRef，也未明确跨JS回合后再收集，故不能宣称确认某个指定对象已被collect。尚不能锁定fd3、旧server、普通子进程stdio或占低位FD操作中哪一类finalizer关闭了复用FD；没有无child同FD占位对照。原失败脚本不再修改，不继续扩大轮数，等待根代理决定是否需要这两个归因控制。

不能仅凭本探针修改生产重试/timeout、预算逻辑、业务断言或测试宿主。项目侧尚无故障时的Node/lsof闭环证据。

## 文件

comparison.json是白名单摘要；完整原始白名单结果与两脚本见failure-1/pin.json。未保存HTTP头/正文、环境值、系统文本或凭据。当前与原始脚本均保持可复验pin，不复制任何项目运行时。
