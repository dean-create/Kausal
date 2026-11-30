import type { DataDictionaryBinding, DataDictionaryResponse, DataDictionaryRole } from "../../../packages/contract/src"
import { api } from "./api"

export const dictionaryRoles: [DataDictionaryRole, string][] = [["entity_key", "实体键"], ["time", "时间"], ["outcome", "结果变量"], ["treatment", "处理变量"], ["control", "控制变量"], ["fixed_effect", "固定效应"], ["cluster", "聚类"]]
export const sameDictionaryBinding = (a: DataDictionaryBinding, b: DataDictionaryBinding) => a.workspaceId === b.workspaceId && a.inputName === b.inputName && a.inputSHA256 === b.inputSHA256 && a.readSpecHash === b.readSpecHash && a.columns.length === b.columns.length && a.columns.every((v, i) => v === b.columns[i])
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === "string")
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const validBinding = (b: DataDictionaryBinding) => b && typeof b.workspaceId === "string" && typeof b.inputName === "string" && hash(b.inputSHA256) && hash(b.readSpecHash) && strings(b.columns) && new Set(b.columns).size === b.columns.length
const nullable = (v: unknown) => v === null || typeof v === "string"
export function validDictionaryResponse(r: DataDictionaryResponse, workspaceId: string, inputName: string): boolean {
  if (!r || r.schema !== "killstata_data_dictionary_response" || r.version !== 1 || r.workspaceId !== workspaceId || r.inputName !== inputName || typeof r.jobId !== "string" || !r.jobId) return false
  if (r.status === "pending") return true
  if (r.status === "failed") return typeof r.message === "string" && ["profile_failed", "profile_timeout", "profile_invalid", "profile_too_large", "profile_stale"].includes(r.code)
  if (r.status !== "ready" || !validBinding(r.binding) || r.binding.workspaceId !== workspaceId || r.binding.inputName !== inputName) return false
  const d = r.dictionary
  return !!d && d.schema === "killstata_data_dictionary" && d.version === 1 && validBinding(d.binding) && sameDictionaryBinding(r.binding, d.binding) && Number.isSafeInteger(d.revision) && d.revision >= 0 && hash(d.digest) && ["unconfirmed", "user"].includes(d.source) &&
    Array.isArray(d.columns) && d.columns.length === r.binding.columns.length && d.columns.every((c, i) => c && c.name === r.binding.columns[i] && [c.meaning, c.unit, c.observationUnit, c.timeBasis].every(nullable) && Array.isArray(c.roles) && c.roles.every(role => dictionaryRoles.some(([v]) => v === role)) && new Set(c.roles).size === c.roles.length) &&
    Array.isArray(d.relations) && d.relations.every(x => x && validBinding(x.other) && x.other.workspaceId === workspaceId && strings(x.columns) && strings(x.otherColumns) && x.columns.length >= 1 && x.columns.length <= 3 && x.columns.length === x.otherColumns.length && new Set(x.columns).size === x.columns.length && new Set(x.otherColumns).size === x.otherColumns.length && x.columns.every(c => r.binding.columns.includes(c)) && x.otherColumns.every(c => x.other.columns.includes(c)) && ["same_observation_unit", "different_observation_unit", "unknown"].includes(x.meaning) && nullable(x.note))
}

/** 当前卡与另一表共用的有界轮询；客户端取消不代表取消后端画像。 */
export function watchDataDictionary(o: {
  workspaceId: string; inputName: string; isCurrent(): boolean
  onResponse(response: DataDictionaryResponse): void; onError(error: unknown): void
}) {
  const controller = new AbortController()
  let active = true, timer: ReturnType<typeof setTimeout> | undefined, jobId: string | undefined
  const current = () => active && o.isCurrent()
  const run = async () => {
    if (!current()) return
    try {
      const r = await api.dataDictionary(o.workspaceId, o.inputName, { jobId, signal: controller.signal })
      if (!current()) return
      if (!validDictionaryResponse(r, o.workspaceId, o.inputName) || jobId && r.jobId !== jobId) throw Error("变量说明版本已变化，请重新载入。")
      jobId = r.jobId; o.onResponse(r)
      if (r.status === "pending" && current()) timer = setTimeout(() => { timer = undefined; void run() }, 1000)
    } catch (error) { if (current()) o.onError(error) }
  }
  void run()
  return () => { active = false; controller.abort(); if (timer !== undefined) clearTimeout(timer) }
}
