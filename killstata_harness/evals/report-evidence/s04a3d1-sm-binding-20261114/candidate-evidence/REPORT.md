# a3d1 SM公式OLS拟合时样本绑定候选

状态：已冻结隔离候选，待Root独立审查和精确接入；未写真树、PLAN/PROGRESS、writer或公共contract。无CLI/Provider/token/私有Excel/安装/commit/push。

## 范围与行为

4目标：新增research_fit.py、新test_research_fit_statsmodels.py；research.py与包__init__仅import和__all__导出。既有函数主体AST无变化；reader/save_result/result_schema/旧_mask字节无变化。完整patch见candidate.patch，精确SHA见candidate-pins.json。

公开fit_statsmodels_ols(formula,data,*,components,fit_kwargs=None)是显式实验性入口，普通非空DataFrame、当前SM0.15.0公式OLS、data-only eval_env=-1。先copy私有frame，复用hash_row_identities验证身份与冻结tuple；只构造/fit一次，fit_kwargs浅copy透传，原生结果按is直返。按当次missing_row_idx位置映射，再核真实endog/exog/nobs/used物理数。新模块只有stdlib和项目轻依赖的顶层import。

私有一个WeakKeyDictionary，record持result/raw/model弱引用、不可变ID和摘要、独立只读设计数组copy及数学投影。lookup逐一is核对象，不从attrs/token/dict导入；复用writer纯内存_from_statsmodels与_inference_metadata，不写文件/不重算估计。失证返回None。lookup只新分配library/library_version/entrypoint/components/input/used有限投影，不授matched/managed/provenance_verified。

按Root追加边界，仅本轮已核patsy backend登记绑定。构造前只读捕获本次backend并冻结到record；登记/lookup核实际model.data.model_spec为精确Patsy DesignInfo及已保存fit_backend，不再读当前全局backend。旧patsy结果在后来全局切到formulaic后仍返回同一摘要；新非patsy仍原生拟合但不登记，不替用户切全局backend。测试仅用一个真实formulaic OLS N25反例，未扩其它backend验收矩阵。旧首次freeze的pins/report保留为before-fit-backend-clarification，已撤回；当前candidate-pins.json/candidate.patch为最终澄清版。

## 验证与原始证据

所有科学库运行都经现venv，env-i/自有HOME/TMP/XDG_CACHE/PYTHONPATH/PYTHONDONTWRITEBYTECODE=1，未继承Provider凭据。精确命令/cwd/env/退出码在verification.json；可由evidence/verify.py重复。初始仅123个文本源码/资产pin，完整隔离baseline另冻结126个源码/资产（含公开夹具，禁pyc）；full-source-assets-before/after一致，真实树0漂移。

- api-red-verified.log：原API callable断言明确失败，pytest exit1；api-green.log：最小23行oracle与native精确math通过。
- fit-backend-clarification-red.log→green.log：按Root最终澄清补“旧patsy结果不依赖后来全局配置”正控；先前候选真实None误拒真红，再冻结fit_backend并核实际DesignInfo后同Hash通过。生产不改全局backend。
- backend-red.log：真实formulaic原生OLS成功但旧候选错误登记binding，目标None断言真红；backend-green.log：补支持范围守卫后1通过。未修改native结果/未屏蔽warning。
- 最终targeted-verified.log与post-mutation-green.log：19 passed、70 subtests、59 warnings（全部来自固定eval_env=-1的同一新FutureWarning）。
- 最终related-verified.log：8文件106 passed、537 subtests、61 warnings、3.64秒；其中59为上述新FutureWarning，原2为既有rank-deficient测试警告。只相关离线公开Python，不代替最终同源公开门禁。
- 五单点mutation均exit1且由目标断言抓错：missing位置撤掉、index membership、仅nobs关联完整绑定、撤math守卫、撤design守卫。每个有独立.patch与.log；未以import/装载失败替代。恢复后19/70通过。

测试覆盖：native params/bse/t/p/vcov/df/CI精确同环境对照；25→23重复index手工R025..R002排除R008 oracle；无缺失/I内置转换；caller_only外部函数两路径均PatsyError；非法公式/普通frame/components/ID在0次native构造前拒；单native构造/fit、私有frame及浅传kwargs；同N换ID/重排/reset_index；caller或库frame ID/attrs后改不影响冻结hash；native/copy/raw/同model另一result无绑定；raw/model替换、design/mask/nobs/math字段真失效；返回dict改动不污染记录；GC后result/raw/model均消失、弱表不保活；纯导入不载numpy/pandas/statsmodels。

## 公式环境与警告来源

已装statsmodels/formula/_manager.py:81警告常量，:521 patsy分支warnings.warn；stacklevel2显示formulatools.py:70。base/model.py:202的eval_env==-1进入get_empty_eval_env；_manager.py:706明确patsy返回EvalEnvironment({})，patsy/eval.py:151将namespaces置为list({})即[]。get_matrices把同空对象直接传patsy.dmatrices，当前实读engine=patsy。完整官方已装源码/行号见installed-source.json、formula-environment-source.json；文件SHA见installed-source-pins.json。

警告精确文本：
```
EvalEnvironment is deprecated and support be removed in a future version. You can
pass variables using a dict[str, value] where str is the variable name and the
value is the array of values.
```
保留且未屏蔽；不因未来弃用改成猜测stack depth或偷偷改backend。

## 对抗性审查：三种失败方式

1. 重复index或同N错误绑定：手工23行oracle、同N换ID、native/copy/同model另一result反例；撤位置/index membership/仅nobs关联三个真实变异均被抓住。
2. 拟合后身份或数学对象被换/改：冻结IDs与private copy保留输入声明；raw/model is、设计copy、mask/count和writer数学投影核对；10种保存数学字段变动、12种设计/mask/count/model_spec变动真实失效，撤数学/设计守卫变异真红。
3. 假声明提升信任或私有记录泄露/保活：无caller登记入口、attrs造假不导入；getter返回新投影，改返回值不影响下次；GC refs全None且弱表恢复原大小。无新增宿主tool/权限/文件写入；source_ref/namespace仍是caller声明。

尚未验证：完整公开Python门禁、Root独审、writer接线(a3d1b)、来源认证/科学识别、性能。额外copy/每次数学投影内存和时间成本未测，不称免费。

## 诊断失误保留

首轮targeted-first.log的5个子例失败由测试尝试改pandas只读数组/只读nobs属性，以及仅改raw方法但wrapper写出字段未变引起；改为真正可见设计数组替换、nobs缓存、wrapper CI/cov方法后同目标断言通过。backend-red-property-patch-error.log保留mock property无deleter的清理错误，随后改显式try/finally恢复得到干净backend-red.log。mutation-nobs-only-lookup-initial.log为较弱探索版，最终正式变异已改为按nobs取完整record并撤对象关联，最终日志显示误返回完整binding而真红；正式证据不采用早期placeholder版。

调用skill：test-driven-development、verification-before-completion。MCP：无。实现subagent：statsmodels_binding_impl；尚未自行声称独立审查通过。

最终冻结SHA：research_fit.py `a94890f958e11f02820ad94030c3f94f9836ce430e3363bc64308ded29003736`；test `f7efb46f3640d646f9904c59bb32128f8dccb078b303fcc8a8ab62c9476b341a`。
