// 长任务断点续跑产物提示：仅在已有历史回合且 outputs/ 存在可复用前期产物时生成单行紧凑中文提示（<= 220 字，不暴露绝对路径）。
import { lstatSync, readdirSync } from "node:fs"
import path from "node:path"
import type { WorkspacePaths } from "./workspaces"

export const MAX_RESUME_HINT_CHARS = 220

const DEFAULT_MAX_NAMES = 8
const MAX_SINGLE_NAME_CHARS = 32
const INTERNAL_DIRS = new Set(["managed", "ledger", "deliveries", "repro"])
const ARTIFACT_EXTS = new Set([".py", ".json", ".csv", ".tex", ".docx", ".xlsx", ".png", ".pdf"])
const RESULT_JSON_STEM_RE = /(?:^|[_-])(?:main|result|results|baseline|model|estimate|est|spec)(?:$|[_.-])/i

const PREFIX = "恢复续跑提示：outputs/ 已有前期产物（"
const TAIL = "）。请先检查并复用未变更步骤的落盘结果，避免从头重跑耗时估计或自助法。"

export type ResumeArtifactHintOptions = {
  hasPriorTurns: boolean
  maxNames?: number
}

function sanitizeArtifactName(raw: string, maxLen = MAX_SINGLE_NAME_CHARS): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f\u2028\u2029]/g, "")
    .replace(/[<>`\\/]/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return ""
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`
}

function artifactPriority(name: string): number {
  const lower = name.toLowerCase()
  const ext = path.extname(lower)
  if (ext === ".py") return 0
  if (ext === ".json") {
    const stem = lower.slice(0, -".json".length)
    if (lower === "sample_flow.json" || stem.includes("result") || RESULT_JSON_STEM_RE.test(stem)) {
      return 1
    }
    return 2
  }
  return 3
}

function compareArtifacts(a: string, b: string): number {
  const diff = artifactPriority(a) - artifactPriority(b)
  if (diff !== 0) return diff
  return a < b ? -1 : a > b ? 1 : 0
}

function countPublishedDeliveries(deliveriesDir: string | undefined): number {
  if (!deliveriesDir) return 0
  try {
    const st = lstatSync(deliveriesDir)
    if (!st.isDirectory() || st.isSymbolicLink()) return 0
    let count = 0
    for (const entry of readdirSync(deliveriesDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue
      const name = entry.name
      if (name.startsWith(".") || !name.endsWith(".json")) continue
      count += 1
    }
    return count
  } catch {
    return 0
  }
}

function listReusableArtifacts(outputsDir: string): string[] {
  const st = lstatSync(outputsDir)
  if (!st.isDirectory() || st.isSymbolicLink()) return []
  const names: string[] = []
  for (const entry of readdirSync(outputsDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const name = entry.name
    if (!name || name.startsWith(".") || /^\.ks-/i.test(name) || INTERNAL_DIRS.has(name)) continue
    if (!entry.isFile()) continue
    const ext = path.extname(name).toLowerCase()
    if (!ARTIFACT_EXTS.has(ext)) continue
    names.push(name)
  }
  names.sort(compareArtifacts)
  return names
}

function formatHintLine(names: string[], total: number, deliveriesCount: number): string {
  const countPart = names.length < total ? ` 等 ${total} 项` : ` 共 ${total} 项`
  const delivPart = deliveriesCount > 0 ? `；已交付 ${deliveriesCount} 份` : ""
  return `${PREFIX}${names.join("、")}${countPart}${delivPart}${TAIL}`
}

/**
 * 为已有多轮历史的工作区生成 1 行断点续跑产物提示，供 `stageGuidance` 注入。
 * 首次新回合（`hasPriorTurns === false`）、无前期产物或任意文件系统异常均静默返回 `""`。
 */
export function buildResumeArtifactHint(w: WorkspacePaths, opts: ResumeArtifactHintOptions): string {
  if (!opts?.hasPriorTurns || !w?.outputs) return ""
  try {
    const rawArtifacts = listReusableArtifacts(w.outputs)
    if (rawArtifacts.length === 0) return ""

    const safeNames = rawArtifacts.map((n) => sanitizeArtifactName(n)).filter(Boolean)
    if (safeNames.length === 0) return ""

    const total = safeNames.length
    const maxNames =
      typeof opts.maxNames === "number" && Number.isFinite(opts.maxNames)
        ? Math.max(1, Math.min(20, Math.floor(opts.maxNames)))
        : DEFAULT_MAX_NAMES
    const deliveriesCount = countPublishedDeliveries(w.deliveries)

    const candidates = safeNames.slice(0, maxNames)
    const chosen: string[] = []
    for (const candidate of candidates) {
      const next = [...chosen, candidate]
      if (formatHintLine(next, total, deliveriesCount).length <= MAX_RESUME_HINT_CHARS) {
        chosen.push(candidate)
      } else {
        break
      }
    }

    if (chosen.length > 0) {
      return formatHintLine(chosen, total, deliveriesCount)
    }

    // 极端长文件名兜底：裁剪首个名称并按需省略交付计数，确保严格 <= MAX_RESUME_HINT_CHARS
    const baseWithoutName = formatHintLine([""], total, deliveriesCount)
    const allowLen = MAX_RESUME_HINT_CHARS - baseWithoutName.length
    if (allowLen >= 4) {
      return formatHintLine([sanitizeArtifactName(candidates[0]!, allowLen)], total, deliveriesCount)
    }
    const baseNoDeliv = formatHintLine([""], total, 0)
    const allowNoDeliv = Math.max(1, MAX_RESUME_HINT_CHARS - baseNoDeliv.length)
    return formatHintLine([sanitizeArtifactName(candidates[0]!, allowNoDeliv)], total, 0).slice(0, MAX_RESUME_HINT_CHARS)
  } catch {
    return ""
  }
}
