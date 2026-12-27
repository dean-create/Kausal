// 后端可信实验配置；仅共享类型，不创建实验或读取凭据。
import type { AdapterAccounting } from "../../../packages/model-adapter/src/accounting"
import type { Upstream } from "../../../packages/model-adapter/src/server"
import type { SkillSelectionMode } from "./codex-home"
import type { ProductSnapshotRef } from "./execution-snapshot"
export const EXPERIMENT_PROVIDER_IDS = ["deepseek", "zhipu", "qwen", "moonshot", "minimax", "agnes"] as const
export type ExperimentProviderId = (typeof EXPERIMENT_PROVIDER_IDS)[number]
export type GatewayExperiment = { accounting: AdapterAccounting; upstream: Upstream; controlDir: string; providerId?: ExperimentProviderId; product?: ProductSnapshotRef; skillSelection?: SkillSelectionMode }
