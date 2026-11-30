# S09 明确版本的研究分支比较

2026-11-15本地/2026-11-16 UTC。已接Web→HTTP→固定父副本/明确child run→纯比较器；未实现整个S09增量缓存，也不是完整科研/真实Provider验收。

## 行为与来源

- GET `/api/workspaces/:wid/threads/:tid/branch-comparison`恰收expectedBasisSHA256/runId/expectedResultSHA256各一次。只认此分支原thread与明确完成回执；错工作区/thread/SHA/固定来源改动拒绝；没有completed返回incomplete，不选latest、不伪造失败/成功。
- parent从child自己的私有来源副本读取并再核SHA/字节/身份，父live目录移动不成为新事实；child走原readCompletedManagedRun。比较不授语义批准或进程权限，不产生新run/result/交付。
- 展示完整规范设定与代码SHA差异；实际样本按同组件header和完整联合来源tuple求交集/各自独有/顺序，不按N或单来源集合猜。来源无法对齐则not_comparable。
- 系数按完整具名term对齐；缺项/推断值明确null；核实际库/版本、样本、模型、vcov/cluster/count/df/CI/SSC/config，未知或不同均不给“口径一致”。这不认证因果识别或研究结论。
- Web选择明确run+SHA后只读比较，保原来源入口；scope/selection变化、同run换SHA/demo/卸载均abort并拒迟到响应。新面板仅原创建thread可用。表格在自身区域滚动，用户原文以文本渲染并经过路径卫生函数。

## 实际验证

- Root主树相关25pass/346断言，Gateway六文件strict0、Webtypecheck0、build:web0；原红保留。首次UI负例复用了parent对象导致夹具自改expected，已改独立fixture并保原1pass1fail，不算产品缺陷。
- author纯模型7/138后新增code变更13断言先红后绿；HTTP新3/68、相关19/249。Root组合含最终代码差异判断。独审5TS/41断言+3packet方法，无待修；源码pin见`.cache/s09-comparison-review-20261116/`。
- `.cache/s09-comparison-actual-20261116/`：复制公开父夹具的白名单研究事实（没有Codex history/auth/usage），真实HTTP创建1个branch/真实Native thread；synthetic fixture语义确认后，Node调用固定CLI真实preview1+FE1。不是经模型发起/浏览器真人批准的研究回合，不把测试批准当真实候选许可。
- 原按unit_id聚类→child按year聚类；两边N48/物理48、实际联合行交集48、顺序相同；beta均2.5/delta0，SE原0.19393247150305387、child1.3863238135229106e-16，CI相应变化。比较明确列出代码/聚类/组数/自由度/SSC差异，不按更显著结果选赢家。实际source代码SHA改变包含本轮新packet模块；尚无parent固定代码selector，不能称新分支严格沿原实现执行。
- 首个Web链接被operator为HTTP认证提前用掉，浏览器实际拒“启动链接无效”，原现场保留。复用同一branch与结果另起只读Web（0新分支/fit）；没有重做估计。首段spawn monkeypatch未捕到Bun ESM实际Native，空spawns的allNativeExited不作物理证明：补实际进程树80764/80767与逐PID退出/端口64877关闭证据。
- `.cache/s09-comparison-web-20261116/`：Ego56真实选择运行→GET200比较；375px浅/深截图已实际查看，page/dialog375、article351、表区331/内部scroll544，页无横溢；表可键盘聚焦。真实“打开原研究”导航成功。整页reload后默认选回最新workspace，原parent选择不持久化，已如实留snapshot/超时；重新选择child结果后比较仍经GET200恢复。只读阶段共4个comparison200，0模型/新fit/新branch。
- readonly Native82333 exit0，Bun82095 exit0，212源码pin/396保护文件0漂移；前段原公开fixture0漂移，两个阶段均0Provider。只读server按预登记600秒TTL正常退出，Ego56最后finish keep[]，端口65336关闭/无上述自有进程。
- 源码skill/MCP与Core权限未改；Native初始化实际temp未作operator override保证，不声称整个OS临时目录都已隔离或无外部运行时文件。

## 三种可能失败及验证

1. 错样本/错版本看似相同：Root/独审同N第二来源换行交集47；单列集合相同但联合配对换位交集0；header错/重复tuple/缺推断不获可比；真实changed-cluster数值及来源均展示。
2. 迟到结果或旧来源串线程：错scope/SHA、实改固定source、rep/selected版本、demo与卸载拒；HTTP400/401/403/404/409/405实际负控；独审wrapper只读固定副本，未建父live。
3. 数据内容注入或失败伪成功：React实际转义script、非有限数拒；missing completed只incomplete/无比较器调用。framepacket未知authority/pickle字段与坏proof拒。退出收据/物理PID/源码与保护数据核对齐，不靠模型prose或exit0判断科研成功。

## 仍待

- S09 C只有下一段有界帧codec，尚无可信cache key/index/物化prefix写入和restore跳算；旧proof不是缓存命中证据。按a.md继续真正预览→实际执行→分支复用/失效边界与调用计数。
- B原user同scope确认路径已具备，不为此再造resolver；跨scope显式adopt/parent代码selector未实现，创建仍creationGrantsExecution=false，不能称自动继承批准。
- 完整parent Native对话/浏览器真人确认与child实际模型回合、任意失败分支、多个run/方法、图库状态/阶段完整gate仍有缺口。父导航只提供原scope元数据，不冒充原Native聊天。
- GLM CSV首401令同owner停排（seq39/known34520/5unknown），Excel及完整DeepSeek真实链仍未完成。根PROGRESS记后续，不重试旧批次。

工具：skills test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review、ego-browser；subagents s09_authority_prepare、s09_frame_packet、s09_comparison_http、s09_comparison_review。本片没有MCP调用。
