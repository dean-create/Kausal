# C1b trusted verification observer 有限独审

- 无新 finding；2个必要组合场景，Bun 2 pass / 0 fail / 38 assertions / exit0，不复作者8或Root30绿，停止扩审。主树未改。
- worker SHA `51b1706b9d357aea9ff7c7f80423b6303277eafa6ccbcd376196ab513da6ddbf`；正式3 pins运行前、后、交接时均匹配，FINAL-PINS.json beforeMatch/afterMatch/currentMatch=true。
- 命令：`bun --no-env-file test ./.cache/s12-observer-review-20261116/independent.test.ts`。Object.create 原 Worker 原型，ensure为空替身、RPC纯内存；未构造 Worker/Native、未读工作区或凭据。

1. bound重入与RPC替换：首 onBound 内发起第二验证，然后切至另一fake RPC。
   - listener先挂、onBound时0提交；旧run最终verification_changed，旧RPC0提交/0terminate，新RPC仅1提交，原repro/env/cap/timeout字段精确保持。
   - 两原生pid字段及rpcEpoch分别绑定各RPC；新旧UUID不等；旧RPC+新UUID、新RPC+旧UUID输出均忽略，终态后迟到也忽略。
   - context固定3/4键并冻结；observer将Buffer清零，原最终stdout仍为完整replacement🙂，不是共享汇总缓冲。
2. 同RPC并行隔离：首命令onBytes抛PRIVATE异常；另一命令先收到恰200000B，再收到1B触累计上限。
   - 首异常时仅terminate首UUID，另一命令仍有效；超cap时只新增另一UUID的terminate。两个terminate都用捕获原RPC与10000ms，不触替换RPC。
   - 两个ack后均未settle；只在各自原exec137终态到达后分别报verification_failed、verification_output_limit。首异常原文不出错，reason后与终态后不再交付；余job=0。

三种可能出错方式及证据：回调重入后还提交旧scope→场景1旧0提交；观察者改共享Buffer→新stdout原样；错误取消兄弟/把ack当清理→场景2逐UUID/逐原终态屏障。
只读源码核对：onNotification先按processId及原RPC筛选；stream类型/base64规范往返/capReached/累计cap均在onBytes之前；返回非undefined只同步拒绝，原生Promise只消纳拒绝，未知thenable不读取；旧六参无observer不读child。
证据：independent.test.ts、INDEPENDENT-1.log、OBSERVATIONS.json、PINS-before/after.json、FINAL-PINS.json。
0 Native/Provider/进程采样/信号/真实owner-key/科研，未赋ownership、PID权威或cleanup确证；RPC失效仍沿旧changed路径失败，不能把该失败当原进程已退出。
使用 skill：verification-before-completion；未调用 MCP 或新增 subagent。
