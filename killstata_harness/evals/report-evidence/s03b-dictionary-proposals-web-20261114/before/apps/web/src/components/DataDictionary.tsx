import { useEffect, useId, useRef, useState } from "react"
import type { DataDictionaryBinding, DataDictionaryRelation, DataDictionaryResponse, DataDictionaryValues } from "../../../../packages/contract/src"
import { api } from "../api"
import { dictionaryRoles, sameDictionaryBinding, validDictionaryResponse, watchDataDictionary } from "../data-dictionary"
import { getCurrentDictionaryResource, isCurrentDictionaryGeneration, isCurrentFilesGeneration, useStore } from "../store"

type Ready = Extract<DataDictionaryResponse, { status: "ready" }>
type Draft = Record<string, Partial<DataDictionaryValues>>
type RelationEditor = { index?: number; otherName: string; pairs: { left: string; right: string }[]; meaning: DataDictionaryRelation["meaning"]; note: string; historical?: DataDictionaryBinding }
const field = "min-w-0 w-full rounded-md border border-line bg-card px-2 py-1.5 text-xs text-ink outline-none focus:border-accent"
const action = "rounded-md border border-line px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
const meanings: [DataDictionaryRelation["meaning"], string][] = [["unknown", "尚不确定"], ["same_observation_unit", "表示同一观测单位"], ["different_observation_unit", "表示不同观测单位"]]
const fields: [Exclude<keyof DataDictionaryValues, "roles">, string][] = [["meaning", "变量含义"], ["unit", "计量单位"], ["observationUnit", "观测单位"], ["timeBasis", "时间口径"]]
const message = (error: unknown) => (error as { code?: string })?.code === "inputs_unconfirmed" ? "请先确认这张表的读取方式。" : "暂时无法读取变量说明，请重试。"

/** 语义是用户声明；不推断单位，不授权数据处理。折叠与画像pending不卸载草稿。 */
export function DataDictionary({ workspaceId, inputName, active }: { workspaceId: string; inputName: string; active: boolean }) {
  const filesGeneration = useStore(s => s.filesGeneration), dictionaryGeneration = useStore(s => s.dictionaryResources[inputName]?.generation ?? 0)
  const inputs = useStore(s => s.files.inputs), id = useId()
  const [open, setOpen] = useState(false), [reload, setReload] = useState(0), [column, setColumn] = useState("")
  const [loaded, setLoaded] = useState<{ response: Ready; files: number; dictionary: number }>()
  const [draft, setDraft] = useState<Draft>({}), [relations, setRelations] = useState<DataDictionaryRelation[]>()
  const [status, setStatus] = useState<"idle" | "pending" | "ready" | "failed">("idle"), [error, setError] = useState<string>(), [saved, setSaved] = useState(false)
  const [conflict, setConflict] = useState(false), [saving, setSaving] = useState(false)
  const [editor, setEditor] = useState<RelationEditor>(), [other, setOther] = useState<{ response: Ready; files: number; generation: number }>(), [otherError, setOtherError] = useState<string>(), [otherReload, setOtherReload] = useState(0)
  const otherName = editor?.otherName ?? "", otherGeneration = useStore(s => s.dictionaryResources[otherName]?.generation ?? 0)
  const serial = useRef(0), saveController = useRef<AbortController | undefined>(undefined)
  const dirty = Object.keys(draft).length > 0 || relations !== undefined || editor !== undefined
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty
  const stale = !!loaded && (loaded.files !== filesGeneration || loaded.dictionary !== dictionaryGeneration || conflict)
  const otherCurrent = !!other && other.files === filesGeneration && other.generation === otherGeneration && other.response.inputName === otherName
  const historicalMismatch = !!editor?.historical && otherCurrent && !sameDictionaryBinding(editor.historical, other!.response.binding)

  useEffect(() => () => { serial.current++; saveController.current?.abort() }, [workspaceId, inputName])
  useEffect(() => {
    if (!active || !open || dirtyRef.current || saving) return
    const request = ++serial.current
    setStatus("pending"); setError(undefined)
    return watchDataDictionary({ workspaceId, inputName,
      isCurrent: () => request === serial.current && isCurrentDictionaryGeneration(workspaceId, inputName, filesGeneration, dictionaryGeneration),
      onResponse(r) {
        if (r.status === "ready" && dirtyRef.current) { setConflict(true); setStatus("ready"); return }
        if (r.status === "ready") { setLoaded({ response: r, files: filesGeneration, dictionary: dictionaryGeneration }); setColumn(c => r.binding.columns.includes(c) ? c : r.binding.columns[0] ?? ""); setStatus("ready"); setConflict(false) }
        else if (r.status === "failed") { setStatus("failed"); setError(r.message) }
      }, onError(e) { setStatus("failed"); setError(message(e)) },
    })
  }, [workspaceId, inputName, active, open, filesGeneration, dictionaryGeneration, reload])
  useEffect(() => {
    if (!active || !open || !otherName) return
    setOther(undefined); setOtherError(undefined)
    return watchDataDictionary({ workspaceId, inputName: otherName,
      isCurrent: () => isCurrentDictionaryGeneration(workspaceId, otherName, filesGeneration, otherGeneration),
      onResponse(r) {
        if (r.status === "ready") {
          setOther({ response: r, files: filesGeneration, generation: otherGeneration })
          setEditor(e => e && e.otherName === otherName ? { ...e, historical: e.historical ?? r.binding, ...(e.historical && !sameDictionaryBinding(e.historical, r.binding) ? { meaning: "unknown" } : {}) } : e)
        } else if (r.status === "failed") setOtherError(r.message)
      }, onError(e) { setOtherError(message(e)) },
    })
  }, [workspaceId, otherName, active, open, filesGeneration, otherGeneration, reload, otherReload])

  const reloadDictionary = () => {
    serial.current++; saveController.current?.abort(); setSaving(false); setDraft({}); setRelations(undefined); setEditor(undefined); setOther(undefined); setLoaded(undefined)
    dirtyRef.current = false; setConflict(false); setSaved(false); setReload(n => n + 1)
  }
  const edit = (key: keyof DataDictionaryValues, value: string | null | DataDictionaryValues["roles"]) => {
    setDraft(d => ({ ...d, [column]: { ...d[column], [key]: value } })); setSaved(false)
  }
  const save = async () => {
    if (!loaded || stale || saving || editor || !dirty) return
    if (Object.values(draft).some(values => Object.values(values).some(v => typeof v === "string" && new TextEncoder().encode(v).length > 1024)) || (relations ?? []).some(r => r.note && new TextEncoder().encode(r.note).length > 1024)) { setError("有说明过长，请缩短后再保存。"); return }
    const request = ++serial.current, controller = new AbortController(), startGeneration = dictionaryGeneration
    saveController.current = controller; setSaving(true); setError(undefined); setSaved(false)
    try {
      const r = await api.saveDataDictionary(workspaceId, inputName, { expectedBinding: loaded.response.binding, expectedRevision: loaded.response.dictionary.revision,
        changes: Object.entries(draft).map(([column, values]) => ({ column, values })), ...(relations !== undefined ? { relations } : {}) }, controller.signal)
      if (request !== serial.current || !isCurrentFilesGeneration(workspaceId, filesGeneration)) return
      const resource = getCurrentDictionaryResource(workspaceId, inputName, filesGeneration)
      if (!validDictionaryResponse(r, workspaceId, inputName) || r.status !== "ready" || !sameDictionaryBinding(loaded.response.binding, r.binding)) throw Error("invalid dictionary response")
      if (!resource || resource.generation !== startGeneration && (resource.revision !== r.dictionary.revision || resource.digest !== r.dictionary.digest)) {
        setConflict(true); setError("说明已被再次更新，草稿已保留。请重新载入后核对。"); return
      }
      setLoaded({ response: r, files: filesGeneration, dictionary: resource.generation }); setDraft({}); setRelations(undefined); setSaved(true); setStatus("ready"); setConflict(false)
    } catch (e) {
      if (request !== serial.current || !isCurrentFilesGeneration(workspaceId, filesGeneration)) return
      if ((e as { status?: number })?.status === 409) { setConflict(true); setError("文件、读法或说明已变化，草稿已保留。请重新载入后核对。") }
      else setError("保存未完成，草稿已保留，请重试。")
    } finally { if (request === serial.current) setSaving(false) }
  }
  const currentRelations = relations ?? loaded?.response.dictionary.relations ?? []
  const beginRelation = (index?: number) => {
    const r = index === undefined ? undefined : currentRelations[index]
    setEditor({ ...(index !== undefined ? { index } : {}), otherName: r?.other.inputName ?? "", pairs: r ? r.columns.map((left, i) => ({ left, right: r.otherColumns[i]! })) : [{ left: "", right: "" }], meaning: r?.meaning ?? "unknown", note: r?.note ?? "", historical: r?.other })
    setOther(undefined); setOtherError(undefined); setOtherReload(n => n + 1); setSaved(false)
  }
  const relationValid = !!editor && otherCurrent && !stale && editor.pairs.every(p => loaded?.response.binding.columns.includes(p.left) && other!.response.binding.columns.includes(p.right)) && new Set(editor.pairs.map(p => p.left)).size === editor.pairs.length && new Set(editor.pairs.map(p => p.right)).size === editor.pairs.length
  const commitRelation = () => {
    if (!editor || !relationValid) return
    const r: DataDictionaryRelation = { other: other!.response.binding, columns: editor.pairs.map(p => p.left), otherColumns: editor.pairs.map(p => p.right), meaning: editor.meaning, note: editor.note.trim() || null }
    setRelations(editor.index === undefined ? [...currentRelations, r] : currentRelations.map((v, i) => i === editor.index ? r : v)); setEditor(undefined)
  }
  const selected = loaded?.response.dictionary.columns.find(c => c.name === column), values = selected ? { ...selected, ...draft[column] } : undefined
  return <section className="mt-3 min-w-0 border-t border-line pt-3" aria-label={`变量说明：${inputName}`}>
    <button type="button" className={`${action} w-full text-left`} aria-expanded={open} aria-controls={id} onClick={() => setOpen(v => !v)}>变量含义与单位{dirty ? " · 有未保存编辑" : ""}</button>
    <div id={id} hidden={!open} className="mt-2 min-w-0 space-y-3 text-xs leading-relaxed text-soft">
      <p>只保存你填写的说明；空白和未勾选保留未知。保存说明后，数据处理仍需另行确认。</p>
      {stale ? <p role="status" className="rounded-md bg-warn-soft p-2 text-warn">文件、读法或说明版本已变化。{dirty ? "未保存编辑已保留，当前不能保存。" : "请重新载入后查看当前说明。"}</p> : null}
      {status === "pending" && !loaded ? <p role="status">正在读取变量说明…</p> : null}
      {error ? <p role="alert" className="break-words text-danger">{error}</p> : null}
      {saved ? <p role="status" className="text-ok">已保存你编辑的说明；其余字段仍按原记录保留。</p> : null}
      {(stale || status === "failed") ? <button type="button" className={action} onClick={reloadDictionary}>{dirty ? "放弃草稿并重新载入" : "重新载入"}</button> : null}
      {loaded && values ? <>
        <p className="text-mute">说明版本 {loaded.response.dictionary.revision} · {loaded.response.dictionary.source === "user" ? "已有用户填写的字段，未填写项仍未知" : "尚无用户说明，所有语义仍未知"}</p>
        <label className="block min-w-0 space-y-1">选择变量<select aria-label="选择变量" className={field} value={column} onChange={e => setColumn(e.target.value)}>{loaded.response.binding.columns.map(name => <option key={name} value={name}>{name}</option>)}</select></label>
        <fieldset disabled={stale || saving} className="min-w-0 space-y-3 disabled:opacity-70">
          {fields.map(([key, label]) => <label key={key} className="block min-w-0 space-y-1">{label}<textarea aria-label={label} rows={key === "meaning" ? 2 : 1} maxLength={1024} className={`${field} resize-y`} placeholder="未知（可留空）" value={values[key] ?? ""} onChange={e => edit(key, e.target.value.trim() ? e.target.value : null)} /></label>)}
          <fieldset className="space-y-1.5"><legend>研究角色（可多选，未勾选为未知）</legend><div className="flex flex-wrap gap-x-3 gap-y-2">{dictionaryRoles.map(([role, label]) => <label key={role} className="flex items-center gap-1.5"><input type="checkbox" checked={values.roles.includes(role)} onChange={e => edit("roles", e.target.checked ? [...values.roles, role] : values.roles.filter(v => v !== role))} />{label}</label>)}</div></fieldset>
        </fieldset>
        <div className="min-w-0 space-y-2 rounded-md border border-line p-2">
          <p className="font-medium text-ink">跨表观测单位</p><p>同名列不代表同一实体。这里只记录含义，不合并数据。</p>
          {currentRelations.map((r, i) => <div key={i} className="space-y-1 rounded-md bg-sunk p-2">
            <p className="break-all">{r.columns.join(" + ")} → {r.other.inputName}：{r.otherColumns.join(" + ")}</p>
            <p>{meanings.find(([v]) => v === r.meaning)?.[1]}</p>{r.note ? <p className="break-words">{r.note}</p> : null}
            <p className="break-all text-mute">记录时的文件版本 {r.other.inputSHA256.slice(0, 12)}、读法 {r.other.readSpecHash.slice(0, 12)}；需核对另一表当前版本。</p>
            <div className="flex flex-wrap gap-2"><button type="button" disabled={stale || saving} className={action} onClick={() => beginRelation(i)}>重新核对关系 {i + 1}</button><button type="button" disabled={stale || saving} className={action} onClick={() => { setRelations(currentRelations.filter((_, n) => n !== i)); setSaved(false) }}>移除关系 {i + 1}</button></div>
          </div>)}
          {!editor ? <button type="button" disabled={stale || saving || currentRelations.length >= 12} className={action} onClick={() => beginRelation()}>添加关系</button> : <fieldset disabled={stale || saving} className="min-w-0 space-y-2">
            <legend className="font-medium">{editor.index === undefined ? "添加关系" : "重新核对关系"}</legend>
            <label className="block min-w-0 space-y-1">另一张表<select aria-label="另一张表" className={field} value={otherName} onChange={e => { setOther(undefined); setEditor({ pairs: [{ left: "", right: "" }], otherName: e.target.value, meaning: "unknown", note: "", index: editor.index }) }}><option value="">请选择</option>{inputs.filter(f => f.path !== inputName && /\.(csv|tsv|xls[xm]?)$/i.test(f.path)).map(f => <option key={f.path} value={f.path}>{f.path}</option>)}</select></label>
            {otherName && !otherCurrent ? <p role="status">{otherError ?? "正在读取另一表的当前列与版本…"}</p> : null}
            {historicalMismatch ? <p role="status" className="text-warn">另一表版本已变化，旧关系含义未自动沿用。请重新核对列和观测单位。</p> : null}
            {otherCurrent ? <>
              {editor.pairs.map((pair, i) => <div key={i} className="grid min-w-0 grid-cols-2 gap-2"><label className="min-w-0 space-y-1">本表列 {i + 1}<select aria-label={`本表列 ${i + 1}`} className={field} value={pair.left} onChange={e => setEditor({ ...editor, pairs: editor.pairs.map((p, n) => n === i ? { ...p, left: e.target.value } : p) })}><option value="">请选择</option>{loaded.response.binding.columns.map(c => <option key={c} value={c}>{c}</option>)}</select></label><label className="min-w-0 space-y-1">另一表列 {i + 1}<select aria-label={`另一表列 ${i + 1}`} className={field} value={pair.right} onChange={e => setEditor({ ...editor, pairs: editor.pairs.map((p, n) => n === i ? { ...p, right: e.target.value } : p) })}><option value="">请选择</option>{other!.response.binding.columns.map(c => <option key={c} value={c}>{c}</option>)}</select></label></div>)}
              <div className="flex flex-wrap gap-2"><button type="button" className={action} disabled={editor.pairs.length >= 3} onClick={() => setEditor({ ...editor, pairs: [...editor.pairs, { left: "", right: "" }] })}>增加一组列</button>{editor.pairs.length > 1 ? <button type="button" className={action} onClick={() => setEditor({ ...editor, pairs: editor.pairs.slice(0, -1) })}>移除最后一组</button> : null}</div>
              <label className="block min-w-0 space-y-1">这些列的观测单位<select aria-label="这些列的观测单位" className={field} value={editor.meaning} onChange={e => setEditor({ ...editor, meaning: e.target.value as DataDictionaryRelation["meaning"] })}>{meanings.map(([v, label]) => <option key={v} value={v}>{label}</option>)}</select></label>
              <label className="block min-w-0 space-y-1">关系说明（可留空）<textarea aria-label="关系说明（可留空）" rows={2} maxLength={1024} className={field} value={editor.note} onChange={e => setEditor({ ...editor, note: e.target.value })} /></label>
            </> : null}
            <div className="flex flex-wrap gap-2"><button type="button" className={action} disabled={!relationValid} onClick={commitRelation}>加入本次保存</button><button type="button" className={action} onClick={() => setEditor(undefined)}>取消关系编辑</button></div>
          </fieldset>}
          {relations !== undefined ? <p role="status" className="text-warn">关系变更尚未保存。未重新核对的历史关系可能需要先核对版本。</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2"><button type="button" className={action} disabled={!dirty || stale || saving || !!editor} onClick={() => void save()}>{saving ? "正在保存…" : "保存说明"}</button>{dirty && !stale ? <button type="button" className={action} disabled={saving} onClick={reloadDictionary}>放弃草稿并重新载入</button> : null}</div>
      </> : null}
    </div>
  </section>
}
