# 2026-11-14 追加调用授权与脱敏连通检查

用户明确允许token.md按需调用、无总token上限，随后明确SCNet可使用GLM；候选真实应用仍单独确认。根.gitignore忽略/token.md，未修改其内容，也没有把任何凭据写入日志、研究产物、设置或Git。调用脚本只在内存读取，接口按SCNet官方OpenAI兼容文档核对：https://www2.scnet.cn/help/docs/mainsite/mass/api/modulequery.html 。

实际共5次GET模型列表，0次推理：SCNet明确DeepSeek项初次401，去掉Markdown行末换行反斜杠后仍401（所以不声称解析修正解决了鉴权）；两条明确官方DeepSeek项在项目内置官方/v1地址均401，响应有限提示invalid。随后按用户允许改用同文件SCNet GLM项，200且列表包含GLM-5.3-Flash。没有输出任何原响应正文或密钥，未自动猜测别的地址/格式或修改原文件。

200只证明鉴权与模型发现，不证明工具/连续调用/取消/真实研究；原始脱敏结果和脚本SHA见各preflight.json，旧401保留不覆盖。uncapped账本已另经独审与实际fake门禁接入，真实owner尚未初始化；下一步为GLM明确provider/endpoint标签和冻结小批次，不把GLM证据混作DeepSeek通过。
