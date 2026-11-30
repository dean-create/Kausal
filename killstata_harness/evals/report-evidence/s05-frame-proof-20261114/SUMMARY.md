# S05 A1：全帧内容与身份分开绑定

主树新增 `engine/src/killstata_econometrics_engine/data_changes.py` 和 `engine/tests/test_data_changes.py`。纯 `fingerprint_frame` 返回全列名称/顺序/dtype、完整非身份值 contentHash 及既有 lineage。上层须比较完整 proof；仅比较 contentHash 会漏掉身份变化。原 frame/index/attrs 均不改。

主树一次定向：`targeted-main.log` **13 passed / 24 subtests passed**，产品 Python、依赖来自当前主树，HOME/TMP/MPL/NUMBA(jit-cache)等均在本证据目录。未重跑旧 lineage。CAS 新文件/依赖 SHA 见 `integration.json`。

独审另运行一次自有 4 测试、全部 OK：真实合成 CSV 经当前 reader 到 proof，signed64 与超界保文本、长文本尾部、float64 bits/NaN payload、相邻 ns/时区/fold、坏对象/dtype拒绝、原文件与 frame 不变；依赖/候选前后零漂移。见 `.cache/s05-frame-proof-review-20261114/REVIEW.md`。

三类对抗检查：
1. 同 N 同 ID 换值：lineage不变、contentHash必须改变；作者删 digest.update 的隔离 mutant 确实失败。
2. 丢精度/类型/顺序：独立手写 hash oracle通过；相邻大整数不经float，长UTF8不截断，正负零/NaN payload/日期精度和dtype/列行顺序区分。
3. 坏输入或身份伪造：Unknown.__str__毒丸及不支持对象/dtype、无效UTF8、重复/坏lineage真拒；成功/失败后完整frame不变。

限制：仅纯字节证据，还没有 observer、统计预览、批准/fit前比较或Web接线。pytz/自定义时区/未知dtype明确拒绝；不是通用任意Python对象序列化，也不认证来源、研究正确性或权限。拟合/Native/Provider/真实数据读取均0。

下一A2在原 prepare_managed_data 上增加仅内部 observer，沿同一四操作采集独立预览统计/proof；原返回结构和run.observed.steps exact字段保持。之后再接Gateway私有批准/重放与Web。
