# S04a3b 独立审查

结论：当前纯函数候选未发现有证据且值得修复的实害，可由root按固定pin精确应用4目标，再执行实际树公开门禁。未修改候选、真实源码、旧首评或真实数据；本审查只写本review目录。

候选pin SHA256：9344987e56e70bd18bc45d342ae477767cf3c742905589b30c512f7a89866727。
Patch SHA256：5bd2532a82be6f0272415c1bc05aaea59f4847f5b6e3ce4b7a886947c19b6c37。
完整4源码pin、命令、domain实际00字节和28基线0漂移：review-result.json。26候选src文件集精确，23非目标源字节不变，旧6函数正文逐字不变（_frame仅空输入opt-in），research/__init__ AST核仅导出。

## 鲜活验证

- baseline-old.log：原旧32 passed/276subtests。
- candidate-related.log：45 passed/357subtests；无warning/skip。
- independent-oracle.log：4 passed；手工literal canonical UTF8/typed行bytes、struct.pack u64与独立hashlib构造read/namespace/ordered/set，覆盖NUL、signed64两端、Unicode、显式组件顺序。
- baseline-new-red.log：最终新test放回旧API75 failed/1 passed，均为新API缺失路径；候选原raw-red.log历史67 failed/1 passed保留，差异来自随后新增结构/空表等测试，不是75个旧产品缺陷。

## 三种失败方式及验证

1. namespace或编码边界遗漏：独立手工bytes oracle过；mutant-no-namespace.log故意从header移除namespace后，namespace唯一变化被错误当相同，独立反例确定失败。
2. ordered/set语义混淆：原候选重排行只变ordered；mutant-sort-ordered.log故意对ordered排序后反转前后ordered相同，独立反例确定失败。复合重复行的负例真正抛EngineError，未去重。
3. 错输入被coerce或attrs/同N冒充认证：原测试357子例加独立负例真正拒重复源坐标/bool/0/越界/set/dict、坏Unicode/非有限/超64KiB、缺列/重复声明/重复tuple；输入frame/attrs不变，输出无managed/verified/matched。make轻导入与无API文件IO原测试实际通过。

仅评纯声明hash/身份API，不证明来源完整真实、值未变或研究正确；不评价未接的reader/三库/save_result。无key/私有Excel/网络Provider/安装/commit/spawn。技能：verification-before-completion。MCP：无。Subagent：无（本任务由row_identity_review执行）。
