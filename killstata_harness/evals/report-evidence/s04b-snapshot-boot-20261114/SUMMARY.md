# S04b1a/1b 已接主树，线程/context仍待

纯存储两新增目标在s04b-product-snapshot-20261114；本片另六目标按before/after SHA串行接入，patch2f64b93e…6b3a8，依赖module ac008d77…3ddeb不变。原作者/Root实际命令、白名单env、日志、补丁与before备份均保存。

实际主树单次组合21通过/132断言（1.091秒）、strict exit0（3.739秒），8目标后核0漂移。组合只含新纯存储、boot及原catalog/probe相关；按用户要求不重跑完整Gateway/Python/Web。纯存储独审16/107；boot作者9/55，新增execution-snapshot运行时来源缺失原红关闭，已启动的runtimeIdentity文件一次27/133/0（67.777秒）保原日志，未重复。

实际行为：createWorkspace在发布workspace.json前捕获base/compact/skills；normal boot用已核快照，按manifest逐文件核SHA/bytes并物化helper执行位；worker实际thread/start传同workspace base。新模块纳入DEV runtimeIdentity，改或缺失使旧身份失效。legacy缺快照不补拍，probe仍原指令/空研究skills。

三类对抗：A版本捕获后live变B，旧工作区base参数/compact配置/helper仍A，新workspace取B，派生skills可从A恢复；坏canonical在spawn前真正拒绝，旧canonical不修补；legacy/probe不被签成普通产品来源。真实Codex仅init/thread-start/stopAndWait/reboot，假上游canary0模型请求。这证明调用参数和物化，不冒充真实Provider看到的messages或研究/Web验收。

明确未完成：developer基础/wrapper和每thread约定的实际最终文本仍待1c；legacy cold resume/fork仍由1c接入。不是整个引擎/环境冻结、来源签名或科学认证。旧完整Gateway23主目录失败仍开放，未声称整套通过；未真实Provider/owner/private/commit/push。

下一1c纯私有收据与caller在独立cache实际开发，避免一片同时迁移所有交付/UI。
