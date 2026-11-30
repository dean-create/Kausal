# S04a2d1 共享结果校验实际应用

新增validate_result_record，原版本/legacy/v2分派逐字移动；reader复用这一入口，其余私有校验、解析、同Buffer hash与envelope恒false保持。producer仍1，本步不改writer或来源认证。

34基线先核、两候选SHA匹配后应用。独审64通过/89子例/2预期warning，实际树同64通过/89子例/2预期warning，直接轻导入科学包[]，其他基线0漂移、writer ff242不变。完整命令/退出码见actual-targeted-result.json，原日志同目录。未再重跑无新数值变化的公开393套件；该旧公开门禁冻结点见s04a2b的SUMMARY。

三类边界：坏schema/name/order/matrix/CI/df/reason两入口同Pointer且真拒；v1原data/字节与未认证状态不变；无I/O直接校验、递归cause/错误及文件hash行为保持。独审隔离移除reader调用导致7条断言失败、0执行错误，证明拒错与共用入口门禁有效，见independent-review/。

执行s01_release_readiness/root，独审usage_lifecycle_review；技能test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。真实Provider0，未commit/push/发布。
