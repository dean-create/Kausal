# SCNet GLM 单请求真实文本链路

2026-11-14，用户明确允许SCNet使用GLM、token.md按需调用无总token上限。Root使用原owner harness-local-web-2026-11-13，显式limit=null；初始化及批准对应已审冻结manifest，不改普通用户模型配置/凭据，也不应用任何优化候选。

真实provider=zhipu、model=GLM-5.3-Flash、baseURL=https://api.scnet.cn/api/llm/v1。通过原factory→RuntimeIdentity→固定ProbeTarget→独立Adapter/私有Worker→Codex0.166.0循环，纯合成提示要求精确KSPROBE_OK，无附件或研究估计。实际1次上游、1次预留、1次已批准闭包读取临时key，completed且回复精确；服务端input3486/output7/total3493、cached0/reasoning0。原账knownSpent3493/outstanding0/blocked=false，无重试或模型切换；run exit0/8.239秒。完整命令、脱敏环境、用量、事件和退出码见run.json/result.json/events.json。

同源Snapshot-02 manifest54f1c8e68fafea43ba3e97877aa1efeb76b504285accee58462134a214587f16，fullSource c93f9f2cf88a081b99a694709facf546fa0ebb1088b01840c02c70ce6508b1b2，156文件/143 source pins/完整case执行前后0漂移。冻结HEAD6fcd3d4a是别窗Web提交，dirty路径保留，不声明clean HEAD。Root独立核PID2806已消失、Adapter连接ECONNREFUSED(61)，与driver清理记录一致。凭据仅内存/临时进程环境；日志未发现实际key，未写入发行、普通设置或本证据。

三类对抗验证：错误端点/第二请求由批准policy及实际driver fetch guard真拒；unknown/402保原账停排，不从取消推断远端停止计费；额外交互/工具item与无法确认退出会令scorer失败。独审纯10例50断言、Adapter25例320断言，另只读核fake PID/两个端口与冻结SHA，见independent-review.md。Snapshot-01首次fake曾误拒正常userMessage、fetch0/reserve0，原失败保留；修复事件回放原红后Snapshot-02唯一fake通过104 token，不能改写首失败。

仅证明文本协议和工程接线。未验研究正确性、完整四探针、真实DeepSeek、当前Web可见交互或其他平台。官方DeepSeek仍优先，既有地址鉴权401仍是未解除外部条件。driver自有TMPDIR不向原生Codex子进程转发，native使用系统默认tmp；独立HOME/CODEX_HOME及原权限profile保持，不能称所有子进程均独占TMP。

执行Root；准备real_smoke_prepare，独审glm_smoke_review。skills verification-before-completion、requesting-code-review；未使用MCP。
