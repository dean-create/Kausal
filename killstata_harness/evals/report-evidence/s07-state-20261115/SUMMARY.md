# S07 A：只读研究事实（进行中）

2026-11-15，目标仍完整S00–S12。规格`docs/research-state.md`，当前不是整个S07恢复/幂等或真实DeepSeek验收完成。

- collector/ref reader两文件已CAS。主树18方法/126断言通过，同源snapshot/hash与typed locator、scope-first、原ID追加历史不误废/同ID改文拒、注入不授权、文件/祖先链接/TOCTOU、16KiB摘要/64KiB分页均有负控；private派生cache0600不作第二权威。usage/字典绑定缺适配先unknown，不调用有写副作用reader。
- 独审复现mtime小数P2：实际scanResults保存1700000000123.456，整数校验令整摘要400；仅一行改finite nonnegative number、不round原数据，真实producer回归1/15且NaN/Inf/string/null/negative拒。原独立4pass/1fail/33expect保留，静态闭合核13依赖/新SHA。[原红与闭合](../../../.cache/s07-state-core-review-20261115/P2-closed.md)
- Worker两文件已CAS，固定原RPC/thread/actualturn，await前后及精确serverRequest/resolved取消；主树新13+旧8共21方法/203断言通过，C1/C2原代码保留。可信channel补丁四行分model/http，同一service parser；model页≤4000，HTTP页可≤12000。额外1/10含伪channel拒，不复制runtime parser。
- Worker独审87pins0漂移、假RPC迟到/执行/usage毒丸0；HTTP/UI补审98pins不变，独立1方法真实共享service/parser+实际Gateway回调与hooks替身，wrong thread/hash/channel/取消/页面迟到受控，HTTP12000/模型4000原文分页皆核。无Native/网络/engine，不冒充真实端到端。[审查](../../../.cache/s07-state-integration-review-20261115/REPORT.md)
- Root已接同源GET thread research-state与refs（严格query/重复参数/数值），原认证/Host/Origin/scope不变；前端“研究事实”tab与原记录分页已写，SSR/API3/25、HTTP+tests limitedstrict0、Web tsc/vite build0。最新小接线未做真实Web可见验收，不能把静态渲染当实际用户行为。
- 运行能力实测独立记录：锁定npm Native0.166.0，原thread cold resume.dynamicTools RPC成功但实际模型仍旧tool，新thread同新tool正控可见，原指令/历史不变。累计3本机假请求/Provider0/tool0，synthetic known39/unknown0/outstanding0，PID82091/83098均exit0；首unsubscribe仪表错被诊断为异步卸载已保留。[证据](../../../.cache/s07-native-tool-probe-20261115/FINAL.md)

真实新thread工具/HTTP联验已通过：Native0.166.0实际接受strict oneOf/additionalProperties schema，原tool call summary后第二实际上游body收到正确workspace/thread/actualturn/ref/warnings。模型与两次HTTP summary同一snapshot及三cutoff，原user item定点SHA读回一致；11个HTTP错scope/hash/query/method/认证/Origin/Host负控确拒，self tool项排除。仅2本机假请求/Provider0/researchPython0/model command0；8次service各14保护源不变，88pins不变，trusted StopHook真实完成（不称全局子进程0），Native93268 exit0及监听/SSE全部关闭，合成known26/unknown0/outstanding0。[实际证据](../../../.cache/s07-native-state-20261115/SUMMARY.md)。原3请求probe与此前真实Provider费用账不混算。

边界：legacy答案没有turn/item/rpc原出处不回填；未冻结被覆盖过程全文unknown；completed实际读取与读取确认SHA区分；原指令/技能版本不从live补拍；当前user规格不等于可执行许可；恢复重复run与新精确答案回执、只读画像/字典和压缩/重启/fork组合均留B/C。

三类对抗风险：错scope/来源注入授权→typed ref/scope/hash与无授权负控；混版本/文件替换→原ID/原bytes及409；只读副作用/超量→exec/usage毒丸和有界输出。Native/schema/共享collector与HTTP同源已验，真实Web事实面板仍待只读补验，再B/C与S08–S12，不把局部阶段当整个Goal完成。
