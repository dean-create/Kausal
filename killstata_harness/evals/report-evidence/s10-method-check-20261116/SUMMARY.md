# S10 C1：显式包内自检、私有记录与资格失效

本片已真实接入 Web；完整 S10 和完整 Goal 仍未完成。自检通过仅代表绑定包内脚本正常结束，independent 固定 unverified；未自动启用或授研究权限。

## 实现与边界

用户选择确切版本后点击“运行包内自检”；Gateway 在独占 purpose=probe/repro 进程先观察环境、再执行固定驱动。只接受kind=self_check，不接受command/env/宿主路径/原数据/阈值/passed。模型仍只有search/read/materialize。

解释器与依赖METADATA/RECORD、checker有限文件由Node实读绑定；私有记录最后原子登记，包不能自己提供资格。GET/模型只读投影passed/failed/stale/unavailable，不启动Python；包新hash或所绑定依赖/checker变化不继承通过。证据没有覆盖全部依赖源文件，更不认证研究识别。

Gateway memo每workspace服务；关闭封入口、取消并等待自有任务；main等待清理后才按成功/失败退出。HTTP/Web展示固定错误，不公开stdout、stderr或环境路径。

## 验证（按各自pin，非整套绿）

- 初次主树组合59 pass / 890 assertions；独审随后发现两P2，不能用该旧pin结算。
- 修后受影响主树28 pass / 500 assertions；Gateway最终strict0，Web strict/build0。
- DEV新增4路径：原4 fail保留，修后4 pass / 16 assertions。Python主树14 pass / 38 subtests；原Node浮点数字lexeme互操作保持。
- 独审首轮3/46；两个原精确P2修后2/4闭合，见[独审](../../../.cache/s10-method-check-review-20261116/SUMMARY.md)。没有重复无变化整套。
- 相关旧A/B测试28 pass / 1 fail：最后stale case的首次save期望201实际400；同现象在前片已有。保留related.log，诊断Store-spy九项9/472绿但不证明已修。只改断言附响应体，未盲改产品；定位按优先级停止，额外复现0次，仍未定位。

## 实际 Native / Web

Web真实点击在未启用的包上发起唯一自检，依次执行environment/self_check两条固定Python命令，均用原repro命名权限；历史与目录显示包内自检通过、尚未独立核验、工作区未启用。整页刷新保持，同一checkId没有重执行。

同一合成脚本实际尝试读原研究input、改只读包文件、连接自有回环监听，三者都因权限拒绝而被脚本断言接受；网络连接计数0，原canary与包字节不变。仅此合成均值断言，不是包外oracle或科研验收。

Ego60的375px浅色/深色已看图：page375、card340、内部338，无页面横溢；截图显式prefers-reduced-motion=reduce。当前稳定图替代本片视觉缺口，不掩盖前片默认动画初图/viewport重挂超时记录。HTTP200/401/403/400/405实测，public readback无私有路径、stdout或canary。

实际Web阶段Native49903/49917 exit0，Bun session47220 exit0；Ego60 finish keep[]，SSE/所有自有监听关闭。181源pin全程前后0漂移，最终PID均消失。

## 活动命令取消实际链

另一个有限本机批次：仅在Python真实stdout报告PID52745、已进入sleep后取消HTTP请求。原命名command/exec/terminate实际针对相同processId；75ms内记录cancelled/exitCode=null且PythonPID消失，Native52743 exit0。检查是在强制Gateway收尾前已终态，未把进程exit0误记脚本成功。无模型/Provider请求；cancel-RESULT.json保留完整事实。

## 三类对抗与修复

1. 伪造passed/字段/输出：闭字段和真实退出校验拒绝；stdout不解析为资格，缺oracle仍unverified。
2. source树在检查中新增文件：独审原红后复核原version完整白名单树，登记前后拒绝并留unavailable；原成功不被覆盖。
3. 构造期清理失败、取消及迟到scope：Aggregate原异常保留并携cleanup固定码，service.close必须拒绝；原例闭合，真实HTTP取消也实际终止子进程。

## 后续

S10 C2下一优先c16经典同方差AR-F反演包外validator与新数据复用（不能仅用OLS示例替代c16留出实验）。仍需独立资格/治理版本与依赖失效、决定的来源化引用/重新确认/忘记、分享预览/主动导出、真实模型对照与阶段完整Gate。当前发行白名单尚未收录新checker，随最终发行补齐；本片不宣称已验证当前安装包。完整Goal及早期未验项不缩范围；本片真实Provider0，未写真实owner或读取token.md。
