# 截断响应不得先派发工具

2026-11-16。Source before8ba580a2…，after d18b4995…；只在stream.ts增加6行length分支。真实Provider0、研究fit0，未重跑或修改官方CSV首评、预算或旧账。

问题：旧实现对所有buffered tool发arguments/input.done及output_item.done(status completed)，随后才结算/response.incomplete。只改变item.status不能阻止Native，因为本地Codex参考的派发处理忽略该字段；完成事件本身必须抑制。

真实before：一个Native/一个假请求，合法短exec参数、finish_reason=length，在受控1000ms结算延迟期间标记文件已经创建，最终turn仍failed/max_output_tokens。证明了完成工具事件早于失败终态的实际副作用窗口，不据此声称所有截断每次都会执行。只有合成outputs写入，没有真实用户数据。

最小修：length时仅在最终response.output保留status incomplete/原参数片段，不补空{}、不自作解包或派发完成；response.incomplete/max_output_tokens照旧。正常stop/tool_calls和custom解包/格式错误工具反馈、onTerminal单次/raw usage完全保留，不新增重试/续写/调用或改计费。

真实after：一个Native/四假请求，length function与length custom各一请求都0命令/标记未创建，turn如实failed；normal function两请求标记确写/命令1/turn completed。前后均用相同1s结算延迟，避免以更快结算隐藏窗口。before86866/after88567均Native exit0且PID不存在；reserves=settles=请求数。

本地主树相关adapter/accounting/usage四文件34pass/213；作者原红两类失败/正常一类通过，修后3/53；独审实际startAdapter.fetch+内存fake SSE2/46，无真实网络，5主pins/6补充依赖不漂。三类对抗：合法/片段/空工具参数的length无完成事件；正常工具/并行custom解包保持；中间usage不借终态缺失、最终known/unknown及阻塞settle单次语义保持。未用最终incomplete一项断言冒整链验收。

两次QA仪表错误保留：before脚本引号解析失败、after在thread创建前取worker失败；均发生在Native/假上游0次，终态证据确认后修仪表继续选定有限场景。原日志/空workspace未删，不能当产品修复红。实际before与after各只一个Native。

完整科研/Web/Goal验收仍未完；此修复只保证截断工具不执行，不自动恢复被4096 cap截断的报告。原官方CSV仍严格失败，Excel未准入。标准表图复用与模型短请求薄接线另在开发。
