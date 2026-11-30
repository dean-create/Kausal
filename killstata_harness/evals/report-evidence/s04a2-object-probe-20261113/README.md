# S04a2 只读对象事实与最小迁移建议

状态：只读准备，未改生产/测试源码、未运行公共全量。真实Provider0；不读私有Excel、不装依赖、不spawn。自有探针目录见run-path.json，受管Python3.12.13；锁定pyfixest0.60.0、linearmodels7.0、statsmodels0.15.0以及numpy/pandas/scipy版本均与requirements.lock逐项一致。

## 实际事实

15个OLS/FE合成对象，seed20261113。输入49行：8实体×6年加1个singleton，1行y缺失；另有平衡48行配置用于校正开关。全部数据由脚本生成，非原用户数据。

| 库 | 可从当前对象读取的事实 | 不能升格的声明/未知 |
|---|---|---|
| pyfixest | _coefnames/_beta_hat/_vcov；_fixef；_clustervar/_cluster_df；_ssc_dict/_ssc/_df_k/_df_t；_data内实际保留行 | _G是SSC有效组数，不是原始各维聚类数；_data index由FixestMulti.reset_index重建，不是原输入索引或受管行ID |
| linearmodels PanelOLS | params/cov/std_errors；included_effects和模型effect flags；index层名；resids.index；_debiased/df_resid；实际covariance对象的_scale/_extra_df/_group_debias/_clusters | Panel结果没有_cov_config；实际clusters已编码且不保留原列名；auto_df/count_effects等调用选项不能从应用结果唯一反推；save_result(cluster=...)是调用者声明 |
| statsmodels OLS | model.exog_names、params/cov_params、use_t、df_resid_inference或df_resid、cov_type/cov_kwds、model.data.row_labels | 数组模型row_labels=None，不能按data长度补行匹配；普通OLS无单独FE角色标志，不从C(...)字符串猜研究含义；对象可被调用者修改 |

library_extracted只指当前对象字段提取，不证明对象未改或执行过程真实；所有结果仍是未认证声明。

### 已复现的当前导出问题

1. pyfixest双向聚类实际unit8/year6，默认G_df=min使_G=[6,6,6]；当前v1导出unit6/year6。源码_count_G_for_ssc_correction明确用min覆盖有效G，get_ssc负责小样本修正。实际CI仍正确用t(df5)，修元数据不能改原估计或校正。
2. linearmodels实际Entity+Time FE，但当前v1固定导出fixed_effects=[]。默认singleton保留，N48；singletons=False的robust正例N47。实际covariance保留1维9组；错传caller year数组时，旧导出却写6组。不能把caller cluster当真fit。
3. statsmodels数组模型保存exog_names=['const','x1']，旧fallback写['x0','x1']；formula模型posthoc robust返回OLSResults ndarray，同样丢掉['Intercept','x']标签。

### 推断与CI的实际对照

- pyfixest OLS hetero：t(df46)；单向FE聚类：t(df7)；双向：t(df5)。p值与对应t一致、与normal不同。
- linearmodels默认debiased=True：t(df_resid33)，不是G-1；debiased=False：normal。实际_scale/_extra_df/group_debias按对象保留，不能把caller的auto_df参数当成已存事实。
- statsmodels同为HC1：直接fit(cov_type='HC1')是normal；先nonrobust fit再get_robustcov_results('HC1')是t(df46)。cluster use_t=True且adjust_df时用df_resid_inference8，不是残差46。
- 三库默认点式CI都是95%；显式90%比95%窄，实际调用参数分别为alpha=.1、level=.9、alpha=.1。先保默认无参调用，避免无必要地改变默认数值路径；新CI选项只改变报告区间，不改拟合/样本/协方差/现有p值。

pyfixest会reset_index，且_na_index集合包含NA和singleton的排除位置，不能将名称误读成仅缺失行。linearmodels保留实际MultiIndex，statsmodels DataFrame保留row_labels；这些均不证明来源行，a3/b前identity/hash与alignment仍未知。

## 最小实施顺序（待root确认）

1. 先在当前v1 producer下冻结公开JSON/CSV夹具。已准备legacy-v1/duplicate-empty-labels.*及生成来源hash；读取必须始终legacy/未认证、字段与字节不变。以后writer变2时，将现有v1真实producer回归改为读取这份真实旧夹具，保留旧兼容断言；另测新v2重复/空标签拒写，不静默重命名或去重。
2. 按库分三个小切片做私有metadata收集与定向测试；先pyfixest的真实counts/SSC分离，再PanelOLS FE/协方差状态，再statsmodels原标签/use_t。保持公共生产写出版本不同时变化，现有11数值/CSV/确定性断言每步守住。
3. 收集器齐备后，单独接公共v2 builder和生产写出。复用result_schema同一内部validator，写入前校验，不造第二份schema。默认identity的run/spec/read/code均未知，sample count可取nobs，但身份列/hash/来源绑定未知，provenance仍false；无随机ID/时间，不dump含_datetime/大数组的__dict__。

建议唯一公共签名扩展：save_result(..., ci_level: float | None = None)。None走原CI默认调用，已确认OLS/FE记录实际默认95；显式level验证(0,1)并按库参数换算，记录caller_declared选择和library_extracted区间。未验证IV/PPML等默认可保原参数/区间而推断来源unknown，不按库前缀猜t/normal；显式level若未支持应在写入前明确拒绝。

聚类标签保留时才输出原变量名；只有编码分组时，保存实际匿名维度counts与unknown原名说明，caller声明独立记录，不将其填成library_extracted原名。实际组数与SSC effective_G分开。mask由data.index.isin得到仍是caller_declared，不能变managed_execution。

建议未来文件范围：save_result.py的私有提取/公共builder、按库metadata测试、公开v1冻结夹具；result_schema.py仅抽共享内部校验供writer复用。暂不动tables/research_identity/managed wrapper/Gateway/contract。

## 测试重点与3种最易错方式

1. **组数混淆**：8/6对effective6/6；caller6对fit9。断言真实counts与校正状态各自保留，未知原名不被caller冒名，协方差不为对齐改口径。
2. **推断猜错**：同HC1两条路径t/normal；G-1与残差df；LM debiased开关。比对库原p值/CI及正确分布critical，不统一重算；level90只缩区间，默认JSON/CSV同程序重复一致。
3. **标签/样本伪匹配**：数组const标签、posthoc标签、FE全参数超过12；缺失/singleton/重排行为不同。保全项与真实对象行标签，a3前不从同N或reset_index推断来源；v1重复标签照读，v2新写出明确拒绝。

## 证据与边界

- objects-final.json：15成功对象的字段/实际CI/旧导出对照；checks.json：15项精确离线断言通过，项目五个关键源前后零漂移。
- source-references.json：11个已安装primary源码路径/行号/SHA，以及项目source pin。
- objects.json/object-probe-attempt1.log保留首轮13成功/2个探针假设错误（None cluster iterable、unwrapped结果无_results）；只修自有probe，completion仅补这2对象，未重跑全部或改生产。
- probe-first.py.txt/probe-completion.py.txt保留两个实际脚本版本；legacy-v1-fixture.json记录真实旧producer来源与JSON/CSV SHA。

没有验证真实研究识别、对象未篡改、受管执行、IV/PPML/所有协方差类型或所有lean配置。当前只是已锁定版本的OLS/FE对象事实与后续实施建议，真实源码/测试未编辑。

使用技能：verification-before-completion；未启动subagent或MCP。
