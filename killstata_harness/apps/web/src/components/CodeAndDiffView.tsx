import { Columns2, FileDiff, Rows3, UnfoldVertical } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { tidyPaths } from "../hygiene"
import {
  buildSideBySideRows, codeLanguageLabel, collapseDiffContext, computeLineDiff,
  detectCodeLanguage, splitCodeLines, tokenizeCodeLine,
  type CodeLang, type DiffChunk, type DiffLine, type SyntaxTokenKind,
} from "../lib/code-syntax-diff"

export type CodeCompareCandidate = { id: string; label: string; badge?: string; url: string }
export type CodeAndDiffViewProps = {
  title: string
  text: string
  currentClipped?: boolean
  compareCandidates?: ReadonlyArray<CodeCompareCandidate>
  initialCompare?: { label: string; text: string }
  defaultDiffMode?: boolean
}

const MAX_COMPARE_BYTES = 300_000
const INITIAL_COMPARE_ID = "__initial_compare__"
const CTRL_CHAR_RE = /[\u0000-\u001f\u007f]/
const CREDENTIAL_QUERY_RE = /(?:[?&#])(?:token|api[_-]?key|secret|credential)=/i
const FN_STYLE = { color: "color-mix(in srgb, var(--color-accent) 55%, var(--color-ok))" } as const
const TOKEN_CLASS: Record<SyntaxTokenKind, string> = {
  kw: "text-accent font-medium", str: "text-ok", num: "text-warn",
  comment: "text-mute italic", fn: "font-medium", op: "text-soft", plain: "text-ink",
}

function isSafeCompareUrl(raw: string): boolean {
  const s = raw.trim()
  if (!s || s.length > 2048 || !s.startsWith("/") || s.startsWith("//") || s.startsWith("/\\")) return false
  if (CTRL_CHAR_RE.test(s) || CREDENTIAL_QUERY_RE.test(s) || /(?:^|\/)\.\.(?:\/|$|%2f)|%2e%2e/i.test(s)) return false
  try {
    const u = new URL(s, "http://127.0.0.1")
    return u.origin === "http://127.0.0.1" && u.pathname.startsWith("/api/")
  } catch {
    return false
  }
}

async function readCompareResponse(res: Response, maxBytes = MAX_COMPARE_BYTES): Promise<{ text: string; clipped: boolean }> {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    let clipped = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value?.byteLength) continue
        if (total + value.byteLength > maxBytes) {
          const take = maxBytes - total
          if (take > 0) { chunks.push(value.subarray(0, take)); total += take }
          clipped = true
          await reader.cancel().catch(() => {})
          break
        }
        chunks.push(value); total += value.byteLength
      }
    } finally {
      try { reader.releaseLock() } catch { /* 流已释放 */ }
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
    return { text: new TextDecoder("utf-8", { fatal: false }).decode(merged), clipped }
  }
  const buf = new Uint8Array(await res.arrayBuffer())
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(buf.slice(0, maxBytes)), clipped: buf.length > maxBytes }
}

const diffRowTone = (kind: DiffLine["kind"]) => (kind === "add" ? "bg-ok-soft" : kind === "remove" ? "bg-danger-soft" : "")
const diffMarker = (kind: DiffLine["kind"]) =>
  kind === "add" ? { symbol: "+", cls: "text-ok font-semibold" }
    : kind === "remove" ? { symbol: "-", cls: "text-danger font-semibold" }
      : { symbol: " ", cls: "text-mute" }

function HighlightedLine({ line, lang }: { line: string; lang: CodeLang }) {
  const tokens = tokenizeCodeLine(line, lang)
  if (tokens.length === 0) return <span>{" "}</span>
  return (
    <>
      {tokens.map((tok, idx) => (
        <span key={idx} className={TOKEN_CLASS[tok.kind]} style={tok.kind === "fn" ? FN_STYLE : undefined}>
          {tok.text}
        </span>
      ))}
    </>
  )
}

function ExpandChunkRow({ count, onExpand }: { count: number; onExpand: () => void }) {
  return (
    <div className="border-y border-line bg-sunk/80 px-2 py-1">
      <button
        type="button"
        onClick={onExpand}
        className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-[11px] font-medium text-soft hover:bg-hover hover:text-ink"
      >
        <UnfoldVertical size={12} aria-hidden />
        <span>展开隐藏的 {count} 行</span>
      </button>
    </div>
  )
}

function UnifiedDiffBody({ chunks, expanded, onExpand }: {
  chunks: readonly DiffChunk[]; expanded: ReadonlySet<number>; onExpand: (startIndex: number) => void
}) {
  return (
    <div className="min-w-max">
      {chunks.map((chunk) => {
        if (chunk.kind === "collapsed" && !expanded.has(chunk.startIndex)) {
          return <ExpandChunkRow key={`c-${chunk.startIndex}`} count={chunk.count} onExpand={() => onExpand(chunk.startIndex)} />
        }
        return (
          <div key={`l-${chunk.startIndex}`}>
            {chunk.lines.map((item, idx) => {
              const m = diffMarker(item.kind)
              return (
                <div key={chunk.startIndex + idx} className={`flex whitespace-pre px-2 ${diffRowTone(item.kind)}`}>
                  <span className="num w-9 shrink-0 select-none pr-2 text-right text-mute">{item.oldLine ?? ""}</span>
                  <span className="num w-9 shrink-0 select-none pr-2 text-right text-mute">{item.newLine ?? ""}</span>
                  <span className={`w-4 shrink-0 select-none ${m.cls}`}>{m.symbol}</span>
                  <span className="text-ink">{item.text || " "}</span>
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}

function SplitDiffCell({ item, side, bordered }: { item: DiffLine | null; side: "left" | "right"; bordered?: boolean }) {
  const m = item ? diffMarker(item.kind) : { symbol: " ", cls: "text-mute" }
  const lineNo = side === "left" ? item?.oldLine : item?.newLine
  return (
    <div className={`flex min-w-0 px-2 ${bordered ? "border-r border-line" : ""} ${item ? diffRowTone(item.kind) : "bg-sunk/40"}`}>
      <span className="num w-9 shrink-0 select-none pr-2 text-right text-mute">{lineNo ?? ""}</span>
      <span className={`w-4 shrink-0 select-none ${m.cls}`}>{m.symbol}</span>
      <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] text-ink">{item ? (item.text || " ") : " "}</span>
    </div>
  )
}

function SplitDiffBody({ chunks, expanded, leftTitle, rightTitle, onExpand }: {
  chunks: readonly DiffChunk[]; expanded: ReadonlySet<number>; leftTitle: string; rightTitle: string; onExpand: (startIndex: number) => void
}) {
  return (
    <div className="min-w-[540px]">
      <div className="grid grid-cols-2 border-b border-line bg-sunk text-[11px] text-soft">
        <div className="truncate border-r border-line px-2.5 py-1" title={leftTitle}>{leftTitle}</div>
        <div className="truncate px-2.5 py-1 font-medium text-ink" title={rightTitle}>{rightTitle}</div>
      </div>
      {chunks.map((chunk) => {
        if (chunk.kind === "collapsed" && !expanded.has(chunk.startIndex)) {
          return <ExpandChunkRow key={`sc-${chunk.startIndex}`} count={chunk.count} onExpand={() => onExpand(chunk.startIndex)} />
        }
        return (
          <div key={`sl-${chunk.startIndex}`}>
            {buildSideBySideRows(chunk.lines).map((row, rIdx) => (
              <div key={`${chunk.startIndex}-${rIdx}`} className="grid grid-cols-2 border-b border-line/40 last:border-b-0">
                <SplitDiffCell item={row.left} side="left" bordered />
                <SplitDiffCell item={row.right} side="right" />
              </div>
            ))}
          </div>
        )
      })}
    </div>
  )
}

export function CodeAndDiffView({
  title, text, currentClipped = false, compareCandidates, initialCompare, defaultDiffMode = false,
}: CodeAndDiffViewProps) {
  const lang = useMemo(() => detectCodeLanguage(title), [title])
  const langLabel = useMemo(() => codeLanguageLabel(lang, title), [lang, title])
  const codeLines = useMemo(() => splitCodeLines(text), [text])

  const options = useMemo<ReadonlyArray<CodeCompareCandidate>>(() => {
    const out: CodeCompareCandidate[] = []
    const seen = new Set<string>([INITIAL_COMPARE_ID])
    if (initialCompare) out.push({ id: INITIAL_COMPARE_ID, label: initialCompare.label, url: "" })
    if (compareCandidates) {
      for (const item of compareCandidates) {
        if (!item.id || seen.has(item.id) || !isSafeCompareUrl(item.url)) continue
        seen.add(item.id)
        out.push(item)
      }
    }
    return out
  }, [initialCompare, compareCandidates])

  const canCompare = options.length > 0
  const [diffModeState, setDiffModeState] = useState<{ title: string; on: boolean }>(() => ({ title, on: Boolean(defaultDiffMode) }))
  const [diffLayout, setDiffLayout] = useState<"unified" | "split">("unified")
  const [selectedId, setSelectedId] = useState(() => options[0]?.id ?? "")
  const [expanded, setExpanded] = useState<{ scope: string; indices: Set<number> }>(() => ({ scope: "", indices: new Set() }))
  const [remoteState, setRemoteState] = useState<{ key: string; text?: string; clipped?: boolean; error?: string }>()

  const activeDiffMode = (diffModeState.title === title ? diffModeState.on : Boolean(defaultDiffMode)) && canCompare
  const effectiveSelectedId = options.some((opt) => opt.id === selectedId) ? selectedId : (options[0]?.id ?? "")
  const selectedOption = options.find((opt) => opt.id === effectiveSelectedId)
  const isInitialSelected = effectiveSelectedId === INITIAL_COMPARE_ID && Boolean(initialCompare)
  const fetchKey = !activeDiffMode || isInitialSelected || !selectedOption?.url ? "" : `${selectedOption.id}\0${selectedOption.url}`

  useEffect(() => {
    if (!fetchKey || !selectedOption?.url) return
    const controller = new AbortController()
    fetch(selectedOption.url, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`无法读取对比文件（${res.status}）`)
        const out = await readCompareResponse(res, MAX_COMPARE_BYTES)
        if (!controller.signal.aborted) setRemoteState({ key: fetchKey, text: out.text, clipped: out.clipped })
      })
      .catch((err: unknown) => {
        const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : ""
        if (!controller.signal.aborted && name !== "AbortError") {
          const msg = err && typeof err === "object" && "message" in err ? String((err as { message?: unknown }).message) : String(err)
          setRemoteState({ key: fetchKey, error: tidyPaths(msg) })
        }
      })
    return () => controller.abort()
  }, [fetchKey, selectedOption?.url])

  const remoteMatched = fetchKey && remoteState?.key === fetchKey ? remoteState : undefined
  const loadingCompare = Boolean(fetchKey && !remoteMatched)
  const compareError = remoteMatched?.error
  const compareClipped = Boolean(remoteMatched?.clipped)
  const compareText = isInitialSelected ? initialCompare?.text : remoteMatched?.text

  const diffResult = useMemo(
    () => (activeDiffMode && compareText !== undefined ? computeLineDiff(compareText, text) : undefined),
    [activeDiffMode, compareText, text],
  )
  const diffChunks = useMemo(() => (diffResult ? collapseDiffContext(diffResult.lines, 3) : []), [diffResult])

  const expandScope = `${title}\0${effectiveSelectedId}\0${text.length}\0${compareText?.length ?? -1}`
  const expandedIndices = expanded.scope === expandScope ? expanded.indices : new Set<number>()
  const expandChunk = (startIndex: number) => {
    setExpanded((prev) => {
      const next = prev.scope === expandScope ? new Set(prev.indices) : new Set<number>()
      next.add(startIndex)
      return { scope: expandScope, indices: next }
    })
  }
  const identical = Boolean(diffResult && diffResult.added === 0 && diffResult.removed === 0 && !diffResult.truncated && !compareClipped && !currentClipped)

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-2 p-3">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-sunk px-2.5 py-1.5 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink shadow-card">{langLabel}</span>
          <span className="num text-[11px] text-mute">共 {codeLines.length} 行</span>
        </div>
        {canCompare ? (
          <button
            type="button"
            aria-pressed={activeDiffMode}
            onClick={() => setDiffModeState({ title, on: !activeDiffMode })}
            className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11.5px] font-medium transition-colors ${activeDiffMode ? "border-accent/40 bg-accent-soft text-accent" : "border-line bg-card text-soft hover:bg-hover hover:text-ink"}`}
          >
            <FileDiff size={12} aria-hidden />
            <span>对比版本</span>
          </button>
        ) : null}
      </div>

      {activeDiffMode ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-card px-2.5 py-1.5 text-xs">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="shrink-0 text-[11px] text-mute">对比</span>
              <select
                aria-label="选择对比文件"
                value={effectiveSelectedId}
                onChange={(e) => setSelectedId(e.target.value)}
                className="h-7 min-w-0 max-w-full flex-1 rounded-md border border-line bg-sunk px-2 text-xs text-ink sm:max-w-[260px]"
              >
                {options.map((opt) => (
                  <option key={opt.id} value={opt.id}>{opt.badge ? `${opt.label}（${opt.badge}）` : opt.label}</option>
                ))}
              </select>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {diffResult ? (
                <div className="flex items-center gap-1.5 font-mono text-[11px] num" aria-label="增删统计">
                  <span className="rounded bg-ok-soft px-1.5 py-0.5 font-medium text-ok">+{diffResult.added}</span>
                  <span className="rounded bg-danger-soft px-1.5 py-0.5 font-medium text-danger">-{diffResult.removed}</span>
                </div>
              ) : null}
              <div role="group" aria-label="对比视图" className="inline-flex rounded-md border border-line bg-sunk p-0.5">
                <button
                  type="button"
                  aria-pressed={diffLayout === "unified"}
                  onClick={() => setDiffLayout("unified")}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${diffLayout === "unified" ? "bg-card text-ink shadow-card" : "text-soft hover:text-ink"}`}
                >
                  <Rows3 size={11} aria-hidden />
                  <span>统一</span>
                </button>
                <button
                  type="button"
                  aria-pressed={diffLayout === "split"}
                  onClick={() => setDiffLayout("split")}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${diffLayout === "split" ? "bg-card text-ink shadow-card" : "text-soft hover:text-ink"}`}
                >
                  <Columns2 size={11} aria-hidden />
                  <span>并排</span>
                </button>
              </div>
            </div>
          </div>

          {compareError ? (
            <p role="alert" className="shrink-0 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">{compareError}</p>
          ) : loadingCompare ? (
            <p className="shrink-0 rounded-lg border border-line bg-sunk px-3 py-6 text-center text-xs text-mute">正在读取对比文件…</p>
          ) : !diffResult ? null : identical ? (
            <p className="shrink-0 rounded-lg border border-line bg-sunk px-3 py-6 text-center text-xs text-soft">两个文件内容完全一致</p>
          ) : (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5">
              {diffResult.truncated || compareClipped || currentClipped ? (
                <p className="shrink-0 rounded-md border border-warn/30 bg-warn-soft px-2.5 py-1.5 text-[11.5px] text-warn">
                  文件内容较长，已安全截断并启用简化对比，完整差异请下载后查看。
                </p>
              ) : null}
              <div
                tabIndex={0}
                role="region"
                aria-label={`版本对比：${title}`}
                className="thin-scroll min-h-0 flex-1 overflow-auto rounded-lg border border-line bg-card font-mono text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {diffLayout === "unified" ? (
                  <UnifiedDiffBody chunks={diffChunks} expanded={expandedIndices} onExpand={expandChunk} />
                ) : (
                  <SplitDiffBody
                    chunks={diffChunks} expanded={expandedIndices}
                    leftTitle={selectedOption?.label ?? "基准"} rightTitle={title} onExpand={expandChunk}
                  />
                )}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div
          tabIndex={0}
          role="region"
          aria-label={`代码预览：${title}`}
          className="thin-scroll min-h-0 flex-1 overflow-auto rounded-lg border border-line bg-sunk py-2 font-mono text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {codeLines.length === 0 ? (
            <p className="px-3 py-4 text-center font-sans text-xs text-mute">文件内容为空</p>
          ) : (
            <div className="min-w-max">
              {codeLines.map((line, idx) => (
                <div key={idx} className="flex whitespace-pre px-2.5 hover:bg-hover/40">
                  <span className="num w-10 shrink-0 select-none pr-3 text-right text-mute">{idx + 1}</span>
                  <span className="min-w-0 flex-1"><HighlightedLine line={line} lang={lang} /></span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
