# S04a2d2 producer v2 隔离候选

仅本.cache副本修改，真实source/docs/TS未动。公开合成计量对象，Provider/key0、不读私有Excel、不装依赖、不spawn，未跑public全量或Gateway。

## 差异

candidate.patch当前共10目标：save_result.py、原schema的旧v1夹具读取测试、3库metadata测试明确版本2、新writer测试、新SM分组metadata测试、真实旧JSON/CSV及来源README。共享result_schema.py保持28c378…d66aed；公共save_result签名/CSV列/原估计与CI调用不变。原数学提取部分保持，LM仅panel.entities由_num改为精确_safe_count，不取整猜测；SM后续仅实际分组段修复，见下节。

新写出版本2；私有builder只补未知身份/行hash、实际推断与逐字段来源。精确类型+锁定版本白名单仅Feols非IV/feols、PanelOLS结果、真实Statsmodels OLS；按实际_df_t/_debiased/use_t/df_resid_inference选择t或normal及默认CI95。未知方法/IV/子类/版本/坏df保持unknown，不按库前缀猜。normal的df null明确为不适用。

配置仅白名单SSC/实际修正的有限标量或至多二维短数组；不dump __dict__/cov_kwds/原分组/额外attrs，循环/深层/超长值为null未知。identity全null/inputs[]、行hash null/alignment unknown，不读模型伪run/spec/hash，不生成managed_execution。fweights nobs96/物理48时analysis count=null并解释，旧sample仍留96/48。

匿名标签及原聚类名unknown，实际counts另声明library_extracted；mask仅caller索引声明，库内旧行标签不认证来源。所有library_extracted都只是当前可变对象字段，不认证对象未改/执行真实或研究结论；读取envelope仍恒false。

在mkdir/写文件前调用唯一共享validator，完整JSON编码为UTF8后检查DEFAULT_MAX_BYTES（64MiB）。坏名字/维度/推断/理由/超限均拒写，旧JSON/CSV字节不动。沿用JSON原子替换与原CSV写法，不增加跨文件事务或CIlevel参数。

## 实际红绿

- before-green.log：65项/89子例通过，2原预期warning，含原64项与8次跨进程固定hashseed确定性。
- raw-red.log：初始writer专测20失败项/子例、3项通过；主要是旧producer1缺v2字段/预写拒绝，不是20个已存在的研究缺陷。
- count-scalar-red.log：0.0合法计数被当未知的1红；已修为精确非负整数，并保SSC整数类型。
- bounded-config-red.log：循环/深层数组2红；已限制配置深度及长度，错误值保持未知。
- green-final.log：冻结最终78/0、115子例、3预期warning（LM NA正控、两个新空/重复标签秩亏OLS）。原所有数值/样本/CSV断言未放宽；3 metadata只把明确schema1断言改2。
- 新writer专测覆盖Pyfix t、LM debiased两路、SM同HC1 direct normal/posthoc t、cluster实际df7；独立SciPy公式对照原p/95%CI。缺df通过隔离缓存原CI的合成对象边界测试，不宣称真实库能正常拟合缺df。
- old-new-comparison-final.log/json：三库同一真实合成拟合对象分别交旧/新producer，原核心值全等（panel.entities仅合法float→int），CSV逐字节相同；各SHA已存。完整JSON因schema/元数据新增而不同。
- 真实旧v1空/重复标签JSON+CSV按原SHA保留，永久测试原data/字节不变、legacy=true/verified=false；新v2同类标签真拒绝，不改名/去重。
- UTF8验证：确认默认64MiB，并在同一代码路径降限到当前真实Unicode结果字节数-1，字符数仍低于限额但实际字节超限，真拒写且旧两文件不动；未制造64MiB大结果。
- light-import.json实际从副本导入research/writer，科学库提前导入[]，签名与原版一致。

中途失败日志不覆盖：writer-green-attempt1为Pandas3不允许把bool写入float Series的夹具赋值错误，改object dtype后测试边界才成立；writer-green-final.log为测试预期reason Pointer少/reason的断言错误，实际validator原精确Pointer未改。old-new-comparison.log首轮缺tests导入路径，修自有比较脚本后成功，不是库/模型错误。

## 三种失败方式与验证

1. 推断猜错或改变原数值：normal/t两路、cluster推断df、未知方法/类/版本/缺DF正反例；原三库精确数组/校正状态回归及3库旧新CSV字节对照。独审可在额外副本将normal改t验证反例。
2. 伪属性或匿名列获得认证、频数权重造行身份：forged attrs不进入identity、无managed；LM/SM匿名原名未知而counts独立；96/48明确count未知，hash/null/alignment unknown。普通索引相同也不授予matched。
3. 坏结构/配置/超限覆盖历史：名字、matrix、CI、normal df、unknown reason与UTF8边界均真拒写；目录尚未创建或旧JSON/CSV原字节不变，短配置循环不崩溃/不dump；冻结旧v1独立兼容。独审可隔离撤共享validator验证拒写门禁。

## 冻结与交接

candidate-pin.json含当前10目标/patch、36真实基线、12份锁定主源码及requirements SHA；真实基线0漂移，AST通过。source-baseline.json、before/源码、全部红绿、commands.json、旧新比较原产物均保留。原test_save_result/test_result_validator/test_result_determinism未改。

仅交隔离候选，待独审及root精确应用。真实树公开Python与Gateway v2摘要兼容由root另做；当前不外推真实DeepSeek、Gateway可见行为、受管行ID或研究科学正确性。

技能：test-driven-development、verification-before-completion；未启动subagent。

## SM实际分组补修（最终冻结）

root实际发现48×2、8/6的SM groups被旧_n_unique展平为8，v2还标library_extracted。原78项没有覆盖SM双向分组，这是确认遗漏，不能沿用旧pin称其已验。before-sm-groups/完整封存旧9目标、pin/patch/source/tests/日志/原产物（76文件索引SHA）；原pin3e90…和writer80eb…保留，真实树始终未改。

锁定linear_model.py:2909–2931实际按groups每列np.unique计数；sandwich_covariance.py:722/765/799/851确认一/双向形状、unique语义。真实NaN例库按9组并用df8。候选仅_from_statsmodels分组段读取实际cov_kwds.groups，接受1D/Nx1/Nx2且rows=nobs，逐列np.unique；缺/null/错形状counts{}、解释无法确定，不能伪装非聚类或借caller/data。1维仍(groups)，2维(groups_1)/(groups_2)。DataFrame可能保存labels，所以note及一处evidence理由改为“未认证原名，采用匿名维度”，不说对象绝无原名。

- sm-groups-red-final.log：12失败项/子例、3项通过；8/6被flatten、NA后7/6错误、missing/null误报非聚类、错shape伪计数、NaN少计均真实复现。初版sm-groups-red.log也保留。
- sm-groups-green.log：新5项/10子例通过；包含单/双向、Nx1、NA后实际41行7/6、missing/null/scalar/短行/Nx3/3D/Nx0/ragged未知、NaN9组、非聚类忽略caller。
- sm-groups-green-full.log：最终83项/125子例通过，3原预期warning，含原78及8次跨进程确定性。数学/版本/其他helper未扩大。
- 每次导出精确比较coef/SE/t/p/CI/vcov/nobs/df/use_t、cov_kwds全部非groups配置以及groups原对象identity和内容不变；双向df5仍正确。
- compare-sm-groups.py与sm-groups-comparison.log/json：同一对象修复前后单向8、双向8/6、NaN9三例，除clusters/evidence外所有字段相同，df7/5/8、CSV逐字节同，原groups DataFrame/Series/ndarray内容与identity均保持，CSV SHA已存。
- sm-groups-delta.patch给此次窄diff；source断言证明相对before-sm-groups除_from_statsmodels分组段、_add_v2_fields一条来源reason文案外，所有原函数/旧9目标其他文件逐字不变。light-import-sm-groups.json科学库[]。

三类反例：flatten维数错误由8/6及7/6抓住；缺证据/坏shape借caller或冒非聚类由空counts+明确note抓住；元数据读取暗改数学/原分组由精确状态与3例CSV字节对照抓住。待独审只按新pin审，旧78属于旧pin证据，不外推当前源码。此补修使用systematic-debugging、test-driven-development、verification-before-completion；未spawn。
