import { useEffect, useRef, useState } from "react"
import type { MethodDraftCandidate, MethodDraftPreview, MethodPackageDraft, MethodPackageQualification, MethodPackageSelection, MethodPackageSummary, MethodPackageVersion } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { tidyPaths } from "../hygiene"
import { MethodChecks } from "./MethodChecks"
import { MethodShare } from "./MethodShare"

const SELF = { not_run: "自检未运行", passed: "包内自检通过", failed: "包内自检失败", stale: "包内自检已失效", unavailable: "包内自检不可用" }
const INDEPENDENT = { unverified: "尚未独立核验", passed: "独立核验通过", failed: "独立核验失败", stale: "独立核验已失效", unavailable: "独立核验不可用" }
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const text = (v: unknown): v is string => typeof v === "string"
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(text)
const relative = (v: unknown): v is string => text(v) && !!v && !/^[a-z]:/i.test(v) && !/[\\\x00-\x1f\x7f]/.test(v) && v.split("/").every(p => !!p && p !== "." && p !== "..")
const draftKeyOf = (v: MethodDraftCandidate) => JSON.stringify([v.path, v.sha256])
const scalar = (v: unknown) => v === null || text(v) || typeof v === "boolean" || typeof v === "number" && Number.isFinite(v)
function need(value: unknown): asserts value { if (!value) throw Error("方法包归属或格式不一致，请重新读取。") }
function acceptDraft(d: MethodPackageDraft) {
  need(d && d.schema === "killstata_method_draft" && d.version === 1 && text(d.name) && text(d.description) && strings(d.tags) && text(d.applicability) && strings(d.limitations)
    && d.inputContract && text(d.inputContract.description) && strings(d.inputContract.requiredColumns) && Array.isArray(d.inputContract.uniqueKeys) && d.inputContract.uniqueKeys.every(strings)
    && d.dependencies && typeof d.dependencies === "object" && !Array.isArray(d.dependencies) && Object.values(d.dependencies).every(text)
    && d.parameters && typeof d.parameters === "object" && !Array.isArray(d.parameters) && Object.values(d.parameters).every(p => p && ["number", "integer", "string", "boolean", "column"].includes(p.type) && typeof p.required === "boolean" && scalar(p.default) && (p.enum === null || Array.isArray(p.enum) && p.enum.every(scalar)) && (p.minimum === null || typeof p.minimum === "number" && Number.isFinite(p.minimum)) && (p.maximum === null || typeof p.maximum === "number" && Number.isFinite(p.maximum)))
    && relative(d.entrypoint) && relative(d.syntheticExample) && relative(d.selfCheck) && d.resultAdapter && ["json", "killstata_result_v2"].includes(d.resultAdapter.kind) && (d.resultAdapter.path === null || relative(d.resultAdapter.path))
    && (d.validatorRef === null || !!d.validatorRef && text(d.validatorRef.id) && text(d.validatorRef.version))
    && Array.isArray(d.files) && d.files.length > 0 && d.files.length <= 32 && d.files.every(f => f && relative(f.path) && hash(f.sha256) && count(f.bytes)) && new Set(d.files.map(f => f.path)).size === d.files.length)
  need([d.entrypoint, d.syntheticExample, d.selfCheck, d.resultAdapter.path].every(p => p === null || d.files.some(f => f.path === p)))
  return d
}
function acceptVersion(v: MethodPackageVersion, packageId?: string, contentHash?: string, revision?: number) {
  need(v && v.schema === "killstata_method_package" && v.version === 1 && uuid(v.packageId) && count(v.revision) && v.revision > 0 && hash(v.contentHash) && count(v.createdAt)
    && (!packageId || v.packageId === packageId) && (!contentHash || v.contentHash === contentHash) && (revision === undefined || v.revision === revision))
  acceptDraft(v.draft); return v
}
function acceptSelection(v: MethodPackageSelection, workspaceId: string, expected?: { revision: number; packages: MethodPackageSelection["packages"] }) {
  need(v && v.schema === "killstata_method_selection" && v.version === 1 && v.workspaceId === workspaceId && count(v.revision) && (v.updatedAt === null || count(v.updatedAt))
    && Array.isArray(v.packages) && v.packages.length <= 20 && v.packages.every(p => p && uuid(p.packageId) && hash(p.contentHash)) && new Set(v.packages.map(p => p.packageId)).size === v.packages.length)
  if (expected) need(v.revision === expected.revision && v.packages.length === expected.packages.length && v.packages.every(p => expected.packages.some(e => e.packageId === p.packageId && e.contentHash === p.contentHash)))
  return v
}
function qualification(q: MethodPackageQualification) { need(q && q.candidate === true && Object.hasOwn(SELF, q.selfCheck) && Object.hasOwn(INDEPENDENT, q.independent)); return `实验候选 · ${SELF[q.selfCheck]} · ${INDEPENDENT[q.independent]}` }

/** 只展示资源元数据；不读包源码，不把模板文本作为指令或HTML。 */
export function MethodPackageDetails({ draft: d, contentHash }: { draft: MethodPackageDraft; contentHash: string }) {
  return <article aria-label="方法包元数据" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5 text-xs leading-relaxed">
    <h4 className="break-words font-medium">{tidyPaths(d.name)}</h4><p className="whitespace-pre-wrap break-words text-soft">{tidyPaths(d.description)}</p>
    <p className="break-words text-mute">{d.files.length} 个文件 · {d.files.reduce((n, f) => n + f.bytes, 0)} B · 标签 {tidyPaths(d.tags.join("、")) || "无"}</p>
    <p className="break-all font-mono text-[10px] text-mute">内容 SHA {contentHash}</p>
    <dl className="min-w-0 space-y-1">
      <div><dt className="font-medium">适用范围</dt><dd className="whitespace-pre-wrap break-words">{tidyPaths(d.applicability)}</dd></div>
      <div><dt className="font-medium">输入要求</dt><dd className="whitespace-pre-wrap break-words">{tidyPaths(d.inputContract.description)}</dd><dd className="break-words text-soft">必要列：{tidyPaths(d.inputContract.requiredColumns.join("、")) || "无"}；唯一键：{tidyPaths(d.inputContract.uniqueKeys.map(keys => keys.join(" + ")).join("；")) || "无"}</dd></div>
      <div><dt className="font-medium">限制</dt><dd><ul className="space-y-1">{d.limitations.map((v, i) => <li key={i} className="whitespace-pre-wrap break-words">{tidyPaths(v)}</li>)}</ul></dd></div>
      <div><dt className="font-medium">声明依赖</dt><dd className="break-words">{tidyPaths(Object.entries(d.dependencies).map(([name, version]) => `${name} ${version}`).join("；")) || "无"}</dd><dd className="text-mute">保存与启用不会安装依赖。</dd></div>
      <div><dt className="font-medium">参数</dt><dd className="space-y-1">{Object.entries(d.parameters).map(([name, p]) => <p key={name} className="break-words">{tidyPaths(name)} · {p.type} · {p.required ? "必填" : "可选"} · 默认 {tidyPaths(String(p.default ?? "未设"))}{p.enum ? ` · 可选 ${tidyPaths(p.enum.join("、"))}` : ""}{p.minimum !== null ? ` · 最小 ${p.minimum}` : ""}{p.maximum !== null ? ` · 最大 ${p.maximum}` : ""}</p>)}</dd></div>
      <div><dt className="font-medium">资源引用</dt><dd className="break-all">入口 {tidyPaths(d.entrypoint)}；合成例子 {tidyPaths(d.syntheticExample)}；包内自检 {tidyPaths(d.selfCheck)}；结果适配 {d.resultAdapter.kind}{d.resultAdapter.path ? ` · ${tidyPaths(d.resultAdapter.path)}` : ""}</dd></div>
      {d.validatorRef ? <div><dt className="font-medium">声明验证器</dt><dd className="break-words">{tidyPaths(d.validatorRef.id)} · {tidyPaths(d.validatorRef.version)}</dd></div> : null}
    </dl>
  </article>
}

type Catalog = { scope: string; packages: MethodPackageSummary[]; drafts: MethodDraftCandidate[]; selection?: MethodPackageSelection }
/** 保存、工作区选择与资格分开；执行仍由原研究权限链决定。 */
export function MethodPackages({ workspaceId }: { workspaceId: string }) {
  const demo = isDemoReadOnly(), [refresh, setRefresh] = useState(0), scope = JSON.stringify([workspaceId, demo, refresh])
  const [catalog, setCatalog] = useState<Catalog>({ scope: "", packages: [], drafts: [] })
  const [chosenDraft, setChosenDraft] = useState(""), [chosenPackage, setChosenPackage] = useState(""), [chosenVersion, setChosenVersion] = useState(""), [saveTarget, setSaveTarget] = useState("")
  const [preview, setPreview] = useState<{ key: string; value: MethodDraftPreview }>(), [versions, setVersions] = useState<{ key: string; values: MethodPackageVersion[] }>(), [record, setRecord] = useState<{ key: string; value: MethodPackageVersion }>()
  const [loading, setLoading] = useState(true), [readingDraft, setReadingDraft] = useState(false), [readingVersion, setReadingVersion] = useState(false), [busy, setBusy] = useState(false), [conflict, setConflict] = useState(false)
  const [error, setError] = useState<string>(), [notice, setNotice] = useState<string>(), [savedKey, setSavedKey] = useState("")
  const catalogRequest = useRef<AbortController | null>(null), previewRequest = useRef<AbortController | null>(null), versionsRequest = useRef<AbortController | null>(null), detailRequest = useRef<AbortController | null>(null), mutation = useRef<AbortController | null>(null), mounted = useRef(true)
  const shown = catalog.scope === scope ? catalog : undefined, packages = shown?.packages ?? [], drafts = shown?.drafts ?? [], selection = shown?.selection
  const selectedDraft = drafts.find(d => draftKeyOf(d) === chosenDraft), draftKey = selectedDraft ? chosenDraft : "", selected = packages.find(p => p.packageId === chosenPackage)
  const packageKey = selected ? JSON.stringify([selected.packageId, selected.revision, selected.contentHash]) : "", available = versions?.key === packageKey ? versions.values : []
  const selectedVersion = available.find(v => v.contentHash === chosenVersion), versionKey = selectedVersion ? JSON.stringify([selectedVersion.packageId, selectedVersion.contentHash]) : ""
  const target = packages.find(p => p.packageId === saveTarget), targetKey = target ? JSON.stringify([target.packageId, target.revision, target.contentHash]) : ""
  const current = useRef({ scope, draftKey, packageKey, versionKey, targetKey, revision: selection?.revision, conflict, savedKey }); current.current = { scope, draftKey, packageKey, versionKey, targetKey, revision: selection?.revision, conflict, savedKey }
  const valid = (request?: AbortController, expected: Partial<typeof current.current> = {}) => mounted.current && !request?.signal.aborted && current.current.scope === scope && !isDemoReadOnly() && Object.entries(expected).every(([k, v]) => current.current[k as keyof typeof current.current] === v)
  const idle = () => valid() && !current.current.conflict && !loading && (!mutation.current || mutation.current.signal.aborted)
  const abortMutation = () => { mutation.current?.abort(); setBusy(false) }
  const abortAll = () => { catalogRequest.current?.abort(); previewRequest.current?.abort(); versionsRequest.current?.abort(); detailRequest.current?.abort(); mutation.current?.abort() }
  const fail = (failure: unknown, fallback: string) => {
    const f = failure as { status?: number; code?: string }
    if (f?.status === 409 || f?.code === "method_conflict" || f?.code === "method_changed") { current.current.conflict = true; setConflict(true); setError("内容或工作区选择已变化，请刷新方法包后重新选择；当前选择未被覆盖。") }
    else setError(tidyPaths(failure instanceof Error ? failure.message : fallback))
  }
  useEffect(() => {
    mounted.current = true; abortAll(); setCatalog({ scope, packages: [], drafts: [] }); setChosenDraft(""); setChosenPackage(""); setChosenVersion(""); setSaveTarget(""); setPreview(undefined); setVersions(undefined); setRecord(undefined); setConflict(false); setSavedKey(""); setError(undefined); setNotice(undefined); setLoading(!demo); setReadingDraft(false); setReadingVersion(false); setBusy(false)
    const request = new AbortController(); catalogRequest.current = request
    if (!demo) Promise.all([api.methodPackages(request.signal), api.methodDrafts(workspaceId, request.signal), api.methodSelection(workspaceId, request.signal)]).then(([ps, ds, ss]) => {
      if (!valid(request)) return
      need(Array.isArray(ps) && ps.length <= 200 && ps.every(p => p && uuid(p.packageId) && count(p.revision) && p.revision > 0 && hash(p.contentHash) && text(p.name) && text(p.description) && strings(p.tags) && qualification(p.qualification)) && new Set(ps.map(p => p.packageId)).size === ps.length)
      need(Array.isArray(ds) && ds.length <= 200 && ds.every(d => d && relative(d.path) && d.path.toLowerCase().endsWith(".json") && hash(d.sha256) && count(d.bytes)) && new Set(ds.map(d => d.path)).size === ds.length)
      const value = acceptSelection(ss, workspaceId); need(value.packages.every(p => ps.some(v => v.packageId === p.packageId)))
      setCatalog({ scope, packages: ps, drafts: ds, selection: value })
    }).catch(failure => { if (valid(request)) fail(failure, "方法包目录读取失败。") }).finally(() => { if (valid(request)) setLoading(false) })
    return () => { mounted.current = false; abortAll() }
  }, [scope])
  useEffect(() => {
    const request = new AbortController(); versionsRequest.current?.abort(); versionsRequest.current = request; setVersions(undefined)
    if (selected && !demo) api.methodVersions(selected.packageId, request.signal).then(values => {
      if (!valid(request, { packageKey })) return
      need(Array.isArray(values) && values.length > 0 && values.length <= 200)
      for (const v of values) acceptVersion(v, selected.packageId)
      need(new Set(values.map(v => v.contentHash)).size === values.length && new Set(values.map(v => v.revision)).size === values.length && values.some(v => v.contentHash === selected.contentHash && v.revision === selected.revision))
      setVersions({ key: packageKey, values })
    }).catch(failure => { if (valid(request, { packageKey })) fail(failure, "方法包版本读取失败。") })
    return () => request.abort()
  }, [scope, packageKey])
  useEffect(() => {
    const request = new AbortController(); detailRequest.current?.abort(); detailRequest.current = request; setRecord(undefined); setReadingVersion(!!selectedVersion)
    if (selectedVersion && !demo) api.methodVersion(selectedVersion.packageId, selectedVersion.contentHash, request.signal).then(value => {
      if (valid(request, { packageKey, versionKey })) setRecord({ key: versionKey, value: acceptVersion(value, selectedVersion.packageId, selectedVersion.contentHash, selectedVersion.revision) })
    }).catch(failure => { if (valid(request, { packageKey, versionKey })) fail(failure, "方法包详情读取失败。") }).finally(() => { if (valid(request, { packageKey, versionKey })) setReadingVersion(false) })
    return () => request.abort()
  }, [scope, packageKey, versionKey])
  const chooseDraft = (value: string) => { if (!valid()) return; previewRequest.current?.abort(); abortMutation(); current.current.draftKey = value; setChosenDraft(value); setPreview(undefined); setReadingDraft(false); setError(undefined); setNotice(undefined) }
  const choosePackage = (value: string) => { if (!valid()) return; versionsRequest.current?.abort(); detailRequest.current?.abort(); abortMutation(); current.current.packageKey = ""; current.current.versionKey = ""; setChosenPackage(value); setChosenVersion(""); setVersions(undefined); setRecord(undefined); setReadingVersion(false); setError(undefined); setNotice(undefined) }
  const chooseVersion = (value: string) => { if (!valid()) return; detailRequest.current?.abort(); abortMutation(); current.current.versionKey = ""; setChosenVersion(value); setRecord(undefined); setError(undefined); setNotice(undefined) }
  const chooseTarget = (value: string) => { if (!valid()) return; abortMutation(); const next = packages.find(p => p.packageId === value); current.current.targetKey = next ? JSON.stringify([next.packageId, next.revision, next.contentHash]) : ""; setSaveTarget(value); setError(undefined); setNotice(undefined) }
  const shownPreview = preview?.key === draftKey ? preview.value : undefined, shownRecord = record?.key === versionKey ? record.value : undefined
  const saveKey = JSON.stringify([draftKey, saveTarget]), enabled = selection?.packages.find(p => p.packageId === selected?.packageId)
  const inspect = async () => {
    if (!idle() || !selectedDraft || !valid(undefined, { draftKey }) || readingDraft) return
    const request = new AbortController(); previewRequest.current?.abort(); previewRequest.current = request; setPreview(undefined); setReadingDraft(true); setError(undefined); setNotice(undefined)
    try {
      const value = await api.previewMethodDraft(workspaceId, { draftPath: selectedDraft.path, expectedDraftSHA256: selectedDraft.sha256 }, request.signal)
      if (!valid(request, { draftKey })) return
      acceptDraft(value?.draft); need(hash(value.contentHash) && value.files === value.draft.files.length && count(value.bytes) && value.bytes === value.draft.files.reduce((n, f) => n + f.bytes, 0))
      setPreview({ key: draftKey, value })
    } catch (failure) { if (valid(request, { draftKey })) fail(failure, "方法草稿预览失败。") }
    finally { if (valid(request, { draftKey })) setReadingDraft(false) }
  }
  const save = async () => {
    if (!idle() || !selectedDraft || !shownPreview || saveTarget && !target || !valid(undefined, { draftKey, targetKey }) || current.current.savedKey === saveKey) return
    const request = new AbortController(); mutation.current = request; setBusy(true); setError(undefined); setNotice(undefined)
    const body = { draftPath: selectedDraft.path, expectedDraftSHA256: selectedDraft.sha256, packageId: target?.packageId ?? null, expectedRevision: target?.revision ?? 0, expectedContentHash: target?.contentHash ?? null }
    try {
      const value = await api.saveMethodVersion(workspaceId, body, request.signal)
      if (!valid(request, { draftKey, targetKey })) return
      acceptVersion(value, target?.packageId, shownPreview.contentHash)
      need(target ? value.revision <= body.expectedRevision + 1 : value.revision === 1 && !packages.some(p => p.packageId === value.packageId))
      const existing = !!target && value.revision <= target.revision
      if (!existing) {
        const p: MethodPackageSummary = { packageId: value.packageId, revision: value.revision, contentHash: value.contentHash, name: value.draft.name, description: value.draft.description, tags: value.draft.tags, qualification: { candidate: true, selfCheck: "not_run", independent: "unverified" } }
        setCatalog(old => old.scope === scope ? { ...old, packages: [...old.packages.filter(p => p.packageId !== value.packageId), p] } : old)
      }
      current.current.savedKey = saveKey; setSavedKey(saveKey); setNotice(existing ? `已存在版本 ${value.revision}；包的最新保存版本与工作区选择未变。` : `已保存版本 ${value.revision}；尚未启用，包内自检未运行，尚未独立核验。`)
    } catch (failure) { if (valid(request, { draftKey, targetKey })) fail(failure, "方法包保存未确认，请刷新后核对。") }
    finally { if (valid(request, { draftKey, targetKey })) setBusy(false); if (mutation.current === request) mutation.current = null }
  }
  const selectVersion = async (enable: boolean) => {
    if (!idle() || !selected || !selection || !valid(undefined, { packageKey, versionKey, revision: selection.revision }) || enable && (!shownRecord || enabled?.contentHash === shownRecord.contentHash) || !enable && !enabled) return
    const next = [...selection.packages.filter(p => p.packageId !== selected.packageId), ...(enable ? [{ packageId: selected.packageId, contentHash: shownRecord!.contentHash }] : [])]
    if (next.length > 20) { setError("一个工作区最多启用20个方法包。"); return }
    const request = new AbortController(); mutation.current = request; setBusy(true); setError(undefined); setNotice(undefined)
    try {
      const value = await api.selectMethodVersions(workspaceId, { expectedRevision: selection.revision, packages: next }, request.signal)
      if (!valid(request, { packageKey, versionKey, revision: selection.revision })) return
      acceptSelection(value, workspaceId, { revision: selection.revision + 1, packages: next }); current.current.revision = value.revision
      setCatalog(old => old.scope === scope ? { ...old, selection: value } : old); setNotice(enable ? "已启用确切版本；不授予执行权限，也不改变核验资格。" : "已禁用；历史中已加载的副本仍保留，未从历史抹除。")
      setBusy(false)
    } catch (failure) { if (valid(request, { packageKey, versionKey, revision: selection.revision })) fail(failure, "工作区方法选择未确认，请刷新后核对。") }
    finally { if (valid(request, { packageKey, versionKey, revision: selection.revision })) setBusy(false); if (mutation.current === request) mutation.current = null }
  }
  const checked = (values: MethodPackageSummary[]) => {
    if (!valid(undefined, { packageKey, versionKey })) return
    need(Array.isArray(values) && values.length <= 200 && values.every(p => p && uuid(p.packageId) && count(p.revision) && p.revision > 0 && hash(p.contentHash) && text(p.name) && text(p.description) && strings(p.tags) && qualification(p.qualification)) && new Set(values.map(p => p.packageId)).size === values.length)
    setCatalog(old => old.scope === scope ? { ...old, packages: values } : old)
  }
  const reload = () => { if (!valid()) return; abortAll(); current.current.scope = ""; setRefresh(v => v + 1) }
  if (demo) return <p className="text-xs text-mute">录制演示仅供查看；退出后可管理本地方法包。</p>
  const disabled = loading || busy || conflict
  return <div className="min-w-0 space-y-3 text-xs leading-relaxed">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-medium">本地方法包</h3><button type="button" aria-label="刷新方法包" onClick={reload} className="rounded px-2 py-1 text-soft hover:bg-hover">刷新方法包</button></div>
    <p className="text-mute">方法包是实验候选。保存不执行代码；启用只允许当前工作区检索和读取，不授予执行权限，也不代表适合当前研究。</p>
    {loading ? <p role="status" className="text-mute">正在读取本地方法包…</p> : null}
    {notice ? <p role="status" className="break-words text-soft">{notice}</p> : null}{error ? <p role="alert" className="break-words text-danger">{error}</p> : null}
    <section aria-label="保存方法草稿" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5">
      <h4 className="font-medium">保存当前输出中的草稿</h4>
      <label className="block min-w-0">方法草稿<select aria-label="方法草稿" value={draftKey} onChange={e => chooseDraft(e.target.value)} className="mt-1 w-full min-w-0 max-w-full rounded border border-line bg-card px-1 py-1"><option value="">请选择输出 JSON 及其 SHA</option>{drafts.map(d => <option key={draftKeyOf(d)} value={draftKeyOf(d)}>{tidyPaths(d.path)} · {d.bytes} B · SHA {d.sha256.slice(0, 12)}</option>)}</select></label>
      {!loading && !drafts.length ? <p className="text-mute">当前输出没有可列出的 JSON。草稿须包含方法元数据与资源清单。</p> : null}
      {selectedDraft ? <p className="break-all font-mono text-[10px] text-mute">草稿 SHA {selectedDraft.sha256}</p> : null}
      <button type="button" aria-label="预览方法草稿" disabled={disabled || !selectedDraft || readingDraft} onClick={() => void inspect()} className="rounded border border-line px-2 py-1 hover:bg-hover disabled:opacity-50">{readingDraft ? "正在预览…" : "预览方法草稿"}</button>
      {shownPreview ? <MethodPackageDetails draft={shownPreview.draft} contentHash={shownPreview.contentHash} /> : null}
      <label className="block min-w-0">保存位置<select aria-label="保存位置" value={saveTarget} onChange={e => chooseTarget(e.target.value)} className="mt-1 w-full min-w-0 max-w-full rounded border border-line bg-card px-1 py-1"><option value="">保存为新方法包</option>{packages.map(p => <option key={p.packageId} value={p.packageId}>{tidyPaths(p.name)} · 追加到版本 {p.revision}</option>)}</select></label>
      <button type="button" aria-label="保存方法包" disabled={disabled || !shownPreview || savedKey === saveKey} onClick={() => void save()} className="w-full rounded border border-line px-2 py-1.5 font-medium hover:bg-hover disabled:opacity-50">保存方法包</button>
    </section>
    <section aria-label="本地方法包列表" className="min-w-0 space-y-2"><h4 className="font-medium">已保存的方法包</h4>
      <div role="region" aria-label="方法包列表，可滚动" tabIndex={0} className="max-h-60 min-w-0 space-y-2 overflow-y-auto rounded">
        {packages.map(p => <button type="button" key={p.packageId} aria-label={`选择方法包 ${p.packageId}`} aria-pressed={selected?.packageId === p.packageId} onClick={() => choosePackage(p.packageId)} className="block w-full min-w-0 space-y-1 rounded-lg border border-line bg-card p-2.5 text-left hover:bg-hover"><span className="block break-words font-medium">{tidyPaths(p.name)}</span><span className="block break-words text-mute">{qualification(p.qualification)}</span><span className="block break-words text-soft">版本 {p.revision} · {selection?.packages.some(v => v.packageId === p.packageId) ? "当前工作区已启用" : "当前工作区未启用"}</span></button>)}
        {!loading && !packages.length ? <p className="text-mute">尚无本地方法包。</p> : null}
      </div>
      <label className="block min-w-0">方法包版本<select aria-label="方法包版本" value={selectedVersion?.contentHash ?? ""} onChange={e => chooseVersion(e.target.value)} disabled={!selected || !available.length} className="mt-1 w-full min-w-0 max-w-full rounded border border-line bg-card px-1 py-1"><option value="">请选择确切版本及 SHA</option>{available.map(v => <option key={v.contentHash} value={v.contentHash}>版本 {v.revision} · SHA {v.contentHash.slice(0, 12)}{v.contentHash === selected?.contentHash ? " · 最新保存" : " · 旧版本"}</option>)}</select></label>
      {enabled ? <p className="break-all font-mono text-[10px] text-soft">当前工作区启用 SHA {enabled.contentHash}</p> : null}
      {selectedVersion && selectedVersion.contentHash !== selected?.contentHash ? <p className="text-mute">当前选择旧版本。启用此版本将保存新的工作区选择修订，保留所有已存版本。</p> : null}
      {readingVersion ? <p role="status" className="text-mute">正在读取确切版本…</p> : null}
      {shownRecord ? <MethodPackageDetails draft={shownRecord.draft} contentHash={shownRecord.contentHash} /> : null}
      {shownRecord ? <MethodShare key={`share:${scope}${versionKey}`} workspaceId={workspaceId} record={shownRecord} /> : null}
      {shownRecord ? <MethodChecks key={`checks:${scope}${versionKey}`} workspaceId={workspaceId} packageId={shownRecord.packageId} contentHash={shownRecord.contentHash} onChecked={checked} /> : null}
      <div className="flex flex-wrap gap-2"><button type="button" aria-label="启用所选版本" disabled={disabled || !selection || !shownRecord || readingVersion || enabled?.contentHash === shownRecord.contentHash} onClick={() => void selectVersion(true)} className="rounded border border-line px-2 py-1 hover:bg-hover disabled:opacity-50">启用所选版本</button><button type="button" aria-label="禁用此方法包" disabled={disabled || !enabled} onClick={() => void selectVersion(false)} className="rounded border border-line px-2 py-1 text-soft hover:bg-hover disabled:opacity-50">禁用此方法包</button></div>
      <p className="text-mute">旧版本可通过选择其 SHA 后启用来回滚。禁用不删除历史已加载副本。</p>
    </section>
  </div>
}
