# S03a3 wire-v1 独立审查

2026-11-14。固定九目标未发现剩余明确实害或阻断项；可继续真实fixture-v2与Python/HTTP/UI整合。此结论仅覆盖wire-v1，不替代Reader修复、真实计算、浏览器或完整Gateway验收。

候选patch SHA `05de3db4c1aad4ab602d2367a40529edc7e12cbd33a2a5f378ee8ca983a7c1cb`；目标逐项SHA在pinned-candidate.json。独立复制1347源/公开资产，原文件与九目标前后0漂移；新增加独立test和strict配置均仅在本cache。Root/作者/主树未修改。

## 实际证据

- 独立5例＋作者原30合跑：35通过、0失败、377断言、0.755秒；新增独立57断言。完整argv/cwd/白名单env/退出码见independent-final-command.json与日志。
- 正负Int64两端的手工JSON经受控executor→Gateway→JSON.parse→Web，top/key的十进制串不变；用实际dt/dd标签提取核对min/max，而非只搜整页出现数字。大median等明确近似字段仍合法。
- top/key/min/max的裸unsafe、超界、截断标签、50k长token、+号/前导零/-0/安全整数冒充integer，以及原始JSON中的1e999/NaN，均实际拒绝。规范正负unsafe和Int64两端正对照均通过。
- 按列投影省globalwarnings，但precisionPreservedAsText的原因/计数和原整数文本仍通过client并在HTML显示；未认证来源/研究权限不提升。
- 两个预定单点变异都业务红：允许安全整数冒充integer时规范域断言失败；字符串极值转Number显示时具体min/max断言失败。源码随后按原bytes恢复；见mutations.json及两原日志。
- 额外strict含独立test最终exit0，48.720秒；见strict-final-command.json。首轮仅自有fetch mock缺preconnect的cast报TS2352，改为沿现测试的unknown cast后通过；生产九目标未变，原失败保留。

## 三种失败方式与验证

1. Python修好了但JSON/UI再次丢末位：signed Int64原始串、BigInt手工oracle、具体极值markup均核对；Number渲染变异必红。
2. 畸形数字被精确标签接受：真实Gateway、client、纯契约三层正反对照；不是只断言helper返回值。超长输入先有限regex筛除，不创建无界BigInt。
3. 定点列隐藏精度降级或升级来源：实际column投影后结构化原因仍可见，global原细节省略；sourceAuthentication仍unverified，任何研究处理权限都未增加。

## 边界与早期错误

独立fixture最初放Gateway目录，React不在其依赖解析链，产生Cannot find package错误；原independent.log保留。只将自有测试移到已有Web测试布局并改相对import后再跑通过，没有安装依赖或改候选生产代码。原构造代码保留为initial-independent-test-with-react-resolution-error.ts。不是产品缺陷或业务红。

当前v1的Web fixture由Root手动迁schema字段；其后Root会用真实v2引擎再生，版本/hash预期变化须单独核对。本文未将旧fixture宣称真实当前计算，也未重跑无变化的完整门禁。未读取token/真实owner/私有Excel、未发Provider、未开浏览器、未安装/commit/push。

使用skills：requesting-code-review、verification-before-completion；subagent s03a_integer_wire_review（本独审），未再派agent或调用MCP。

## 后续真实fixture的有限复核

Root实际v2再生fixture SHA `3112c5d139743d8c11ebc87171fe77a5df830c895a1f9501e9f7044a1769f669`。相对本审查固定v1，full/sample的table/scope/columns/keyCandidates/timeCoverage/suspicions/readDiagnostics按值完全相同；仅effectiveReadSpec.rules的rawCells/conversion和readSpecHash共六路径改变，符合规则v2。详fixture-v2-observed.json。新真实HTTP/UI脚本由Root另验，本审查未将其算通过。
