import type { DataProfileBinding, DataProfileResponse } from "../../../packages/contract/src"
import { api } from "./api"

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
  if (!p || p.schema !== "killstata_data_profile" || p.version !== 1 || p.inputSHA256 !== r.binding.inputSHA256 || !hash(p.readSpecHash) || p.readSpecHash !== r.binding.readSpecHash ||
    p.evidence?.computation !== "owned_reader_call" || p.evidence.sourceAuthentication !== "unverified" || !p.table || !p.scope ||
    !count(p.table.rows) || !count(p.table.columns) || !count(p.table.droppedEmptyRows) || p.scope.populationRows !== p.table.rows || !count(p.scope.observedRows) || p.scope.observedRows > p.table.rows ||
    !(p.scope.kind === "full" ? p.scope.observedRows === p.table.rows && p.scope.strategy === "all" : p.scope.kind === "sample" && p.scope.observedRows < p.table.rows && p.scope.strategy === "evenly_spaced_v1") ||
    !p.readDiagnostics || p.readDiagnostics.scope !== "full_read" || p.readDiagnostics.fullReadRows !== p.table.rows || p.readDiagnostics.confirmedByUser !== (r.binding.confirmationSHA256 !== null) || !strings(p.readDiagnostics.warnings) || !summary(p.readDiagnostics.warningSummary) ||
    !p.effectiveReadSpec || !p.calculator) return false
  if (!(["columns", "keyCandidates", "timeCoverage", "suspicions"] as const).every(section => p[section] === undefined || Array.isArray(p[section]))) return false
  return (p.columns ?? []).every(c => c && typeof c.name === "string" && ["numeric", "text", "date", "bool", "other"].includes(c.logicalType) && c.observed === p.scope.observedRows &&
      Array.isArray(c.topValues) && c.topValues.every(v => v && ["string", "number", "boolean"].includes(typeof v.value) || v?.value === null) && c.readDiagnostics &&
      (c.readDiagnostics.labels === null || strings(c.readDiagnostics.labels)) && (c.readDiagnostics.unparsed === null || strings(c.readDiagnostics.unparsed?.examples) && summary(c.readDiagnostics.unparsed?.exampleSummary))) &&
    (p.keyCandidates ?? []).every(k => k && strings(k.columns) && [k.nullKeyRows, k.duplicateRows, k.distinctNonNullKeys].every(count) &&
      k.observedUnique === (k.nullKeyRows === 0 && k.duplicateRows === 0) && k.fullTableUnique === (p.scope.kind === "full" ? k.observedUnique : k.observedUnique ? null : false)) &&
    (p.timeCoverage ?? []).every(t => t && typeof t.column === "string" && t.monthDayCounts && typeof t.monthDayCounts === "object" && !Array.isArray(t.monthDayCounts)) &&
    (p.suspicions ?? []).every(s => s && typeof s.column === "string" && ["mixed_reporting_dates", "possible_mixed_scale"].includes(s.code))
}

/** 一张卡的一次请求/轮询生命周期；取消客户端等待，不授权限或声称取消后端计算。 */
export function watchDataProfile(o: {
  workspaceId: string; inputName: string; jobId?: string; columns?: string[]
  isCurrent(): boolean; onResponse(response: DataProfileResponse): void; onError(error: unknown): void
}) {
  const controller = new AbortController()
  let active = true, timer: ReturnType<typeof setTimeout> | undefined, jobId = o.jobId, binding: DataProfileBinding | undefined
  const current = () => active && o.isCurrent()
  const run = async () => {
    if (!current()) return
    try {
      const response = await api.dataProfile(o.workspaceId, o.inputName, { ...(jobId ? { jobId } : { refresh: true }), columns: o.columns, signal: controller.signal })
      if (!current()) return
      if (!validResponse(response, o.workspaceId, o.inputName) || jobId && response.jobId !== jobId || binding && !sameSource(binding, response.binding)) throw new Error("数据画像已变化，请重新生成。")
      jobId = response.jobId; binding = response.binding
      o.onResponse(response)
      if (response.status === "pending" && current()) timer = setTimeout(() => { timer = undefined; void run() }, 1000)
    } catch (error) { if (current()) o.onError(error) }
  }
  void run()
  return () => { active = false; controller.abort(); if (timer !== undefined) clearTimeout(timer) }
}
