# S03b4 HTTP/host服务候选

四目标在service-candidate-targets.json：HTTP接线、新dictionary-service.ts、新proposal HTTP/service测试、旧dictionary-http仅一处405期望同步（已有只读列表路径的方法拒绝，不放宽拒写断言）。Worker/runtime与其before pin由Root管理，本片不修改；其当前SHA仅作为只读dependency复制。纯parser/projector/list四目标依赖Root另接，见tools-dependency.json。

实际接线：normal Web Worker第三参数dictionary callback固定本workspace，走DictionaryService.forModel；service复用原DataProfileManager/受限profileDataInput，read/propose内部100ms轮询同owned job且总等待180秒，ctx在每await后/提交前检查。read仅纯投影；propose核文件/读法SHA、用户revision+digest与显式关系双方owned binding，提交前stamp/CAS复核；只调用proposeDictionary、source恒model，不改active。只发dictionary.proposed元数据，不changed/files。HTTP GET list/detail只在owned ready下，pending409，list最多20摘要/hasMore，旧源或缺id404；无HTTP写proposal入口。

原用户GET/PUT所有来源/关系语义保留，局部owned/stamp提纯到同一服务以避免Native另造来源校验。GET历史关系可读；PUT只显式关系复核，省略不重新确认、[]清空。模型文字仍是数据，不修改提示词/技能或权限。方案/审批/数据处理和科研识别均不在该服务里。

作者一轮必要HTTP13/0/318（5.411s）、strict0（1.046s）、9相关源0漂移。前9原用户HTTP正反保持，新4覆盖只读summary/detail与model source、active不变、旧源建议隔离/405禁写/400坏query、host坏actor/workspace/thread/sandbox/错SHA/digest拒绝、controlled owned await后ctx失效不写/不emit。全部原始命令/cwd/cleanenv/log在service-evidence；模型canary0。

三类对抗：1 新旧source/版本/关系await漂移与CAS不借确认；2 提案不升user/只读HTTP拒写，模型自填scope/权限/source拒绝；3 ctx失效晚到不写建议，错误消息与元数据不泄露正文、无画像循环。Worker原RPC/active turn/取消归属由Root自己的单元负责；唯一Native127链由Root执行，native-evidence记录实际3请求read→propose→receipt、model source、active user revision0未知不变、只proposed与child退出。此作者不再重复Native，也不把假上游结果称真实Provider或科学认证。

未改主树/contract/UI，未读owner/token/私有Excel，未安装/commit/push。使用skills：test-driven-development、verification-before-completion。
