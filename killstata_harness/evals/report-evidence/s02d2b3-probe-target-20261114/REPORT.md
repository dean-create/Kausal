# S02d2b3 固定 ProbeTarget：隔离候选

状态：候选完成，尚未独审/应用真实树。真实 Provider、真实 Codex/CLI、Adapter/Worker/controller/HTTP route/Store.begin 调用均为0；本次运行身份回归只执行自有合成 launcher/native。

## 改动与边界

8个目标文件：新增probe-target.ts、gateway-experiment.ts及2个测试；settings抽无key resolver，HTTP仅type import/re-export，runtime-identity及其fixture加入4个实际新增来源。完整patch与SHA见candidate.patch、candidate-pin.json；共享规则/业务/依赖与真实树不写入。

- metadata仅输出availability/bindingId/providerId/modelId或有限reasonCode；普通路径只走config与credential info，先核Runtime。capture验证预期64hex及当前metadata之后才取key，并重核路由/代次/Runtime。
- binding覆盖实际Adapter字符串拼接endpoint（完整query）、精确provider/model、有效协议/图片默认值、规范extraBody、全部Runtime事实、probeVersion和凭据代次。摘要描述不含key、keyhash、accounting或物理路径；排序仅用于绑定。
- 私有Upstream按原字段缺省/undefined/键序深拷贝并冻结；extraBody限制原生有限JSON、16KiB/depth16/nodes4096，拒getter/toJSON/子类/非有限值/受控覆盖与明确凭据或原型字段。其它值仍要求可信调用者提供非秘密协议数据，不声称能识别任意字段中的秘密。
- 实验分支始终先行，无普通settings/key读取；保原accounting同引用、原controlDir deniedRoots。source构造时固定注入context，观察Upstream/key/accounting成员/controlDir变化即永久失效。私有key只比较，不参与摘要。
- isCurrent同步，观察不匹配后旧capture粘性false；source仅用常量空间的观察revision，不保旧capture集合。重新capture普通配置是明确操作；实验source不能认新的注入上下文。
- 可选experiment显式undefined等同省略，null/坏对象不得fallback；凭据沿d2b1非空不透明原值，不额外trim或重定义格式。

## 已运行证据

所有Bun/Node测试命令使用env -i、自有HOME、明确PATH（Bun、Node、/usr/bin、/bin），未安装依赖。

- 原red.log、baseline.json、baseline-tests.log未覆盖。续跑red-resume.log实证stub为20 fail；新异常/数组子类/可选undefined/不透明key红例分别保留。
- related-final-opaque.log：106 pass / 0 fail / 825 assertions，10文件，24.88秒。含普通settings/probe credentials/providers、Target/config、catalog、SDK identity/process-env与运行身份合成正反例。
- types-final.log：strict TypeScript exit0。隔离tsconfig仅把fflate类型映射到原已安装本地依赖；未加依赖。首轮缺映射与数组子类测试构造签名错误保留在前序types日志，最终已关。
- mutations-result-final.json：4个隔离变异均exit1，日志实际命中对应业务断言（不是导入/启动失败）。
- git apply --check --directory=killstata_harness：exit0，只校验未应用。
- after-verification.json：候选55源前后0漂移、真实51基线0漂移。candidate-pin.json固定8目标；source-pin.json固定55源；baseline-check.json同时核非目标副本与新路径无冲突。

## 对抗性审查：可能失败及验证

1. query或协议/runtime事实没进绑定，使旧能力被错误复用：原query/model/protocol/image/extraBody及全部Runtime/probeVersion测试验证；移除query变异确定失败。
2. 捕获期间换凭据/路由或恢复旧值使旧目标复活：capture中旋转凭据反例、配置/凭据/Runtime粘性失效、metadata观察后恢复均过；撤粘性判断变异确定失败。异常只有限返回，不能透原error或secret。
3. 实验探针读普通key、克隆会计对象或接受新的获批上下文：普通读取0、accounting严格同ref、控制scope、Upstream/key/会计成员/controlDir变化与深冻wire对照均过；克隆accounting变异确定失败。
4. DEV遗漏新Target配置代码导致身份仍有效：4源分别缺失/改写测试过；删DEV四项变异确定失败。

## 未覆盖与交接

完整settings.test需要真实Codex对fake上游，按本子任务CLI禁令留Root；未运行真实初始化、真实模型、私有Excel、Web/native UI或研究测试。请求前Adapter guard、SDK.serverVersion交叉核、controller/HTTP/Web仍属后续切片，本片不能宣称已阻止真实上游请求或完成自检/预算批准。

Root独审通过后，须先核51基线与8候选pin，再精确应用并运行授权的真实树回归；根PLAN/PROGRESS由Root独占更新。未commit/push/发布。

使用skill：test-driven-development、verification-before-completion。未调用MCP或下级subagent。
