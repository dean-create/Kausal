// 研究结果记录：每个研究一份追加写的 jsonl，放在工作区根目录的 outcomes/（沙箱写不到）。
// 用途：事后（人或脚本）统计“交付为什么被拒、复现为什么不一致、熔断了几次、每回合花了多少”，作为改进技能与提示词的依据。
// 只记名称、计数、状态和我们自己生成的拒绝原因，不记数据内容、不记模型的正文；字符串限长并经 redact。
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { paths } from "./config"
import { redact } from "./redact"
import type { WorkspacePaths } from "./workspaces"

export type OutcomeKind = "delivery_refused" | "delivery_created" | "turn_halted" | "turn_completed"
export type Outcome = { at: number; kind: OutcomeKind; threadId: string; turnId?: string; harnessVersion?: string; [k: string]: unknown }
const clip = (s: unknown, n = 600) => redact(String(s ?? "")).slice(0, n)
const dir = (w: WorkspacePaths) => path.join(w.root, "outcomes")
const file = (w: WorkspacePaths, threadId: string) => path.join(dir(w), `${threadId.replace(/[^0-9a-zA-Z-]/g, "").slice(0, 80)}.jsonl`)

export function appendOutcome(w: WorkspacePaths, rec: Outcome) {
  try {
    mkdirSync(dir(w), { recursive: true })
    const safe: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(rec)) safe[k] = typeof v === "string" ? clip(v) : Array.isArray(v) ? v.slice(0, 40).map((x) => (typeof x === "string" ? clip(x, 200) : x)) : v
    appendFileSync(file(w, rec.threadId), JSON.stringify({ harnessVersion: harnessVersion().version, ...safe }) + "\n")
  } catch { /* 记录失败不能影响研究 */ }
}
const OUTCOME_KINDS = new Set<string>(["delivery_refused", "delivery_created", "turn_halted", "turn_completed"])

export function readOutcomes(w: WorkspacePaths, threadId?: string): Outcome[] {
  const out: Outcome[] = []
  try { for (const n of threadId ? [path.basename(file(w, threadId))] : readdirSync(dir(w))) {
    if (!n.endsWith(".jsonl")) continue
    for (const l of readFileSync(path.join(dir(w), n), "utf8").split("\n")) { if (l.trim()) try { const row = JSON.parse(l); if (row && typeof row === "object" && typeof row.kind === "string" && OUTCOME_KINDS.has(row.kind)) out.push(row) } catch { /* 跳过坏行 */ } }
  } } catch { /* 目录不存在 = 没有记录 */ }
  return out.sort((a, b) => a.at - b.at)
}

/**
 * 可进化层的版本：技能文件、系统提示词、方法必做诊断表的内容哈希。
 * 每次交付、每条结果记录、每次评测都带上它，才能回答“这个结果是哪一版技能和提示词下得到的”。
 */
export function harnessVersion(root: string = paths.harnessRoot): { version: string; parts: Record<string, string> } {
  const h = (files: string[]) => { const x = createHash("sha256"); for (const f of files) { x.update(path.relative(root, f)); try { x.update(readFileSync(f)) } catch { x.update("<missing>") } } return x.digest("hex").slice(0, 12) }
  const skillsDir = path.join(root, "skills"); const skillFiles: string[] = []
  try { for (const n of readdirSync(skillsDir).sort()) { const f = path.join(skillsDir, n, "SKILL.md"); try { if (statSync(f).isFile()) skillFiles.push(f) } catch { /* 不是技能目录 */ } } } catch { /* 没有 skills 目录 */ }
  const parts = { skills: h(skillFiles), instructions: h([path.join(root, "config/base-instructions.md")]), methods: h([path.join(root, "config/method-requirements.json")]) }
  return { version: createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12), parts }
}
