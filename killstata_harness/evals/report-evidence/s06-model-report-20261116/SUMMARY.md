# 模型标准报告短调用与已挂载列表刷新

2026-11-16。后端/前端已接并完成独立定向检查，实际Native与Web分段取证；完整单次QA脚本未全绿，不能把下列多段拼成一次成功首评。真实Provider0，原官方CSV/Excel/账本未变。

## 已接功能

新research_report仅用{deliveryId,report:ReportRequest}调用原已发布D3/createReport/固定renderer；default+原RPC/thread/turn守卫，历史同thread允许，foreign-thread/Source变化拒；同requestId去重，interrupt/resolved/cleanup/换RPC迟到不发布。原HTTP四参与C1b observer整块字节保留，不新建报告平台、研究状态或确认卡。

新默认受管指导：research_run completed后四canonical直接D3固定重放，正式成功后可短JSON生成标准九文件；自由Python原入口/逐文件复现及特殊诊断要求保留。旧workspace产品/旧thread resume/fork不更新或补签。

Web typed turn.completed只使所属thread的报告列表GET过期；表单/模型列名/有效版本不初始化重置，GET与用户POST独立。workspace ABA、旧SSE、乱序GET/卸载/成功POST覆盖旧GET均有拒错，不伪造delivery.created。报告事实仍由原API读取。

## 本地与独审

主树后端两文件12pass/575断言，UI6pass/52断言，web build exit0。后端strict同scope current18与baseline18完全对应（旧http14、managed-run4），新增0；首次错误baseline漏HTTP的new14计算已留原件纠正，不报整闭包绿。后端独审三类6/88，UI独审两组合2/36，pins各自前后不漂；未重复作者绿色。

## 实际Native/Web（原失败保留）

1. actual：1Native/1fake，完整schema原样比较失败，0预览/fit/重放/renderer；工具真实出现1次。Native会丢不支持的长度/数值上限/pattern，仅保类型/required/closure/enum/minItems；独立投影与实请求匹配后修QA，不改后端严格参数校验。Native8398退出，cleanup=true。
2. actual-02：新1Native/4fake，一次完整卡确认，真实preview1/main fit1/D3 replay fit1全部完成，四产物及私有checks全matched。Root未在120s控制窗口完成挂载编辑，hold超时，脚本exit1；不自动release或重跑估计。Native10026退出，sourceDrift=[]。
3. report-only-03：复用同workspace/thread真实既有D3，冷恢复1Native/2fake只报告；固定renderer1、无新preview/fit/replay。九服务器文件逐字节/SHA验证、bundle已在服务器下载保存。Root浏览器先挂载空列表并编辑标题/列名/precision=5，再由私有旗标启动报告turn；typed完成只触一个reports GET、POST0，自动显示新报告而三处编辑保留。

Ego78真实Excel下载9543B/SHA628d8d40bfa450f4f3d215e4d68d4234327c1363bf0ea582988422bc5e355e93，等报告record。375浅/深截图人工查看，页375/panel310，三项axe规则(color-contrast/button-name/scrollable-region-focusable)0违规。跨视口打开移动drawer会新挂载表单，本轮未承诺跨remount保留草稿。

第三段Root未写WEB-DONE旗标，8min窗口到期，脚本仍exit1/Web incomplete，不覆写。稍后浏览器整包下载被关闭窗口取消，未接受为通过；服务器整包/九文件与浏览器Excel各自证据有效。原报告/原D3 bytes及source pins相同，Native11759 exit0/PIDgone；Ego78 finish keep[]，无本片运行资源遗留。选择器仪表错误/超时原件保留，未改产品来适配测试。

三类对抗已证：错thread/路径/hash/Plan0exec0公开manifest，旧交付保持；RPC/重复id/中断晚回不发布；自动GET不取消POST、不抹表单/有效选择，ABA与乱序不回填。不存在整体Native单批绿色或真实DeepSeek科研通过结论。后续最终同源完整门禁与必需真实Provider/Excel/跨run多模型/portable等Goal缺口继续保留；不因这些组件收口缩减目标。
