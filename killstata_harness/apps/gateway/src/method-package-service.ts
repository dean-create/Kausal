// Enabled package lookup is data-only; execution remains in the original command permission path.
import path from "node:path"
import type { ResearchMethodsRead, ResearchMethodsSearch } from "../../../packages/contract/src"
import { MethodPackageError, materializeMethodVersion, readMethodAsset, readMethodSelection, readMethodVersion } from "./method-packages"
import { methodQualification } from "./method-check-records"
import type { WorkspacePaths } from "./workspaces"

export type ResearchMethodsContext = { threadId: string; turnId: string; isCurrent(): boolean }
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
function need(value: unknown, code: "method_invalid" | "method_changed" | "method_missing" = "method_invalid"): asserts value { if (!value) throw new MethodPackageError(code) }
export class MethodPackageService {
  constructor(private w: WorkspacePaths) {}
  async forModel(raw: unknown, context: ResearchMethodsContext) {
    const check = () => need(uuid(context.threadId) && typeof context.turnId === "string" && !!context.turnId && context.turnId !== "pending" && context.isCurrent() === true, "method_changed")
    check(); need(raw && typeof raw === "object" && !Array.isArray(raw))
    const r = raw as Record<string, any>, keys = Object.keys(r).sort().join(" ")
    const selected = readMethodSelection(this.w)
    const current = () => { check(); need(readMethodSelection(this.w).revision === selected.revision, "method_changed") }
    if (r.action === "search") {
      need(keys === "action query tags" && typeof r.query === "string" && r.query.length <= 2000 && Array.isArray(r.tags) && r.tags.length <= 20 && r.tags.every((v: any) => typeof v === "string" && v.length > 0 && v.length <= 64))
      const tokens = [...new Set((r.query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []))], tags = [...new Set<string>(r.tags.map((v: string) => v.toLowerCase()))]
      const matches = selected.packages.map(ref => {
        const record = readMethodVersion(ref.packageId, ref.contentHash), p = record.draft
        const corpus = [p.name, p.description, p.inputContract.description, ...p.tags].join(" ").toLowerCase()
        const matchedTags = p.tags.filter(tag => tags.includes(tag.toLowerCase())), score = matchedTags.length * 3 + tokens.filter(token => corpus.includes(token)).length
        return { score, value: { packageId: record.packageId, revision: record.revision, contentHash: record.contentHash, name: p.name, description: p.description, tags: p.tags,
          qualification: methodQualification(record.packageId, record.contentHash), reason: matchedTags.length ? "匹配方法标签：" + matchedTags.join("、") : score ? "匹配名称、说明或输入要求。" : "当前工作区已启用的本地方法。" } }
      }).filter(v => !tokens.length && !tags.length || v.score > 0).sort((a, b) => b.score - a.score || a.value.name.localeCompare(b.value.name) || a.value.packageId.localeCompare(b.value.packageId)).slice(0, 3).map(v => v.value)
      current(); return { kind: "method_package_data", action: "search", workspaceId: path.basename(this.w.root), selectionRevision: selected.revision, matches, ...(selected.parameterOverrides ? { parameterOverrides: { ...selected.parameterOverrides } } : {}) } satisfies ResearchMethodsSearch
    }
    need((r.action === "read" || r.action === "materialize") && keys === "action contentHash packageId selectionRevision" && uuid(r.packageId) && digest(r.contentHash) && Number.isSafeInteger(r.selectionRevision) && r.selectionRevision >= 0)
    need(r.selectionRevision === selected.revision, "method_changed")
    need(selected.packages.some(p => p.packageId === r.packageId && p.contentHash === r.contentHash), "method_missing")
    if (r.action === "materialize") {
      const result = materializeMethodVersion(this.w, { packageId: r.packageId, contentHash: r.contentHash, selectionRevision: selected.revision })
      current(); return result
    }
    const record = readMethodVersion(r.packageId, r.contentHash), asset = record.draft.files.find(f => f.path === "README.md")
    const readme = asset ? readMethodAsset(r.packageId, r.contentHash, asset.path) : null
    current(); return { kind: "method_package_data", action: "read", workspaceId: path.basename(this.w.root), selectionRevision: selected.revision, record,
      qualification: methodQualification(record.packageId, record.contentHash), readme: readme?.slice(0, 16000) ?? null, readmeTruncated: readme !== null && readme.length > 16000, grantsExecution: false, ...(selected.parameterOverrides ? { parameterOverrides: { ...selected.parameterOverrides } } : {}) } satisfies ResearchMethodsRead
  }
}
