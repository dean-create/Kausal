# S03b4 Web 提案查看与明确接受

2026-11-14。仅自有source，主树/contract/backend未编辑；组合时只复制已固定后端。未commit/push、安装依赖、真实Provider/token/owner/私有Excel/wholeGate。

## 最终pin

- `../frozen-web-final`，8目标：5生产（api/store/helper/原DataDictionary/新DataDictionaryProposals）与3 test/fixture/e2e。
- `candidate-targets-final.json` SHA256 `f729f8932c481d15fe539e07078a5f3cb003f65bdd3f48fb880866fc75d988f3`。
- `web-final.patch` SHA256 `08e28e49bf2eeff806907fa8dd131630568350d2fd0682f8ca7cdc11b1b06b97`。
- 五生产字节与Root已独审frozen-web-v1完全相同；最后仅E2E生成fixture/真实动画完成采样变化。各before/after SHA在清单；110组合生产源0漂移。
- 后端固定pin见`combined-pins.json`：Root worker manifest `cfa0533a…6f8b`、service manifest `51686093…6f39`；HTTP `a3666607…9331`、worker `13eb3ca9…79d00`、store `a9af3b7f…7c0b3`、tool `742659f5…53293`。

## 实现

模型建议按需列表/完整查看，独立提案资源代次。dictionary.proposed不作废用户字典、不触files刷新/画像；resync作废提案缓存且保原草稿，用户字典gap规则守旧。

逐列/字段显示当前值（含已有本地草稿）与模型建议、model来源和旧baseRevision提示。默认不勾选，只有所选字段合并本地草稿；null/roles[]也须明确选择。原“保存说明”PUT才写用户声明，未选字段/关系不自动接受，旧建议可人工核对，不强迫重生成。

关系建议复用当前关系editor，先GET另一表owned binding/列，失配回unknown，不沿用旧meaning。正在编辑的关系不会被建议按钮覆盖。资料均React文本；无权限/system入口，无新接受API。

## 实际验证与边界

- `initial-red.log`：API/选择helper缺失2原红。
- `unit-v1.log`：新4/22通过，含真正拒绝user伪source/错binding/权限字段/非法roles、摘要上限/错源、越界关系、空选/null/[]选择语义；唯一store fixture验证事件隔离/resync/旧A→B→A。
- `types-v1.log`、`build-v1.log`：Web源strict/build0；`test-types-final.log`：最终新test/fixture/e2e严格0。初次测试严格只缺隔离副本Gateway fflate，补现有workspace node_modules链接后0，未安装依赖。
- `ui.log/json`：唯一UI接受流程首轮9/10，7.483秒，110生产源0漂移，模型请求0。9项包括：model proposal未改active、实际Worker事件保用户脏稿/保存可用、当前值/建议/零默认选择、部分选择仅合并所选、原PUT/user与GET读回未选未知、旧base可核对、375键盘/无横滚、light axe、原件/脚本/零模型。
- UI fixture用owned ready GET的binding/revision调用真实proposeDictionary，再实际g.workers.get(...).dictionaryProposed；无生产test hook。建议含双列关系，用户未选关系，保存后relations仍[]。
- Native read→propose实际链由Root另一个唯一127假上游批次证明（native任务`native-evidence/SUMMARY.json`：3请求，model source，active rev0不变，仅dictionary.proposed，child exit0）。本UI模型0；这是分层组合证据，不冒称同一次Native→UI链。未重跑旧20/20、Native1c或wholeGate。

## 唯一原红的定点收口

首轮dark axe报color-contrast，保原9/10，不冒称全套重跑10/10。已保存本次合成workspace仅查看复现，未重复接受/PUT/Native。

`theme-diagnostic-first.json`实际节点：旧ModelChip的`.max-w-\\[45\\%\\] > .truncate`（deepseek-flash），其背景来自旧Composer `.rounded-3xl`。21个有限CSS过渡正在running，duration150ms/localTime80ms；采样fg#93939e/bg#48484c=2.99，低于4.5。不是新建议节点。

`theme-diagnostic.json`同节点复核记录：过渡中fg rgb147,147,158/bg80,80,84（2.64），过渡完成后bg30,30,35；animations从21到0，dark-settled整页axe=[]，light也[]，模型0。重复采样中的textarea/“先出方案”也是同一个旧Composer背景中间态。最终E2E仅等待真实有限animation.finished（无sleep/无排除/无放宽axe），生产token/Composer/ModelChip均未改。

截图：`dictionary-proposals-light-375.png`/`dictionary-proposals-dark-375.png`为首轮；`proposal-dark-settled.png`为375宽纯查看稳定复核。原860高元素截图下方存在滚动容器裁剪，稳定复核1500高图可见完整建议与关系入口。

诊断脚本最初从.cache目录裸import Playwright失败，原`theme-diagnostic-import-failure.log`保留；仅改到已有apps/web/node_modules入口后执行。一次apply-check错在候选cwd，原日志保留，正确主树cwd的v1检查0。final forward-check时Root已并行接入，因此提示已存在/不再适用；随即只读逐8目标核SHA全部等于final after（main-after-root-apply-observed.json），不是新生产失败。

## 对抗性审查

1. 模型建议自动变user或清原草稿：实际active0不变、事件后用户unit草稿与保存可用；只选meaning、原unit草稿留存，未选roles/observationUnit/year/relations仍未知，只有一笔原PUT。
2. 伪source/错源/过期请求串工作区：实际校验负控均拒；独立进程proposal事件不改变用户字典代次，resync失效提案、旧A事件不提交；列表/detail使用AbortSignal与fresh代次。
3. 恶意文字/未知值/旧提案误确认：实际HTML样式文字仅文本、无img执行；null/[]仅选择后才入草稿，旧base提示后仍可人工逐字段核对；关系仍须现editor核对当前owned他表。

独审：`/root/s03b_dictionary_native_review`（五生产与新4case/Web strict已核），Backend协作：`/root/s04b_snapshot_boot_impl`。skills：test-driven-development、verification-before-completion、playwright。

可交Root精确接入。此片未声称研究语义/识别独立认证，也未代替S05处理授权或全S03b/全部恢复验收。
