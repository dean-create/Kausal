# S09 C2 分支固定代码与缓存

2026-11-16 UTC；已接Gateway三个managed callback→可信source resolver→固定父代码和显式私有缓存→当前child预览/批准/估计。仅本地工程组合，未新增Native/浏览器或真实Provider验收；不能据此称完整S09/Goal结束。

## 最终行为

- 普通workspace保持当前engine。已创建branch用自己private source内父run的完整code snapshot；inventory摘要必须等原basis.code.digest，缺/坏private来源拒绝，不fallback，不改全局paths.engine。
- 只有从已核原preview导出的单组v2 index/frame/step进入branch.sourceFiles白名单；仍沿512MiB/4096文件总限复制，未扫描/复制整个store、Native history、auth、usage或真实owner。旧无cache/旧schema不补签。
- inherited descriptor来自private basis/copy/files SHA，原parent workspace/thread/preview/root保留。原root只是identity，不用于I/O；当前sidecar/报告/receipt/result归child，cache source仅来源事实，不能授child执行权。
- 当前Python仍重核实际env/code/python/完整frame/step/key；只改cluster保留加工，仍新fit。输入或读法变化miss，不复用旧SE/CI；child原本无ledger，parent specId不能执行，当前完整方案确认后才fit。
- source.assert只复核实际使用code/private metadata；允许普通workspace重命名、只影响新thread的约定更新。immutable thread/private parent context/product/branch/basis/code/cache仍核。selected cache异步变化及links拒。
- 原创建/发布readBranchCopy仍全量核所有副本；已创建origin专用readBranchOriginCopy只排除当前活动inputs和对应原.read.json，private原件及其他冻结副本仍核。合法重导入不会破坏固定来源；原确认对新数据失效。
- 历史readCompleted/readDataChangePreview仍只读原固定事实，不依赖live selector。任意自由Python不在“全部固定受控”的声明内。

## 实际证据

- Root integration-final.log：1方法/32断言；复用上轮C1已真fit公开parent（未新增父fit），真实ResearchBranchService+fake thread工厂建立child。让自有live engine变为必错实现并将自有parent clone移走，child仍用private父代码。
- 当前child实际preview_step0/fit0，确认后实际prepare_step0/fit1；重导入改值CSV后实际_step4/fit0。序列[0,0,4]/fit[0,1,0]，且旧spec在新输入上拒、无新增调用。N7，cluster改为id/7组，point coefficients与parent相同，代码SHA两边同46acf3a3…7f08。
- parent/child完整semantic Python规范字节相等、child预览/实际执行规范字节相等；原C1完整fixture bytes未变。之后仅自有child private code被故意改坏，source拒而已完成child历史reader仍成功。
- Root首次feature红为缺source模块；首个实际组合在clone故意损坏的C1旧staging packet时JSON parse失败（0Python/fit），精确修fixture为不解析/重写opaque pair。首次成功1/26后因新增活动输入回归再验1/32，两个成功各1child fit，不是best-of模型取样。
- Root相关77pass/1446断言（7文件）、strict0；相关weighted旧路径另有1fit/2Python，物理N23与统计N46照旧。Root本片合计实际库fit3（两版feature组合+一次相关），真实Provider0/Native0；不混入原模型账。
- author selector初9/99+strict0、重命名/约定原红后单项1/15，cache继承author9/242+strict0与必要旧4项按各pin保留。Root没有重复已绿大套，也没做全Gate绿色声明。
- 独审原3pass/1fail共40断言；唯一P2合法重新导入被origin全清单锁住已实际trashFile→copyIntoInputs复现。Root主树新增回归红→绿1/10，随后原独立脚本不改直接1pass/8断言闭合，无剩余明确待修问题。最终不同pin按源清单记录。

## 三种失败方式及已验结果

1. **静默换代码或偷读parent live。** 改自有live为poison、移走parent仍child private0step/1fit；坏private code/同bytes inode/hardlink/ancestor/marker均拒，无fallback。普通live与原workspace不被全局改写。
2. **父批准冒充child或descriptor串线。** child无ledger时parent specId零exec；descriptor错路径/scope/换callback/源窗口变动拒。parent来源仍parent，本次报告/结果仍child；Plan/取消/历史读分别验。
3. **活动数据变化被冻住或误命中。** 原P2真实重导入红保留；修后原bytes在trash/private原件不变、origin可读、cache entries空，真实加工4步；旧批准拒。创建阶段全量copy核验仍拒活动副本不符，未放松private/hash/用户确认。

## 证据与未验

- Root命令、红绿、原始结果、最终pin：H/.cache/s09-branch-cache-root-20261116/及INTEGRATION.json指向的独立data。相关77中HTTP负控明确0models/worker.rpc空，已关闭Bun listeners；本片无浏览器/Native资源遗留。
- author `.cache/s09-inherited-prefix-20261116/`、`.cache/s09-branch-managed-source-20261116/`；独审`.cache/s09-branch-cache-review-20261116/`的SUMMARY/REVIEW-CLOSURE-PINS。Root修active origin时只改source/controller与新增test，原独立红未覆盖。
- parent旧代码在当前Native/真实Provider全链、此新pin的Web走查、同源完整阶段Gate仍待最终合并。此前D浏览器证据仅其旧pin；不能外推成C2 Native验收。完整Goal S00–S12及S02/S06/S07/平台/真实DeepSeek残项保留。
- 真实owner保持seq39/known34520/5unknown/预留5020480停排，未试新model/Provider、未重试/换owner或应用真实候选。

工具：skills test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review；subagents branch_managed_source、inherited_prefix_cache、branch_cache_review。下一片method_package_prepare仅只读准备，未运行产品测试。无MCP调用。
