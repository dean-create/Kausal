// 实时模型结果：命令跑完后，摘要输出目录里的 save_result 或严格AR-F数值声明，推给前端。
// 这只是“过程结果”，不是交付；只转述文件里的字段，不判断口径对错。路径与符号链接按交付同样的规则校验。
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { ResultSummary, ResultTerm, SavedResult } from "../../../packages/contract/src"
import { parseArFResult, parseArFResultText } from "../../../packages/contract/src/arci"
import type { WorkspacePaths } from "./workspaces"

export const MAX_RESULT_BYTES = 2 * 1024 * 1024
const MAX_FILES = 2000, MAX_DEPTH = 4, MAX_TERMS = 12
const file = (w: WorkspacePaths) => path.join(w.root, "results.json")

export function listResults(w: WorkspacePaths): SavedResult[] {
  try { return existsSync(file(w)) ? JSON.parse(readFileSync(file(w), "utf8")) : [] } catch { return [] }
}
function save(w: WorkspacePaths, all: SavedResult[]) { const tmp = file(w) + ".tmp"; writeFileSync(tmp, JSON.stringify(all)); renameSync(tmp, file(w)) }

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null)
const str = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 300) : null)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** 仅摘要 save_result 或严格AR-F声明；原始AR-F文本不得先舍入成对象后再验。 */
export function summarize(rec: any, rawText?: string): ResultSummary | null {
  if (rawText !== undefined) {
    try { rec = parseArFResultText(rawText) }
    catch {
      try { rec = JSON.parse(rawText) } catch { return null }
      if (rec?.schema === "killstata_ar_f_result") return null
    }
  }
  if (rec?.schema === "killstata_ar_f_result") {
    try {
      const arF = parseArFResult(rec)
      return { label: null, dependent: null, library: "killstata.ar_f", modelClass: "ArFConfidenceSet", spec: null, vcovType: null, nobs: arF.nobs,
        clusters: { variables: [], counts: {} }, fixedEffects: [], terms: [], termCount: 0, arF }
    } catch { return null }
  }
  if (!rec || typeof rec !== "object" || typeof rec.schema_version !== "number") return null
  const c = rec.coefficients
  if (!c || !Array.isArray(c.names) || !Array.isArray(c.estimate)) return null
  const names = c.names.map(String)
  const terms: ResultTerm[] = names.slice(0, MAX_TERMS).map((name: string, i: number) => ({
    name: name.slice(0, 120), estimate: num(arr(c.estimate)[i]), stdError: num(arr(c.std_error)[i]), p: num(arr(c.p)[i]),
  }))
  const counts: Record<string, number | null> = {}
  for (const [k, v] of Object.entries(rec.clusters?.counts ?? {}).slice(0, 4)) counts[String(k).slice(0, 80)] = num(v)
  const keyStats: { label: string; value: string }[] = []
  if (Array.isArray(rec.extra?.key_stats)) {
    for (const item of rec.extra.key_stats) {
      if (keyStats.length >= 4) break
      if (!item || typeof item !== "object") continue
      const label = str((item as any).label)?.slice(0, 80)
      const value = str((item as any).value)?.slice(0, 120)
      if (label && value) keyStats.push({ label, value })
    }
  }
  return {
    label: str(rec.label), dependent: str(rec.dependent), library: str(rec.library), modelClass: str(rec.model_class), spec: str(rec.spec),
    vcovType: str(rec.vcov?.type), nobs: num(rec.nobs),
    clusters: { variables: arr(rec.clusters?.variables).map(String).slice(0, 4), counts },
    fixedEffects: arr(rec.fixed_effects).map(String).slice(0, 8), terms, termCount: names.length,
    ...(keyStats.length ? { keyStats } : {}),
  }
}

/** 回合开始时的输出目录快照：路径 → 修改时间与大小。扫描时只认快照之后新出现或改动过的文件。 */
export type OutputSnapshot = Map<string, string>
const stamp = (st: { mtimeMs: number; size: number }) => `${st.mtimeMs}:${st.size}`
export function snapshotOutputs(w: WorkspacePaths): OutputSnapshot {
  const snap: OutputSnapshot = new Map()
  if (!existsSync(w.outputs)) return snap
  for (const full of candidates(realpathSync(w.outputs))) { try { snap.set(full, stamp(lstatSync(full))) } catch { /* 已删除 */ } }
  return snap
}

/** 输出目录下（不跟随符号链接）不超过大小上限的 .json 文件。 */
function candidates(root: string): string[] {
  const out: string[] = []; let seen = 0
  const walk = (dir: string, depth: number) => {
    let entries: string[]; try { entries = readdirSync(dir) } catch { return }
    for (const n of entries) {
      if (++seen > MAX_FILES) return
      const full = path.join(dir, n); let st; try { st = lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) { if (depth < MAX_DEPTH && !n.startsWith(".")) walk(full, depth + 1); continue }
      if (st.isFile() && n.toLowerCase().endsWith(".json") && st.size <= MAX_RESULT_BYTES) out.push(full)
    }
  }
  walk(root, 0); return out
}

/**
 * 扫描本回合新写出或改写的结果文件（与回合开始时的快照比较）；新的或内容变化的才返回并记入 results.json。
 * 同一线程同一路径只保留最新一份。
 */
/** by：本次扫描由哪条命令完成触发，及它的运行时间窗；文件修改时间落在窗内才把结果归属给它。 */
export function scanResults(w: WorkspacePaths, threadId: string, turnId: string, before: OutputSnapshot, by?: { itemId: string; startedAt: number; endedAt: number }): SavedResult[] {
  if (!existsSync(w.outputs)) return []
  const root = realpathSync(w.outputs); const all = listResults(w); const fresh: SavedResult[] = []
  for (const full of candidates(root)) {
    try { if (before.get(full) === stamp(lstatSync(full))) continue } catch { continue }
    let real: string; try { real = realpathSync(full) } catch { continue }
    if (!real.startsWith(root + path.sep)) continue
    let text: string; try { text = readFileSync(real, "utf8") } catch { continue }
    if (text.length > MAX_RESULT_BYTES) continue
    const summary = summarize(undefined, text); if (!summary) continue
    const rel = path.relative(root, real).split(path.sep).join("/")
    const id = createHash("sha256").update(threadId + "\0" + rel + "\0" + text).digest("hex").slice(0, 16)
    if (all.some((r) => r.id === id)) continue
    const modifiedAt = lstatSync(real).mtimeMs
    const r: SavedResult = { id, threadId, turnId, path: rel, modifiedAt, summary, ...(by && modifiedAt >= by.startedAt - 1000 && modifiedAt <= by.endedAt + 1000 ? { itemId: by.itemId } : {}) }
    const i = all.findIndex((x) => x.threadId === threadId && x.path === rel)
    if (i >= 0) all.splice(i, 1)
    all.push(r); fresh.push(r)
  }
  if (fresh.length) save(w, all.slice(-500))
  return fresh
}
