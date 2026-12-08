import { useEffect, useId, useRef, useState } from "react"
import type { DataDictionaryBinding, DataDictionaryChange, DataDictionaryColumn, DataDictionaryProposal, DataDictionaryProposalsResponse, DataDictionaryRelation, DataDictionaryValues } from "../../../../packages/contract/src"
import { api } from "../api"
import { dictionaryRoles, sameDictionaryBinding, selectedDictionaryChanges, validDictionaryProposal, validDictionaryProposals } from "../data-dictionary"
import { isCurrentDictionaryProposalsGeneration, useStore } from "../store"

const action = "rounded-md border border-line px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
const labels: Record<keyof DataDictionaryValues, string> = { meaning: "变量含义", unit: "计量单位", observationUnit: "观测单位", timeBasis: "时间口径", roles: "研究角色" }
const show = (v: DataDictionaryValues[keyof DataDictionaryValues] | undefined) => v === null || v === undefined || v === "" || Array.isArray(v) && !v.length ? "未知" : Array.isArray(v) ? v.map(r => dictionaryRoles.find(([role]) => r === role)?.[1] ?? r).join("、") : v
const relationMeanings = { unknown: "尚不确定", same_observation_unit: "表示同一观测单位", different_observation_unit: "表示不同观测单位" }

/** 模型建议只是数据；选择后也先进入用户草稿，不直接写入当前字典。 */
export function DataDictionaryProposals({ workspaceId, inputName, active, binding, revision, columns, disabled, onAccept, onRelation }: {
  workspaceId: string; inputName: string; active: boolean; binding: DataDictionaryBinding; revision: number; columns: DataDictionaryColumn[]; disabled: boolean
  onAccept(changes: DataDictionaryChange[]): boolean; onRelation(relation: DataDictionaryRelation): boolean
}) {
  const filesGeneration = useStore(s => s.inputsGeneration ?? s.filesGeneration), generation = useStore(s => s.dictionaryProposalGenerations[inputName] ?? 0), region = useId()
  const [open, setOpen] = useState(false), [reload, setReload] = useState(0), [list, setList] = useState<DataDictionaryProposalsResponse>()
  const [proposal, setProposal] = useState<DataDictionaryProposal>(), [selected, setSelected] = useState<string[]>([]), [error, setError] = useState<string>(), [busy, setBusy] = useState(false), [notice, setNotice] = useState<string>()
  const detailRequest = useRef(0), detailController = useRef<AbortController | undefined>(undefined)
  const current = () => isCurrentDictionaryProposalsGeneration(workspaceId, inputName, filesGeneration, generation)
  useEffect(() => {
    detailRequest.current++; detailController.current?.abort(); setProposal(undefined); setSelected([])
    if (!active || !open || disabled) return
    const controller = new AbortController(); let live = true
    setList(undefined); setError(undefined); setBusy(true)
    void api.dictionaryProposals(workspaceId, inputName, controller.signal).then(r => {
      if (!live || !current()) return
      if (!validDictionaryProposals(r, binding)) throw Error("invalid proposals")
      setList(r)
    }).catch(() => { if (live && current()) setError("暂时无法读取模型建议，请刷新建议列表。") }).finally(() => { if (live && current()) setBusy(false) })
    return () => { live = false; controller.abort(); detailRequest.current++; detailController.current?.abort() }
  }, [workspaceId, inputName, active, open, disabled, filesGeneration, generation, binding.inputSHA256, binding.readSpecHash, revision, reload])
  const view = async (id: string) => {
    if (!list || disabled || !current()) return
    const summary = list.proposals.find(p => p.id === id), request = ++detailRequest.current, controller = new AbortController()
    detailController.current?.abort(); detailController.current = controller
    setProposal(undefined); setSelected([]); setError(undefined); setNotice(undefined); setBusy(true)
    try {
      const p = await api.dictionaryProposal(workspaceId, inputName, id, controller.signal)
      if (request !== detailRequest.current || !current()) return
      if (!summary || !validDictionaryProposal(p, binding) || p.id !== id || p.digest !== summary.digest || p.baseRevision !== summary.baseRevision || !sameDictionaryBinding(p.binding, list.binding)) throw Error("invalid proposal")
      setProposal(p)
    } catch { if (request === detailRequest.current && current()) setError("这条建议已不可用，请刷新建议列表后核对。") }
    finally { if (request === detailRequest.current && current()) setBusy(false) }
  }
  const changes = proposal ? selectedDictionaryChanges(proposal.changes, selected) : []
  const accept = () => {
    if (!proposal || disabled || !current() || !changes.length) return
    if (!onAccept(changes)) { setNotice("当前说明已变化，草稿保留，请重新载入后核对。"); return }; setSelected([]); setNotice("所选字段已放入未保存草稿，可继续编辑；点击“保存说明”后才会记录为你的声明。")
  }
  return <section className="min-w-0 space-y-2 rounded-md border border-line p-2" aria-label="模型建议">
    <button type="button" className={`${action} w-full text-left`} aria-expanded={open} aria-controls={region} onClick={() => setOpen(v => !v)}>模型建议（待核对）</button>
    <div id={region} hidden={!open} className="min-w-0 space-y-2">
      <p>来源：模型建议。默认不接受任何字段；建议中的未知值也需你明确选择。</p>
      {disabled ? <p role="status" className="text-warn">请先重新载入当前变量说明，再核对建议；已有草稿仍保留。</p> : null}
      {busy ? <p role="status">正在读取模型建议…</p> : null}{error ? <p role="alert" className="text-danger">{error}</p> : null}{notice ? <p role="status" className="text-soft">{notice}</p> : null}
      <button type="button" className={action} disabled={busy || disabled} onClick={() => setReload(n => n + 1)}>刷新建议列表</button>
      {list && !disabled ? <><p className="text-mute">{list.proposals.length ? `可查看 ${list.proposals.length} 条建议；列表不代表生成时间顺序。` : "当前文件版本暂无模型建议。"}{list.hasMore ? "这里只列出至多20条建议。" : ""}</p>
        <ol className="space-y-1">{list.proposals.map((p, i) => <li key={p.id} className="break-words"><button type="button" className={action} disabled={busy} onClick={() => void view(p.id)}>查看建议 {i + 1} · {p.columns.length} 列 / {p.relationCount} 条关系</button><span className="ml-1 text-mute">基于说明版本 {p.baseRevision}</span></li>)}</ol>
      </> : null}
      {proposal && !disabled ? <div className="min-w-0 space-y-2">
        <p className="font-medium">来源：模型建议 · 基于说明版本 {proposal.baseRevision}</p>
        {proposal.baseRevision !== revision ? <p role="status" className="text-warn">这条建议基于旧的说明版本，当前为版本 {revision}。请按下列当前值逐项核对，仍可选择适用字段。</p> : null}
        {proposal.changes.map((c, i) => <fieldset key={c.column} disabled={busy} className="min-w-0 space-y-2 rounded-md bg-sunk p-2"><legend className="break-all font-medium">{c.column}</legend>
          {(Object.keys(c.values) as (keyof DataDictionaryValues)[]).map(key => <label key={key} className="block min-w-0 space-y-1"><span className="flex items-center gap-1.5"><input type="checkbox" aria-label={`接受 ${c.column} 的${labels[key]}`} checked={selected.includes(`${i}:${key}`)} onChange={e => setSelected(s => e.target.checked ? [...s, `${i}:${key}`] : s.filter(v => v !== `${i}:${key}`))} />{labels[key]}</span><span className="block break-words text-mute">当前：{show(columns.find(v => v.name === c.column)?.[key])}</span><span className="block break-words">建议：{show(c.values[key])}</span></label>)}
        </fieldset>)}
        <button type="button" className={action} disabled={!changes.length || busy} onClick={accept}>将所选字段放入草稿</button>
        {(proposal.relations ?? []).map((r, i) => <div key={i} className="min-w-0 space-y-1 rounded-md bg-sunk p-2"><p className="break-all">关系建议：{r.columns.join(" + ")} → {r.other.inputName}：{r.otherColumns.join(" + ")}</p><p>{relationMeanings[r.meaning]}</p>{r.note ? <p className="break-words">{r.note}</p> : null}<p className="text-mute">关系未接受。先核对另一表当前版本，再决定是否加入草稿。</p><button type="button" className={action} onClick={() => { if (current()) setNotice(onRelation(r) ? "已打开关系核对，核对当前版本后再加入草稿。" : "请先完成或取消当前关系编辑，再核对这条建议。") }}>核对关系建议 {i + 1}</button></div>)}
      </div> : null}
    </div>
  </section>
}
