# 精确HTTP401/402旧账保留与单批准入

2026-11-16。实现与离线机制验收完成，真实owner未准入/未读key/未调用本批Provider；完整Goal未完成。

## 最终机制

新增authorizeHttpErrorReadmission/http_error_readmit与可选httpErrorReadmissions，原402 API/事件/快照字节保留。完整unknown数组逐字段保持NULL/reason/预留/reserve与settle序号；仅精确401/402、无pending/hardhalt，单新batch九字段与owner/seq/approval绑定可准入。两种readmit统一按真实apply顺序选last-active；任何新unknown立即停，不清旧账/复活旧批。

Factory.readmitHttpError(M,A,R,S)必填已审原manifest SHA；首次与同writer内两次inspect均等S，approval原SHA/auth原raw一致，R仅固定control/approvals普通无链接文件。CLI固定deepseek/M/A/R/S与显式标记，import无动作、无owner/limit或reason覆盖；真实操作须精确授权。部分追加失败保事实停，不删账或自动重试。

## 已验与三类失效

- Core作者新10/167+旧35/326、定向strict0；原402步骤ledger2616B与4阶段snapshot逐字节相同。
- Factory/operator作者新16/149、strict0。已保CLI验S后M/A/R整套换合法scope导致误准入的真红；S贯穿factory后真拒。重复JSON键覆盖红后，仅新R解析器拒重复键。
- Root按pins串行CAS。两个新test原为cache特定ROOT/plugin，Root仅改main正常相对import与项目.cache夹具位置；一次正确main新旧组合32/221、strict0。未改旧断言/容差或重跑整套。
- 独审AB/C各一次exit0、11最终pins0mismatch；完整结论见independent-SUMMARY.md。

1. 旧5笔unknown重分类/漏NULL预留或坏重放：401塞旧402 API/5种快照篡改/新行NULL篡改与断尾均拒且旧bytes保留。
2. 旧授权复活/越batch/新错误漏停：old402→newError→old402仅最后可用，引用与旧batch复用拒；新401/pending恢复/同名hardhalt仍停。
3. S/九字段或持锁后文件替换：缺S/错S/9字段/M-A-R整套替换/source drift/R多换行真拒beforekey。auth后变化只保auth不登记grant，重试/旧grant/openRun拒；不夸称部分auth等于新增全owner hardhalt。

## 必须保留的测试操作失误

Factory作者把--preload放test之前，Bun误解析package.json全套test：launcher前6项通过，第7FD超时夹具开始未完成即Ctrl-C，父exit130；含真实Gateway/Native启动，不能称本整轮0Native/0Python。仅已归属本次start-api夹具的Bun76875被TERM并确认退出，未动其他窗口；原日志/夹具/边界保留。Root随后仅正确精确路径组合，不用误调用当全绿；真实owner ledger重新只读SHA与seq39一致、无锁。

## 官方两题准备

`.cache/deepseek-official-research-20261116/REVIEW.md` 已准备：Source-02 298文件/245source pins/92静态闭包，自包含fflate与Codex运行文件、已验Webbundle。两题原公开数据与数学oracle/容差保留，真Excel profile1+preview2，0fit/Native/Provider；48物理映射及read SHA同原oracle，新整卡仅增加实现版本行CSV23/Excel19。

真实owner仅read-only读取并在项目内副本replay，未打开真实writer：seq39/known34520/unknown5/全部预留5020480、原ledger20056B/f91d60db…保持。CSV manifest9a0063a4…、Excel2e149959…，硬32请求每题/4096输出，CSV严格成功后才继续Excel。原unknown停排下的两个新单批准入已向用户发一次具体确认；答复前不写真实approval/auth/grant或读key。模板与review-only factory.verify不等于真实批准。

未commit/push/发布，不动旧Core/Codex/原case首评/真实账户。后续新真实usage按实际记录，新增unknown继续停；完整S00–S12、S10资格/忘记导出、前序缺口/S11–S12/发行仍未完成。
使用skills：test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。subagents：method_package_driver、method_package_store、http_error_readmission_review。无研究MCP或本批真实Provider。
