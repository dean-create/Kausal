# S07 B：统一事实摘要与精确读回

2026-11-15，三目标SHA CAS接入后，主树研究事实+既存画像两文件32pass/0fail/242断言，limited strict退出0。不是全项目门禁或真实Provider验收。

- 同一个ResearchStateService/tool/HTTP现在消费新回答received/dispatch、已有profile与当前字典。原turn/item/call有才记录，缺失null，内容trust=data；legacy裁剪回答仍unknown，不补签。当前字典revision不回填历史run。
- 原回答ref绑定该interaction原bytes，追加其它回答不令原ref失效；新增dispatch会让旧截点拒绝，刷新后读新记录。原列表128条/8MiB，有明确omitted和UUID索引，不打开未选历史大文件。
- 画像缺私有receipt或当前绑定stale明确unknown；已损坏profile不借stale藏成缺失。只调用纯读API；get毒丸未命中，内部目录不输出给模型/Web，当前0revision仍unconfirmed。
- 独审实际复现“最后async检查后calculator改变仍ready”P2，新增同步assertCalculatorCurrent；调用方await结束后同步finalize计算器/原文件/目录，再scope/volatile核验。独立原失败脚本未改，修后1pass/4断言并实际state_changed，已闭合。
- 三种失败方式：错scope或追加后串原文→原ref与错thread负控；读事实意外执行/写账→get/usage read-list毒丸及原文件SHA；async版本漂移→原文件副本真实变化的原红/独立闭合。详情见审查报告。
- 测试夹具BASE改为Harness/.cache，阻止该测试在主树运行时写到项目外；未删除已有外部目录。

证据：`.cache/s07-state-b-main-20261115/{collector-gate.log,collector-strict.log}`；作者`.cache/s07-state-b-collector-20261115/{REPORT.md,MANIFEST.json,candidate.patch,ROOT-APPLIED.json}`；独审`.cache/s07-state-b-collector-review-20261115/{REPORT.md,directed.log,calculator-red.log,calculator-final-green.log,pins.calculator-final.after.json}`。独审其它新组合9pass/76断言，只重跑原失败1方法，不重复绿色整套。

本片无Native/Provider/研究Python/浏览器；合成executor只写测试profile，不能当真实计算验收。之前Web面板实测与基础API证据保留原pin。下一S07 C按`.cache/s07-recovery-design-20261115/DESIGN.md`准备最多8假请求的实际compact/冷重启/fork/unknown预算组合；driver只准备，尚未执行。长输出浏览器分页、自动压缩和真实短/长DeepSeek对照仍待，整个S07/Goal未完成。
