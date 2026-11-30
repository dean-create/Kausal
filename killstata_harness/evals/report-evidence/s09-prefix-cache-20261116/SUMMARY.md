# S09 C1 同工作区真实前缀缓存

2026-11-16 UTC。已接Node可信私有索引→readonly暂存→Python真实restore→原严格预览/批准/实际估计；跨研究分支的cache与parent代码selector仍待，不以本片代替完整S09或Goal。

## 行为与实际边界

- 相同thread、输入字节/读法/处理前缀、固定代码/Python与实际环境匹配才复用。before仍按当前数据重算，frame完整值/dtype/联合lineage读回校验，after仍重算，原semantic preview结构/严格比较不放宽。原始源哈希与reader仍运行，不能称整条数据链零计算。
- Python只向本次repro写computed packet和原生semantic step两文件；Node用固定CLI stdout绑定report SHA，再核两文件SHA/原private preview/身份后独占写private index。模型不给cache路径/许可，不把cached source变成批准。
- v2把原Python step bytes作为独立文件：保留统计10.0/20.0与整数值cutoff，避免Node JSON重序列化丢类型造成误拒。FramePacket/原preview/原completed版本不变，旧无sidecar及无report冷引擎兼容；computed/uncached未知用null，不记成0。
- 每组最多30步/61文件、frame+step暂存及组总64MiB（含reused），store64组/512MiB。超限新步骤继续实际computed但uncached，不让缓存容量阻止正常研究；不自动删除旧文件。
- cache计数随受管run工具结果返回；原完整卡/只确认实变、Plan/取消/当前RPC/thread/turn/结果发布门禁保持。cache旁证独立，不参与原semantic preview，不伪造研究完成。

## 源码与验证

改动：新engine prefix_cache.py，managed_data内部_restore_step、data_changes observer、两个固定CLI；新Node prefix-cache.ts、data-changes.ts/managed-run.ts两caller；新3组测试。公共HTTP/contract/Web无改动，本片没有Native或浏览器检查，不声称覆盖新Native回合。

- Root真Node/Python integration-v2.log：1方法/20断言，实际五阶段_step=[4,0,1,0,4]、fit=[0,0,0,1,0]。第一次完整四步→同方案新scope零加工且完整previewDigest不变→只改末步只加工1步→原确认后实际fit重用4步/输入lineage等approved preview/N7→改原CSV重新加工4步。源码/data全部项目内独立夹具；合成批准不授真实候选权限。
- 实际已保存字节另核：cold/warm完整semantic的Python规范字节SHA同为f5abbf66…fd88；确认后与actual执行同为7fcc8f14…3480。不是仅JS数值投影相等，且未增加拟合；原证据SEMANTIC-BYTES-PROOF.json。
- Root相关TS：42pass/754断言、strict0；含旧weighted FE实际2 Python/1fit，物理N23与fweights统计N46继续分开、原拒绝/取消/字段门禁通过。与integration合计本轮Root实际库fit2，不能把它们混入真实Provider用量。
- Root最终新Python：原命令12pass/33子例、2 CLI失败因测试子进程缺tests import路径；精准改测试env自行加入绝对tests目录，未改产品环境，随后只重跑两失败CLI，2pass/12deselected。首次原日志保留，不称最初整批全绿。author相关61/168为旧pin，v2定向14/33及Node6/96+4/30按各pin记录，不叠加当整套绿。
- 独审最终11文件pin匹配：新增Node3/19、Python1方法；旧3Python负控原pin保留不重跑。ready残留原例已闭合；最后Root测试import路径修仅测试文件，生产11文件除该test pin均保持。没有发现待修的明确产品问题。

## 原红、修正与三种失败方式

1. **缓存字面量/帧被重写或同N错数据。** 原combined cold成功/warm在prefixCache.step.before拒；Root差分已证Node把q25=10.0/median=20.0变成int。v2不放宽_same，用双文件保bytes；实际Node往返4→0→1与fit已过。独审保10.0/20.0 bytes，同值异dtype/联合lineage不误用；输入变化4步重算。
2. **旁证伪造或取消使未验收预览就绪。** 先前caller先写ready再finish，独审篡改stdout report SHA实际留下ready（未证实产品授权绕过，Worker prepare失败不发卡）。现先stage.validate，无副作用核report/两SHA，之后才ready和group；原例已闭合。暂存step/frame变动Node/Python拒绝，_step0且无report；旧坏cache miss与已准入后篡改stop分开。Plan/取消旧scope不注册新index。
3. **资源或形状错误打断合法运行。** 原manager未将reused计入64MiB，已保原红并修为pair总额；真实小阈值超限后末步uncached而semantic正确。Root caller曾把实际semantic文件当.preview envelope，独审指出后用既有真实FE字节确证并改一行，未额外跑已知坏fit，也不虚构修前fullfit红；最终新真实fit验证该接线。测试子进程import失败也独立保留并修fixture。

## 出处与后续

原始命令/红绿/组合与最终pins：H/.cache/s09-prefix-root-20261116/；两author在.cache/s09-prefix-engine-20261116和.cache/s09-prefix-store-20261116；独审.cache/s09-prefix-review-20261116/REVIEW.md。完整共享规格为.cache/s09-prefix-protocol-20261116/SPEC.md v2，v1原文另存。

现缓存仅同workspace/thread。下一接parent固定代码selector及显式私有branch cache复制，再做两分支复用/源与读法/环境失效及同源阶段验收。其他S00–S12缺口不丢；GLM首401后真实owner保持seq39/known34520/5unknown/预留5020480停排，不重试/换owner。缓存减少加工步骤的证据不等于整体耗时必降，也不证明科学识别成立。

工具：skills test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review；subagents prefix_cache_engine、prefix_cache_store、prefix_cache_review。无MCP/真实Provider/Native/浏览器调用。
