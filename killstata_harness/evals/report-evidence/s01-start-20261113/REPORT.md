# S01b3 已准备发行物的进程启动

范围：`packages/launcher/src/start.ts`、`process-group.ts`、`test/start.test.ts`。本切片没有实现激活、实例锁、CLI或浏览器打开；由主线程整合。未commit/push/publish，真实Provider请求为0。

## 接口与行为

- `startPreparedRelease(ready,{dataRoot,port?,signal?,onOutput?,onProcess?})` 使用随包Bun `--no-env-file`，显式传入独立data/runtime/Python路径；父Provider环境兼容继承，不读取或记录密钥。
- 返回`{origin,launchUrl,pid,exited,stop}`，正常退出值`{code,signal}`。只从FD3读取64KiB以内的单行就绪协议，严格校验schema/version/PID、127.0.0.1回环、端口和原样`/?token=`地址。人类启动横幅与含启动token的URL不重复转发到`onOutput`。
- `onProcess`同步通知`0→pid→null`。`null`只在根子进程close且整个自有POSIX组无非Z成员后发送；通知写入失败向外抛错，由上层保留锁。启动通知或输出观察者抛错，先终止和回收再返回错误。ready后的观察者错误经`exited`拒绝返回，内部预装拒绝处理避免无人立即await时产生未处理拒绝。
- 停止先SIGTERM，1.5秒后必要时SIGKILL，最多5秒确认；重复stop共享同一Promise。macOS纯僵尸组发信号会EPERM：只在受限PATH的ps确认无非Z成员时忽略，活组或无法确认仍失败。仍等待根child.close。

## 最终验证

- `bun --no-env-file test ./packages/launcher/test/start.test.ts`：**15 pass / 0 fail**，79项Bun外层断言，另有真实Node驱动内的`node:assert/strict`断言。完整记录：[19-start-node-green.log](19-start-node-green.log)。
- `bun --no-env-file run typecheck:release`：exit0，[20-typecheck-release-final.log](20-typecheck-release-final.log)。冻结源码hash及平台见[source-final.json](source-final.json)。
- 正例在真实Node消费端启动真实发行Gateway，完成未认证401、启动链接302后再次401、建立工作区及线程，观察到真实Codex worker；停止后Gateway/观察到的worker均无非Z成员。本地假上游计数为0。
- 使用中文和空格路径、`PATH=/usr/bin:/bin`。Python显式复用开发解释器；这不是全新Python准备、独立机器、Linux或Windows验收。真实安装与Web可见链路由主线程另验。

## 三类失败路径

1. **伪造或损坏就绪报文**：schema/PID/localhost/额外路径或参数、规范化`/extra/../`、多行、超64KiB均拒绝；格式反例精确要求`Invalid Gateway ready protocol`，不能以EPIPE或任意early-exit代替校验成功。根路径规范化漏检原红见[11-canonical-ready-url-red.log](11-canonical-ready-url-red.log)。
2. **取消、超时或拒绝终止的后代**：真正等待15秒超时，启动取消先清理，SIGTERM无效的根与同组后代最终SIGKILL后全部退出；端口占用时保原服务。0/init/负数/NaN/小数PID验证确实拒绝。
3. **回调或退出窗口故障**：启动前、获得PID后、退出通知三个阶段抛错及ready前/后输出回调错误，保留精确错误并确认PID/group退出；自然exit23的真实Node红例捕获macOS僵尸组EPERM，[07-node-natural-exit-red.log](07-node-natural-exit-red.log)，修后该项通过。运行锁的父SIGKILL/repair场景由独立集成审查验证。

## 保留的失败与宿主差异

- 初始API未实现7红：[01-start-api-red.log](01-start-api-red.log)；共享helper未实现红：[02-group-helper-red.log](02-group-helper-red.log)。
- 原输出回调未捕获红：[03-output-observer-red.log](03-output-observer-red.log)；进程通知未实现3红：[04-process-notifications-red.log](04-process-notifications-red.log)。
- 文件名含green不代表内容全绿：`05-observers-green.log`实际4/1，`08-start-final-green.log`实际12/2。`12-start-diagnostic-run.log`保留13/2及真实Gateway FD3写EPIPE诊断。不能用局部复跑通过结算这些失败。
- 不导入项目的[fd3-probe.mjs](fd3-probe.mjs)复现相同连续spawn：Bun1.3.14父进程11个ready写入中4次EPIPE、4个extra pipe未正常close，[16-fd3-probe-bun-final.json](16-fd3-probe-bun-final.json)；真实Node父进程11/11成功且全close，[17-fd3-probe-node-final.json](17-fd3-probe-node-final.json)。显式destroy并等close仍有3次EPIPE，[18-fd3-probe-bun-destroy.json](18-fd3-probe-bun-destroy.json)，没有向生产添加该无效规避。
- 最终启动测试统一由真实Node执行，Bun仅构建与断言；ready后输出通过父进程写marker确定顺序，避免依赖100ms定时。早期probe使用`process.release.name`误将Bun显示为node，保留的14/15文件不作宿主结论；最终16/17改用`process.versions.bun`识别。
- 自有probe曾因未闭extra管道保持Bun父进程存活，已定向终止并await会话结束；最终探针显式exit。定向ps检查无`start-api-`或probe自有子进程残留。

使用技能：`test-driven-development`、`systematic-debugging`、`verification-before-completion`。集成独审：`launcher_integration_review`（由主线程安排）。
