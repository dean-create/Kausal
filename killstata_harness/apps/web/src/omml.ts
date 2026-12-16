// Markdown / 模型结果一键按 Word 格式复制：学术三线表 + 原生可编辑 OMML 公式，严格转义不可信内容。
import katex from "katex"
import type { SavedResult } from "../../../packages/contract/src"
import { escapeCurrencyDollars, splitMarkdownMath } from "./math"

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

export function escapeHtml(raw: string): string {
  return raw.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]!)
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : ""
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : ""
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

type XmlNode =
  | { kind: "text"; text: string }
  | { kind: "elem"; tag: string; attrs: Record<string, string>; children: XmlNode[] }

function parseSimpleXml(xml: string): XmlNode | null {
  const root: XmlNode = { kind: "elem", tag: "__root__", attrs: {}, children: [] }
  const stack: Extract<XmlNode, { kind: "elem" }>[] = [root]
  const tokenRe = /<(\/?)([A-Za-z0-9_:-]+)((?:\s+[A-Za-z0-9_:-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>|([^<]+)/g
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(xml)) !== null) {
    const top = stack.at(-1)!
    if (m[5] !== undefined) {
      const text = decodeXmlEntities(m[5])
      if (text) top.children.push({ kind: "text", text })
      continue
    }
    const closing = m[1] === "/"
    const rawTag = m[2]!
    const tag = rawTag.includes(":") ? rawTag.split(":").pop()! : rawTag
    const attrStr = m[3] ?? ""
    const selfClosing = m[4] === "/"
    if (closing) {
      while (stack.length > 1) {
        const popped = stack.pop()!
        if (popped.tag === tag) break
      }
      continue
    }
    const attrs: Record<string, string> = {}
    const attrRe = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g
    let am: RegExpExecArray | null
    while ((am = attrRe.exec(attrStr)) !== null) {
      const k = am[1]!
      attrs[k] = decodeXmlEntities(am[2] ?? am[3] ?? "")
    }
    const elem: Extract<XmlNode, { kind: "elem" }> = { kind: "elem", tag, attrs, children: [] }
    top.children.push(elem)
    if (!selfClosing) stack.push(elem)
  }
  return root.children.find((c): c is Extract<XmlNode, { kind: "elem" }> => c.kind === "elem") ?? null
}

function nodeText(node: XmlNode): string {
  if (node.kind === "text") return node.text
  return node.children.map(nodeText).join("")
}

function elemChildren(node: XmlNode): Extract<XmlNode, { kind: "elem" }>[] {
  if (node.kind !== "elem") return []
  return node.children.filter((c): c is Extract<XmlNode, { kind: "elem" }> => c.kind === "elem")
}

const NARY_OPERATORS = new Set(["∑", "∏", "∫", "∬", "∭", "∮", "⋃", "⋂", "⨆", "⨁", "⨂"])
const ACCENT_CHARS = new Set(["^", "ˆ", "~", "˜", "¯", "ˉ", "˙", "¨", "→", "⃗", "←", "↔", "˘", "ˇ"])

function ommlRun(text: string): string {
  if (!text) return ""
  return `<m:r><m:t>${escapeXml(text)}</m:t></m:r>`
}

function isNaryNode(node: Extract<XmlNode, { kind: "elem" }>): { chr: string; sub?: XmlNode; sup?: XmlNode } | null {
  if (node.tag === "munderover" || node.tag === "msubsup") {
    const kids = elemChildren(node)
    const baseText = kids[0] ? nodeText(kids[0]).trim() : ""
    if (NARY_OPERATORS.has(baseText)) {
      return { chr: baseText, sub: kids[1], sup: kids[2] }
    }
  } else if (node.tag === "munder" || node.tag === "msub") {
    const kids = elemChildren(node)
    const baseText = kids[0] ? nodeText(kids[0]).trim() : ""
    if (NARY_OPERATORS.has(baseText)) {
      return { chr: baseText, sub: kids[1] }
    }
  } else if (node.tag === "mover" || node.tag === "msup") {
    const kids = elemChildren(node)
    const baseText = kids[0] ? nodeText(kids[0]).trim() : ""
    if (NARY_OPERATORS.has(baseText)) {
      return { chr: baseText, sup: kids[1] }
    }
  }
  return null
}

function mapMathMlList(nodes: XmlNode[]): string {
  let out = ""
  for (let i = 0; i < nodes.length; i++) {
    const cur = nodes[i]!
    if (cur.kind === "elem") {
      const nary = isNaryNode(cur)
      if (nary && i + 1 < nodes.length) {
        const rest = mapMathMlList(nodes.slice(i + 1))
        const subXml = nary.sub ? `<m:sub>${mathMlToOmml(nary.sub)}</m:sub>` : "<m:sub/>"
        const supXml = nary.sup ? `<m:sup>${mathMlToOmml(nary.sup)}</m:sup>` : "<m:sup/>"
        out += `<m:nary><m:naryPr><m:chr m:val="${escapeXml(nary.chr)}"/></m:naryPr>${subXml}${supXml}<m:e>${rest}</m:e></m:nary>`
        break
      }
    }
    out += mathMlToOmml(cur)
  }
  return out
}

function mathMlToOmml(node: XmlNode): string {
  if (node.kind === "text") {
    const t = node.text.trim()
    return t ? ommlRun(t) : ""
  }
  const kids = elemChildren(node)
  switch (node.tag) {
    case "math":
    case "mrow":
    case "mstyle":
    case "mpadded":
    case "mphantom":
      return mapMathMlList(node.children)
    case "semantics": {
      const first = kids.find((k) => k.tag !== "annotation" && k.tag !== "annotation-xml")
      return first ? mathMlToOmml(first) : ""
    }
    case "annotation":
    case "annotation-xml":
      return ""
    case "mi":
    case "mn":
    case "mo":
    case "mtext":
    case "ms":
      return ommlRun(nodeText(node))
    case "mspace":
      return ommlRun(" ")
    case "mfrac": {
      const num = kids[0] ? mathMlToOmml(kids[0]) : ""
      const den = kids[1] ? mathMlToOmml(kids[1]) : ""
      return `<m:f><m:num>${num}</m:num><m:den>${den}</m:den></m:f>`
    }
    case "msup": {
      const nary = isNaryNode(node)
      if (nary) {
        return `<m:nary><m:naryPr><m:chr m:val="${escapeXml(nary.chr)}"/></m:naryPr><m:sub/><m:sup>${nary.sup ? mathMlToOmml(nary.sup) : ""}</m:sup><m:e/></m:nary>`
      }
      const base = kids[0] ? mathMlToOmml(kids[0]) : ""
      const sup = kids[1] ? mathMlToOmml(kids[1]) : ""
      return `<m:sSup><m:e>${base}</m:e><m:sup>${sup}</m:sup></m:sSup>`
    }
    case "msub": {
      const nary = isNaryNode(node)
      if (nary) {
        return `<m:nary><m:naryPr><m:chr m:val="${escapeXml(nary.chr)}"/></m:naryPr><m:sub>${nary.sub ? mathMlToOmml(nary.sub) : ""}</m:sub><m:sup/><m:e/></m:nary>`
      }
      const base = kids[0] ? mathMlToOmml(kids[0]) : ""
      const sub = kids[1] ? mathMlToOmml(kids[1]) : ""
      return `<m:sSub><m:e>${base}</m:e><m:sub>${sub}</m:sub></m:sSub>`
    }
    case "msubsup": {
      const nary = isNaryNode(node)
      if (nary) {
        return `<m:nary><m:naryPr><m:chr m:val="${escapeXml(nary.chr)}"/></m:naryPr><m:sub>${nary.sub ? mathMlToOmml(nary.sub) : ""}</m:sub><m:sup>${nary.sup ? mathMlToOmml(nary.sup) : ""}</m:sup><m:e/></m:nary>`
      }
      const base = kids[0] ? mathMlToOmml(kids[0]) : ""
      const sub = kids[1] ? mathMlToOmml(kids[1]) : ""
      const sup = kids[2] ? mathMlToOmml(kids[2]) : ""
      return `<m:sSubSup><m:e>${base}</m:e><m:sub>${sub}</m:sub><m:sup>${sup}</m:sup></m:sSubSup>`
    }
    case "msqrt": {
      const body = mapMathMlList(node.children)
      return `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>${body}</m:e></m:rad>`
    }
    case "mroot": {
      const body = kids[0] ? mathMlToOmml(kids[0]) : ""
      const deg = kids[1] ? mathMlToOmml(kids[1]) : ""
      return `<m:rad><m:deg>${deg}</m:deg><m:e>${body}</m:e></m:rad>`
    }
    case "mover": {
      const base = kids[0] ? mathMlToOmml(kids[0]) : ""
      const overText = kids[1] ? nodeText(kids[1]).trim() : ""
      if (overText === "‾" || (overText === "¯" && kids[1]?.attrs.stretchy === "true")) {
        return `<m:bar><m:barPr><m:pos m:val="top"/></m:barPr><m:e>${base}</m:e></m:bar>`
      }
      if (overText && ACCENT_CHARS.has(overText)) {
        return `<m:acc><m:accPr><m:chr m:val="${escapeXml(overText)}"/></m:accPr><m:e>${base}</m:e></m:acc>`
      }
      const over = kids[1] ? mathMlToOmml(kids[1]) : ""
      return `<m:limUpp><m:e>${base}</m:e><m:lim>${over}</m:lim></m:limUpp>`
    }
    case "munder": {
      const nary = isNaryNode(node)
      if (nary) {
        return `<m:nary><m:naryPr><m:chr m:val="${escapeXml(nary.chr)}"/></m:naryPr><m:sub>${nary.sub ? mathMlToOmml(nary.sub) : ""}</m:sub><m:sup/><m:e/></m:nary>`
      }
      const base = kids[0] ? mathMlToOmml(kids[0]) : ""
      const underText = kids[1] ? nodeText(kids[1]).trim() : ""
      if (underText === "‾" || underText === "_" || underText === "̲") {
        return `<m:bar><m:barPr><m:pos m:val="bot"/></m:barPr><m:e>${base}</m:e></m:bar>`
      }
      const under = kids[1] ? mathMlToOmml(kids[1]) : ""
      return `<m:limLow><m:e>${base}</m:e><m:lim>${under}</m:lim></m:limLow>`
    }
    case "munderover": {
      const nary = isNaryNode(node)
      if (nary) {
        return `<m:nary><m:naryPr><m:chr m:val="${escapeXml(nary.chr)}"/></m:naryPr><m:sub>${nary.sub ? mathMlToOmml(nary.sub) : ""}</m:sub><m:sup>${nary.sup ? mathMlToOmml(nary.sup) : ""}</m:sup><m:e/></m:nary>`
      }
      const base = kids[0] ? mathMlToOmml(kids[0]) : ""
      const under = kids[1] ? mathMlToOmml(kids[1]) : ""
      const over = kids[2] ? mathMlToOmml(kids[2]) : ""
      return `<m:limUpp><m:e><m:limLow><m:e>${base}</m:e><m:lim>${under}</m:lim></m:limLow></m:e><m:lim>${over}</m:lim></m:limUpp>`
    }
    case "mfenced": {
      const open = node.attrs.open ?? "("
      const close = node.attrs.close ?? ")"
      const inner = kids.map((k) => `<m:e>${mathMlToOmml(k)}</m:e>`).join("")
      return `<m:d><m:dPr><m:begChr m:val="${escapeXml(open)}"/><m:endChr m:val="${escapeXml(close)}"/></m:dPr>${inner || "<m:e/>"}</m:d>`
    }
    case "mtable": {
      const rows = kids
        .filter((k) => k.tag === "mtr" || k.tag === "mlabeledtr")
        .map((row) => {
          const cells = elemChildren(row)
            .filter((c) => c.tag === "mtd")
            .map((cell) => `<m:e>${mapMathMlList(cell.children)}</m:e>`)
            .join("")
          return `<m:mr>${cells}</m:mr>`
        })
        .join("")
      return `<m:m>${rows}</m:m>`
    }
    default:
      return kids.length ? mapMathMlList(node.children) : ommlRun(nodeText(node))
  }
}

/** 将 LaTeX 公式转为 Word 原生 OMML；畸形 LaTeX 安全降级为转义纯文本。 */
export function latexToOmml(latex: string, displayMode = false): string {
  const trimmed = latex.trim()
  if (!trimmed) return ""
  try {
    const rendered = katex.renderToString(trimmed, {
      output: "mathml",
      throwOnError: true,
      displayMode,
    })
    const mathMatch = /<math\b[\s\S]*?<\/math>/i.exec(rendered)
    if (!mathMatch) throw new Error("missing mathml")
    const tree = parseSimpleXml(mathMatch[0])
    if (!tree) throw new Error("invalid mathml")
    const inner = mathMlToOmml(tree) || ommlRun(trimmed)
    const omath = `<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">${inner}</m:oMath>`
    return displayMode
      ? `<m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">${omath}</m:oMathPara>`
      : omath
  } catch {
    const escaped = escapeHtml(trimmed)
    return displayMode
      ? `<p style="font-family:'Cambria Math',Consolas,monospace;margin:8pt 0;">${escaped}</p>`
      : `<code style="font-family:'Cambria Math',Consolas,monospace;">${escaped}</code>`
  }
}

function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim()
  if (/^(?:https?:|mailto:)/i.test(trimmed)) return escapeHtml(trimmed)
  return null
}

function renderInlinePlain(text: string): string {
  // 对纯文本段执行安全链接与加粗/斜体转换：先转义 HTML 防 XSS，再用占位符隔离链接避免 URL 中的 * 被误转为 <em>。
  let tagPrefix = "\uE000LINK"
  while (text.includes(tagPrefix)) tagPrefix += "_"
  const links: string[] = []
  let s = escapeHtml(text)
  if (s.includes("](")) {
    s = s.replace(/\[([^\[\]]+)\]\(([^)\s]+)\)/g, (_, label: string, url: string) => {
      const formattedLabel = label
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\*([^*]+)\*/g, "<em>$1</em>")
      const safe = sanitizeHref(decodeXmlEntities(url))
      const rendered = safe ? `<a href="${safe}">${formattedLabel}</a>` : formattedLabel
      const idx = links.length
      links.push(rendered)
      return `${tagPrefix}:${idx}\uE001`
    })
  }
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
  s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>")
  if (links.length > 0) {
    s = s.replace(new RegExp(`${tagPrefix}:(\\d+)\uE001`, "g"), (_, idx) => links[Number(idx)] ?? "")
  }
  return s
}

function renderInlineMarkdownToWord(line: string): string {
  const segments = splitMarkdownMath(line)
  return segments
    .map((seg) => {
      if (seg.kind === "code") {
        return `<code style="font-family:Consolas,monospace;background:#f4f5f7;padding:1pt 3pt;">${escapeHtml(seg.value)}</code>`
      }
      if (seg.kind === "inline-math") {
        return latexToOmml(seg.value, false)
      }
      if (seg.kind === "display-math") {
        return latexToOmml(seg.value, true)
      }
      return renderInlinePlain(seg.value)
    })
    .join("")
}

function parseTableCells(rowLine: string): string[] {
  const s = escapeCurrencyDollars(rowLine.trim())
  const out: string[] = []
  let cur = ""
  let i = s[0] === "|" ? 1 : 0
  const n = s.length
  while (i < n) {
    const ch = s[i]!
    if (ch === "`") {
      let ticks = 1
      while (i + ticks < n && s[i + ticks] === "`") ticks++
      const closer = "`".repeat(ticks)
      let search = i + ticks
      let closeAt = -1
      while (search < n) {
        const idx = s.indexOf(closer, search)
        if (idx < 0) break
        let runLen = ticks
        while (idx + runLen < n && s[idx + runLen] === "`") runLen++
        if (runLen === ticks) { closeAt = idx + ticks; break }
        search = idx + runLen
      }
      if (closeAt > 0) { cur += s.slice(i, closeAt); i = closeAt; continue }
    }
    if (ch === "$" && s[i + 1] === "$") {
      let search = i + 2
      let closeAt = -1
      while (search < n) {
        if (s[search] === "\\" && search + 1 < n) { search += 2; continue }
        if (s[search] === "$" && s[search + 1] === "$") { closeAt = search + 2; break }
        search++
      }
      if (closeAt > 0) { cur += s.slice(i, closeAt); i = closeAt; continue }
    }
    if (ch === "$") {
      let search = i + 1
      let closeAt = -1
      while (search < n) {
        if (s[search] === "\\" && search + 1 < n) { search += 2; continue }
        if (s[search] === "$") { closeAt = search + 1; break }
        search++
      }
      if (closeAt > i + 1) { cur += s.slice(i, closeAt); i = closeAt; continue }
    }
    if (ch === "\\" && i + 1 < n) {
      cur += s[i + 1] === "|" ? "|" : "\\" + s[i + 1]
      i += 2
      continue
    }
    if (ch === "|") {
      out.push(cur.trim())
      if (i === n - 1) return out
      cur = ""
      i++
      continue
    }
    cur += ch
    i++
  }
  out.push(cur.trim())
  return out
}

const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/
const NUMERIC_WORD_CELL_RE =
  /^[+\-\u2212]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[eE][+\-\u2212]?\d+)?%?\*{0,3}(?:\s*\([^)]+\))?$/

function renderWordThreeLineTable(headers: string[], alignments: ("left" | "right" | "center")[], rows: string[][]): string {
  const thStyle = (align: "left" | "right" | "center") =>
    `border-bottom:0.75pt solid #000000;padding:4pt 8pt;text-align:${align};font-weight:600;`
  const tdStyle = (align: "left" | "right" | "center") =>
    `padding:3.5pt 8pt;text-align:${align};`

  const thead = `<thead><tr>${headers.map((h, idx) => `<th style="${thStyle(alignments[idx] ?? "left")}">${renderInlineMarkdownToWord(h)}</th>`).join("")}</tr></thead>`
  const tbody = `<tbody>${rows
    .map(
      (r) =>
        `<tr>${headers
          .map((_, idx) => {
            const raw = r[idx] ?? ""
            const trimmed = raw.trim()
            const align = alignments[idx] !== "left" ? alignments[idx]! : NUMERIC_WORD_CELL_RE.test(trimmed) ? "right" : "left"
            return `<td style="${tdStyle(align)}">${renderInlineMarkdownToWord(raw)}</td>`
          })
          .join("")}</tr>`,
    )
    .join("")}</tbody>`

  return `<table style="border-collapse:collapse;border-top:1.5pt solid #000000;border-bottom:1.5pt solid #000000;margin:8pt 0;font-size:10.5pt;">${thead}${tbody}</table>`
}

function matchOpeningFence(line: string): { ch: string; len: number } | null {
  const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
  if (!m) return null
  const fence = m[1]!
  const ch = fence[0]!
  if (ch === "`" && m[2]!.includes("`")) return null
  return { ch, len: fence.length }
}

const STANDALONE_MULTI_DOLLAR_RE = /^[ \t]*\$\$(?:[ \t]*\$\$|\$+)[ \t\r]*$/

/** 将 Markdown（含 GFM 表格与 LaTeX 公式）转换为 Word 兼容 HTML（三线表 + 原生 OMML，严格转义防 XSS）。 */
export function markdownToWordHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?|\u2028|\u2029/g, "\n").split("\n")
  const htmlParts: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!

    // 1. 围栏代码块（backtick 围栏的 info string 不得包含反引号，避免把 ```foo` 误判为围栏）
    const fence = matchOpeningFence(line)
    if (fence) {
      const codeLines: string[] = []
      i++
      while (i < lines.length) {
        const cur = lines[i]!
        if (new RegExp(`^\\s*\\${fence.ch}{${fence.len},}\\s*$`).test(cur)) {
          i++
          break
        }
        codeLines.push(cur)
        i++
      }
      htmlParts.push(
        `<pre style="background:#f6f7f9;padding:8pt;font-family:Consolas,monospace;font-size:9.5pt;white-space:pre-wrap;">${escapeHtml(codeLines.join("\n"))}</pre>`,
      )
      continue
    }

    // 2. 独立块级公式 $$...$$（先跳过孤立 $$$ / $$$$ / $$   $$ 空多美元行，与 prepareMathMarkdown 对齐）
    if (STANDALONE_MULTI_DOLLAR_RE.test(line)) {
      i++
      continue
    }
    const trimmed = line.trim()
    if (trimmed.startsWith("$$")) {
      if (trimmed.endsWith("$$") && trimmed.length >= 4) {
        const inner = trimmed.slice(2, -2)
        if (inner.trim()) htmlParts.push(latexToOmml(inner, true))
        i++
        continue
      }
      const mathLines = [trimmed.slice(2)]
      i++
      while (i < lines.length) {
        const cur = lines[i]!
        const endIdx = cur.indexOf("$$")
        if (endIdx >= 0) {
          mathLines.push(cur.slice(0, endIdx))
          i++
          break
        }
        mathLines.push(cur)
        i++
      }
      htmlParts.push(latexToOmml(mathLines.join("\n"), true))
      continue
    }

    // 3. GFM 表格
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
      const headers = parseTableCells(line)
      const sepCells = parseTableCells(lines[i + 1]!)
      const alignments = sepCells.map((s): "left" | "right" | "center" => {
        const t = s.trim()
        if (t.startsWith(":") && t.endsWith(":")) return "center"
        if (t.endsWith(":")) return "right"
        return "left"
      })
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i]!.trim().includes("|")) {
        rows.push(parseTableCells(lines[i]!))
        i++
      }
      htmlParts.push(renderWordThreeLineTable(headers, alignments, rows))
      continue
    }

    // 4. 标题
    const hMatch = /^(#{1,6})\s+([\s\S]+)$/.exec(trimmed)
    if (hMatch) {
      const lvl = hMatch[1]!.length
      const size = lvl === 1 ? "14pt" : lvl === 2 ? "12.5pt" : "11pt"
      htmlParts.push(`<h${lvl} style="font-size:${size};font-weight:600;margin:10pt 0 4pt;">${renderInlineMarkdownToWord(hMatch[2]!)}</h${lvl}>`)
      i++
      continue
    }

    // 5. 引用块
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""))
        i++
      }
      htmlParts.push(
        `<blockquote style="border-left:2.5pt solid #4338ca;padding-left:8pt;margin:6pt 0;color:#475569;">${renderInlineMarkdownToWord(quoteLines.join(" "))}</blockquote>`,
      )
      continue
    }

    // 6. 无序/有序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdownToWord(lines[i]!.replace(/^\s*[-*+]\s+/, ""))}</li>`)
        i++
      }
      htmlParts.push(`<ul style="margin:4pt 0;padding-left:18pt;">${items.join("")}</ul>`)
      continue
    }
    const olStart = /^\s*(\d+)\.\s+/.exec(line)
    if (olStart) {
      const startNum = Number.parseInt(olStart[1]!, 10)
      const startAttr = Number.isFinite(startNum) && startNum !== 1 ? ` start="${startNum}"` : ""
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdownToWord(lines[i]!.replace(/^\s*\d+\.\s+/, ""))}</li>`)
        i++
      }
      htmlParts.push(`<ol${startAttr} style="margin:4pt 0;padding-left:18pt;">${items.join("")}</ol>`)
      continue
    }

    if (!trimmed) {
      i++
      continue
    }

    // 7. 普通段落
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !matchOpeningFence(lines[i]!) &&
      !lines[i]!.trim().startsWith("$$") &&
      !/^#{1,6}\s+/.test(lines[i]!.trim()) &&
      !lines[i]!.trim().startsWith(">") &&
      !/^\s*[-*+]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !(lines[i]!.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!))
    ) {
      paraLines.push(lines[i]!)
      i++
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]!)
      i++
    }
    htmlParts.push(`<p style="margin:4pt 0;line-height:1.6;">${renderInlineMarkdownToWord(paraLines.join("\n"))}</p>`)
  }

  return [
    '<html xmlns:w="urn:schemas-microsoft-com:office:word" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">',
    '<head><meta charset="utf-8" /></head>',
    `<body style="font-family:SimSun,'Times New Roman',serif;font-size:10.5pt;color:#0f172a;">${htmlParts.join("\n")}</body>`,
    "</html>",
  ].join("")
}

const fmtWordNum = (v: number | null, digits = 3) => {
  if (v === null || !Number.isFinite(v)) return "—"
  const a = Math.abs(v)
  if (a !== 0 && (a < 1e-3 || a >= 1e6)) return v.toExponential(2)
  return v.toFixed(digits)
}
const cleanWordTerm = (name: string) => (name.length >= 2 && name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name)

/** 将模型结果对比表转为 Word 三线表 HTML（含标准误与汇总行，严格不自添星号且全部 HTML 转义）。 */
export function resultsToWordHtml(cols: SavedResult[]): string {
  const names = [...new Set(cols.flatMap((r) => r.summary.terms.map((t) => t.name)))]
  const titles = cols.map((r) => r.summary.label || r.path.split("/").pop()!.replace(/\.json$/i, ""))
  const headerHtml = `<thead><tr><th style="border-bottom:0.75pt solid #000000;padding:4pt 8pt;text-align:left;font-weight:600;">变量</th>${titles
    .map((t) => `<th style="border-bottom:0.75pt solid #000000;padding:4pt 8pt;text-align:right;font-weight:600;">${escapeHtml(t)}</th>`)
    .join("")}</tr></thead>`

  const bodyRows: string[] = []
  for (const n of names) {
    bodyRows.push(
      `<tr><td style="padding:3pt 8pt;text-align:left;">${escapeHtml(cleanWordTerm(n))}</td>${cols
        .map((r) => {
          const t = r.summary.terms.find((x) => x.name === n)
          return `<td style="padding:3pt 8pt;text-align:right;">${escapeHtml(t ? fmtWordNum(t.estimate) : "—")}</td>`
        })
        .join("")}</tr>`,
    )
    bodyRows.push(
      `<tr><td style="padding:1pt 8pt 4pt;"></td>${cols
        .map((r) => {
          const t = r.summary.terms.find((x) => x.name === n)
          return `<td style="padding:1pt 8pt 4pt;text-align:right;color:#475569;">${escapeHtml(t ? `(${fmtWordNum(t.stdError)})` : "")}</td>`
        })
        .join("")}</tr>`,
    )
  }

  const summaryRows: [string, (r: SavedResult) => string][] = [
    ["因变量", (r) => r.summary.dependent ?? "—"],
    ["固定效应", (r) => (r.summary.fixedEffects.length ? r.summary.fixedEffects.join(" / ") : "—")],
    ["聚类", (r) => (r.summary.clusters.variables.length ? r.summary.clusters.variables.join("、") : "—")],
    ["标准误", (r) => r.summary.vcovType ?? "—"],
    ["观测数 N", (r) => String(r.summary.nobs ?? "—")],
  ]
  summaryRows.forEach(([label, fn], idx) => {
    const topStyle = idx === 0 ? "border-top:0.5pt solid #666666;padding-top:4pt;" : ""
    bodyRows.push(
      `<tr><td style="${topStyle}padding:3pt 8pt;text-align:left;">${escapeHtml(label)}</td>${cols
        .map((r) => `<td style="${topStyle}padding:3pt 8pt;text-align:right;">${escapeHtml(fn(r))}</td>`)
        .join("")}</tr>`,
    )
  })

  return [
    '<html xmlns:w="urn:schemas-microsoft-com:office:word" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">',
    '<head><meta charset="utf-8" /></head>',
    `<body style="font-family:SimSun,'Times New Roman',serif;font-size:10.5pt;"><table style="border-collapse:collapse;border-top:1.5pt solid #000000;border-bottom:1.5pt solid #000000;">${headerHtml}<tbody>${bodyRows.join("")}</tbody></table></body>`,
    "</html>",
  ].join("")
}

export async function copyAsWord(html: string, plainText: string): Promise<void> {
  const clip = navigator.clipboard
  if (!clip) return
  if (typeof ClipboardItem !== "undefined" && typeof clip.write === "function") {
    const item = new ClipboardItem({
      "text/html": new Blob([html], { type: "text/html" }),
      "text/plain": new Blob([plainText], { type: "text/plain" }),
    })
    await clip.write([item])
    return
  }
  if (typeof clip.writeText === "function") {
    await clip.writeText(plainText)
  }
}

export async function copyMarkdownAsWord(markdown: string): Promise<void> {
  await copyAsWord(markdownToWordHtml(markdown), markdown)
}
