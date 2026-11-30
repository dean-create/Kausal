# a3d1 独立审查

结论：在最新 a3d1 SDD 及这次限定边界内，没有发现有明确证据、实际影响且值得修复的问题。候选可交 Root 精确接入；完整公开门禁仍由 Root 接入后运行。本审查未改真实应用、公共 contract、作者副本、旧 writer/schema/reader，也未运行作者 verify.py、CLI、Provider、token、私有 Excel、安装或全 public。

冻结候选：research_fit.py a94890f958e11f02820ad94030c3f94f9836ce430e3363bc64308ded29003736；新测试 f7efb46f3640d646f9904c59bb32128f8dccb078b303fcc8a8ab62c9476b341a。四目标 SHA 与作者最终 candidate-pins.json 完全一致。126 个真实 baseline 源/公开资产与作者前后清单均一致；独审候选128文件运行前后0漂移，只额外加入本审查测试。research.py/__init__.py 原定义 AST 相同，仅新增导出。7 个已装官方源码 SHA 与作者 pins 一致。

验证经现 venv，子进程环境仅显式 HOME/TMPDIR/XDG_CACHE_HOME/NUMBA_CACHE_DIR/MPLCONFIGDIR/PATH/PYTHONPATH/PYTHONDONTWRITEBYTECODE；详 runs.json。结果：

- 作者精确8文件相关集合：106 passed、537 subtests passed、61 warnings，3.34秒；59个为本次 eval_env=-1 触发的新增 EvalEnvironment FutureWarning，2个为既有秩亏警告，未屏蔽。
- 独立5 tests、8 subtests：全部通过，8个相同新增 FutureWarning，0.75秒；代码位于独审 engine/tests/test_review_s04a3d1.py，日志 independent.log。
- 只读核五作者正式 mutation 的精确 diff/log：撤 missing 位置、改 index membership、只按 nobs 查绑定、撤数学守卫、撤设计守卫，均在目标业务 AssertionError 真红；没有重跑或短暂改作者文件。前两种使有效绑定丢失，nobs 变异错误返回完整 binding，撤数学/设计守卫分别让10/2类修改后继续返回 binding。见 final-verification.json。

三类对抗性审查：

1. 复合身份或重复 index 绑定到错误物理样本：独立分类公式、13行和大于2**53整数复合ID，手工排除位置1/7/10得到10行；绑定 hash 与手工 oracle 一致，旧 index membership会认13行。native 同 eval_env=-1/HC0/use_t 的 params、SE、t、p、vcov、CI、nobs、df精确一致。非法复合重复、NA、浮点和空表均真拒，构造与fit均0次。
2. 对象或数学内容变化后仍沿用旧绑定：raw替换、设计矩阵同shape倒序、真正可见 covariance和params更改均返回None。旧patsy结果在全局改formulaic后仍同hash；新formulaic拟合与native数学一致但无绑定，入口不改全局。候选也保准确result/raw/model is、mask/nobs与writer有限数学投影核对；旧writer仍无接线。
3. 后补 attrs、另一result或getter可变内容补签/保活：独立同model另fit、浅copy与自填dict无绑定；改getter返回 components/used 不改下一次lookup；attrs不提升信任；删除最后result后 result/raw/model弱引用全None，弱表恢复原大小。新模块顶层仅stdlib/轻依赖，作者轻导入子进程测试也通过。

错误路径原样保fit异常，成功但版本/精确类/mask/shape/投影失证保原native结果而无绑定；未增权限、宿主tool或文件IO，不授matched/managed/provenance_verified。来源声明、科学识别、性能以及其他库/方法不在本轮验收范围。

首次审查运行的12个既有pyfixest失败为审查夹具错误，完整日志保留 related-before-cache-dir-correction.log：在cwd创建的numba空缓存目录被Python识别为namespace包，numba.__file__=None且无njit；venv并未安装该可选库，正常应走pyfixest的ImportError分支。同env仅换cwd=engine时find_spec(numba)=None且真实feols成功。仅将自有缓存目录移动到cache/numba-cache并同步子进程NUMBA_CACHE_DIR后，原集合106全过。没有修改产品源码、安装依赖或放宽断言。详 numba-diagnostic.log、numba-cwd-control.log、fixture-diagnosis.md。

使用 skill：verification-before-completion、systematic-debugging。MCP：无；本次独立审查 subagent：statsmodels_binding_review，无额外子代理。仅做轻量memory检索，无相关记忆用于结论。
