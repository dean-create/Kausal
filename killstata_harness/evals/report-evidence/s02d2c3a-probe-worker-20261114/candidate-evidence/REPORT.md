# S02d2c3a 私有 ProbeWorker：隔离候选

候选完成，待独审；未改真实树。8目标仅含workspaces/codex-home/worker/RuntimeIdentity四源、Runtime fixture及3个新测试。公共contract、SDK、Adapter、HTTP、Target factory/controller/档案均未改；真实Provider/key/私有Excel0，未安装、commit/push/发布。

## 实现

- createProbePaths沿现ID规则、IO前拒非string/坏ID；data/probes必须真目录且非symlink，run独占mkdir，碰撞/已有文件或链接保原拒绝。仅建0700的inputs/outputs/repro/codexHome/home；不建deliveries、不写workspace.json，不借普通附件或工作区。
- WorkspaceWorker可信第三参数purpose:'probe'选私有路径；省略仍research。probe在路径IO前要求显式合法modelId/expectedCodexVersion，防普通settings fallback，初始化沿d2c2 exact核。
- probe home仅保Python只读运行根，engine/研究skills/root不额外授权；无研究skills/hooks/约定，catalog unknown/text，compact/base/developer使用有限内置自检文本和私有路径。命名research/repro档案、on-request、无网络及禁project docs/plugins/apps/memory/multi_agent保持。
- probe线程dynamicTools=[]，跳过hook信任/缺交付hook警告、研究ledger/结果扫描/未交付检查；loop、monitor、usage与其它记录沿原实现，均在私有root。
- 额外交互逐类有限拒绝：command/file decline，permissions空授权，dynamic tool false固定文案，question/未知固定JSON-RPC错误；不造pending或自动回答，不回显原文。只读probeRefusalReason为六项有限code并保首因，拒绝后await关闭本私有RPC；拒绝回执写失败也不透原error，仍关闭。已拒绝对象不能ensure重新打开。
- Runtime DEV及fixture只增加实际关键源workspaces；无空模块或第二loop。未接固定Target/会计/guard factory，也没有执行四探针。

## 实际红绿及最终验证

所有命令env -i，自有HOME/TMPDIR、Bun/Node/现venv PATH；真实模型服务及真实凭据未使用。最终命令/退出码见verification-result.json，变异命令见mutations-result.json。

- baseline-tests.log：普通Worker/Home/usage/完整Gateway settings/h4，29 pass / 0 fail / 311断言，5文件，3.81秒。
- 路径：red-paths-precondition.log 0/4 → green-paths.log 4/0/56。首red-paths.log的负例误把“缺API的断言”当toThrow成功，已将API存在前置断言移出负例；首3 pass不计为真拒，原日志保留。最终非法ID确实0mkdir/lstat且toString执行0，碰撞/链接保原字节。
- home：red-home.log 0/2 → green-home.log 2/0/15；缺model的prepare/render均真拒，不借普通配置。
- Worker：red-worker.log 0/10 → green-worker.log 10/0/76；另red-refusal-write.log实证回执抛错，已收敛为仍关闭且不透原异常。
- DEV：red-dev.log在workspaces缺失时误available → green-dev.log 1/0/4，实际缺失/改写失效。
- related-final.log：77 pass / 0 fail / 762断言，11文件，31.03秒。包括全部新反例、Runtime、原SDK/真实init、d2c2及Worker/Home/usage回归。
- gateway-settings-h4-final.log：14 pass / 0 fail / 58断言，2文件，2.97秒；原普通工具输出上限、前缀/缓存与设置断言均保留。
- types-final.log：strict TypeScript exit0。
- normal-home-before/after.json逐字段完整字节比较：rendered/config/catalog/hooks/skills/threadParams全0差异（normal-home-compare.json）。此oracle在相同原始白名单环境下前后运行。
- after-verification.json：118真实基线与121候选源前后0漂移；最终日志无合成secret或Unhandled。git apply --check exit0，仅校验未应用。

## 真实本机与注入证据边界

- 一条真实锁定Codex→独立Adapter→127假上游短回合完成；真实Chat tools含exec_command且不含research_spec/research_deliver，未执行hook RPC。它是fake工程验收，不是四能力探针或真实Provider证据。
- 命名research与repro档案分别实际Python读合成input/写自身目录正控成功；两者读普通workspace/control均失败且不含内容，改input失败且原字节保留，24断言。没有把全失败当沙箱通过；只结算当前Mac。
- 初次Python正控exit71，stderr为execvp Operation not permitted。生成config证明自有HOME使默认runtimeDir落到cache，测试只给实际venv而漏现有KILLSTATA_RUNTIME_DIR，导致实际Python alias父根未授权。只补白名单Runtime目录，未改生产代码或放宽profile，之后正反同时通过。原失败日志/config保留；sandbox-first-observation.json注明stderr快照来自当时工具结果。
- 六类额外交互是有限协议注入，不冒充真实Codex主动发过这些请求；在真实已初始化child上注入后，检查原请求ID有限回执、无pending/ledger/deliveries、child实际退出且不能重开。写回流被测试截获，避免把虚构request ID送入真实服务端；真实协议工具池与注入证据分开。
- 所有自建真实child/Adapter/假上游均finally等待关闭；关闭child不等于远端停止计费，原Adapter在途结算语义未变。

## 三类对抗性审查

1. 路径与权限误借：非法/遍历/非string、run碰撞与父链接真拒保原；普通列表/workspace附件路径不含probe；双profile正控和原件拒写排除“环境全坏”。借普通workspace路径变异确定红于root不符。
2. 研究能力泄入probe：完整normal字节不变，probe无skills/hooks/约定和Domain tools；真实假上游工具池核验，研究扫描/ledger/闸门spy均0。恢复Domain tools变异确定红于空数组断言。
3. 额外交互授予权限或挂起：逐类有限拒绝、原ID、readonly有限首因、pending0，真实child退出且不可重开；回执写错误仍关闭。把command改accept变异确定红于decline业务断言，不靠导入或超时。

## 冻结交接

目录：killstata_harness/.cache/s02d2c3a-probe-worker-20261114。

- candidate-pin.json（8目标）SHA256：9f6f4c71244430a17fdf7b9149d689fed917895bdfbfab82504242817717619f
- candidate.patch SHA256：8805f469244ddf28a701dc750a35f5c6b78a1e470f9c2bfd7fb4fb74d4af780a
- baseline.json/baseline-check.json固定118真实源；source-before.json/after-verification.json固定121候选源。

Root独审此pin后再精确应用和阶段出口；本片尚不代表Target会计接线、完整自检、审批或Web能力档案。根PLAN/PROGRESS由Root维护，原红/基线未覆盖。

使用skill：test-driven-development、verification-before-completion。
