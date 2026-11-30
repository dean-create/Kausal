# S11 B1/B2：去重执行观察与选定证据分组

B1沿同一outcomes文件增加闭字段v2观察行，复用原Core item、RPC request、upstream request和turn身份；旧四类行/原字节/RPC回复、权限、取消、用量与额度结算保持。实际指令快照与运行端报告版本在提交点记录，缺历史来源不拿live仓库补签；请求模型只存指纹，路由仅观察值，不认证权重。

新记录器有2MiB/10000行/16KiB行限额和末尾gap预留；失败不阻断研究，窗口永久partial，不能因后写成功恢复complete。重复按原身份去重，同ID不同内容冲突不挑赢家。只读诊断分开legacy记录行与唯一已观察事件；未知/缺sent/未结算/溢出不补零。默认export仍不含私有来源ID、模型/endpoint指纹、约定/context摘要或正文。

Root发现初版每条写入全量扫描历史：500合成行176890B耗721ms，前20均值0.38ms/末20均值2.64ms，原结果保留。最小修订加最多8文件派生索引，每次仍核同FD完整stat与父目录；连续12次自写历史读取24→0，外部改写/旧行追加/inode替换/失败恢复/淘汰均重读。未以盲缓存替代校验，也未重复时延批次宣称倍数改善。

B2新增`mine.py --grouped-v2 selection.json`与独立stdlib模块。显式选root、各文件path/SHA及sourceDirectory，核完整score-v2、Ref、清单、可选私有执行记录、scorer/oracle/schema实际字节；不运行所选代码/评分器或读取live owner/key。按请求模型/路由、已核执行版本、评分器、任务类型分组，缺来源独立unknown，实际消费/context/已知小计/预留分栏，公开仅稳定aliases/固定码/程序版本与统计。旧库函数原样，旧CLI需`--legacy`；候选lever未知且proposalEligible=false，D3不升格原因复现，不授予eval/apply权限。

实际验证按版本分列：

| 范围 | 结果 |
| --- | --- |
| B1初模块/Worker | 新11项/103断言；首红与类型收窄红保留 |
| B1索引修订 | 窄1项/37断言，原11绿不重复 |
| 主树相关组合 | 27 pass / 304断言，含A读端接线及真实本机Adapter owner顺序负控 |
| 类型与前端 | 后端strict8根0诊断，前端tsc/Vite exit0，新UI1/12；不是整仓库全绿 |
| B2初版 | 作者新35+旧mine4共39绿；Root仅新35绿；13项gate/apply未运行 |
| B2独审修订 | good/bad来源顺序挑成功原红；最小语义比较修后Root正反序/合法异目录3绿，独审原红1绿，其余五独审绿不重跑 |

独审B1两类4pass/54断言：重复/冲突、record false后再成功仍partial；旧owner/错meta/晚terminal不挪当前；真实Adapter reserve后guard拒绝只observed+unknown，0fetch/0sent且总量null。B2第三类初1红1绿，发现同5份文档pins但实际schema坏副本排后被吞；修后正反序完整报告一致invalid1/pass0。费用合法0、历史unknown隔离、不借context/小计、严格缺区与隐私边界均验证。三类范围内无待修发现，原日志/版本证据分别保留。

唯一真实Native联验：1进程、4本机假上游请求/4reserve/4settle，无科学执行。实际问答1、Gateway状态工具1、命令1、22唯一事件，观察窗口complete、上游4sent/4known、报数48。夹具使用的`/bin/printf`在本机不存在，实际命令exit127；观察器按原回执记录失败1，未声称命令成功或重跑挑好结果。该路径错误只属合成夹具，原Native事件/命令stderr留私有cache。

Ego76只读打开真实该研究，375px浅深/40vh滚动区保持input可见；实际下载3070B逐字节同预览，SHA256 `e92e2fbb7f50a189f4837cfe14bed0977b6b39b578b15c91ade7823b683bc90d`。请求/问题/命令canary、scope IDs、私有context/约定/developer摘要、model/endpoint指纹均未出包。Gallery七状态两主题axe三规则0违规。Native40252/Bun40249均exit0并PID消失，Ego76已finish keep[]；真实Provider/科学fit0，未触真实owner/key/原科研首评。

源码pins：Native与Web结束时12项无漂移；其后唯一B2修订只改mine_v2，B1十项未变。最终12项由独审复核，不拼成一次修后整套绿色。原证据在Harness `.cache/s11-observability-root-20261116/`、`.cache/s11-observations-core-20261116/`、`.cache/s11-mine-python-20261116/`和`.cache/s11-b-review-20261116/`。

剩余：普通typed记录批量归因、可信API错误/重复可信读取与输出上限线索需继续S11 C；CPU/纯模型/纯网络/任意shell修复次数仍未知。S12、前序缺口、完整真实DeepSeek研究链与当前发行均未完成；原CSV仍失败、Excel未准入、5笔unknown/全部预留保持。旧完整TS901/2skip/76fail与两处旧文案失败不改写，未重跑全Gate。

使用skills：test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review、ego-browser；subagents：method_package_store、method_package_driver、four_probes_review。
