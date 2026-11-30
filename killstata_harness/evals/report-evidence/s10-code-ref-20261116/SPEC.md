# S10 E1：确切候选代码与一次完整确认

完整S00–S12保持。本片实际接通候选版本选择→只读数据预览→完整确认/失效；候选执行与隔离参考是下一片，不能把参考执行冒称候选执行。旧无codeRef行为/字段/规范字节保留，不动D3/score旧首评/owner/key。

## 共享wire（Root维护）
ExecutionPlan新增可选codeRef，顶层version仍1；仅model.engine=killstata.ar_f@1可带。不存在时不添加null/undefined字段。
- {kind:"method_package",packageId:<lower UUID>,contentHash:<lower SHA256>,selectionRevision:<positive safe integer>}
- {kind:"workspace_python",path:<outputs内规范相对.py>,sha256:<lower SHA256>,bytes:<positive safe integer <=512KiB>}
闭字段；字符串UTF8/字节限额/控制符检查。workspace路径<=300UTF8 bytes，不绝对/冒号/反斜线/空或.或..段/隐藏段，首尾空格拒，后缀精确.py；实际目录项/链接/硬链接由snapshot再核。两端同规则，不接受命令、env、自由parameters、passed/known。
参数仅既有四角色/固定ARF模型派生，不增加自由研究口径。完整卡显示实验候选、packageId/hash/revision或path/SHA/bytes、run(frame,parameters)、实际四角色/固定参数、内部样本unknown/不授正式交付；未选codeRef的参考卡保持原文/行数。

## 私有代码快照（Node agent独占新helper）
新增apps/gateway/src/candidate-code.ts与对应test。复用method-packages公开稳定只读API和现有文件校验模式；不复制自检执行/新状态机，不执行/import Python，不读整个运行home。
API captureCandidateCode(w,preparedRunId,codeRef):CandidateCodePrepared；readCandidateCode(w,preparedRunId):CandidateCodePrepared|null；assertCandidateCodeCurrent(w,preparedRunId,codeRef?:ExecutionCodeRef):CandidateCodePrepared|null。capture只接存在ref；absent assert要求无candidate记录/资产，无副作用；历史read只核冻结副本，不要求原包仍启用或手写原件仍存在。
CandidateCodePrepared闭对象：schema=killstata_candidate_code_snapshot/version1/workspaceId/preparedRunId/codeRef/entrypoint/files/digest；files为{path,sha256,bytes}[]，entrypoint必须所选.py，digest绑定全对象去digest后的确定序列化。package metadata需要下一片时从已冻结manifest读取，不增加自签权限或sampleKnown字段。
位置：inputs/.ks-managed/<preparedRunId>/candidate-code/只读0444文件和manifest.json；原代码统一在assets/<原相对路径>，entrypoint也带assets/，package-manifest.json在根，避免与包内同名资产冲突；codex-home/harness-runs/<preparedRunId>/candidate-code.json私有0600最后wx发布。与既有engine code/其digest严格分开。package复制原已启用确切版本所有draft.files及独立命名package-manifest.json（原store manifest原字节或稳定规范bytes均须核真实record），≤32项/512KiB每件/2MiB原总量；workspace只所选.py，允许nested output但不递归找依赖。
准备/最后发布前后稳定核实际source字节/完整package树/启用selectionRevision/目标完整白名单树/无links或别名；不覆盖existing或不完整记录。history reader拒多文件/缺文件/改字节/manifest或private假证。current再核live原件或已启用包精确版本，禁用/selectionRev/hash/依赖文件变化拒旧确认；缺原件历史仍可读但不可current。

## Root接线
captureManagedApproval原参数reads保留，新增可选codeRef第四参数；inputs准备后capture代码，同一preparedRunId通过原ExecutionBinding绑定。assertManagedApprovalCurrent增codeRef核对，完整user确认/复用/读取旧specId都经过它，不扩binding六字段。data-changes传spec.execution.codeRef并在最后guard维持该核对；codeRef已被完整spec与preview planHash冻结，不另造authorization。
Node runManagedExecution在准备run/exec前明确拒codeRef（固定run_invalid即可）；Python execute同样在任何prepare/fit前拒有codeRef清单，下一片才分派实验候选。不能删ref、调用reference或返回v3 completed/D3。新取消/失败/迟到RPC逻辑沿原。

## Python与prefix（Python agent）
managed_data._plan接受并严格核codeRef（仅ARF），保全部现有plan/step/model断言与deepcopy，不加载候选。managed_preview只读数据/有序steps而不import候选，planHash包含ref。Node prefix-cache.planShape须允许合法可选ref且不改无ref字节或禁用缓存；数据前缀内容与候选算法仍分开，守卫从当前完整plan验源。必要Python prefix_cache适配只窄改，实际code SHA变化照旧失效。

## 任务ownership/验证
Root：contract/index、Gateway execution-plan/schema/card、managed-approval/data-changes/managed-run、DEV identity、组合与文档；Node agent：candidate-code新helper/test；Python agent：managed_data/managed_execution/必要prefix-cache.ts或.py与新定向test。agents仅自己cache候选，原/新SHA交Root CAS；不写主树/公共contract/他人cache。
先必要红→实现→有限回归，0fit/Native/Provider，不重跑旧c16/seed。至少三类真拒：错误ref/命令注入路径或同名恶意内置；确认后更字节/禁用/links/多资产；候选毒丸在preview/确认未import，run尚未支持则0exec/0fit且无completed。不放宽旧FE/参考ARCI断言。Root最后一次现有public CSV的真fixed preview（无fit）检查新ref原样/卡/批准，参考路径只相关测试。独审≤3反例并收口。
