# S04a2c Statsmodels原标签候选

仅.cache隔离源码；真实树未改。当前producer仍1，不改推断/CI/协方差/样本。params.index优先；无index时仅长度一致的model.exog_names替代旧匿名x0/x1；未保留/不一致时沿用旧匿名fallback，不能升格库原名来源。

red.log：数组const以及formula posthoc HC1/HC3三个实际失败，2通过/2子例通过；green.log：49通过、46子例、1预期旧秩亏warning。包含当前Pyfixest7项、原save_result11、reader28及新SM3。全部coef/SE/t/p/CI/vcov精确相等、nobs/df/use_t/原exog_names未变、JSON/CSV两次字节相同；旧v1重复/空标签实际producer读兼容断言仍绿。原28源码/测试前后0漂移，新测试真实树不存在。

仅metadata标签：无新增方法/模型调用/凭据/依赖/科学验收。源码和两文件patch见candidate-pin.json；待独审/实际应用，不代替完整结果v2或S04。

技能：systematic-debugging、test-driven-development、verification-before-completion。Root实现，独审另行安排。
