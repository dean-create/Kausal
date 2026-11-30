# S03a 公共契约、Web传输与文件代次独立审查

2026-11-14。结论：本次已审范围未发现剩余明确实害、值得阻断的问题。API/store/contract生产代码可沿后续Gateway/Web接线继续；这不是画像组件、真实HTTP或浏览器完成验收。

## 范围和固定来源

审查仅相对Root提供的store-before.ts/api-before.ts，保留其中他窗/前轮已有改动，不用整份Git diff归责。固定13个源码/类型/测试/锁文件到本自有source，另加2个独立测试文件；补测试类型后，只同步data-profile-api.test.ts一个新SHA。源清单见evidence/source-before-v2.json/source-after-v2.json，固定副本与主树末核均0漂移。主树、作者副本、公共contract均未由本审查写入。

生产改动是新DataProfile类型及type export、api.dataProfile编码/信号、store文件请求计数和fresh getter。纯类型模块未引入运行授权；新DTO里没有凭据、执行确认或来源认证提升字段。Python实际header/column/key/time/readDiagnostics及section六组字段与公共类型逐项静态吻合，见contract-python-shape.json；这是字段匹配，不是运行校验或来源认证。

## Fresh 验证与纠正

- 固定生产副本下Root 7测试＋独立3测试，共10通过/28断言，0失败，0.196秒：tests.log/tests-command.json。
- 生产API/store/新contract strict TypeScript exit0：production-types.log/production-types-command.json。
- 额外把所有新增tests列入strict时，初版发现两个测试类型错误：pending fixture不完整且字面量被推宽；无参fetch mock直接强转缺Bun preconnect。这不是产品运行缺陷。Root仅补完整DataProfileResponse fixture和安全中间cast，生产文件SHA不变；初types.log exit2保留。
- 仅同步该测试新版本后，受影响API 3测试/14断言重新通过；包含全部新增测试的strict exit0：api-v2.log/types-with-tests-v2.log。其余生产和7个已执行场景字节未变，没有重复整个绿色套件。精确命令/cwd/有限env/退出码均已落盘。

## 三类独立对抗

1. **初载或同工作区旧回包压过新读法。** 额外延迟api.state（初次api.files已返回旧数据），在openWorkspace整体尚未完成时刷新为confirmed.csv，随后释放旧state，当前列表仍confirmed.csv；不只重复Root的files延迟夹具。隔离撤掉initial filesGeneration合并判断后，独立目标真实AssertionError（old.csv替换confirmed.csv），精确恢复原SHA后目标通过。对应mutation diff/log与恢复记录齐。
2. **React下一次渲染之前或演示往返复活旧画像。** 不执行排队RAF，实际旧profile Promise回调在refreshFiles开始之后立即运行；调用isCurrentFilesGeneration拒绝旧捕获代次，没有提交旧profile。进入demo时getter拒绝，退出并重开相同workspace后新代次大于旧值，旧回包仍不能成为当前；Root A→B→A和files.changed同步失效原场景同组通过。这只验证getter/传输基础，实际组件仍必须在await后使用它。
3. **202、复杂列名或取消/只读错误改变请求归属。** api.dataProfile保留202 pending JSON，逗号/加号/空格/斜杠/中文列名分别编码为重复column参数，jobId与section精确保留。独立AbortSignal已触发mock fetch的实际abort拒绝，AbortError未被吞；409 code/status保留。只读demo在fetch前拒绝、计数0。整个测试没有真实HTTP、模型请求或Codex调用。

## 缺口

Gateway对参数/输出/源和读法绑定的确定性校验、完整画像运行、组件正确调用fresh getter、真实可见状态、键盘/375px/浅深axe均待对应后续切片。本审查不使用不存在的实现推断通过，也不将TypeScript类型或owned_reader标记说成来源可信。未发现密钥注入或新增权限路径；普通API/身份边界的最终端到端证据仍须后端与UI实际接入后取得。

仅自有cache和受控Bun子进程，显式HOME/TMP/PATH，不继承宿主环境；无浏览器、Codex CLI、Provider、token.md、真实owner、私有Excel、安装或额外subagent。使用skills：requesting-code-review、verification-before-completion；审查subagent：s03a_web_transport_review。记忆仅复用区分静态假设和已复现实害的边界，当前结论均来自本次源码/运行。
