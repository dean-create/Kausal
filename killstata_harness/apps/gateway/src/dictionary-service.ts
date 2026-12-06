// 单工作区字典访问：复用owned画像，不新增研究状态或模型调用。
import { lstatSync } from "node:fs"
import path from "node:path"
import type { DataDictionaryBinding, DataDictionaryRelation, DataDictionaryProposalsResponse, DataDictionarySnapshot, DataProfileProjection, DataProfileResponse } from "../../../packages/contract/src"
import { checkDictionaryProfileConsistency, DataDictionaryError, MAX_DICTIONARY_COLUMNS, MAX_DICTIONARY_TEXT_BYTES, readDictionary, proposeDictionary, readDictionaryProposal, listDictionaryProposals, suggestDictionaryFromMemory } from "./data-dictionary"
import { parseDictionaryToolRequest, projectDictionaryForModel } from "./data-dictionary-tool"
import { DataProfileManager, DataProfileRequestError, readExistingDataProfile } from "./data-profile"
import { specPath } from "./inputs-read"
import { workspaceExists, type WorkspacePaths } from "./workspaces"
import type { ExecResult } from "./repro"

export function dictionaryBinding(value: any): DataDictionaryBinding {
  const fields = ["workspaceId", "inputName", "inputSHA256", "readSpecHash", "columns"]
  const name = (v: any) => typeof v === "string" && !!v && !v.includes("\0") && Buffer.byteLength(v) <= MAX_DICTIONARY_TEXT_BYTES && Buffer.from(v).toString("utf8") === v
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== fields.length || fields.some(k => !Object.hasOwn(value, k)) || typeof value.workspaceId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.workspaceId) || !name(value.inputName) || value.inputName.length > 200 || value.inputName.startsWith(".") || value.inputName !== value.inputName.trim() || /[\\/\x00-\x1f\x7f]/.test(value.inputName) || ![value.inputSHA256, value.readSpecHash].every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) || !Array.isArray(value.columns) || !value.columns.every(name) || new Set(value.columns).size !== value.columns.length) throw new DataDictionaryError("dictionary_invalid")
  if (value.columns.length > MAX_DICTIONARY_COLUMNS) throw new DataDictionaryError("dictionary_limit")
  return { workspaceId: value.workspaceId, inputName: value.inputName, inputSHA256: value.inputSHA256, readSpecHash: value.readSpecHash, columns: [...value.columns] }
}
export const dictionaryBindingOf = (profile: Extract<DataProfileResponse, { status: "ready" }>): DataDictionaryBinding => dictionaryBinding({ workspaceId: profile.binding.workspaceId, inputName: profile.binding.inputName, inputSHA256: profile.binding.inputSHA256, readSpecHash: profile.profile.readSpecHash, columns: profile.profile.columns!.map(c => c.name) })

type Context = { isCurrent(): boolean }
export class DictionaryService {
  constructor(private id: string, private w: WorkspacePaths, private profiles: DataProfileManager, private execute: (input: string, output: string) => Promise<ExecResult>, private proposed: (metadata: { inputName: string; proposalId: string; baseRevision: number; digest: string }) => void) {}
  private check(context?: Context) {
    if (!workspaceExists(this.id)) throw new DataProfileRequestError(404, "workspace_missing", "工作区不存在")
    if (context && !context.isCurrent()) throw new DataDictionaryError("dictionary_conflict")
  }
  private stamp(input: string) {
    if (!input || input !== input.trim() || input.startsWith(".") || input.length > 200 || /[\\/\x00-\x1f\x7f]/.test(input)) throw new DataDictionaryError("dictionary_invalid")
    return JSON.stringify([path.join(this.w.inputs, input), specPath(this.w, input), path.join(this.w.inputs, ".ks-meta", input + ".profile.json")].map(file => {
      try { const v = lstatSync(file, { bigint: true }); return [v.dev, v.ino, v.size, v.mode, v.mtimeNs, v.ctimeNs].map(String).join(":") }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw new DataDictionaryError("dictionary_unavailable") }
    }))
  }
  async profile(input: string, query = new URLSearchParams(), context?: Context) {
    this.check(context)
    const result = await this.profiles.get(this.id, this.w, input, query, this.execute)
    this.check(context); return result
  }
  observe(context?: Context) {
    const observed = new Map<string, string>()
    return {
      profile: async (input: string, query = new URLSearchParams()) => {
        this.check(context); const before = this.stamp(input), profile = await this.profile(input, query, context)
        if (before !== this.stamp(input)) throw new DataDictionaryError("dictionary_conflict")
        if (profile.status === "ready") observed.set(input, before)
        return profile
      },
      verify: () => { this.check(context); if ([...observed].some(([input, stamp]) => this.stamp(input) !== stamp)) throw new DataDictionaryError("dictionary_conflict") },
    }
  }
  private requireReady(profile: DataProfileResponse): Extract<DataProfileResponse, { status: "ready" }> {
    if (profile.status !== "ready") throw new DataProfileRequestError(409, profile.status === "pending" ? "dictionary_not_ready" : profile.code, profile.status === "pending" ? "数据画像尚未就绪，请稍后刷新。" : profile.message)
    return profile
  }
  async proposals(input: string) {
    const readyProfile = this.requireReady(await this.profile(input))
    const binding = dictionaryBindingOf(readyProfile)
    const active = readDictionary(this.w, binding, { variableLabels: readyProfile.profile.variableLabels })
    const result = listDictionaryProposals(this.w, binding)
    return { schema: "killstata_data_dictionary_proposals", version: 1, binding, revision: active.revision, dictionaryDigest: active.digest, ...result } satisfies DataDictionaryProposalsResponse
  }
  async proposal(input: string, id: string) {
    const binding = dictionaryBindingOf(this.requireReady(await this.profile(input))), proposal = readDictionaryProposal(this.w, binding, id)
    if (!proposal) throw new DataProfileRequestError(404, "proposal_missing", "建议不存在或不属于当前数据版本。")
    return proposal
  }
  async forModel(raw: unknown, context: Context) {
    this.check(context)
    const request = parseDictionaryToolRequest(raw), observation = this.observe(context), started = Date.now()
    const ready = async (input: string) => {
      let query = new URLSearchParams()
      for (;;) {
        const profile = await observation.profile(input, query)
        if (profile.status !== "pending") return this.requireReady(profile)
        if (Date.now() - started >= 180000) throw new DataProfileRequestError(409, "dictionary_not_ready", "数据画像等待超时，请稍后重试。")
        await Bun.sleep(100); this.check(context); query = new URLSearchParams({ jobId: profile.jobId })
      }
    }
    const readyProfile = await ready(request.inputName), binding = dictionaryBindingOf(readyProfile), opts = { variableLabels: readyProfile.profile.variableLabels }, active = readDictionary(this.w, binding, opts)
    if (request.action === "read") {
      observation.verify()
      const suggestions = suggestDictionaryFromMemory(this.w, binding, readyProfile.profile.columns ?? [])
      return projectDictionaryForModel(active, request.columns, { profile: readyProfile.profile, suggestions })
    }
    const expected = () => {
      const current = readDictionary(this.w, binding, opts)
      if (binding.inputSHA256 !== request.expectedInputSHA256 || binding.readSpecHash !== request.expectedReadSpecHash || current.revision !== request.baseRevision || current.digest !== request.expectedDictionaryDigest) throw new DataDictionaryError("dictionary_conflict")
    }
    expected()
    const relations: DataDictionaryRelation[] | undefined = request.relations === undefined ? undefined : []
    for (const relation of request.relations ?? []) {
      const other = dictionaryBindingOf(await ready(relation.otherInputName))
      if (other.inputName === binding.inputName || other.inputSHA256 !== relation.expectedInputSHA256 || other.readSpecHash !== relation.expectedReadSpecHash) throw new DataDictionaryError("dictionary_conflict")
      relations!.push({ other, columns: relation.columns, otherColumns: relation.otherColumns, meaning: relation.meaning, note: relation.note })
    }
    observation.verify(); expected()
    const proposal = proposeDictionary(this.w, binding, request.baseRevision, request.changes, relations, opts)
    this.proposed({ inputName: binding.inputName, proposalId: proposal.id, baseRevision: proposal.baseRevision, digest: proposal.digest })
    return { schema: "killstata_data_dictionary_proposal_receipt", version: 1, id: proposal.id, source: proposal.source, inputName: binding.inputName, inputSHA256: binding.inputSHA256, readSpecHash: binding.readSpecHash, baseRevision: proposal.baseRevision, digest: proposal.digest, changeCount: proposal.changes.length, relationCount: proposal.relations?.length ?? 0, note: "模型建议已保存，用户字典未改变；需要用户选择并保存后才成为用户声明。" }
  }
}

/** 当前输入/读法绑定的已有字典；不把当前revision回填到历史run。 */
export async function readExistingDictionary(workspaceId: string, w: WorkspacePaths, input: string, options: { calculatorFingerprint?: () => string } = {}) {
  const profile = await readExistingDataProfile(workspaceId, w, input, options)
  if (!profile) return null
  const binding = dictionaryBindingOf(profile.response), opts = { variableLabels: profile.response.profile.variableLabels }, dictionary = readDictionary(w, binding, opts), identity = JSON.stringify(dictionary)
  return { profile, dictionary, assertCurrent: async () => { await profile.assertCurrent(); if (JSON.stringify(readDictionary(w, binding, opts)) !== identity) throw new DataDictionaryError("dictionary_conflict") } }
}

export function inspectDictionaryWithProfile(w: WorkspacePaths, dictionary: DataDictionarySnapshot, profile: DataProfileProjection) {
  return {
    consistencyIssues: checkDictionaryProfileConsistency(dictionary, profile),
    suggestions: suggestDictionaryFromMemory(w, dictionary.binding, profile.columns ?? []),
  }
}
