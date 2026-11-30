# a3d1 SM公式OLS拟合时身份绑定实际接入

4目标精确patch ab387a20…6595接入：新research_fit a94890f9…3736、新test f7efb46f…341a与两入口仅导出，126原baseline资产先核（含旧mac元数据；实际公开scope排除.DS_Store/生成物）。公开fit_statsmodels_ols返回本次native结果，私有copy与ID tuple冻结；本次真实missing_row_idx按位置映射，禁旧index membership/同N晚补。private弱表按result/raw/model精确is，design/mask/nobs及懒复用原producer纯数学投影守卫，lookup新有限dict或None。

仅当前SM0.15.0已证patsy/data-only eval_env=-1取证，其他backend原生照fit无绑定；fit时backend冻结、旧patsy后切global不丢原事实，lookup核实际Patsy DesignInfo而非当前global。caller/data.frame ID或attrs后改不换已冻Hash；错result/copy/model/design/数学变化失效，GC不保活。新模块轻导入，不增host tool/权限或workflow，不改writer/reader/schema/旧mask/数值/CSV，不授matched/managed/provenance_verified。

Root实际公开Python491通过/981子例/85warnings、30.714秒；85=59新增官方EvalEnvironment FutureWarning＋26既有，未屏蔽。actual-public-python.log/result与actual-SUMMARY有完整命令/env/退出码及相关源0漂移，私有baseline NOT_RUN、远端Provider0。actor新19/70子例和相关106/537/61warnings；独审相关106/537/61＋独立5/8子例，所有原生数学精确对照。

三类失败验证：13→10重复index/分类公式/大整数复合ID手工位置oracle与native params/SE/t/p/CI/vcov/df完全相同；对象/设计/mask/math修改、同model另一result/copy均lookup None；投影变更不污染内部、非法ID真拒0构造fit、GC全回收。五正式变异（missing/index/nobs/数学/design）均目标断言真红，独审只核源与原日志。支持范围澄清前pins已撤回保留，不混作最终证据。

新增库warning来自当前官方空EvalEnvironment路径，源码确认-1确实空环境且caller函数拒绝/内置转换正控通过，不是无效参数。独审首12旧Pyfix失败因自有cwd下空numba缓存目录被发现为namespace包，而venv实际无该可选库；同env换cwd正控定位后仅移缓存目录，原106通过，生产/依赖/断言未改。

writer投影、其他库、来源认证和性能仍待，不能把同进程弱绑定说成安全边界或科学识别。执行statsmodels_binding_impl/Root，独审statsmodels_binding_review；skills test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。
