# c0h HTTP402有限继续独立审查（最终）

2026-11-14。v2生产四目标、已修续测driver及新Snapshot-multi-03代表假上游均通过独审，未发现剩余明确阻断。Root可按已取得的本次有限授权使用新03授权包真实续测；本独审未操作真实许可/owner/Provider，假上游成功不代表三家真实模型效果。

## 固定候选及验证

候选 `.cache/c0h-http402-impl-20261114/source`，v2 patch `a9b462b8df426e01110fb60cea1ea785124ce1fd67bc3b50fd0f3c5c5da6dde5`；budget SHA885662aa…e2d27，factory41345b1e…e71f1，两新tests及完整SHA见evidence/v2-pinned-targets.json。四目标先核SHA后复制到本独审source；1189文件与作者固定清单相同，新增独立tests/old-reader拷贝另计。

独立七文件72通过/648断言、0.644秒，包含两新增文件/旧budget/uncapped/Adapter accounting及request guard，还有本独审5例对抗。完整argv/有限env/退出码见evidence/independent-v2-green.json及log。作者最终9文件92/748、strict exit0的原记录已读，未重复其完整门禁。

## 已关闭实害

v1把显式halt(reason=unknown_usage)与settle派生同名标记混同。旧schema接受该显式硬停；v1在授权前错误允许追加、在授权后错误返回blocked=false。本独审两例实际业务红（independent-v1-red.log），其余3对抗当时通过。v2仅用hardHalts独立保存实际halt来源，normalize拒授权前硬停，blockingReasons保授权后同名硬停；相同独立两例恢复绿，没有删旧prefix/放宽旧读法。

## 三类独立对抗

1. **硬停不能被许可洗白。** 授权前/后同名显式halt分别真拒或全停，非精确http_402的http_402x/HTTP_402/stream_timeout均全停，ack只保旧seed，不借许可排除其它unknown。
2. **旧账与一次性保持。** 新授权只追加，原journal prefix逐字节同；旧reader遇新record fail closed且不改文件。当前reader重开仍有原unknown/null与80预留，known0，重复授权真拒无追加。
3. **完整scope而非batchId猜测。** 同一允许grant的batchId、manifestSHA、approvalRef、model、endpoint、四个上限逐项变更均真拒、journal不变；原精确grant仍可准入。作者factory负例另实际覆盖历史已有unlisted grant/失败batch在open/start读key前拒、源码变化拒绝。

源码已确认一次null-mode许可、最多3完整grant、seed覆盖当时全部且仅明确402 unknown，无pending/其它halt；以后仅这些精确grant的明确402可ack，失败batch停止原case/request，原unknown用量/null/预留与knownSpent不改。factory在open及start的ready中先assertBatchReady，reserve仍用原预算与source/case/批准复核；不授模型/HTTP客户端生成授权的接口。

作者五关键变异scope/失败batch/其它unknown/factory key guard/硬停均保存实际业务红；本审查已读原日志与diff，未重复已关闭变异。v1所有证据保留；Root只接v2。

## 续测driver状态

http402-stop只由实际snapshot许可ref/ack IDs/严格http_402原因免全局停，score不变，当前model仍失败止步。其初稿错误把LOCAL_FAILURE与ack402一起豁免；独立纯反例先红(evidence/driver-local-failure-red.log)，准备者仅移除宽泛LOCAL_FAILURE后，同一反例和错ref/null-mode/未列ID/pending/timeout/scope/坏账/cleanup/cancel负例及正常402、旧ack+新known正控共2例14断言绿。当前stop SHA0f93d0a48bde8f73d5e9a6a6fe1f666a49c0e9f3796f49502bf7937fb61809c6。

## 新03冻结与完整续测fake

新冻结 `.cache/http402-continuation-prepare-20261114/Snapshot-multi-03`：172完整文件/150 SourcePins无漂移，fullSourceMap `a3370ceadae7395c3e5b122469dc085a2cfd6501529acbe7e0996abba7a0fd24` 独立重算吻合。唯一新03授权包SHA `5846294ea7834d605b127ec68ff6033580b03681458cdef51abfd7cde1dd797c`，三完整grant与三manifest的SHA/model/endpoint/批准引用/全部限额逐字段相同；仅Qwen/Kimi/MiniMax，旧seed ID精确，未包含GLM/DeepSeek新调用。原01的scorer/case.json/prompt/nonce逐字节相同。逐项记录见evidence/frozen-03-before-fake.json。

Root许可的新03 fake实际9HTTP：Qwen明确402仅尝试首题、case与batch仍false、HTTP402_MODEL_STOP且globalfalse；Kimi/MiniMax各三题3/3、4HTTP及真实commandExecution completed/exit0/nonce回传，两个实际工具输出SHA与冻nonce.txt字节相符。初始请求未泄nonce，score没有被修改来算失败为通过。

正阶段known832、双unknown usage=null/双预留2008192、blocked=false；尾部纯BudgetOwner fetch_failed负例后known832不变、三unknown/三预留3012288、blocked=true，后续open拒绝且0key/0start。该负例是确定性账本结算，不称native网络超时/取消能力。独立核7不同thread/Worker PID均ESRCH，7Adapter端口与fake端口均ECONNREFUSED；正/负阶段分列，详evidence/frozen-03-fake-final.json。synthetic journal仅一次http402_continue，11reserve/11settle（含seed和尾部纯负例），没有重置或将unknown写0。

02首次fake因夹具漏results父目录，在runModelBatch.mkdir处ENOENT，未进入runCase/CLI/HTTP/key；原日志/旧172文件保持。本次Root许可仅新asset补一行mkdir父目录后新建03，未改旧02或自动重跑。旧02/新03末核均0漂移；首失败不当作c0h路径验收通过。

使用skills：requesting-code-review、verification-before-completion。subagent：multimodel_review（本独审），未再派agent/调用MCP；未读token/真实owner，未追加真实许可，未改Root或作者cache。
