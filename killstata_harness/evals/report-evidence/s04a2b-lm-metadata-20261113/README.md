# S04a2b LM隔离候选

真实engine未改，副本为本目录。Provider/key0、不读私有Excel、不装依赖、不spawn、不跑重复public门禁。

## 差异

candidate.patch仅6目标：save_result.py的_from_linearmodels及其产生的无用私有helper清理；test_save_result.py仅旧unknown场景迁移；新metadata测试；两个真实旧JSON及简短来源说明。SCHEMA_VERSION仍1，无新collector、CI/推断/行ID/Gateway/contract改动。

FE是当前对象entity/time flags选择的索引标签，加实际other effects列；标签缺失用匿名占位。库自动生成entity/time不认证原始输入列。Panel实际covariance._clusters及IV公开cov_config.clusters按每维取组数；1D/Nx1/Nx2且长度=nobs才已知，不flatten。unique与库保持NaN组语义。原名丢失明确匿名，不用caller cluster或data列补拟合事实。非clustered不会被caller参数改成clustered。

原unknown断言仍要求空counts与无法确定说明；先缓存r.cov再移除实际分组，并给错caller6组，保其反伪造意图。原数值、CSV与样本断言均未放宽。主功能冻结后root明确要求清理本改动产生的无用_cluster_from_arg；仅删除该私有函数，不改EngineError import或其他函数。before-helper-cleanup/保留旧源码、pin、patch及README。

## 实测

- before-green.log：原46/0、42子例、1原预期秩亏warning。
- raw-red.log：24失败、14通过、2子例通过；FE丢失、caller6覆盖fit8、二维8/6展平、缺/坏shape仍回填，以及NaN组被drop均真实触发。永久旧v1读取正控已过。
- green-final.log：54/0、63子例、2预期warning（新增NA剔除正控、旧v1秩亏）。原46项含reader/a2a均守住。
- 每次新导出均与当前库对象精确比较coef/SE/t/p/CI/vcov/nobs/df；前后校正_scale/_extra_df/_group_debias/_debiased/_kappa、实际groups及IV config保持不变。
- 新Panel跨None/错误数组/不存在列名caller参数，JSON与CSV字节相同。
- 两个旧JSON由修改前真实producer生成，SHA固定；原data/字节/历史FE[]及旧flatten计数保持，legacy=true、provenance_verified=false。不用新producer生成文件替代旧兼容。
- candidate-pin.json含6目标、补丁、29原真实基线与锁定库主源码SHA。初次freeze真实29源0漂移；helper清理时root已独立接SM，实际writer相对旧基线只有_from_statsmodels这一项已授权外部变化，其余28源0漂移。候选不包含root的SM实现，补丁仍以原f43基线生成，root应用须只串接LM及helper删除hunk，不能整文件覆盖SM。reader/a2a测试原字节不变；AST通过，light-import.json科学库提前导入[]。

## 三种失败方式与验证

1. caller分组冒充实际fit、无原名却冒名：caller为6组或不存在列时仍导出库8/6的匿名维度，缺实际信息绝不回填；非聚类结果仍非聚类。
2. 双向flatten或错样本：Panel/IV8/6逐维，NA整组剔除后7/6；1D/Nx1正控、scalar/短行/Nx3/3D/Nx0/缺/null反例都不能得到已知counts；NaN库9组不丢为8。
3. 修元数据却改数值或历史：精确数组/内部校正状态对比、JSON/CSV重复字节、两份真实旧JSON数据与字节不变、原46项回归。

命令仅受管Python，以env -i设置副本PYTHONPATH、禁自动pytest插件、所有临时/绘图/JIT缓存限本目录。完整命令在commands.json；raw red先于实现、green-final为主功能冻结版。仅helper删除后green-helper-cleanup.log再次54/0、63子例、2原预期warning；字节核对确认其相对before-helper-cleanup源码只有该函数删除，测试与其他函数未改。

仍待独审、root核baseline后串行应用真实树及真实树定向；这里不认证对象未篡改、研究正确性、其他LM模型/库版本或受管执行。没有新增权限/来源认证。

技能：test-driven-development、verification-before-completion；未启动subagent。
