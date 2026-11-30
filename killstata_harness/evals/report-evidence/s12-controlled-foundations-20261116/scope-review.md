# Trial Scope纯helper独审收口

源码trial-scope.ts SHA `f67720ad5ce40f6d5a33e2aa3e36162bed44b78368e567c0923729aea8fce4bb`，新test SHA `edccd752…60b6`；已先核Root CAS的两个main源。自有命令 `bun --no-env-file test ./.cache/s12-scope-review-20261116/independent.test.ts`，**2 pass/0 fail/40 assertions、exit0**。作者5例未复跑，范围内无新finding。

- **self排除过宽**：独立NUL域/canonical oracle与P/M相等；逐改其它product/control/other Trial及相似后缀4个pin都变SHA，仅精确一项被排。
- **嵌套或数组语义丢失**：数字样式key、nested数据参与独立编码；改nested值、反转cases/roles或删重复case都变SHA，未排序/去重任务。
- **非JSON数据执行或越界**：ignored-admin getter、proxy/revoked proxy、数组getter/稀疏/附加属性、深度/节点/字节、不可UTF8往返字符串/Infinity共11组真拒，TrialScopeError.code固定；getter0/trap0/函数期fileIO0。
- 两份不同batch/time/self-link的raw manifest具有同Scope但raw SHA不同；该结果不验证批准，未来仍须rawM+Trial双SHA绑定，helper未提供授权或readiness。

两个main pins前后及最终currentDrift=[]，见PINS-before/after、FINAL-PINS-VALIDATION.json；日志independent-initial.log，实际观察OBSERVATIONS.json。

仅纯对象调用，没有读取Source引用的实际文件、环境/owner/key/holdout或Factory状态。Python/Native/Provider/科学0，未改main，未接store/审批/控制链；该范围到此停止，资源C0等Root另给pins。

沿用skill：verification-before-completion。
