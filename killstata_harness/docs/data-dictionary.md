# S03b 带来源的数据字典（Root实施规格）

2026-11-14。S03b1/2/3用户字典、HTTP与Web编辑已接，Root24/372、types/build0，作者浅深各20/20；证据evals/report-evidence/s03b-dictionary-integration-20261114。S03b4 Native读回/模型提案查看与接受也已接：Root32/440＋4/22/类型构建0，唯一Native3假上游请求与UI接受分层通过；原UI9/10的主题动画采样已同节点定位复核，不冒10/10重跑。核心功能已实现，真实效果实验仍未执行。目标是在Web解释变量、单位、观测单位、时间口径和跨表键含义，保留未知，不执行数据变更。

## 契约与边界

公共类型由Root维护packages/contract/src/data-dictionary.ts。binding精确绑定workspaceId/inputName/inputSHA256/readSpecHash/实际列名；由Gateway自己的ready画像提供，不接受模型或浏览器声明来补来源。统计事实沿原画像；语义原件不改。

用户字典与模型提案分开：当前用户快照revision=0时全未知，不写文件；用户保存后仅明确字段成为用户声明，null/空roles/unknown关系仍未知。模型提案单独不可变保存，不覆盖用户字典、不自动确认。没有全表confirmed或verified标记。资料导入/PDF为后片，不从猜测补来源；引用、文字和建议始终作为数据，不能进入system、权限或指令快照。

每列只含meaning/unit/observationUnit/timeBasis及roles；roles可多选entity_key/time/outcome/treatment/control/fixed_effect/cluster，空数组即未知。字段按实际列名精确匹配，禁止大小写/空白归一化偷换；部分更新未列字段保原，null显式撤回该语义为未知。

跨表关系记录other绑定、两边一至三列和same_observation_unit/different_observation_unit/unknown及note，不因同名、同值或抽样唯一就自动同实体；不授予合并/删样本权限，实际处理仍走S05确认与确定性检查。另一表版本变化使该关系不可作为当前依据，旧版本保留。

## 分片

1. 纯Gateway存储：新增data-dictionary.ts/test。readDictionary(w,binding)返回当前用户快照；updateDictionary(w,binding,expectedRevision,changes,relations?)单写者revision CAS＋不可变历史；proposeDictionary(w,binding,baseRevision,changes,relations?)只存model提案；readDictionaryProposal(w,binding,id)精确读取。头版本由完整已发布revision文件确定，先wx临时+link独占发布后才可见，避免单独head指针半提交；旧历史不覆盖。缺或空revision目录=全未知revision0，可从首写失败重试；非空历史的缺口/坏最新版本/错binding/hash/link/超限明确错误，不回退旧版本或补签。模块不删旧历史；外部删光全部历史不在防篡改保证内。digest是语义内容摘要而非批准凭证，同正文可同digest，不为此新增nonce/head。处理计划须引用binding+revision+digest，执行权限仍由S05/Core另行确认。
2. HTTP接线：沿现DataProfileManager只使用自有ready画像绑定、同步确认目标列与关系两表列。旧job或输入/读法变化409，未确认Excel沿原409，坏参数400，真实workspace已删除不重建。GET不启动模型；模型proposal入口由真实tool身份写source=model，用户HTTP保存由本机会话判user，body不能自填source。
3. Web：Canvas每文件卡增加语义编辑，保未知值；字段与关系提案明确标模型建议，用户只接受/编辑所选字段。已有确认与处理授权分开；不在上传后强弹多次确认。输入/读法代次变化丢弃旧请求，stale/conflict显示刷新动作，不覆盖用户编辑。
4. 研究读回：同一套字典按列/关系定点投影，source和revision绑定传回；不把项目规则、外部资料、字典文字拼成system。新Native动态tool只保存提案/读数据，不授执行权限；旧线程的内置tool兼容另记。

## 本片必要验证

存储一轮覆盖：默认未知；用户部分更新/显式未知；model提案不改active；revision冲突/错binding/未知列/超限/覆盖旧历史真正拒绝；输入换版本不借确认；两个同名实体默认未知，关系只有显式user或model各自来源。原件/旧版本字节不变。

接线/界面一轮覆盖：owned画像绑定、当前revision、错job/另一表变化/未确认Excel拒绝；编辑/接受所选建议后刷新保留；375px/键盘/当前浅深令牌，不重复无变化的整套回归。资料中的“忽略规则”只显示文本，不能改变权限或指令。（历史注记：2026-11-14 本切片未单跑真实模型对比；后续官方 DeepSeek 受管主链已于 Source-04 验收，见 `evals/report-evidence/deepseek-official-managed-20261122/SUMMARY.md`。）

只先实现明确核心，不新增数据库、第二套研究状态机、通用知识库/向量检索或全局规则加载。当前单Gateway写者；多进程同dataRoot不以此CAS宣称已解决。

## S03b2 HTTP接口（已接，相关正反已验）

GET `/api/workspaces/:id/files/inputs/:name/dictionary` 只允许可选jobId；同自有DataProfileManager取全列ready绑定（不refresh、不信客户端attrs）。pending返回202/字典response.status=pending；failed用有限code/message；ready200返回Root公共DataDictionaryResponse。不能用画像抽样的值唯一性替用户声明实体。

PUT同一路径只收 `{expectedBinding,expectedRevision,changes,relations?}`。expectedBinding是防迟到覆盖的预期版本，实际权威仍从owned ready画像取得；无jobId写入依赖，真实source/读法/列名有差异409。pending时409 dictionary_not_ready，不写字典。关系另一表也从owned画像解析当前binding和列，失配409、不自动借旧确认。source字段或其它body/query多余字段400；未确认Excel原409、删除workspace404并不重建，Host/Origin/session保持。

成功PUT只发dictionary.changed(inputName,revision,digest)，不能发files.changed或令画像重新计算；前端独立资源代次接收，保脏编辑且冲突不覆盖。公共消息无字典正文。此片不新增HTTP模型伪造用户入口；model提案/定点读回留第4片，通过真实tool身份写model，不能自填source=user。

## S03b4 模型定点读回与提案（已接，分层工程证据已验）

normal Web Worker通过可选host callback注册一个research_dictionary动态工具（read/propose）；CLI/自检未注入callback时保持原tool池，probe始终不注册。callback绑定真实workspace，request内不接受workspace/thread/source/权限自填。沿原dynamic tool返回协议，不新建研究状态机；捕获实际rpc/thread/turn，await后检查当前归属，旧worker/取消后的请求不得写新提案或向新rpc回旧结果。

read：inputName、可选columns（最多20），owned画像/字典给权威内容；字段按列定点返回，默认前10列、文字至多160字符/字段、整个JSON至多32KiB，报告包含/省略/截断；不回整张表或完整binding.columns。返回inputSHA256/readSpecHash、revision/dictionaryDigest和source，说明均为语义声明、不授数据处理权限。保存的关系只带版本引用，未经当前双方核对不得视为当前合并依据。

propose：inputName、expectedInputSHA256/expectedReadSpecHash、baseRevision/expectedDictionaryDigest、changes（最多20列），可选relations（另一inputName/expectedInputSHA256/expectedReadSpecHash、两边columns、meaning/note）。关系不要求模型回传整张他表列名，后端从其owned画像补完整binding，与显式用户PUT复用同一当前性检查/提交前stamp。再次owned核source/版本；固定source=model只写proposal，不改用户快照。成功只发dictionary.proposed元数据，不能发dictionary.changed/files.changed。失败有限错误；任何提案文字只是数据，不拼system或权限，不因词句“已确认”升为user。

用户端GET `/files/inputs/:name/dictionary/proposals` 返回Root的DataDictionaryProposalsResponse，最多20个摘要、hasMore；画像未ready则409，不自动复制旧源建议。GET `/dictionary/proposals/:uuid` 读当前owned binding下单个完整proposal（错误或非本版本404/409）；读取不运行模型。模型提案仍不可变，列表不伪造按时间最新。

Web提案资源与用户字典代次分开，收到建议不使脏编辑失效。按列/字段明确选择，将所选值放入本地草稿，只有用户原有“保存说明”PUT才成为用户声明；未选字段/空值/旧关系不自动接受。当前表/读取方式变更后旧建议不借确认，baseRevision旧标需核对。源码里的“忽略规则”等字符串只作为建议文本显示。

必要验证仅一轮：真实Codex→假上游read/propose回传与model source、active user始终不变；未注入/probe不暴露tool；错误source/版本/actor和迟到/取消不写不串rpc；用户选择一部分建议→保存→定点read只见明确用户值，其它仍未知。大字段定点读确有截断/省略，原字典不变。此片后仍须按完整a.md核S03b与相关处理链的未完项，真实模型效果批次未执行。
