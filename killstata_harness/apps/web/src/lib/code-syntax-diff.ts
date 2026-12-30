/** 零依赖源码词法高亮与行级 Diff 引擎（纯函数，线性 O(n) 扫描，无回溯正则）。 */

export type CodeLang = "python" | "stata" | "r" | "json" | "tex" | "plain"
export type SyntaxTokenKind = "kw" | "str" | "num" | "comment" | "fn" | "op" | "plain"
export type SyntaxToken = { kind: SyntaxTokenKind; text: string }
export type DiffLine = { kind: "equal" | "add" | "remove"; text: string; oldLine: number | null; newLine: number | null }
export type DiffResult = { lines: DiffLine[]; added: number; removed: number; unchanged: number; truncated: boolean }
export type SideBySideRow = { left: DiffLine | null; right: DiffLine | null }
export type DiffChunk =
  | { kind: "lines"; lines: DiffLine[]; startIndex: number }
  | { kind: "collapsed"; count: number; lines: DiffLine[]; startIndex: number }

const DEFAULT_MAX_LINES = 2500
const MAX_DP_CELLS = 2_000_000
const EXTRA_EXTS = new Set(["sh", "sql", "yml", "yaml", "toml"])
const LANG_BY_EXT: Record<string, CodeLang> = {
  py: "python", do: "stata", ado: "stata", r: "r", rmd: "r", json: "json", tex: "tex",
}
const EXTRA_LABEL: Record<string, string> = { sh: "Shell", sql: "SQL", yml: "YAML", yaml: "YAML", toml: "TOML" }
const LANG_LABEL: Record<CodeLang, string> = {
  python: "Python", stata: "Stata", r: "R", json: "JSON", tex: "LaTeX", plain: "纯文本",
}

const KW_BY_LANG: Partial<Record<CodeLang, ReadonlySet<string>>> = {
  python: new Set("False None True and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield".split(" ")),
  stata: new Set("ado append areg assert by bys bysort capture cd clear collapse csdid decode describe destring did_multiplegt do drop egen else encode end ereturn estout eststo esttab export foreach forvalues gen generate global graph gsort if import in ivreghdfe keep label lincom list local log logit margins matrix merge noisily outreg2 ppmlhdfe predict preserve probit program qui quietly rdrobust reg reghdfe regress rename replace reshape restore return save scalar set sort sum summarize tab tabulate tempfile tempvar test tostring tsset twoway use using version while xtreg xtset".split(" ")),
  r: new Set("FALSE Inf NA NULL NaN TRUE att_gt break data.frame else feglm felm feols filter fixest for function ggplot glm group_by if in inner_join ivreg left_join library lm mutate next rdrobust repeat require return select source summarise summarize tibble while".split(" ")),
  json: new Set(["true", "false", "null"]),
}
const TEX_KW = new Set(
  "\\begin \\bottomrule \\caption \\centering \\documentclass \\end \\include \\input \\label \\midrule \\newcommand \\ref \\section \\subsection \\toprule \\usepackage".split(" "),
)
const TWO_CHAR_OPS = new Set("== != <= >= <- -> |> ** // += -= *= /= && || :: :=".split(" "))
const ONE_CHAR_OPS = new Set("= + - * / % < > ! & | ^ ~ : $ @".split(" "))
const PY_PREFIX1 = new Set(["r", "R", "f", "F", "b", "B", "u", "U"])
const PY_PREFIX2 = new Set(["rf", "fr", "rb", "br"])

function fileExtension(filename: string): string {
  const clean = filename.trim().split(/[?#]/)[0] ?? ""
  const base = clean.split(/[\\/]/).pop() ?? ""
  const dot = base.lastIndexOf(".")
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase()
}

export function detectCodeLanguage(filename: string): CodeLang {
  return LANG_BY_EXT[fileExtension(filename)] ?? "plain"
}

export function isCodeHighlightable(filename: string): boolean {
  return detectCodeLanguage(filename) !== "plain" || EXTRA_EXTS.has(fileExtension(filename))
}

export function codeLanguageLabel(lang: CodeLang, filename?: string): string {
  if (lang !== "plain") return LANG_LABEL[lang]
  return (filename ? EXTRA_LABEL[fileExtension(filename)] : undefined) ?? LANG_LABEL.plain
}

export function splitCodeLines(text: string): string[] {
  if (!text) return []
  const norm = text.replace(/\r\n?/g, "\n")
  return (norm.endsWith("\n") ? norm.slice(0, -1) : norm).split("\n")
}

const isDigit = (c: number) => c >= 48 && c <= 57
const isSpace = (c: number) => c === 32 || c === 9
const isIdentStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
const isHex = (c: number) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)

function scanQuoted(line: string, start: number, quote: string, triple: boolean, allowEscape: boolean): number {
  const len = line.length
  let j = start + (triple ? 3 : 1)
  while (j < len) {
    const c = line[j]!
    if (allowEscape && c === "\\" && j + 1 < len) { j += 2; continue }
    if (triple ? (c === quote && line[j + 1] === quote && line[j + 2] === quote) : c === quote) {
      return j + (triple ? 3 : 1)
    }
    j++
  }
  return len
}

function scanNumber(line: string, start: number, lang: CodeLang): number {
  const len = line.length
  const py = lang === "python"
  let j = start
  if (line[j] === "0" && (line[j + 1] === "x" || line[j + 1] === "X") && (py || lang === "r")) {
    j += 2
    while (j < len && (isHex(line.charCodeAt(j)) || (py && line[j] === "_"))) j++
    return j
  }
  while (j < len && (isDigit(line.charCodeAt(j)) || (py && line[j] === "_"))) j++
  if (j < len && line[j] === "." && ((j + 1 < len && isDigit(line.charCodeAt(j + 1))) || (j > start && lang !== "json"))) {
    j++
    while (j < len && (isDigit(line.charCodeAt(j)) || (py && line[j] === "_"))) j++
  }
  if (j < len && (line[j] === "e" || line[j] === "E")) {
    let k = j + 1
    if (k < len && (line[k] === "+" || line[k] === "-")) k++
    if (k < len && isDigit(line.charCodeAt(k))) {
      j = k + 1
      while (j < len && (isDigit(line.charCodeAt(j)) || (py && line[j] === "_"))) j++
    }
  }
  if (j < len && ((py && (line[j] === "j" || line[j] === "J")) || (lang === "r" && line[j] === "L"))) j++
  return j
}

export function tokenizeCodeLine(line: string, lang: CodeLang): SyntaxToken[] {
  const len = line.length
  if (len === 0) return []
  if (lang === "plain") return [{ kind: "plain", text: line }]

  const tokens: SyntaxToken[] = []
  const push = (kind: SyntaxTokenKind, text: string) => {
    if (!text) return
    const prev = tokens[tokens.length - 1]
    if (prev && prev.kind === kind) prev.text += text
    else tokens.push({ kind, text })
  }

  const kwSet = KW_BY_LANG[lang]
  let onlySpaces = true
  let i = 0

  while (i < len) {
    const ch = line[i]!
    const code = line.charCodeAt(i)

    if (isSpace(code)) {
      let j = i + 1
      while (j < len && isSpace(line.charCodeAt(j))) j++
      push("plain", line.slice(i, j))
      i = j
      continue
    }

    if (((lang === "python" || lang === "r") && ch === "#") || (lang === "tex" && ch === "%")) {
      push("comment", line.slice(i))
      break
    }
    if (lang === "stata") {
      if ((ch === "*" && onlySpaces) || (ch === "/" && line[i + 1] === "/")) {
        push("comment", line.slice(i))
        break
      }
      if (ch === "/" && line[i + 1] === "*") {
        const end = line.indexOf("*/", i + 2)
        const next = end < 0 ? len : end + 2
        push("comment", line.slice(i, next))
        i = next; onlySpaces = false; continue
      }
    }
    onlySpaces = false

    if (lang === "tex" && ch === "\\") {
      if (i + 1 < len && (isIdentStart(line.charCodeAt(i + 1)) || line[i + 1] === "@")) {
        let j = i + 2
        while (j < len && (isIdentStart(line.charCodeAt(j)) || line[j] === "@")) j++
        const cmd = line.slice(i, j)
        push(TEX_KW.has(cmd) ? "kw" : "fn", cmd)
        i = j
      } else {
        const next = Math.min(len, i + 2)
        push("op", line.slice(i, next))
        i = next
      }
      continue
    }

    if (lang === "python" && PY_PREFIX1.has(ch)) {
      const q1 = line[i + 1]
      const q2 = line[i + 2]
      const qIdx = (q1 === '"' || q1 === "'") ? i + 1
        : (q1 && PY_PREFIX2.has((ch + q1).toLowerCase()) && (q2 === '"' || q2 === "'") ? i + 2 : -1)
      if (qIdx >= 0) {
        const q = line[qIdx]!
        const end = scanQuoted(line, qIdx, q, line[qIdx + 1] === q && line[qIdx + 2] === q, true)
        push("str", line.slice(i, end))
        i = end; continue
      }
    }

    if (lang === "stata" && ch === "`" && line[i + 1] === '"') {
      let j = i + 2
      let depth = 1
      while (j < len && depth > 0) {
        if (line[j] === "`" && line[j + 1] === '"') { depth++; j += 2 }
        else if (line[j] === '"' && line[j + 1] === "'") { depth--; j += 2 }
        else j++
      }
      push("str", line.slice(i, j))
      i = j; continue
    }

    if ((ch === '"' && lang !== "tex") || (ch === "'" && (lang === "python" || lang === "r"))) {
      const end = scanQuoted(line, i, ch, lang === "python" && line[i + 1] === ch && line[i + 2] === ch, lang !== "stata")
      push("str", line.slice(i, end))
      i = end; continue
    }

    if (isDigit(code) || (ch === "." && i + 1 < len && isDigit(line.charCodeAt(i + 1)))) {
      const end = scanNumber(line, i, lang)
      push("num", line.slice(i, end))
      i = end; continue
    }

    if (isIdentStart(code)) {
      let j = i + 1
      while (j < len && (isIdentStart(line.charCodeAt(j)) || isDigit(line.charCodeAt(j)) || (lang === "r" && line[j] === "."))) j++
      const word = line.slice(i, j)
      if (kwSet?.has(word)) push("kw", word)
      else if (lang === "python" || lang === "stata" || lang === "r") {
        let k = j
        while (k < len && isSpace(line.charCodeAt(k))) k++
        push(k < len && line[k] === "(" ? "fn" : "plain", word)
      } else push("plain", word)
      i = j; continue
    }

    if (lang === "r" && ch === "%" && line[i + 1] === ">" && line[i + 2] === "%") { push("op", "%>%"); i += 3; continue }
    if (i + 1 < len && TWO_CHAR_OPS.has(line.slice(i, i + 2))) { push("op", line.slice(i, i + 2)); i += 2; continue }
    if (ONE_CHAR_OPS.has(ch)) { push("op", ch); i += 1; continue }

    push("plain", ch)
    i += 1
  }
  return tokens
}

export function computeLineDiff(leftText: string, rightText: string, opts?: { maxLines?: number }): DiffResult {
  const rawMax = opts?.maxLines
  const maxLines = typeof rawMax === "number" && Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : DEFAULT_MAX_LINES
  const rawLeft = splitCodeLines(leftText)
  const rawRight = splitCodeLines(rightText)
  let truncated = rawLeft.length > maxLines || rawRight.length > maxLines
  const left = rawLeft.length > maxLines ? rawLeft.slice(0, maxLines) : rawLeft
  const right = rawRight.length > maxLines ? rawRight.slice(0, maxLines) : rawRight

  let prefix = 0
  const minLen = Math.min(left.length, right.length)
  while (prefix < minLen && left[prefix] === right[prefix]) prefix++
  let suffix = 0
  const maxSuffix = minLen - prefix
  while (suffix < maxSuffix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix++

  const leftMid = left.slice(prefix, left.length - suffix)
  const rightMid = right.slice(prefix, right.length - suffix)
  const lines: DiffLine[] = []
  let oldNo = 1
  let newNo = 1
  let added = 0
  let removed = 0
  let unchanged = 0

  const emitEqual = (text: string) => { lines.push({ kind: "equal", text, oldLine: oldNo++, newLine: newNo++ }); unchanged++ }
  const emitRemove = (text: string) => { lines.push({ kind: "remove", text, oldLine: oldNo++, newLine: null }); removed++ }
  const emitAdd = (text: string) => { lines.push({ kind: "add", text, oldLine: null, newLine: newNo++ }); added++ }

  for (let i = 0; i < prefix; i++) emitEqual(left[i]!)

  const m = leftMid.length
  const n = rightMid.length
  if (m === 0) {
    for (let j = 0; j < n; j++) emitAdd(rightMid[j]!)
  } else if (n === 0) {
    for (let i = 0; i < m; i++) emitRemove(leftMid[i]!)
  } else if (m * n <= MAX_DP_CELLS) {
    const cols = n + 1
    const dp = new Int32Array((m + 1) * cols)
    for (let i = m - 1; i >= 0; i--) {
      const row = i * cols
      const nextRow = (i + 1) * cols
      const li = leftMid[i]!
      for (let j = n - 1; j >= 0; j--) {
        if (li === rightMid[j]!) dp[row + j] = dp[nextRow + j + 1]! + 1
        else dp[row + j] = dp[nextRow + j]! >= dp[row + j + 1]! ? dp[nextRow + j]! : dp[row + j + 1]!
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (leftMid[i] === rightMid[j]) { emitEqual(leftMid[i]!); i++; j++ }
      else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) { emitRemove(leftMid[i]!); i++ }
      else { emitAdd(rightMid[j]!); j++ }
    }
    while (i < m) emitRemove(leftMid[i++]!)
    while (j < n) emitAdd(rightMid[j++]!)
  } else {
    truncated = true
    for (let i = 0; i < m; i++) emitRemove(leftMid[i]!)
    for (let j = 0; j < n; j++) emitAdd(rightMid[j]!)
  }

  for (let i = left.length - suffix; i < left.length; i++) emitEqual(left[i]!)
  return { lines, added, removed, unchanged, truncated }
}

export function buildSideBySideRows(lines: readonly DiffLine[]): SideBySideRow[] {
  const rows: SideBySideRow[] = []
  let i = 0
  while (i < lines.length) {
    const cur = lines[i]!
    if (cur.kind === "equal") { rows.push({ left: cur, right: cur }); i++; continue }
    const removes: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i]!.kind !== "equal") {
      const item = lines[i]!
      if (item.kind === "remove") removes.push(item)
      else adds.push(item)
      i++
    }
    for (let k = 0; k < Math.max(removes.length, adds.length); k++) {
      rows.push({ left: removes[k] ?? null, right: adds[k] ?? null })
    }
  }
  return rows
}

export function collapseDiffContext(lines: readonly DiffLine[], contextLines = 3): DiffChunk[] {
  const len = lines.length
  if (len === 0) return []
  const ctx = Number.isFinite(contextLines) ? Math.max(0, Math.floor(contextLines)) : 3
  const keep = new Uint8Array(len)
  for (let i = 0; i < len; i++) {
    if (lines[i]!.kind !== "equal") {
      for (let j = Math.max(0, i - ctx); j <= Math.min(len - 1, i + ctx); j++) keep[j] = 1
    }
  }
  const chunks: DiffChunk[] = []
  let i = 0
  while (i < len) {
    const isKept = keep[i] === 1
    const startIndex = i
    while (i < len && (keep[i] === 1) === isKept) i++
    const slice = lines.slice(startIndex, i)
    chunks.push(isKept ? { kind: "lines", lines: slice, startIndex } : { kind: "collapsed", count: slice.length, lines: slice, startIndex })
  }
  return chunks
}
