# S04a3c1a 稳定读取实际接入

read_table现在先复制一个稳定文件版本；同一快照用于sniff、解析与一次SHA，cache key/读取确认/receipt共用它。原路径仅找原旁spec及显示文件名，四loader/converter/公开签名不变；schema3隔离可能已被原竞态污染的2，旧缓存不删。相同内容跨文件的热cache只投影当前source/confirmedByUser，不继承另一文件的确认标志。

原实证为解析A却receipt B、key A装B恢复A仍热读B，另跨文件cache串来源/确认两个子例；Root补完候选并先留7红/最终9红。共享snapshot原主体AST不变，protocol只薄包装；copy失败/变化在解析前拒，下游parser/runner OSError不误包，所有临时副本清理。原研究data未修改。

独立干净上下文审查111通过（103相关＋8独立）、16既有warning、28子例；六目标pin与50真实基线匹配，原21tables和execute断言未弱化。撤快照桥/重新hash原件变异均确定红；首轮审查shell变量/命令收集纠正均保日志，不冒充产品红，见independent-review/。

根精确接入后实际相关103通过、24子例、16旧warnings；公开Python449通过、854子例、26warnings，116公开源/夹具/锁前后及末核0漂移，26.681秒，原日志/命令/无继承环境/退出码在actual-public-result.json与actual-SUMMARY.json。私有Excel NOT_RUN、真实Provider0。

真实Codex command/exec的research/repro命名档案均能读稳定副本、正确cold/hot cache并写输出，原输入写入实际被拒且字节保留；集成1/0/11断言、0模型请求、子进程已退出。脚本、命令与日志同目录。artifact测试启动后仅移除无用import/局部变量，两版均留，不重复无变化的通过检查。

这不是缓存防伪、OS强隔离或来源认证；profile_workbook另一流程不外推，实际有效读法/原坐标/opt-in ID及模型样本/受管来源仍待后续。原s01旧会话账号限额后Root接手，独审stable_read_review正常完成；未切模型或消费产品DeepSeek额度。未commit/push/发布。

执行s01_release_readiness/Root，独审stable_read_review；技能test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。
