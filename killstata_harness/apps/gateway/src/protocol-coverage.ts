// 协议覆盖矩阵：Codex app-server（运行时二进制导出的协议，见 test/fixtures/codex-protocol.json）会发给我们的每一种
// 服务端通知、服务端请求和 ThreadItem 类型，各自在 Gateway/Web 里怎么处理、为什么。
// 测试 protocol-coverage.test.ts 保证：快照里的每一种都登记在这里；这里没有多余的；
// 声称“显示/合并/仅日志”的，worker.ts 里确实有对应的 case；声称“有意忽略”的，worker.ts 里确实没有。
// basis：理由的依据——config=由我们写的 Codex 配置保证（测试会核对配置文本）；source=读 Codex 源码得出；
//        unchecked=尚未用真实会话录像核对（文档里会列出来，别当成已证实）。
export type How = "显示" | "合并" | "仅日志" | "有意忽略" | "拒绝"
export type Basis = "config" | "source" | "unchecked"
export type Entry = { how: How; why: string; basis: Basis; /** basis=config 时，生成的 Codex 配置文本里必须出现的片段；以 ! 开头表示必须不出现 */ guard?: string }

const ign = (why: string, basis: Basis = "source", guard?: string): Entry => ({ how: "有意忽略", why, basis, guard })
const shown = (why: string): Entry => ({ how: "显示", why, basis: "source" })
const merged = (why: string): Entry => ({ how: "合并", why, basis: "source" })
const logged = (why: string): Entry => ({ how: "仅日志", why, basis: "source" })

const realtime = ign("实时语音/多模态会话接口，本产品不使用")
const lifecycle = (what: string) => ign(`${what}由 Gateway 自己的 HTTP 调用发起，结果在接口返回/列表里读取，不依赖推送`)
const notUsed = (what: string) => ign(`${what}：本产品不使用，也没有开启对应功能`)

export const notifications: Record<string, Entry> = {
  // 回合与条目：对话流的主干
  "turn/started": shown("记录活动回合，推 turn.started"),
  "turn/completed": shown("推 turn.completed（带状态与中文错误），并在这里扫描模型结果、记录未交付"),
  "item/started": shown("推 item.started，Web 按条目类型渲染"),
  "item/completed": shown("推 item.completed；命令完成时扫描模型结果文件"),
  "item/agentMessage/delta": merged("正文增量，Web 按帧合并后流式显示"),
  "item/reasoning/textDelta": merged("思考增量，合并进思考条目"),
  "item/reasoning/summaryTextDelta": merged("思考摘要增量，同上"),
  "item/reasoning/summaryPartAdded": ign("只是摘要分段标记，文字已经由 summaryTextDelta 合并显示"),
  "item/plan/delta": merged("方案增量，合并进 plan 条目（先出方案模式）"),
  "item/commandExecution/outputDelta": merged("命令输出增量，合并进命令条目"),
  "turn/plan/updated": shown("更新计划面板（update_plan 的投影）"),
  "thread/tokenUsage/updated": merged("推 thread.usage，上下文用量"),
  "error": shown("经 humanizeNotice 改写成中文后显示；重试中的提示会被后续内容清掉"),
  "warning": shown("经 humanizeNotice 过滤/改写后显示；开发者提示不显示"),
  "hook/completed": merged("交付闸门 hook 失败时提示“没有经过检查”；成功不打扰用户"),
  "hook/started": ign("闸门检查开始对用户没有信息量，失败由 hook/completed 提示"),
  "serverRequest/resolved": shown("Codex 撤销待答请求（例如提问期间用户点了停止）时作废这张卡并推 interaction.resolved"),
  // 文件变更与差异：apply_patch 在研究流里很少用，产物以 outputs 里的文件为准
  "item/fileChange/outputDelta": ign("补丁文本的流式增量；fileChange 条目完成时整体显示"),
  "item/fileChange/patchUpdated": ign("补丁内容变化的通知；fileChange 条目完成时整体显示，中途不需要逐次刷新"),
  "turn/diff/updated": ign("整回合的 diff 汇总；研究产物看 outputs 文件，不是代码 diff"),
  "item/commandExecution/terminalInteraction": ign("只在交互式终端（write_stdin）下出现，我们的命令不开终端", "unchecked"),
  // 只记日志：不打扰用户，但出问题时要能查
  "configWarning": logged("多半说明我们生成的 Codex 配置有问题，是开发者要看的，不是用户要看的"),
  "deprecationNotice": logged("Codex 自身的弃用提示，升级时才需要关心"),
  "guardianWarning": logged("自动审批审查的警告；我们没有启用，万一出现至少留下记录"),
  // 能力未开启 / 按需管理
  "item/mcpToolCall/progress": ign("MCP 工具调用的进度通知；结果在 mcpToolCall 条目完成时展示", "source"),
  "mcpServer/event/stream/notification": ign("MCP 服务端事件流通知；状态通过 mcpServerStatus/list 按需查询", "source"),
  "mcpServer/oauthLogin/completed": ign("MCP OAuth 登录通知；当前仅支持令牌/请求头鉴权", "source"),
  "mcpServer/startupStatus/updated": ign("MCP 启动状态推送；连接状态由 /api/mcp 主动探测返回", "source"),
  "app/list/updated": ign("apps 功能已关闭", "config", "apps = false"),
  "skills/changed": ign("内置技能关闭，技能由 Gateway 在准备工作区时复制，不监听变化", "config", "[skills.bundled]"),
  "thread/goal/updated": ign("goals 功能已关闭", "config", "goals = false"),
  "thread/goal/cleared": ign("goals 功能已关闭", "config", "goals = false"),
  "thread/prediction/updated": notUsed("提示预测"),
  "thread/sample/textDelta": notUsed("线程采样（thread/sample）的流式增量"),
  "thread/queue/changed": notUsed("线程消息排队（我们用 steer 补充，不用排队）"),
  "thread/attachment/updated": notUsed("线程附件（上传走 Gateway 自己的输入目录）"),
  "thread/project/updated": notUsed("Codex 项目管理"),
  "project/changed": notUsed("Codex 项目管理"),
  "thread/environment/connected": notUsed("远程执行环境"),
  "thread/environment/disconnected": notUsed("远程执行环境"),
  "remoteControl/status/changed": notUsed("远程控制"),
  "externalAgentConfig/import/progress": ign("从其他智能体导入配置：插件功能已关闭", "config", "plugins = false"),
  "externalAgentConfig/import/completed": ign("从其他智能体导入配置：插件功能已关闭", "config", "plugins = false"),
  "fs/changed": notUsed("Codex 文件监听接口，Gateway 自己扫描输出目录"),
  "fuzzyFileSearch/sessionUpdated": notUsed("模糊文件搜索接口"),
  "fuzzyFileSearch/sessionCompleted": notUsed("模糊文件搜索接口"),
  "command/exec/outputDelta": merged("独立验证命令（command/exec）的 stdout/stderr 流式增量，并入对应 processId 的验证命令采集"),
  "process/outputDelta": ign("独立 process 接口的输出，Gateway 不调用该接口"),
  "process/exited": ign("独立 process 接口的退出通知，Gateway 不调用该接口"),
  // 账号、模型与安全：用的是自己的适配层，没有 ChatGPT 账号
  "account/updated": ign("不使用 ChatGPT 账号；模型凭据由 Gateway 适配层管理", "config", 'model_provider = "adapter"'),
  "account/login/completed": ign("不使用 ChatGPT 账号；固定走 Gateway 适配层", "config", 'model_provider = "adapter"'),
  "account/rateLimits/updated": ign("这是 OpenAI 账号的额度；上游限流由适配层的 429 经 Codex 重试，用户看到中文提示"),
  "account/gatewayOAuth/changed": ign("不使用 OAuth 登录"),
  "modelProvider/authRecoveryStarted": ign("认证恢复流程不适用于固定令牌；认证失败会作为 error 显示（401 有专门中文提示）"),
  "modelProvider/authRecoveryCompleted": ign("认证恢复流程不适用于固定令牌；失败时已作为 error 显示"),
  "model/rerouted": ign("模型由适配层按设置固定，Codex 不会改道", "unchecked"),
  "model/verification": ign("OpenAI 的模型校验功能，国产模型不适用"),
  "model/safetyBuffering/updated": ign("OpenAI 的安全缓冲功能，国产模型不适用"),
  "turn/moderationMetadata": ign("OpenAI 的内容审核元数据，不适用"),
  "item/autoApprovalReview/started": ign("自动审批审查已显式关闭（approvals_reviewer=user、guardian_approval=false），所有审批交给用户", "config", 'approvals_reviewer = "user"'),
  "item/autoApprovalReview/completed": ign("自动审批审查已显式关闭（approvals_reviewer=user、guardian_approval=false），所有审批交给用户", "config", 'approvals_reviewer = "user"'),
  "autoApprovalReview/strictReviewRequired": ign("自动审批审查已显式关闭（approvals_reviewer=user、guardian_approval=false），所有审批交给用户", "config", "guardian_approval = false"),
  "windows/worldWritableWarning": ign("Windows 沙箱工作目录权限提示，当前工作区由 Gateway 按项目隔离管理"),
  "windowsSandbox/setupCompleted": ign("只在 Windows 沙箱出现"),
  // 线程生命周期：我们发起的操作，结果在接口返回里
  "thread/started": lifecycle("新建线程"),
  "thread/archived": lifecycle("归档"),
  "thread/unarchived": lifecycle("取消归档"),
  "thread/deleted": lifecycle("删除"),
  "thread/closed": lifecycle("关闭"),
  "thread/reverted": lifecycle("回退"),
  "thread/name/updated": lifecycle("改名"),
  "thread/settings/updated": lifecycle("线程设置"),
  "thread/readState/changed": ign("已读状态是 Codex 客户端的概念，我们不用"),
  "thread/status/changed": ign("运行状态由 turn/started 与 turn/completed 自己维护"),
  "thread/compacted": ign("压缩在对话里由 contextCompaction 条目显示，这条通知是同一件事"),
  // 实时会话（语音）
  "thread/realtime/started": realtime, "thread/realtime/closed": realtime, "thread/realtime/error": realtime, "thread/realtime/sdp": realtime,
  "thread/realtime/itemAdded": realtime, "thread/realtime/item/started": realtime, "thread/realtime/item/completed": realtime,
  "thread/realtime/item/transcript/delta": realtime, "thread/realtime/transcript/delta": realtime, "thread/realtime/transcript/done": realtime,
  "thread/realtime/outputAudio/delta": realtime,
  "thread/search/partial": ign("线程全文检索流式部分结果，本产品搜索由 Gateway 本地索引承担", "source"),
  "thread/section/changed": ign("Codex CLI 会话分段元数据变更，本产品对话流按回合展示", "source"),
}

export const serverRequests: Record<string, Entry> = {
  "item/commandExecution/requestApproval": shown("审批卡：允许一次/拒绝；只按原请求 ID 回复"),
  "item/fileChange/requestApproval": shown("审批卡：修改文件前需要用户允许一次或拒绝"),
  "item/permissions/requestApproval": shown("审批卡：申请额外权限（如联网）时由用户决定"),
  "item/tool/requestUserInput": shown("提问卡：选项与自由文本，数字键作答"),
  "item/tool/call": merged("动态工具（research_deliver 交付）由 Gateway 自己执行并回应，结果在流里以交付卡显示"),
  "mcpServer/elicitation/request": shown("审批卡：MCP 工具请求用户输入或确认时由用户作答，不默认批准"),
  "account/chatgptAuthTokens/refresh": { how: "拒绝", why: "不使用 ChatGPT 账号", basis: "source" },
  "attestation/generate": { how: "拒绝", why: "OpenAI 账号的设备证明，不适用", basis: "source" },
  "applyPatchApproval": { how: "拒绝", why: "旧版（v1）审批请求；v2 协议下使用 fileChange/requestApproval", basis: "source" },
  "execCommandApproval": { how: "拒绝", why: "旧版（v1）审批请求；v2 协议下使用 commandExecution/requestApproval", basis: "source" },
}

/** ThreadItem：Web 的 ItemView/buildBlocks 是否显示。 */
export const itemTypes: Record<string, Entry> = {
  userMessage: shown("用户消息气泡"),
  agentMessage: shown("正文（Markdown，流式）"),
  reasoning: merged("并入过程步骤：“思考过程”行，可展开"),
  commandExecution: merged("并入过程步骤：动词 + 命令 + 用时，可展开看输出"),
  fileChange: merged("并入过程步骤（apply_patch）"),
  dynamicToolCall: shown("research_deliver 显示为交付卡；其他动态工具并入过程步骤"),
  plan: shown("方案卡（先出方案模式）"),
  contextCompaction: shown("“已压缩较早的上下文”分隔线"),
  hookPrompt: ign("闸门要求继续时注入的内部提示，用户看到的是模型随后的继续输出与未交付提示", "unchecked"),
  functionCallOutput: ign("工具输出的回传项，对应的命令已在 commandExecution 条目里显示", "unchecked"),
  mcpToolCall: merged("并入过程步骤：MCP 服务器外部工具调用与输出"),
  webSearch: ign("联网搜索已关闭（研究要可复现，不引入未记录的网页内容）", "config", 'web_search = "disabled"'),
  collabAgentToolCall: ign("多智能体协作已关闭", "config", "[agents]\nenabled = false"),
  subAgentActivity: ign("多智能体协作已关闭，不会产生子智能体活动", "config", "[agents]\nenabled = false"),
  imageView: ign("模型用 view_image 看图时出现；图片是研究文件，用户在“过程文件”里看，不在流里重复显示", "unchecked"),
  imageGeneration: ign("本产品不开放图片生成工具", "unchecked"),
  sleep: ign("等待型条目，没有可展示的内容", "unchecked"),
  enteredReviewMode: ign("Codex 的代码审查模式，本产品不使用"),
  exitedReviewMode: ign("Codex 的代码审查模式，本产品不使用"),
}

const basisLabel: Record<Basis, string> = { config: "配置", source: "源码", unchecked: "未核对" }
const row = (name: string, e: Entry) => `| \`${name}\` | ${e.how} | ${e.why.replaceAll("|", "\\|")} | ${basisLabel[e.basis]} |`
const table = (title: string, rec: Record<string, Entry>) => [`## ${title}（${Object.keys(rec).length}）`, "", "| 名称 | 处理 | 理由 | 依据 |", "|---|---|---|---|", ...Object.keys(rec).sort().map((k) => row(k, rec[k]!)), ""].join("\n")

/** docs/protocol-coverage.md 的内容：由矩阵生成，测试保证文件与它一致，不手改。 */
export function renderCoverageDoc(codexRuntime: string) {
  const all = [...Object.values(notifications), ...Object.values(serverRequests), ...Object.values(itemTypes)]
  const unchecked = all.filter((e) => e.basis === "unchecked").length
  return [
    "# 协议覆盖矩阵", "",
    `Codex 运行时：${codexRuntime}。协议来自运行时二进制自己导出的 JSON Schema（\`bun scripts/protocol-snapshot.ts\`），不是读源码也不是凭印象。`,
    "本文件由 `apps/gateway/src/protocol-coverage.ts` 生成，不要手改；改矩阵后运行上面的命令重新生成。", "",
    "处理方式：**显示**＝用户能看到；**合并**＝并入别的显示（如流式增量）；**仅日志**＝只写 Gateway 日志；**有意忽略**＝理由写在表里；**拒绝**＝服务端请求被明确拒绝，不默认批准。",
    "依据：**配置**＝由我们写的 Codex 配置保证，测试会核对配置文本；**源码**＝读 Codex 源码得出；**未核对**＝还没用真实会话录像证实，不要当成已验证。",
    `当前共 ${all.length} 项，其中依据为“未核对”的 ${unchecked} 项。`, "",
    table("服务端通知", notifications), table("服务端请求", serverRequests), table("条目类型（ThreadItem）", itemTypes),
  ].join("\n")
}
