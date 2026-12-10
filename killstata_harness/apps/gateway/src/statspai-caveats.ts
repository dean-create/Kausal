import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { paths } from "./config"

export type StatspaiCaveatKind = "bug" | "conditional" | "parity_diff"
export type StatspaiCaveatSeverity = "high" | "medium" | "info"

export type StatspaiCaveatEntry = {
  fn: string
  kind: StatspaiCaveatKind
  category: string
  severity: StatspaiCaveatSeverity
  summary: string
  recommendedAlternative: string
  sourceBooks?: string[]
}

export type StatspaiCaveatsCatalog = {
  schema: "kausal_statspai_caveats"
  version: number
  statspaiVersion: string
  sourceRepo: string
  sourceCommit?: string
  policy: "soft_advisory_only"
  entries: StatspaiCaveatEntry[]
}

export type StatspaiMethodCaveatSummary = {
  kind: StatspaiCaveatKind
  severity: StatspaiCaveatSeverity
  summary: string
  recommendedAlternative: string
}

const VALID_KINDS = new Set<StatspaiCaveatKind>(["bug", "conditional", "parity_diff"])
const VALID_SEVERITIES = new Set<StatspaiCaveatSeverity>(["high", "medium", "info"])
const KIND_LABEL: Record<StatspaiCaveatKind, string> = {
  bug: "已知缺陷",
  conditional: "条件注意",
  parity_diff: "Stata 口径差异",
}

let cachedCaveats: { path: string; mtimeMs: number; data: StatspaiCaveatsCatalog; byFn: Map<string, StatspaiCaveatEntry[]> } | null = null

function normalizeEntry(raw: unknown): StatspaiCaveatEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const fn = typeof r.fn === "string" ? r.fn.trim() : ""
  const kind = typeof r.kind === "string" && VALID_KINDS.has(r.kind as StatspaiCaveatKind) ? (r.kind as StatspaiCaveatKind) : null
  const severity = typeof r.severity === "string" && VALID_SEVERITIES.has(r.severity as StatspaiCaveatSeverity) ? (r.severity as StatspaiCaveatSeverity) : null
  const summary = typeof r.summary === "string" ? r.summary.trim() : ""
  const recommendedAlternative = typeof r.recommendedAlternative === "string" ? r.recommendedAlternative.trim() : ""
  const category = typeof r.category === "string" ? r.category.trim() : "general"
  if (!fn || !kind || !severity || !summary || !recommendedAlternative) return null
  const sourceBooks = Array.isArray(r.sourceBooks)
    ? r.sourceBooks.filter((b): b is string => typeof b === "string" && b.trim().length > 0).map((b) => b.trim())
    : undefined
  return { fn, kind, category, severity, summary, recommendedAlternative, ...(sourceBooks?.length ? { sourceBooks } : {}) }
}

function defaultCaveatsPath(): string {
  return path.join(paths.harnessRoot, "config", "statspai-caveats.json")
}

export function loadStatspaiCaveats(caveatsPath = defaultCaveatsPath()): StatspaiCaveatsCatalog | null {
  if (!existsSync(caveatsPath)) return null
  try {
    const mtimeMs = statSync(caveatsPath).mtimeMs
    if (cachedCaveats && cachedCaveats.path === caveatsPath && cachedCaveats.mtimeMs === mtimeMs) {
      return cachedCaveats.data
    }
    const parsed = JSON.parse(readFileSync(caveatsPath, "utf8")) as Record<string, unknown>
    if (parsed?.schema !== "kausal_statspai_caveats" || !Array.isArray(parsed.entries)) {
      return null
    }
    const entries: StatspaiCaveatEntry[] = []
    const byFn = new Map<string, StatspaiCaveatEntry[]>()
    for (const item of parsed.entries) {
      const entry = normalizeEntry(item)
      if (!entry) continue
      entries.push(entry)
      const list = byFn.get(entry.fn)
      if (list) list.push(entry)
      else byFn.set(entry.fn, [entry])
    }
    const data: StatspaiCaveatsCatalog = {
      schema: "kausal_statspai_caveats",
      version: typeof parsed.version === "number" ? parsed.version : 1,
      statspaiVersion: typeof parsed.statspaiVersion === "string" ? parsed.statspaiVersion : "",
      sourceRepo: typeof parsed.sourceRepo === "string" ? parsed.sourceRepo : "",
      ...(typeof parsed.sourceCommit === "string" ? { sourceCommit: parsed.sourceCommit } : {}),
      policy: "soft_advisory_only",
      entries,
    }
    cachedCaveats = { path: caveatsPath, mtimeMs, data, byFn }
    return data
  } catch {
    return null
  }
}

export function getStatspaiCaveatsForFn(
  fn: string,
  caveats: StatspaiCaveatsCatalog | null = loadStatspaiCaveats(),
): StatspaiMethodCaveatSummary[] {
  const key = typeof fn === "string" ? fn.trim() : ""
  if (!key || !caveats) return []
  const entries =
    cachedCaveats && cachedCaveats.data === caveats
      ? (cachedCaveats.byFn.get(key) ?? [])
      : caveats.entries.filter((e) => e.fn === key)
  return entries.map((e) => ({
    kind: e.kind,
    severity: e.severity,
    summary: e.summary,
    recommendedAlternative: e.recommendedAlternative,
  }))
}

/** 软提醒：为脚本实际调用的 statspai 函数生成去重中文黄牌提示，不改动 Tier 分档或触发审批。 */
export function buildStatspaiCaveatNotes(
  functions: readonly string[],
  caveats: StatspaiCaveatsCatalog | null = loadStatspaiCaveats(),
  maxNotes = 20,
): string[] {
  if (!caveats || !Array.isArray(functions) || functions.length === 0 || maxNotes <= 0) return []
  const notes: string[] = []
  const seen = new Set<string>()
  for (const fn of functions) {
    for (const item of getStatspaiCaveatsForFn(fn, caveats)) {
      const line = `[${KIND_LABEL[item.kind]} · ${fn}] ${item.summary} 建议：${item.recommendedAlternative}`
      if (seen.has(line)) continue
      seen.add(line)
      notes.push(line.slice(0, 320))
      if (notes.length >= maxNotes) return notes
    }
  }
  return notes
}
