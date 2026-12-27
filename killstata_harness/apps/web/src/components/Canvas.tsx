import { AtSign, ChevronDown, ChevronRight, CircleHelp, Download, Eye, FileSpreadsheet, FileText, Folder, FolderOpen, Image as ImageIcon, Maximize2, Minimize2, PackageOpen, ShieldAlert, Table2, UserCheck, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { Delivery, FileEntry, LedgerDecision } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { tidyPaths } from "../hygiene"
import { tr, useLang } from "../prefs"
import { closeDrawer, insertFileMention, setCanvasTab, setDraft, setMatrixOpen, setPreview, stageSourceFile, useStore, type CanvasTab, type PreviewTarget } from "../store"
import { DynamicHarnessCard } from "./DynamicHarnessCard"
import { LazyBoundary, retryableLazy } from "./ErrorBoundary"
import { CredibilityBadge, CrossCheckBadge, deliveryReproBadge, L3MonteCarloControl, REPRO } from "./Items"
import { previewKind } from "./preview-kind"
import { ReferenceAnchorsPanel } from "./ReferenceAnchorsPanel"
import { ResultsCompare } from "./Results"
import { DataProfileCard } from "./DataProfile"
import { ReportExport } from "./ReportExport"
import { canDownloadReproductionBundle, ReproductionDownload } from "./ReproductionDownload"
import { DataQualityGateAlert, visiblePendingValidators, WorkflowAuditCard } from "./WorkflowHealth"
import { DataStudioTools, DeliveryDiffTrigger, DeliveryStudioExtras } from "./CanvasStudioControls"
import { DetachCanvasButton, FileActionIcons } from "./CanvasDesktopActions"

const EvidenceMatrixPanel = retryableLazy(() => import("./EvidenceMatrixPanel").then((m) => ({ default: m.EvidenceMatrixPanel })))
const Preview = retryableLazy(() => import("./Preview").then((m) => ({ default: m.Preview })))

/** 区分内部协议/机器记录文件与面向研究者的输出产物，用于「产物」页签分层展示。 */
export function isInternalProtocolFile(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\/+/, "")
  if (!normalized) return false
  const segments = normalized.split("/").filter(Boolean)
  if (segments.length === 0) return false
  if (segments[0] === "managed" || segments[0] === "ledger") return true
  if (segments.some((seg) => seg.startsWith("."))) return true
  const base = segments[segments.length - 1]!
  const lower = base.toLowerCase()
  if (lower === "sample_flow.json" || lower === "data_checks.json") return true
  if (/^validation_.*\.json$/i.test(base) || /\.meta\.json$/i.test(base)) return true
  return false
}

export type FileTreeFolderNode = {
  kind: "folder"
  name: string
  path: string
  children: FileTreeNode[]
  fileCount: number
}
export type FileTreeFileNode = {
  kind: "file"
  name: string
  path: string
  file: FileEntry
}
export type FileTreeNode = FileTreeFolderNode | FileTreeFileNode

/** 将工作目录相对路径列表组装为按文件夹分组、文件夹优先的可折叠目录树。 */
export function buildFileTree(files: readonly FileEntry[]): FileTreeNode[] {
  type MutableFolder = {
    name: string
    path: string
    folders: Map<string, MutableFolder>
    files: FileTreeFileNode[]
  }
  const root: MutableFolder = { name: "", path: "", folders: new Map(), files: [] }
  for (const file of files) {
    const normalized = file.path.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+/g, "/")
    if (!normalized) continue
    const segments = normalized.split("/").filter(Boolean)
    if (segments.length === 0) continue
    let current = root
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!
      const nextPath = current.path ? `${current.path}/${seg}` : seg
      let child = current.folders.get(seg)
      if (!child) {
        child = { name: seg, path: nextPath, folders: new Map(), files: [] }
        current.folders.set(seg, child)
      }
      current = child
    }
    const fileName = segments[segments.length - 1]!
    current.files.push({ kind: "file", name: fileName, path: file.path, file })
  }

  const finalize = (folder: MutableFolder): { nodes: FileTreeNode[]; count: number } => {
    const folderNodes: FileTreeFolderNode[] = []
    let count = folder.files.length
    const sortedFolders = [...folder.folders.values()].sort((a, b) => a.name.localeCompare(b.name))
    for (const sub of sortedFolders) {
      const built = finalize(sub)
      count += built.count
      folderNodes.push({
        kind: "folder",
        name: sub.name,
        path: sub.path,
        children: built.nodes,
        fileCount: built.count,
      })
    }
    const sortedFiles = [...folder.files].sort((a, b) => a.name.localeCompare(b.name))
    return { nodes: [...folderNodes, ...sortedFiles], count }
  }

  return finalize(root).nodes
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`)

function formatShortTime(ts?: number): string | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return null
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function Row({ path, bytes, modifiedAt, onOpen, href, extra }: { path: string; bytes: number; modifiedAt?: number; onOpen?: () => void; href?: string; extra?: React.ReactNode }) {
  const canPreview = !!onOpen && previewKind(path) !== null
  const Icon = previewKind(path) === "image" ? ImageIcon : /\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq)$/i.test(path) ? FileSpreadsheet : FileText
  const mtime = formatShortTime(modifiedAt)
  return (
    <div className="group flex items-center gap-1 rounded-md px-2 py-1.5 text-[13px] hover:bg-hover">
      <button onClick={onOpen} disabled={!canPreview} title={canPreview ? "预览" : onOpen ? "这种格式暂不支持预览" : undefined} className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default">
        <Icon size={14} className="shrink-0 text-mute" />
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" title={path}>{path}</span>
        {mtime ? <span className="num shrink-0 text-[11px] text-mute">{mtime}</span> : null}
        <span className="num shrink-0 text-xs text-mute">{size(bytes)}</span>
        <Eye size={13} aria-hidden className={`shrink-0 text-soft transition-opacity ${canPreview ? "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100" : "invisible"}`} />
      </button>
      {extra}
      {href ? <a href={href} download aria-label={`下载 ${path}`} className="shrink-0 rounded p-1 text-mute hover:text-ink"><Download size={13} /></a> : null}
    </div>
  )
}

const KIND_LABEL: Record<LedgerDecision["kind"], string> = { sample_filter: "样本筛选", variable_construction: "变量构造", missing_handling: "缺失处理", outliers: "极端值", treatment_definition: "处理定义", main_spec: "主规格", inference: "推断方式", estimation: "估计样本", other: "其他" }
const BY_LABEL: Record<LedgerDecision["decidedBy"], string> = { user: "你确认", convention: "研究约定", model_default: "模型默认" }

/** 一条研究决定：谁做的决定一眼可见；模型默认做出的决定用警示色，不让它混在“你确认”的里面。 */
function LedgerRow({ d }: { d: LedgerDecision }) {
  const model = d.decidedBy === "model_default"
  return (
    <li className={`rounded-lg border px-3 py-2 text-[13px] leading-relaxed ${model ? "border-warn/50 bg-warn-soft/40" : "border-line bg-card"}`}>
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="rounded bg-hover px-1.5 py-px font-medium text-soft">{KIND_LABEL[d.kind]}</span>
        <span className={`inline-flex items-center gap-1 rounded px-1.5 py-px font-medium ${model ? "bg-warn-soft text-warn" : "bg-ok-soft text-ok"}`}>{model ? <ShieldAlert size={11} /> : <UserCheck size={11} />}{BY_LABEL[d.decidedBy]}</span>
        {d.spec?.estimand ? <span className="rounded-full border border-accent/30 bg-accent-soft px-2 py-px font-mono text-[10.5px] font-medium text-accent">目标估计量：{tidyPaths(d.spec.estimand)}</span> : null}
        {d.claimed && !d.claimed.verified ? <span className="text-mute">模型称用户说过，但对不上原话</span> : null}
      </div>
      <p className="mt-1 font-medium break-words">{tidyPaths(d.content)}</p>
      <p className="break-words text-mute">依据：{tidyPaths(d.basis)}{d.impact ? ` · 影响：${tidyPaths(d.impact)}` : ""}</p>
    </li>
  )
}

function deliveryAlerts(d: Delivery): string[] {
  const out: string[] = []
  if (["mismatch", "failed", "not_comparable"].includes(d.reproduction.status)) {
    out.push(tidyPaths(d.reproduction.reason || `复现状态：${REPRO[d.reproduction.status].label}`))
  }
  const l = d.ledger?.estimation ? d.ledger : undefined
  if (!l) return out
  const model = l.decisions.filter((x) => x.decidedBy === "model_default" && x.kind !== "main_spec")
  if (model.length) out.push(`模型默认做出了 ${model.length} 项研究决定`)
  const unverifiedClaimed = l.decisions.filter((x) => x.claimed && !x.claimed.verified)
  if (unverifiedClaimed.length) out.push(`模型引用了 ${unverifiedClaimed.length} 项无法核对的用户原话`)
  if (l.search?.unreported.length) out.push(`另有 ${l.search.unreported.length} 个已保存规格未纳入本次交付`)
  if (l.method?.implementation === "handwritten") out.push("包含手写估计量，请核对验证与复算结果")
  const missingDiag = l.method?.diagnostics.filter((x) => x.required && !x.present) ?? []
  if (missingDiag.length) out.push(`缺少必做诊断：${missingDiag.map((x) => x.name).join("、")}`)
  const unRecomputed = l.method?.diagnostics.filter((x) => x.required && x.present && !x.recomputed) ?? []
  if (unRecomputed.length) out.push(`必做诊断未获重跑确认：${unRecomputed.map((x) => x.name).join("、")}`)
  for (const v of l.dataChecks?.variables ?? []) {
    if ((v.magnitudeSpread ?? 0) >= 4 || v.belowMin || v.aboveMax || v.notAllowed) {
      out.push(`变量 ${v.column} 存在量级或取值异常`)
    }
  }
  for (const c of l.checks) if (c.name === "merge_evidence" && !c.ok) out.push(tidyPaths(c.note))
  return out
}

export function DeliveryPanelCard({ ws, d, staticView, allDeliveries, currentThreadId, onFillPrompt }: { ws: string; d: Delivery; staticView?: boolean; allDeliveries?: Delivery[]; currentThreadId?: string; onFillPrompt?: (prompt: string) => void }) {
  const lang = useLang()
  const r = deliveryReproBadge(d, lang)
  const alerts = deliveryAlerts(d)
  const [reportEmpty, setReportEmpty] = useState(false)
  const images = d.files.filter((f) => previewKind(f.path) === "image")
  const extraImages = Math.max(0, images.length - 2)
  const results = d.files.filter((f) => f.role !== "code"); const code = d.files.filter((f) => f.role === "code")
  const open = (path: string) => { if (!staticView) setPreview({ title: path, url: api.deliveryFileUrl(ws, d.id, path, true), download: api.deliveryFileUrl(ws, d.id, path) }) }
  const row = (f: Delivery["files"][number]) => <Row key={f.path} path={f.path} bytes={f.size} href={staticView ? undefined : api.deliveryFileUrl(ws, d.id, f.path)} onOpen={staticView ? undefined : () => open(f.path)} extra={staticView ? undefined : <FileActionIcons workspaceId={ws} scope="deliveries" deliveryId={d.id} path={f.path} />} />
  const summaryLabel = `展开全部（${d.files.length} 个文件与复现详情）`
  const arF = !!d.environment?.ar_f
  const unsupportedReport = arF && (d.environment?.ar_f !== "killstata.ar_f@1" || !d.ledger?.managed?.runId)
  const showOuterFold = !!staticView || reportEmpty || isDemoReadOnly() || unsupportedReport
  const canRepro = canDownloadReproductionBundle(d)
  const details = (
    <div className="space-y-2">
      {d.summary ? <p className="leading-relaxed text-soft">{tidyPaths(d.summary)}</p> : null}
      <div className="-mx-1">{results.map(row)}</div>
      {code.length ? <><p className="px-1 text-[11px] font-medium text-mute">复现程序</p><div className="-mx-1">{code.map(row)}</div></> : null}
      <details className="rounded-lg border border-line bg-card px-2.5 py-1.5 text-soft">
        <summary className="cursor-pointer font-medium text-ink">复现校验与原始文件包 · {r.label}</summary>
        <div className="mt-2 space-y-1.5 pb-0.5">
          {d.credibilityDetails ? (
            <p className="text-[11.5px] leading-relaxed text-soft">
              {[
                d.credibilityDetails.library
                  ? `计算引擎：${d.credibilityDetails.library}${d.credibilityDetails.libraryVersion ? `@${d.credibilityDetails.libraryVersion}` : ""}`
                  : null,
                d.credibilityDetails.rowPermutationPassed === true
                  ? "行顺序打乱不变性核验：已通过"
                  : d.credibilityDetails.rowPermutationPassed === false
                    ? "行顺序打乱不变性核验：未通过"
                    : null,
              ].filter(Boolean).join(" · ") || (d.credibilityLabel ? tidyPaths(d.credibilityLabel) : "")}
            </p>
          ) : null}
          <p className="break-words">{tidyPaths(d.reproduction.reason)}</p>
          {d.reproduction.files.length ? (
            <div className="space-y-0.5 border-t border-line/70 pt-1.5">
              {d.reproduction.files.map((f) => (
                <p key={f.path} className="font-mono text-[11.5px]">
                  {f.path}：{{ match: "一致", mismatch: "不一致", missing: "缺失", unchecked: "未比较" }[f.result]}
                </p>
              ))}
            </div>
          ) : null}
          {d.reproduction.stderrTail ? <pre tabIndex={0} aria-label="复现错误输出" className="max-h-32 overflow-auto font-mono whitespace-pre-wrap">{tidyPaths(d.reproduction.stderrTail)}</pre> : null}
          {d.reproduction.note ? <p className="text-mute">{tidyPaths(d.reproduction.note)}</p> : null}
          {!staticView && showOuterFold && !reportEmpty && canRepro ? <ReproductionDownload workspaceId={ws} delivery={d} /> : null}
          {!staticView && !reportEmpty ? (
            <a href={api.bundleUrl(ws, d.id)} download className="flex items-center justify-center gap-1.5 rounded-lg border border-line bg-sunk/60 px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover">
              <PackageOpen size={13} />下载原始交付文件包
            </a>
          ) : null}
          {!staticView ? <RevealDirButton workspaceId={ws} target="deliveries" deliveryId={d.id} fullWidth /> : null}
        </div>
      </details>
    </div>
  )
  const flow = d.ledger?.sampleFlow
  const dropFraction = flow && flow.startRows > 0 ? (flow.startRows - flow.finalRows) / flow.startRows : 0
  return (
    <article className="rounded-xl border border-line bg-card p-3.5 shadow-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="min-w-0 flex-1 text-[13.5px] leading-snug font-semibold">{d.title}</h3>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          <span className={`shrink-0 rounded-full border border-current/20 px-2 py-0.5 text-[11px] font-medium ${r.cls}`}>{r.label}</span>
          <CrossCheckBadge delivery={d} />
          <CredibilityBadge delivery={d} hideWhenCrossChecked />
        </div>
      </div>
      {flow && dropFraction > 0.3 ? (
        <p className="mt-1.5 inline-flex items-center rounded-full border border-warn/35 bg-warn-soft/60 px-2 py-px text-[11px] font-medium text-warn">
          样本删减 {(dropFraction * 100).toFixed(1)}%（{flow.startRows} → {flow.finalRows} 行）
        </p>
      ) : null}
      <L3MonteCarloControl delivery={d} staticView={staticView} />
      {alerts.length ? (
        <div role="note" className="mt-2 space-y-0.5 rounded-lg border border-warn/40 bg-warn-soft/70 px-2.5 py-2 text-xs text-warn">
          {alerts.map((msg, i) => <p key={i} className="flex items-start gap-1.5"><ShieldAlert size={13} className="mt-0.5 shrink-0" /><span>{msg}</span></p>)}
        </div>
      ) : null}
      {images.length && !staticView ? (
        <div className={`mt-2.5 grid gap-2 ${images.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
          {images.slice(0, 2).map((f, idx) => (
            <button key={f.path} aria-label={`放大 ${f.path}`} onClick={() => open(f.path)} className="relative overflow-hidden rounded-lg border border-line bg-white">
              <img src={api.deliveryFileUrl(ws, d.id, f.path, true)} alt={f.path} className="h-32 w-full object-contain" />
              {idx === 1 && extraImages > 0 ? (
                <span className="pointer-events-none absolute right-1.5 bottom-1.5 rounded bg-tip/85 px-1.5 py-0.5 text-[11px] font-medium text-tip-ink">+{extraImages}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : images.length && staticView ? (
        <div className="mt-2.5 flex items-center gap-1.5 text-xs text-mute">
          <ImageIcon size={13} aria-hidden className="shrink-0" />
          <span>包含 {images.length} 张交付图表{extraImages > 0 ? `（+${extraImages}）` : ""}</span>
        </div>
      ) : null}
      {!staticView ? (
        <ReportExport workspaceId={ws} delivery={d} onEmptyChange={setReportEmpty} summaryLabel={summaryLabel}>
          {showOuterFold ? null : details}
        </ReportExport>
      ) : null}
      {!staticView && reportEmpty ? (
        <div className="mt-2 flex items-stretch gap-2">
          <a href={api.bundleUrl(ws, d.id)} download className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90">
            <PackageOpen size={13} /><span>下载交付包</span>
          </a>
          {canRepro ? <ReproductionDownload compact workspaceId={ws} delivery={d} /> : null}
        </div>
      ) : null}
      {showOuterFold ? (
        <details className="mt-2.5 rounded-lg border border-line bg-sunk/60 px-2.5 py-1.5 text-xs">
          <summary className="cursor-pointer font-medium text-soft hover:text-ink">{summaryLabel}</summary>
          <div className="mt-2 pb-1">{details}</div>
        </details>
      ) : null}
      {!staticView && !isDemoReadOnly() ? (
        <DeliveryStudioExtras ws={ws} delivery={d} allDeliveries={allDeliveries ?? []} currentThreadId={currentThreadId} onFillPrompt={onFillPrompt} />
      ) : null}
    </article>
  )
}

const empty = (t: string) => <p className="px-1 py-2 text-[13px] leading-relaxed text-mute">{t}</p>

function FoldSection({ title, defaultOpen, children }: { title: string; defaultOpen?: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(!!defaultOpen)
  useEffect(() => { if (defaultOpen) setOpen(true) }, [defaultOpen])
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="rounded-lg border border-line bg-card">
      <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-soft hover:text-ink">{title}</summary>
      <div className="border-t border-line p-2.5">{children}</div>
    </details>
  )
}

const REVEAL_LABEL = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
  ? "在访达中打开"
  : typeof navigator !== "undefined" && /Win/i.test(navigator.platform || navigator.userAgent)
    ? "在资源管理器中打开"
    : "打开文件夹"

function RevealDirButton({ workspaceId, target, deliveryId, fullWidth }: { workspaceId?: string; target: "inputs" | "outputs" | "deliveries" | "source"; deliveryId?: string; fullWidth?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const mounted = useRef(true)
  const scopeKey = `${workspaceId ?? ""}:${target}:${deliveryId ?? ""}`
  const [prevScope, setPrevScope] = useState(scopeKey)
  if (prevScope !== scopeKey) {
    setPrevScope(scopeKey)
    setBusy(false)
    setErr("")
  }
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  if (!workspaceId || isDemoReadOnly()) return null
  const onClick = async () => {
    if (busy) return
    setBusy(true); setErr("")
    try { await api.revealWorkspaceDir(workspaceId, { target, ...(deliveryId ? { deliveryId } : {}) }) }
    catch (e) { if (mounted.current) setErr(tidyPaths(e instanceof Error ? e.message : "打开目录失败")) }
    finally { if (mounted.current) setBusy(false) }
  }
  return (
    <div className={fullWidth ? "space-y-1" : "inline-flex flex-col items-end gap-1"}>
      <button type="button" disabled={busy} onClick={() => void onClick()}
        className={`inline-flex items-center justify-center gap-1.5 rounded-lg border border-line bg-card px-2.5 py-1 text-xs font-medium text-soft hover:bg-hover hover:text-ink disabled:opacity-50 ${fullWidth ? "w-full py-1.5" : ""}`}>
        <FolderOpen size={13} aria-hidden /><span>{busy ? "打开中…" : REVEAL_LABEL}</span>
      </button>
      {err ? <span role="alert" className="text-[11px] text-danger">{err}</span> : null}
    </div>
  )
}

function SourceFileTree({
  nodes,
  depth = 0,
  workspaceId,
  inputs,
  collapsedDirs,
  forceExpand,
  stagingPath,
  onToggleDir,
  onStage,
}: {
  nodes: FileTreeNode[]
  depth?: number
  workspaceId: string
  inputs: FileEntry[]
  collapsedDirs: Record<string, boolean>
  forceExpand: boolean
  stagingPath: string | null
  onToggleDir: (dirPath: string) => void
  onStage: (relPath: string) => void
}) {
  return (
    <>
      {nodes.map((node) => {
        if (node.kind === "folder") {
          const expanded = forceExpand || !collapsedDirs[node.path]
          return (
            <div key={`dir:${node.path}`}>
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => onToggleDir(node.path)}
                style={{ paddingLeft: `${8 + depth * 14}px` }}
                className="flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-[12.5px] text-soft hover:bg-hover hover:text-ink"
              >
                {expanded ? <ChevronDown size={13} aria-hidden className="shrink-0 text-mute" /> : <ChevronRight size={13} aria-hidden className="shrink-0 text-mute" />}
                <Folder size={13} aria-hidden className="shrink-0 text-mute" />
                <span className="min-w-0 flex-1 truncate font-medium">{node.name}</span>
                <span className="num tabular-nums shrink-0 text-[11px] text-mute">{node.fileCount}</span>
              </button>
              {expanded ? (
                <SourceFileTree
                  nodes={node.children}
                  depth={depth + 1}
                  workspaceId={workspaceId}
                  inputs={inputs}
                  collapsedDirs={collapsedDirs}
                  forceExpand={forceExpand}
                  stagingPath={stagingPath}
                  onToggleDir={onToggleDir}
                  onStage={onStage}
                />
              ) : null}
            </div>
          )
        }
        const f = node.file
        const baseName = f.path.split("/").pop() ?? f.path
        const alreadyStaged = inputs.some((inp) => inp.path === baseName)
        return (
          <div
            key={`file:${f.path}`}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            className="group flex items-center gap-1 rounded-md py-1.5 pr-1.5 text-[13px] hover:bg-hover"
          >
            <button
              type="button"
              onClick={() => setPreview({ title: f.path, url: api.sourceFileUrl(workspaceId, f.path, true), download: api.sourceFileUrl(workspaceId, f.path), previewScope: "source", workspaceId })}
              title={`预览 ${f.path}`}
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
            >
              {/\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq)$/i.test(f.path) ? <FileSpreadsheet size={14} className="shrink-0 text-mute" /> : <FileText size={14} className="shrink-0 text-mute" />}
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" title={f.path}>{node.name}</span>
              <span className="num tabular-nums shrink-0 text-xs text-mute">{size(f.size)}</span>
              <Eye size={13} aria-hidden className="shrink-0 text-soft opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100" />
            </button>
            <FileActionIcons workspaceId={workspaceId} scope="source" path={f.path} />
            <button
              type="button"
              aria-label={`引用 ${f.path}`}
              title="引用到输入框"
              onClick={() => insertFileMention(f.path)}
              className="grid size-6 shrink-0 place-items-center rounded text-soft opacity-0 transition-opacity hover:bg-card hover:text-ink group-hover:opacity-100 group-focus-within:opacity-100"
            >
              <AtSign size={12} aria-hidden />
            </button>
            {!alreadyStaged ? (
              <button
                type="button"
                disabled={stagingPath !== null}
                onClick={() => onStage(f.path)}
                title="载入到受管输入目录"
                className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-soft opacity-0 transition-opacity hover:bg-card hover:text-ink group-hover:opacity-100 group-focus-within:opacity-100 disabled:opacity-40"
              >
                {stagingPath === f.path ? "载入中…" : "载入"}
              </button>
            ) : null}
          </div>
        )
      })}
    </>
  )
}

/** 画布：4 个极简两字主标签（数据 / 结果 / 产物 / 审计），零跨页签跳来跳去，面向研究者的产物与内部记录文件分层呈现。 */
export function Canvas({ onClose, expanded, onToggleExpand, detached, onDetach }: { onClose: () => void; expanded?: boolean; onToggleExpand?: () => void; detached?: boolean; onDetach?: () => void }) {
  const lang = useLang()
  const ws = useStore((s) => s.workspaceId); const threadId = useStore((s) => s.threadId); const tab = useStore((s) => s.canvasTab)
  const deliveries = useStore((s) => s.deliveries); const outputs = useStore((s) => s.files.outputs); const inputs = useStore((s) => s.files.inputs)
  const sourceDir = useStore((s) => s.files.sourceDir); const sourceFiles = useStore((s) => s.files.sourceFiles) ?? []
  const results = useStore((s) => s.results); const decisions = useStore((s) => (s.threadId ? s.decisions[s.threadId] : undefined)) ?? []; const ledger = useStore((s) => (s.threadId ? s.ledger[s.threadId] : undefined)) ?? []
  const gate = useStore((s) => s.dataQualityGate); const pendingValidators = useStore((s) => s.pendingValidators) ?? []
  const filesGeneration = useStore((s) => s.filesGeneration)
  const view: PreviewTarget | undefined = useStore((s) => s.preview)
  const [outputFilter, setOutputFilter] = useState("")
  const [sourceFilter, setSourceFilter] = useState("")
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({})
  const [stagingPath, setStagingPath] = useState<string | null>(null)
  const [stageError, setStageError] = useState("")
  const [onlyModelDefault, setOnlyModelDefault] = useState(false)
  const matrixOpen = useStore((s) => s.matrixOpen)
  const [prevWs, setPrevWs] = useState(ws)
  const [prevThreadId, setPrevThreadId] = useState(threadId)
  const [visitedTabs, setVisitedTabs] = useState<CanvasTab[]>([])
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrollScope = `${ws ?? ""}:${threadId ?? ""}:${matrixOpen ? "matrix" : tab}`
  const prevScrollScopeRef = useRef(scrollScope)
  useEffect(() => {
    if (prevScrollScopeRef.current === scrollScope) return
    prevScrollScopeRef.current = scrollScope
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [scrollScope])
  if (prevWs !== ws) {
    setPrevWs(ws)
    setOutputFilter("")
    setSourceFilter("")
    setCollapsedDirs({})
    setStagingPath(null)
    setStageError("")
    setVisitedTabs([])
  }
  if (prevThreadId !== threadId) {
    setPrevThreadId(threadId)
    setOnlyModelDefault(false)
  }

  const trimmedSourceFilter = sourceFilter.trim().toLowerCase()
  const filteredSourceFiles = trimmedSourceFilter
    ? sourceFiles.filter((f) => f.path.toLowerCase().includes(trimmedSourceFilter))
    : sourceFiles
  const sourceTree = buildFileTree(filteredSourceFiles)

  const fillPromptAndFocusThread = (prompt: string) => { setDraft(prompt); closeDrawer(); if (expanded && onToggleExpand) onToggleExpand() }
  const mine = deliveries.filter((d) => d.threadId === threadId)
  const workspaceDeliveries = [...deliveries].sort((a, b) => Number(a.threadId !== threadId) - Number(b.threadId !== threadId) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
  const myResults = results.filter((r) => r.threadId === threadId).length
  if (view) {
    const matchedFile = view.previewScope === "inputs"
      ? inputs.find((f) => f.path === view.title)
      : view.previewScope === "source"
        ? sourceFiles.find((f) => f.path === view.title)
        : outputs.find((f) => f.path === view.title)
    const previewVersion = matchedFile ? `${matchedFile.modifiedAt}:${matchedFile.size}` : `${filesGeneration}`
    return (
      <LazyBoundary label="预览" fallback={<div className="flex h-full items-center justify-center bg-sunk text-xs text-mute">正在加载预览…</div>}>
        <Preview title={view.title} url={view.url} downloadUrl={view.download} resources={view.resources} imageWidth={view.imageWidth} previewScope={view.previewScope} workspaceId={view.workspaceId ?? ws} cacheVersion={previewVersion} expanded={expanded} onToggleExpand={onToggleExpand} onBack={() => setPreview(undefined)} onClose={onClose} />
      </LazyBoundary>
    )
  }
  const sortedOutputs: FileEntry[] = [...outputs].sort((a, b) => b.modifiedAt - a.modifiedAt)
  const researcherOutputs = sortedOutputs.filter((f) => !isInternalProtocolFile(f.path))
  const internalOutputs = sortedOutputs.filter((f) => isInternalProtocolFile(f.path))
  const filterQuery = researcherOutputs.length > 12 ? outputFilter.trim().toLowerCase() : ""
  const visibleOutputs = filterQuery ? researcherOutputs.filter((f) => f.path.toLowerCase().includes(filterQuery)) : researcherOutputs

  const visibleValidators = visiblePendingValidators(pendingValidators)
  const auditDanger = gate?.status === "blocked" || visibleValidators.some((v) => v.status === "failed")
  const auditWarn = !auditDanger && (gate?.status === "warning" || visibleValidators.length > 0)
  const auditAlert: "danger" | "warn" | null = auditDanger ? "danger" : auditWarn ? "warn" : null

  const modelDefaultCount = ledger.filter((d) => d.decidedBy === "model_default").length
  const userConfirmedCount = ledger.filter((d) => d.decidedBy === "user").length
  const conventionCount = ledger.filter((d) => d.decidedBy === "convention").length
  const visibleLedger = onlyModelDefault ? ledger.filter((d) => d.decidedBy === "model_default") : ledger

  const groups: { id: CanvasTab; label: string; count: number; members: CanvasTab[]; dot?: "danger" | "warn" | null }[] = [
    { id: "data", label: tr(lang, "数据", "Data"), count: inputs.length + sourceFiles.length, members: ["data"] },
    { id: "results", label: tr(lang, "结果", "Results"), count: myResults, members: ["results", "verification", "branches", "methods"] },
    { id: "delivery", label: tr(lang, "产物", "Outputs"), count: mine.length + researcherOutputs.length, members: ["delivery", "files"] },
    { id: "decisions", label: tr(lang, "审计", "Audit"), count: ledger.length + decisions.length, members: ["decisions", "state"], dot: auditAlert },
  ]
  const activeGroup = groups.find((g) => g.members.includes(tab))?.id ?? "delivery"
  if (!matrixOpen && !visitedTabs.includes(activeGroup)) {
    setVisitedTabs([...visitedTabs, activeGroup])
  }
  const hasVisited = (id: CanvasTab) => activeGroup === id || visitedTabs.includes(id)
  return (
    <div className="flex h-full flex-col bg-sunk">
      <div className="@container flex h-11 shrink-0 items-center gap-1 border-b border-line pr-1.5 pl-2">
        <div role="tablist" aria-label={tr(lang, "画布", "Canvas")} className="grid min-w-0 flex-1 grid-cols-4 gap-1">
          {groups.map((g) => {
            const selected = !matrixOpen && activeGroup === g.id
            const dotLabel = g.dot === "danger" ? "存在阻断或未通过核验" : g.dot === "warn" ? "存在待关注核验" : undefined
            return (
              <button key={g.id} role="tab" aria-selected={selected} onClick={() => { setMatrixOpen(false); setCanvasTab(g.id) }}
                className={`inline-flex items-center justify-center truncate rounded-md px-1.5 py-1 text-center text-[12.5px] whitespace-nowrap ${selected ? "bg-card font-medium text-ink shadow-card" : "text-soft hover:bg-hover hover:text-ink"}`}>
                <span className="truncate">{g.label}</span>
                {g.count ? <span className="num ml-1 text-[11px] text-mute">{g.count}</span> : null}
                {g.dot ? <span role="img" aria-label={dotLabel} title={dotLabel} className={`ml-1 inline-block size-1.5 shrink-0 rounded-full ${g.dot === "danger" ? "bg-danger" : "bg-warn"}`} /> : null}
              </button>
            )
          })}
        </div>
        {ws && !isDemoReadOnly() ? (
          <button
            type="button"
            aria-label={tr(lang, "论文三线表", "Regression tables")}
            aria-pressed={Boolean(matrixOpen)}
            onClick={() => setMatrixOpen(!matrixOpen)}
            title={tr(lang, "论文三线表", "Regression tables")}
            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center gap-1 rounded-full border text-[11.5px] font-medium whitespace-nowrap transition-colors @[420px]:w-auto @[420px]:px-2 ${matrixOpen ? "border-accent/40 bg-accent-soft text-accent" : "border-line bg-card text-soft hover:bg-hover hover:text-ink"}`}
          >
            <Table2 size={12} aria-hidden />
            <span className="hidden @[420px]:inline">{tr(lang, "论文三线表", "Tables")}</span>
          </button>
        ) : null}
        {!detached && onDetach ? <DetachCanvasButton onDetach={onDetach} /> : null}
        {onToggleExpand ? (
          <button type="button" aria-label={expanded ? tr(lang, "退出全屏", "Exit fullscreen") : tr(lang, "全屏查看", "Expand canvas")} aria-pressed={!!expanded} title={expanded ? tr(lang, "还原画布宽度", "Restore canvas width") : tr(lang, "全屏查看画布", "Expand canvas")} onClick={onToggleExpand}
            className="hidden size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink lg:grid">
            {expanded ? <Minimize2 size={15} aria-hidden /> : <Maximize2 size={15} aria-hidden />}
          </button>
        ) : null}
        <button aria-label={tr(lang, "关闭面板", "Close panel")} onClick={onClose} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink"><X size={16} /></button>
      </div>
      <div ref={scrollRef} className="thin-scroll flex-1 space-y-2.5 overflow-y-auto p-3">
        {matrixOpen && ws ? (
          <LazyBoundary label="论文三线表" compact fallback={<p className="px-1 py-2 text-xs text-mute">正在加载论文三线表…</p>}>
            <EvidenceMatrixPanel key={ws} workspaceId={ws} deliveries={deliveries} />
          </LazyBoundary>
        ) : null}
        {hasVisited("results") ? (
          <div hidden={matrixOpen || activeGroup !== "results"} className="space-y-2.5">
            <ResultsCompare key={ws ?? "none"} />
          </div>
        ) : null}
        {hasVisited("delivery") ? (
          <div hidden={matrixOpen || activeGroup !== "delivery"} className="space-y-2.5">
            {mine.length ? (
              <div className="space-y-2.5">
                {ws && !isDemoReadOnly() ? (
                  <div className="flex items-center justify-between gap-2 px-0.5">
                    <span className="text-[11px] font-medium text-mute">已冻结的交付产物</span>
                    <div className="flex items-center gap-1.5">
                      <DeliveryDiffTrigger ws={ws} deliveries={workspaceDeliveries} currentThreadId={threadId} />
                      <RevealDirButton key={`${ws}:deliveries`} workspaceId={ws} target="deliveries" />
                    </div>
                  </div>
                ) : null}
                {mine.map((d) => <DeliveryPanelCard key={`${ws}:${d.id}`} ws={ws!} d={d} allDeliveries={workspaceDeliveries} currentThreadId={threadId} onFillPrompt={fillPromptAndFocusThread} />)}
              </div>
            ) : null}
            {researcherOutputs.length ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <span className="text-[11px] font-medium text-mute">输出文件</span>
                  {ws && !isDemoReadOnly() ? <RevealDirButton key={`${ws}:outputs`} workspaceId={ws} target="outputs" /> : null}
                </div>
                {researcherOutputs.length > 12 ? (
                  <input
                    type="search"
                    aria-label="筛选输出文件"
                    placeholder="按文件名筛选…"
                    value={outputFilter}
                    onChange={(e) => setOutputFilter(e.target.value)}
                    className="w-full rounded-lg border border-line bg-card px-2.5 py-1.5 text-xs text-ink outline-none focus:border-accent"
                  />
                ) : null}
                <div className="rounded-xl border border-line bg-card p-1.5 shadow-card">
                  {visibleOutputs.length ? visibleOutputs.map((f) => (
                    <Row key={f.path} path={f.path} bytes={f.size} modifiedAt={f.modifiedAt} href={api.outputUrl(ws!, f.path)} onOpen={() => setPreview({ title: f.path, url: api.outputUrl(ws!, f.path, true), download: api.outputUrl(ws!, f.path), previewScope: "files", workspaceId: ws! })} extra={<FileActionIcons workspaceId={ws} scope="outputs" path={f.path} />} />
                  )) : <p className="px-2 py-2 text-xs text-mute">没有匹配的文件。</p>}
                </div>
              </div>
            ) : null}
            {!mine.length && !researcherOutputs.length ? (
              <>
                {ws && !isDemoReadOnly() ? (
                  <div className="flex items-center justify-between gap-2 px-0.5">
                    <span className="text-[11px] font-medium text-mute">输出文件</span>
                    <RevealDirButton key={`${ws}:outputs`} workspaceId={ws} target="outputs" />
                  </div>
                ) : null}
                {empty("运行生成的图表、脚本、报告与交付包会出现在这里。")}
              </>
            ) : null}
            {internalOutputs.length ? (
              <div className="pt-1">
                <FoldSection title={`内部记录文件（${internalOutputs.length}）`}>
                  <div className="-mx-1">
                    {internalOutputs.map((f) => (
                      <Row key={f.path} path={f.path} bytes={f.size} modifiedAt={f.modifiedAt} href={api.outputUrl(ws!, f.path)} onOpen={() => setPreview({ title: f.path, url: api.outputUrl(ws!, f.path, true), download: api.outputUrl(ws!, f.path), previewScope: "files", workspaceId: ws! })} extra={<FileActionIcons workspaceId={ws} scope="outputs" path={f.path} />} />
                    ))}
                  </div>
                </FoldSection>
              </div>
            ) : null}
          </div>
        ) : null}
        {hasVisited("data") ? (
          <div hidden={matrixOpen || activeGroup !== "data"} className="space-y-2.5">
            <DataQualityGateAlert />
            {sourceDir && ws && !isDemoReadOnly() ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <span className="text-[11px] font-medium text-mute">项目工作目录（只读）</span>
                  <RevealDirButton key={`${ws}:source`} workspaceId={ws} target="source" />
                </div>
                <p className="truncate px-0.5 font-mono text-[11px] text-mute" title={sourceDir}>{sourceDir}</p>
                {sourceFiles.length > 12 ? (
                  <input
                    type="search"
                    aria-label="筛选工作目录文件"
                    placeholder="按文件名筛选…"
                    value={sourceFilter}
                    onChange={(e) => setSourceFilter(e.target.value)}
                    className="w-full rounded-lg border border-line bg-card px-2.5 py-1.5 text-xs text-ink outline-none focus:border-accent"
                  />
                ) : null}
                {stageError ? <p role="alert" className="px-0.5 text-xs text-danger">{stageError}</p> : null}
                {sourceFiles.length ? (
                  <div className="rounded-xl border border-line bg-card p-1.5 shadow-card">
                    {sourceTree.length ? (
                      <SourceFileTree
                        nodes={sourceTree}
                        workspaceId={ws}
                        inputs={inputs}
                        collapsedDirs={collapsedDirs}
                        forceExpand={trimmedSourceFilter.length > 0}
                        stagingPath={stagingPath}
                        onToggleDir={(dirPath) => setCollapsedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }))}
                        onStage={(relPath) => {
                          setStagingPath(relPath); setStageError("")
                          void stageSourceFile(relPath)
                            .catch((e) => setStageError(tidyPaths(e instanceof Error ? e.message : "载入失败")))
                            .finally(() => setStagingPath(null))
                        }}
                      />
                    ) : <p className="px-2 py-2 text-xs text-mute">没有匹配的文件。</p>}
                  </div>
                ) : empty("工作目录中暂无支持的数据或参考文件。")}
              </div>
            ) : null}
            {ws && !isDemoReadOnly() && (!sourceDir || inputs.length > 0) ? (
              <div className="flex items-center justify-between gap-2 px-0.5">
                <span className="text-[11px] font-medium text-mute">{sourceDir ? "已载入输入（只读）" : "工作区原始数据（只读）"}</span>
                <RevealDirButton key={`${ws}:inputs`} workspaceId={ws} target="inputs" />
              </div>
            ) : null}
            {inputs.length ? <div className="space-y-2">{inputs.map((f) => <DataProfileCard key={`${ws}:${f.path}`} workspaceId={ws!} file={f} defaultOpen={inputs.length === 1} />)}</div> : !sourceDir ? empty("还没有数据。把文件拖进窗口，或点输入框 + 添加。") : null}
            {ws && !isDemoReadOnly() && inputs.length > 0 ? <ReferenceAnchorsPanel workspaceId={ws} inputs={inputs} /> : null}
            {ws && !isDemoReadOnly() ? (
              <DataStudioTools
                key={ws}
                ws={ws}
                pdfEntries={[
                  ...inputs.filter((f) => f.path.toLowerCase().endsWith(".pdf")).map((f) => ({ path: f.path, source: "inputs" as const })),
                  ...sourceFiles.filter((f) => f.path.toLowerCase().endsWith(".pdf")).map((f) => ({ path: f.path, source: "source" as const })),
                ]}
                hasDoFiles={[...inputs, ...sourceFiles].some((f) => f.path.toLowerCase().endsWith(".do"))}
                hasSourceDir={Boolean(sourceDir)}
                defaultDoSource={sourceFiles.some((f) => f.path.toLowerCase().endsWith(".do")) ? "source" : inputs.some((f) => f.path.toLowerCase().endsWith(".do")) ? "inputs" : sourceDir ? "source" : "inputs"}
                deliveries={workspaceDeliveries}
                results={results}
                inputs={inputs}
                onFillPrompt={fillPromptAndFocusThread}
              />
            ) : null}
          </div>
        ) : null}
        {hasVisited("decisions") ? (
          <div hidden={matrixOpen || activeGroup !== "decisions"} className="space-y-2.5">
            <DynamicHarnessCard workspaceId={ws} threadId={threadId} deliveries={deliveries} hideValidators />
            <WorkflowAuditCard />
            {(() => {
              const spNotes = [...new Set(mine.flatMap((d) => d.statspai?.notes ?? []))]
              if (!spNotes.length) return null
              return (
                <section aria-label="计量诊断提示" className="space-y-1.5 rounded-xl border border-warn/35 bg-warn-soft/50 px-3 py-2.5 text-xs text-warn">
                  {spNotes.map((note, idx) => (
                    <p key={idx} className="flex items-start gap-1.5 leading-relaxed">
                      <ShieldAlert size={13} aria-hidden className="mt-0.5 shrink-0" />
                      <span>{note}</span>
                    </p>
                  ))}
                </section>
              )
            })()}
            {ledger.length || decisions.length ? (
              <ol className="space-y-2">
                {ledger.length ? (
                  <li className="flex list-none flex-wrap items-center justify-between gap-2 px-1 text-[11px]">
                    <span className="font-medium text-mute">研究决定账本</span>
                    <span className="inline-flex items-center gap-1.5 text-mute">
                      <span className="num">你确认 {userConfirmedCount}</span>
                      {conventionCount > 0 ? (
                        <>
                          <span aria-hidden>·</span>
                          <span className="num">研究约定 {conventionCount}</span>
                        </>
                      ) : null}
                      <span aria-hidden>·</span>
                      <button
                        type="button"
                        aria-pressed={onlyModelDefault}
                        onClick={() => setOnlyModelDefault((v) => !v)}
                        className={`num rounded px-1.5 py-0.5 transition-colors ${onlyModelDefault ? "bg-warn-soft font-medium text-warn" : "hover:bg-hover hover:text-ink"}`}
                      >
                        模型默认 {modelDefaultCount}
                      </button>
                    </span>
                  </li>
                ) : null}
                {visibleLedger.map((d) => <LedgerRow key={d.id} d={d} />)}
                {ledger.length > 0 && onlyModelDefault && visibleLedger.length === 0 ? (
                  <li className="list-none px-1 py-1 text-xs text-mute">暂无模型默认决定。</li>
                ) : null}
                {decisions.length ? <li className="list-none px-1 pt-1 text-[11px] font-medium text-mute">你回答过的问题</li> : null}
                {decisions.map((d, i) => <li key={i} className="rounded-lg border border-line bg-card px-3 py-2 text-[13px] leading-relaxed"><p className="break-words text-mute">{tidyPaths(d.question)}</p><p className="mt-0.5 break-words font-medium">{tidyPaths(d.answer)}</p></li>)}
              </ol>
            ) : <p className="flex items-start gap-2 px-1 py-2 text-[13px] leading-relaxed text-mute"><CircleHelp size={14} className="mt-0.5 shrink-0" />模型停下来请你确认的选择，会原文记在这里。</p>}
          </div>
        ) : null}
      </div>
    </div>
  )
}
