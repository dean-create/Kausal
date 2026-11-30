# S05 B1：固定预览私有证据

主树已接Gateway内部prepare/read/assertCurrent服务，尚未注入Worker或用户批准。复用固定输入/代码、当前实现摘要及解释器字节；现有repro执行器参数由服务固定。ready观测保原始Python JSON bytes，私有blob/receipt 0600且最后发布；read历史不要求live相同，assertCurrent才核当前源/读法/代码/python/线程，允许同thread跨回合。receipt不是用户批准。

Root一次主树组合：`targeted-main.log` **5 pass / 0 fail / 197 assertions**；`strict-main.log`四受影响TS文件及依赖exit0。`actual-main.json`指向确切原观测、私有receipt与code/schema/python SHA：实际固定CLI一轮四操作，最终7行，观测164451B。固定代码副本内fit/save可调用毒丸未触发；没有Native/Provider或人工批准。

作者另有初始化毒丸夹具失败1次与成功预览1次，原attempt保留；Root真实成功为另一份当时主树code snapshot。独审与修后fake均复用原成功blob，没有多起Python。Root的快照在S06 regtable模块落盘之前，不把它扩成当前所有代码的整套门禁。

三类对抗验证：
- 输入/读法/代码/解释器或scope变化、错线程/Plan/取消：在发布前拒绝；历史固定读回保留。
- 私有/public blob、manifest、完整mapping/direct proof/origin、参数/final篡改：拒；不按stdout或自报approved认证。
- statistics错列/负缺失数：独审原红复现并修，列逐项绑定proof，计数/summary/topValues守恒有界，显式键与例子绑定mapping。原例修后1/2，旧源码/补丁保before-statistics；实际无坏ready私有发布。

CAS与受影响1019项TS依赖核对见integration.json；独审原红与闭合`.cache/s05-preview-service-review-20261114/{REPORT,RECHECK}.md`。代码当前只内部服务，完整S05仍须B2用户确认/fit前同表比较/完成及clone版本分支与Web。
