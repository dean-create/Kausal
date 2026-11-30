// 归档内的工程重放合同；不是产品完成凭证、签名或科研认证。
import type { ExecutionBinding } from "./execution-plan"
import type { MainSpec } from "./index"
export const PORTABLE_REPRODUCTION_FILES = ["model.result.json", "model.result.csv", "run.observed.json", "data.preview.observed.json"] as const
export type PortableReproductionEnvironment = { python: string; numpy: string; pandas: string; scipy: string; pyfixest?: string }
export type PortableReproductionRun = {
  schema: "killstata_portable_run"; version: 1
  resultKind?: "arci"
  workspaceId: string; deliveryId: string; threadId: string; turnId: string; runId: string; specId: string; specRevision: 1
  spec: MainSpec; executionBinding: ExecutionBinding; codeDigest: string; executionSHA256: string
  preview: { preparedRunId: string; expected: { sha256: string; bytes: number }; observed: { path: string; sha256: string; bytes: number }; previewDigest: string }
  artifacts: { path: string; sha256: string; bytes: number }[]
  environment: PortableReproductionEnvironment
}
export type PortableReportRenderer = {
  schema: "killstata_report_renderer"; version: 1; workspaceId: string; reportId: string
  origin: "captured_before_execution" | "recovered_exact_fingerprint"
  digest: string; files: { path: string; sha256: string; bytes: number }[]
}
type PortableReproductionBase = {
  schema: "killstata_portable_reproduction"
  resultKind?: "arci"
  workspaceId: string; deliveryId: string; threadId: string; runId: string; codeDigest: string
  environment: PortableReproductionEnvironment
  expected: { path: typeof PORTABLE_REPRODUCTION_FILES[number]; sha256: string; bytes: number }[]
  files: { path: string; sha256: string; bytes: number; role: "bootstrap" | "metadata" | "input" | "code" | "expected" | "renderer" | "derived" }[]
}
export type PortableReproductionManifest = PortableReproductionBase & (
  | { version: 1; report?: never }
  | { version: 2; report: { id: string; rendererDigest: string; rendererOrigin: PortableReportRenderer["origin"] } }
)
export type PortableScriptReproductionManifest = {
  schema: "killstata_portable_reproduction"
  version: 3
  mode: "script"
  workspaceId: string; deliveryId: string; threadId: string; entrypoint: string
  support: string[]
  codeDigest: string
  environment: Record<string, string>
  expected: { path: string; sha256: string; bytes: number }[]
  files: { path: string; sha256: string; bytes: number; role: "bootstrap" | "metadata" | "input" | "code" | "script" | "expected" }[]
}
