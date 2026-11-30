# c0v SCNet GLM 候选交接

仅作者自有 `.cache/c0v-scnet-glm-20261114-impl/source` 实现，待 Root 独立审查/串行接入；没有修改真实树、PLAN/PROGRESS、公共 contract、Adapter、wallet 或 providers 状态，没有 commit/安装。未读 token.md、`.env`、实际凭据/owner，也未调用真实 Provider。

## 最终行为

- type-only GatewayExperiment 共享 `ExperimentProviderId=deepseek|zhipu`，可选 providerId 缺省仅 undefined→deepseek，非法值拒绝。默认 start packet 四字段与既有 wire 保原；GLM 才额外传 providerId。
- factory policy 显式 provider/modelPrefix；manifest 精确 provider、大小写前缀与 canonical endpoint 检查。默认 plan 官方 DeepSeek；唯一新增 `scnet-glm` 固定 zhipu、`https://api.scnet.cn/api/llm/v1`、`GLM-`。同 PLAN owner/control/limit=null，批准/source/case/nonce/每请求范围与 unknown 停排保留。
- CLI `--target deepseek|scnet-glm`；真实 target 与 offline fixture 不混用。SCNET key 闭包只在 start 后读取 SCNET_API_KEY，不借 DEEPSEEK_API_KEY；父 scanner 显式空 literals，child 使用 start 捕获原值扫描，不提前读 key。旧 DeepSeek scanner 保原。
- run-all 非默认 target 传同一 run-one；结果与摘要追加 provider/model/endpointId，原评分/首评/用量字段保留。离线 zhipu fixture 仍小额 synthetic owner/127/fakekey。
- HTTP create/turn/steer/无绑定 fork 均按实验 provider/model 绑定。ProbeTarget metadata 有限，provider 进入 binding，旋转后旧 capture 永久 false，accounting 严格同 ref；普通设置/凭据优先级不变。

## 可复核证据

- 基线：`baseline.log` 53/0、367 断言。
- 原红：`red-target-corrected.log` 32/9、271 断言（GLM未支持/坏policy未拒/target缺失/provider归属）；`red-http-forward-corrected.log` 7/4、64 断言；`red-steer.log` GLM实际409；`red-runner.log` 两child已记账但缺GLM分组。
- 定向绿：`green-target.log` 41/0、332 断言；`green-http-runner.log` 5/0、34 断言（真实本机Codex + 127 fake，默认/GLM、steer/fork、父有限spawn、GLM两child105+105）。
- 最终完整相关：`gate-explicit-runtime.log` / `gate-explicit-runtime-command.json` 测试进程 exit0，20文件221/0、1927断言、52.29秒。覆盖旧有限/v2null预算、factory/CLI/runner、Gateway budget/设置/ProbeTarget/ProbeWorker/初始化、Adapter accounting/guard。
- 类型：`types.log` / `types-command.json` 后端及runner strict exit0；`web-types.log` / `web-types-command.json` Web类型 exit0。
- 独立实际wire证据：`actual-runner-wire.log` 1/0、6断言；`actual-runner-binding-proof.json` 两个实际run-one线程binding均 zhipu / GLM-5.3-Flash。`runner-wire-evidence.test.ts` 仅在测试helper白名单增加 TMPDIR 以定位自有临时目录，生产runner完全不改。
- 对抗变异：`mutations.json` 与各 `mutations/*/mutation.log`；撤模型前缀检查、撤provider粘性检查、撤父target转交各1项断言真红（非import或夹具错误）。
- 独立审查：`.cache/c0v-contract-audit-20261114/REPORT.md`；助手独立3/0、26断言，核失效source→0key、捕获SCNET key原值扫描、provider旋转不能复活、未知target/任意owner-limit-endpoint→0key/0fetch。
- pin：`candidate-targets.json` 12目标（7生产+5测试）；`candidate.patch` 精确差异。`candidate-source-before.json` / `candidate-source-after.json` 1352文件严格相同；初始 `baseline-source.json` 1334 + `baseline-added-case-metadata.json` 16个公开case.json，仅元数据、不复制私有Excel。新增2个测试。完整既有依赖仅链接，`dependency-links-runtime.json` 给链接/锁pin/运行版本。

## 失败与纠正记录

- 初始作者命令工作目录重复拼接、zsh只读status变量，在任何测试之前失败；后续改Python subprocess白名单驱动，没有据此改产品。
- `red-target.log` 初始夹具先建approvals再create owner，触发OWNER_EXISTS；修测试目录顺序后才保存有效原红 `red-target-corrected.log`。
- `red-http-forward.log` 初始HTTP夹具10k小于Codex实际输入且builtin mock未拦spawn；只修合成范围与有限spawn记录宿主，保存有效原红 `red-http-forward-corrected.log`。未改Adapter或放宽生产校验。
- `gate.log` 原完整220/1、1904断言：probe权限正控在沙箱内/usr/bin/python3→xcrun开发路径失败。普通进程两Python均可运行，见 `python-diagnostic.json`。`probe-managed-python.log` 只指定managed Python仍71 EPERM；其自有HOME默认runtime不存在，未解析uv父路径未纳入既有只读roots。再显式现有KILLSTATA_RUNTIME_DIR后 `probe-explicit-runtime.log` 同一正控/反例1/0、24断言。源码/权限未改，最终gate仅修测试env并完整通过。
- 最终gate后作者postprocess初用自有TMPDIR找binding匹配[]（旧测试helper不转TMPDIR），触发wrapper AssertionError；测试进程已221/0、exit0。随后仅复制测试helper并转TMPDIR，取得独立wire证据；没有扫描/tmp或重写生产。

## 三种可能失败与验证

1. 把GLM标成DeepSeek、或child丢target：默认/GLM真实fake HTTP线程绑定与两run-one落盘binding独立核；非默认父有限spawn断言，撤转交变异真红。
2. 坏target/provider/prefix/endpoint偷偷读取key或请求：有界policy/CLI/plan own-HOME verify拒绝，0key/0fetch；source/批准/case旧门禁保留；撤prefix变异真红。
3. provider旋转或换target重置/绕过会计：原accounting同ref、metadata有限、capture粘性false，撤比较变异真红；同v2null synthetic owner known跨provider累计14、unknown保80且HALTED；批次数尽后fake fetch不增长。

## 边界

全部是本机工程/fake证据，不是SCNet推理、GLM能力、DeepSeek真实主链或科学识别验收。GET模型列表不授verified；providers全局tested未改。真实GLM短批次和真实owner仍由Root持冻结源码/授权引用操作；真实候选应用仍另行确认。

使用 skills：test-driven-development、verification-before-completion、systematic-debugging。subagent：c0v_contract_audit（其使用 requesting-code-review、verification-before-completion）。无MCP。
