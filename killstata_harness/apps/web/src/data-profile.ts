import type { DataProfileBinding, DataProfileResponse } from "../../../packages/contract/src"
import type { DataProfileSuspicionCode } from "../../../packages/contract/src/data-profile"
import { isDataProfileObservedNumber, isDataProfileValue, isDataProfilePrecision } from "../../../packages/contract/src"
import { api } from "./api"

const SUSPICION_CODES: DataProfileSuspicionCode[] = [
  "mixed_reporting_dates",
  "possible_mixed_scale",
  "numeric_sentinel_codes",
  "extreme_outliers",
  "panel_time_gap",
  "constant_or_near_constant",
  "entity_id_drift",
]

const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const strings = (v: unknown) => Array.isArray(v) && v.every(s => typeof s === "string")
const summary = (v: any) => v && [v.total, v.included, v.omitted, v.truncated].every(count) && v.total === v.included + v.omitted && v.truncated <= v.included
const sameSource = (a: DataProfileBinding, b: DataProfileBinding) => a.workspaceId === b.workspaceId && a.inputName === b.inputName && a.inputSHA256 === b.inputSHA256 && a.confirmationSHA256 === b.confirmationSHA256 && a.calculatorFingerprint === b.calculatorFingerprint

function validResponse(r: DataProfileResponse, workspaceId: string, inputName: string): boolean {
  if (!r || r.schema !== "killstata_data_profile_response" || r.version !== 1 || typeof r.jobId !== "string" || !r.jobId || r.jobId.length > 128 ||
    r.binding?.workspaceId !== workspaceId || r.binding.inputName !== inputName || !hash(r.binding.inputSHA256) || !hash(r.binding.calculatorFingerprint) ||
    !(r.binding.confirmationSHA256 === null || hash(r.binding.confirmationSHA256)) || !(r.binding.readSpecHash === null || hash(r.binding.readSpecHash))) return false
  if (r.status === "pending") return true
  if (r.status === "failed") return typeof r.message === "string" && ["profile_failed", "profile_timeout", "profile_invalid", "profile_too_large", "profile_stale"].includes(r.code)
  if (r.status !== "ready") return false
  const p = r.profile
  if (!p || p.schema !== "killstata_data_profile" || p.version !== 2 || p.inputSHA256 !== r.binding.inputSHA256 || !hash(p.readSpecHash) || p.readSpecHash !== r.binding.readSpecHash ||
    p.evidence?.computation !== "owned_reader_call" || p.evidence.sourceAuthentication !== "unverified" || !p.table || !p.scope ||
    !count(p.table.rows) || !count(p.table.columns) || !count(p.table.droppedEmptyRows) || p.scope.populationRows !== p.table.rows || !count(p.scope.observedRows) || p.scope.observedRows > p.table.rows ||
    !(p.scope.kind === "full" ? p.scope.observedRows === p.table.rows && p.scope.strategy === "all" : p.scope.kind === "sample" && p.scope.observedRows < p.table.rows && p.scope.strategy === "evenly_spaced_v1") ||
    !p.readDiagnostics || p.readDiagnostics.scope !== "full_read" || p.readDiagnostics.fullReadRows !== p.table.rows || p.readDiagnostics.confirmedByUser !== (r.binding.confirmationSHA256 !== null) || !strings(p.readDiagnostics.warnings) || !summary(p.readDiagnostics.warningSummary) ||
    !p.effectiveReadSpec || !p.calculator) return false
  if (!(["columns", "keyCandidates", "timeCoverage", "suspicions"] as const).every(section => p[section] === undefined || Array.isArray(p[section]))) return false
  return (p.columns ?? []).every(c => c && typeof c.name === "string" && ["numeric", "text", "date", "bool", "other"].includes(c.logicalType) && c.observed === p.scope.observedRows &&
      Array.isArray(c.topValues) && c.topValues.every(v => isDataProfileValue(v) && count(v.count)) && c.readDiagnostics &&
      isDataProfilePrecision(c.readDiagnostics.precisionPreservedAsText, p.table.rows) && (c.readDiagnostics.precisionPreservedAsText === null || c.logicalType === "text") &&
      (c.numeric === null || c.numeric && c.numeric.arithmetic === "float64" && [c.numeric.min, c.numeric.max].every(isDataProfileObservedNumber) && [c.numeric.q25, c.numeric.median, c.numeric.q75, c.numeric.mean, c.numeric.std].every(v => v === null || typeof v === "number" && Number.isFinite(v))) &&
      (c.readDiagnostics.labels === null || strings(c.readDiagnostics.labels)) && (c.readDiagnostics.unparsed === null || strings(c.readDiagnostics.unparsed?.examples) && summary(c.readDiagnostics.unparsed?.exampleSummary))) &&
    (p.keyCandidates ?? []).every(k => k && strings(k.columns) && [k.nullKeyRows, k.duplicateRows, k.distinctNonNullKeys].every(count) &&
      Array.isArray(k.examples) && k.examples.every(e => e && Array.isArray(e.values) && e.values.every(isDataProfileValue)) &&
      k.observedUnique === (k.nullKeyRows === 0 && k.duplicateRows === 0) && k.fullTableUnique === (p.scope.kind === "full" ? k.observedUnique : k.observedUnique ? null : false)) &&
    (p.timeCoverage ?? []).every(t => t && typeof t.column === "string" && t.monthDayCounts && typeof t.monthDayCounts === "object" && !Array.isArray(t.monthDayCounts)) &&
    (p.suspicions ?? []).every(s => s && typeof s.column === "string" && SUSPICION_CODES.includes(s.code))
}

const cachedColumnsByWorkspace = new Map<string, Map<string, string[]>>()

export function recordWorkspaceProfileColumns(workspaceId: string, inputName: string, columns: readonly string[]): void {
  if (!workspaceId || !inputName || !columns.length) return
  let byFile = cachedColumnsByWorkspace.get(workspaceId)
  if (!byFile) {
    byFile = new Map()
    cachedColumnsByWorkspace.set(workspaceId, byFile)
  }
  byFile.set(inputName, [...new Set(columns.map((c) => c.trim()).filter(Boolean))])
}

export function getCachedWorkspaceColumns(workspaceId?: string): string[] {
  if (!workspaceId) return []
  const byFile = cachedColumnsByWorkspace.get(workspaceId)
  if (!byFile) return []
  const seen = new Set<string>()
  for (const cols of byFile.values()) {
    for (const col of cols) seen.add(col)
  }
  return [...seen]
}

const TABULAR_INPUT_RE = /\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq)$/i

/** 按需拉取工作区表格输入文件的数据画像列名并写入内存缓存（静默容错，供因果图与配方映射复用）。 */
export async function loadWorkspaceProfileColumns(
  workspaceId: string,
  inputs: ReadonlyArray<{ path: string }>,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!workspaceId) return []
  const tabular = inputs.filter((f) => TABULAR_INPUT_RE.test(f.path)).slice(0, 6)
  if (!tabular.length) return getCachedWorkspaceColumns(workspaceId)
  await Promise.allSettled(
    tabular.map((f) =>
      api.dataProfile(workspaceId, f.path, { signal }).then((res) => {
        if (res.status === "ready" && res.profile.columns?.length) {
          recordWorkspaceProfileColumns(workspaceId, f.path, res.profile.columns.map((c) => c.name))
        }
      }),
    ),
  )
  return getCachedWorkspaceColumns(workspaceId)
}

/** 一张卡的一次请求/轮询生命周期；取消客户端等待，不授权限或声称取消后端计算。 */
export function watchDataProfile(o: {
  workspaceId: string; inputName: string; jobId?: string; columns?: string[]; refresh?: boolean
  isCurrent(): boolean; onResponse(response: DataProfileResponse): void; onError(error: unknown): void
}) {
  const controller = new AbortController()
  let active = true, timer: ReturnType<typeof setTimeout> | undefined, jobId = o.jobId, binding: DataProfileBinding | undefined
  let shouldRefresh = o.refresh === true
  const current = () => active && o.isCurrent()
  const run = async () => {
    if (!current()) return
    try {
      const opts = jobId ? { jobId } : shouldRefresh ? { refresh: true } : {}
      shouldRefresh = false
      const response = await api.dataProfile(o.workspaceId, o.inputName, { ...opts, columns: o.columns, signal: controller.signal })
      if (!current()) return
      if (!validResponse(response, o.workspaceId, o.inputName) || jobId && response.jobId !== jobId || binding && !sameSource(binding, response.binding)) throw new Error("数据画像已变化，请重新生成。")
      jobId = response.jobId; binding = response.binding
      if (response.status === "ready" && response.profile.columns?.length) {
        recordWorkspaceProfileColumns(o.workspaceId, o.inputName, response.profile.columns.map((c) => c.name))
      }
      o.onResponse(response)
      if (response.status === "pending" && current()) timer = setTimeout(() => { timer = undefined; void run() }, 1000)
    } catch (error) { if (current()) o.onError(error) }
  }
  void run()
  return () => { active = false; controller.abort(); if (timer !== undefined) clearTimeout(timer) }
}
