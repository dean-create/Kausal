// 平行宇宙交付对比器：安全读取两份冻结交付，输出系数变化矩阵、样本流与行指纹对比、入口脚本 unified diff。
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import type { Delivery, SampleFlow } from "../../../packages/contract/src"
import { AUDIT_UUID_RE } from "./data-editor-audit"
import type { WorkspacePaths } from "./workspaces"

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024
const MAX_RESULT_BYTES = 4 * 1024 * 1024
const MAX_HASH_FILE_BYTES = 16 * 1024 * 1024
const MAX_HASH_COUNT = 200_000
const MAX_SCRIPT_BYTES = 1024 * 1024
const MAX_DIFF_LINES = 800
const MAX_LCS_CELLS = 400_000
const CONTEXT_RADIUS = 3
const LEGACY_FINGERPRINT_NOTICE = "历史交付无行级指纹，仅对比样本流统计。"
const HASH_FILENAMES = ["sample_key_hashes.json", "row_fingerprints.json"]

export type DeliveryDiffErrorCode = "diff_invalid" | "delivery_not_found" | "diff_io"

export class DeliveryDiffError extends Error {
  readonly status: number
  constructor(readonly code: DeliveryDiffErrorCode, message: string, status?: number) {
    super(message)
    this.name = "DeliveryDiffError"
    this.status = status ?? (code === "diff_invalid" ? 400 : code === "delivery_not_found" ? 404 : 500)
  }
}

export type DeliveryDiffMeta = {
  id: string
  title: string
  createdAt: number
  provenance: string | null
  entrypoint: string | null
  credibilityTier: string | null
  mainResult: string | null
}

export type DeliveryDiffCoefficient = {
  name: string
  leftEstimate: number | null
  rightEstimate: number | null
  delta: number | null
  leftSe: number | null
  rightSe: number | null
  leftP: number | null
  rightP: number | null
  leftStars: string
  rightStars: string
  signFlip: boolean
  significanceFlip: boolean
  status: "changed" | "added" | "removed" | "unchanged"
}

export type DeliveryDiffSampleFlow = {
  leftStartRows: number | null
  rightStartRows: number | null
  startDelta: number | null
  leftFinalRows: number | null
  rightFinalRows: number | null
  finalDelta: number | null
  leftDropRate: number | null
  rightDropRate: number | null
  dropRateDelta: number | null
  rowFingerprintStatus: "available" | "unavailable_legacy"
  rowFingerprintNotice: string | null
  sharedCount: number | null
  onlyLeftCount: number | null
  onlyRightCount: number | null
}

export type ScriptDiffLine = {
  kind: "ctx" | "add" | "del"
  leftLine: number | null
  rightLine: number | null
  text: string
}

export type ScriptDiffHunk = {
  leftStart: number
  leftCount: number
  rightStart: number
  rightCount: number
  lines: ScriptDiffLine[]
}

export type DeliveryDiffScript = {
  leftPath: string | null
  rightPath: string | null
  available: boolean
  addedLines: number
  removedLines: number
  lines: ScriptDiffLine[]
  hunks: ScriptDiffHunk[]
  truncated: boolean
}

export type DeliveryDiffResult = {
  left: DeliveryDiffMeta
  right: DeliveryDiffMeta
  coefficients: DeliveryDiffCoefficient[]
  coefficientSummary: {
    total: number
    changed: number
    added: number
    removed: number
    unchanged: number
    signFlips: number
    significanceFlips: number
  }
  sampleFlow: DeliveryDiffSampleFlow
  scriptDiff: DeliveryDiffScript
}

type CoefEntry = {
  name: string
  estimate: number | null
  se: number | null
  p: number | null
}

function readRegularUtf8(rootDir: string, rel: string, maxBytes: number): string | null {
  if (!rel || rel.includes("\0") || path.isAbsolute(rel)) return null
  if (!existsSync(rootDir)) return null
  const rootStat = lstatSync(rootDir)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null
  const realRoot = realpathSync(rootDir)
  const full = path.resolve(realRoot, rel)
  if (!full.startsWith(realRoot + path.sep)) return null
  let cursor = full
  while (cursor !== realRoot) {
    if (!existsSync(cursor)) return null
    if (lstatSync(cursor).isSymbolicLink()) return null
    cursor = path.dirname(cursor)
  }
  const st = lstatSync(full)
  if (!st.isFile() || st.size > maxBytes) return null
  const realFile = realpathSync(full)
  if (!realFile.startsWith(realRoot + path.sep)) return null
  return readFileSync(realFile, "utf8")
}

function readFrozenDelivery(wp: WorkspacePaths, id: string): Delivery {
  if (typeof id !== "string" || !AUDIT_UUID_RE.test(id)) {
    throw new DeliveryDiffError("diff_invalid", `交付 ID 格式无效：${String(id).slice(0, 64)}`, 400)
  }
  if (!existsSync(wp.deliveries)) {
    throw new DeliveryDiffError("delivery_not_found", `未找到交付记录：${id}`, 404)
  }
  const topPath = path.join(wp.deliveries, `${id}.json`)
  try {
    if (lstatSync(topPath).isSymbolicLink()) {
      throw new DeliveryDiffError("diff_invalid", `交付清单不允许为符号链接：${id}`, 400)
    }
  } catch (err) {
    if (err instanceof DeliveryDiffError) throw err
  }
  const raw = readRegularUtf8(wp.deliveries, `${id}.json`, MAX_MANIFEST_BYTES)
    ?? readRegularUtf8(wp.deliveries, path.join(id, "manifest.json"), MAX_MANIFEST_BYTES)
  if (raw === null) {
    throw new DeliveryDiffError("delivery_not_found", `未找到交付记录或快照不可读：${id}`, 404)
  }
  try {
    const parsed = JSON.parse(raw) as Delivery
    if (!parsed || typeof parsed !== "object" || parsed.id !== id || !Array.isArray(parsed.files)) {
      throw new DeliveryDiffError("diff_io", `交付清单损坏：${id}`, 500)
    }
    return parsed
  } catch (err) {
    if (err instanceof DeliveryDiffError) throw err
    throw new DeliveryDiffError("diff_io", `无法解析交付清单：${id}`, 500)
  }
}

function readDeliveryFileText(wp: WorkspacePaths, d: Delivery, rel: string, maxBytes: number): string | null {
  if (!d.files.some((f) => f.path === rel)) return null
  const filesRoot = path.join(wp.deliveries, d.id, "files")
  return readRegularUtf8(filesRoot, rel, maxBytes)
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}

function parseCoefficientsJson(raw: string): CoefEntry[] {
  const doc = JSON.parse(raw) as Record<string, unknown>
  if (!doc || typeof doc !== "object") return []
  const c = doc.coefficients
  const out: CoefEntry[] = []
  if (c && typeof c === "object" && !Array.isArray(c)) {
    const obj = c as Record<string, unknown>
    if (Array.isArray(obj.names) && Array.isArray(obj.estimate)) {
      const seArr = Array.isArray(obj.std_error) ? obj.std_error : (Array.isArray(obj.se) ? obj.se : [])
      const pArr = Array.isArray(obj.p) ? obj.p : []
      for (let i = 0; i < Math.min(obj.names.length, 200); i++) {
        out.push({
          name: String(obj.names[i]),
          estimate: finiteOrNull(obj.estimate[i]),
          se: finiteOrNull(seArr[i]),
          p: finiteOrNull(pArr[i]),
        })
      }
    }
  } else if (Array.isArray(c)) {
    for (let i = 0; i < Math.min(c.length, 200); i++) {
      const row = c[i]
      if (!row || typeof row !== "object") continue
      const r = row as Record<string, unknown>
      const name = typeof r.name === "string" ? r.name : (typeof r.term === "string" ? r.term : null)
      if (!name) continue
      out.push({
        name,
        estimate: finiteOrNull(r.estimate),
        se: finiteOrNull(r.se ?? r.std_error ?? r.stdError),
        p: finiteOrNull(r.p ?? r.pvalue),
      })
    }
  }
  return out
}

function loadMainCoefficients(wp: WorkspacePaths, d: Delivery): { rel: string | null; map: Map<string, CoefEntry>; order: string[] } {
  const rel = d.ledger?.mainResult
    ?? d.files.find((f) => (f.role === "result" || !f.role) && /\.json$/i.test(f.path) && path.basename(f.path) !== "sample_flow.json")?.path
    ?? null
  const map = new Map<string, CoefEntry>()
  const order: string[] = []
  if (!rel) return { rel: null, map, order }
  try {
    const raw = readDeliveryFileText(wp, d, rel, MAX_RESULT_BYTES)
    if (!raw) return { rel, map, order }
    for (const entry of parseCoefficientsJson(raw)) {
      if (!map.has(entry.name)) {
        map.set(entry.name, entry)
        order.push(entry.name)
      }
    }
  } catch {
    // 非标准 JSON 结果安全视为空系数表
  }
  return { rel, map, order }
}

function starsForP(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return ""
  if (p < 0.01) return "***"
  if (p < 0.05) return "**"
  if (p < 0.1) return "*"
  return ""
}

function extractStringHashes(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_HASH_COUNT) return null
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string" || !item) return null
    out.push(item)
  }
  return out
}

function loadSampleFlowAndHashes(wp: WorkspacePaths, d: Delivery): { flow: SampleFlow | null; hashes: string[] | null } {
  let flow: SampleFlow | null = d.ledger?.sampleFlow ?? null
  let hashes = extractStringHashes((flow as (SampleFlow & { sampleKeyHashes?: unknown; sample_key_hashes?: unknown }) | null)?.sampleKeyHashes
    ?? (flow as (SampleFlow & { sampleKeyHashes?: unknown; sample_key_hashes?: unknown }) | null)?.sample_key_hashes)

  const flowFile = d.files.find((f) => path.basename(f.path) === "sample_flow.json")?.path
  if (flowFile) {
    try {
      const raw = readDeliveryFileText(wp, d, flowFile, MAX_HASH_FILE_BYTES)
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        if (!flow && typeof parsed.startRows === "number" && typeof parsed.finalRows === "number") {
          flow = parsed as unknown as SampleFlow
        }
        if (!hashes) {
          hashes = extractStringHashes(parsed.sampleKeyHashes ?? parsed.sample_key_hashes)
        }
      }
    } catch {}
  }

  if (!hashes) {
    for (const candidate of HASH_FILENAMES) {
      const rel = d.files.find((f) => path.basename(f.path) === candidate)?.path
      if (!rel) continue
      try {
        const raw = readDeliveryFileText(wp, d, rel, MAX_HASH_FILE_BYTES)
        if (!raw) continue
        const parsed = JSON.parse(raw) as unknown
        hashes = Array.isArray(parsed)
          ? extractStringHashes(parsed)
          : (parsed && typeof parsed === "object"
            ? extractStringHashes((parsed as Record<string, unknown>).sampleKeyHashes ?? (parsed as Record<string, unknown>).hashes)
            : null)
        if (hashes) break
      } catch {}
    }
  }
  return { flow, hashes }
}

function computeDropRate(flow: SampleFlow | null): number | null {
  if (!flow || !Number.isFinite(flow.startRows) || !Number.isFinite(flow.finalRows) || flow.startRows <= 0) return null
  return (flow.startRows - flow.finalRows) / flow.startRows
}

function diffLinesLcs(leftLines: string[], rightLines: string[]): { lines: ScriptDiffLine[]; truncated: boolean } {
  let prefix = 0
  const minLen = Math.min(leftLines.length, rightLines.length)
  while (prefix < minLen && leftLines[prefix] === rightLines[prefix]) prefix++

  let suffix = 0
  while (
    suffix < leftLines.length - prefix &&
    suffix < rightLines.length - prefix &&
    leftLines[leftLines.length - 1 - suffix] === rightLines[rightLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const out: ScriptDiffLine[] = []
  let truncated = false
  const pushLine = (line: ScriptDiffLine): boolean => {
    if (out.length >= MAX_DIFF_LINES) {
      truncated = true
      return false
    }
    out.push(line)
    return true
  }

  for (let i = 0; i < prefix; i++) {
    if (!pushLine({ kind: "ctx", leftLine: i + 1, rightLine: i + 1, text: leftLines[i]! })) {
      return { lines: out, truncated: true }
    }
  }

  const lMid = leftLines.slice(prefix, leftLines.length - suffix)
  const rMid = rightLines.slice(prefix, rightLines.length - suffix)
  const m = lMid.length
  const n = rMid.length

  if (m * n <= MAX_LCS_CELLS) {
    const stride = n + 1
    const dp = new Int32Array((m + 1) * stride)
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * stride + j] = lMid[i] === rMid[j]
          ? dp[(i + 1) * stride + (j + 1)]! + 1
          : Math.max(dp[(i + 1) * stride + j]!, dp[i * stride + (j + 1)]!)
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (lMid[i] === rMid[j]) {
        if (!pushLine({ kind: "ctx", leftLine: prefix + i + 1, rightLine: prefix + j + 1, text: lMid[i]! })) return { lines: out, truncated: true }
        i++; j++
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        if (!pushLine({ kind: "del", leftLine: prefix + i + 1, rightLine: null, text: lMid[i]! })) return { lines: out, truncated: true }
        i++
      } else {
        if (!pushLine({ kind: "add", leftLine: null, rightLine: prefix + j + 1, text: rMid[j]! })) return { lines: out, truncated: true }
        j++
      }
    }
    while (i < m) {
      if (!pushLine({ kind: "del", leftLine: prefix + i + 1, rightLine: null, text: lMid[i++]! })) return { lines: out, truncated: true }
    }
    while (j < n) {
      if (!pushLine({ kind: "add", leftLine: null, rightLine: prefix + j + 1, text: rMid[j++]! })) return { lines: out, truncated: true }
    }
  } else {
    truncated = true
    for (let i = 0; i < m; i++) {
      if (!pushLine({ kind: "del", leftLine: prefix + i + 1, rightLine: null, text: lMid[i]! })) return { lines: out, truncated: true }
    }
    for (let j = 0; j < n; j++) {
      if (!pushLine({ kind: "add", leftLine: null, rightLine: prefix + j + 1, text: rMid[j]! })) return { lines: out, truncated: true }
    }
  }

  for (let s = 0; s < suffix; s++) {
    const li = leftLines.length - suffix + s
    const ri = rightLines.length - suffix + s
    if (!pushLine({ kind: "ctx", leftLine: li + 1, rightLine: ri + 1, text: leftLines[li]! })) {
      return { lines: out, truncated: true }
    }
  }
  return { lines: out, truncated }
}

function groupHunks(lines: ScriptDiffLine[]): ScriptDiffHunk[] {
  const ranges: Array<[number, number]> = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.kind === "ctx") continue
    const start = Math.max(0, i - CONTEXT_RADIUS)
    const end = Math.min(lines.length - 1, i + CONTEXT_RADIUS)
    const prev = ranges[ranges.length - 1]
    if (prev && start <= prev[1] + 1) prev[1] = end
    else ranges.push([start, end])
  }
  return ranges.map(([start, end]) => {
    const slice = lines.slice(start, end + 1)
    const firstLeft = slice.find((l) => l.leftLine !== null)?.leftLine ?? 0
    const firstRight = slice.find((l) => l.rightLine !== null)?.rightLine ?? 0
    return {
      leftStart: firstLeft,
      leftCount: slice.filter((l) => l.kind !== "add").length,
      rightStart: firstRight,
      rightCount: slice.filter((l) => l.kind !== "del").length,
      lines: slice,
    }
  })
}

function findEntrypointPath(d: Delivery): string | null {
  if (d.entrypoint && d.files.some((f) => f.path === d.entrypoint)) return d.entrypoint
  return d.files.find((f) => f.role === "code" && /\.py$/i.test(f.path))?.path
    ?? d.files.find((f) => /\.py$/i.test(f.path))?.path
    ?? null
}

function toMeta(d: Delivery, mainResult: string | null, entrypoint: string | null): DeliveryDiffMeta {
  return {
    id: d.id,
    title: d.title,
    createdAt: d.createdAt,
    provenance: d.provenance ?? null,
    entrypoint,
    credibilityTier: d.credibilityTier ?? null,
    mainResult,
  }
}

/** 对比工作区内两份冻结交付的系数矩阵、样本流/行指纹及入口 Python 脚本差异。 */
export function diffWorkspaceDeliveries(wp: WorkspacePaths, leftId: string, rightId: string): DeliveryDiffResult {
  if (typeof leftId !== "string" || typeof rightId !== "string") {
    throw new DeliveryDiffError("diff_invalid", "leftId 与 rightId 必须为合法 UUID。", 400)
  }
  if (!AUDIT_UUID_RE.test(leftId) || !AUDIT_UUID_RE.test(rightId)) {
    throw new DeliveryDiffError("diff_invalid", "交付 ID 格式无效，必须为合法 UUID。", 400)
  }
  if (leftId === rightId) {
    throw new DeliveryDiffError("diff_invalid", "请选择两份不同的交付进行对比。", 400)
  }

  const left = readFrozenDelivery(wp, leftId)
  const right = readFrozenDelivery(wp, rightId)
  const leftCoefs = loadMainCoefficients(wp, left)
  const rightCoefs = loadMainCoefficients(wp, right)

  const allNames = [...leftCoefs.order]
  for (const name of rightCoefs.order) {
    if (!leftCoefs.map.has(name)) allNames.push(name)
  }

  let changed = 0
  let added = 0
  let removed = 0
  let unchanged = 0
  let signFlips = 0
  let significanceFlips = 0

  const coefficients: DeliveryDiffCoefficient[] = allNames.map((name) => {
    const l = leftCoefs.map.get(name)
    const r = rightCoefs.map.get(name)
    const leftEstimate = l?.estimate ?? null
    const rightEstimate = r?.estimate ?? null
    const leftSe = l?.se ?? null
    const rightSe = r?.se ?? null
    const leftP = l?.p ?? null
    const rightP = r?.p ?? null
    const leftStars = starsForP(leftP)
    const rightStars = starsForP(rightP)
    const delta = leftEstimate !== null && rightEstimate !== null ? rightEstimate - leftEstimate : null
    const signFlip = leftEstimate !== null && rightEstimate !== null
      && leftEstimate !== 0 && rightEstimate !== 0
      && Math.sign(leftEstimate) !== Math.sign(rightEstimate)
    const significanceFlip = l !== undefined && r !== undefined && leftStars !== rightStars

    let status: DeliveryDiffCoefficient["status"]
    if (!l && r) {
      status = "added"
      added++
    } else if (l && !r) {
      status = "removed"
      removed++
    } else {
      const sameEst = (leftEstimate === null && rightEstimate === null)
        || (delta !== null && Math.abs(delta) <= 1e-12)
      const sameSe = (leftSe === null && rightSe === null)
        || (leftSe !== null && rightSe !== null && Math.abs(rightSe - leftSe) <= 1e-12)
      if (sameEst && sameSe && leftStars === rightStars) {
        status = "unchanged"
        unchanged++
      } else {
        status = "changed"
        changed++
      }
    }
    if (signFlip) signFlips++
    if (significanceFlip) significanceFlips++

    return { name, leftEstimate, rightEstimate, delta, leftSe, rightSe, leftP, rightP, leftStars, rightStars, signFlip, significanceFlip, status }
  })

  const lf = loadSampleFlowAndHashes(wp, left)
  const rf = loadSampleFlowAndHashes(wp, right)
  const leftStartRows = lf.flow?.startRows ?? null
  const rightStartRows = rf.flow?.startRows ?? null
  const leftFinalRows = lf.flow?.finalRows ?? null
  const rightFinalRows = rf.flow?.finalRows ?? null
  const leftDropRate = computeDropRate(lf.flow)
  const rightDropRate = computeDropRate(rf.flow)

  let rowFingerprintStatus: "available" | "unavailable_legacy" = "unavailable_legacy"
  let rowFingerprintNotice: string | null = LEGACY_FINGERPRINT_NOTICE
  let sharedCount: number | null = null
  let onlyLeftCount: number | null = null
  let onlyRightCount: number | null = null
  if (lf.hashes && rf.hashes) {
    const leftSet = new Set(lf.hashes)
    const rightSet = new Set(rf.hashes)
    let shared = 0
    for (const h of leftSet) {
      if (rightSet.has(h)) shared++
    }
    rowFingerprintStatus = "available"
    rowFingerprintNotice = null
    sharedCount = shared
    onlyLeftCount = leftSet.size - shared
    onlyRightCount = rightSet.size - shared
  }

  const leftScriptPath = findEntrypointPath(left)
  const rightScriptPath = findEntrypointPath(right)
  const leftScript = leftScriptPath ? readDeliveryFileText(wp, left, leftScriptPath, MAX_SCRIPT_BYTES) : null
  const rightScript = rightScriptPath ? readDeliveryFileText(wp, right, rightScriptPath, MAX_SCRIPT_BYTES) : null
  const scriptAvailable = leftScript !== null || rightScript !== null
  const diff = scriptAvailable
    ? diffLinesLcs(leftScript ? leftScript.split(/\r?\n/) : [], rightScript ? rightScript.split(/\r?\n/) : [])
    : { lines: [], truncated: false }
  const hunks = groupHunks(diff.lines)

  return {
    left: toMeta(left, leftCoefs.rel, leftScriptPath),
    right: toMeta(right, rightCoefs.rel, rightScriptPath),
    coefficients,
    coefficientSummary: { total: coefficients.length, changed, added, removed, unchanged, signFlips, significanceFlips },
    sampleFlow: {
      leftStartRows,
      rightStartRows,
      startDelta: leftStartRows !== null && rightStartRows !== null ? rightStartRows - leftStartRows : null,
      leftFinalRows,
      rightFinalRows,
      finalDelta: leftFinalRows !== null && rightFinalRows !== null ? rightFinalRows - leftFinalRows : null,
      leftDropRate,
      rightDropRate,
      dropRateDelta: leftDropRate !== null && rightDropRate !== null ? rightDropRate - leftDropRate : null,
      rowFingerprintStatus,
      rowFingerprintNotice,
      sharedCount,
      onlyLeftCount,
      onlyRightCount,
    },
    scriptDiff: {
      leftPath: leftScriptPath,
      rightPath: rightScriptPath,
      available: scriptAvailable,
      addedLines: diff.lines.filter((l) => l.kind === "add").length,
      removedLines: diff.lines.filter((l) => l.kind === "del").length,
      lines: diff.lines,
      hunks,
      truncated: diff.truncated,
    },
  }
}
