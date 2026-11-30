# Contract（公共通信契约）

- 公共 `packages/contract` 由主代理维护，子任务只读（遵循 `killstata_harness/AGENTS.md`）。
- `apps/gateway` 与 `apps/web` 共用此包类型（`src/index.ts`、`src/arci.ts`、`src/portable-repro.ts`，含 `Health.modelName`、`ModelProtocol`、`ProviderCategory`、`ReasoningEffort`、`ReasoningDialect`、`CONTEXT_WINDOW_PRESETS`、`GatewayEvent`、`Interaction*`、`DeliveryProvenance`/`DeliveryVerificationSummary`、`PortableScriptReproductionManifest`、`DataProfile`/`DataProfileSuspicionCode`/`DataDictionary`/`DataDictionaryConsistencyIssue`/`DataDictionaryMemorySuggestion`、`RESEARCH_WORKFLOW_STAGES`/`ResearchWorkflowStage`/`PendingValidator`/`DataQualityGateSummary`、`ExecutionStep` 清洗算子变体 `coerce_numeric`/`pad_code`/`deduplicate`/`dropna`、`ArFResult` 等）；修改请求/响应字段、事件或错误码时，须同步检查两端校验、HTTP 状态码、SSE 顺序/重复/重连、取消与错误展示。
- 不在此包放置后端私有实现、运行时副作用、模型适配器细节或凭据字段。
- 修改后运行 `bun --no-env-file run typecheck:release` 与 Gateway/Web 相关测试确认两端契约一致。
