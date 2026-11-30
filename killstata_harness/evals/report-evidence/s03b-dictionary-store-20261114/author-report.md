# S03b1 数据字典纯存储候选

2026-11-14。仅新增data-dictionary.ts（164行）和同名测试，主树/公共contract/API/UI未改。复制并直接复用Root packages/contract/src/data-dictionary.ts类型，没有新公共DTO。不可变source/两目标及只读contract SHA、精确patch见candidate-targets.json；Harness cwd以-p0应用。

四API readDictionary/updateDictionary/proposeDictionary/readDictionaryProposal，w只要求root。真实workspace.json id与root basename UUID、本绑定workspaceId三者核对；绑定严格含inputName/inputSHA/readSpecHash/实际列名次序。存储在root/data-dictionaries/<binding域摘要>/revisions/<n>.json及proposals/<UUID>.json，文件0600；不读写input/outputs，不把参数当owned画像认证，当前性由后续Gateway检查。

缺失或空revisions返回全未知revision0/source=unconfirmed且不落盘；用户部分更新未列字段保原，null/空roles/unknown关系始终未知。用户保存不可变递增裸DTO，source写死user；model提案独立UUID/source=model，写入时baseRevision CAS，绝不改active。旧提案可按原baseRevision读取，不意味着当前有效或获用户接受。关系限同workspace不同input的1..3列对应，列名精确、不trim/casefold，不从同名/值相同推断同实体或授予处理权限。

revision由完整文件列表确定，无head：非空history必须从1连续且每份schema/binding/digest合法，坏旧/最新记录、缺口/非法文件、链接/超限都不回退。wx-temp/fsync/link独占发布，不覆盖旧版本；首次发布失败返回错误，空目录仍未知且重试能正常发布，后续失败保active旧字节。总列1000、每文本1024B、JSON1MiB、关系12、改动1000具名限额；默认未知快照也受总JSON限额，避免只限制写入文件。

验证：9缺模块断言原红；首轮9/0/83。默认1000长列名会返回超JSON限额的实际原红，最小补snapshot整体预算后最终10/0/89断言（见final-targeted-v2.log），strict exit0。另明确测试伪造proposal.source=user会拒绝且active不变；symlink备份放历史目录外，避免另一非法文件遮掩链接负控。首strict两个枚举union窄化错误仅补类型断言，不改变runtime检查，日志保留。没有完整TS/Python/Web或真实Provider。

冻结前依赖SHA检测捕到Root新增DataDictionaryResponse及其type-only DataProfileFailureCode import；原store DTO未改，仅同步最新两只读contract依赖并重做strict，未重复runtime绿色套件。原依赖hash与说明保留。

三类对抗：
1. 模型建议变用户确认：提案前后active/旧文件逐字节相同，source固定model，伪造来源拒绝；用户只保存选择的unit不会顺带接受meaning或关系，未知值不冒充确认。
2. 绑定或版本串线：陈旧CAS、不同inputSHA/readSpec/列序不借旧用户字典/提案，错workspace/真workspace缺失不建新store；非空历史缺口/坏hash/非法来源/链接拒绝、不回旧版。
3. 发布和输入失败：大小写/空格偷换列、未知角色/来源、超限/坏UTF8/NUL真实拒；首次link失败可恢复，后续失败不变active、无head/半提交，原始合成CSV始终同字节。

限制：单Gateway同步写者，不是跨进程锁；内容摘要只绑定语义，不是执行授权或一次性用户批准。外部删光全部历史后只能回全未知，不能宣称“从未存在历史”或防篡改；若随后重存完全相同正文/revision，确定性digest可相同。此边界已由Root确认，无新增nonce/head/marker，S05/Core处理授权另行负责。纯存储尚未证明HTTP owned绑定、Web编辑、模型定点读回或研究正确性。

使用skills：test-driven-development、verification-before-completion；未调用MCP或再派subagent。
