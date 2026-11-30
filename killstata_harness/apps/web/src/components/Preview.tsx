import { ArrowLeft, Check, Copy, Download, Maximize2, Minimize2, RotateCw, X } from "lucide-react"
import { isValidElement, useEffect, useState, type ReactNode } from "react"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { parseArFResultText, type ArFResult } from "../../../../packages/contract/src/arci"
import { ArFResultView } from "./ArFResultView"

export const MAX_PREVIEW_BYTES = 300_000
export const NUMERIC_CELL_RE = /^\s*[+-]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?%?(?:\s*\([^)]+\))?\s*$/

export const previewKind = (p: string): "image" | "markdown" | "csv" | "text" | null => {
  const e = p.toLowerCase().split(".").pop() ?? ""
  if (["png", "jpg", "jpeg", "gif", "svg", "webp"].includes(e)) return "image"
  if (["md", "markdown"].includes(e)) return "markdown"
  if (["csv", "tsv"].includes(e)) return "csv"
  if (["txt", "log", "json", "py", "r", "do", "tex", "toml", "yaml", "yml"].includes(e)) return "text"
  return null
}

/** 解析 CSV（支持引号与转义），只取前 maxRows 行。 */
export function parseCsv(text: string, delimiter = ",", maxRows = 200): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ""; let quoted = false
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const c = text[i]!
    if (quoted) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++ } else quoted = false } else cell += c }
    else if (c === '"') quoted = true
    else if (c === delimiter) { row.push(cell); cell = "" }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = "" }
    else cell += c
  }
  if ((cell || row.length) && rows.length < maxRows) { row.push(cell); rows.push(row) }
  return rows
}

/** 流式读取响应体，最多保留 maxBytes 字节；一旦超过立即 cancel() 停止继续下载。 */
export async function readResponseUpTo(res: Response, maxBytes = MAX_PREVIEW_BYTES): Promise<{ text: string; clipped: boolean }> {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    let clipped = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        if (total + value.byteLength > maxBytes) {
          const take = maxBytes - total
          if (take > 0) {
            chunks.push(value.subarray(0, take))
            total += take
          }
          clipped = true
          await reader.cancel().catch(() => {})
          break
        }
        chunks.push(value)
        total += value.byteLength
      }
    } finally {
      try { reader.releaseLock() } catch { /* stream already cancelled or released */ }
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { text: new TextDecoder("utf-8", { fatal: false }).decode(merged), clipped }
  }
  const buf = new Uint8Array(await res.arrayBuffer())
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(buf.slice(0, maxBytes)), clipped: buf.length > maxBytes }
}

function extractPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractPlainText).join("")
  if (isValidElement<{ children?: ReactNode }>(node)) return extractPlainText(node.props.children)
  return ""
}

const numeric = (s: string) => NUMERIC_CELL_RE.test(s)

export function MarkdownPreview({ text, resources }: { text: string; resources?: Record<string, string> }) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
      components={{
        td: ({ children, className, style, node: _node, ...props }) => {
          const isNum = !style?.textAlign && NUMERIC_CELL_RE.test(extractPlainText(children))
          const merged = [className, isNum ? "text-right num" : ""].filter(Boolean).join(" ")
          const mergedStyle = isNum ? { ...style, textAlign: "right" as const } : style
          return <td {...props} style={mergedStyle} className={merged || undefined}>{children}</td>
        },
        ...(resources ? {
          img: ({ src, alt }) => {
            const approved = src && Object.hasOwn(resources, src) ? resources[src] : undefined
            return typeof approved === "string" ? <img src={approved} alt={alt ?? ""} /> : <span className="text-mute">图片未包含在报告中</span>
          },
        } : {}),
      }}
    >
      {text}
    </Markdown>
  )
}

export function Preview({ title, url, downloadUrl, resources, imageWidth, expanded, onToggleExpand, onBack, onClose }: {
  title: string; url: string; downloadUrl: string; resources?: Record<string, string>; imageWidth?: number
  expanded?: boolean; onToggleExpand?: () => void; onBack: () => void; onClose: () => void
}) {
  const kind = previewKind(title)
  const scope = JSON.stringify([url, kind])
  const [content, setContent] = useState<{ scope: string; text?: string; error?: string; clipped: boolean }>()
  const shown = content?.scope === scope ? content : undefined, text = shown?.text, err = shown?.error, clipped = !!shown?.clipped
  const [fullSize, setFullSize] = useState(false)
  const [naturalWidth, setNaturalWidth] = useState<number | undefined>(imageWidth)
  const [imgError, setImgError] = useState(false)
  const [imgAttempt, setImgAttempt] = useState(0)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setContent(undefined); setFullSize(false); setNaturalWidth(imageWidth); setImgError(false); setImgAttempt(0); setCopied(false)
    if (!kind || kind === "image") return
    const c = new AbortController()
    fetch(url, { signal: c.signal }).then(async (r) => {
      if (!r.ok) throw new Error(`无法读取（${r.status}）`)
      const out = await readResponseUpTo(r, MAX_PREVIEW_BYTES)
      if (!c.signal.aborted) setContent({ scope, text: out.text, clipped: out.clipped })
    }).catch((e) => { if (!c.signal.aborted && e.name !== "AbortError") setContent({ scope, error: String(e.message ?? e), clipped: false }) })
    return () => c.abort()
  }, [url, kind, imageWidth])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(timer)
  }, [copied])

  let arF: ArFResult | undefined
  if (!clipped && text !== undefined && /\.json$/i.test(title)) {
    try { arF = parseArFResultText(text) } catch { /* 普通、无效或未完整读取的JSON仍保留原文预览。 */ }
  }
  const rawRows = kind === "csv" && text !== undefined ? parseCsv(text, title.toLowerCase().endsWith(".tsv") ? "\t" : ",", 201) : []
  const hasMoreCsvRows = rawRows.length > 200
  const rows = hasMoreCsvRows ? rawRows.slice(0, 200) : rawRows
  const resolvedImageWidth = naturalWidth ?? imageWidth
  const canToggleImageSize = kind === "image" && !imgError && typeof resolvedImageWidth === "number" && resolvedImageWidth > 0
  const canCopy = !!kind && kind !== "image" && text !== undefined && !err

  const copyContent = async () => {
    if (text === undefined) return
    try {
      await navigator.clipboard?.writeText(text)
      setCopied(true)
    } catch { /* 无剪贴板权限时静默忽略 */ }
  }

  return (
    <div className="flex h-full flex-col bg-paper">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-line px-2">
        <button type="button" aria-label="返回" onClick={onBack} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-panel hover:text-ink"><ArrowLeft size={16} /></button>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={title}>{title}</span>
        {canToggleImageSize ? (
          <button type="button" aria-label={fullSize ? "适应面板宽度" : "按原图大小查看"} onClick={() => setFullSize(value => !value)} className="shrink-0 rounded-md px-2 py-1 text-xs text-soft hover:bg-panel hover:text-ink">
            {fullSize ? "适应宽度" : "原图尺寸"}
          </button>
        ) : null}
        {canCopy ? (
          <button type="button" aria-label={copied ? "已复制" : "复制"} onClick={() => void copyContent()} className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-soft hover:bg-panel hover:text-ink">
            {copied ? <Check size={13} aria-hidden className="text-ok" /> : <Copy size={13} aria-hidden />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        ) : null}
        <a aria-label="下载" href={downloadUrl} download className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-panel hover:text-ink"><Download size={15} /></a>
        {onToggleExpand ? (
          <button type="button" aria-label={expanded ? "退出全屏" : "全屏查看"} aria-pressed={!!expanded} title={expanded ? "还原画布宽度" : "全屏查看画布"} onClick={onToggleExpand} className="hidden size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-panel hover:text-ink lg:grid">
            {expanded ? <Minimize2 size={15} aria-hidden /> : <Maximize2 size={15} aria-hidden />}
          </button>
        ) : null}
        <button type="button" aria-label="关闭面板" onClick={onClose} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-panel hover:text-ink"><X size={16} /></button>
      </div>
      <div tabIndex={0} aria-label={`预览内容：${title}`} className={`thin-scroll flex-1 overflow-auto outline-none ${kind === "csv" && text !== undefined && !err ? "" : "p-4"}`}>
        {!kind ? <p className="text-[13px] text-mute">这种格式暂不支持预览，请下载后查看。</p>
          : kind === "image" ? (
            imgError ? (
              <div role="alert" className="flex flex-col items-start gap-2 rounded-lg border border-line bg-card p-4 text-[13px] text-danger">
                <p>图片加载失败。</p>
                <button type="button" onClick={() => { setImgError(false); setImgAttempt(n => n + 1) }} className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink hover:bg-hover">
                  <RotateCw size={12} aria-hidden /><span>重试</span>
                </button>
              </div>
            ) : (
              <img
                key={`${url}:${imgAttempt}`}
                src={url}
                alt={title}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth
                  if (nw > 0) setNaturalWidth(nw)
                }}
                onError={() => setImgError(true)}
                style={fullSize && resolvedImageWidth ? { width: resolvedImageWidth, maxWidth: "none", height: "auto" } : undefined}
                className={fullSize && resolvedImageWidth ? "rounded-lg border border-line bg-white" : "max-h-[70vh] w-full rounded-lg border border-line bg-white object-contain"}
              />
            )
          )
          : err ? <p role="alert" className="text-[13px] text-danger">{err}</p>
          : text === undefined ? <p className="text-[13px] text-mute">正在读取…</p>
          : arF ? <ArFResultView result={arF} />
          : kind === "markdown" ? <div className="prose-ks"><MarkdownPreview text={text} resources={resources} /></div>
          : kind === "csv" ? (
            <table className="w-full border-collapse text-[12.5px] tabular-nums">
              <thead>
                <tr>
                  {(rows[0] ?? []).map((h, i) => (
                    <th key={i} className="sticky top-0 z-10 border-b border-line-strong bg-paper px-2.5 py-1.5 text-left font-semibold whitespace-nowrap">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(1).map((r, i) => (
                  <tr key={i}>
                    {r.map((c, j) => (
                      <td key={j} className={`border-b border-line px-2.5 py-1 whitespace-nowrap ${numeric(c) ? "text-right" : ""}`}>{c}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">{text}</pre>}
        {clipped ? <p className={`text-xs text-mute ${kind === "csv" ? "px-3 py-2" : "mt-2"}`}>文件较大，只显示了前 {MAX_PREVIEW_BYTES / 1000}KB。完整内容请下载。</p> : null}
        {kind === "csv" && hasMoreCsvRows ? <p className="px-3 py-2 text-xs text-mute">只显示前 200 行。</p> : null}
      </div>
    </div>
  )
}
