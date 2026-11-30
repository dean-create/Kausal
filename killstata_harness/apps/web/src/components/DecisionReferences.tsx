import { useEffect, useRef, useState } from "react"
import type { DecisionReference, DecisionReferenceAction, DecisionReferenceIndex, DecisionReferenceSuggestion, LedgerDecision } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { captureDecisionReferenceView } from "../store"

const button = "rounded border border-line px-2 py-1.5 hover:bg-hover disabled:opacity-50"
const clean = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max
const id = (v: unknown) => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const invalid = "决定引用的来源不一致，请刷新。"
function acceptIndex(value: any, workspaceId: string): DecisionReferenceIndex {
  if (!value || value.workspaceId !== workspaceId || !Number.isSafeInteger(value.revision) || value.revision < 0 || !Array.isArray(value.references) || value.references.length > 64 || !value.references.every((ref: DecisionReference) =>
    ref && id(ref.id) && id(ref.sourceThreadId) && /^[a-f0-9]{16}$/.test(ref.sourceDecisionId) && Number.isSafeInteger(ref.savedAt) && clean(ref.label, 300)
    && Array.isArray(ref.inputs) && ref.inputs.length > 0 && ref.inputs.length <= 10 && ref.inputs.every(pin => pin && clean(pin.inputName, 200) && hash(pin.inputSHA256) && hash(pin.readSpecHash)))) throw Error(invalid)
  if (new Set(value.references.map((r: DecisionReference) => r.id)).size !== value.references.length) throw Error(invalid)
  return value
}
function acceptSuggestion(value: any, index: DecisionReferenceIndex, ref: DecisionReference): DecisionReferenceSuggestion {
  const spec = value?.spec
  const fields = ["dependent", "explanatory", "controls", "sample", "fixedEffects", "clusterBy", "inference", "identification", "execution"]
  if (value?.status !== "suggestion" || value.workspaceId !== index.workspaceId || value.revision !== index.revision || JSON.stringify(value.reference) !== JSON.stringify(ref)
    || !spec?.execution || Object.keys(spec).length !== fields.length || !fields.every(key => Object.hasOwn(spec, key))) throw Error(invalid)
  return value
}
const quote = (value: DecisionReferenceSuggestion) => `请把以下旧研究规格作为待确认的建议。根据当前数据和研究问题提出新的主规格卡，等我确认后再估计。\n来源研究：${value.reference.sourceThreadId}，决定：${value.reference.sourceDecisionId}。\n${JSON.stringify(value.spec, null, 2)}`

export function DecisionReferences({ workspaceId, threadId, ledger }: { workspaceId: string; threadId?: string; ledger: LedgerDecision[] }) {
  const demo = isDemoReadOnly(), scope = JSON.stringify([workspaceId, threadId ?? null, demo])
  const [index, setIndex] = useState<DecisionReferenceIndex>(), [suggestion, setSuggestion] = useState<DecisionReferenceSuggestion>()
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>(), [copied, setCopied] = useState(false)
  const current = useRef(scope), pending = useRef<{ controller: AbortController; isCurrent: () => boolean } | null>(null)
  current.current = scope
  useEffect(() => {
    setIndex(undefined); setSuggestion(undefined); setBusy(false); setError(undefined); setCopied(false)
    return () => { pending.current?.controller.abort(); pending.current = null }
  }, [scope])
  const usable = (controller: AbortController) => current.current === scope && pending.current?.controller === controller && !controller.signal.aborted && pending.current.isCurrent()
  const perform = async (job: (controller: AbortController) => Promise<void>) => {
    if (pending.current || current.current !== scope || isDemoReadOnly()) return
    const isCurrent = captureDecisionReferenceView(workspaceId, threadId)
    if (!isCurrent()) return
    const controller = new AbortController()
    pending.current = { controller, isCurrent }; setBusy(true); setError(undefined); setCopied(false)
    try { await job(controller) }
    catch (failure) {
      if (usable(controller)) {
        setSuggestion(undefined)
        setError(failure instanceof Error ? failure.message : "暂时无法处理这条决定引用。")
      }
    } finally {
      if (pending.current?.controller === controller) { pending.current = null; setBusy(false) }
    }
  }
  const load = () => perform(async controller => {
    setSuggestion(undefined)
    const response = await api.decisionReferences(workspaceId, controller.signal)
    if (usable(controller)) setIndex(acceptIndex(response, workspaceId))
  })
  const mutate = (action: DecisionReferenceAction) => perform(async controller => {
    setSuggestion(undefined)
    const response = await api.actOnDecisionReference(workspaceId, action, controller.signal)
    if (usable(controller)) setIndex(acceptIndex(response, workspaceId))
  })
  const preview = (ref: DecisionReference) => index && perform(async controller => {
    setSuggestion(undefined)
    const response = await api.actOnDecisionReference(workspaceId, { action: "suggest", id: ref.id, expectedRevision: index.revision }, controller.signal)
    if (usable(controller)) setSuggestion(acceptSuggestion(response, index, ref))
  })
  const copy = () => index && suggestion && perform(async controller => {
    const ref = suggestion.reference
    const response = await api.actOnDecisionReference(workspaceId, { action: "suggest", id: ref.id, expectedRevision: index.revision }, controller.signal)
    if (!usable(controller)) return
    const value = acceptSuggestion(response, index, ref)
    if (JSON.stringify(value.spec) !== JSON.stringify(suggestion.spec)) throw Error(invalid)
    await navigator.clipboard.writeText(quote(value))
    if (usable(controller)) setCopied(true)
  })
  const source = ledger.filter(row => row.threadId === threadId && row.kind === "main_spec" && row.decidedBy === "user" && row.spec).reverse().sort((a, b) => b.at - a.at)[0]
  const saved = index?.references.some(ref => ref.sourceThreadId === source?.threadId && ref.sourceDecisionId === source?.id)
  if (demo) return null
  return <section aria-label="可复用决定" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5 text-xs">
    <h4 className="font-medium">可复用决定</h4>
    <div className="flex flex-wrap gap-2">
      <button className={button} disabled={busy} onClick={() => void load()}>{index ? "刷新已保存决定" : "查看已保存决定"}</button>
      {source?.decisionReferenceSHA256 && index ? <button className={button} disabled={busy || !!saved} onClick={() => void mutate({ action: "save", expectedRevision: index.revision, sourceThreadId: source.threadId, sourceDecisionId: source.id })}>{saved ? "已保存当前主规格" : "保存当前主规格"}</button> : null}
    </div>
    {error ? <p role="alert" className="break-words text-danger">{error}</p> : null}
    {index && !index.references.length ? <p className="text-mute">尚无已保存的决定。</p> : null}
    {index?.references.map(ref => <article key={ref.id} className="min-w-0 space-y-1 rounded border border-line p-2">
      <p className="break-words font-medium">{ref.label}</p>
      <p className="break-all text-mute">来源 {ref.sourceThreadId.slice(0, 8)} · 决定 {ref.sourceDecisionId}</p>
      <ul className="space-y-1 text-mute">{ref.inputs.map(pin => <li key={pin.inputName} className="break-all">{pin.inputName} · 数据 {pin.inputSHA256.slice(0, 12)} · 读法 {pin.readSpecHash.slice(0, 12)}</li>)}</ul>
      <div className="flex flex-wrap gap-2">
        <button className={button} disabled={busy} onClick={() => void preview(ref)}>核对并预览建议</button>
        <button className={button} disabled={busy} onClick={() => void mutate({ action: "forget", expectedRevision: index.revision, id: ref.id })}>忘记</button>
      </div>
    </article>)}
    {suggestion ? <div className="min-w-0 space-y-2">
      <p className="text-mute">粘贴到新研究后，请按当次主规格卡确认。</p>
      <textarea readOnly aria-label="待确认的规格建议" value={quote(suggestion)} rows={5} className="w-full resize-y rounded border border-line bg-sunk p-2 font-mono" />
      <button className={button} disabled={busy} onClick={() => void copy()}>复制建议</button>
      {copied ? <p role="status">已复制到剪贴板</p> : null}
    </div> : null}
  </section>
}
