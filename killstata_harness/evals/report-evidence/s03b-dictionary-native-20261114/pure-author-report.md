# S03b4 定点字典工具与提案摘要候选

2026-11-14，仅四个目标：store追加list及精准test，新增data-dictionary-tool.ts与test。主树/共享contract/HTTP/Worker/UI未改；Root当前DTO只读复制并pin。旧四个store API生产字节不变，除type import外仅追加list函数；无新模型loop或依赖。

listDictionaryProposals(w,binding,limit=20)只读本binding全部已校验不可变proposal，按UUID字典顺序返回最多20个id/baseRevision/digest/changed columns/relationCount和hasMore，无正文，不冒称时间最新；坏记录有限错误，不变user状态。

工具导出dictionaryToolSpec（research_dictionary）/parseDictionaryToolRequest/projectDictionaryForModel及内部请求/投影type。schema沿既有plain object properties，无oneOf/anyOf。parser按read/propose分别严格白名单，拒source/workspace/thread/权限字段，read.columns/propose.changes<=20；proposal必须文件/读法SHA、baseRevision及当前dictionaryDigest，compact关系只传另一文件名/版本预期/1..3列映射，后片owned服务补权威binding。此处仅形状校验，不冒充实际当前性。

投影默认前10/显式<=20；保inputName/列名/版本身份完整，自由说明meaning/unit/observationUnit/timeBasis/note最多160 Unicode码点。输出引用inputSHA/readSpec/revision/dictionaryDigest/source，不回整份binding.columns/他表完整列名；关系恒historical_reference，说明未经当前双方核对不得作merge依据，未知仍未知、不授处理权限/科学认证。总JSON<=32KiB，超预算依次省关系和末尾列，coverage报告total/requested/included/omitted/requestedOmitted及预算省略，truncatedFields标原sourceIndex/字段。原snapshot不变。

原红6个新功能断言（缺tool模块/list）保original-red；首轮16/0/134断言（69ms）包含旧10兼容、工具5和list1。strict首仅test返回literal union过宽，补类型标注后exit0，生产代码未改，不重复runtime绿色。实际证明默认10/定点一列、160截断、20合法长名字总预算省略、单合法长列身份完整、他表未选列不泄漏、历史ref不升授权；23提案UUID升序/20限制/hasMore、无正文、伪source坏文件拒且active始终unknown。

三类对抗：
1. 工具借参数伪造authority：read额外source/workspace字段、错action字段、坏SHA/revision/嵌套source/枚举和映射不等长真实拒绝；shape检查不替代后片host真实actor/owned检查。
2. 截断或省略造成静默误认：160码点说明明确truncatedFields，完整长列名仍准确定位；大字段投影实际<=32768B且省略有计数，原source JSON逐字节不变。
3. 提案变确认或泄露全文：列表只摘要、source=model私有记录仍原样；坏来源拒，字典active未改；关系列出旧版本引用而非当前合并许可。

限制：本片不注册tool、不实现callback/取消/RPC归属检查，不验证Native/Provider/Web或owned来源。那些由Root后片串接并一次必要实际验收。本读取接口只读已校验的host snapshot，digest是原语义版本引用，不是投影本身或科学认证。

使用skills：test-driven-development、verification-before-completion；未调用MCP或再派subagent。
