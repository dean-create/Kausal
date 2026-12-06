# 协议覆盖矩阵

Codex 运行时：codex-cli 0.166.0。协议来自运行时二进制自己导出的 JSON Schema（`bun scripts/protocol-snapshot.ts`），不是读源码也不是凭印象。
本文件由 `apps/gateway/src/protocol-coverage.ts` 生成，不要手改；改矩阵后运行上面的命令重新生成。

处理方式：**显示**＝用户能看到；**合并**＝并入别的显示（如流式增量）；**仅日志**＝只写 Gateway 日志；**有意忽略**＝理由写在表里；**拒绝**＝服务端请求被明确拒绝，不默认批准。
依据：**配置**＝由我们写的 Codex 配置保证，测试会核对配置文本；**源码**＝读 Codex 源码得出；**未核对**＝还没用真实会话录像证实，不要当成已验证。
当前共 114 项，其中依据为“未核对”的 7 项。

## 服务端通知（85）

| 名称 | 处理 | 理由 | 依据 |
|---|---|---|---|
| `account/gatewayOAuth/changed` | 有意忽略 | 不使用 OAuth 登录 | 源码 |
| `account/login/completed` | 有意忽略 | 不使用 ChatGPT 账号；固定走 Gateway 适配层 | 配置 |
| `account/rateLimits/updated` | 有意忽略 | 这是 OpenAI 账号的额度；上游限流由适配层的 429 经 Codex 重试，用户看到中文提示 | 源码 |
| `account/updated` | 有意忽略 | 不使用 ChatGPT 账号；模型凭据由 Gateway 适配层管理 | 配置 |
| `app/list/updated` | 有意忽略 | apps 功能已关闭 | 配置 |
| `autoApprovalReview/strictReviewRequired` | 有意忽略 | 自动审批审查没有启用，所有审批交给用户（approval_policy=on-request） | 配置 |
| `command/exec/outputDelta` | 合并 | 独立验证命令（command/exec）的 stdout/stderr 流式增量，并入对应 processId 的验证命令采集 | 源码 |
| `configWarning` | 仅日志 | 多半说明我们生成的 Codex 配置有问题，是开发者要看的，不是用户要看的 | 源码 |
| `deprecationNotice` | 仅日志 | Codex 自身的弃用提示，升级时才需要关心 | 源码 |
| `error` | 显示 | 经 humanizeNotice 改写成中文后显示；重试中的提示会被后续内容清掉 | 源码 |
| `externalAgentConfig/import/completed` | 有意忽略 | 从其他智能体导入配置：插件功能已关闭 | 配置 |
| `externalAgentConfig/import/progress` | 有意忽略 | 从其他智能体导入配置：插件功能已关闭 | 配置 |
| `fs/changed` | 有意忽略 | Codex 文件监听接口，Gateway 自己扫描输出目录：本产品不使用，也没有开启对应功能 | 源码 |
| `fuzzyFileSearch/sessionCompleted` | 有意忽略 | 模糊文件搜索接口：本产品不使用，也没有开启对应功能 | 源码 |
| `fuzzyFileSearch/sessionUpdated` | 有意忽略 | 模糊文件搜索接口：本产品不使用，也没有开启对应功能 | 源码 |
| `guardianWarning` | 仅日志 | 自动审批审查的警告；我们没有启用，万一出现至少留下记录 | 源码 |
| `hook/completed` | 合并 | 交付闸门 hook 失败时提示“没有经过检查”；成功不打扰用户 | 源码 |
| `hook/started` | 有意忽略 | 闸门检查开始对用户没有信息量，失败由 hook/completed 提示 | 源码 |
| `item/agentMessage/delta` | 合并 | 正文增量，Web 按帧合并后流式显示 | 源码 |
| `item/autoApprovalReview/completed` | 有意忽略 | 自动审批审查没有启用，所有审批交给用户（approval_policy=on-request） | 配置 |
| `item/autoApprovalReview/started` | 有意忽略 | 自动审批审查没有启用，所有审批交给用户（approval_policy=on-request） | 配置 |
| `item/commandExecution/outputDelta` | 合并 | 命令输出增量，合并进命令条目 | 源码 |
| `item/commandExecution/terminalInteraction` | 有意忽略 | 只在交互式终端（write_stdin）下出现，我们的命令不开终端 | 未核对 |
| `item/completed` | 显示 | 推 item.completed；命令完成时扫描模型结果文件 | 源码 |
| `item/fileChange/outputDelta` | 有意忽略 | 补丁文本的流式增量；fileChange 条目完成时整体显示 | 源码 |
| `item/fileChange/patchUpdated` | 有意忽略 | 补丁内容变化的通知；fileChange 条目完成时整体显示，中途不需要逐次刷新 | 源码 |
| `item/mcpToolCall/progress` | 有意忽略 | MCP 工具调用的进度通知；结果在 mcpToolCall 条目完成时展示 | 源码 |
| `item/plan/delta` | 合并 | 方案增量，合并进 plan 条目（先出方案模式） | 源码 |
| `item/reasoning/summaryPartAdded` | 有意忽略 | 只是摘要分段标记，文字已经由 summaryTextDelta 合并显示 | 源码 |
| `item/reasoning/summaryTextDelta` | 合并 | 思考摘要增量，同上 | 源码 |
| `item/reasoning/textDelta` | 合并 | 思考增量，合并进思考条目 | 源码 |
| `item/started` | 显示 | 推 item.started，Web 按条目类型渲染 | 源码 |
| `mcpServer/event/stream/notification` | 有意忽略 | MCP 服务端事件流通知；状态通过 mcpServerStatus/list 按需查询 | 源码 |
| `mcpServer/oauthLogin/completed` | 有意忽略 | MCP OAuth 登录通知；当前仅支持令牌/请求头鉴权 | 源码 |
| `mcpServer/startupStatus/updated` | 有意忽略 | MCP 启动状态推送；连接状态由 /api/mcp 主动探测返回 | 源码 |
| `model/rerouted` | 有意忽略 | 模型由适配层按设置固定，Codex 不会改道 | 未核对 |
| `model/safetyBuffering/updated` | 有意忽略 | OpenAI 的安全缓冲功能，国产模型不适用 | 源码 |
| `model/verification` | 有意忽略 | OpenAI 的模型校验功能，国产模型不适用 | 源码 |
| `modelProvider/authRecoveryCompleted` | 有意忽略 | 认证恢复流程不适用于固定令牌；失败时已作为 error 显示 | 源码 |
| `modelProvider/authRecoveryStarted` | 有意忽略 | 认证恢复流程不适用于固定令牌；认证失败会作为 error 显示（401 有专门中文提示） | 源码 |
| `process/exited` | 有意忽略 | 独立 process 接口的退出通知，Gateway 不调用该接口 | 源码 |
| `process/outputDelta` | 有意忽略 | 独立 process 接口的输出，Gateway 不调用该接口 | 源码 |
| `project/changed` | 有意忽略 | Codex 项目管理：本产品不使用，也没有开启对应功能 | 源码 |
| `remoteControl/status/changed` | 有意忽略 | 远程控制：本产品不使用，也没有开启对应功能 | 源码 |
| `serverRequest/resolved` | 显示 | Codex 撤销待答请求（例如提问期间用户点了停止）时作废这张卡并推 interaction.resolved | 源码 |
| `skills/changed` | 有意忽略 | 内置技能关闭，技能由 Gateway 在准备工作区时复制，不监听变化 | 配置 |
| `thread/archived` | 有意忽略 | 归档由 Gateway 自己的 HTTP 调用发起，结果在接口返回/列表里读取，不依赖推送 | 源码 |
| `thread/attachment/updated` | 有意忽略 | 线程附件（上传走 Gateway 自己的输入目录）：本产品不使用，也没有开启对应功能 | 源码 |
| `thread/closed` | 有意忽略 | 关闭由 Gateway 自己的 HTTP 调用发起，结果在接口返回/列表里读取，不依赖推送 | 源码 |
| `thread/compacted` | 有意忽略 | 压缩在对话里由 contextCompaction 条目显示，这条通知是同一件事 | 源码 |
| `thread/deleted` | 有意忽略 | 删除由 Gateway 自己的 HTTP 调用发起，结果在接口返回/列表里读取，不依赖推送 | 源码 |
| `thread/environment/connected` | 有意忽略 | 远程执行环境：本产品不使用，也没有开启对应功能 | 源码 |
| `thread/environment/disconnected` | 有意忽略 | 远程执行环境：本产品不使用，也没有开启对应功能 | 源码 |
| `thread/goal/cleared` | 有意忽略 | goals 功能已关闭 | 配置 |
| `thread/goal/updated` | 有意忽略 | goals 功能已关闭 | 配置 |
| `thread/name/updated` | 有意忽略 | 改名由 Gateway 自己的 HTTP 调用发起，结果在接口返回/列表里读取，不依赖推送 | 源码 |
| `thread/prediction/updated` | 有意忽略 | 提示预测：本产品不使用，也没有开启对应功能 | 源码 |
| `thread/project/updated` | 有意忽略 | Codex 项目管理：本产品不使用，也没有开启对应功能 | 源码 |
| `thread/queue/changed` | 有意忽略 | 线程消息排队（我们用 steer 补充，不用排队）：本产品不使用，也没有开启对应功能 | 源码 |
| `thread/readState/changed` | 有意忽略 | 已读状态是 Codex 客户端的概念，我们不用 | 源码 |
| `thread/realtime/closed` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/realtime/error` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/realtime/item/completed` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/realtime/item/started` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/realtime/item/transcript/delta` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/realtime/itemAdded` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/realtime/outputAudio/delta` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/realtime/sdp` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/realtime/started` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/realtime/transcript/delta` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/realtime/transcript/done` | 有意忽略 | 实时语音/多模态会话接口，本产品不使用 | 源码 |
| `thread/reverted` | 有意忽略 | 回退由 Gateway 自己的 HTTP 调用发起，结果在接口返回/列表里读取，不依赖推送 | 源码 |
| `thread/settings/updated` | 有意忽略 | 线程设置由 Gateway 自己的 HTTP 调用发起，结果在接口返回/列表里读取，不依赖推送 | 源码 |
| `thread/started` | 有意忽略 | 新建线程由 Gateway 自己的 HTTP 调用发起，结果在接口返回/列表里读取，不依赖推送 | 源码 |
| `thread/status/changed` | 有意忽略 | 运行状态由 turn/started 与 turn/completed 自己维护 | 源码 |
| `thread/tokenUsage/updated` | 合并 | 推 thread.usage，上下文用量 | 源码 |
| `thread/unarchived` | 有意忽略 | 取消归档由 Gateway 自己的 HTTP 调用发起，结果在接口返回/列表里读取，不依赖推送 | 源码 |
| `turn/completed` | 显示 | 推 turn.completed（带状态与中文错误），并在这里扫描模型结果、记录未交付 | 源码 |
| `turn/diff/updated` | 有意忽略 | 整回合的 diff 汇总；研究产物看 outputs 文件，不是代码 diff | 源码 |
| `turn/moderationMetadata` | 有意忽略 | OpenAI 的内容审核元数据，不适用 | 源码 |
| `turn/plan/updated` | 显示 | 更新计划面板（update_plan 的投影） | 源码 |
| `turn/started` | 显示 | 记录活动回合，推 turn.started | 源码 |
| `warning` | 显示 | 经 humanizeNotice 过滤/改写后显示；开发者提示不显示 | 源码 |
| `windows/worldWritableWarning` | 有意忽略 | 只在 Windows 沙箱出现，本产品当前只支持 macOS | 源码 |
| `windowsSandbox/setupCompleted` | 有意忽略 | 只在 Windows 沙箱出现 | 源码 |

## 服务端请求（10）

| 名称 | 处理 | 理由 | 依据 |
|---|---|---|---|
| `account/chatgptAuthTokens/refresh` | 拒绝 | 不使用 ChatGPT 账号 | 源码 |
| `applyPatchApproval` | 拒绝 | 旧版（v1）审批请求；v2 协议下使用 fileChange/requestApproval | 源码 |
| `attestation/generate` | 拒绝 | OpenAI 账号的设备证明，不适用 | 源码 |
| `execCommandApproval` | 拒绝 | 旧版（v1）审批请求；v2 协议下使用 commandExecution/requestApproval | 源码 |
| `item/commandExecution/requestApproval` | 显示 | 审批卡：允许一次/拒绝；只按原请求 ID 回复 | 源码 |
| `item/fileChange/requestApproval` | 显示 | 审批卡：修改文件前需要用户允许一次或拒绝 | 源码 |
| `item/permissions/requestApproval` | 显示 | 审批卡：申请额外权限（如联网）时由用户决定 | 源码 |
| `item/tool/call` | 合并 | 动态工具（research_deliver 交付）由 Gateway 自己执行并回应，结果在流里以交付卡显示 | 源码 |
| `item/tool/requestUserInput` | 显示 | 提问卡：选项与自由文本，数字键作答 | 源码 |
| `mcpServer/elicitation/request` | 显示 | 审批卡：MCP 工具请求用户输入或确认时由用户作答，不默认批准 | 源码 |

## 条目类型（ThreadItem）（19）

| 名称 | 处理 | 理由 | 依据 |
|---|---|---|---|
| `agentMessage` | 显示 | 正文（Markdown，流式） | 源码 |
| `collabAgentToolCall` | 有意忽略 | 多智能体协作已关闭 | 配置 |
| `commandExecution` | 合并 | 并入过程步骤：动词 + 命令 + 用时，可展开看输出 | 源码 |
| `contextCompaction` | 显示 | “已压缩较早的上下文”分隔线 | 源码 |
| `dynamicToolCall` | 显示 | research_deliver 显示为交付卡；其他动态工具并入过程步骤 | 源码 |
| `enteredReviewMode` | 有意忽略 | Codex 的代码审查模式，本产品不使用 | 源码 |
| `exitedReviewMode` | 有意忽略 | Codex 的代码审查模式，本产品不使用 | 源码 |
| `fileChange` | 合并 | 并入过程步骤（apply_patch） | 源码 |
| `functionCallOutput` | 有意忽略 | 工具输出的回传项，对应的命令已在 commandExecution 条目里显示 | 未核对 |
| `hookPrompt` | 有意忽略 | 闸门要求继续时注入的内部提示，用户看到的是模型随后的继续输出与未交付提示 | 未核对 |
| `imageGeneration` | 有意忽略 | 本产品不开放图片生成工具 | 未核对 |
| `imageView` | 有意忽略 | 模型用 view_image 看图时出现；图片是研究文件，用户在“过程文件”里看，不在流里重复显示 | 未核对 |
| `mcpToolCall` | 合并 | 并入过程步骤：MCP 服务器外部工具调用与输出 | 源码 |
| `plan` | 显示 | 方案卡（先出方案模式） | 源码 |
| `reasoning` | 合并 | 并入过程步骤：“思考过程”行，可展开 | 源码 |
| `sleep` | 有意忽略 | 等待型条目，没有可展示的内容 | 未核对 |
| `subAgentActivity` | 有意忽略 | 多智能体协作已关闭，不会产生子智能体活动 | 配置 |
| `userMessage` | 显示 | 用户消息气泡 | 源码 |
| `webSearch` | 有意忽略 | 联网搜索已关闭（研究要可复现，不引入未记录的网页内容） | 配置 |
