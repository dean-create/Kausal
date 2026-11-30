// 公开只读演示格式；不是研究、权限或模型能力的事实源。
import type { GatewayEvent } from "../../../packages/contract/src"

export const DEMO_ID = "synthetic-panel-v1" as const
export const WEB_BASE_URL = (() => {
  const b = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL || "/"
  return b.endsWith("/") ? b : `${b}/`
})()
export const DEMO_ROOT = `${WEB_BASE_URL}demos/${DEMO_ID}`
export type DemoFile = { path: string; sha256: string; bytes: number; role: "input" | "output" | "code"; rows?: number }
export type DemoManifest = {
  schema: "killstata_demo_manifest"; version: 1; id: typeof DEMO_ID
  recording: { path: "recording.json"; sha256: string; bytes: number }
  files: DemoFile[]
}
export type DemoRecording = {
  schema: "killstata_demo_recording"; version: 1
  meta: {
    id: typeof DEMO_ID; title: string; source: "scripted-offline"; thread: string; note: string
    toolchain: { codexVersion: string; pythonVersion: string; engineDigest: string }
    facts: { leftRows: number; rightRows: number; matchedRows: number; entityCount: number; years: [number, number]; feCoefficient: number }
  }
  events: { t: number; ev: GatewayEvent }[]
}
