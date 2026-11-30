// 研究计划的最新快照：Codex 的 update_plan 只以事件下发，thread/read 里没有对应条目，
// 所以 Gateway 为每个线程保留最新一份（投影，不是第二份对话状态），刷新页面和重启 Gateway 后仍能恢复。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { PlanStep, ThreadPlan } from "../../../packages/contract/src"
import type { WorkspacePaths } from "./workspaces"

const dir = (w: WorkspacePaths) => path.join(w.codexHome, "plans")
const okId = (id: string) => /^[0-9a-zA-Z-]+$/.test(id)
const STATUS: Record<string, PlanStep["status"]> = { pending: "pending", in_progress: "inProgress", inProgress: "inProgress", completed: "completed" }

/** 只接受结构正确的计划；步骤文字截断，数量封顶，状态归一。 */
export function normalizePlan(p: any): ThreadPlan | undefined {
  if (!p || !okId(String(p.threadId ?? "")) || !Array.isArray(p.plan)) return undefined
  const plan = p.plan.slice(0, 30).map((s: any) => ({ step: String(s?.step ?? "").slice(0, 300), status: STATUS[String(s?.status)] ?? "pending" })).filter((s: PlanStep) => s.step)
  if (!plan.length) return undefined
  return { threadId: p.threadId, turnId: String(p.turnId ?? ""), explanation: p.explanation ? String(p.explanation).slice(0, 500) : undefined, plan }
}
export function savePlan(w: WorkspacePaths, plan: ThreadPlan) { mkdirSync(dir(w), { recursive: true, mode: 0o700 }); writeFileSync(path.join(dir(w), `${plan.threadId}.json`), JSON.stringify(plan)) }
export function listPlans(w: WorkspacePaths): ThreadPlan[] {
  if (!existsSync(dir(w))) return []
  return readdirSync(dir(w)).filter((f) => f.endsWith(".json")).flatMap((f) => { try { const p = normalizePlan(JSON.parse(readFileSync(path.join(dir(w), f), "utf8"))); return p ? [p] : [] } catch { return [] } })
}
