# S04b1c caller候选（未接主树）

范围九目标：workspaces/codex-home/worker/conventions、runtime来源清单/fixture、新thread-instructions.test，以及两处既有fake RPC的UUID夹具。pure instruction-snapshots由独立作者实现，只作精确依赖，不入本片patch；候选与依赖SHA见candidate-targets.json，source为不可变evidence/frozen。

## 已实现

- 新workspace在发布workspace.json前固定实际developer基础文本和约定wrapper。原developer模板literal字节不变，contextDigest与productDigest独立；原UI读取兼容，实际请求严格读取有界原始UTF8，不静默吞错误。Raw原文与trim后渲染分开。
- createThread在任何await/RPC前一次冻结raw约定和实际base/developer，原生返回ID后私有bind，成功才loaded/registerFresh。当前context存在而receipt缺失时load/fork拒绝；这同时覆盖落盘失败孤儿和重建Worker，不新增内存失败状态。context也缺的legacy只用通用resume/fork参数，不传live base/developer、不补签。
- cold load恢复原final文本；fork仍省略developer让native继承父实际指令，但按父receipt给child绑定原base/developer/约定/parent。native真实messages是否确实继承由独审的一次loopback链验证，作者未先行宣称完成。
- 决定引文仅用该thread receipt.conventionsText；legacy缺receipt用空串，不借当前约定授convention，用户消息/回答仍原核。坏receipt落入既有syncLedger有限失败路径，不变更verifyQuote或其它决定规则。
- probe完全跳过普通context/thread收据；新增instruction-snapshots进入runtime DEV与同构fake清单。仅把两处normal fake线程ID从synthetic-thread改canonical UUID，原断言不变。

## 必要证据

- 旧caller五项业务红：ensure窗口读到B、坏UTF8未拒、当前/重建孤儿可跑、bind从未写、legacy被live覆盖；original-caller-red.log保留。
- 新ledger原红实际A=model_default/B=convention；用户原话C=user正控不变。quote-original-red.log保留；最小替换收据输入后通过，通用ledger未改。
- 新6unit＋旧boot5共11/0/81断言；probe原wire选1/0/7；新runtime来源缺失/改写直接正反1/0/6；原H6同worker V1/V2及公共不泄露选2/0/12。原始日志与argv/白名单env/退出码在evidence，不跑全Gateway/Python/Web/真实Provider。
- strict首次仅lstatSync ReturnType带undefined的类型错误，改为显式Stats后strict0。实际转译JS逐字节相同，不重复运行已经不变的行为门禁；原exit2保留。源前后漂移和type-only证明见verification.json/strict-type-only-proof.json。

## 三类对抗与剩余验收

1. 私有记录A而请求B：unit在ensure挂起时改约定B，实际thread/start参数和raw记录仍A；已loaded再turn不重写receipt。新增cold-resume/fork真实messages矩阵仅由独审一次loopback链执行，待报告后Root结合验收。
2. 写败/缺/坏/foreign记录降成legacy：当前context marker使当前和重建Worker均拒resume/fork/turn；bind失败无loaded/usage登记，原生孤儿不删。Legacy确实缺ctx/receipt时仍通用参数兼容，不借live授版本。
3. 约定或授权串线/泄漏：坏UTF8和超限在RPC前拒绝；空raw hash明确；A/B引文真实来源反例关闭，用户原话正控保。原H6已核公开API/events/logs/outputs不含约定；独审还将真实research档案验证sidecar拒读及输出可读正控。

未安装、未读真实owner/token/私有Excel、未commit/push，未改主树/contract/旧Core/Codex。技能：test-driven-development、verification-before-completion。独立native验收由s04b_thread_instruction_review执行，不能冒称作者已跑该新增链或科学来源认证。
