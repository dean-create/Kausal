# S01 doctor 写入检查

原脚本调用Bun.write后未等待就报告可写；真实子进程证明：普通文件被误判为目录、已有.probe被覆盖、缺失数据目录仍报告可写但未实际建立。修改前0pass/3fail。

现使用独占临时探针目录完成同步写入、读回与清理；保留已有.probe，不能把启动异步任务当写入成功。三个实际文件系统反例与原测试入口、不写用户.codex检查合并12pass/0fail。坏目录误报与遗漏清理两个隔离变异均被对应断言抓到。

该检查仅验证当前进程能在指定数据目录创建、读回、删除自己的探针，不证明Codex沙箱可用、模型已配置或研究有效。其他doctor项目及退出码含义保持原实现；测试缺Codex/Python时有意只检查目录这一项，不把整体exit1解释为全环境通过。

red.log、green.log、mutations.json、source.json与生产preimage保留。本轮真实Provider0，无凭据值进入日志；未commit/push/发布。
