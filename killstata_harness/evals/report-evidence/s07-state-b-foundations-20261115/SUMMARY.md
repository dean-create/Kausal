# S07 B：精确回答与既存画像基础

2026-11-15。该片已接主树的Worker/原交互回复、画像服务与UI提交；ResearchState collector尚未消费这两类新来源，S07 B整体与压缩/重启组合仍未完成。

## 改动

- 新回答保存完整received与独立dispatch，含原问题/card、原Native questions（含options:null等原字段）、原answers和已观察的RPC/turn/item/call来源。缺来源null；本地write不冒充Native ack。先保存received再处理原finish/respond；原ledger追加格式保留。固定原RPC；已观察actual turn的legacy卡取消后也拒绝确认，不沿用原例外。
- 逐题ID、类型、Unicode与大小校验；UI提交不trim。HTTP在JSON解析前流式限64KiB、fatal UTF8，超限413/坏编码400，完整合法长文本不裁剪。
- 可信compute成功后写私有profile原bytes回执；只读API跨manager读取，0get/计算/写账。缺旧回执unknown，篡改拒绝，输入/读取方式/计算器过期拒绝。当前字典保原revision，不回填历史run。新增内部readDictionaryWithSource复用原binding路径规则，供下一片collector固定revision来源集合。
- DEV身份新增四个实际运行源；缺文件或捕获后改写即失效。
- 新workspace的base/compact提示词指导summary→原引用分页读回，长回答保定位而非无界复制；旧workspace不可变snapshot保持。同步澄清普通下载包与完整复现包；此提示效果尚未真实模型验收。

## 接入时主树验证（以本片pin为准）

| 范围 | 本次实际结果 |
| --- | --- |
| body reader | 原3fail→3pass/12断言；边界65536B成功，65537B流拒并取消，坏UTF8/JSON拒 |
| 真实HTTP route，reply替身/无Native | 原超限200→1pass/5断言，413/400且reply0；合法原文200且完整相等 |
| 新旧profile+dictionary三文件 | 32pass/0fail/326断言，包括新增纯读与calculator await修复，未运行Python |
| 新答案/受影响原approval/研究事实Worker/UI真实submit handler | 38pass/0fail/341断言；UI用TS AST提取执行原handler，不冒充浏览器 |
| 四个DEV来源缺失/改写 | 原4fail→4pass/24断言，52filtered；仅合成CLI |
| limited strict / Web tsc+Vite build | 均退出0；不代表历史全Gate已绿 |

Root原始日志在`.cache/s07-state-b-main-20261115/`。HTTP测试首轮括号语法错误单列保留，随后正确行为原红再改生产；DEV原红进程已加载旧模块，Root在其剩余方法结束前启动了新源码green进程，两份独立进程最终原红4fail/绿4pass；无重复通过结果或新Provider批次。

## 独立审查与失败闭合

- `.cache/s07-profile-peek-review-20261115/REPORT.md`：真实异步fileHash期间calculator A→B，原ready/assertCurrent错误成功；一处复核后原独立用例1/0，两个入口均profile_stale。无重算绕过。
- `.cache/s07-answer-review-20261115/REPORT.md`：冻结六目标独审21pass/146断言（18候选+3独立负控），pins前后相同；无未解决阻断问题。
- Root辅助改动独审见`.cache/s07-profile-peek-review-20261115/Root-helpers.md`：当前Worker/HTTP真实流读取中撤销返回409、迟到RPC写0、UTF8分块/reader释放/字典链接负控通过，最终9项pins不变。三类失败方式：原文被裁剪/串RPC→完整字串与取消/替换负控；先执行后丢证据→received/dispatch分离和真实写失败；旧profile/字典错绑定→篡改/版本漂移/缺来源实际拒绝。细节与原红见两份审查报告。

候选分别用SHA CAS接入3+6目标，Root-APPLIED.json保存精确after；Root辅助和全部当前目标SHA见本目录MANIFEST.json。未commit/push/发布，未改Codex/旧Core/真实凭据，Provider0；新增浏览器验收另见S07 A Web索引，不能当B实际浏览器验收。下一片接同一collector/定点reader与async来源复核，再做C恢复组合。
