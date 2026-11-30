# S04b2 execution 参数层独立审查

结论：原1个已复现P2已在v2精确修订中关闭；本范围无剩余实证阻断，可交Root串行接入。未改主树、候选或公共contract；只写本review目录。完整三目标diff已读，真实Worker仍弹同卡再confirm，未接worker skip。

## v2定点关闭

- patch `66355e7ab6fb0e00bd6104dc26cfda60bf443d2b9476941836e85583e7c81b55`；ledger `4d512ccf54d8dd64fb8c9bb003bb48397d210ace06a4b42db66bf27082aab3da`；test `9c44d2ffb61d823bcd4142249091825ec6f8293c83236bdbe0497d0f34d8d155`；module/共享类型不变。
- 已读v1→v2全部diff：execution卡x/controls/FE/cluster用JSON数组，legacy分支保原。新增作者回归只覆盖此问题。
- 独立仅用完全相同的原失败测试转绿：1 pass/0 fail/2 expect，2项过滤，exit0/26ms；不重整套、不增反例。原review test前后同SHA。
- 新10条pin核准且前后0漂移；`evidence-v2/{pins-before,pins-after,argv,result}.json`与`original-repro.log`保实际结果。v1红例与报告下文保留。

## 原P2：角色数组在确认卡中失去边界（已关闭）

- 位置：候选 `apps/gateway/src/ledger.ts:137–138`，`specCard`沿用`join("、")`。
- 反例：合法`explanatory=["x、z"]`与`explanatory=["x","z"]`均经`parseMainSpec`接受；前者是一列，后者是两列，但整张`specCard`完全相同。固定效应、controls、cluster同样使用该表示。
- 影响：execution按完整真实列名继承本卡角色，用户却看不到数组边界；实质不同的估计规格可能以同一张可见卡获确认，违反本片精确展示/确认目标。
- 实证：`source/apps/gateway/test/execution-plan-review.test.ts:25`真红；`evidence/targeted.log`保留完整实际卡。
- 建议：仅execution卡的角色列表改用JSON数组或逐项带引号形式，legacy卡原格式保持；同一反例转绿即可，不扩研究矩阵。

## 单轮验证

- 精确patch：`6a91485d85403f00f17229f620aaa38ab2d22115803493a93279580ff6545853`。
- module `e4374731a14d25a7bed3d3bbdb44d011ad86c9cbe1b13cb8325d89679e8b8a0d`；ledger `ddd2eb0134ad072d9e2614bb002193079db6e567c43cbd8e338b2437d4f7c9a7`；author test `0178ee2fdd9c24ceb49f4dfeef833599e5683f3e4950e56dd77a7ad83a922d0a`。
- patch/三候选/三主树before/三共享类型共10条pin核准，前后0漂移；own三目标等于候选。详`evidence/pins-before.json`、`pins-after.json`。
- 作者原7项73断言全过；独立仅3类直接反例，2过1红；合计9 pass/1 fail/87 expect，进程exit1，37ms。strict含候选与两test文件exit0，567ms。
- 完整argv/cwd：`evidence/argv.json`；实际隔离env仅PATH/TMPDIR/KILLSTATA_DATA_DIR/RUNTIME_DIR/PYTHON：`evidence/env.json`，没有继承Provider/key/owner环境。

## 三类对抗与边界

1. 非法值可能被默认吞掉：独立未知SSC/权重、未来帧、JSON unsafe整数、非法ISO日期均真拒；作者原精确Int64/异名键/枚举反例亦过。
2. 参数规范化或显示可能漏有效语义：默认、步骤、单位及末控制项原断言过；新增角色数组边界反例失败，见上述P2。
3. 同义复用可能篡改历史或借旧卡：on→同名leftOn/rightOn复用原decision且账本原字节不变；异名映射实质变化在同毫秒生成新ID、旧记录不改，不能借更早卡复用；原turn保持。

本片只是参数批准，未做服务端input/read/预演绑定、prepared、实际runner/来源认证/D3严格交付。sample/inference自由说明未解析，不据此称功能匹配；模型自写SHA不获来源认证。真实浏览器未验；现UI源码逐行map只作静态证据。Root接入时仍须登记新模块到RuntimeIdentity来源清单。

0 Native/研究Python/Provider/owner/token/私有Excel/依赖安装/wholeGate/commit/push。使用skill：`verification-before-completion`；未用MCP或额外subagent。无相关记忆命中。
