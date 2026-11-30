# S03a 完整门禁诊断（只读，2026-11-14）

主树未修改。使用 systematic-debugging；只完成一次有假设的有界运行，没有升级依赖、禁GC、重排测试求绿或真实Provider调用。

## 已确认：归档测试被误收

Root原始命令 `bun --no-env-file test packages apps/gateway` 的参数是路径片段patterns；Bun CLI明确示例为匹配文件名含foo/bar。实际日志1065行之后执行了 `evals/report-evidence/.../candidate/source/{packages,apps/gateway}/test/` 和 `path-guard-mutant`。

原始门禁708pass/77fail/1error包含：
- 主树实际23个已打印失败：resilience3、launcher install10、runtime9、tmp-app-boundary beforeAll unnamed1。
- 归档副本53个已打印失败：runtime-identity19、identity-init1、credentials17、settings-metadata16。错误是历史副本缺`.cache`或缺native/资源，不是主树同名测试回归；主树对应settings/credentials都通过。
- 历史path-guard-mutant另1个模块加载错误（缺`../src/providers`）。Bun最终同时把模块错误计入fail/error；不能将它错贴成首个summary重复条目的失败。

建议后续同源门禁采用明确目录 `bun test ./packages ./apps/gateway`，或冻结全部主目录真实test文件清单（所有当前测试都必须纳入），避免路径片段误收归档/变异夹具。此处未删除/改名任何归档、未配置忽略来隐藏主树失败。最终还需实际运行验证目录命令仅发现目标主树测试。

## 已确认：继承EISDIR仍存在，未定位或修复

当前主树launcher第一次buildRelease时读取实际普通fflate esm/index.mjs出现EISDIR；install后9和runtime后8失败是已经存在的部分outDir连锁，tmp-app-boundary beforeAll构建也同EISDIR。此前作者同拓扑恢复旧S03代码的baseline621/20，排除新画像代码为必要条件。

此前packages-only无EISDIR、gateway→install502/0、archive→install与双target build控制均绿，仍不能证明runtime/loader/FD或某个spy是根因。新profile fingerprint使用createReadStream+autoClose=false是静态关注点；已有原baseline也失败、既有最小组合绿，没有直接证据可据此改生产代码。

## 压缩3红：一次观察未复现

有界假设：fake上游可能把压缩后的普通请求误识别成compact，导致turn completed但工具未执行。复制现有resilience测试到本任务cache，保留全部9case、65断言、超时与可控上游行为，仅改HTTP导入绝对主树位置、afterAll保存bodies/events。

实际9/0、65断言、9.35秒，压缩后命令确实执行；没有复现误识别。故不能称修复，不能把原3红归因于生产压缩。观察证据 `resilience-trace.json`、`resilience-summary.json`，原始主树失败保留。没有第二次随机矩阵运行。

## 三种可能误判及检查

1. 将历史副本ENOENT算主树回归：按原始日志每个test文件真实路径分组，主树/归档分别计数，分类JSON保留。
2. 用定向绿盖住整体失败：9/0仅证明一次压缩定向未复现；EISDIR及原3红仍明确开放。
3. 将新增read stream静态风险当已证根因：比对旧baseline同20fail及已运行最小绿控制，尚无必要/充分触发证据，不建议未经复现改生产。

下一步先修准确的完整门禁发现范围，再以其终态为基础定位真正主树失败；保留原447秒门禁证据。Root若继续EISDIR诊断，建议对可失败运行实际构建边界捕获原生FD/文件stat，而不要再扩展大量全绿组合。
