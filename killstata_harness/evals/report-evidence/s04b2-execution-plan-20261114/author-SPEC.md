# S04b2 参数确认切片（v2候选已实现，未接主树）

Root公共`ExecutionPlan`为唯一定义；候选仅三目标：execution-plan.ts、ledger.ts、新execution-plan.test.ts。DTO-proposal.ts现同步Root已落类型，初稿已被其取代。
reads与有序merge/filter/winsor/unit→data→固定PF0.60 OLS/FE参数；merge输入on简写归一为leftOn/rightOn，异名键完整对应。处理指令不从字典/资料产生权限。
runtime parser拒绝未知字段/未知枚举、坏帧引用、重复项、错cluster/vcov、裸unsafe integer、坏Int64/日期、错类型/非有限数、超限；不截断真实列名。
typed integer复用isDataProfileInteger（只Int64范围且超JS安全整数的规范十进制）；安全整数用number；typed date只YYYY-MM-DD有效日历日，原始string不猜日期。
model缺省明确展开intercept=true、weights=null、SSC实际函数默认true/nonnested/true/min、fixef_rm=singleton、collin_tol=1e-9；vcov必须显式。选项未知拒绝，null仅无权重；无FE/非聚类的不适用口径卡中标明。
卡完整展示所有输入/每一步/单位/权重/协方差/SSC/样本与共线处理，原30控制项无截断；UI当前真实源码逐项map，无slice（本片未浏览器验证）。说明文字不解析，不声称与显式参数语义等价。
确认只归一参数默认与说明空白；真实列名原字节保留。reusableMainSpec仅比较本thread当前user卡；confirm同义不写账、实质变更用随机nonce的既有decision.id，revision约定1，不建revision平台。
同毫秒不同设定不覆盖旧卡，currentMainSpec同时间取后追加；旧execution缺失卡保持原读取/自由Python路径。
**Root决定：本轮不将reusableMainSpec接worker弹卡前跳过。** 尚无服务端输入/读法/预演锚点，此helper不是execution-ready，不允许据此复用完整处理批准；下一prepared/source绑定后再接。
未实现：数据真实读取/预览/执行、source/read绑定、私有run完成回执、来源认证、D3严格交付、科学判断。不能把计划确认或本测试绿色算S04b2完成。

## 验证与对抗

原实现5项失败已留evidence/red.log；v1为7项/73断言。独审P2列数组显示碰撞同例在v1真实红，v2同例1项/2断言绿，相关最终8项/80断言通过、strict类型检查退出0；不跑旧ledger Native集成/Provider/研究测试/wholeGate。
1. 伪参数或不精确条件获确认：未知字段、裸unsafe数字、越界/非规范Int64、坏日期、未知比较器、坏帧引用均真实抛错；对原文件版本这些拒绝断言原红。
2. 卡显示遗漏影响用户决定：四种步骤/异名键、权重、unit元→万元、所有SSC默认、最后c29及不适用说明均实际断言；未验真实浏览器显示。
3. 同义重跑多确认/同毫秒篡改历史：原实现重复confirm改turn归属已红；候选保持账本原字节，同毫秒新设定生成新ID且不借更早卡复用。来源变更失效仍属下一片。

candidate.patch只三目标，candidate-targets.json含before/after与共享类型pin；source其它入口是只读主树链接，未改依赖。正式接入须Root先核beforeSHA，并补DEV/runtime source fingerprint的新模块（Root主树独占）。
本片使用skill：test-driven-development、verification-before-completion；未用MCP/额外subagent。未真实Python/Native/Provider/安装/commit/push。

独审P2已最小修：仅execution卡的核心x/controls/FE/cluster角色数组改JSON数组展示，保每列原样引号与数组边界，legacy展示不变；单列["x、z"]与两列["x","z"]可区分。v1补丁/pin保存在v1/，红绿日志在evidence/card-collision-{red,green}.log。skill另用systematic-debugging。
