# C3 可信审批factory与runner入口

首轮范围与SHA保留于`source-pin.json`的owned十文件；独审修复后的当前十三文件见`post-review-source-pin.json`。dependencies只供主任务检查C2/C4漂移。本切片没有改server/stream/accounting/worker/http，没有创建真实10M owner或真实批准，没有读取真实Provider凭据、没有真实模型请求。

## 可信边界与API

- 固定真实owner ID `harness-local-web-2026-11-13`，limit10M；控制目录为`homedir()/.killstata-harness/eval-control/<ID>`，位于题目、结果、候选和frozen源码外。这里只计算常量，未创建或访问真实owner。不存在owner就拒绝，不自动初始化。无需repo gitignore变化。
- `createPlanExperimentFactory()`是实际入口绑定；普通CLI不接受owner、limit、model、endpoint或reps覆盖。`createExperimentFactory(policy)`仅供可信本地caller和隔离测试，不能当成模型/HTTP授权接口。
- `sourcePins()`只读捕获标准源：Gateway/Hook/Codex客户端/Adapter/contract/引擎src与python/锁与包元数据/config/skills/runner/scorer。只跳过实际Python缓存、pyc和.DS_Store；未知control/generated树不静默漏pin。真实只读捕获112文件成功，未访问owner；首轮错写requirements.txt的失败保留，更正为实际requirements.lock。
- `verify(manifest,approval)`只读核验；`prepare(...)`先核验，再open/registerBatch/close，返回已批准manifest供parent排程。
- `openRun(...,{caseId,rep,role})`保持同一owner lifetime锁，返回accounting/upstream/runSpec/controlDirectory/snapshot/close/start。每个manifest+case+rep+role通过控制目录内wx+fsync run claim限制，不能悄悄重新启动。
- `run.start({readKey,start})`再次核验批准、源码、题目和owner，才调用key getter及start回调；参数为`{accounting,model,baseURL,apiKey}`，key仅回调/内存，不写process.env或文件。每个后续`accounting.reserve`也复核批准时效、精确manifest/approvalRef、源码、case与选择范围，且在owner.reserve/真实fetch前拒绝。已在途请求的settle继续记实际用量，不因过期退款。factory不import/start Gateway。

proposal固定version、provider=deepseek、角色、模型/endpoint、调用/字节/output cap/预留、估计与停止条件；sourcePins须精确匹配，scorer版本/hash也须绑定。每case完整目录的普通文件集合须等于manifest.files，包括reference与其他答案/治理文件；数据、case.json、prompt均按同一已核Buffer使用。

approval必须在固定control/approvals内，绑定原manifest字节SHA、approvalRef与有效期。approvalRef只引用operator已取得的人确认，不是密码学人身份；测试模拟approval不授权真实实验。真实init/approval仍待后续具体批次确认与operator操作。

## 入口行为

真实批次命令（目前没有已获准的真实文件）：

~~~sh
bun --no-env-file evals/runner/run-all.ts --manifest evals/proposals/<reviewed>.json --approval <fixed-control>/approvals/<ref>.json --out <new-results>
~~~

parent先prepare并close，每个run-one child带`--no-env-file`顺序打开同一owner；case/reps/role只来自批准清单。blocked、未知、子进程/评分失败立即停排，不重试或切Provider。汇总消费来自owner的raw结算，不从Codex上下文抄total。

run-one上传已核Buffer，只按批准的完整主规格卡/逐问题预设回答应答；缺预设或不匹配就中断，原“无mainSpec一律确认”和默认“你决定”已移除。审批命令仍拒绝。run-all在scorer执行前再次verify source/case/reference/approval；变化时保留原产物但不评分。这里是执行前复核，不宣称可认证恶意宿主同时篡改全部状态。

六个旧real-image/real-deepseek/real-tool-turn、Web real、real-model-check、record-session入口明确抛LEGACY_REAL_DISABLED，旧代码只保留历史；没有静默继续直连。实际getter/fetch探针证明无授权时0key读取/0fetch。相同探针验证run-one/run-all无manifest也0/0；未来真实Web批次须另接受控入口。

`--offline-fixture`是显式测试入口：policy/source/control/manifest/approval都限当前可信repo.cache，synthetic owner且limit<=10000；只接受无userinfo/query/hash的HTTP127.0.0.1端点。key为固定synthetic字面值，扫描器也用固定字面值，不读取环境模型key。它不声称阻止恶意本机人另写转发代理，也不是实际批次授权。实验Adapter拒redirect由主C2验证。

代码无法阻止使用者不用flag时Bun先行加载.env；可信启动命令、测试和所有runner child参数均显式`--no-env-file`。

## 验证与首败

- `red-factory.log`：0/8；首绿8/0。`red-cli.log`：3/1→CLI4/0；首次CLI正例fixture缺文件的失败保留。
- `red-legacy.log`：旧入口读取KEY getter的真实红；三个新入口0key/0fetch绿。
- `red-source-cache.log`：Python字节缓存错误计入source pin；修后只捕获源文件。
- `red-reference-pin.log`：漏reference仍准入的红；现完整文件集合与答案字节变化均拒绝。
- `runner-expanded.log`：此前25/0/102断言；`final-with-scoring.log`：29/0/114断言；最终同源见`frozen-targeted.log`。
- 实际Gateway/Codex+本机fake：成功105；权限拒绝后两请求210；timeout/HTTP错误unknown保预留200；无已批准主规格只有1请求即停止；run-all两个child累计105→210；unknown后不启动第二rep且上游仅1请求。
- host在模型回调期间修改reference，生产run-all评分前拒绝、scorer未启动；仅在.cache隔离副本撤掉verify才会误评分，生产源码无变异。
- strict类型检查见`frozen-types.log`（原legacy不可达代码的never类型收窄失败保留于types-final.log；guard运行时仍恒抛，改void注解保留历史代码可检查）。

## 独审追加红绿

`usage_lifecycle_review`没有把首轮29/0当成完整结论，实际发现两类缺口。原5测试源码保留于`independent-*.test.ts.txt`；作者复跑`red-independent-c3.log`为0/5：额外三个入口先读key；合法start后过期/改源码，第二请求仍200、上游2、knownSpent28。

最小修后`green-independent-c3.log`为5/0：三个额外入口0key/0fetch；过期与源码变化后第二请求409、上游1、key getter仍1、knownSpent14。正式factory测试增加这两个实际Adapter反例和“先reserve后过期，既有终态仍记known120”的正例。末轮结果见`post-review-targeted.log`，13文件strict检查见`post-review-types.log`，新freeze见`post-review-source-pin.json`。

原5例重放命令（全部独有.cache，不是真实批次）：

~~~sh
env -i PATH="$PATH" bun --no-env-file test ./.cache/experiment-factory-review-20261113/legacy-gate.test.ts ./.cache/experiment-factory-review-20261113/request-revalidation.test.ts
~~~

命令：

~~~sh
bun --no-env-file test ./evals/runner/runner.test.ts ./evals/runner/experiment-cli.test.ts ./evals/runner/experiment.test.ts
node_modules/.bin/tsc --target ES2022 --module ESNext --moduleResolution Bundler --strict --noEmit --skipLibCheck --types node,bun-types --lib ES2022,DOM,DOM.Iterable,DOM.AsyncIterable evals/runner/experiment*.ts evals/runner/run-one.ts evals/runner/run-all.ts evals/runner/runner.test.ts packages/model-adapter/test/real-image.ts packages/model-adapter/test/real-deepseek.ts packages/model-adapter/test/real-tool-turn.ts
~~~

三类对抗：批准/过期/源与答案漂移逐请求拒绝；范围/次数/同owner累计与unknown停排；八个入口无授权0key/0fetch、隔离撤销评分保护会误评分。保留旧四个runner业务断言；旧home探针改为自有.cache新目录，避免测试删除用户home文件。

独审由`usage_lifecycle_review`执行，未结论前不称全C关闭。未验证真实operator批准批次、真实模型、跨平台、全部开发脚本清单与完整公共门禁；主C4后续变更不能沿用本次旧依赖pin验收。

技能：test-driven-development、systematic-debugging、verification-before-completion。
