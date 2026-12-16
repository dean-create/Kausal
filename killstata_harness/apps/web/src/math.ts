// 货币金额保护与 Markdown 数学公式切分（与 KaTeX 和 OMML 导出共用，避免 $100 / $50-$100 / $50 to $100 误识别为公式）。

export type MathSegment =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "inline-math"; value: string }
  | { kind: "display-math"; value: string }

const LATEX_TEXT_WRAPPER_RE =
  /^\\(?:text(?:rm|bf|it|sf|tt)?|math(?:rm|bf|it|sf|tt|cal)|mathfrak|mathbb|operatorname|mbox|hbox)(?![A-Za-z])/

const BARE_CJK_OR_FULLWIDTH_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff，。；：！？、（）【】「」『』《》〈〉〔〕“”‘’]/

const CURRENCY_UNIT_WORD_RE =
  /\b(?:USD|EUR|GBP|RMB|CNY|JPY|HKD|CAD|AUD|NZD|SGD|CHF|million|billion|trillion|thousand|hundred|bucks|dollars?|cents?)\b/i

const TWO_PROSE_WORDS_RE = /\b[A-Za-z]{2,}[ \t]+[A-Za-z]{2,}\b/

const UNAMBIGUOUS_PROSE_STOPWORD_RE =
  /\b(?:to|and|or|for|from|with|into|onto|about|around|approx|approximately|each|both|only|just|now|then|while|where|when|since|until|between|among|spent|paid|saved|earned|raised|valued|is|are|was|were|the|has|have)\b/i

const AMBIGUOUS_ECONOMICS_WORD_RE = /\b(?:vs|per|total|above|below|over|under|plus|minus|equals|costs?|prices?|worth)\b/i

const PROSE_STOPWORD_RE = new RegExp(`(?:${UNAMBIGUOUS_PROSE_STOPWORD_RE.source}|${AMBIGUOUS_ECONOMICS_WORD_RE.source})`, "i")

const TRAILING_DANGLE_OPS = new Set([..."+-*/=<>,;:|~([{!?.—–"])

function hasTrailingSpacedOperator(s: string): boolean {
  let i = s.length - 1
  if (i < 1 || (s[i] !== " " && s[i] !== "\t")) return false
  while (i >= 0 && (s[i] === " " || s[i] === "\t")) i--
  return i >= 0 && TRAILING_DANGLE_OPS.has(s[i]!)
}

function stripLatexTextWrappers(input: string): string {
  if (!input.includes("\\")) return input
  let out = ""
  let i = 0
  const n = input.length
  while (i < n) {
    if (input[i] === "\\") {
      const m = LATEX_TEXT_WRAPPER_RE.exec(input.slice(i))
      if (m) {
        let j = i + m[0].length
        while (j < n && (input[j] === " " || input[j] === "\t")) j++
        if (input[j] === "*") {
          j++
          while (j < n && (input[j] === " " || input[j] === "\t")) j++
        }
        if (input[j] === "{") {
          let depth = 1
          let k = j + 1
          while (k < n && depth > 0) {
            if (input[k] === "\\" && k + 1 < n) {
              k += 2
              continue
            }
            if (input[k] === "{") depth++
            else if (input[k] === "}") depth--
            k++
          }
          if (depth === 0) {
            out += " \\cmd "
            i = k
            continue
          }
        }
      }
      if (i + 1 < n) {
        out += input.slice(i, i + 2)
        i += 2
        continue
      }
    }
    out += input[i]!
    i++
  }
  return out
}

function hasBalancedAsciiBracketsAndQuotes(inner: string): boolean {
  let parens = 0
  let brackets = 0
  let quotes = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (ch === "(") parens++
    else if (ch === ")") {
      parens--
      if (parens < 0) return false
    } else if (ch === "[") brackets++
    else if (ch === "]") {
      brackets--
      if (brackets < 0) return false
    } else if (ch === '"') {
      quotes++
    }
  }
  return parens === 0 && brackets === 0 && quotes % 2 === 0
}

function isLikelyInlineMathPair(inner: string, rightAfter: string, hasNextPairAfterClose: boolean): boolean {
  // (a) 空内容拒收
  if (!inner || !inner.trim()) return false

  // (b) 闭合后紧跟数字拒收（如 $100+$200=$300、增长了$100%，下降了$50%、“$100”和“$200”）
  if (/^(?:\d|\.\d)/.test(rightAfter)) return false

  // (c) 跨软换行纯金额拒收（如 "A costs $50\nand B costs $100."）
  if (/^\s*\d[\d,]*(?:\.\d+)?[kKmMbBtT%]*\s*\n/.test(inner)) return false

  // (d) 非对称尾空格后接新 $ 开关拒收（保留 "$100 $"，拒绝 "$100 $x = 1$"）
  if (hasNextPairAfterClose && /^[^\s$]/.test(rightAfter) && !/^[ \t]/.test(inner) && (inner.endsWith(" ") || inner.endsWith("\t"))) {
    return false
  }

  // (e) 剥离 LaTeX 文本命令包装（保护 $100\text{美元}$、$P(\text{treat}=1)$）
  const stripped = stripLatexTextWrappers(inner)

  // (f) 裸 CJK / 全角标点 / Markdown 加粗拒收
  if (BARE_CJK_OR_FULLWIDTH_RE.test(stripped)) return false
  if (/\*\*|__/.test(stripped)) return false

  // (g) 尾部悬空算符/分隔符拒收
  if (hasTrailingSpacedOperator(inner)) return false
  if (!/[ \t]$/.test(inner) && /[+-]$/.test(inner) && inner.length >= 2) {
    const prev = inner[inner.length - 2]
    if (prev !== "^" && prev !== "{") return false
  }
  if (/[*/=<>,;:(\[~—–]$/.test(inner)) return false
  if (inner.endsWith("|")) {
    let pipeCount = 0
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === "|") pipeCount++
    }
    if (pipeCount % 2 === 1) return false
  }

  const plain = stripped.replace(/\\[A-Za-z]+/g, " # ")
  const trimmed = stripped.trim()

  // (h) 数字开头候选对的货币专有特征拒收
  if (/^\d/.test(trimmed)) {
    if (/^\d[\d,]*(?:\.\d+)?\s*%/.test(trimmed)) return false
    if (/^\d[\d,]*(?:\.\d+)?\s*\|/.test(trimmed) && trimmed.endsWith("|")) return false
    if (!inner.includes("\\") && !hasBalancedAsciiBracketsAndQuotes(inner)) return false
    if (CURRENCY_UNIT_WORD_RE.test(plain)) return false
    if (/\d\s*\/\s*[a-z]{2,}\b/.test(plain)) return false
    if (/\d\s*\([^)]*[a-z]{3,}[^)]*\)/.test(plain)) return false
    if (hasNextPairAfterClose && /^\s*\d[\d,]*(?:\.\d+)?\s*[kKmMbBtT]\s*$/.test(plain)) return false
    if (TWO_PROSE_WORDS_RE.test(plain)) return false
    const hasMathOperator = inner.includes("\\") || /[+\-=<>^_*/[\]{}]/.test(plain) || /\([^)]*\)/.test(plain)
    if (UNAMBIGUOUS_PROSE_STOPWORD_RE.test(plain) || (!hasMathOperator && AMBIGUOUS_ECONOMICS_WORD_RE.test(plain))) {
      return false
    }
  } else if (TWO_PROSE_WORDS_RE.test(plain) && PROSE_STOPWORD_RE.test(plain)) {
    // (i) 非数字开头散文句拒收（如 "Use $HOME and $PATH"）
    return false
  }

  return true
}

function escapeBlockDollars(block: string): string {
  if (!block.includes("$")) return block
  const dels: number[] = []
  let i = 0
  const n = block.length
  while (i < n) {
    const c = block[i]!
    if (c === "\\" && i + 1 < n) {
      i += 2
      continue
    }
    if (c === "$") {
      let run = 1
      while (i + run < n && block[i + run] === "$") run++
      if (run === 1) {
        dels.push(i)
      }
      i += run
      continue
    }
    i++
  }
  if (dels.length === 0) return block

  const pairValid = new Uint8Array(dels.length)
  for (let k = dels.length - 2; k >= 0; k--) {
    const pos = dels[k]!
    const nextPos = dels[k + 1]!
    const inner = block.slice(pos + 1, nextPos)
    const rightAfter = block.slice(nextPos + 1, nextPos + 4)
    const hasNextPair = k + 2 < dels.length ? pairValid[k + 1] === 1 : false
    if (isLikelyInlineMathPair(inner, rightAfter, hasNextPair)) {
      pairValid[k] = 1
    }
  }

  const escapeIndices: number[] = []
  let idx = 0
  while (idx < dels.length) {
    const pos = dels[idx]!
    if (idx + 1 >= dels.length) {
      if (/^\s*(?:\d|\.\d)/.test(block.slice(pos + 1))) {
        escapeIndices.push(pos)
      }
      idx++
      continue
    }
    if (pairValid[idx] === 1) {
      idx += 2
    } else {
      escapeIndices.push(pos)
      idx++
    }
  }

  if (escapeIndices.length === 0) return block
  let out = ""
  let last = 0
  for (const pos of escapeIndices) {
    out += `${block.slice(last, pos)}\\$`
    last = pos + 1
  }
  out += block.slice(last)
  return out
}

function escapeProseCurrency(prose: string): string {
  if (!prose.includes("$")) return prose
  const lines = prose.split("\n")
  const outLines: string[] = []
  let para: string[] = []
  const flushPara = () => {
    if (para.length > 0) {
      outLines.push(escapeBlockDollars(para.join("\n")))
      para = []
    }
  }
  for (const line of lines) {
    const trimmed = line.replace(/^ {0,3}/, "")
    if (!trimmed.trim() || /^(?:#{1,6}(?:\s|$)|>|(?:[-*+]|\d+\.)\s|\|)/.test(trimmed)) {
      flushPara()
      outLines.push(escapeBlockDollars(line))
    } else {
      para.push(line)
    }
  }
  flushPara()
  return outLines.join("\n")
}

/**
 * 跳过围栏代码块、行内代码与 `$$...$$` 块级公式，将其余文本中的美元货币字面量转义为 `\$`，
 * 确保 `remark-math` 不会将 `$50 to $100` 等金额误判为行内公式。
 */
export function escapeCurrencyDollars(markdown: string): string {
  if (!markdown || !markdown.includes("$")) return markdown
  let out = ""
  let proseStart = 0
  let i = 0
  const n = markdown.length

  const flushProse = (end: number) => {
    if (end > proseStart) {
      out += escapeProseCurrency(markdown.slice(proseStart, end))
    }
  }

  while (i < n) {
    // 1. 行首围栏代码块 ``` 或 ~~~
    const atLineStart = i === 0 || markdown[i - 1] === "\n"
    if (atLineStart) {
      let ws = i
      while (ws < n && ws - i < 3 && markdown[ws] === " ") ws++
      const ch = markdown[ws]
      if ((ch === "`" || ch === "~") && markdown.slice(ws, ws + 3) === ch.repeat(3)) {
        let len = 3
        while (ws + len < n && markdown[ws + len] === ch) len++
        const fence = ch.repeat(len)
        // 若是 backtick 围栏，info string 不得含 backtick
        const nl = markdown.indexOf("\n", ws + len)
        const info = nl >= 0 ? markdown.slice(ws + len, nl) : markdown.slice(ws + len)
        if (ch !== "`" || !info.includes("`")) {
          flushProse(i)
          if (nl < 0) {
            out += markdown.slice(i)
            return out
          }
          let pos = nl + 1
          let closed = false
          while (pos < n) {
            const nextNl = markdown.indexOf("\n", pos)
            const lineEnd = nextNl >= 0 ? nextNl : n
            const line = markdown.slice(pos, lineEnd)
            const trimmed = line.replace(/^ {0,3}/, "")
            if (trimmed.startsWith(fence) && new RegExp(`^\\${ch}{${len},}[ \\t]*$`).test(trimmed)) {
              out += markdown.slice(i, lineEnd)
              i = lineEnd
              proseStart = i
              closed = true
              break
            }
            if (nextNl < 0) break
            pos = nextNl + 1
          }
          if (!closed) {
            out += markdown.slice(i)
            return out
          }
          continue
        }
      }
    }

    const c = markdown[i]!
    // 2. 转义字符跳过
    if (c === "\\" && i + 1 < n) {
      i += 2
      continue
    }

    // 3. 行内代码 `...`
    if (c === "`") {
      let tickCount = 1
      while (i + tickCount < n && markdown[i + tickCount] === "`") tickCount++
      const closer = "`".repeat(tickCount)
      let search = i + tickCount
      let closeAt = -1
      while (search < n) {
        const idx = markdown.indexOf(closer, search)
        if (idx < 0) break
        let runLen = tickCount
        while (idx + runLen < n && markdown[idx + runLen] === "`") runLen++
        if (runLen === tickCount) {
          closeAt = idx + tickCount
          break
        }
        search = idx + runLen
      }
      if (closeAt > 0) {
        flushProse(i)
        out += markdown.slice(i, closeAt)
        i = closeAt
        proseStart = i
        continue
      }
      i += tickCount
      continue
    }

    // 4. 块级公式 $$...$$ 保持原样（若整行为单行 $$...$$，规范化为多行块级以便 remark-math 渲染 .katex-display）
    if (c === "$" && markdown[i + 1] === "$") {
      let search = i + 2
      let closeAt = -1
      while (search < n) {
        if (markdown[search] === "\\" && search + 1 < n) {
          search += 2
          continue
        }
        if (markdown[search] === "$" && markdown[search + 1] === "$") {
          closeAt = search + 2
          break
        }
        search++
      }
      if (closeAt > 0) {
        flushProse(i)
        out += markdown.slice(i, closeAt)
        i = closeAt
        proseStart = i
        continue
      }
      i += 2
      continue
    }

    i++
  }

  flushProse(n)
  return out
}

/** 货币防护 + 将整行单行 `$$...$$` 规范化为多行块级公式，确保 remark-math 渲染为 `.katex-display`。 */
export function prepareMathMarkdown(markdown: string): string {
  const escaped = escapeCurrencyDollars(markdown)
  if (!escaped.includes("$$")) return escaped
  const lines = escaped.split("\n")
  let inFence = false
  let fenceCh = ""
  let fenceLen = 0
  return lines
    .map((line) => {
      const trimmed = line.replace(/^ {0,3}/, "")
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
      if (fenceMatch) {
        const tok = fenceMatch[1]!
        if (!inFence) {
          if (tok[0] !== "`" || !trimmed.slice(tok.length).includes("`")) {
            inFence = true
            fenceCh = tok[0]!
            fenceLen = tok.length
          }
        } else if (tok[0] === fenceCh && tok.length >= fenceLen && new RegExp(`^\\${fenceCh}{${fenceLen},}[ \\t]*$`).test(trimmed)) {
          inFence = false
        }
        return line
      }
      if (inFence) return line
      if (/^[ \t]*\$\$(?:[ \t]*\$\$|\$+)[ \t\r]*$/.test(line)) return ""
      const singleDisplay = /^([ \t]*)\$\$(.+?)\$\$\s*$/.exec(line)
      if (singleDisplay && !singleDisplay[2]!.includes("$$")) {
        return `${singleDisplay[1]}$$\n${singleDisplay[2]!.trim()}\n${singleDisplay[1]}$$`
      }
      return line
    })
    .join("\n")
}

/** 将不含围栏块的行内文本切分为纯文本、行内代码与数学公式片段（先经过货币保护）。 */
export function splitMarkdownMath(input: string): MathSegment[] {
  const text = escapeCurrencyDollars(input)
  const out: MathSegment[] = []
  let buf = ""
  let i = 0
  const n = text.length

  const flushText = () => {
    if (buf) {
      out.push({ kind: "text", value: buf })
      buf = ""
    }
  }

  while (i < n) {
    const c = text[i]!
    if (c === "\\" && i + 1 < n) {
      const next = text[i + 1]!
      if (next === "$") {
        buf += "$"
        i += 2
        continue
      }
      buf += c + next
      i += 2
      continue
    }

    if (c === "`") {
      let ticks = 1
      while (i + ticks < n && text[i + ticks] === "`") ticks++
      const closer = "`".repeat(ticks)
      let search = i + ticks
      let closeAt = -1
      while (search < n) {
        const idx = text.indexOf(closer, search)
        if (idx < 0) break
        let runLen = ticks
        while (idx + runLen < n && text[idx + runLen] === "`") runLen++
        if (runLen === ticks) {
          closeAt = idx
          break
        }
        search = idx + runLen
      }
      if (closeAt > 0) {
        flushText()
        out.push({ kind: "code", value: text.slice(i + ticks, closeAt).trim() })
        i = closeAt + ticks
        continue
      }
    }

    if (c === "$" && text[i + 1] === "$") {
      let search = i + 2
      let closeAt = -1
      while (search < n) {
        if (text[search] === "\\" && search + 1 < n) {
          search += 2
          continue
        }
        if (text[search] === "$" && text[search + 1] === "$") {
          closeAt = search
          break
        }
        search++
      }
      if (closeAt > i + 2) {
        const inner = text.slice(i + 2, closeAt).trim()
        if (inner) {
          flushText()
          out.push({ kind: "display-math", value: inner })
        }
        i = closeAt + 2
        continue
      }
    }

    if (c === "$") {
      let search = i + 1
      let closeAt = -1
      while (search < n) {
        if (text[search] === "\\" && search + 1 < n) {
          search += 2
          continue
        }
        if (text[search] === "\n") {
          let ahead = search + 1
          while (ahead < n && (text[ahead] === " " || text[ahead] === "\t")) ahead++
          if (ahead < n && text[ahead] === "\n") break
        }
        if (text[search] === "$") {
          closeAt = search
          break
        }
        search++
      }
      if (closeAt > i + 1) {
        const inner = text.slice(i + 1, closeAt)
        if (inner.trim()) {
          flushText()
          out.push({ kind: "inline-math", value: inner.trim() })
          i = closeAt + 1
          continue
        }
      }
    }

    buf += c
    i++
  }

  flushText()
  return out
}
