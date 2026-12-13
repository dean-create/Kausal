import { useEffect, useId, useRef, useState } from "react"
import type { DataDictionaryChange, DataDictionaryColumn, DataDictionaryBinding, DataDictionaryRelation, DataDictionaryResponse, DataDictionaryValues } from "../../../../packages/contract/src"
import { api } from "../api"
import { DataDictionaryProposals } from "./DataDictionaryProposals"
import { applyMemorySuggestionsToDraft, countActionableMemorySuggestions, dictionaryRoles, sameDictionaryBinding, validDictionaryResponse, watchDataDictionary } from "../data-dictionary"
import { tidyPaths } from "../hygiene"
import { getCurrentDictionaryResource, isCurrentDictionaryGeneration, isCurrentInputsGeneration, useStore } from "../store"

type Ready = Extract<DataDictionaryResponse, { status: "ready" }>
type Draft = Record<string, Partial<DataDictionaryValues>>
type RelationEditor = { index?: number; otherName: string; pairs: { left: string; right: string }[]; meaning: DataDictionaryRelation["meaning"]; note: string; historical?: DataDictionaryBinding }
const field = "min-w-0 w-full rounded-md border border-line bg-card px-2 py-1.5 text-xs text-ink outline-none focus:border-accent"
const action = "rounded-md border border-line px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
const primaryAction = "rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-50"
const meanings: [DataDictionaryRelation["meaning"], string][] = [["unknown", "尚不确定"], ["same_observation_unit", "表示同一观测单位"], ["different_observation_unit", "表示不同观测单位"]]
const fields: [Exclude<keyof DataDictionaryValues, "roles">, string][] = [["meaning", "变量含义"], ["unit", "计量单位"], ["observationUnit", "观测单位"], ["timeBasis", "时间口径"]]
const message = (error: unknown) => (error as { code?: string })?.code === "inputs_unconfirmed" ? "请先确认这张表的读取方式。" : "暂时无法读取变量说明，请重试。"
const formatSuggestionValues = (values: Partial<DataDictionaryValues>) => {
  const parts: string[] = []
  for (const [key, label] of fields) {
    const val = values[key]
    if (typeof val === "string" && val.trim()) parts.push(`${label}：${tidyPaths(val)}`)
  }
  if (Array.isArray(values.roles) && values.roles.length > 0) {
    parts.push(`研究角色：${values.roles.map(r => dictionaryRoles.find(([code]) => code === r)?.[1] ?? r).join("、")}`)
  }
  return parts.join("；")
}

function sameFieldValue(key: keyof DataDictionaryValues, next: string | null | DataDictionaryValues["roles"], base: DataDictionaryColumn | undefined): boolean {
  if (!base) return false
  if (key === "roles") {
    const a = Array.isArray(next) ? next : []
    const b = base.roles
    return a.length === b.length && a.every((role) => b.includes(role))
  }
  const norm = (v: unknown) => (typeof v === "string" && v.trim() ? v : null)
  return norm(next) === norm(base[key])
}

/** 更新单字段草稿；若改回与原字典一致的值，自动移除该草稿键以将 dirty 置回 false。 */
export function updateDictionaryDraft(
  draft: Draft,
  baseColumns: DataDictionaryColumn[] | undefined,
  column: string,
  key: keyof DataDictionaryValues,
  value: string | null | DataDictionaryValues["roles"],
): Draft {
  const base = baseColumns?.find((c) => c.name === column)
  const prevCol = draft[column] ?? {}
  if (sameFieldValue(key, value, base)) {
    if (!(key in prevCol)) return draft
    const nextCol = { ...prevCol }
    delete nextCol[key]
    const nextDraft = { ...draft }
    if (Object.keys(nextCol).length === 0) delete nextDraft[column]
    else nextDraft[column] = nextCol
    return nextDraft
  }
  return { ...draft, [column]: { ...prevCol, [key]: value } }
}

function sameRelations(a: DataDictionaryRelation[], b: DataDictionaryRelation[]): boolean {
  if (a.length !== b.length) return false
  return a.every((ra, i) => {
    const rb = b[i]!
    return sameDictionaryBinding(ra.other, rb.other) &&
      ra.meaning === rb.meaning &&
      (ra.note ?? null) === (rb.note ?? null) &&
      ra.columns.length === rb.columns.length &&
      ra.columns.every((c, j) => c === rb.columns[j]) &&
      ra.otherColumns.length === rb.otherColumns.length &&
      ra.otherColumns.every((c, j) => c === rb.otherColumns[j])
  })
}

/** 语义是用户声明；不推断单位，不授权数据处理。折叠与画像pending不卸载草稿。 */
export function DataDictionary({ workspaceId, inputName, active, profileReady, initialResponse, defaultOpen }: {
  workspaceId: string; inputName: string; active: boolean; profileReady?: boolean
  initialResponse?: Ready; defaultOpen?: boolean
}) {
  const filesGeneration = useStore(s => s.inputsGeneration ?? s.filesGeneration), dictionaryGeneration = useStore(s => s.dictionaryResources[inputName]?.generation ?? 0)
  const inputs = useStore(s => s.files.inputs), id = useId()
  const isStatic = initialResponse !== undefined
  const [open, setOpen] = useState(!!defaultOpen), [reload, setReload] = useState(0), [column, setColumn] = useState(() => initialResponse?.binding.columns[0] ?? "")
  const [loaded, setLoaded] = useState<{ response: Ready; files: number; dictionary: number } | undefined>(() =>
    initialResponse ? { response: initialResponse, files: filesGeneration, dictionary: dictionaryGeneration } : undefined,
  )
  const [draft, setDraft] = useState<Draft>({}), [relations, setRelations] = useState<DataDictionaryRelation[]>()
  const [status, setStatus] = useState<"idle" | "pending" | "ready" | "failed">(initialResponse ? "ready" : "idle"), [error, setError] = useState<string>(), [saved, setSaved] = useState(false)
  const [suggestionNotice, setSuggestionNotice] = useState<string>()
  const [conflict, setConflict] = useState(false), [saving, setSaving] = useState(false)
  const [editor, setEditor] = useState<RelationEditor>(), [other, setOther] = useState<{ response: Ready; files: number; generation: number }>(), [otherError, setOtherError] = useState<string>(), [otherReload, setOtherReload] = useState(0)
  const otherName = editor?.otherName ?? "", otherGeneration = useStore(s => s.dictionaryResources[otherName]?.generation ?? 0)
  const serial = useRef(0), saveController = useRef<AbortController | undefined>(undefined)
  const editorSectionRef = useRef<HTMLDivElement>(null), meaningInputRef = useRef<HTMLTextAreaElement>(null)
  const dirty = Object.keys(draft).length > 0 || relations !== undefined || editor !== undefined
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty
  const loadedRef = useRef(loaded); loadedRef.current = loaded
  const conflictRef = useRef(conflict); conflictRef.current = conflict
  const wantFetch = !isStatic && active && (open || !!profileReady)
  const stale = !isStatic && !!loaded && (loaded.files !== filesGeneration || loaded.dictionary !== dictionaryGeneration || conflict)
  const otherCurrent = !!other && other.files === filesGeneration && other.generation === otherGeneration && other.response.inputName === otherName
  const historicalMismatch = !!editor?.historical && otherCurrent && !sameDictionaryBinding(editor.historical, other!.response.binding)

  useEffect(() => () => { serial.current++; saveController.current?.abort() }, [workspaceId, inputName])
  useEffect(() => {
    if (!wantFetch || dirtyRef.current || saving) return
    const cur = loadedRef.current
    if (cur && cur.response.workspaceId === workspaceId && cur.response.inputName === inputName && cur.files === filesGeneration && cur.dictionary === dictionaryGeneration && !conflictRef.current) return
    const request = ++serial.current
    setStatus("pending"); setError(undefined)
    return watchDataDictionary({ workspaceId, inputName,
      isCurrent: () => request === serial.current && isCurrentDictionaryGeneration(workspaceId, inputName, filesGeneration, dictionaryGeneration),
      onResponse(r) {
        if (r.status === "ready" && dirtyRef.current) { setConflict(true); setStatus("ready"); return }
        if (r.status === "ready") { setLoaded({ response: r, files: filesGeneration, dictionary: dictionaryGeneration }); setColumn(c => r.binding.columns.includes(c) ? c : r.binding.columns[0] ?? ""); setStatus("ready"); setConflict(false) }
        else if (r.status === "failed") { setStatus("failed"); setError(tidyPaths(r.message)) }
      }, onError(e) { setStatus("failed"); setError(message(e)) },
    })
  }, [workspaceId, inputName, wantFetch, filesGeneration, dictionaryGeneration, reload])
  useEffect(() => {
    if (isStatic || !active || !open || !otherName) return
    setOther(undefined); setOtherError(undefined)
    return watchDataDictionary({ workspaceId, inputName: otherName,
      isCurrent: () => isCurrentDictionaryGeneration(workspaceId, otherName, filesGeneration, otherGeneration),
      onResponse(r) {
        if (r.status === "ready") {
          setOther({ response: r, files: filesGeneration, generation: otherGeneration })
          setEditor(e => e && e.otherName === otherName ? { ...e, historical: e.historical ?? r.binding, ...(e.historical && !sameDictionaryBinding(e.historical, r.binding) ? { meaning: "unknown" } : {}) } : e)
        } else if (r.status === "failed") setOtherError(tidyPaths(r.message))
      }, onError(e) { setOtherError(message(e)) },
    })
  }, [isStatic, workspaceId, otherName, active, open, filesGeneration, otherGeneration, reload, otherReload])

  const reloadDictionary = () => {
    serial.current++; saveController.current?.abort(); setSaving(false); setDraft({}); setRelations(undefined); setEditor(undefined); setOther(undefined)
    if (!isStatic) { loadedRef.current = undefined; setLoaded(undefined) }
    dirtyRef.current = false; conflictRef.current = false; setConflict(false); setSaved(false); setSuggestionNotice(undefined); setReload(n => n + 1)
  }
  const edit = (key: keyof DataDictionaryValues, value: string | null | DataDictionaryValues["roles"]) => {
    setDraft(d => updateDictionaryDraft(d, loaded?.response.dictionary.columns, column, key, value)); setSaved(false)
  }
  const locateColumn = (colName: string) => {
    setColumn(colName)
    requestAnimationFrame(() => {
      const reduceMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
      editorSectionRef.current?.scrollIntoView?.({ behavior: reduceMotion ? "auto" : "smooth", block: "nearest" })
      meaningInputRef.current?.focus?.()
    })
  }
  const save = async () => {
    if (isStatic || !loaded || stale || saving || editor || !dirty) return
    if (Object.values(draft).some(values => Object.values(values).some(v => typeof v === "string" && new TextEncoder().encode(v).length > 1024)) || (relations ?? []).some(r => r.note && new TextEncoder().encode(r.note).length > 1024)) { setError("有说明过长，请缩短后再保存。"); return }
    const request = ++serial.current, controller = new AbortController(), startGeneration = dictionaryGeneration
    saveController.current = controller; setSaving(true); setError(undefined); setSaved(false)
    try {
      const r = await api.saveDataDictionary(workspaceId, inputName, { expectedBinding: loaded.response.binding, expectedRevision: loaded.response.dictionary.revision,
        changes: Object.entries(draft).map(([column, values]) => ({ column, values })), ...(relations !== undefined ? { relations } : {}) }, controller.signal)
      if (request !== serial.current || !isCurrentInputsGeneration(workspaceId, filesGeneration)) return
      const resource = getCurrentDictionaryResource(workspaceId, inputName, filesGeneration)
      if (!validDictionaryResponse(r, workspaceId, inputName) || r.status !== "ready" || !sameDictionaryBinding(loaded.response.binding, r.binding)) throw Error("invalid dictionary response")
      if (!resource || resource.generation !== startGeneration && (resource.revision !== r.dictionary.revision || resource.digest !== r.dictionary.digest)) {
        setConflict(true); setError("说明已被再次更新，草稿已保留。请重新载入后核对。"); return
      }
      setLoaded({ response: r, files: filesGeneration, dictionary: resource.generation }); setDraft({}); setRelations(undefined); setSaved(true); setSuggestionNotice(undefined); setStatus("ready"); setConflict(false)
    } catch (e) {
      if (request !== serial.current || !isCurrentInputsGeneration(workspaceId, filesGeneration)) return
      if ((e as { status?: number })?.status === 409) { setConflict(true); setError("文件、读法或说明已变化，草稿已保留。请重新载入后核对。") }
      else setError("保存未完成，草稿已保留，请重试。")
    } finally { if (request === serial.current) setSaving(false) }
  }
  const currentRelations = relations ?? loaded?.response.dictionary.relations ?? []
  const setRelationsChecked = (next: DataDictionaryRelation[]) => {
    const base = loaded?.response.dictionary.relations ?? []
    setRelations(sameRelations(next, base) ? undefined : next)
  }
  const beginRelation = (index?: number) => {
    const r = index === undefined ? undefined : currentRelations[index]
    setEditor({ ...(index !== undefined ? { index } : {}), otherName: r?.other.inputName ?? "", pairs: r ? r.columns.map((left, i) => ({ left, right: r.otherColumns[i]! })) : [{ left: "", right: "" }], meaning: r?.meaning ?? "unknown", note: r?.note ?? "", historical: r?.other })
    setOther(undefined); setOtherError(undefined); setOtherReload(n => n + 1); setSaved(false)
  }
  const relationValid = !!editor && otherCurrent && !stale && editor.pairs.every(p => loaded?.response.binding.columns.includes(p.left) && other!.response.binding.columns.includes(p.right)) && new Set(editor.pairs.map(p => p.left)).size === editor.pairs.length && new Set(editor.pairs.map(p => p.right)).size === editor.pairs.length
  const commitRelation = () => {
    if (!editor || !relationValid) return
    const r: DataDictionaryRelation = { other: other!.response.binding, columns: editor.pairs.map(p => p.left), otherColumns: editor.pairs.map(p => p.right), meaning: editor.meaning, note: editor.note.trim() || null }
    setRelationsChecked(editor.index === undefined ? [...currentRelations, r] : currentRelations.map((v, i) => i === editor.index ? r : v)); setEditor(undefined)
  }
  const acceptProposal = (changes: DataDictionaryChange[]) => {
    if (!loaded || stale || saving || (!isStatic && !isCurrentDictionaryGeneration(workspaceId, inputName, loaded.files, loaded.dictionary))) return false
    setDraft(d => {
      let next = d
      for (const c of changes) {
        for (const [k, v] of Object.entries(c.values) as [keyof DataDictionaryValues, string | null | DataDictionaryValues["roles"]][]) {
          next = updateDictionaryDraft(next, loaded.response.dictionary.columns, c.column, k, v)
        }
      }
      return next
    })
    setSaved(false); return true
  }
  const checkProposalRelation = (r: DataDictionaryRelation) => {
    if (!loaded || stale || saving || editor || (!isStatic && !isCurrentDictionaryGeneration(workspaceId, inputName, loaded.files, loaded.dictionary))) return false
    setEditor({ otherName: r.other.inputName, pairs: r.columns.map((left, i) => ({ left, right: r.otherColumns[i]! })), meaning: r.meaning, note: r.note ?? "", historical: r.other })
    setOther(undefined); setOtherError(undefined); setOtherReload(n => n + 1); setSaved(false); return true
  }
  const rawIssues = loaded?.response.consistencyIssues ?? []
  const issues = [...rawIssues].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1))
  const hasErrorIssue = issues.some(i => i.severity === "error")
  const suggestions = loaded?.response.suggestions ?? []
  const actionableCount = loaded ? countActionableMemorySuggestions(loaded.response.dictionary.columns, draft, suggestions) : 0
  const applySuggestions = (onlyColumn?: string) => {
    if (!loaded || stale || saving) return
    const res = applyMemorySuggestionsToDraft(loaded.response.dictionary.columns, draft, suggestions, onlyColumn)
    if (res.filledFields > 0) {
      setDraft(res.nextDraft)
      setSaved(false)
      setSuggestionNotice("已填入草稿，请核对后点击“保存说明”确认")
    }
  }
  const selected = loaded?.response.dictionary.columns.find(c => c.name === column), values = selected ? { ...selected, ...draft[column] } : undefined
  const selectedIssues = issues.filter(i => i.column === column)
  const showRelations = inputs.length > 1 || currentRelations.length > 0 || !!editor
  const optionLabel = (name: string) => {
    const base = loaded?.response.dictionary.columns.find(c => c.name === name)
    const merged = base ? { ...base, ...draft[name] } : undefined
    const isFilled = Boolean(merged && (merged.meaning?.trim() || merged.unit?.trim() || merged.observationUnit?.trim() || merged.timeBasis?.trim() || merged.roles.length > 0))
    const hasConflict = issues.some(i => i.column === name)
    const hasSuggestion = suggestions.some(s => s.column === name)
    const tags = [hasConflict ? "冲突" : null, hasSuggestion ? "建议" : null, isFilled ? "已填" : null].filter(Boolean)
    return tags.length ? `${name}（${tags.join(" · ")}）` : name
  }
  return <section className="mt-3 min-w-0 border-t border-line pt-3" aria-label={`变量说明：${inputName}`}>
    <button type="button" className={`${action} flex w-full flex-wrap items-center justify-between gap-2 text-left`} aria-expanded={open} aria-controls={id} onClick={() => setOpen(v => !v)}>
      <span>变量含义与单位{dirty ? " · 有未保存编辑" : ""}</span>
      {(issues.length > 0 || actionableCount > 0) ? (
        <span className="flex flex-wrap items-center gap-1.5 text-[11px] font-normal">
          {issues.length > 0 ? <span className={hasErrorIssue ? "font-medium text-danger" : "font-medium text-warn"}>{issues.length} 项冲突</span> : null}
          {actionableCount > 0 ? <span className="font-medium text-accent">{actionableCount} 条历史建议</span> : null}
        </span>
      ) : null}
    </button>
    <div id={id} hidden={!open} className="mt-2 min-w-0 space-y-3 text-xs leading-relaxed text-soft">
      <p className="text-mute">仅记录你填写的变量说明，空白项保持未知。</p>
      {stale ? <p role="status" className="rounded-md bg-warn-soft p-2 text-warn">文件、读法或说明版本已变化。{dirty ? "未保存编辑已保留，当前不能保存。" : "请重新载入后查看当前说明。"}</p> : null}
      {status === "pending" && !loaded ? <p role="status">正在读取变量说明…</p> : null}
      {error ? <p role="alert" className="break-words text-danger">{tidyPaths(error)}</p> : null}
      {saved ? <p role="status" className="text-ok">已保存你编辑的说明；其余字段仍按原记录保留。</p> : null}
      {(stale || status === "failed") ? <button type="button" className={action} onClick={reloadDictionary}>{dirty ? "放弃草稿并重新载入" : "重新载入"}</button> : null}
      {loaded && values ? <>
        {issues.length > 0 ? (
          <div role="region" aria-label="一致性警告" className="min-w-0 space-y-2 rounded-md border border-line bg-sunk p-2.5">
            <p className="font-medium text-ink">一致性警告（{issues.length} 项）</p>
            <ul className="space-y-2">
              {issues.map((issue, idx) => (
                <li key={`${issue.code}:${issue.column}:${idx}`} className={`min-w-0 space-y-1 rounded-md p-2 ${issue.severity === "error" ? "bg-danger-soft text-danger" : "bg-warn-soft text-warn"}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">{issue.severity === "error" ? "严重" : "提示"} · {tidyPaths(issue.column)}</span>
                    <button type="button" className="rounded border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-ink hover:bg-hover" onClick={() => locateColumn(issue.column)}>定位该列</button>
                  </div>
                  <p className="break-words text-ink">{tidyPaths(issue.message)}</p>
                  <p className="break-all text-[11px] text-soft">依据：{tidyPaths(issue.evidence)}</p>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {suggestions.length > 0 ? (
          <div role="region" aria-label="跨研究历史建议" className="min-w-0 space-y-2 rounded-md border border-line bg-sunk p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium text-ink">跨研究历史建议</p>
              <button type="button" className={action} disabled={stale || saving || actionableCount === 0} onClick={() => applySuggestions()}>仅填充空字段到草稿</button>
            </div>
            {suggestionNotice ? <p role="status" className="text-ok">{suggestionNotice}</p> : null}
            <ul className="space-y-2">
              {suggestions.map(s => {
                const colActionable = applyMemorySuggestionsToDraft(loaded.response.dictionary.columns, draft, [s], s.column).filledFields > 0
                return (
                  <li key={s.column} className="min-w-0 space-y-1 rounded-md border border-line bg-card p-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-ink">{tidyPaths(s.column)}</span>
                      <button type="button" className={action} disabled={stale || saving || !colActionable} onClick={() => applySuggestions(s.column)}>填入草稿</button>
                    </div>
                    <p className="break-all text-[11px] text-mute">来源：{tidyPaths(s.origin.workspaceName)} · {tidyPaths(s.origin.inputName)}（版本 {s.origin.revision}）</p>
                    <p className="break-words text-soft">{formatSuggestionValues(s.values)}</p>
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}
        <div ref={editorSectionRef} className="min-w-0 space-y-3">
          <p className="text-mute">说明版本 {loaded.response.dictionary.revision} · {loaded.response.dictionary.source === "user" ? "已保存用户说明" : /\.(?:dta|sav|zsav)$/i.test(inputName) && loaded.response.dictionary.columns.some(c => c.meaning?.trim()) ? "所有语义仍未知（已从内置变量标签预填，待保存确认）" : "所有语义仍未知"}</p>
          <label className="block min-w-0 space-y-1">选择变量<select aria-label="选择变量" className={field} value={column} onChange={e => setColumn(e.target.value)}>{loaded.response.binding.columns.map(name => <option key={name} value={name}>{optionLabel(name)}</option>)}</select></label>
          {selectedIssues.length > 0 ? (
            <div role="status" className="space-y-1 rounded-md bg-sunk p-2 text-xs">
              {selectedIssues.map((issue, idx) => (
                <p key={`${issue.code}:${idx}`} className={`break-words ${issue.severity === "error" ? "text-danger" : "text-warn"}`}>
                  {issue.severity === "error" ? "严重" : "提示"}：{tidyPaths(issue.message)}
                </p>
              ))}
            </div>
          ) : null}
          <fieldset disabled={stale || saving} className="min-w-0 space-y-2.5 disabled:opacity-70">
            {fields.map(([key, label]) => (
              <label key={key} className="block min-w-0 space-y-1">
                {label}
                {key === "meaning" ? (
                  <textarea ref={meaningInputRef} aria-label={label} rows={2} maxLength={1024} className={`${field} resize-y`} placeholder="未知（可留空）" value={values[key] ?? ""} onChange={e => edit(key, e.target.value.trim() ? e.target.value : null)} />
                ) : (
                  <input type="text" aria-label={label} maxLength={1024} className={field} placeholder="未知（可留空）" value={values[key] ?? ""} onChange={e => edit(key, e.target.value.trim() ? e.target.value : null)} />
                )}
              </label>
            ))}
            <fieldset className="space-y-1.5"><legend>研究角色</legend><div className="flex flex-wrap gap-x-3 gap-y-2">{dictionaryRoles.map(([role, label]) => <label key={role} className="flex items-center gap-1.5"><input type="checkbox" checked={values.roles.includes(role)} onChange={e => edit("roles", e.target.checked ? [...values.roles, role] : values.roles.filter(v => v !== role))} />{label}</label>)}</div></fieldset>
          </fieldset>
        </div>
        {showRelations ? (
          <div className="min-w-0 space-y-2 rounded-md border border-line p-2">
            <p className="font-medium text-ink">跨表观测单位</p><p className="text-mute">仅记录跨表列对应含义，不自动合并。</p>
            {currentRelations.map((r, i) => <div key={i} className="space-y-1 rounded-md bg-sunk p-2">
              <p className="break-all">{r.columns.join(" + ")} → {r.other.inputName}：{r.otherColumns.join(" + ")}</p>
              <p>{meanings.find(([v]) => v === r.meaning)?.[1]}</p>{r.note ? <p className="break-words">{r.note}</p> : null}
              <p title={`文件版本 ${r.other.inputSHA256.slice(0, 12)} · 读法 ${r.other.readSpecHash.slice(0, 12)}`} className="text-mute">已绑定记录时的文件版本与读法，使用前请核对另一表当前版本。</p>
              <div className="flex flex-wrap gap-2"><button type="button" disabled={stale || saving} className={action} onClick={() => beginRelation(i)}>重新核对关系 {i + 1}</button><button type="button" disabled={stale || saving} className={action} onClick={() => { setRelationsChecked(currentRelations.filter((_, n) => n !== i)); setSaved(false) }}>移除关系 {i + 1}</button></div>
            </div>)}
            {!editor ? <button type="button" disabled={stale || saving || currentRelations.length >= 12} className={action} onClick={() => beginRelation()}>添加关系</button> : <fieldset disabled={stale || saving} className="min-w-0 space-y-2">
              <legend className="font-medium">{editor.index === undefined ? "添加关系" : "重新核对关系"}</legend>
              <label className="block min-w-0 space-y-1">另一张表<select aria-label="另一张表" className={field} value={otherName} onChange={e => { setOther(undefined); setEditor({ pairs: [{ left: "", right: "" }], otherName: e.target.value, meaning: "unknown", note: "", index: editor.index }) }}><option value="">请选择</option>{inputs.filter(f => f.path !== inputName && /\.(csv|tsv|xls[xm]?|dta|z?sav|parquet|pq)$/i.test(f.path)).map(f => <option key={f.path} value={f.path}>{f.path}</option>)}</select></label>
              {otherName && !otherCurrent ? <p role="status">{otherError ? tidyPaths(otherError) : "正在读取另一表的当前列与版本…"}</p> : null}
              {historicalMismatch ? <p role="status" className="text-warn">另一表版本已变化，旧关系含义未自动沿用。请重新核对列和观测单位。</p> : null}
              {otherCurrent ? <>
                {editor.pairs.map((pair, i) => <div key={i} className="grid min-w-0 grid-cols-2 gap-2"><label className="min-w-0 space-y-1">本表列 {i + 1}<select aria-label={`本表列 ${i + 1}`} className={field} value={pair.left} onChange={e => setEditor({ ...editor, pairs: editor.pairs.map((p, n) => n === i ? { ...p, left: e.target.value } : p) })}><option value="">请选择</option>{loaded.response.binding.columns.map(c => <option key={c} value={c}>{c}</option>)}</select></label><label className="min-w-0 space-y-1">另一表列 {i + 1}<select aria-label={`另一表列 ${i + 1}`} className={field} value={pair.right} onChange={e => setEditor({ ...editor, pairs: editor.pairs.map((p, n) => n === i ? { ...p, right: e.target.value } : p) })}><option value="">请选择</option>{other!.response.binding.columns.map(c => <option key={c} value={c}>{c}</option>)}</select></label></div>)}
                <div className="flex flex-wrap gap-2"><button type="button" className={action} disabled={editor.pairs.length >= 3} onClick={() => setEditor({ ...editor, pairs: [...editor.pairs, { left: "", right: "" }] })}>增加一组列</button>{editor.pairs.length > 1 ? <button type="button" className={action} onClick={() => setEditor({ ...editor, pairs: editor.pairs.slice(0, -1) })}>移除最后一组</button> : null}</div>
                <label className="block min-w-0 space-y-1">这些列的观测单位<select aria-label="这些列的观测单位" className={field} value={editor.meaning} onChange={e => setEditor({ ...editor, meaning: e.target.value as DataDictionaryRelation["meaning"] })}>{meanings.map(([v, label]) => <option key={v} value={v}>{label}</option>)}</select></label>
                <label className="block min-w-0 space-y-1">关系说明（可留空）<textarea aria-label="关系说明（可留空）" rows={2} maxLength={1024} className={field} value={editor.note} onChange={e => setEditor({ ...editor, note: e.target.value })} /></label>
              </> : null}
              <div className="flex flex-wrap gap-2"><button type="button" className={action} disabled={!relationValid} onClick={commitRelation}>加入本次保存</button><button type="button" className={action} onClick={() => setEditor(undefined)}>取消关系编辑</button></div>
            </fieldset>}
            {relations !== undefined ? <p role="status" className="text-warn">关系变更尚未保存。</p> : null}
          </div>
        ) : null}
        {!isStatic ? (
          <DataDictionaryProposals workspaceId={workspaceId} inputName={inputName} active={active && open} binding={loaded.response.binding} revision={loaded.response.dictionary.revision}
            columns={loaded.response.dictionary.columns.map(c => ({ ...c, ...draft[c.name] }))} disabled={stale || saving} onAccept={acceptProposal} onRelation={checkProposalRelation} />
        ) : null}
        <div className={dirty ? "sticky bottom-0 z-10 -mx-2.5 flex flex-wrap items-center gap-2 border-t border-line bg-card/95 px-2.5 py-2 backdrop-blur-sm" : "flex flex-wrap items-center gap-2"}>
          <button type="button" className={dirty ? primaryAction : action} disabled={!dirty || stale || saving || !!editor} onClick={() => void save()}>{saving ? "正在保存…" : "保存说明"}</button>
          {dirty && !stale ? <button type="button" className={action} disabled={saving} onClick={reloadDictionary}>放弃草稿并重新载入</button> : null}
        </div>
      </> : null}
    </div>
  </section>
}
