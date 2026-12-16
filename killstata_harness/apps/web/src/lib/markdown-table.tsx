import { Check, FileText } from "lucide-react"
import { useEffect, useRef, useState } from "react"

type HastPosition = {
  start?: { offset?: number }
  end?: { offset?: number }
}

function escapeTableCell(raw: string): string {
  return raw.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim()
}

function readCellMarkdown(cell: Element): string {
  let out = ""
  for (const child of Array.from(cell.childNodes)) {
    if (child.nodeType === 3) {
      out += child.textContent ?? ""
    } else if (child.nodeType === 1) {
      const el = child as Element
      if (el.classList.contains("katex")) {
        const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim()
        if (tex) {
          out += `$${tex}$`
          continue
        }
      }
      out += readCellMarkdown(el)
    }
  }
  return out
}

/** 从渲染后的 <table> DOM 反解单表 GFM Markdown（兜底，无 AST offset 时使用）。 */
export function extractTableMarkdownFromElement(table: HTMLTableElement | null): string {
  if (!table) return ""
  const rows = Array.from(table.querySelectorAll("tr"))
  if (rows.length === 0) return ""
  const matrix = rows.map((tr) => Array.from(tr.querySelectorAll("th, td")).map((cell) => escapeTableCell(readCellMarkdown(cell))))
  const header = matrix[0]
  if (!header || header.length === 0) return ""
  const sep = header.map(() => "---")
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...matrix.slice(1).map((r) => `| ${header.map((_, idx) => r[idx] ?? "").join(" | ")} |`),
  ]
  return lines.join("\n")
}

/** 从所属 Markdown 块中按 HAST 位置切出单表原文；缺失位置信息时回退 DOM 提取。 */
export function sliceSingleTableMarkdown(blockMarkdown: string | undefined, node: unknown, tableEl: HTMLTableElement | null): string {
  const pos = (node as { position?: HastPosition } | null | undefined)?.position
  const start = pos?.start?.offset
  const end = pos?.end?.offset
  if (typeof blockMarkdown === "string" && typeof start === "number" && typeof end === "number" && end > start && end <= blockMarkdown.length) {
    const sliced = blockMarkdown.slice(start, end).trim()
    if (sliced.includes("|")) return sliced
  }
  return extractTableMarkdownFromElement(tableEl)
}

/** Markdown 表格外层容器：悬浮或键盘聚焦时露出极简「复制 Word」按钮，零常驻视觉噪音。 */
export function MdTable({
  children,
  readOnly,
  blockMarkdown,
  node,
  ...rest
}: React.ComponentPropsWithoutRef<"table"> & {
  readOnly?: boolean
  blockMarkdown?: string
  node?: unknown
}) {
  const tableRef = useRef<HTMLTableElement>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [copied, setCopied] = useState(false)

  useEffect(() => () => {
    if (timerRef.current !== undefined) clearTimeout(timerRef.current)
  }, [])

  const copyTableWord = async () => {
    const md = sliceSingleTableMarkdown(blockMarkdown, node, tableRef.current)
    if (!md) return
    try {
      const { copyAsWord, markdownToWordHtml } = await import("../omml")
      await copyAsWord(markdownToWordHtml(md), md)
      setCopied(true)
      if (timerRef.current !== undefined) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => { setCopied(false); timerRef.current = undefined }, 1800)
    } catch { /* 剪贴板不可用时静默忽略 */ }
  }

  return (
    <div className="ks-table-block group/table relative my-2 max-w-full">
      {!readOnly ? (
        <button
          type="button"
          aria-label={copied ? "已复制表格为 Word" : "复制表格为 Word"}
          onClick={() => void copyTableWord()}
          className={`absolute top-1 right-1 z-10 inline-flex items-center gap-1 rounded-md border border-line bg-card/95 px-2 py-0.5 text-[11px] font-medium text-soft shadow-xs transition-opacity hover:bg-hover hover:text-ink focus:opacity-100 ${copied ? "opacity-100" : "opacity-0 group-hover/table:opacity-100 group-focus-within/table:opacity-100"}`}
        >
          {copied ? <Check size={11} aria-hidden className="text-ok" /> : <FileText size={11} aria-hidden />}
          <span>{copied ? "已复制" : "复制 Word"}</span>
        </button>
      ) : null}
      <table ref={tableRef} {...rest}>{children}</table>
    </div>
  )
}
