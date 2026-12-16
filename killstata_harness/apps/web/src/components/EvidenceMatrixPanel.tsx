import { ArrowDown, ArrowUp, Download, LoaderCircle, Plus, Save, Table2, Trash2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  EVIDENCE_MATRIX_SECTION_KEYS,
  type Delivery,
  type EvidenceMatrix,
  type EvidenceMatrixEntryInput,
  type EvidenceMatrixReportRecord,
  type EvidenceMatrixSectionKey,
  type ReportPreset,
  type ReportRole,
} from "../../../../packages/contract/src"
import { api, isDemoReadOnly, isRevisionConflictError } from "../api"
import { tidyPaths } from "../hygiene"
import { getPrefs } from "../prefs"
import { CredibilityBadge, DeliveryProvenanceBadge } from "./Items"
import { Table1Panel } from "./Table1Panel"

const SECTION_TITLES: Record<EvidenceMatrixSectionKey, string> = {
  baseline: "基准回归",
  mechanism: "机制检验",
  heterogeneity: "异质性分析",
  robustness: "稳健性检验",
  placebo: "安慰剂检验",
  endogeneity: "内生性处理",
}

const ROLE_OPTIONS: { value: ReportRole; label: string }[] = [
  { value: "main", label: "主结果" },
  { value: "robustness", label: "稳健性" },
  { value: "exploratory", label: "探索性" },
]

const PRESET_OPTIONS: { value: ReportPreset; label: string }[] = [
  { value: "default", label: "默认排版" },
  { value: "ej_zh", label: "《经济研究》" },
  { value: "glsj_zh", label: "《管理世界》" },
  { value: "aer", label: "AER" },
  { value: "qje", label: "QJE" },
  { value: "jpe", label: "JPE" },
]

type DraftSection = {
  key: EvidenceMatrixSectionKey
  title: string
  entries: EvidenceMatrixEntryInput[]
}

export function EvidenceMatrixPanel({
  workspaceId,
  deliveries,
}: {
  workspaceId: string
  deliveries: Delivery[]
}) {
  const demo = isDemoReadOnly()
  const [matrix, setMatrix] = useState<EvidenceMatrix>()
  const [title, setTitle] = useState("论文回归总表")
  const [sections, setSections] = useState<DraftSection[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState<string>()
  const [conflict, setConflict] = useState(false)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [notice, setNotice] = useState<string>()
  const [exported, setExported] = useState<EvidenceMatrixReportRecord>()

  // 导出排版预设（默认继承全局期刊排版偏好，单次导出仍可覆盖）
  const [preset, setPreset] = useState<ReportPreset>(() => getPrefs().journal.preset)
  const [uncertainty, setUncertainty] = useState<"se" | "t" | "ci">(() => getPrefs().journal.uncertainty)
  const [precision, setPrecision] = useState(() => getPrefs().journal.precision)
  const [stars, setStars] = useState(() => getPrefs().journal.stars)

  // 新增条目表单
  const [addSectionKey, setAddSectionKey] = useState<EvidenceMatrixSectionKey>("baseline")
  const [addModelKey, setAddModelKey] = useState("")
  const [addLabel, setAddLabel] = useState("")
  const [addRole, setAddRole] = useState<ReportRole>("main")

  const candidateModels = useMemo(() => {
    const out: { key: string; deliveryId: string; deliveryTitle: string; modelPath: string; defaultLabel: string }[] = []
    for (const d of deliveries) {
      for (const f of d.files) {
        if (f.role !== "result" || !f.path.toLowerCase().endsWith(".json")) continue
        if (/^(?:sample_flow|data_checks|derivation)\.json$/i.test(f.path.split("/").pop() ?? "")) continue
        out.push({
          key: `${d.id}::${f.path}`,
          deliveryId: d.id,
          deliveryTitle: d.title,
          modelPath: f.path,
          defaultLabel: `${d.title} (${f.path.split("/").pop()!.replace(/\.json$/i, "")})`,
        })
      }
    }
    return out
  }, [deliveries])

  const wsRef = useRef(workspaceId)
  wsRef.current = workspaceId
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!candidateModels.some((c) => c.key === addModelKey)) {
      const next = candidateModels[0]?.key ?? ""
      if (addModelKey !== next) setAddModelKey(next)
    }
  }, [candidateModels, addModelKey])

  useEffect(() => {
    setMatrix(undefined)
    setTitle("论文回归总表")
    setSections([])
    setError(undefined)
    setConflict(false)
    setNotice(undefined)
    setExported(undefined)
    setSaving(false)
    setExporting(false)
    if (demo) {
      setLoading(false)
      return
    }
    const targetWs = workspaceId
    const ctrl = new AbortController()
    setLoading(true)
    void (async () => {
      try {
        const m = await api.evidenceMatrix(targetWs, ctrl.signal)
        if (ctrl.signal.aborted || !mountedRef.current || wsRef.current !== targetWs) return
        setMatrix(m)
        setTitle(m.title || "论文回归总表")
        setSections(
          m.sections.map((sec) => ({
            key: sec.key,
            title: sec.title,
            entries: sec.entries.map((e) => ({
              deliveryId: e.deliveryId,
              modelPath: e.modelPath,
              label: e.label,
              role: e.role,
            })),
          })),
        )
      } catch (e) {
        if (!ctrl.signal.aborted && mountedRef.current && wsRef.current === targetWs && (e as Error)?.name !== "AbortError") {
          setError(tidyPaths(String((e as Error)?.message ?? e)))
        }
      } finally {
        if (!ctrl.signal.aborted && mountedRef.current && wsRef.current === targetWs) setLoading(false)
      }
    })()
    return () => ctrl.abort()
  }, [workspaceId, demo, reloadSeq])

  if (demo) {
    return <p className="px-1 py-2 text-xs text-mute">演示模式仅供查看。</p>
  }

  const addEntry = () => {
    const picked = candidateModels.find((c) => c.key === addModelKey)
    if (!picked) return
    const label = addLabel.trim() || picked.defaultLabel
    setSections((prev) => {
      const idx = prev.findIndex((s) => s.key === addSectionKey)
      const entry: EvidenceMatrixEntryInput = {
        deliveryId: picked.deliveryId,
        modelPath: picked.modelPath,
        label,
        role: addRole,
      }
      if (idx >= 0) {
        return prev.map((s, i) => (i === idx ? { ...s, entries: [...s.entries, entry] } : s))
      }
      return [...prev, { key: addSectionKey, title: SECTION_TITLES[addSectionKey], entries: [entry] }]
    })
    setAddLabel("")
    setNotice(undefined)
  }

  const moveEntry = (secIdx: number, entryIdx: number, delta: number) => {
    setSections((prev) =>
      prev.map((s, i) => {
        if (i !== secIdx) return s
        const target = entryIdx + delta
        if (target < 0 || target >= s.entries.length) return s
        const next = [...s.entries]
        const cur = next[entryIdx]!
        next[entryIdx] = next[target]!
        next[target] = cur
        return { ...s, entries: next }
      }),
    )
  }

  const removeEntry = (secIdx: number, entryIdx: number) => {
    setSections((prev) =>
      prev
        .map((s, i) => (i === secIdx ? { ...s, entries: s.entries.filter((_, j) => j !== entryIdx) } : s))
        .filter((s) => s.entries.length > 0),
    )
  }

  const save = async () => {
    if (!title.trim() || !sections.length) {
      setError("请填写总表标题并至少保留 1 个含模型条目的板块。")
      return
    }
    const targetWs = workspaceId
    setSaving(true)
    setError(undefined)
    setConflict(false)
    setNotice(undefined)
    try {
      const saved = await api.saveEvidenceMatrix(targetWs, {
        title: title.trim(),
        sections,
        ...(matrix?.revision !== undefined ? { expectedRevision: matrix.revision } : {}),
      })
      if (!mountedRef.current || wsRef.current !== targetWs) return
      setMatrix(saved)
      setNotice("表格编排已保存。")
    } catch (e) {
      if (mountedRef.current && wsRef.current === targetWs) {
        if (isRevisionConflictError(e)) setConflict(true)
        else setError(tidyPaths(String((e as Error)?.message ?? e)))
      }
    } finally {
      if (mountedRef.current && wsRef.current === targetWs) setSaving(false)
    }
  }

  const exportMatrix = async () => {
    const targetWs = workspaceId
    setExporting(true)
    setError(undefined)
    setConflict(false)
    try {
      if (sections.length > 0 && (!matrix?.sections.length || JSON.stringify(sections) !== JSON.stringify(matrix.sections.map((s) => ({ key: s.key, title: s.title, entries: s.entries.map((e) => ({ deliveryId: e.deliveryId, modelPath: e.modelPath, label: e.label, role: e.role })) }))))) {
        const saved = await api.saveEvidenceMatrix(targetWs, {
          title: title.trim() || "论文回归总表",
          sections,
          ...(matrix?.revision !== undefined ? { expectedRevision: matrix.revision } : {}),
        })
        if (!mountedRef.current || wsRef.current !== targetWs) return
        setMatrix(saved)
      }
      const rec = await api.exportEvidenceMatrix(targetWs, {
        title: title.trim() || "论文回归总表",
        precision,
        uncertainty,
        stars,
        preset,
      })
      if (!mountedRef.current || wsRef.current !== targetWs) return
      setExported(rec)
      setNotice("论文三线表已导出。")
    } catch (e) {
      if (mountedRef.current && wsRef.current === targetWs) {
        if (isRevisionConflictError(e)) setConflict(true)
        else setError(tidyPaths(String((e as Error)?.message ?? e)))
      }
    } finally {
      if (mountedRef.current && wsRef.current === targetWs) setExporting(false)
    }
  }

  const isEmptyState = !loading && candidateModels.length === 0 && sections.length === 0

  return (
    <div className="space-y-3 text-xs" aria-label="论文三线表">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Table2 size={14} className="text-accent" aria-hidden />
          <h3 className="text-[13.5px] font-semibold text-ink">论文三线表</h3>
        </div>
        {!isEmptyState ? (
          <button
            type="button"
            disabled={saving || loading || !sections.length}
            onClick={() => void save()}
            className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2.5 py-1 font-medium text-ink hover:bg-hover disabled:opacity-50"
          >
            {saving ? <LoaderCircle size={12} className="spin" aria-hidden /> : <Save size={12} aria-hidden />}
            <span>{saving ? "保存中…" : "保存编排"}</span>
          </button>
        ) : null}
      </div>

      {loading ? <p role="status" className="text-mute">正在读取表格编排…</p> : null}
      {conflict ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warn-soft px-2.5 py-2 text-warn">
          <span>内容已在其他窗口更新，请刷新后重试</span>
          <button
            type="button"
            onClick={() => { setConflict(false); setError(undefined); setReloadSeq((n) => n + 1) }}
            className="shrink-0 rounded-md border border-warn/40 bg-card px-2 py-0.5 font-medium text-ink hover:bg-hover"
          >
            刷新
          </button>
        </div>
      ) : null}
      {error ? <p role="alert" className="rounded-lg bg-danger-soft px-2.5 py-2 text-danger">{error}</p> : null}
      {notice ? <p role="status" className="rounded-lg bg-ok-soft px-2.5 py-2 text-ok">{notice}</p> : null}
      <Table1Panel workspaceId={workspaceId} preset={preset} decimals={precision} refreshKey={deliveries.length + reloadSeq * 1000} />

      {isEmptyState ? (
        <p className="rounded-xl border border-line bg-card px-3.5 py-3 leading-relaxed text-mute">
          完成至少一次正式估计交付后，可在此将多个模型汇总排成论文三线表。
        </p>
      ) : (
        <>
          <label className="block space-y-1">
            <span className="text-soft">总表标题</span>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={500}
              className="w-full rounded-lg border border-line bg-card px-2.5 py-1.5 text-xs text-ink outline-none focus:border-accent"
            />
          </label>

      {sections.length > 0 ? (
        <div className="space-y-2.5">
          {sections.map((sec, sIdx) => {
            const hydratedSec = matrix?.sections.find((m) => m.key === sec.key)
            return (
              <section key={sec.key} className="space-y-2 rounded-xl border border-line bg-card p-3 shadow-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded-full border border-accent/30 bg-accent-soft px-2 py-px text-[11px] font-medium text-accent">
                      {SECTION_TITLES[sec.key] ?? sec.key}
                    </span>
                    <input
                      aria-label={`板块标题：${sec.key}`}
                      value={sec.title}
                      onChange={(e) =>
                        setSections((prev) => prev.map((x, i) => (i === sIdx ? { ...x, title: e.target.value } : x)))
                      }
                      className="min-w-28 rounded border border-line bg-sunk px-2 py-0.5 font-medium text-ink outline-none focus:border-accent"
                    />
                  </div>
                  <span className="num text-[11px] text-mute">{sec.entries.length} 个模型</span>
                </div>

                <ul className="space-y-1.5">
                  {sec.entries.map((entry, eIdx) => {
                    const hydratedEntry = hydratedSec?.entries.find(
                      (he) => he.deliveryId === entry.deliveryId && he.modelPath === entry.modelPath && he.label === entry.label,
                    )
                    const delivery = deliveries.find((d) => d.id === entry.deliveryId)
                    return (
                      <li key={`${entry.deliveryId}:${entry.modelPath}:${eIdx}`} className="space-y-1.5 rounded-lg border border-line bg-sunk/60 p-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <input
                            aria-label={`列标题：${entry.label}`}
                            value={entry.label}
                            onChange={(e) =>
                              setSections((prev) =>
                                prev.map((x, i) =>
                                  i === sIdx
                                    ? {
                                        ...x,
                                        entries: x.entries.map((en, j) => (j === eIdx ? { ...en, label: e.target.value } : en)),
                                      }
                                    : x,
                                ),
                              )
                            }
                            className="min-w-0 flex-1 rounded border border-line bg-card px-2 py-1 font-medium text-ink outline-none focus:border-accent"
                          />
                          <select
                            aria-label={`模型角色：${entry.label}`}
                            value={entry.role}
                            onChange={(e) =>
                              setSections((prev) =>
                                prev.map((x, i) =>
                                  i === sIdx
                                    ? {
                                        ...x,
                                        entries: x.entries.map((en, j) => (j === eIdx ? { ...en, role: e.target.value as ReportRole } : en)),
                                      }
                                    : x,
                                ),
                              )
                            }
                            className="rounded border border-line bg-card px-1.5 py-1 text-ink"
                          >
                            {ROLE_OPTIONS.map((r) => (
                              <option key={r.value} value={r.value}>{r.label}</option>
                            ))}
                          </select>
                          <button type="button" aria-label="上移" disabled={eIdx === 0} onClick={() => moveEntry(sIdx, eIdx, -1)} className="rounded p-1 text-soft hover:bg-hover disabled:opacity-40"><ArrowUp size={12} /></button>
                          <button type="button" aria-label="下移" disabled={eIdx === sec.entries.length - 1} onClick={() => moveEntry(sIdx, eIdx, 1)} className="rounded p-1 text-soft hover:bg-hover disabled:opacity-40"><ArrowDown size={12} /></button>
                          <button type="button" aria-label="移除条目" onClick={() => removeEntry(sIdx, eIdx)} className="rounded p-1 text-danger hover:bg-danger-soft"><Trash2 size={12} /></button>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-mute">
                          <span className="truncate font-mono">{tidyPaths(entry.modelPath)}</span>
                          {delivery ? <DeliveryProvenanceBadge delivery={delivery} /> : null}
                          {hydratedEntry ? <CredibilityBadge delivery={hydratedEntry} /> : delivery ? <CredibilityBadge delivery={delivery} /> : null}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </section>
            )
          })}
        </div>
      ) : !loading ? (
        <p className="rounded-lg border border-line bg-card px-3 py-2 text-mute">从下方选择已交付模型，按板块排成论文三线表。</p>
      ) : null}

      {candidateModels.length > 0 ? (
        <section aria-label="添加模型列" className="space-y-2 rounded-xl border border-line bg-card p-3">
          <p className="font-medium text-ink">添加模型列</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-soft">所属板块</span>
              <select
                aria-label="所属板块"
                value={addSectionKey}
                onChange={(e) => setAddSectionKey(e.target.value as EvidenceMatrixSectionKey)}
                className="w-full rounded border border-line bg-sunk px-2 py-1 text-ink"
              >
                {EVIDENCE_MATRIX_SECTION_KEYS.map((k) => (
                  <option key={k} value={k}>{SECTION_TITLES[k]}</option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-soft">模型角色</span>
              <select
                aria-label="新条目角色"
                value={addRole}
                onChange={(e) => setAddRole(e.target.value as ReportRole)}
                className="w-full rounded border border-line bg-sunk px-2 py-1 text-ink"
              >
                {ROLE_OPTIONS.map((r) => (
                  <option key={r.value} value={r.value}>{r.label}</option>
                ))}
              </select>
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-soft">已交付模型</span>
            <select
              aria-label="选择已交付模型"
              value={addModelKey}
              onChange={(e) => setAddModelKey(e.target.value)}
              className="w-full rounded border border-line bg-sunk px-2 py-1 text-ink"
            >
              {candidateModels.map((c) => (
                <option key={c.key} value={c.key}>{c.defaultLabel}</option>
              ))}
            </select>
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              aria-label="列表头名称"
              placeholder="列表头名称（如：(1) 基准 DID）"
              value={addLabel}
              onChange={(e) => setAddLabel(e.target.value)}
              className="min-w-0 flex-1 rounded border border-line bg-sunk px-2 py-1 text-ink outline-none focus:border-accent"
            />
            <button
              type="button"
              onClick={addEntry}
              disabled={!addModelKey}
              className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2.5 py-1 font-medium text-ink hover:bg-hover disabled:opacity-50"
            >
              <Plus size={12} aria-hidden />
              <span>加入表格</span>
            </button>
          </div>
        </section>
      ) : null}

      <section aria-label="期刊格式与导出" className="space-y-2 rounded-xl border border-line bg-card p-3">
        <p className="font-medium text-ink">期刊格式与导出</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1">
            <span className="text-soft">期刊格式预设</span>
            <select
              aria-label="期刊格式预设"
              value={preset}
              onChange={(e) => {
                const next = e.target.value as ReportPreset
                setPreset(next)
                if (next === "ej_zh" || next === "glsj_zh") setUncertainty("t")
                else if (next === "aer" || next === "qje" || next === "jpe") setUncertainty("se")
              }}
              className="w-full rounded border border-line bg-sunk px-2 py-1 text-ink"
            >
              {PRESET_OPTIONS.map((p) => (
                <option key={p.value} value={p.value}>{p.label}</option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-soft">括号统计量</span>
            <select
              aria-label="括号统计量"
              value={uncertainty}
              onChange={(e) => setUncertainty(e.target.value as "se" | "t" | "ci")}
              className="w-full rounded border border-line bg-sunk px-2 py-1 text-ink"
            >
              <option value="se">标准误</option>
              <option value="t">t 值</option>
              <option value="ci">置信区间</option>
            </select>
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex items-center gap-1.5 text-soft">
            <input type="checkbox" checked={stars} onChange={(e) => setStars(e.target.checked)} />
            <span>显著性星号</span>
          </label>
          <label className="flex items-center gap-1.5 text-soft">
            <span>小数位</span>
            <input
              type="number"
              min={0}
              max={12}
              value={precision}
              onChange={(e) => setPrecision(Math.max(0, Math.min(12, Math.round(Number(e.target.value) || 0))))}
              className="w-14 rounded border border-line bg-sunk px-2 py-0.5 text-ink"
            />
          </label>
        </div>
        <button
          type="button"
          disabled={exporting || !sections.length}
          onClick={() => void exportMatrix()}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 font-medium text-accent-ink hover:opacity-90 disabled:opacity-50"
        >
          {exporting ? <LoaderCircle size={13} className="spin" aria-hidden /> : <Download size={13} aria-hidden />}
          <span>{exporting ? "正在导出…" : "导出论文三线表"}</span>
        </button>
        {exported ? (
          <div className="space-y-1.5 rounded-lg border border-line bg-sunk p-2">
            <p className="font-medium text-ok">导出完成（{exported.models.length} 个模型）</p>
            <div className="flex flex-wrap gap-1.5">
              {exported.files
                .filter((f) => ["table.docx", "table.xlsx", "table.tex", "table.md", "table.csv"].includes(f.path))
                .map((f) => (
                  <a
                    key={f.path}
                    href={api.reportFileUrl(workspaceId, exported.id, f.path)}
                    download
                    className="inline-flex items-center gap-1 rounded border border-line bg-card px-2 py-1 text-ink hover:bg-hover"
                  >
                    <Download size={11} aria-hidden />
                    <span>{f.path}</span>
                  </a>
                ))}
              <a
                href={api.reportBundleUrl(workspaceId, exported.id)}
                download
                className="inline-flex items-center gap-1 rounded border border-accent/40 bg-accent-soft px-2 py-1 font-medium text-accent hover:opacity-90"
              >
                <Download size={11} aria-hidden />
                <span>下载全部打包 (.zip)</span>
              </a>
            </div>
          </div>
        ) : null}
      </section>
        </>
      )}
    </div>
  )
}
