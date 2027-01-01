// 侧栏「研究 | 文件」（⌘1/⌘2）分段切换条与实时项目文件树（不引入重型 Canvas 模块）。
import { AtSign, ChevronDown, ChevronRight, FileSpreadsheet, FileText, Folder, FolderOpen, Image as ImageIcon, Search, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { FileEntry, WorkspaceFiles } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { isImeComposing } from "../focus"
import { isMacPlatform, tr, useLang } from "../prefs"
import { fail, insertFileMention, openCanvas, openCommandPalette, useStore, type PreviewTarget } from "../store"
import { FileActionIcons } from "./CanvasDesktopActions"
import { previewKind } from "./preview-kind"

export type SidebarMode = "research" | "files"
type FileScope = "source" | "inputs" | "outputs"
type QuickOpenModeHint = "all" | "files"
type TreeNode = { kind: "folder"; name: string; path: string; children: TreeNode[]; count: number } | { kind: "file"; name: string; path: string; file: FileEntry }

let pendingSidebarTab: SidebarMode | null = null
let lastSidebarMode: SidebarMode = "research"
let pendingQuickOpenMode: QuickOpenModeHint | null = null

export function consumePendingQuickOpenMode(): QuickOpenModeHint | null {
  const mode = pendingQuickOpenMode
  pendingQuickOpenMode = null
  return mode
}

export function dispatchQuickOpen(mode: QuickOpenModeHint = "files"): void {
  pendingQuickOpenMode = mode
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent("ks-quick-open", { detail: { mode } }))
  }
  openCommandPalette()
}

export function dispatchSidebarTab(tab: SidebarMode, opts?: { persistForMount?: boolean }): void {
  lastSidebarMode = tab
  if (opts?.persistForMount) pendingSidebarTab = tab
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent("ks-sidebar-tab", { detail: tab }))
  }
}

/** 仅用 useState + useEffect，兼容全部精简渲染单测；折叠/重开侧栏时保持上次选中的视图。 */
export function useSidebarMode(): [SidebarMode, (next: SidebarMode) => void] {
  const [mode, setModeState] = useState<SidebarMode>(() => { const p = pendingSidebarTab; pendingSidebarTab = null; return p ?? lastSidebarMode })
  const setMode = (next: SidebarMode) => { lastSidebarMode = next; setModeState(next) }
  useEffect(() => {
    const onTab = (ev: Event) => {
      const detail = (ev as CustomEvent<unknown>).detail
      if (detail === "research" || detail === "files") { pendingSidebarTab = null; lastSidebarMode = detail; setModeState(detail) }
    }
    window.addEventListener("ks-sidebar-tab", onTab)
    return () => window.removeEventListener("ks-sidebar-tab", onTab)
  }, [])
  return [mode, setMode]
}

export function SidebarModeTabs({ mode, onChange }: { mode: SidebarMode; onChange: (next: SidebarMode) => void }) {
  const lang = useLang()
  const mac = isMacPlatform()
  const tabsRef = useRef<Array<HTMLButtonElement | null>>([])
  const tabs: { id: SidebarMode; label: string; hint: string }[] = [
    { id: "research", label: tr(lang, "研究", "Research"), hint: mac ? "⌘1" : "Ctrl+1" },
    { id: "files", label: tr(lang, "文件", "Files"), hint: mac ? "⌘2" : "Ctrl+2" },
  ]
  const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
      e.preventDefault()
      const nextIdx = e.key === "Home" ? 0 : e.key === "End" ? 1 : (idx + 1) % 2
      onChange(tabs[nextIdx]!.id)
      tabsRef.current[nextIdx]?.focus()
    }
  }
  return (
    <div role="tablist" aria-label={tr(lang, "侧栏视图", "Sidebar view")} className="mb-1.5 grid shrink-0 grid-cols-2 gap-0.5 rounded-xl bg-hover/70 p-0.5">
      {tabs.map((t, idx) => {
        const active = mode === t.id
        return (
          <button
            key={t.id}
            ref={(el) => { tabsRef.current[idx] = el }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            title={`${t.label}（${t.hint}）`}
            onClick={() => onChange(t.id)}
            onKeyDown={(e) => onKeyDown(e, idx)}
            className={`rounded-lg py-1 text-center text-[12.5px] leading-5 transition-colors ${active ? "bg-card font-medium text-ink shadow-card" : "text-soft hover:text-ink"}`}
          >
            {t.label}
          </button>
        )
      })}
    </div>
  )
}

function isProtocolFile(relPath: string): boolean {
  const segs = relPath.replaceAll("\\", "/").replace(/^\/+/, "").split("/").filter(Boolean)
  if (!segs.length) return false
  if (segs[0] === "managed" || segs[0] === "ledger" || segs.some((s) => s.startsWith("."))) return true
  const base = segs[segs.length - 1]!.toLowerCase()
  return base === "sample_flow.json" || base === "data_checks.json" || /^validation_.*\.json$/i.test(base) || /\.meta\.json$/i.test(base)
}

function buildTree(files: readonly FileEntry[]): TreeNode[] {
  type Dir = { name: string; path: string; dirs: Map<string, Dir>; files: Extract<TreeNode, { kind: "file" }>[] }
  const root: Dir = { name: "", path: "", dirs: new Map(), files: [] }
  for (const file of files) {
    const segs = file.path.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+/g, "/").split("/").filter(Boolean)
    if (!segs.length) continue
    let cur = root
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i]!
      const nextPath = cur.path ? `${cur.path}/${seg}` : seg
      let child = cur.dirs.get(seg)
      if (!child) { child = { name: seg, path: nextPath, dirs: new Map(), files: [] }; cur.dirs.set(seg, child) }
      cur = child
    }
    cur.files.push({ kind: "file", name: segs[segs.length - 1]!, path: file.path, file })
  }
  const finalize = (d: Dir): { nodes: TreeNode[]; count: number } => {
    const folders: TreeNode[] = []
    let count = d.files.length
    for (const sub of [...d.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const built = finalize(sub)
      count += built.count
      folders.push({ kind: "folder", name: sub.name, path: sub.path, children: built.nodes, count: built.count })
    }
    return { nodes: [...folders, ...[...d.files].sort((a, b) => a.name.localeCompare(b.name))], count }
  }
  return finalize(root).nodes
}

function buildPreviewTarget(workspaceId: string, scope: FileScope, relPath: string): PreviewTarget {
  if (scope === "source") return { title: relPath, url: api.sourceFileUrl(workspaceId, relPath, true), download: api.sourceFileUrl(workspaceId, relPath), previewScope: "source", workspaceId }
  if (scope === "inputs") {
    const base = `/api/workspaces/${encodeURIComponent(workspaceId)}/files/inputs/${encodeURIComponent(relPath)}`
    return { title: relPath, url: `${base}${previewKind(relPath) === "structured-pdf" ? "?inline=1" : ""}`, download: base, previewScope: "inputs", workspaceId }
  }
  return { title: relPath, url: api.outputUrl(workspaceId, relPath, true), download: api.outputUrl(workspaceId, relPath), previewScope: "files", workspaceId }
}

const REVEAL_DIR_LABEL =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? "在访达中打开"
    : typeof navigator !== "undefined" && /Win/i.test(navigator.platform || navigator.userAgent) ? "在资源管理器中打开" : "打开文件夹"

function FileRow({ workspaceId, scope, path, label, depth, staticView, onPreview, onMention }: {
  workspaceId: string; scope: FileScope; path: string; label: string; depth: number; staticView: boolean
  onPreview: (scope: FileScope, relPath: string) => void; onMention: (relPath: string) => void
}) {
  const Icon = previewKind(path) === "image" ? ImageIcon : /\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq)$/i.test(path) ? FileSpreadsheet : FileText
  return (
    <div style={{ paddingLeft: `${6 + depth * 12}px` }} className="group flex items-center gap-0.5 rounded-lg py-0.5 pr-1 hover:bg-hover">
      <button type="button" title={path} onClick={() => onPreview(scope, path)} className="flex min-h-7 min-w-0 flex-1 items-center gap-1.5 text-left text-[12.5px] text-soft group-hover:text-ink">
        <Icon size={13} aria-hidden className="shrink-0 text-mute" />
        <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{label}</span>
      </button>
      <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex max-lg:flex">
        <button type="button" aria-label={`引用 ${path}`} title="引用到输入框" onClick={() => onMention(path)} className="grid size-6 shrink-0 place-items-center rounded text-mute hover:bg-card hover:text-ink">
          <AtSign size={12} aria-hidden />
        </button>
        <FileActionIcons workspaceId={workspaceId} scope={scope} path={path} staticView={staticView} />
      </div>
    </div>
  )
}

function TreeList({ nodes, depth, workspaceId, collapsed, forceExpand, staticView, onToggle, onPreview, onMention }: {
  nodes: TreeNode[]; depth: number; workspaceId: string; collapsed: Record<string, boolean>; forceExpand: boolean; staticView: boolean
  onToggle: (dirPath: string) => void; onPreview: (scope: FileScope, relPath: string) => void; onMention: (relPath: string) => void
}) {
  return (
    <>
      {nodes.map((node) => {
        if (node.kind === "folder") {
          const expanded = forceExpand || !collapsed[node.path]
          return (
            <div key={`dir:${node.path}`}>
              <button type="button" aria-expanded={expanded} onClick={() => onToggle(node.path)} style={{ paddingLeft: `${6 + depth * 12}px` }} className="flex min-h-7 w-full items-center gap-1.5 rounded-lg py-0.5 pr-2 text-left text-[12.5px] text-soft hover:bg-hover hover:text-ink">
                {expanded ? <ChevronDown size={12} aria-hidden className="shrink-0 text-mute" /> : <ChevronRight size={12} aria-hidden className="shrink-0 text-mute" />}
                <Folder size={13} aria-hidden className="shrink-0 text-mute" />
                <span className="min-w-0 flex-1 truncate font-medium">{node.name}</span>
                <span className="num shrink-0 text-[11px] text-mute">{node.count}</span>
              </button>
              {expanded ? <TreeList nodes={node.children} depth={depth + 1} workspaceId={workspaceId} collapsed={collapsed} forceExpand={forceExpand} staticView={staticView} onToggle={onToggle} onPreview={onPreview} onMention={onMention} /> : null}
            </div>
          )
        }
        return <FileRow key={`src:${node.path}`} workspaceId={workspaceId} scope="source" path={node.path} label={node.name} depth={depth} staticView={staticView} onPreview={onPreview} onMention={onMention} />
      })}
    </>
  )
}

export type SidebarFilesPanelProps = {
  onOpenFolder?: () => void
  onPick?: () => void
  onPreviewFile?: (scope: FileScope, relPath: string) => void
  staticPreview?: { workspaceId: string; files: WorkspaceFiles; demo?: boolean }
}

const EMPTY_FILES: WorkspaceFiles = { inputs: [], outputs: [] }
const sectionBtn = "flex h-7 w-full items-center gap-1 rounded-md px-1.5 text-left text-[12px] font-medium text-mute hover:bg-hover hover:text-ink"

export function SidebarFilesPanel({ onOpenFolder, onPick, onPreviewFile, staticPreview }: SidebarFilesPanelProps) {
  const storeWsId = useStore((s) => (staticPreview ? undefined : s?.workspaceId))
  const storeFiles = useStore((s) => (staticPreview ? EMPTY_FILES : (s?.files ?? EMPTY_FILES)))
  const storeDemo = useStore((s) => (staticPreview ? false : Boolean(s?.readOnlyDemo)))
  const workspaceId = staticPreview ? staticPreview.workspaceId : storeWsId
  const files = staticPreview ? staticPreview.files : storeFiles
  const demo = staticPreview ? Boolean(staticPreview.demo) : (storeDemo || isDemoReadOnly())
  const staticView = Boolean(staticPreview)

  const [filter, setFilter] = useState("")
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({})
  const [sections, setSections] = useState({ source: true, inputs: true, outputs: true })
  const [prevWs, setPrevWs] = useState(workspaceId)
  if (prevWs !== workspaceId) { setPrevWs(workspaceId); setFilter(""); setCollapsedDirs({}) }

  const q = filter.trim().toLowerCase()
  const sourceFiles = files.sourceFiles ?? []
  const inputs = files.inputs ?? []
  const researcherOutputs = useMemo(() => [...(files.outputs ?? [])].filter((f) => !isProtocolFile(f.path)).sort((a, b) => b.modifiedAt - a.modifiedAt), [files.outputs])
  const filteredSource = useMemo(() => (q ? sourceFiles.filter((f) => f.path.toLowerCase().includes(q)) : sourceFiles), [sourceFiles, q])
  const filteredInputs = useMemo(() => (q ? inputs.filter((f) => f.path.toLowerCase().includes(q)) : inputs), [inputs, q])
  const filteredOutputs = useMemo(() => (q ? researcherOutputs.filter((f) => f.path.toLowerCase().includes(q)) : researcherOutputs), [researcherOutputs, q])
  const sourceTree = useMemo(() => buildTree(filteredSource), [filteredSource])

  const openPreview = (scope: FileScope, relPath: string) => {
    if (onPreviewFile) { onPreviewFile(scope, relPath); return }
    if (!workspaceId || staticView) return
    openCanvas(scope === "outputs" ? "delivery" : "data", buildPreviewTarget(workspaceId, scope, relPath))
    onPick?.()
  }
  const mentionFile = (relPath: string) => { if (!staticView) { insertFileMention(relPath); onPick?.() } }
  const revealSourceDir = () => { if (workspaceId && !demo && !staticView) void api.revealWorkspaceDir(workspaceId, { target: "source" }).catch((err) => fail(err)) }

  const hasAnyFiles = sourceFiles.length > 0 || inputs.length > 0 || researcherOutputs.length > 0
  if (!workspaceId || (!files.sourceDir && !hasAnyFiles)) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-3 py-8 text-center">
        <FolderOpen size={22} aria-hidden className="text-mute" />
        <p className="text-xs text-mute">{workspaceId ? "当前项目暂无文件" : "尚未选择项目"}</p>
        {onOpenFolder && !demo ? (
          <button type="button" onClick={onOpenFolder} className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-accent px-3 text-xs font-medium text-accent-ink hover:opacity-90">
            <FolderOpen size={13} aria-hidden /><span>打开本地文件夹</span>
          </button>
        ) : null}
      </div>
    )
  }

  const noMatch = Boolean(q) && !filteredSource.length && !filteredInputs.length && !filteredOutputs.length
  const toggleSection = (key: FileScope) => setSections((s) => ({ ...s, [key]: !s[key] }))
  const quickKey = isMacPlatform() ? "⌘P" : "Ctrl+P"

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {files.sourceDir ? (
        <div className="mb-1.5 space-y-1 rounded-xl border border-line/80 bg-card/70 px-2.5 py-2">
          <div className="flex items-center justify-between gap-1.5">
            {!demo ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-ok-soft px-1.5 py-0.5 text-[10.5px] font-medium text-ok">
                <span aria-hidden className="size-1.5 rounded-full bg-ok" /><span>实时同步</span>
              </span>
            ) : <span className="text-[11px] text-mute">本地目录</span>}
            <button type="button" aria-label={REVEAL_DIR_LABEL} title={REVEAL_DIR_LABEL} disabled={demo} onClick={revealSourceDir} className="grid size-6 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink disabled:opacity-45">
              <FolderOpen size={13} aria-hidden />
            </button>
          </div>
          <p className="truncate font-mono text-[11px] text-mute" title={files.sourceDir}>{files.sourceDir}</p>
        </div>
      ) : null}

      <div className="mb-2 flex min-w-0 items-center gap-1.5">
        <label className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg bg-card pr-1 pl-2 ring-1 ring-line focus-within:ring-accent">
          <Search size={13} aria-hidden className="shrink-0 text-mute" /><span className="sr-only">筛选文件</span>
          <input type="search" aria-label="筛选文件" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape" && !isImeComposing(e)) setFilter("") }} placeholder="筛选文件…" className="h-7 w-full min-w-0 bg-transparent text-xs text-ink outline-none placeholder:text-mute" />
          {filter ? <button type="button" aria-label="清除文件筛选" onClick={() => setFilter("")} className="grid size-5 shrink-0 place-items-center rounded text-mute hover:text-ink"><X size={12} aria-hidden /></button> : null}
        </label>
        {!demo ? (
          <button
            type="button"
            aria-label="极速跳转文件"
            title={`极速跳转文件 (${quickKey})`}
            onClick={() => { if (!staticView) { onPick?.(); dispatchQuickOpen("files") } }}
            className="inline-flex h-7 shrink-0 items-center rounded-lg bg-card px-1.5 font-mono text-[11px] text-soft ring-1 ring-line hover:bg-hover hover:text-ink"
          >
            {quickKey}
          </button>
        ) : null}
      </div>

      <div className="thin-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto pb-10">
        {files.sourceDir || filteredSource.length > 0 ? (
          <section aria-label="本地目录">
            <button type="button" aria-expanded={sections.source} onClick={() => toggleSection("source")} className={sectionBtn}>
              {sections.source ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
              <span className="min-w-0 flex-1 truncate">本地目录</span><span className="num text-[11px]">{filteredSource.length}</span>
            </button>
            {sections.source ? (sourceTree.length ? <TreeList nodes={sourceTree} depth={0} workspaceId={workspaceId} collapsed={collapsedDirs} forceExpand={Boolean(q)} staticView={staticView} onToggle={(p) => setCollapsedDirs((c) => ({ ...c, [p]: !c[p] }))} onPreview={openPreview} onMention={mentionFile} /> : <p className="px-2.5 py-1 text-xs text-mute">暂无匹配文件</p>) : null}
          </section>
        ) : null}

        {filteredInputs.length > 0 ? (
          <section aria-label="已载入数据">
            <button type="button" aria-expanded={sections.inputs} onClick={() => toggleSection("inputs")} className={sectionBtn}>
              {sections.inputs ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
              <span className="min-w-0 flex-1 truncate">已载入数据</span><span className="num text-[11px]">{filteredInputs.length}</span>
            </button>
            {sections.inputs ? filteredInputs.map((f) => <FileRow key={`in:${f.path}`} workspaceId={workspaceId} scope="inputs" path={f.path} label={f.path} depth={0} staticView={staticView} onPreview={openPreview} onMention={mentionFile} />) : null}
          </section>
        ) : null}

        {filteredOutputs.length > 0 ? (
          <section aria-label="研究产物">
            <button type="button" aria-expanded={sections.outputs} onClick={() => toggleSection("outputs")} className={sectionBtn}>
              {sections.outputs ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
              <span className="min-w-0 flex-1 truncate">研究产物</span><span className="num text-[11px]">{filteredOutputs.length}</span>
            </button>
            {sections.outputs ? filteredOutputs.map((f) => <FileRow key={`out:${f.path}`} workspaceId={workspaceId} scope="outputs" path={f.path} label={f.path} depth={0} staticView={staticView} onPreview={openPreview} onMention={mentionFile} />) : null}
          </section>
        ) : null}

        {noMatch ? <p className="px-2.5 py-2 text-xs text-mute">没有匹配的文件</p> : null}
      </div>
    </div>
  )
}

/** 仅供状态画廊静态预览（零请求）。 */
export function SidebarFilesPanelGalleryPreview() {
  return (
    <div className="max-w-xs rounded-2xl border border-line bg-sunk p-2.5">
      <SidebarModeTabs mode="files" onChange={() => {}} />
      <SidebarFilesPanel
        staticPreview={{
          workspaceId: "gallery",
          files: {
            sourceDir: "~/Documents/did-study",
            sourceFiles: [
              { path: "data/panel.dta", size: 420_000, modifiedAt: 1700000000000 },
              { path: "scripts/baseline.do", size: 2_400, modifiedAt: 1700000000000 },
            ],
            inputs: [{ path: "cleaned_panel.csv", size: 180_000, modifiedAt: 1700000000000 }],
            outputs: [
              { path: "table1.docx", size: 48_000, modifiedAt: 1700000000000 },
              { path: "sample_flow.json", size: 1_200, modifiedAt: 1700000000000 },
            ],
          },
        }}
      />
    </div>
  )
}
