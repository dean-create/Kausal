import { AlertTriangle, ArrowUp, CheckCircle2, Clock, CornerDownLeft, FileSpreadsheet, Image as ImageIcon, ListChecks, LoaderCircle, Pencil, Play, Plus, Square, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useModalFocus } from "../focus"
import { tidyPaths } from "../hygiene"
import { tr, usePrefs, type BusySend } from "../prefs"
import { attachImages, clearAttachedImages, clearComposerDraft, composerDraftKey, editQueued, enqueueTurn, getComposerDraft, getCurrentComposerDraftKey, hasPromptedReadConfirm, isImageFile, markReadConfirmPrompted, openCanvas, openSettings, removeAttachedImage, removeInput, removeQueued, restoreAttachedImages, saveComposerDraft, send, sendNextQueuedNow, setDraft, setPendingThreadProfile, setPlanMode, steer, steerQueuedNow, stop, upload, useStore, type QueuedPrompt } from "../store"
import { Dialog } from "./Dialog"
import { ReadConfirm } from "./ReadConfirm"
import { ContextWindowRing, ModelChip } from "./ModelChip"

const chip = "flex max-w-52 shrink-0 items-center gap-1.5 rounded-md border border-line bg-sunk px-2 py-1 text-xs text-soft"
const EMPTY_QUEUED: QueuedPrompt[] = []

function FailedReadDialog({ path, error, lang, onClose }: { path: string; error?: string; lang: "zh" | "en"; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const closeBtn = useRef<HTMLButtonElement>(null)
  useModalFocus(box, onClose)
  useEffect(() => { closeBtn.current?.focus() }, [])
  const detail = tidyPaths(error?.trim() || "") || tr(lang, "文件格式不受支持或内容已损坏，请检查后重新上传。", "The file format is unsupported or corrupted. Please check and re-upload.")
  const remove = async () => {
    if (busy) return
    setBusy(true)
    try { await removeInput(path); onClose() }
    finally { setBusy(false) }
  }
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4" role="dialog" aria-modal="true" aria-label={tr(lang, `无法读取：${path}`, `Cannot read: ${path}`)}>
      <button type="button" aria-label={tr(lang, "关闭对话框", "Close dialog")} tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={box} className="rise relative w-full max-w-md rounded-2xl border border-line bg-paper p-5 shadow-xl">
        <h2 className="break-words text-base font-semibold">{tr(lang, `无法读取「${path}」`, `Cannot read "${path}"`)}</h2>
        <p role="alert" tabIndex={0} className="mt-2.5 max-h-60 overflow-y-auto rounded-lg bg-danger-soft px-3 py-2 text-[13px] leading-relaxed break-words whitespace-pre-wrap text-danger">{detail}</p>
        <div className="mt-4 flex justify-end gap-2">
          <button ref={closeBtn} type="button" onClick={onClose} className="rounded-lg border border-line px-3.5 py-1.5 text-sm text-soft hover:text-ink">{tr(lang, "关闭", "Close")}</button>
          <button type="button" disabled={busy} onClick={() => void remove()} className="rounded-lg bg-danger px-3.5 py-1.5 text-sm font-medium text-paper disabled:opacity-50">{tr(lang, "移除此文件", "Remove file")}</button>
        </div>
      </div>
    </div>
  )
}

export function Composer({ autoFocus }: { autoFocus?: boolean }) {
  const workspaceId = useStore((s) => s.workspaceId)
  const threadId = useStore((s) => s.threadId)
  const draftKey = composerDraftKey(workspaceId, threadId)
  const [text, setText] = useState(() => getComposerDraft(draftKey)); const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState<{ ws: string; path: string }>()
  const [failedFile, setFailedFile] = useState<{ ws: string; path: string; error?: string }>()
  const running = useStore((s) => !!s.turnId); const inputs = useStore((s) => s.files.inputs); const ready = useStore((s) => !!s.workspaceId)
  const queued = useStore((s) => (s.threadId ? s.queued[s.threadId] ?? EMPTY_QUEUED : EMPTY_QUEUED))
  const composerImages = useStore((s) => s.composerImages)
  const modelConfigured = useStore((s) => s.health?.modelConfigured)
  const uploading = useStore((s) => s.uploading); const draft = useStore((s) => s.draft); const planMode = useStore((s) => s.planMode)
  const isManaged = useStore((s) => (s.threadId ? s.threads.find((t) => t.id === s.threadId)?.profile === "managed" : s.pendingThreadProfile === "managed"))
  const pendingManaged = useStore((s) => !s.threadId && s.pendingThreadProfile === "managed")
  const waiting = useStore((s) => s.pending.some((p) => p.threadId === s.threadId))
  const busySend = usePrefs((p) => p.busySend)
  const lang = usePrefs((p) => p.language)
  const area = useRef<HTMLTextAreaElement>(null); const file = useRef<HTMLInputElement>(null)
  const mountedRef = useRef(true)
  const currentKeyRef = useRef(draftKey)
  currentKeyRef.current = draftKey
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const prevDraftKey = useRef(draftKey)
  useEffect(() => {
    if (prevDraftKey.current !== draftKey) {
      prevDraftKey.current = draftKey
      setText(getComposerDraft(draftKey))
    }
  }, [draftKey])
  // Excel 必须先确认读取方式（工作表、表头）才能开始研究；后端同样会拒绝。解析完成后按 workspaceId:path:modifiedAt 自动弹出一次。
  const [confirming, setConfirming] = useState<{ ws: string; name: string }>()
  const activeConfirming = confirming && confirming.ws === workspaceId ? confirming.name : undefined
  const activeFailedFile = failedFile && failedFile.ws === workspaceId && inputs.some((f) => f.path === failedFile.path && f.read?.status === "failed") ? failedFile : undefined
  const activeRemoving = removing && removing.ws === workspaceId ? removing.path : undefined
  const profilingFiles = inputs.filter((f) => f.read?.status === "profiling")
  const failedFiles = inputs.filter((f) => f.read?.status === "failed")
  const needsConfirmFiles = inputs.filter((f) => f.read?.status === "needs_confirmation")
  const hasBlockingRead = profilingFiles.length > 0 || failedFiles.length > 0 || needsConfirmFiles.length > 0
  useEffect(() => {
    setConfirming(undefined)
    setFailedFile(undefined)
    setRemoving(undefined)
    if (file.current) file.current.value = ""
  }, [workspaceId])
  useEffect(() => {
    if (!workspaceId || activeConfirming) return
    const next = inputs.find((f) => f.read?.status === "needs_confirmation" && !hasPromptedReadConfirm(workspaceId, f.path, f.modifiedAt))
    if (next) {
      markReadConfirmPrompted(workspaceId, next.path, next.modifiedAt)
      setConfirming({ ws: workspaceId, name: next.path })
    }
  }, [workspaceId, inputs, activeConfirming])
  useEffect(() => { const a = area.current; if (a) { a.style.height = "auto"; a.style.height = Math.min(a.scrollHeight, 240) + "px"; a.style.overflowY = a.scrollHeight > 240 ? "auto" : "hidden" } }, [text]) // 没超过最大高度就不出滚动条（之前单行也会露出一条滚动条）
  useEffect(() => { if (draft !== undefined) { setText(draft); saveComposerDraft(draftKey, draft); setDraft(undefined); setTimeout(() => { const a = area.current; if (a) { a.focus(); a.setSelectionRange(a.value.length, a.value.length) } }, 0) } }, [draft, draftKey])

  const hasContent = text.trim().length > 0 || composerImages.length > 0

  const handleFiles = (files: File[]) => {
    const imgs = files.filter(isImageFile)
    const dataFiles = files.filter((f) => !isImageFile(f))
    if (imgs.length) void attachImages(imgs)
    if (dataFiles.length) void upload(dataFiles)
  }

  const submit = async (overrideBusy?: BusySend) => {
    const t = text.trim()
    const imgs = composerImages.map((i) => i.dataUrl)
    if ((!t && !imgs.length) || busy || !ready || uploading.length || (running && waiting) || (!running && hasBlockingRead)) return
    if (!running && modelConfigured === false) { openSettings(); return }
    const action = overrideBusy ?? busySend
    const submitKey = draftKey
    setBusy(true); setText(""); clearComposerDraft(submitKey); clearAttachedImages()
    try {
      const mode = isManaged ? "default" : undefined
      if (!running) await send(t, mode, imgs)
      else if (action === "queue") await enqueueTurn(t, mode, imgs)
      else await steer(t, imgs)
    } catch {
      const hadDraft = !!getComposerDraft(submitKey)
      if (t && !hadDraft) saveComposerDraft(submitKey, t)
      if (mountedRef.current && currentKeyRef.current === submitKey) {
        if (t) setText((cur) => (cur ? cur : t))
        if (imgs.length && !hadDraft) restoreAttachedImages(imgs)
      } else if (getCurrentComposerDraftKey() === submitKey) {
        if (t && !hadDraft) setDraft(t)
        if (imgs.length && !hadDraft) restoreAttachedImages(imgs)
      }
    } finally { if (mountedRef.current) { setBusy(false); area.current?.focus() } }
  }
  const placeholder = uploading.length
    ? tr(lang, "正在上传数据，完成后即可发送", "Uploading data, send will be enabled once complete")
    : !running && profilingFiles.length
      ? tr(lang, "正在解析数据…", "Parsing data…")
      : !running && failedFiles.length
        ? tr(lang, "数据解析失败，点击上方标红文件查看原因或移除", "Failed to parse data; click the highlighted file above to inspect or remove it")
        : !running && needsConfirmFiles.length
          ? tr(lang, "先确认数据读取方式：点上面标着“待确认”的文件", "Confirm how to read the Excel file tagged above first")
          : waiting
            ? tr(lang, "先处理上面等你决定的事", "Respond to the pending decision above first")
            : running
              ? busySend === "queue"
                ? tr(lang, "输入下一步问题，本轮结束后自动发送（⌘/Ctrl+Enter 立即补充）", "Queue next prompt for after this step (⌘/Ctrl+Enter to steer now)")
                : tr(lang, "补充或纠正，模型会在下一步看到（⌘/Ctrl+Enter 排队发送）", "Steer or clarify for the next step (⌘/Ctrl+Enter to queue)")
              : pendingManaged
                ? tr(lang, "描述要分析的数据与设定，将按严格受管流程确认后执行", "Describe data and specification for managed confirmation & run")
                : planMode && !isManaged
                  ? tr(lang, "描述研究问题，模型会先给出方案等你确认", "Describe your research question to draft a plan first")
                  : inputs.length
                    ? tr(lang, "描述你想对这份数据做什么", "Describe what you want to analyze on this data")
                    : tr(lang, "描述研究问题，或先添加数据", "Describe your research question, or add data first")
  const sendLabel = running
    ? busySend === "queue"
      ? tr(lang, "排队发送", "Queue message")
      : tr(lang, "发送补充", "Send follow-up")
    : tr(lang, "发送", "Send")
  return (
    <div className={`rounded-3xl border bg-card shadow-card transition-colors focus-within:border-line-strong ${isManaged && !running ? "border-ok/40" : planMode && !running ? "border-accent/40" : "border-line"}`}>
      {queued.length && threadId ? (
        <div role="region" aria-label={tr(lang, "待发队列", "Queued messages")} className="rounded-t-[23px] border-b border-line/80 bg-sunk/55 px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2 text-[11.5px] text-mute">
            <span className="inline-flex items-center gap-1.5 font-medium text-soft">
              <Clock size={12} aria-hidden className="text-accent" />
              {tr(lang, `待发队列 · ${queued.length} 条`, `Queued · ${queued.length}`)}
            </span>
            <span>{running ? tr(lang, "本轮完成后自动依次发出", "Sends automatically when current run completes") : tr(lang, "可点击立即发送或编辑", "Send now or edit")}</span>
          </div>
          <ul className="space-y-1">
            {queued.map((item, idx) => (
              <li key={item.id} className="flex items-center gap-1.5 rounded-lg border border-line/70 bg-card/80 px-2.5 py-1 text-xs">
                <span className="num shrink-0 text-[11px] text-mute">{idx + 1}.</span>
                {item.images?.length ? <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-sunk px-1 py-px text-[10.5px] text-mute"><ImageIcon size={10} aria-hidden />{item.images.length}</span> : null}
                <span className="min-w-0 flex-1 truncate text-ink" title={item.text || tr(lang, "图片消息", "Image prompt")}>{item.text || tr(lang, "图片消息", "Image prompt")}</span>
                {running && !waiting ? (
                  <button type="button" onClick={() => void steerQueuedNow(threadId, item.id)}
                    title={tr(lang, "转为运行中补充，立即送入当前步骤", "Send immediately as an active follow-up")}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent-soft">
                    <CornerDownLeft size={11} aria-hidden />{tr(lang, "立即补充", "Steer")}
                  </button>
                ) : !running && !waiting && idx === 0 ? (
                  <button type="button" onClick={() => void sendNextQueuedNow(threadId)}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent-soft">
                    <Play size={11} aria-hidden />{tr(lang, "立即发送", "Send")}
                  </button>
                ) : null}
                <button type="button" aria-label={tr(lang, "编辑排队内容", "Edit queued message")} onClick={() => {
                  const popped = editQueued(threadId, item.id)
                  if (popped !== undefined) {
                    if (popped.text) {
                      const next = text.trim() ? `${text}\n${popped.text}` : popped.text
                      setText(next)
                      saveComposerDraft(draftKey, next)
                    }
                    if (popped.images?.length) restoreAttachedImages(popped.images)
                    setTimeout(() => { const a = area.current; if (a) { a.focus(); a.setSelectionRange(a.value.length, a.value.length) } }, 0)
                  }
                }}
                  className="grid size-5 shrink-0 place-items-center rounded text-mute hover:bg-hover hover:text-ink">
                  <Pencil size={11} aria-hidden />
                </button>
                <button type="button" aria-label={tr(lang, "移除排队内容", "Remove queued message")} onClick={() => removeQueued(threadId, item.id)}
                  className="grid size-5 shrink-0 place-items-center rounded text-mute hover:bg-hover hover:text-ink">
                  <X size={12} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {inputs.length || uploading.length ? (
        <div className="thin-scroll flex gap-1.5 overflow-x-auto px-3 pt-2.5">
          {inputs.map((f) => (
            <span key={f.path} title={f.path} className={chip}>
              <FileSpreadsheet size={13} className="shrink-0" />
              <button type="button" onClick={() => openCanvas("data")} title="点击查看数据画像" className="min-w-0 truncate text-left hover:text-ink">{f.path}</button>
              {f.read?.status === "profiling" ? <span className="flex shrink-0 items-center gap-1 text-mute"><LoaderCircle size={12} className="spin" />解析中</span> : null}
              {f.read?.status === "needs_confirmation" ? <button type="button" onClick={() => { if (workspaceId) setConfirming({ ws: workspaceId, name: f.path }) }} className="flex shrink-0 items-center gap-0.5 rounded bg-warn-soft px-1 font-medium text-warn"><AlertTriangle size={11} />待确认</button> : null}
              {f.read?.status === "confirmed" ? <button type="button" aria-label={`查看读取方式：${f.path}`} title={`已确认读取方式（工作表「${f.read.sheet}」），点击查看或修改`} onClick={() => { if (workspaceId) setConfirming({ ws: workspaceId, name: f.path }) }} className="shrink-0 text-ok"><CheckCircle2 size={12} /></button> : null}
              {f.read?.status === "failed" ? (
                <button
                  type="button"
                  onClick={() => { if (workspaceId) setFailedFile({ ws: workspaceId, path: f.path, error: f.read?.error }) }}
                  title={tidyPaths(f.read.error ?? "") || tr(lang, "查看无法读取原因", "Inspect read error")}
                  className="flex shrink-0 items-center gap-0.5 rounded bg-danger-soft px-1 font-medium text-danger hover:opacity-85"
                >
                  <AlertTriangle size={11} aria-hidden />{tr(lang, "无法读取", "Unreadable")}
                </button>
              ) : null}
              <button type="button" aria-label={`移除数据：${f.path}`} onClick={() => { if (workspaceId) setRemoving({ ws: workspaceId, path: f.path }) }} className="-mr-0.5 shrink-0 rounded text-mute hover:text-ink"><X size={12} /></button>
            </span>
          ))}
          {uploading.map((n, i) => <span key={n + i} className={chip}><LoaderCircle size={13} className="spin shrink-0" /><span className="truncate">{n}</span></span>)}
        </div>
      ) : null}
      {composerImages.length ? (
        <div className="flex flex-wrap gap-2 px-3 pt-2.5" aria-label={tr(lang, "待发送图片", "Attached images")}>
          {composerImages.map((img) => (
            <div key={img.id} className="group relative size-14 overflow-hidden rounded-xl border border-line bg-sunk">
              <img src={img.dataUrl} alt={img.name} className="size-full object-cover" />
              <button
                type="button"
                aria-label={tr(lang, `移除图片：${img.name}`, `Remove image: ${img.name}`)}
                onClick={() => removeAttachedImage(img.id)}
                className="absolute top-0.5 right-0.5 grid size-5 place-items-center rounded-full bg-bg/85 text-ink shadow-xs hover:bg-bg"
              >
                <X size={11} aria-hidden />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <textarea ref={area} rows={1} autoFocus={autoFocus} value={text} aria-label={tr(lang, "研究问题", "Research question")} placeholder={placeholder}
        onChange={(e) => { const v = e.target.value; setText(v); saveComposerDraft(draftKey, v) }}
        onPaste={(e) => {
          const files = [...(e.clipboardData?.files ?? [])].filter(isImageFile)
          if (files.length) {
            if (!e.clipboardData?.getData("text/plain")) e.preventDefault()
            void attachImages(files)
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            const alt: BusySend = busySend === "queue" ? "steer" : "queue"
            void submit(e.metaKey || e.ctrlKey ? alt : busySend)
          }
        }}
        className="ks-composer-input block w-full resize-none bg-transparent px-4 pt-3 pb-1.5 text-[15px] leading-relaxed outline-none placeholder:text-mute" />
      <div className="relative flex items-center gap-1 px-2 pb-2">
        <input ref={file} type="file" multiple hidden accept=".csv,.tsv,.xlsx,.xls,.dta,.parquet,.txt,.json,.png,.jpg,.jpeg,.webp,.gif" onChange={(e) => { const picked = [...(e.target.files ?? [])]; e.currentTarget.value = ""; if (picked.length) handleFiles(picked) }} />
        <button aria-label={tr(lang, "上传数据", "Upload data")} title={tr(lang, "添加数据或图片（也可以拖进窗口或直接粘贴截图）", "Add data or images (drag & drop or paste)")} onClick={() => file.current?.click()} className="grid size-8 place-items-center rounded-lg text-soft hover:bg-hover hover:text-ink"><Plus size={17} /></button>
        {!running && !isManaged ? (
          <button aria-pressed={planMode} title={tr(lang, "先出方案：模型先给出识别策略、样本和设定，你确认后再执行", "Draft an identification & specification plan before running")} onClick={() => { if (!planMode) setPendingThreadProfile("free"); setPlanMode(!planMode) }}
            className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] ${planMode ? "bg-accent-soft font-medium text-accent" : "text-soft hover:bg-hover hover:text-ink"}`}>
            <ListChecks size={15} />{tr(lang, "先出方案", "Plan first")}
          </button>
        ) : null}
        <span className="ml-auto" />
        <ContextWindowRing />
        <ModelChip />
        {running ? <button aria-label={tr(lang, "停止", "Stop")} title={tr(lang, "停止本轮研究", "Stop current run")} onClick={() => void stop()} className="grid size-8 place-items-center rounded-full border border-line text-ink hover:bg-hover"><Square size={11} fill="currentColor" /></button> : null}
        {!running || hasContent ? (
          <button aria-label={sendLabel} title={running ? (busySend === "queue" ? tr(lang, "加入待发队列（⌘/Ctrl+Enter 立即补充）", "Add to queue (⌘/Ctrl+Enter to steer now)") : tr(lang, "发送补充（⌘/Ctrl+Enter 排队发送）", "Send follow-up (⌘/Ctrl+Enter to queue)")) : sendLabel}
            disabled={!hasContent || busy || !ready || uploading.length > 0 || (running && waiting) || (!running && hasBlockingRead)} onClick={() => void submit()}
            className="grid size-8 place-items-center rounded-full bg-ink text-bg transition-opacity hover:opacity-85 disabled:opacity-25">
            {running && busySend === "queue" ? <Clock size={15} /> : <ArrowUp size={17} />}
          </button>
        ) : null}
      </div>
      {activeConfirming ? <ReadConfirm name={activeConfirming} onClose={() => setConfirming(undefined)} /> : null}
      {activeFailedFile ? <FailedReadDialog path={activeFailedFile.path} error={activeFailedFile.error} lang={lang} onClose={() => setFailedFile(undefined)} /> : null}
      {activeRemoving ? <Dialog title={`移除「${activeRemoving}」？`} message="文件会从本工作区的输入目录移除。已有研究的程序如果读取它，重跑时会失败。" confirm="移除" danger onSubmit={() => removeInput(activeRemoving)} onClose={() => setRemoving(undefined)} /> : null}
    </div>
  )
}
