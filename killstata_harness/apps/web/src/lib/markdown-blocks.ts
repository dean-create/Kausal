/**
 * CommonMark 块级安全切分器：为流式 Markdown/KaTeX 渲染提供段落级 React.memo 边界。
 * 不变量：切分后各块独立渲染再拼接，DOM 与整篇渲染完全一致（宁合勿误拆）。
 */

const BLANK_LINE_RE = /^[ \t]*$/
const REF_OR_FOOTNOTE_DEF_RE = /^ {0,3}(?:>[ \t]*|(?:[-*+]|\d{1,9}[.)])[ \t]+)*\[[^\]\n]+\]:/
const FENCE_OPEN_RE = /^(`{3,}|~{3,})/
const EMPTY_MULTI_DOLLAR_RE = /^[ \t]*\$\$(?:[ \t]*\$\$|\$+)[ \t]*$/
const INDENTED_CONTINUATION_RE = /^(?: {2,}|\t)/
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/
const UL_ITEM_RE = /^ {0,3}[-*+](?:[ \t]|$)/
const OL_ITEM_RE = /^ {0,3}\d{1,9}[.)](?:[ \t]|$)/
const OL_STREAMING_ITEM_RE = /^ {0,3}\d{1,9}(?:$|[.)](?:[ \t]|$))/
const BLOCK_INTERRUPT_RE = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>)/

function isClosingFence(trimmed: string, ch: string, minLen: number): boolean {
  let k = 0
  while (k < trimmed.length && trimmed[k] === ch) k++
  if (k < minLen) return false
  while (k < trimmed.length && (trimmed[k] === " " || trimmed[k] === "\t")) k++
  return k === trimmed.length
}

function countUnescapedDoubleDollars(line: string, from = 0): number {
  let count = 0
  for (let i = from; i < line.length - 1; i++) {
    if (line[i] === "\\") {
      i++
      continue
    }
    if (line[i] === "$" && line[i + 1] === "$") {
      count++
      i++
    }
  }
  return count
}

function isUlLine(line: string): boolean {
  return UL_ITEM_RE.test(line) && !THEMATIC_BREAK_RE.test(line)
}

/**
 * 将 Markdown 按顶层独立块切分为字符串数组：
 * 保护围栏代码块（``` / ~~~）、多行 $$ 公式、表格、引用块、列表与缩进续行；
 * 检测到引用式链接定义或脚注定义时安全回退整篇 `[markdown]`。
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  if (!markdown) return [""]
  const normalized = markdown.includes("\r") ? markdown.replace(/\r\n?/g, "\n") : markdown
  const lines = normalized.split("\n")
  const blocks: string[] = []

  let blockStart = 0
  let inFence = false
  let fenceCh = ""
  let fenceLen = 0
  let inMath = false
  let inList: "ul" | "ol" | null = null

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!

    if (inFence) {
      if (isClosingFence(line.replace(/^ {0,3}/, ""), fenceCh, fenceLen)) inFence = false
      i++
      continue
    }
    if (inMath) {
      if (countUnescapedDoubleDollars(line, 0) % 2 === 1) inMath = false
      i++
      continue
    }

    if (BLANK_LINE_RE.test(line)) {
      let j = i + 1
      while (j < lines.length && BLANK_LINE_RE.test(lines[j]!)) j++
      // 流式末尾空行先保留，待下一非空行到达再判定是否属于续行或新块
      if (j >= lines.length) break

      const nextLine = lines[j]!
      if (i === blockStart) {
        blockStart = j
        i = j
        continue
      }
      const keepsBlock =
        INDENTED_CONTINUATION_RE.test(nextLine) ||
        (inList === "ul" && isUlLine(nextLine)) ||
        (inList === "ol" && OL_STREAMING_ITEM_RE.test(nextLine))
      if (keepsBlock) {
        i = j
        continue
      }
      blocks.push(lines.slice(blockStart, i).join("\n"))
      blockStart = j
      inList = null
      i = j
      continue
    }

    if (REF_OR_FOOTNOTE_DEF_RE.test(line)) return [markdown]

    const trimmed = line.replace(/^ {0,3}/, "")
    const fenceMatch = FENCE_OPEN_RE.exec(trimmed)
    if (fenceMatch) {
      const tok = fenceMatch[1]!
      if (tok[0] !== "`" || !trimmed.slice(tok.length).includes("`")) {
        inFence = true
        fenceCh = tok[0]!
        fenceLen = tok.length
        if (!INDENTED_CONTINUATION_RE.test(line)) inList = null
        i++
        continue
      }
    }

    if (!EMPTY_MULTI_DOLLAR_RE.test(line) && trimmed.startsWith("$$")) {
      if (countUnescapedDoubleDollars(trimmed, 2) % 2 === 0) inMath = true
      i++
      continue
    }

    const indented = INDENTED_CONTINUATION_RE.test(line)
    if (inList === null || !indented) {
      if (isUlLine(line)) inList = "ul"
      else if (OL_ITEM_RE.test(line)) inList = "ol"
      else if (!indented && (BLOCK_INTERRUPT_RE.test(line) || THEMATIC_BREAK_RE.test(line))) inList = null
    }
    i++
  }

  if (blockStart < lines.length) blocks.push(lines.slice(blockStart).join("\n"))
  return blocks.length > 0 ? blocks : [markdown]
}
