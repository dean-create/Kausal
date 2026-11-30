# c0u 无总额模式实际接入

用户2026-11-14追加token.md按需调用、无总额授权后，预算与factory两源＋两新测试共4目标已按独审pin精确接入，patch4add9d74…a58e。只有显式limit=null代表uncapped、使用version2 journal；原正数mode仍version1及原有限额度行为。PLAN_LIMIT=null但owner ID/控制目录不换、真实owner尚未初始化。snapshot limit/available null且blocked=false与unknown blocked=true分开；BigInt安全范围不允许计数舍入，不将MAX_SAFE_INTEGER冒称财务额度。

取消总额度不取消有限grant、每请求批准/source/case/model/endpoint/字节/output/次数复核与reserve→持久化→fetch；unknown/402/冲突/写失败/pending重开仍保预留停排，旧在途known仍原账结。CLI不能覆owner/limit，无新凭据来源/产品token.md自动加载，也未开放额外端点或候选自动应用。

Root实际8文件相关89通过/688断言，真实Codex＋127fake运行器另13通过/63断言，strict types0；精确命令/env/退出码与当前相关源无漂移见actual-SUMMARY.json/actual-*-result.json。并行Web/UI旧基线漂移明确排除、保留列表且未覆盖；不是全项目阶段门禁。本地fake集成没有远端Provider请求/实际token/真实owner操作。

独审相关89/688＋独立3/26、strict最终0；四作者单点变异只核精确diff与业务红原日志。三类失败已验证：手工v1原字节/追加v1、跨mode/混version真拒保原；uncapped累计24M仍按每批2次、第3次实际409，安全整数边界下一预留RANGE/LIMIT拒且不追加；两在途先unknown后known仍14已知＋20未知保留，后续fetch不增、重开仍停。不会以新experiment或新Adapter洗掉未知账。

作者和审查副本各1267源无漂移，真实直接相关源0漂移；旧真实1265基线的19项并行UI漂移单列。副本依赖映射/刷新脚本/测试port类型错误原证保留，未改旧断言。Root初次git apply沿旧-p1错误剥掉evals，--check在应用前拦住；核所有头与4目标before/absent后，显式-p0检查通过再应用，原patch字节未改，setup说明留存。

真实调用授权与候选应用授权仍分开；本片不代表真实鉴权、模型工具能力或S12验收。执行uncapped_budget_impl/Root，独审uncapped_budget_review与其只读static_contract；skills test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。
