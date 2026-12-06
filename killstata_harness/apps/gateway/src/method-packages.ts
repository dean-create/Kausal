// 本地方法包是不可变数据与代码资源；保存、选择和只读物化均不执行代码。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import type { ExecutionStep } from "../../../packages/contract/src/execution-plan"
import type { Delivery, MethodDraftCandidate, MethodDraftPreview, MethodDraftRequest, MethodDraftScaffoldResult, MethodMaterialization, MethodPackageDraft, MethodPackageSaveRequest, MethodPackageSelection, MethodPackageSelectionRequest, MethodPackageSummary, MethodPackageVersion, MethodParameter, MethodScalar, MethodScaffoldRequest, SharedMethodBundle } from "../../../packages/contract/src/method-package"
export type { MethodDraftScaffoldResult, MethodScaffoldRequest }
import { paths } from "./config"
import { finalizeFileMode, isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_NONBLOCK_FLAGS, safeFchmodSync, safeRmSync } from "./lib/file-safety"
import { readCompletedManagedRun } from "./managed-run"
import { methodQualification } from "./method-check-records"
import type { WorkspacePaths } from "./workspaces"

type Workspace = { root: string; inputs: string; outputs: string; codexHome: string }
type ErrorCode = "method_invalid" | "method_missing" | "method_conflict" | "method_changed" | "method_limit" | "method_not_applicable" | "method_unavailable"
export class MethodPackageError extends Error {
  readonly status: number
  constructor(readonly code: ErrorCode) {
    super(({ method_invalid: "方法包参数、草稿或资源无效。", method_missing: "指定的方法包、版本或草稿不存在。", method_conflict: "方法包或启用版本已变化，请重新读取后保存。", method_changed: "方法包来源、当前选择或只读副本发生变化。", method_limit: "方法包超过固定文件、数量或大小限制。", method_not_applicable: "当前工作区未启用指定的方法包版本。", method_unavailable: "方法包记录无法稳定读取或发布，未回退旧版本。" })[code])
    this.status = ({ method_invalid: 400, method_missing: 404, method_conflict: 409, method_changed: 409, method_limit: 413, method_not_applicable: 422, method_unavailable: 503 })[code]
  }
}
const DRAFT_BYTES = 256 * 1024, FILE_BYTES = 512 * 1024, TOTAL_BYTES = 2 * 1024 * 1024, MAX_FILES = 32, MAX_ITEMS = 200
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const uuid = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const digest = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const count = (v: any): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
function need(v: unknown, code: ErrorCode = "method_invalid"): asserts v { if (!v) throw new MethodPackageError(code) }
function guard<T>(run: () => T, code: ErrorCode = "method_unavailable"): T { try { return run() } catch (e) { if (e instanceof MethodPackageError) throw e; throw new MethodPackageError(code) } }
const sha = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : object(v) ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
const document = (v: unknown) => Buffer.from(JSON.stringify(v) + "\n")
function fields(v: any, names: string) { const keys = names.split(" "); need(object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k))); return v }
type QuoteKind = '"""' | "'''" | '\\"\\"\\"' | "\\'\\'\\'" | '"' | "'" | '\\"' | "\\'"
type OuterQuote = '"' | "'" | null
type RedactSpan = { start: number; end: number; replacement: string }
type UnclosedStrInfo = {
  memoKey: string
  contentStart: number
  closedExprSpans: Array<[number, number]>
  unclosedExprStart: number
}
type BraceEntry = {
  pos: number
  eb: number
  colonPoisoned: boolean
}
type UnclosedExprInfo = {
  memoKey: string
  exprStart: number
  scanLimit: number
}
type ScanEndResult =
  | { closed: true; matchEnd: number; contentEnd: number; units: number; staticUnits: number; hasDynamicInterp: boolean }
  | { closed: false; failUntil: number; unclosedStrStarts: UnclosedStrInfo[]; unclosedExprStarts: UnclosedExprInfo[] }
type UnclosedEntry = {
  contentStart: number
  coverEnd: number
  closedExprSpans: Array<[number, number]>
  spanCursor: number
}
type ParsedGroupEntry = {
  endPos: number
  limit: number
  closed: boolean
  val: ExprVal
  indexSelfHitNode?: number
  isSlice?: boolean
}
type AbortedGroupEntry = {
  endPos: number
  limit: number
  closed: boolean
}
type UnclosedMemo = {
  exactStarts: Map<string, Set<number>>
  entriesByKey: Map<string, UnclosedEntry[]>
  exprByKey: Map<string, Map<number, number>>
  lastCommentStart: number
  lastCommentEnd: number
  closedAnnBrackets: Map<number, { end: number; limit: number }>
  unclosedAnnBrackets: Map<number, number>
  failedTernaryIf: Map<number, number>
  unclosedPep695Brackets: Map<number, number>
  parsedGroups: Map<string, ParsedGroupEntry>
  abortedGroups: Map<string, AbortedGroupEntry>
}
type StrFrame = {
  kind: "str"
  quoteKind: QuoteKind
  q: '"' | "'"
  isTriple: boolean
  isRaw: boolean
  isFString: boolean
  isEscaped: boolean
  insideOuterOnLine: boolean
  crossedNewline: boolean
  crossedAnyNewline: boolean
  contentStart: number
  units: number
  staticUnits: number
  hasDynamicInterp: boolean
  closedExprSpans: Array<[number, number]>
  unclosedExprStart: number
}
type ExprFrame = {
  kind: "expr"
  exprStart: number
  braceDepth: number
  exprBracketDepth: number
  inFormatSpec: boolean
  literalUnits: number
  enclosingTriple: boolean
  enclosingEscaped: boolean
  enclosingQ: '"' | "'"
  braceEntries: BraceEntry[]
}
type ScanFrame = StrFrame | ExprFrame
type LineStrFrame = {
  kind: "str"
  quote: '"' | "'"
  quoteKind: QuoteKind
  isTriple: boolean
  isRaw: boolean
  isFString: boolean
  isEscaped: boolean
  contentStart: number
  enclosingEnd: number
  strBrackets: Array<"(" | "[" | "{">
  strDblBraceDepths: number[]
  strNonParen: Array<{ ch: "[" | "{"; idx: number }>
  strLambdaHeaderDepths: number[]
  strDefParenDepths: number[]
  strClauseBreakByDepth: number[]
  strInnerQuote: '"' | "'" | null
  strInnerQuoteStart: number
  strInnerQuoteEnd: number
}
type LineExprFrame = {
  kind: "expr"
  braceDepth: number
  exprBracketDepth: number
  exprBrackets: Array<"(" | "[" | "{">
  exprNonParen: Array<{ ch: "[" | "{"; idx: number }>
  lambdaHeaderDepths: number[]
  exprDefParenDepths: number[]
  exprClauseBreakByDepth: number[]
  inFormatSpec: boolean
  enclosingTriple: boolean
  enclosingEscaped: boolean
  enclosingQ: '"' | "'"
}
type LineFrame = LineStrFrame | LineExprFrame
type ExprKind = "str" | "cmp" | "other" | "list" | "dict" | "set"
type IntBound = { readonly min: number; readonly max: number }
type PairElems = {
  readonly keyIntMask: number
  readonly keyBounds: ReadonlyArray<IntBound | null> | null
  readonly keyListMask: number
  readonly keyDictMask: number
  readonly keySetMask: number
  readonly valIntMask: number
  readonly valBounds: ReadonlyArray<IntBound | null> | null
  readonly valListMask: number
  readonly valDictMask: number
  readonly valSetMask: number
  readonly valDictKeyMask: number
  readonly valDictKeyBounds: ReadonlyArray<IntBound | null> | null
  readonly valDictKeyListMask: number
  readonly valDictKeySetMask: number
}
type SegRun = {
  quoteStart: number
  contentStart: number
  contentEnd: number
  matchEnd: number
  kind: QuoteKind
  units: number
  allMasked: boolean
}
type ExprVal = {
  kind: ExprKind
  units: number
  nonCondUnits: number
  minNonCondUnits: number
  condUnits: number
  condSafe: boolean
  spanNode: number
  condSpanNode: number
  selfHitNode: number
  walrusHitNode: number
  unhitUnits: number
  segRun: SegRun | null
  segRunMustEmit: boolean
  fromCondCmp: boolean
  intVal: number | null
  mulIntMin: number | null
  mulIntMax: number | null
  noStrMul: boolean
  mayBeInt: boolean
  constTruth: boolean | null
  elemIntDepthMask: number
  elemBounds: ReadonlyArray<IntBound | null> | null
  mayBeList: boolean
  mayBeDict: boolean
  mayBeSet: boolean
  hasUnknownOther: boolean
  elemListDepthMask: number
  elemDictDepthMask: number
  elemSetDepthMask: number
  dictKeyIntDepthMask: number
  dictKeyBounds: ReadonlyArray<IntBound | null> | null
  dictKeyListDepthMask: number
  dictKeySetDepthMask: number
  pairElems: PairElems | null
  elemPairElems: PairElems | null
  isBareIdent: boolean
  identName: string | null
  isPlainStrLiteral: boolean
  methodReceiver: ExprVal | null
  methodReturnKind: "str" | "list" | null
}
type SpanArena = {
  kind: number[]
  left: number[]
  right: number[]
  emitted: number[]
}

const SECRET_KEY_SOURCE = String.raw`(?:api[_-]?key|access[_-]?token|secret[_-]?key)[A-Za-z0-9_.-]{0,32}(?:"""|'''|(?:\\"){3}|(?:\\'){3}|\\?["'])?(?:\s*\])?`
const SECRET_KEY_HINT_RE = /(?:api[_-]?key|access[_-]?token|secret[_-]?key)/i
const SECRET_ASSIGN_AT_RE = /(?:api[_-]?key|access[_-]?token|secret[_-]?key)[A-Za-z0-9_.-]{0,32}(?:"""|'''|(?:\\"){3}|(?:\\'){3}|\\?["'])?(?:[ \t]*\])?[ \t]*(?::=|[:=])/iy
const MAX_SCAN_DEPTH = 4
const IDENT_CHAR_RE = /[A-Za-z0-9_]/
const PY_STRING_PREDECESSOR_KEYWORDS = new Set([
  "and",
  "assert",
  "await",
  "case",
  "elif",
  "else",
  "except",
  "from",
  "if",
  "in",
  "is",
  "match",
  "not",
  "or",
  "raise",
  "return",
  "while",
  "with",
  "yield",
])
const PY_NUMERIC_LITERAL_RE = /^(?:0[xX](?:_?[0-9a-fA-F])+|0[bB](?:_?[01])+|0[oO](?:_?[0-7])+|(?:\d(?:_?\d)*\.(?:\d(?:_?\d)*)?|\.\d(?:_?\d)*|\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?[jJ]?)$/
const TWO_CHAR_PY_PREFIXES = new Set(["fr", "rf", "br", "rb"])
const ONE_CHAR_PY_PREFIXES = new Set(["f", "r", "b", "u"])
const CONTROL_FLOW_CLAUSE_HEAD_RE = /^(?:if|elif|while|for|with|assert|except|case|match)\b/i
const EMPTY_EXPR_SPANS: Array<[number, number]> = []
const EMPTY_EXPR_INFOS: UnclosedExprInfo[] = []

function createUnclosedMemo(): UnclosedMemo {
  return {
    exactStarts: new Map(),
    entriesByKey: new Map(),
    exprByKey: new Map(),
    lastCommentStart: -1,
    lastCommentEnd: -1,
    closedAnnBrackets: new Map(),
    unclosedAnnBrackets: new Map(),
    failedTernaryIf: new Map(),
    unclosedPep695Brackets: new Map(),
    parsedGroups: new Map(),
    abortedGroups: new Map(),
  }
}

function isExprMemoizedUnclosed(memo: UnclosedMemo | undefined, memoKey: string, exprStart: number, scanLimit: number): boolean {
  const recordedLimit = memo?.exprByKey.get(memoKey)?.get(exprStart)
  return recordedLimit !== undefined && recordedLimit >= scanLimit
}

function isMemoizedUnclosed(memo: UnclosedMemo, memoKey: string, pos: number): boolean {
  if (memo.exactStarts.get(memoKey)?.has(pos)) return true
  const entries = memo.entriesByKey.get(memoKey)
  if (!entries || entries.length === 0) return false
  let write = 0
  let hit = false
  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx]!
    if (pos >= entry.coverEnd) continue
    entries[write++] = entry
    if (hit || pos < entry.contentStart) continue
    while (entry.spanCursor < entry.closedExprSpans.length && entry.closedExprSpans[entry.spanCursor]![1] <= pos) {
      entry.spanCursor++
    }
    if (entry.spanCursor < entry.closedExprSpans.length && entry.closedExprSpans[entry.spanCursor]![0] <= pos) {
      continue
    }
    hit = true
  }
  entries.length = write
  return hit
}

function recordUnclosed(memo: UnclosedMemo, res: Extract<ScanEndResult, { closed: false }>): void {
  for (const s of res.unclosedStrStarts) {
    let exact = memo.exactStarts.get(s.memoKey)
    if (!exact) { exact = new Set(); memo.exactStarts.set(s.memoKey, exact) }
    exact.add(s.contentStart)
    const coverEnd = s.unclosedExprStart >= 0 ? s.unclosedExprStart : res.failUntil
    if (s.contentStart < coverEnd) {
      let entries = memo.entriesByKey.get(s.memoKey)
      if (!entries) { entries = []; memo.entriesByKey.set(s.memoKey, entries) }
      entries.push({ contentStart: s.contentStart, coverEnd, closedExprSpans: s.closedExprSpans, spanCursor: 0 })
    }
  }
  for (const e of res.unclosedExprStarts) {
    let byStart = memo.exprByKey.get(e.memoKey)
    if (!byStart) { byStart = new Map(); memo.exprByKey.set(e.memoKey, byStart) }
    const prev = byStart.get(e.exprStart) ?? -1
    if (e.scanLimit > prev) byStart.set(e.exprStart, e.scanLimit)
  }
}

function isKeywordBeforeQuote(text: string, pos: number): boolean {
  let wordStart = pos
  while (wordStart > 0 && pos - wordStart < 12) {
    const ch = text[wordStart - 1]!
    if (ch >= "a" && ch <= "z") wordStart--
    else break
  }
  if (wordStart === pos) return false
  let kw = text.slice(wordStart, pos)
  if (!PY_STRING_PREDECESSOR_KEYWORDS.has(kw)) {
    if (
      kw.length >= 3 &&
      kw[0] === "j" &&
      wordStart > 0 &&
      /[0-9.]/.test(text[wordStart - 1]!) &&
      PY_STRING_PREDECESSOR_KEYWORDS.has(kw.slice(1)) &&
      kw.slice(1) !== "from"
    ) {
      wordStart++
      kw = kw.slice(1)
    } else {
      return false
    }
  }
  if (wordStart === 0) return true
  const prev = text[wordStart - 1]!
  if (!/[A-Za-z0-9_.]/.test(prev)) {
    return !/\p{ID_Continue}/u.test(prev)
  }
  if (kw === "from") return false
  let numStart = wordStart
  while (numStart > 0 && wordStart - numStart <= 64 && /[A-Za-z0-9_.]/.test(text[numStart - 1]!)) {
    numStart--
  }
  if (wordStart - numStart > 64) return false
  if (numStart > 0 && /\p{ID_Continue}/u.test(text[numStart - 1]!)) return false
  const numStr = text.slice(numStart, wordStart)
  if (!PY_NUMERIC_LITERAL_RE.test(numStr)) return false
  if (/^0[xX]/.test(numStr) && /^[0-9a-fA-F]/.test(kw)) return false
  return true
}

function detectQuoteKind(text: string, pos: number, scanLimit = text.length): { kind: QuoteKind; openLen: number } | null {
  if (pos + 3 <= scanLimit && text.startsWith('"""', pos)) return { kind: '"""', openLen: 3 }
  if (pos + 3 <= scanLimit && text.startsWith("'''", pos)) return { kind: "'''", openLen: 3 }
  if (pos + 6 <= scanLimit && text.startsWith('\\"\\"\\"', pos)) return { kind: '\\"\\"\\"', openLen: 6 }
  if (pos + 6 <= scanLimit && text.startsWith("\\'\\'\\'", pos)) return { kind: "\\'\\'\\'", openLen: 6 }
  if (pos >= scanLimit) return null
  const ch = text[pos]
  if (ch === '"') return { kind: '"', openLen: 1 }
  if (ch === "'") return { kind: "'", openLen: 1 }
  if (pos + 2 <= scanLimit && text.startsWith('\\"', pos)) return { kind: '\\"', openLen: 2 }
  if (pos + 2 <= scanLimit && text.startsWith("\\'", pos)) return { kind: "\\'", openLen: 2 }
  return null
}

function detectStringStart(
  text: string,
  pos: number,
  options: { escapedAllowed: boolean; requireWordBoundary: boolean },
  scanLimit = text.length,
): { quoteStart: number; contentStart: number; kind: QuoteKind; isRaw: boolean; isFString: boolean } | null {
  const blockedByIdent = options.requireWordBoundary && pos > 0 && IDENT_CHAR_RE.test(text[pos - 1]!)
  if (!blockedByIdent && pos + 2 <= scanLimit) {
    const p2 = text.slice(pos, pos + 2).toLowerCase()
    if (TWO_CHAR_PY_PREFIXES.has(p2)) {
      const q = detectQuoteKind(text, pos + 2, scanLimit)
      if (q && (options.escapedAllowed || !q.kind.startsWith("\\"))) {
        return { quoteStart: pos + 2, contentStart: pos + 2 + q.openLen, kind: q.kind, isRaw: p2.includes("r"), isFString: p2.includes("f") }
      }
    }
  }
  if (!blockedByIdent && pos + 1 <= scanLimit) {
    const p1 = text[pos]!.toLowerCase()
    if (ONE_CHAR_PY_PREFIXES.has(p1)) {
      const q = detectQuoteKind(text, pos + 1, scanLimit)
      if (q && (options.escapedAllowed || !q.kind.startsWith("\\"))) {
        return { quoteStart: pos + 1, contentStart: pos + 1 + q.openLen, kind: q.kind, isRaw: p1 === "r", isFString: p1 === "f" }
      }
    }
  }
  if (blockedByIdent && !isKeywordBeforeQuote(text, pos)) return null
  const q = detectQuoteKind(text, pos, scanLimit)
  if (q && (options.escapedAllowed || !q.kind.startsWith("\\"))) {
    return { quoteStart: pos, contentStart: pos + q.openLen, kind: q.kind, isRaw: false, isFString: false }
  }
  return null
}

function skipInlineWs(text: string, pos: number, allowNewlines: boolean, scanLimit = text.length): number {
  let i = pos
  while (i < scanLimit) {
    const ch = text[i]!
    if (ch === " " || ch === "\t") { i++; continue }
    if (ch === "\\" && i + 1 < scanLimit && (text[i + 1] === "\n" || text[i + 1] === "\r")) {
      i += text[i + 1] === "\r" && i + 2 < scanLimit && text[i + 2] === "\n" ? 3 : 2
      continue
    }
    if (allowNewlines) {
      if (ch === "\n" || ch === "\r") { i++; continue }
      if (ch === "#") {
        while (i < scanLimit && text[i] !== "\n" && text[i] !== "\r") i++
        continue
      }
    }
    break
  }
  return i
}

function getClauseBreakBeforeKey(text: string, keyStart: number): number {
  let clauseStart = keyStart
  while (clauseStart > 0) {
    const prev = text[clauseStart - 1]!
    if (prev === "\n" || prev === "\r" || prev === ";" || prev === ":") break
    clauseStart--
  }
  return clauseStart
}

function hasUnquotedLambdaWithoutOpenBraceRange(text: string, clauseStart: number, keyStart: number): boolean {
  let i = clauseStart
  let inQ: '"' | "'" | null = null
  let isTriple = false
  let active = false
  let braceBal = 0
  while (i < keyStart) {
    const c = text[i]!
    if (inQ !== null) {
      if (c === "\\") { i += 2; continue }
      if (isTriple) {
        if (c === inQ && i + 2 < keyStart && text[i + 1] === inQ && text[i + 2] === inQ) { inQ = null; isTriple = false; i += 3; continue }
      } else if (c === inQ) {
        inQ = null
      }
      i++
      continue
    }
    if (c === "#") {
      while (i < keyStart && text[i] !== "\n" && text[i] !== "\r") i++
      continue
    }
    if (c === '"' || c === "'") {
      if (i + 2 < keyStart && text[i + 1] === c && text[i + 2] === c) { inQ = c; isTriple = true; i += 3 }
      else { inQ = c; isTriple = false; i++ }
      continue
    }
    if (c === "{") { if (active) braceBal++; i++; continue }
    if (c === "}") { if (active && braceBal > 0) braceBal--; i++; continue }
    if (
      (c === "l" || c === "L") &&
      (i === clauseStart || !IDENT_CHAR_RE.test(text[i - 1]!)) &&
      /^lambda(?![A-Za-z0-9_])/i.test(text.slice(i, Math.min(keyStart, i + 7)))
    ) {
      active = true
      braceBal = 0
      i += 6
      continue
    }
    i++
  }
  return active && braceBal === 0
}

function hasUnquotedIfOrElifRange(
  text: string,
  clauseStart: number,
  keyStart: number,
  unclosedMemo?: UnclosedMemo,
  scanLimit = text.length,
): boolean {
  let i = clauseStart
  while (i < keyStart) {
    const ch = text[i]!
    if (ch === "#") {
      while (i < keyStart && text[i] !== "\n" && text[i] !== "\r") i++
      continue
    }
    if (
      ch === '"' ||
      ch === "'" ||
      ch === "\\" ||
      ((ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") &&
        i + 1 < keyStart)
    ) {
      const sub = detectStringStart(text, i, { escapedAllowed: true, requireWordBoundary: true }, scanLimit)
      if (sub) {
        const memoKey = `${sub.kind}:${sub.isFString ? 1 : 0}:${sub.isRaw ? 1 : 0}`
        if (unclosedMemo && isMemoizedUnclosed(unclosedMemo, memoKey, sub.contentStart)) break
        const res = scanStringEnd(text, sub.contentStart, sub.kind, sub.isRaw, sub.isFString, null, scanLimit, false, unclosedMemo)
        if (!res.closed) {
          if (unclosedMemo) recordUnclosed(unclosedMemo, res)
          break
        }
        i = res.matchEnd
        continue
      }
      if (ch === "\\") {
        i += i + 1 < keyStart && text[i + 1] === "\\" ? 2 : 1
        continue
      }
    }
    if (
      (ch === "i" || ch === "I" || ch === "e" || ch === "E") &&
      (i === clauseStart || (!IDENT_CHAR_RE.test(text[i - 1]!) && text[i - 1] !== "."))
    ) {
      const rest = text.slice(i, Math.min(keyStart, i + 5))
      if (/^elif(?![A-Za-z0-9_])/i.test(rest) || /^if(?![A-Za-z0-9_])/i.test(rest)) {
        return true
      }
    }
    i++
  }
  return false
}

function isControlFlowOrLambdaClause(
  text: string,
  clauseStart: number,
  keyStart: number,
  suppressControlFlow: boolean,
  lambdaOverride?: boolean,
  unclosedMemo?: UnclosedMemo,
  scanLimit = text.length,
): boolean {
  if (lambdaOverride === true) return true
  if (lambdaOverride === undefined && hasUnquotedLambdaWithoutOpenBraceRange(text, clauseStart, keyStart)) return true
  if (suppressControlFlow) return false
  let wsStart = clauseStart
  while (wsStart < keyStart && /\s/.test(text[wsStart]!)) wsStart++
  const head = text.slice(wsStart, Math.min(keyStart, wsStart + 16))
  if (/^(?:if|elif|while|for|with|assert|except|case|match|return|yield|raise)\b/i.test(head)) return true
  let wsEnd = keyStart
  while (wsEnd > clauseStart && /\s/.test(text[wsEnd - 1]!)) wsEnd--
  const tail = text.slice(Math.max(clauseStart, wsEnd - 8), wsEnd)
  if (/\b(?:and|or|not)$/i.test(tail)) return true
  return hasUnquotedIfOrElifRange(text, clauseStart, keyStart, unclosedMemo, scanLimit)
}

function findTypeAnnotationEquals(
  text: string,
  colonPos: number,
  keyStart: number,
  keyText: string,
  scanLimit = text.length,
  inBracket = false,
  unclosedMemo?: UnclosedMemo,
  allowQuotedSubscript = false,
  lambdaOverride?: boolean,
  clauseStartOrGetter?: number | (() => number),
): number {
  if (!allowQuotedSubscript && (keyText.endsWith('"') || keyText.endsWith("'"))) return -1
  if (lambdaOverride === true) return -1
  if (!inBracket || lambdaOverride === undefined) {
    const clauseStart =
      typeof clauseStartOrGetter === "function"
        ? clauseStartOrGetter()
        : (clauseStartOrGetter ?? getClauseBreakBeforeKey(text, keyStart))
    if (isControlFlowOrLambdaClause(text, clauseStart, keyStart, inBracket, lambdaOverride, unclosedMemo, scanLimit)) {
      return -1
    }
  }
  const limit = scanLimit
  let i = colonPos + 1
  const bracketStack: number[] = []
  let prevEndedWithIdent = false
  let sawToken = false
  const fail = (): number => {
    if (unclosedMemo) {
      for (const openPos of bracketStack) {
        const prev = unclosedMemo.unclosedAnnBrackets.get(openPos) ?? -1
        if (limit > prev) unclosedMemo.unclosedAnnBrackets.set(openPos, limit)
      }
    }
    return -1
  }

  while (i < limit) {
    i = skipInlineWs(text, i, bracketStack.length > 0 || inBracket, limit)
    if (i >= limit) return fail()
    const ch = text[i]!
    if (ch === "=" && bracketStack.length === 0) {
      return (i + 1 >= scanLimit || text[i + 1] !== "=") && sawToken ? i : fail()
    }
    if (
      ch === '"' ||
      ch === "'" ||
      ch === "\\" ||
      ((ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") &&
        i + 1 < limit)
    ) {
      const sub = detectStringStart(text, i, { escapedAllowed: true, requireWordBoundary: true }, limit)
      if (sub) {
        if (bracketStack.length === 0 && prevEndedWithIdent) return fail()
        const memoKey = `${sub.kind}:${sub.isFString ? 1 : 0}:${sub.isRaw ? 1 : 0}`
        if (unclosedMemo && isMemoizedUnclosed(unclosedMemo, memoKey, sub.contentStart)) return fail()
        const res = scanStringEnd(text, sub.contentStart, sub.kind, sub.isRaw, sub.isFString, null, limit, false, unclosedMemo)
        if (!res.closed) {
          if (unclosedMemo) recordUnclosed(unclosedMemo, res)
          return fail()
        }
        prevEndedWithIdent = true
        sawToken = true
        i = res.matchEnd
        continue
      }
      if (ch === "\\") {
        if (bracketStack.length > 0) {
          i += i + 1 < limit && text[i + 1] === "\\" ? 2 : 1
          continue
        }
        return fail()
      }
    }
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === ".") {
      if (bracketStack.length === 0 && prevEndedWithIdent) return fail()
      while (i < limit) {
        const c = text[i]!
        if ((c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "_" || c === ".") i++
        else break
      }
      prevEndedWithIdent = true
      sawToken = true
      continue
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      const failedLimit = unclosedMemo?.unclosedAnnBrackets.get(i)
      if (failedLimit !== undefined && failedLimit >= limit) return fail()
      const closed = unclosedMemo?.closedAnnBrackets.get(i)
      if (closed !== undefined && closed.limit >= limit) {
        if (closed.end > limit) return fail()
        prevEndedWithIdent = true
        sawToken = true
        i = closed.end
        continue
      }
      bracketStack.push(i)
      prevEndedWithIdent = false
      sawToken = true
      i++
      continue
    }
    if (ch === "]" || ch === ")" || ch === "}") {
      if (bracketStack.length === 0) return fail()
      const openPos = bracketStack.pop()!
      if (unclosedMemo) {
        const prev = unclosedMemo.closedAnnBrackets.get(openPos)
        if (!prev || limit > prev.limit) {
          unclosedMemo.closedAnnBrackets.set(openPos, { end: i + 1, limit })
        }
      }
      prevEndedWithIdent = true
      sawToken = true
      i++
      continue
    }
    if (ch === "|" || ch === "~") { prevEndedWithIdent = false; sawToken = true; i++; continue }
    if (bracketStack.length > 0) {
      prevEndedWithIdent = false
      sawToken = true
      i++
      continue
    }
    return fail()
  }
  return fail()
}

function failStackScan(failUntil: number, scanLimit: number, stack: ScanFrame[]): ScanEndResult {
  const unclosedStrStarts: UnclosedStrInfo[] = []
  const unclosedExprStarts: UnclosedExprInfo[] = []
  const exprScanLimit = failUntil < scanLimit ? Number.MAX_SAFE_INTEGER : scanLimit
  for (const frame of stack) {
    if (frame.kind === "str") {
      unclosedStrStarts.push({
        memoKey: `${frame.quoteKind}:${frame.isFString ? 1 : 0}:${frame.isRaw ? 1 : 0}`,
        contentStart: frame.contentStart,
        closedExprSpans: frame.closedExprSpans,
        unclosedExprStart: frame.unclosedExprStart,
      })
    } else {
      const memoKey = `${frame.enclosingTriple ? 1 : 0}:${frame.enclosingEscaped ? 1 : 0}:${frame.enclosingQ}`
      for (const entry of frame.braceEntries) {
        if (!entry.colonPoisoned) {
          unclosedExprStarts.push({
            memoKey,
            exprStart: entry.pos,
            scanLimit: exprScanLimit,
          })
        }
      }
    }
  }
  return { closed: false, failUntil, unclosedStrStarts, unclosedExprStarts }
}

function scanFStringStack(
  text: string,
  scanLimit: number,
  initialPos: number,
  rootFrame: StrFrame,
  firstExprStart: number,
  unclosedMemo?: UnclosedMemo,
): ScanEndResult {
  const stack: ScanFrame[] = [
    rootFrame,
    {
      kind: "expr",
      exprStart: firstExprStart,
      braceDepth: 1,
      exprBracketDepth: 0,
      inFormatSpec: false,
      literalUnits: 0,
      enclosingTriple: rootFrame.isTriple,
      enclosingEscaped: rootFrame.isEscaped,
      enclosingQ: rootFrame.q,
      braceEntries: [{ pos: firstExprStart, eb: 0, colonPoisoned: false }],
    },
  ]
  let i = initialPos

  while (i < scanLimit) {
    const top = stack[stack.length - 1]!
    const ch = text[i]!

    if (top.kind === "str") {
      if (top.isEscaped) {
        if (ch === "\\") {
          let bs = 0
          while (i + bs < scanLimit && text[i + bs] === "\\") bs++
          const after = i + bs < scanLimit ? text[i + bs] : undefined
          if (after === undefined) return failStackScan(scanLimit, scanLimit, stack)
          if (after === top.q) {
            if (bs % 4 === 1) {
              const trailingBsUnits = (bs - 1) / 4
              let closedMatchEnd = -1
              if (!top.isTriple) {
                closedMatchEnd = i + bs + 1
              } else if (
                i + bs + 4 < scanLimit &&
                text[i + bs + 1] === "\\" &&
                text[i + bs + 2] === top.q &&
                text[i + bs + 3] === "\\" &&
                text[i + bs + 4] === top.q
              ) {
                closedMatchEnd = i + bs + 5
              }
              if (closedMatchEnd >= 0) {
                const contentEnd = i + bs - 1
                const popped = stack.pop() as StrFrame
                if (stack.length === 0) {
                  return {
                    closed: true,
                    matchEnd: closedMatchEnd,
                    contentEnd,
                    units: popped.units + trailingBsUnits,
                    staticUnits: popped.staticUnits + trailingBsUnits,
                    hasDynamicInterp: popped.hasDynamicInterp,
                  }
                }
                const parentExpr = stack[stack.length - 1] as ExprFrame
                parentExpr.literalUnits += popped.units + trailingBsUnits
                i = closedMatchEnd
                continue
              }
              i += bs + 1
              top.units += trailingBsUnits + 1
              top.staticUnits += trailingBsUnits + 1
              continue
            }
            if (!top.isTriple && bs % 2 === 0 && (top.crossedNewline || top.insideOuterOnLine)) {
              return failStackScan(i + bs + 1, scanLimit, stack)
            }
            const addU = Math.ceil(bs / 2) + (bs % 2 === 0 ? 1 : 0)
            i += bs + 1
            top.units += addU
            top.staticUnits += addU
            continue
          }
          if (after === "\r" || after === "\n") {
            const step = after === "\r" && i + bs + 1 < scanLimit && text[i + bs + 1] === "\n" ? bs + 2 : bs + 1
            if (!top.isTriple) {
              if (bs % 2 === 0) {
                if (!top.insideOuterOnLine) return failStackScan(i + step, scanLimit, stack)
                top.crossedNewline = true
              }
              top.crossedAnyNewline = true
            }
            const addU = Math.floor(bs / 2)
            i += step
            top.units += addU
            top.staticUnits += addU
            continue
          }
          if (top.isFString && (after === "{" || after === "}")) {
            const addU = Math.ceil(bs / 2)
            i += bs
            top.units += addU
            top.staticUnits += addU
            continue
          }
          const addU = Math.ceil(bs / 2) + (bs % 2 === 0 ? 1 : 0)
          i += bs + 1
          top.units += addU
          top.staticUnits += addU
          continue
        }
        if (top.isFString) {
          if (ch === "{") {
            if (i + 1 < scanLimit && text[i + 1] === "{") { i += 2; top.units++; top.staticUnits++; continue }
            top.hasDynamicInterp = true
            top.unclosedExprStart = i + 1
            const exprMemoKey = `${top.isTriple ? 1 : 0}:1:${top.q}`
            if (isExprMemoizedUnclosed(unclosedMemo, exprMemoKey, i + 1, scanLimit)) {
              return failStackScan(scanLimit, scanLimit, stack)
            }
            stack.push({
              kind: "expr",
              exprStart: i + 1,
              braceDepth: 1,
              exprBracketDepth: 0,
              inFormatSpec: false,
              literalUnits: 0,
              enclosingTriple: top.isTriple,
              enclosingEscaped: true,
              enclosingQ: top.q,
              braceEntries: [{ pos: i + 1, eb: 0, colonPoisoned: false }],
            })
            i++
            continue
          }
          if (ch === "}" && i + 1 < scanLimit && text[i + 1] === "}") {
            i += 2
            top.units++
            top.staticUnits++
            continue
          }
        }
        if (ch === "\n" || ch === "\r") {
          const step = ch === "\r" && i + 1 < scanLimit && text[i + 1] === "\n" ? 2 : 1
          if (!top.isTriple) {
            if (!top.insideOuterOnLine) return failStackScan(i + step, scanLimit, stack)
            top.crossedNewline = true
            top.crossedAnyNewline = true
          }
          i += step
          top.units++
          top.staticUnits++
          continue
        }
        if (!top.isTriple) {
          if (top.crossedNewline && (ch === "#" || ch === top.q)) return failStackScan(i + 1, scanLimit, stack)
          if (!top.crossedNewline && top.insideOuterOnLine && ch === top.q) return failStackScan(i + 1, scanLimit, stack)
          if (top.crossedAnyNewline && (ch === "a" || ch === "A" || ch === "s" || ch === "S")) {
            SECRET_ASSIGN_AT_RE.lastIndex = i
            if (SECRET_ASSIGN_AT_RE.test(text)) return failStackScan(i, scanLimit, stack)
          }
        }
        i++
        top.units++
        top.staticUnits++
        continue
      }
      if (ch === "\\") {
        if (i + 1 >= scanLimit) return failStackScan(scanLimit, scanLimit, stack)
        const next = text[i + 1]!
        if (!top.isRaw && (next === "\n" || next === "\r")) {
          i += next === "\r" && i + 2 < scanLimit && text[i + 2] === "\n" ? 3 : 2
          continue
        }
        if (top.isRaw && (next === "\n" || next === "\r")) {
          if (!top.isTriple) return failStackScan(i + 1, scanLimit, stack)
          i += 1
          top.units += 1
          top.staticUnits += 1
          continue
        }
        if (top.isFString && (next === "{" || next === "}")) {
          i += 1
          top.units += 1
          top.staticUnits += 1
          continue
        }
        i += 2
        const escDelta = top.isRaw ? 2 : 1
        top.units += escDelta
        top.staticUnits += escDelta
        continue
      }
      if (top.isFString) {
        if (ch === "{") {
          if (i + 1 < scanLimit && text[i + 1] === "{") { i += 2; top.units++; top.staticUnits++; continue }
          top.hasDynamicInterp = true
          top.unclosedExprStart = i + 1
          const exprMemoKey = `${top.isTriple ? 1 : 0}:0:${top.q}`
          if (isExprMemoizedUnclosed(unclosedMemo, exprMemoKey, i + 1, scanLimit)) {
            return failStackScan(scanLimit, scanLimit, stack)
          }
          stack.push({
            kind: "expr",
            exprStart: i + 1,
            braceDepth: 1,
            exprBracketDepth: 0,
            inFormatSpec: false,
            literalUnits: 0,
            enclosingTriple: top.isTriple,
            enclosingEscaped: false,
            enclosingQ: top.q,
            braceEntries: [{ pos: i + 1, eb: 0, colonPoisoned: false }],
          })
          i++
          continue
        }
        if (ch === "}" && i + 1 < scanLimit && text[i + 1] === "}") {
          i += 2
          top.units++
          top.staticUnits++
          continue
        }
      }
      if (!top.isTriple && (ch === "\n" || ch === "\r")) {
        return failStackScan(i + 1, scanLimit, stack)
      }
      if (ch === top.q) {
        if (!top.isTriple || (i + 2 < scanLimit && text[i + 1] === top.q && text[i + 2] === top.q)) {
          const matchEnd = top.isTriple ? i + 3 : i + 1
          const contentEnd = i
          const popped = stack.pop() as StrFrame
          if (stack.length === 0) {
            return { closed: true, matchEnd, contentEnd, units: popped.units, staticUnits: popped.staticUnits, hasDynamicInterp: popped.hasDynamicInterp }
          }
          const parentExpr = stack[stack.length - 1] as ExprFrame
          parentExpr.literalUnits += popped.units
          i = matchEnd
          continue
        }
      }
      i++
      top.units++
      top.staticUnits++
      continue
    }

    const inFmtLit = top.inFormatSpec && top.braceDepth === 1
    if (!inFmtLit && ch === "#") {
      if (unclosedMemo && i >= unclosedMemo.lastCommentStart && i <= unclosedMemo.lastCommentEnd) {
        i = Math.min(unclosedMemo.lastCommentEnd, scanLimit)
        continue
      }
      let eol = i
      while (eol < text.length && text[eol] !== "\n" && text[eol] !== "\r") eol++
      if (unclosedMemo) {
        unclosedMemo.lastCommentStart = i
        unclosedMemo.lastCommentEnd = eol
      }
      i = Math.min(eol, scanLimit)
      continue
    }
    if (inFmtLit) {
      if (top.enclosingEscaped) {
        if (ch === "\\") {
          let bs = 0
          while (i + bs < scanLimit && text[i + bs] === "\\") bs++
          const after = i + bs < scanLimit ? text[i + bs] : undefined
          if (after === undefined) return failStackScan(scanLimit, scanLimit, stack)
          if (after === top.enclosingQ && bs % 4 === 1) {
            if (!top.enclosingTriple) return failStackScan(i + bs + 1, scanLimit, stack)
            if (
              i + bs + 4 < scanLimit &&
              text[i + bs + 1] === "\\" &&
              text[i + bs + 2] === top.enclosingQ &&
              text[i + bs + 3] === "\\" &&
              text[i + bs + 4] === top.enclosingQ
            ) {
              return failStackScan(i + bs + 5, scanLimit, stack)
            }
          }
          if (after === "\n" || after === "\r") {
            if (!top.enclosingTriple && bs % 2 === 0) return failStackScan(i + bs + 1, scanLimit, stack)
            i += after === "\r" && i + bs + 1 < scanLimit && text[i + bs + 1] === "\n" ? bs + 2 : bs + 1
            continue
          }
          if (after === "{" || after === "}") {
            i += bs
            continue
          }
          i += bs + 1
          continue
        }
      } else {
        if (ch === "\\") {
          if (i + 1 >= scanLimit) return failStackScan(scanLimit, scanLimit, stack)
          const next = text[i + 1]!
          if (next === "\n" || next === "\r") {
            i += next === "\r" && i + 2 < scanLimit && text[i + 2] === "\n" ? 3 : 2
            continue
          }
          if (next === "{" || next === "}") {
            i += 1
            continue
          }
          i += 2
          continue
        }
        if (ch === top.enclosingQ) {
          if (!top.enclosingTriple) {
            return failStackScan(i + 1, scanLimit, stack)
          }
          if (i + 2 < scanLimit && text[i + 1] === top.enclosingQ && text[i + 2] === top.enclosingQ) {
            return failStackScan(i + 3, scanLimit, stack)
          }
        }
      }
      if (!top.enclosingTriple && (ch === "\n" || ch === "\r")) {
        return failStackScan(i + 1, scanLimit, stack)
      }
      if (ch === "{") {
        const exprMemoKey = `${top.enclosingTriple ? 1 : 0}:${top.enclosingEscaped ? 1 : 0}:${top.enclosingQ}`
        if (isExprMemoizedUnclosed(unclosedMemo, exprMemoKey, i + 1, scanLimit)) {
          return failStackScan(scanLimit, scanLimit, stack)
        }
        stack.push({
          kind: "expr",
          exprStart: i + 1,
          braceDepth: 1,
          exprBracketDepth: 0,
          inFormatSpec: false,
          literalUnits: 0,
          enclosingTriple: top.enclosingTriple,
          enclosingEscaped: top.enclosingEscaped,
          enclosingQ: top.enclosingQ,
          braceEntries: [{ pos: i + 1, eb: 0, colonPoisoned: false }],
        })
        i++
        continue
      }
      if (ch === "}") {
        top.braceDepth--
        if (top.braceDepth === 0) {
          const poppedExpr = stack.pop() as ExprFrame
          const parent = stack[stack.length - 1]!
          if (parent.kind === "str") {
            parent.units += Math.max(1, poppedExpr.literalUnits)
            parent.closedExprSpans.push([poppedExpr.exprStart, i + 1])
            parent.unclosedExprStart = -1
          } else {
            parent.literalUnits += Math.max(1, poppedExpr.literalUnits)
          }
          i++
          continue
        }
      }
      i++
      continue
    }
    if (ch === "\\" && i + 1 < scanLimit && (text[i + 1] === "\n" || text[i + 1] === "\r")) {
      i += text[i + 1] === "\r" && i + 2 < scanLimit && text[i + 2] === "\n" ? 3 : 2
      continue
    }
    if (ch === "{") {
      top.braceDepth++
      top.braceEntries.push({ pos: i + 1, eb: top.exprBracketDepth, colonPoisoned: false })
      i++
      continue
    }
    if (ch === "}") {
      top.braceDepth--
      top.braceEntries.pop()
      if (top.braceDepth === 0) {
        const poppedExpr = stack.pop() as ExprFrame
        const parent = stack[stack.length - 1]!
        if (parent.kind === "str") {
          parent.units += Math.max(1, poppedExpr.literalUnits)
          parent.closedExprSpans.push([poppedExpr.exprStart, i + 1])
          parent.unclosedExprStart = -1
        } else {
          parent.literalUnits += Math.max(1, poppedExpr.literalUnits)
        }
        i++
        continue
      }
      i++
      continue
    }
    if (ch === "(" || ch === "[") { top.exprBracketDepth++; i++; continue }
    if ((ch === ")" || ch === "]") && top.exprBracketDepth > 0) {
      top.exprBracketDepth--
      const curEntry = top.braceEntries[top.braceEntries.length - 1]
      if (curEntry && top.exprBracketDepth < curEntry.eb) {
        curEntry.colonPoisoned = true
      }
      i++
      continue
    }
    if (ch === ":") {
      if (top.braceDepth === 1 && top.exprBracketDepth === 0) {
        top.inFormatSpec = true
        i++
        continue
      }
      const curEntry = top.braceEntries[top.braceEntries.length - 1]
      if (curEntry && top.exprBracketDepth <= curEntry.eb) {
        curEntry.colonPoisoned = true
      }
    }
    if (
      ch === "'" ||
      ch === '"' ||
      (top.enclosingEscaped && ch === "\\") ||
      ((ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") && i + 1 < scanLimit)
    ) {
      const sub = detectStringStart(text, i, { escapedAllowed: top.enclosingEscaped, requireWordBoundary: true }, scanLimit)
      if (sub) {
        stack.push({
          kind: "str",
          quoteKind: sub.kind,
          q: sub.kind.includes('"') ? '"' : "'",
          isTriple: sub.kind.length === 3 || sub.kind.length === 6,
          isRaw: sub.isRaw,
          isFString: sub.isFString,
          isEscaped: sub.kind.startsWith("\\"),
          insideOuterOnLine: false,
          crossedNewline: false,
          crossedAnyNewline: false,
          contentStart: sub.contentStart,
          units: 0,
          staticUnits: 0,
          hasDynamicInterp: false,
          closedExprSpans: [],
          unclosedExprStart: -1,
        })
        i = sub.contentStart
        continue
      }
      if (ch === "\\") {
        let bs = 0
        while (i + bs < scanLimit && text[i + bs] === "\\") bs++
        const after = i + bs < scanLimit ? text[i + bs] : undefined
        i += bs % 2 === 1 && after !== undefined ? bs + 1 : bs
        continue
      }
    }
    i++
  }

  return failStackScan(scanLimit, scanLimit, stack)
}

function scanStringEnd(
  text: string,
  contentStart: number,
  kind: QuoteKind,
  isRaw: boolean,
  isFString: boolean,
  outerQuote: OuterQuote,
  scanLimit = text.length,
  allowCrossNewlineIfOuter = false,
  unclosedMemo?: UnclosedMemo,
): ScanEndResult {
  const isEscaped = kind.startsWith("\\")
  const isTriple = kind.length === 3 || kind.length === 6
  const q: '"' | "'" = kind.includes('"') ? '"' : "'"
  const memoKey = `${kind}:${isFString ? 1 : 0}:${isRaw ? 1 : 0}`
  const failSimple = (failUntil: number): ScanEndResult => ({
    closed: false,
    failUntil,
    unclosedStrStarts: [{ memoKey, contentStart, closedExprSpans: EMPTY_EXPR_SPANS, unclosedExprStart: -1 }],
    unclosedExprStarts: EMPTY_EXPR_INFOS,
  })
  let i = contentStart
  let units = 0

  if (!isEscaped) {
  while (i < scanLimit) {
      const ch = text[i]!
      if (ch === "\\") {
        if (i + 1 >= scanLimit) return failSimple(scanLimit)
        const next = text[i + 1]!
        if (!isRaw && (next === "\n" || next === "\r")) {
          i += next === "\r" && i + 2 < scanLimit && text[i + 2] === "\n" ? 3 : 2
          continue
        }
        if (isRaw && (next === "\n" || next === "\r")) {
          if (!isTriple) return failSimple(i + 1)
          i += 1
          units += 1
          continue
        }
        if (isFString && (next === "{" || next === "}")) {
          i += 1
          units += 1
          continue
        }
        i += 2
        units += isRaw ? 2 : 1
        continue
      }
      if (isFString && ch === "{") {
        if (i + 1 < scanLimit && text[i + 1] === "{") { i += 2; units++; continue }
        const exprMemoKey = `${isTriple ? 1 : 0}:0:${q}`
        if (isExprMemoizedUnclosed(unclosedMemo, exprMemoKey, i + 1, scanLimit)) {
          return {
            closed: false,
            failUntil: scanLimit,
            unclosedStrStarts: [{ memoKey, contentStart, closedExprSpans: EMPTY_EXPR_SPANS, unclosedExprStart: i + 1 }],
            unclosedExprStarts: EMPTY_EXPR_INFOS,
          }
        }
        const rootFrame: StrFrame = {
          kind: "str",
          quoteKind: kind,
          q,
          isTriple,
          isRaw,
          isFString: true,
          isEscaped: false,
          insideOuterOnLine: false,
          crossedNewline: false,
          crossedAnyNewline: false,
          contentStart,
          units,
          staticUnits: units,
          hasDynamicInterp: true,
          closedExprSpans: [],
          unclosedExprStart: i + 1,
        }
        return scanFStringStack(text, scanLimit, i + 1, rootFrame, i + 1, unclosedMemo)
      }
      if (isFString && ch === "}" && i + 1 < scanLimit && text[i + 1] === "}") {
        i += 2
        units++
        continue
      }
      if (!isTriple && (ch === "\n" || ch === "\r")) return failSimple(i + 1)
      if (ch === q) {
        if (!isTriple) return { closed: true, matchEnd: i + 1, contentEnd: i, units, staticUnits: units, hasDynamicInterp: false }
        if (i + 2 < scanLimit && text[i + 1] === q && text[i + 2] === q) return { closed: true, matchEnd: i + 3, contentEnd: i, units, staticUnits: units, hasDynamicInterp: false }
      }
      i++
      units++
    }
    return failSimple(scanLimit)
  }

  let insideOuterOnLine = outerQuote === null && allowCrossNewlineIfOuter
  let crossedNewline = false
  let crossedAnyNewline = false
  while (i < scanLimit) {
    const ch = text[i]!
    if (ch === "\\") {
      let bs = 0
      while (i + bs < scanLimit && text[i + bs] === "\\") bs++
      const after = i + bs < scanLimit ? text[i + bs] : undefined
      if (after === undefined) return failSimple(scanLimit)
      if (after === q) {
        if (bs % 4 === 1) {
          const trailingBsUnits = (bs - 1) / 4
          if (!isTriple) return { closed: true, matchEnd: i + bs + 1, contentEnd: i + bs - 1, units: units + trailingBsUnits, staticUnits: units + trailingBsUnits, hasDynamicInterp: false }
          if (
            i + bs + 4 < scanLimit &&
            text[i + bs + 1] === "\\" &&
            text[i + bs + 2] === q &&
            text[i + bs + 3] === "\\" &&
            text[i + bs + 4] === q
          ) {
            return { closed: true, matchEnd: i + bs + 5, contentEnd: i + bs - 1, units: units + trailingBsUnits, staticUnits: units + trailingBsUnits, hasDynamicInterp: false }
          }
          i += bs + 1
          units += trailingBsUnits + 1
          continue
        }
        if (!isTriple && bs % 2 === 0 && (crossedNewline || insideOuterOnLine)) {
          return failSimple(i + bs + 1)
        }
        i += bs + 1
        units += Math.ceil(bs / 2) + (bs % 2 === 0 ? 1 : 0)
        continue
      }
      if (after === "\r" || after === "\n") {
        const step = after === "\r" && i + bs + 1 < scanLimit && text[i + bs + 1] === "\n" ? bs + 2 : bs + 1
        if (!isTriple) {
          if (bs % 2 === 0) {
            if (!insideOuterOnLine) return failSimple(i + step)
            crossedNewline = true
          }
          crossedAnyNewline = true
        }
        i += step
        units += Math.floor(bs / 2)
        continue
      }
      if (isFString && (after === "{" || after === "}")) {
        i += bs
        units += Math.ceil(bs / 2)
        continue
      }
      i += bs + 1
      units += Math.ceil(bs / 2) + (bs % 2 === 0 ? 1 : 0)
      continue
    }
    if (isFString && ch === "{") {
      if (i + 1 < scanLimit && text[i + 1] === "{") {
        i += 2
        units++
        continue
      }
      const exprMemoKey = `${isTriple ? 1 : 0}:1:${q}`
      if (isExprMemoizedUnclosed(unclosedMemo, exprMemoKey, i + 1, scanLimit)) {
        return {
          closed: false,
          failUntil: scanLimit,
          unclosedStrStarts: [{ memoKey, contentStart, closedExprSpans: EMPTY_EXPR_SPANS, unclosedExprStart: i + 1 }],
          unclosedExprStarts: EMPTY_EXPR_INFOS,
        }
      }
      const rootFrame: StrFrame = {
        kind: "str",
        quoteKind: kind,
        q,
        isTriple,
        isRaw,
        isFString: true,
        isEscaped: true,
        insideOuterOnLine,
        crossedNewline,
        crossedAnyNewline,
        contentStart,
        units,
        staticUnits: units,
        hasDynamicInterp: true,
        closedExprSpans: [],
        unclosedExprStart: i + 1,
      }
      return scanFStringStack(text, scanLimit, i + 1, rootFrame, i + 1, unclosedMemo)
    }
    if (isFString && ch === "}" && i + 1 < scanLimit && text[i + 1] === "}") {
      i += 2
      units++
      continue
    }
    if (ch === "\n" || ch === "\r") {
      const step = ch === "\r" && i + 1 < scanLimit && text[i + 1] === "\n" ? 2 : 1
      if (!isTriple) {
        if (!insideOuterOnLine) return failSimple(i + step)
        crossedNewline = true
        crossedAnyNewline = true
      }
      i += step
      units++
      continue
    }
    if (!isTriple) {
      if (crossedNewline && (ch === "#" || ch === q)) return failSimple(i + 1)
      if (!crossedNewline && insideOuterOnLine && ch === q) return failSimple(i + 1)
      if (crossedAnyNewline && (ch === "a" || ch === "A" || ch === "s" || ch === "S")) {
        SECRET_ASSIGN_AT_RE.lastIndex = i
        if (SECRET_ASSIGN_AT_RE.test(text)) return failSimple(i)
      }
    }
    i++
    units++
  }
  return failSimple(scanLimit)
}

function decodeOuterString(
  text: string,
  bodyStart: number,
  bodyEnd: number,
  isRaw: boolean,
  preserveTripleEscapedQuotes = false,
): { decoded: string; origStart: number[]; origEnd: number[] } {
  let hasUnescapedDq = false
  let hasUnescapedSq = false
  if (preserveTripleEscapedQuotes && !isRaw) {
    for (let k = bodyStart; k < bodyEnd; k++) {
      const c = text[k]!
      if (c === "\\") { k++; continue }
      if (c === '"') hasUnescapedDq = true
      else if (c === "'") hasUnescapedSq = true
      if (hasUnescapedDq && hasUnescapedSq) break
    }
  }
  const chars: string[] = []
  const origStart: number[] = []
  const origEnd: number[] = []
  let i = bodyStart
  while (i < bodyEnd) {
    const ch = text[i]!
    if (!isRaw && ch === "\\") {
      if (i + 1 >= bodyEnd) {
        chars.push(ch); origStart.push(i); origEnd.push(i + 1); i++
        continue
      }
      if (preserveTripleEscapedQuotes && (hasUnescapedDq || hasUnescapedSq)) {
        let bs = 0
        while (i + bs < bodyEnd && text[i + bs] === "\\") bs++
        const after = i + bs < bodyEnd ? text[i + bs] : undefined
        if ((after === '"' && hasUnescapedDq) || (after === "'" && hasUnescapedSq)) {
          if (bs === 1) {
            chars.push("\\", after)
            origStart.push(i, i + 1)
            origEnd.push(i + 1, i + 2)
            i += 2
            continue
          }
          const pairCount = bs % 2 === 0 ? bs / 2 : (bs - 1) / 2
          for (let p = 0; p < pairCount; p++) {
            chars.push("\\")
            origStart.push(i + p * 2)
            origEnd.push(i + p * 2 + 2)
          }
          if (bs % 2 === 0) {
            chars.push(after)
            origStart.push(i + bs)
            origEnd.push(i + bs + 1)
          } else {
            chars.push(after)
            origStart.push(i + bs - 1)
            origEnd.push(i + bs + 1)
          }
          i += bs + 1
          continue
        }
      }
      const next = text[i + 1]!
      if (next === "\n") { i += 2; continue }
      if (next === "\r") { i += text[i + 2] === "\n" ? 3 : 2; continue }
      let decodedChar: string | null = null
      switch (next) {
        case "\\": decodedChar = "\\"; break
        case "'": decodedChar = "'"; break
        case '"': decodedChar = '"'; break
        case "n": decodedChar = "\n"; break
        case "r": decodedChar = "\r"; break
        case "t": decodedChar = "\t"; break
        case "b": decodedChar = "\b"; break
        case "f": decodedChar = "\f"; break
        case "a": decodedChar = "\x07"; break
        case "v": decodedChar = "\v"; break
      }
      if (decodedChar !== null) {
        chars.push(decodedChar); origStart.push(i); origEnd.push(i + 2); i += 2
        continue
      }
      chars.push("\\", next); origStart.push(i, i + 1); origEnd.push(i + 1, i + 2); i += 2
      continue
    }
    chars.push(ch); origStart.push(i); origEnd.push(i + 1); i++
  }
  return { decoded: chars.join(""), origStart, origEnd }
}

function skipChainedAssignEqTargets(
  text: string,
  startPos: number,
  allowNewlines: boolean,
  scanLimit: number,
  unclosedMemo: UnclosedMemo,
  allowChainedEq = true,
): number {
  if (!allowChainedEq) return startPos
  let committedPos = startPos
  let cur = startPos
  for (let chainCount = 0; chainCount < 16; chainCount++) {
    cur = skipInlineWs(text, cur, allowNewlines, scanLimit)
    if (cur >= scanLimit) break
    let targetParens = 0
    while (cur < scanLimit && text[cur] === "(" && targetParens < 16) {
      targetParens++
      cur = skipInlineWs(text, cur + 1, true, scanLimit)
    }
    if (cur >= scanLimit) break
    const first = text[cur]!
    if (!((first >= "A" && first <= "Z") || (first >= "a" && first <= "z") || first === "_")) break
    const maybeStr = detectStringStart(text, cur, { escapedAllowed: true, requireWordBoundary: true }, scanLimit)
    if (maybeStr) break
    while (cur < scanLimit && IDENT_CHAR_RE.test(text[cur]!)) cur++
    let targetOk = true
    for (let suffixCount = 0; suffixCount < 32; suffixCount++) {
      const afterPart = skipInlineWs(text, cur, allowNewlines || targetParens > 0, scanLimit)
      if (afterPart >= scanLimit) break
      const sep = text[afterPart]!
      if (sep === ")" && targetParens > 0) {
        cur = afterPart + 1
        targetParens--
        continue
      }
      if (sep === ".") {
        let attrPos = skipInlineWs(text, afterPart + 1, allowNewlines || targetParens > 0, scanLimit)
        if (attrPos >= scanLimit) {
          targetOk = false
          break
        }
        const attrCh = text[attrPos]!
        if (!((attrCh >= "A" && attrCh <= "Z") || (attrCh >= "a" && attrCh <= "z") || attrCh === "_")) {
          targetOk = false
          break
        }
        while (attrPos < scanLimit && IDENT_CHAR_RE.test(text[attrPos]!)) attrPos++
        cur = attrPos
        continue
      }
      if (sep === "[") {
        const failedLimit = unclosedMemo.unclosedAnnBrackets.get(afterPart)
        if (failedLimit !== undefined && failedLimit >= scanLimit) {
          targetOk = false
          break
        }
        const closed = unclosedMemo.closedAnnBrackets.get(afterPart)
        if (closed !== undefined && closed.limit >= scanLimit) {
          if (closed.end > scanLimit) {
            targetOk = false
            break
          }
          cur = closed.end
          continue
        }
        const bracketStack: number[] = [afterPart]
        let j = afterPart + 1
        let closedEnd = -1
        while (j < scanLimit) {
          j = skipInlineWs(text, j, true, scanLimit)
          if (j >= scanLimit) break
          const ch = text[j]!
          if (
            ch === '"' ||
            ch === "'" ||
            ch === "\\" ||
            ((ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") &&
              j + 1 < scanLimit)
          ) {
            const sub = detectStringStart(text, j, { escapedAllowed: true, requireWordBoundary: true }, scanLimit)
            if (sub) {
              const memoKey = `${sub.kind}:${sub.isFString ? 1 : 0}:${sub.isRaw ? 1 : 0}`
              if (isMemoizedUnclosed(unclosedMemo, memoKey, sub.contentStart)) {
                targetOk = false
                break
              }
              const res = scanStringEnd(text, sub.contentStart, sub.kind, sub.isRaw, sub.isFString, null, scanLimit, false, unclosedMemo)
              if (!res.closed) {
                recordUnclosed(unclosedMemo, res)
                targetOk = false
                break
              }
              j = res.matchEnd
              continue
            }
            if (ch === "\\") {
              j += j + 1 < scanLimit && text[j + 1] === "\\" ? 2 : 1
              continue
            }
          }
          if (ch === "[" || ch === "(" || ch === "{") {
            const innerFail = unclosedMemo.unclosedAnnBrackets.get(j)
            if (innerFail !== undefined && innerFail >= scanLimit) {
              targetOk = false
              break
            }
            const innerClosed = unclosedMemo.closedAnnBrackets.get(j)
            if (innerClosed !== undefined && innerClosed.limit >= scanLimit) {
              if (innerClosed.end > scanLimit) {
                targetOk = false
                break
              }
              j = innerClosed.end
              continue
            }
            bracketStack.push(j)
            j++
            continue
          }
          if (ch === "]" || ch === ")" || ch === "}") {
            const openPos = bracketStack.pop()!
            const expected = ch === "]" ? "[" : ch === ")" ? "(" : "{"
            if (text[openPos] !== expected) {
              unclosedMemo.unclosedAnnBrackets.set(openPos, scanLimit)
              targetOk = false
              break
            }
            const prev = unclosedMemo.closedAnnBrackets.get(openPos)
            if (!prev || scanLimit > prev.limit) {
              unclosedMemo.closedAnnBrackets.set(openPos, { end: j + 1, limit: scanLimit })
            }
            if (bracketStack.length === 0) {
              closedEnd = j + 1
              break
            }
            j++
            continue
          }
          j++
        }
        if (!targetOk || closedEnd < 0) {
          for (const openPos of bracketStack) {
            const prev = unclosedMemo.unclosedAnnBrackets.get(openPos) ?? -1
            if (scanLimit > prev) unclosedMemo.unclosedAnnBrackets.set(openPos, scanLimit)
          }
          targetOk = false
          break
        }
        cur = closedEnd
        continue
      }
      cur = afterPart
      break
    }
    if (!targetOk || cur >= scanLimit || targetParens > 0) break
    if (text[cur] !== "=" || (cur + 1 < scanLimit && text[cur + 1] === "=")) break
    cur++
    committedPos = cur
  }
  return committedPos
}

const CONTAINER_CTOR_NAMES = new Set(["list", "tuple", "set", "frozenset", "dict"])
const STR_PRESERVING_METHODS = new Set([
  "capitalize",
  "casefold",
  "center",
  "decode",
  "encode",
  "expandtabs",
  "ljust",
  "lower",
  "lstrip",
  "removeprefix",
  "removesuffix",
  "replace",
  "rjust",
  "rstrip",
  "strip",
  "swapcase",
  "title",
  "translate",
  "upper",
  "zfill",
])
const STR_SPLIT_METHODS = new Set(["partition", "rpartition", "rsplit", "split", "splitlines"])
const PEP695_STMT_STOP_KEYWORDS = new Set([
  "def",
  "class",
  "async",
  "import",
  "return",
  "yield",
  "raise",
  "assert",
  "try",
  "except",
  "finally",
  "while",
  "with",
  "match",
  "case",
  "elif",
])
const PEP695_EXPR_OP_KEYWORDS = new Set(["or", "and", "not", "if", "else", "in", "is"])
const RHS_STOP_KEYWORDS = new Set([
  "def",
  "class",
  "return",
  "yield",
  "raise",
  "assert",
  "while",
  "match",
  "case",
  "with",
  "import",
  "from",
  "pass",
  "break",
  "continue",
  "except",
  "finally",
  "try",
  "elif",
  "async",
])
const RHS_OP_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "in",
  "not",
  "is",
  "and",
  "or",
  "lambda",
  "await",
  "True",
  "False",
  "None",
])

const ZERO_OTHER: ExprVal = {
  kind: "other",
  units: 0,
  nonCondUnits: 0,
  minNonCondUnits: 0,
  condUnits: 0,
  condSafe: false,
  spanNode: -1,
  condSpanNode: -1,
  selfHitNode: -1,
  walrusHitNode: -1,
  unhitUnits: 0,
  segRun: null,
  segRunMustEmit: false,
  fromCondCmp: false,
  intVal: null,
  mulIntMin: null,
  mulIntMax: null,
  noStrMul: false,
  mayBeInt: false,
  constTruth: null,
  elemIntDepthMask: 0,
  elemBounds: null,
  mayBeList: false,
  mayBeDict: false,
  mayBeSet: false,
  hasUnknownOther: false,
  elemListDepthMask: 0,
  elemDictDepthMask: 0,
  elemSetDepthMask: 0,
  dictKeyIntDepthMask: 0,
  dictKeyBounds: null,
  dictKeyListDepthMask: 0,
  dictKeySetDepthMask: 0,
  pairElems: null,
  elemPairElems: null,
  isBareIdent: false,
  identName: null,
  isPlainStrLiteral: false,
  methodReceiver: null,
  methodReturnKind: null,
}
const ZERO_CMP: ExprVal = { ...ZERO_OTHER, kind: "cmp" }
const ZERO_STR: ExprVal = { ...ZERO_OTHER, kind: "str" }

function createSpanArena(): SpanArena {
  return { kind: [], left: [], right: [], emitted: [] }
}

function arenaAllocLeaf(arena: SpanArena, start: number, end: number): number {
  if (start >= end) return -1
  const id = arena.kind.length
  arena.kind.push(0)
  arena.left.push(start)
  arena.right.push(end)
  arena.emitted.push(0)
  return id
}

function arenaPair(arena: SpanArena, a: number, b: number): number {
  if (a < 0) return b
  if (b < 0) return a
  if (a === b) return a
  const id = arena.kind.length
  arena.kind.push(1)
  arena.left.push(a)
  arena.right.push(b)
  arena.emitted.push(0)
  return id
}

function cloneExprVal(v: ExprVal): ExprVal {
  return { ...v }
}

function finalizeSegRunInPlace(arena: SpanArena, v: ExprVal): void {
  if (!v.segRun) return
  const sr = v.segRun
  v.segRun = null
  const mustEmit = v.segRunMustEmit
  v.segRunMustEmit = false
  if (sr.allMasked) return
  const leaf = arenaAllocLeaf(arena, sr.contentStart, sr.contentEnd)
  if (leaf < 0) return
  if (mustEmit) {
    v.selfHitNode = arenaPair(arena, v.selfHitNode, leaf)
  } else {
    v.spanNode = arenaPair(arena, v.spanNode, leaf)
  }
}

function clearGroupingProps(arena: SpanArena, v: ExprVal): ExprVal {
  const out = cloneExprVal(v)
  finalizeSegRunInPlace(arena, out)
  out.intVal = null
  out.mulIntMin = null
  out.mulIntMax = null
  out.noStrMul = false
  out.mayBeInt = false
  out.constTruth = null
  out.elemIntDepthMask = 0
  out.elemBounds = null
  out.mayBeList = false
  out.mayBeDict = false
  out.mayBeSet = false
  out.hasUnknownOther = false
  out.elemListDepthMask = 0
  out.elemDictDepthMask = 0
  out.elemSetDepthMask = 0
  out.dictKeyIntDepthMask = 0
  out.dictKeyBounds = null
  out.dictKeyListDepthMask = 0
  out.dictKeySetDepthMask = 0
  out.pairElems = null
  out.elemPairElems = null
  out.isBareIdent = false
  out.identName = null
  out.isPlainStrLiteral = false
  out.methodReceiver = null
  out.methodReturnKind = null
  return out
}

function copyContainerMeta(dst: ExprVal, src: ExprVal): void {
  dst.elemIntDepthMask = src.elemIntDepthMask
  dst.elemBounds = src.elemBounds
  dst.mayBeList = src.mayBeList
  dst.mayBeDict = src.mayBeDict
  dst.mayBeSet = src.mayBeSet
  dst.hasUnknownOther = src.hasUnknownOther
  dst.elemListDepthMask = src.elemListDepthMask
  dst.elemDictDepthMask = src.elemDictDepthMask
  dst.elemSetDepthMask = src.elemSetDepthMask
  dst.dictKeyIntDepthMask = src.dictKeyIntDepthMask
  dst.dictKeyBounds = src.dictKeyBounds
  dst.dictKeyListDepthMask = src.dictKeyListDepthMask
  dst.dictKeySetDepthMask = src.dictKeySetDepthMask
  dst.pairElems = src.pairElems
  dst.elemPairElems = src.elemPairElems
}

function hasAnyElemInfo(v: ExprVal): boolean {
  return (
    v.elemIntDepthMask !== 0 ||
    v.elemListDepthMask !== 0 ||
    v.elemDictDepthMask !== 0 ||
    v.elemSetDepthMask !== 0 ||
    v.dictKeyIntDepthMask !== 0 ||
    v.dictKeyListDepthMask !== 0 ||
    v.dictKeySetDepthMask !== 0
  )
}

function makePairElems(kPacked: ExprVal, vPacked: ExprVal): PairElems {
  return {
    keyIntMask: kPacked.elemIntDepthMask,
    keyBounds: kPacked.elemBounds,
    keyListMask: kPacked.elemListDepthMask,
    keyDictMask: kPacked.elemDictDepthMask,
    keySetMask: kPacked.elemSetDepthMask,
    valIntMask: vPacked.elemIntDepthMask,
    valBounds: vPacked.elemBounds,
    valListMask: vPacked.elemListDepthMask,
    valDictMask: vPacked.elemDictDepthMask,
    valSetMask: vPacked.elemSetDepthMask,
    valDictKeyMask: vPacked.dictKeyIntDepthMask,
    valDictKeyBounds: vPacked.dictKeyBounds,
    valDictKeyListMask: vPacked.dictKeyListDepthMask,
    valDictKeySetMask: vPacked.dictKeySetDepthMask,
  }
}

function mergePairElems(a: PairElems | null, b: PairElems | null): PairElems | null {
  if (a === null || b === null) return null
  if (a === b) return a
  const kInt = mergeDepthIntInfo(a.keyIntMask, a.keyBounds, b.keyIntMask, b.keyBounds)
  const vInt = mergeDepthIntInfo(a.valIntMask, a.valBounds, b.valIntMask, b.valBounds)
  const vDk = mergeDepthIntInfo(a.valDictKeyMask, a.valDictKeyBounds, b.valDictKeyMask, b.valDictKeyBounds)
  return {
    keyIntMask: kInt.mask,
    keyBounds: kInt.bounds,
    keyListMask: (a.keyListMask | b.keyListMask) >>> 0,
    keyDictMask: (a.keyDictMask | b.keyDictMask) >>> 0,
    keySetMask: (a.keySetMask | b.keySetMask) >>> 0,
    valIntMask: vInt.mask,
    valBounds: vInt.bounds,
    valListMask: (a.valListMask | b.valListMask) >>> 0,
    valDictMask: (a.valDictMask | b.valDictMask) >>> 0,
    valSetMask: (a.valSetMask | b.valSetMask) >>> 0,
    valDictKeyMask: vDk.mask,
    valDictKeyBounds: vDk.bounds,
    valDictKeyListMask: (a.valDictKeyListMask | b.valDictKeyListMask) >>> 0,
    valDictKeySetMask: (a.valDictKeySetMask | b.valDictKeySetMask) >>> 0,
  }
}

function isEmptyKnownContainer(v: ExprVal): boolean {
  return (
    v.constTruth === false &&
    (v.kind === "list" || v.kind === "dict" || v.kind === "set") &&
    !hasAnyElemInfo(v) &&
    v.units === 0 &&
    v.spanNode < 0 &&
    v.condSpanNode < 0
  )
}

function mergeElemPairElems(a: ExprVal, b: ExprVal): PairElems | null {
  if (a.elemPairElems !== null && b.elemPairElems !== null) return mergePairElems(a.elemPairElems, b.elemPairElems)
  if (a.elemPairElems !== null && isEmptyKnownContainer(b)) return a.elemPairElems
  if (b.elemPairElems !== null && isEmptyKnownContainer(a)) return b.elemPairElems
  return null
}

function canBeList(v: ExprVal): boolean {
  return v.kind === "list" || v.mayBeList || v.hasUnknownOther || isUnknownOtherContainer(v)
}

function canBeDict(v: ExprVal): boolean {
  return v.kind === "dict" || v.mayBeDict || v.hasUnknownOther || isUnknownOtherContainer(v)
}

function canBeSet(v: ExprVal): boolean {
  return v.kind === "set" || v.mayBeSet || v.hasUnknownOther || isUnknownOtherContainer(v)
}

function depthBoundsEqual(
  mask: number,
  a: ReadonlyArray<IntBound | null> | null,
  b: ReadonlyArray<IntBound | null> | null,
): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  const len = 32 - Math.clz32(mask)
  for (let d = 0; d < len; d++) {
    if (((mask >>> d) & 1) === 0) continue
    const ba = d < a.length ? (a[d] ?? null) : null
    const bb = d < b.length ? (b[d] ?? null) : null
    if (ba === bb) continue
    if (ba === null || bb === null || ba.min !== bb.min || ba.max !== bb.max) return false
  }
  return true
}

function mergeDepthIntInfo(
  aMask: number,
  aBounds: ReadonlyArray<IntBound | null> | null,
  bMask: number,
  bBounds: ReadonlyArray<IntBound | null> | null,
): { mask: number; bounds: ReadonlyArray<IntBound | null> | null } {
  const outMask = (aMask | bMask) >>> 0
  if (outMask === 0) return { mask: 0, bounds: null }
  if (aMask === 0) return { mask: bMask, bounds: bBounds }
  if (bMask === 0) return { mask: aMask, bounds: aBounds }
  if (aMask === bMask && depthBoundsEqual(aMask, aBounds, bBounds)) {
    return { mask: aMask, bounds: aBounds }
  }
  const len = 32 - Math.clz32(outMask)
  const out: Array<IntBound | null> = new Array(len)
  for (let d = 0; d < len; d++) {
    const inA = ((aMask >>> d) & 1) !== 0
    const inB = ((bMask >>> d) & 1) !== 0
    if (!inA && !inB) {
      out[d] = null
    } else if (inA && inB) {
      const ba = aBounds && d < aBounds.length ? (aBounds[d] ?? null) : null
      const bb = bBounds && d < bBounds.length ? (bBounds[d] ?? null) : null
      out[d] = ba !== null && bb !== null ? { min: Math.min(ba.min, bb.min), max: Math.max(ba.max, bb.max) } : null
    } else if (inA) {
      out[d] = aBounds && d < aBounds.length ? (aBounds[d] ?? null) : null
    } else {
      out[d] = bBounds && d < bBounds.length ? (bBounds[d] ?? null) : null
    }
  }
  return { mask: outMask, bounds: out }
}

function shiftDepthUp(
  rawMayBeInt: boolean,
  rawBounds0: IntBound | null,
  mask: number,
  bounds: ReadonlyArray<IntBound | null> | null,
): { mask: number; bounds: ReadonlyArray<IntBound | null> | null } {
  const nextMask = (((mask << 1) >>> 0) | (rawMayBeInt ? 1 : 0)) >>> 0
  if (nextMask === 0) return { mask: 0, bounds: null }
  const len = 32 - Math.clz32(nextMask)
  const out: Array<IntBound | null> = new Array(len)
  out[0] = rawMayBeInt ? rawBounds0 : null
  const srcLen = bounds ? bounds.length : 0
  for (let d = 1; d < len; d++) {
    out[d] = ((nextMask >>> d) & 1) !== 0 && d - 1 < srcLen ? (bounds![d - 1] ?? null) : null
  }
  return { mask: nextMask, bounds: out }
}

function shiftDepthDown(
  mask: number,
  bounds: ReadonlyArray<IntBound | null> | null,
): { headMayBeInt: boolean; headBounds: IntBound | null; nextMask: number; nextBounds: ReadonlyArray<IntBound | null> | null } {
  const headMayBeInt = (mask & 1) !== 0
  const headBounds = headMayBeInt && bounds && bounds.length > 0 ? (bounds[0] ?? null) : null
  const nextMask = mask >>> 1
  if (nextMask === 0) return { headMayBeInt, headBounds, nextMask: 0, nextBounds: null }
  const nextBounds = bounds && bounds.length > 1 ? bounds.slice(1) : null
  return { headMayBeInt, headBounds, nextMask, nextBounds }
}

function withUnknownBit0(
  mask: number,
  bounds: ReadonlyArray<IntBound | null> | null,
): { mask: number; bounds: ReadonlyArray<IntBound | null> | null } {
  const outMask = (mask | 1) >>> 0
  const cur0 = bounds && bounds.length > 0 ? (bounds[0] ?? null) : null
  if ((mask & 1) !== 0 && cur0 === null) return { mask: outMask, bounds }
  const len = 32 - Math.clz32(outMask)
  const out: Array<IntBound | null> = new Array(len)
  out[0] = null
  for (let d = 1; d < len; d++) {
    out[d] = ((outMask >>> d) & 1) !== 0 && bounds && d < bounds.length ? (bounds[d] ?? null) : null
  }
  return { mask: outMask, bounds: out }
}

function mergeIntBounds(
  aMay: boolean,
  aMin: number | null,
  aMax: number | null,
  bMay: boolean,
  bMin: number | null,
  bMax: number | null,
): { mayBeInt: boolean; min: number | null; max: number | null } {
  if (!aMay && !bMay) return { mayBeInt: false, min: null, max: null }
  if (aMay && bMay) {
    if (aMax !== null && bMax !== null) {
      return { mayBeInt: true, min: Math.min(aMin ?? 0, bMin ?? 0), max: Math.max(aMax, bMax) }
    }
    return { mayBeInt: true, min: null, max: null }
  }
  if (aMay) return { mayBeInt: true, min: aMin, max: aMax }
  return { mayBeInt: true, min: bMin, max: bMax }
}

function isUnknownOtherContainer(v: ExprVal): boolean {
  return v.kind === "other" && !v.noStrMul && v.intVal === null && v.mulIntMax === null
}

function packGroupElem(arena: SpanArena, raw: ExprVal): ExprVal {
  const cleaned = clearGroupingProps(arena, raw)
  cleaned.noStrMul = true
  const rawIsInt = canBeIntMultiplier(raw)
  const rawBound = rawIsInt ? numBounds(raw) : null
  const shifted = shiftDepthUp(rawIsInt, rawBound, raw.elemIntDepthMask, raw.elemBounds)
  cleaned.elemIntDepthMask = shifted.mask
  cleaned.elemBounds = shifted.bounds
  const isUnk = raw.hasUnknownOther || isUnknownOtherContainer(raw)
  const rawIsList0 = raw.kind === "list" || raw.mayBeList || isUnk
  const rawIsDict0 = raw.kind === "dict" || raw.mayBeDict || isUnk
  const rawIsSet0 = raw.kind === "set" || raw.mayBeSet || isUnk
  cleaned.elemListDepthMask = (((raw.elemListDepthMask << 1) >>> 0) | (rawIsList0 ? 1 : 0)) >>> 0
  cleaned.elemDictDepthMask = (((raw.elemDictDepthMask << 1) >>> 0) | (rawIsDict0 ? 1 : 0)) >>> 0
  cleaned.elemSetDepthMask = (((raw.elemSetDepthMask << 1) >>> 0) | (rawIsSet0 ? 1 : 0)) >>> 0
  if (raw.dictKeyIntDepthMask !== 0) {
    const dkShifted = shiftDepthUp(false, null, raw.dictKeyIntDepthMask, raw.dictKeyBounds)
    cleaned.dictKeyIntDepthMask = dkShifted.mask
    cleaned.dictKeyBounds = dkShifted.bounds
  }
  cleaned.dictKeyListDepthMask = (raw.dictKeyListDepthMask << 1) >>> 0
  cleaned.dictKeySetDepthMask = (raw.dictKeySetDepthMask << 1) >>> 0
  cleaned.elemPairElems = raw.pairElems
  return cleaned
}

function packCtorArg(
  arena: SpanArena,
  raw: ExprVal,
  isDictCtor: boolean,
  isSinglePositional: boolean,
  isDictUnpack = false,
): ExprVal {
  if (isDictCtor && isDictUnpack) {
    const elem = packGroupElem(arena, raw)
    elem.dictKeyIntDepthMask = raw.dictKeyIntDepthMask
    elem.dictKeyBounds = raw.dictKeyBounds
    elem.dictKeyListDepthMask = raw.dictKeyListDepthMask
    elem.dictKeySetDepthMask = raw.dictKeySetDepthMask
    return elem
  }
  if (!isSinglePositional) return packGroupElem(arena, raw)
  const cleaned = clearGroupingProps(arena, raw)
  cleaned.noStrMul = true
  const isUnk = raw.hasUnknownOther || isUnknownOtherContainer(raw)
  if (isDictCtor) {
    let info: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
    let dkInfo: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
    let listMask = 0
    let dictMask = 0
    let setMask = 0
    let dkListMask = 0
    let dkSetMask = 0
    if (raw.kind === "list" || raw.kind === "set" || raw.mayBeList || raw.mayBeSet) {
      if (raw.elemPairElems !== null) {
        const p = raw.elemPairElems
        info = mergeDepthIntInfo(info.mask, info.bounds, p.valIntMask, p.valBounds)
        listMask |= p.valListMask
        dictMask |= p.valDictMask
        setMask |= p.valSetMask
        dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, p.keyIntMask, p.keyBounds)
        dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, p.valDictKeyMask, p.valDictKeyBounds)
        dkListMask |= p.keyListMask | p.valDictKeyListMask
        dkSetMask |= p.keySetMask | p.valDictKeySetMask
      } else {
        const d = shiftDepthDown(raw.elemIntDepthMask, raw.elemBounds)
        info = mergeDepthIntInfo(info.mask, info.bounds, d.nextMask, d.nextBounds)
        listMask |= raw.elemListDepthMask >>> 1
        dictMask |= raw.elemDictDepthMask >>> 1
        setMask |= raw.elemSetDepthMask >>> 1
        const dk = shiftDepthDown(raw.dictKeyIntDepthMask, raw.dictKeyBounds)
        dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, dk.nextMask, dk.nextBounds)
        dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, d.nextMask, d.nextBounds)
        dkListMask |= (raw.dictKeyListDepthMask >>> 1) | (raw.elemListDepthMask >>> 1)
        dkSetMask |= (raw.dictKeySetDepthMask >>> 1) | (raw.elemSetDepthMask >>> 1)
      }
    }
    if (raw.kind === "dict" || raw.mayBeDict) {
      info = mergeDepthIntInfo(info.mask, info.bounds, raw.elemIntDepthMask, raw.elemBounds)
      listMask |= raw.elemListDepthMask
      dictMask |= raw.elemDictDepthMask
      setMask |= raw.elemSetDepthMask
      dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, raw.dictKeyIntDepthMask, raw.dictKeyBounds)
      dkListMask |= raw.dictKeyListDepthMask
      dkSetMask |= raw.dictKeySetDepthMask
    }
    if (isUnk) {
      info = withUnknownBit0(info.mask, info.bounds)
      dkInfo = withUnknownBit0(dkInfo.mask, dkInfo.bounds)
      if (raw.kind === "other") {
        info = mergeDepthIntInfo(info.mask, info.bounds, raw.elemIntDepthMask, raw.elemBounds)
        listMask |= raw.elemListDepthMask
        dictMask |= raw.elemDictDepthMask
        setMask |= raw.elemSetDepthMask
        dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, raw.dictKeyIntDepthMask, raw.dictKeyBounds)
        dkListMask |= raw.dictKeyListDepthMask
        dkSetMask |= raw.dictKeySetDepthMask
      }
    }
    cleaned.elemIntDepthMask = info.mask
    cleaned.elemBounds = info.bounds
    cleaned.elemListDepthMask = listMask >>> 0
    cleaned.elemDictDepthMask = dictMask >>> 0
    cleaned.elemSetDepthMask = setMask >>> 0
    cleaned.dictKeyIntDepthMask = dkInfo.mask
    cleaned.dictKeyBounds = dkInfo.bounds
    cleaned.dictKeyListDepthMask = dkListMask >>> 0
    cleaned.dictKeySetDepthMask = dkSetMask >>> 0
    return cleaned
  }
  let info: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
  let dkInfo: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
  let listMask = 0
  let dictMask = 0
  let setMask = 0
  let dkListMask = 0
  let dkSetMask = 0
  const canIterAsSeq = raw.kind === "list" || raw.kind === "set" || raw.mayBeList || raw.mayBeSet || isUnk
  if (canIterAsSeq) {
    info = mergeDepthIntInfo(info.mask, info.bounds, raw.elemIntDepthMask, raw.elemBounds)
    listMask |= raw.elemListDepthMask
    dictMask |= raw.elemDictDepthMask
    setMask |= raw.elemSetDepthMask
    dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, raw.dictKeyIntDepthMask, raw.dictKeyBounds)
    dkListMask |= raw.dictKeyListDepthMask
    dkSetMask |= raw.dictKeySetDepthMask
  }
  if (raw.kind === "dict" || raw.mayBeDict) {
    info = mergeDepthIntInfo(info.mask, info.bounds, raw.dictKeyIntDepthMask, raw.dictKeyBounds)
    listMask |= raw.dictKeyListDepthMask
    setMask |= raw.dictKeySetDepthMask
  }
  if (isUnk) {
    info = withUnknownBit0(info.mask, info.bounds)
  }
  cleaned.elemIntDepthMask = info.mask
  cleaned.elemBounds = info.bounds
  cleaned.elemListDepthMask = listMask >>> 0
  cleaned.elemDictDepthMask = dictMask >>> 0
  cleaned.elemSetDepthMask = setMask >>> 0
  cleaned.dictKeyIntDepthMask = dkInfo.mask
  cleaned.dictKeyBounds = dkInfo.bounds
  cleaned.dictKeyListDepthMask = dkListMask >>> 0
  cleaned.dictKeySetDepthMask = dkSetMask >>> 0
  cleaned.elemPairElems = canIterAsSeq && raw.kind !== "dict" && !raw.mayBeDict ? raw.elemPairElems : null
  return cleaned
}

function evalSubscriptResult(arena: SpanArena, baseVal: ExprVal, isSlice = false): ExprVal {
  const cleaned = clearGroupingProps(arena, baseVal)
  if (baseVal.kind === "cmp") return { ...cleaned, kind: "cmp" }
  const hasStrPayload =
    baseVal.kind === "str" ||
    cleaned.units > 0 ||
    cleaned.spanNode >= 0 ||
    cleaned.condSpanNode >= 0 ||
    cleaned.fromCondCmp
  const baseCanBeUnk =
    baseVal.hasUnknownOther ||
    (baseVal.kind === "other" &&
      !baseVal.noStrMul &&
      !baseVal.mayBeInt &&
      baseVal.intVal === null &&
      baseVal.mulIntMax === null &&
      !baseVal.mayBeList &&
      !baseVal.mayBeDict &&
      !baseVal.mayBeSet)
  if ((baseVal.kind === "set" || baseVal.mayBeSet) && !baseVal.mayBeList && !baseVal.mayBeDict && !baseVal.hasUnknownOther) {
    return {
      ...cleaned,
      kind: hasStrPayload ? "str" : "other",
      noStrMul: !hasStrPayload,
    }
  }
  const canHaveElems =
    baseVal.kind === "list" ||
    baseVal.kind === "dict" ||
    baseVal.kind === "str" ||
    baseVal.mayBeList ||
    baseVal.mayBeDict ||
    hasAnyElemInfo(baseVal)
  if (isSlice) {
    return {
      ...cleaned,
      kind: baseVal.kind === "list" ? "list" : hasStrPayload ? "str" : "other",
      noStrMul: !hasStrPayload && !baseCanBeUnk,
      mayBeList: baseVal.kind === "list" || baseVal.mayBeList,
      mayBeDict: baseVal.kind === "dict" || baseVal.mayBeDict,
      mayBeSet: baseVal.kind === "set" || baseVal.mayBeSet,
      hasUnknownOther: baseCanBeUnk,
      elemIntDepthMask: canHaveElems ? baseVal.elemIntDepthMask : 0,
      elemBounds: canHaveElems ? baseVal.elemBounds : null,
      elemListDepthMask: canHaveElems ? baseVal.elemListDepthMask : 0,
      elemDictDepthMask: canHaveElems ? baseVal.elemDictDepthMask : 0,
      elemSetDepthMask: canHaveElems ? baseVal.elemSetDepthMask : 0,
      dictKeyIntDepthMask: canHaveElems ? baseVal.dictKeyIntDepthMask : 0,
      dictKeyBounds: canHaveElems ? baseVal.dictKeyBounds : null,
      dictKeyListDepthMask: canHaveElems ? baseVal.dictKeyListDepthMask : 0,
      dictKeySetDepthMask: canHaveElems ? baseVal.dictKeySetDepthMask : 0,
      elemPairElems: canHaveElems ? baseVal.elemPairElems : null,
    }
  }
  const d = canHaveElems
    ? shiftDepthDown(baseVal.elemIntDepthMask, baseVal.elemBounds)
    : { headMayBeInt: false, headBounds: null, nextMask: 0, nextBounds: null }
  const dk = canHaveElems
    ? shiftDepthDown(baseVal.dictKeyIntDepthMask, baseVal.dictKeyBounds)
    : { headMayBeInt: false, headBounds: null, nextMask: 0, nextBounds: null }
  const mayBeInt = d.headMayBeInt || baseVal.hasUnknownOther
  const mulIntMin = d.headMayBeInt && d.headBounds ? d.headBounds.min : null
  const mulIntMax = d.headMayBeInt && d.headBounds ? d.headBounds.max : null
  const mayBeList = canHaveElems && (baseVal.elemListDepthMask & 1) !== 0
  const mayBeDict = canHaveElems && (baseVal.elemDictDepthMask & 1) !== 0
  const mayBeSet = canHaveElems && (baseVal.elemSetDepthMask & 1) !== 0
  const elemListDepthMask = canHaveElems ? (baseVal.elemListDepthMask >>> 1) : 0
  const elemDictDepthMask = canHaveElems ? (baseVal.elemDictDepthMask >>> 1) : 0
  const elemSetDepthMask = canHaveElems ? (baseVal.elemSetDepthMask >>> 1) : 0
  const noStrMul = !mayBeInt && !hasStrPayload && !baseCanBeUnk
  return {
    ...cleaned,
    kind: hasStrPayload ? "str" : "other",
    mayBeInt,
    mulIntMin,
    mulIntMax,
    noStrMul,
    mayBeList,
    mayBeDict,
    mayBeSet,
    hasUnknownOther: baseCanBeUnk,
    elemIntDepthMask: d.nextMask,
    elemBounds: d.nextBounds,
    elemListDepthMask,
    elemDictDepthMask,
    elemSetDepthMask,
    dictKeyIntDepthMask: dk.nextMask,
    dictKeyBounds: dk.nextBounds,
    dictKeyListDepthMask: canHaveElems ? (baseVal.dictKeyListDepthMask >>> 1) : 0,
    dictKeySetDepthMask: canHaveElems ? (baseVal.dictKeySetDepthMask >>> 1) : 0,
    pairElems: canHaveElems ? baseVal.elemPairElems : null,
  }
}

function evalPlus(arena: SpanArena, text: string, aIn: ExprVal, bIn: ExprVal, inLineComment: boolean): ExprVal {
  const a = cloneExprVal(aIn)
  const b = cloneExprVal(bIn)
  let extraSelfHit = -1
  let aCondSpan = a.condSpanNode
  let aCondUnits = a.condUnits
  if (aCondSpan >= 0 && !a.condSafe && a.unhitUnits >= 8) {
    extraSelfHit = arenaPair(arena, extraSelfHit, aCondSpan)
    aCondSpan = -1
    aCondUnits = 0
  }
  let bCondSpan = b.condSpanNode
  let bCondUnits = b.condUnits
  if (bCondSpan >= 0 && !b.condSafe && b.unhitUnits >= 8) {
    extraSelfHit = arenaPair(arena, extraSelfHit, bCondSpan)
    bCondSpan = -1
    bCondUnits = 0
  }
  const aCondSafe = aCondSpan < 0 ? false : a.condSafe || b.minNonCondUnits >= 8
  const bCondSafe = bCondSpan < 0 ? false : b.condSafe || a.minNonCondUnits >= 8
  const condSafe = (aCondSpan >= 0 || bCondSpan >= 0) && (aCondSpan < 0 || aCondSafe) && (bCondSpan < 0 || bCondSafe)
  const condSpanNode = arenaPair(arena, aCondSpan, bCondSpan)
  const condUnits = aCondUnits + bCondUnits
  const minNonCondUnits = a.minNonCondUnits + b.minNonCondUnits

  if (
    !inLineComment &&
    a.segRun !== null &&
    b.segRun !== null &&
    a.segRun.kind === b.segRun.kind &&
    a.segRun.matchEnd <= b.segRun.quoteStart &&
    !/[()[\]{}#]/.test(text.slice(a.segRun.matchEnd, b.segRun.quoteStart))
  ) {
    const merged: SegRun = {
      quoteStart: a.segRun.quoteStart,
      contentStart: a.segRun.contentStart,
      contentEnd: b.segRun.contentEnd,
      matchEnd: b.segRun.matchEnd,
      kind: a.segRun.kind,
      units: a.segRun.units + b.segRun.units,
      allMasked: a.segRun.allMasked && b.segRun.allMasked,
    }
    const mergedMustEmit = a.segRunMustEmit || (a.units >= 8 && b.units > 0 && !b.fromCondCmp)
    const spanNode = arenaPair(arena, a.spanNode, b.spanNode)
    const selfHitNode = arenaPair(arena, arenaPair(arena, a.selfHitNode, b.selfHitNode), extraSelfHit)
    const walrusHitNode = arenaPair(arena, a.walrusHitNode, b.walrusHitNode)
    const units = a.units + b.units
    const nonCondUnits = a.nonCondUnits + b.nonCondUnits
    const unhitUnits = a.unhitUnits + b.unhitUnits
    const fastConstTruth =
      !a.mayBeInt && !b.mayBeInt
        ? a.constTruth === true || b.constTruth === true
          ? true
          : a.constTruth === false && b.constTruth === false
            ? false
            : null
        : null
    return {
      ...ZERO_STR,
      units,
      nonCondUnits,
      minNonCondUnits,
      condUnits,
      condSafe,
      spanNode,
      condSpanNode,
      selfHitNode,
      walrusHitNode,
      unhitUnits,
      segRun: merged,
      segRunMustEmit: mergedMustEmit,
      constTruth: fastConstTruth,
    }
  }

  finalizeSegRunInPlace(arena, a)
  let selfHitNode = arenaPair(arena, arenaPair(arena, a.selfHitNode, b.selfHitNode), extraSelfHit)
  let aSpan = a.spanNode
  let bSpan = b.spanNode
  const bSegRun = b.segRun
  let bSegRunMustEmit = b.segRunMustEmit

  if (a.units >= 8 && !b.fromCondCmp && b.units > 0) {
    if (bSpan >= 0) {
      selfHitNode = arenaPair(arena, selfHitNode, bSpan)
      bSpan = -1
    }
    if (bSegRun !== null && !bSegRun.allMasked) {
      bSegRunMustEmit = true
    }
  }
  if (b.units >= 8 && !a.fromCondCmp && a.units > 0) {
    if (aSpan >= 0) {
      selfHitNode = arenaPair(arena, selfHitNode, aSpan)
      aSpan = -1
    }
  }

  const aList = a.kind === "list"
  const bList = b.kind === "list"
  const aHasList = aList || a.mayBeList
  const bHasList = bList || b.mayBeList
  const resultCanBeList = (aHasList && canBeList(b)) || (bHasList && canBeList(a))
  const outKind: ExprKind =
    resultCanBeList && (aList || bList || (a.kind !== "str" && b.kind !== "str"))
      ? "list"
      : "str"

  const outConstTruth =
    ((a.kind === "str" && b.kind === "str") || (aList && bList)) && !a.mayBeInt && !b.mayBeInt
      ? a.constTruth === true || b.constTruth === true
        ? true
        : a.constTruth === false && b.constTruth === false
          ? false
          : null
      : null

  let elemIntDepthMask = 0
  let elemBounds: ReadonlyArray<IntBound | null> | null = null
  let elemListDepthMask = 0
  let elemDictDepthMask = 0
  let elemSetDepthMask = 0
  let dictKeyIntDepthMask = 0
  let dictKeyBounds: ReadonlyArray<IntBound | null> | null = null
  let dictKeyListDepthMask = 0
  let dictKeySetDepthMask = 0
  let elemPairElems: PairElems | null = null
  let plusHasUnknownOther = false
  if (resultCanBeList) {
    const aUnk = a.hasUnknownOther || isUnknownOtherContainer(a)
    const bUnk = b.hasUnknownOther || isUnknownOtherContainer(b)
    plusHasUnknownOther = aUnk || bUnk
    const aInfo = aUnk ? withUnknownBit0(a.elemIntDepthMask, a.elemBounds) : { mask: a.elemIntDepthMask, bounds: a.elemBounds }
    const bInfo = bUnk ? withUnknownBit0(b.elemIntDepthMask, b.elemBounds) : { mask: b.elemIntDepthMask, bounds: b.elemBounds }
    const mergedElems = mergeDepthIntInfo(aInfo.mask, aInfo.bounds, bInfo.mask, bInfo.bounds)
    elemIntDepthMask = mergedElems.mask
    elemBounds = mergedElems.bounds
    const unkBit = aUnk || bUnk ? 1 : 0
    elemListDepthMask = (a.elemListDepthMask | b.elemListDepthMask | unkBit) >>> 0
    elemDictDepthMask = (a.elemDictDepthMask | b.elemDictDepthMask | unkBit) >>> 0
    elemSetDepthMask = (a.elemSetDepthMask | b.elemSetDepthMask | unkBit) >>> 0
    const dkMerged = mergeDepthIntInfo(a.dictKeyIntDepthMask, a.dictKeyBounds, b.dictKeyIntDepthMask, b.dictKeyBounds)
    dictKeyIntDepthMask = dkMerged.mask
    dictKeyBounds = dkMerged.bounds
    dictKeyListDepthMask = (a.dictKeyListDepthMask | b.dictKeyListDepthMask) >>> 0
    dictKeySetDepthMask = (a.dictKeySetDepthMask | b.dictKeySetDepthMask) >>> 0
    elemPairElems = mergeElemPairElems(a, b)
  }

  return {
    ...ZERO_STR,
    kind: outKind,
    units: a.units + b.units,
    nonCondUnits: a.nonCondUnits + b.nonCondUnits,
    minNonCondUnits,
    condUnits,
    condSafe,
    spanNode: arenaPair(arena, aSpan, bSpan),
    condSpanNode,
    selfHitNode,
    walrusHitNode: arenaPair(arena, a.walrusHitNode, b.walrusHitNode),
    unhitUnits: a.unhitUnits + b.unhitUnits,
    segRun: bSegRun,
    segRunMustEmit: bSegRunMustEmit,
    constTruth: outConstTruth,
    mayBeList: resultCanBeList,
    hasUnknownOther: plusHasUnknownOther,
    elemIntDepthMask,
    elemBounds,
    elemListDepthMask,
    elemDictDepthMask,
    elemSetDepthMask,
    dictKeyIntDepthMask,
    dictKeyBounds,
    dictKeyListDepthMask,
    dictKeySetDepthMask,
    elemPairElems,
  }
}

function isNoPayloadOtherOrCmp(v: ExprVal): boolean {
  return (v.kind === "other" || v.kind === "cmp") && v.units === 0 && v.spanNode < 0 && v.condSpanNode < 0
}

function canBeIntMultiplier(v: ExprVal): boolean {
  return ((v.kind === "other" || v.kind === "cmp") && !v.noStrMul) || v.mayBeInt
}

function cantBeIntMulPair(a: ExprVal, b: ExprVal): boolean {
  return a.noStrMul || b.noStrMul || !canBeIntMultiplier(a) || !canBeIntMultiplier(b)
}

function exprTruth(v: ExprVal): boolean | null {
  if (v.kind === "other" && !v.noStrMul && v.intVal !== null) return v.intVal !== 0
  return v.constTruth
}

function numBounds(v: ExprVal): { min: number; max: number } | null {
  if (v.noStrMul && !v.mayBeInt) return null
  if (v.kind === "cmp") return { min: 0, max: 1 }
  if (v.kind === "other" || v.mayBeInt) {
    if (v.intVal !== null) return { min: v.intVal, max: v.intVal }
    if (v.mulIntMax !== null) return { min: v.mulIntMin ?? 0, max: v.mulIntMax }
  }
  return null
}

function promoteForBranch(
  arena: SpanArena,
  vIn: ExprVal,
): { selfHit: number; remSpan: number; remCond: number; remUnhit: number; remCondUnits: number; remCondSafe: boolean } {
  const v = cloneExprVal(vIn)
  finalizeSegRunInPlace(arena, v)
  let selfHit = v.selfHitNode
  if (v.unhitUnits >= 8) {
    if (v.spanNode >= 0) selfHit = arenaPair(arena, selfHit, v.spanNode)
    if ((!v.condSafe || v.condUnits >= 8) && v.condSpanNode >= 0) {
      selfHit = arenaPair(arena, selfHit, v.condSpanNode)
      return { selfHit, remSpan: -1, remCond: -1, remUnhit: 0, remCondUnits: 0, remCondSafe: false }
    }
    return { selfHit, remSpan: -1, remCond: v.condSpanNode, remUnhit: 0, remCondUnits: v.condUnits, remCondSafe: v.condSafe }
  }
  return { selfHit, remSpan: v.spanNode, remCond: v.condSpanNode, remUnhit: v.unhitUnits, remCondUnits: v.condUnits, remCondSafe: v.condSafe }
}

function joinBranch(arena: SpanArena, a: ExprVal, b: ExprVal): ExprVal {
  const pa = promoteForBranch(arena, a)
  const pb = promoteForBranch(arena, b)
  const units = Math.max(a.units, b.units)
  const nonCondUnits = Math.max(a.nonCondUnits, b.nonCondUnits)
  const minNonCondUnits = Math.min(a.minNonCondUnits, b.minNonCondUnits)
  const hasCond = pa.remCond >= 0 || pb.remCond >= 0
  const condSafe = hasCond && (pa.remCond < 0 || pa.remCondSafe) && (pb.remCond < 0 || pb.remCondSafe)
  const kind: ExprKind =
    a.kind === "cmp" && b.kind === "cmp"
      ? "cmp"
      : (a.kind === "other" || a.kind === "cmp") && (b.kind === "other" || b.kind === "cmp") && (a.kind === "other" || b.kind === "other")
        ? isNoPayloadOtherOrCmp(a) && isNoPayloadOtherOrCmp(b)
          ? "other"
          : "str"
        : a.kind === "list" && b.kind === "list"
          ? "list"
          : a.kind === "dict" && b.kind === "dict"
            ? "dict"
            : a.kind === "set" && b.kind === "set"
              ? "set"
              : (a.kind === "dict" && isNoPayloadOtherOrCmp(b)) || (b.kind === "dict" && isNoPayloadOtherOrCmp(a))
                ? "dict"
                : (a.kind === "set" && isNoPayloadOtherOrCmp(b)) || (b.kind === "set" && isNoPayloadOtherOrCmp(a))
                  ? "set"
                  : (a.kind === "list" && isNoPayloadOtherOrCmp(b)) || (b.kind === "list" && isNoPayloadOtherOrCmp(a))
                    ? "list"
                    : "str"
  const intVal = kind === "other" && a.intVal !== null && b.intVal !== null && a.intVal === b.intVal ? a.intVal : null
  const noStrMul = kind === "other" && a.noStrMul && b.noStrMul
  const aCanInt = canBeIntMultiplier(a)
  const bCanInt = canBeIntMultiplier(b)
  const mayBeInt = kind !== "other" && kind !== "cmp" && (aCanInt || bCanInt)
  const ba = aCanInt ? numBounds(a) : null
  const bb = bCanInt ? numBounds(b) : null
  let mulIntMin: number | null = null
  let mulIntMax: number | null = null
  if (kind === "other" || mayBeInt) {
    if (aCanInt && bCanInt) {
      if (ba !== null && bb !== null) {
        mulIntMin = Math.min(ba.min, bb.min)
        mulIntMax = Math.max(ba.max, bb.max)
      }
    } else if (aCanInt && ba !== null) {
      mulIntMin = ba.min
      mulIntMax = ba.max
    } else if (bCanInt && bb !== null) {
      mulIntMin = bb.min
      mulIntMax = bb.max
    }
  }
  const ta = exprTruth(a)
  const tb = exprTruth(b)
  const constTruth = ta !== null && tb !== null && ta === tb ? ta : null
  const mayBeList = kind === "list" || a.kind === "list" || b.kind === "list" || a.mayBeList || b.mayBeList
  const mayBeDict = kind === "dict" || a.kind === "dict" || b.kind === "dict" || a.mayBeDict || b.mayBeDict
  const mayBeSet = kind === "set" || a.kind === "set" || b.kind === "set" || a.mayBeSet || b.mayBeSet
  const aUnk = a.hasUnknownOther || isUnknownOtherContainer(a)
  const bUnk = b.hasUnknownOther || isUnknownOtherContainer(b)
  const hasUnknownOther = aUnk || bUnk
  const canHaveContainerElem = kind === "list" || kind === "dict" || kind === "set" || mayBeList || mayBeDict || mayBeSet
  const aInfo = canHaveContainerElem && aUnk
    ? withUnknownBit0(a.elemIntDepthMask, a.elemBounds)
    : { mask: a.elemIntDepthMask, bounds: a.elemBounds }
  const bInfo = canHaveContainerElem && bUnk
    ? withUnknownBit0(b.elemIntDepthMask, b.elemBounds)
    : { mask: b.elemIntDepthMask, bounds: b.elemBounds }
  const elemMerged = mergeDepthIntInfo(aInfo.mask, aInfo.bounds, bInfo.mask, bInfo.bounds)
  const unkBit = canHaveContainerElem && (aUnk || bUnk) ? 1 : 0
  const elemListDepthMask = (a.elemListDepthMask | b.elemListDepthMask | unkBit) >>> 0
  const elemDictDepthMask = (a.elemDictDepthMask | b.elemDictDepthMask | unkBit) >>> 0
  const elemSetDepthMask = (a.elemSetDepthMask | b.elemSetDepthMask | unkBit) >>> 0
  const dictKeyMerged = mergeDepthIntInfo(a.dictKeyIntDepthMask, a.dictKeyBounds, b.dictKeyIntDepthMask, b.dictKeyBounds)
  const dictKeyListDepthMask = (a.dictKeyListDepthMask | b.dictKeyListDepthMask) >>> 0
  const dictKeySetDepthMask = (a.dictKeySetDepthMask | b.dictKeySetDepthMask) >>> 0
  return {
    ...ZERO_STR,
    kind,
    units,
    nonCondUnits,
    minNonCondUnits,
    condUnits: Math.max(pa.remCondUnits, pb.remCondUnits),
    condSafe,
    spanNode: arenaPair(arena, pa.remSpan, pb.remSpan),
    condSpanNode: arenaPair(arena, pa.remCond, pb.remCond),
    selfHitNode: arenaPair(arena, pa.selfHit, pb.selfHit),
    walrusHitNode: arenaPair(arena, a.walrusHitNode, b.walrusHitNode),
    unhitUnits: Math.max(pa.remUnhit, pb.remUnhit),
    fromCondCmp: (a.fromCondCmp || b.fromCondCmp) && nonCondUnits === 0 && units > 0 && units < 8,
    intVal,
    mulIntMin,
    mulIntMax,
    noStrMul,
    mayBeInt,
    constTruth,
    elemIntDepthMask: elemMerged.mask,
    elemBounds: elemMerged.bounds,
    mayBeList,
    mayBeDict,
    mayBeSet,
    hasUnknownOther,
    elemListDepthMask,
    elemDictDepthMask,
    elemSetDepthMask,
    dictKeyIntDepthMask: dictKeyMerged.mask,
    dictKeyBounds: dictKeyMerged.bounds,
    dictKeyListDepthMask,
    dictKeySetDepthMask,
    pairElems: mergePairElems(a.pairElems, b.pairElems),
    elemPairElems: mergeElemPairElems(a, b),
  }
}

function mergeDeadBoolBranch(arena: SpanArena, keep: ExprVal, drop: ExprVal): ExprVal {
  const pDrop = promoteForBranch(arena, drop)
  const out = cloneExprVal(keep)
  out.selfHitNode = arenaPair(arena, out.selfHitNode, pDrop.selfHit)
  out.walrusHitNode = arenaPair(arena, out.walrusHitNode, drop.walrusHitNode)
  return out
}

function evalBoolIntBounds(
  op: "or" | "and",
  aIn: ExprVal,
  bIn: ExprVal,
  outKind: ExprKind,
): { mayBeInt: boolean; mulIntMin: number | null; mulIntMax: number | null; noStrMul: boolean; constTruth: boolean | null } {
  const aCanInt = canBeIntMultiplier(aIn)
  const bCanInt = canBeIntMultiplier(bIn)
  const ba = aCanInt ? numBounds(aIn) : null
  const bb = bCanInt ? numBounds(bIn) : null
  const allowIntFlag = outKind !== "other" && outKind !== "cmp"
  const aAlwaysTruthy =
    exprTruth(aIn) === true ||
    (aIn.kind === "other" &&
      !aIn.noStrMul &&
      !aIn.mayBeList &&
      !aIn.mayBeDict &&
      !aIn.mayBeSet &&
      !aIn.hasUnknownOther &&
      aIn.constTruth !== false &&
      ba !== null &&
      (ba.min > 0 || ba.max < 0))
  let mayBeInt = false
  let mulIntMin: number | null = null
  let mulIntMax: number | null = null
  let noStrMul = aIn.noStrMul && bIn.noStrMul
  if (op === "or" && (aCanInt || bCanInt)) {
    mayBeInt = allowIntFlag
    if (aAlwaysTruthy) noStrMul = aIn.noStrMul
    if (aCanInt && bCanInt) {
      if (ba !== null && (exprTruth(aIn) === true || bIn.noStrMul)) {
        mulIntMin = ba.min
        mulIntMax = ba.max
      } else if (ba !== null && bb !== null) {
        mulIntMin = Math.min(ba.min, bb.min)
        mulIntMax = Math.max(ba.max, bb.max)
      }
    } else if (aCanInt) {
      if (ba !== null) {
        mulIntMin = ba.min
        mulIntMax = ba.max
      }
    } else if (bCanInt) {
      if (bb !== null) {
        mulIntMin = bb.min
        mulIntMax = bb.max
      }
    }
  } else if (op === "and") {
    if (aAlwaysTruthy) noStrMul = bIn.noStrMul
    if (aCanInt || bCanInt) {
      if (bCanInt) {
        mayBeInt = allowIntFlag
        if (bb !== null) {
          if (!aCanInt || aAlwaysTruthy) {
            mulIntMin = bb.min
            mulIntMax = bb.max
          } else {
            mulIntMin = Math.min(0, bb.min)
            mulIntMax = Math.max(0, bb.max)
          }
        }
      } else if (aCanInt && (ba === null || (ba.min <= 0 && ba.max >= 0))) {
        mayBeInt = allowIntFlag
        mulIntMin = 0
        mulIntMax = 0
      }
    }
  }
  const constTruth = op === "and" && exprTruth(bIn) === false ? false : null
  return { mayBeInt, mulIntMin, mulIntMax, noStrMul, constTruth }
}

function evalBoolOp(arena: SpanArena, op: "or" | "and", aIn: ExprVal, bIn: ExprVal): ExprVal {
  const ta = exprTruth(aIn)
  if (ta !== null) {
    if (op === "or") {
      return ta ? mergeDeadBoolBranch(arena, aIn, bIn) : mergeDeadBoolBranch(arena, bIn, aIn)
    }
    return ta ? mergeDeadBoolBranch(arena, bIn, aIn) : mergeDeadBoolBranch(arena, aIn, bIn)
  }
  const aHasCmp = aIn.kind === "cmp" || aIn.fromCondCmp
  const bHasCmp = bIn.kind === "cmp" || bIn.fromCondCmp
  if (!aHasCmp && !bHasCmp) {
    if (
      aIn.kind === "other" &&
      bIn.kind === "other" &&
      aIn.units === 0 &&
      bIn.units === 0 &&
      aIn.spanNode < 0 &&
      bIn.spanNode < 0 &&
      aIn.condSpanNode < 0 &&
      bIn.condSpanNode < 0
    ) {
      const selfHitNode = arenaPair(arena, aIn.selfHitNode, bIn.selfHitNode)
      const walrusHitNode = arenaPair(arena, aIn.walrusHitNode, bIn.walrusHitNode)
      const boolRes = evalBoolIntBounds(op, aIn, bIn, "other")
      const elemMerged = mergeDepthIntInfo(aIn.elemIntDepthMask, aIn.elemBounds, bIn.elemIntDepthMask, bIn.elemBounds)
      const dictKeyMerged = mergeDepthIntInfo(aIn.dictKeyIntDepthMask, aIn.dictKeyBounds, bIn.dictKeyIntDepthMask, bIn.dictKeyBounds)
      return {
        ...ZERO_OTHER,
        mulIntMin: boolRes.mulIntMin,
        mulIntMax: boolRes.mulIntMax,
        noStrMul: boolRes.noStrMul,
        constTruth: boolRes.constTruth,
        selfHitNode,
        walrusHitNode,
        elemIntDepthMask: elemMerged.mask,
        elemBounds: elemMerged.bounds,
        mayBeList: aIn.mayBeList || bIn.mayBeList,
        mayBeDict: aIn.mayBeDict || bIn.mayBeDict,
        mayBeSet: aIn.mayBeSet || bIn.mayBeSet,
        hasUnknownOther: aIn.hasUnknownOther || bIn.hasUnknownOther || isUnknownOtherContainer(aIn) || isUnknownOtherContainer(bIn),
        elemListDepthMask: (aIn.elemListDepthMask | bIn.elemListDepthMask) >>> 0,
        elemDictDepthMask: (aIn.elemDictDepthMask | bIn.elemDictDepthMask) >>> 0,
        elemSetDepthMask: (aIn.elemSetDepthMask | bIn.elemSetDepthMask) >>> 0,
        dictKeyIntDepthMask: dictKeyMerged.mask,
        dictKeyBounds: dictKeyMerged.bounds,
        dictKeyListDepthMask: (aIn.dictKeyListDepthMask | bIn.dictKeyListDepthMask) >>> 0,
        dictKeySetDepthMask: (aIn.dictKeySetDepthMask | bIn.dictKeySetDepthMask) >>> 0,
        pairElems: mergePairElems(aIn.pairElems, bIn.pairElems),
        elemPairElems: mergeElemPairElems(aIn, bIn),
      }
    }
    const joined = joinBranch(arena, aIn, bIn)
    const boolRes = evalBoolIntBounds(op, aIn, bIn, joined.kind)
    joined.mayBeInt = boolRes.mayBeInt
    joined.mulIntMin = boolRes.mulIntMin
    joined.mulIntMax = boolRes.mulIntMax
    if (joined.kind === "other") joined.noStrMul = boolRes.noStrMul
    joined.constTruth = boolRes.constTruth
    return joined
  }
  const pa = promoteForBranch(arena, aIn)
  const pb = promoteForBranch(arena, bIn)
  const aMoveToCond = bHasCmp && !aHasCmp && aIn.units < 8 ? pa.remSpan : -1
  const bMoveToCond = aHasCmp && !bHasCmp && bIn.units < 8 ? pb.remSpan : -1
  const remA = aMoveToCond >= 0 ? -1 : pa.remSpan
  const remB = bMoveToCond >= 0 ? -1 : pb.remSpan
  const condNode = arenaPair(arena, arenaPair(arena, pa.remCond, pb.remCond), arenaPair(arena, aMoveToCond, bMoveToCond))
  const aCleared = aIn.kind === "cmp" || aIn.fromCondCmp || aMoveToCond >= 0
  const bCleared = bIn.kind === "cmp" || bIn.fromCondCmp || bMoveToCond >= 0
  const nonCondUnits = Math.max(aCleared ? 0 : aIn.nonCondUnits, bCleared ? 0 : bIn.nonCondUnits)
  const minNonCondUnits = Math.min(aCleared ? 0 : aIn.minNonCondUnits, bCleared ? 0 : bIn.minNonCondUnits)
  const condUnits = Math.max(pa.remCondUnits, pb.remCondUnits, aMoveToCond >= 0 ? pa.remUnhit : 0, bMoveToCond >= 0 ? pb.remUnhit : 0)
  const condSafe = condNode >= 0 && aMoveToCond < 0 && bMoveToCond < 0 && (pa.remCond < 0 || pa.remCondSafe) && (pb.remCond < 0 || pb.remCondSafe)
  const units = Math.max(aIn.units, bIn.units)
  const spanNode = arenaPair(arena, remA, remB)
  const selfHitNode = arenaPair(arena, pa.selfHit, pb.selfHit)
  const fromCondCmp = nonCondUnits === 0 && units > 0 && units < 8 && (aHasCmp || bHasCmp)
  const hasDictOperand =
    (aIn.kind === "dict" || bIn.kind === "dict") &&
    aIn.kind !== "str" &&
    bIn.kind !== "str" &&
    aIn.kind !== "list" &&
    bIn.kind !== "list" &&
    aIn.kind !== "set" &&
    bIn.kind !== "set"
  const hasSetOperand =
    (aIn.kind === "set" || bIn.kind === "set") &&
    aIn.kind !== "str" &&
    bIn.kind !== "str" &&
    aIn.kind !== "list" &&
    bIn.kind !== "list" &&
    aIn.kind !== "dict" &&
    bIn.kind !== "dict"
  const hasListOperand =
    (aIn.kind === "list" || bIn.kind === "list") &&
    aIn.kind !== "str" &&
    bIn.kind !== "str" &&
    aIn.kind !== "dict" &&
    bIn.kind !== "dict" &&
    aIn.kind !== "set" &&
    bIn.kind !== "set"
  const kind: ExprKind =
    aIn.kind === "cmp" && bIn.kind === "cmp"
      ? "cmp"
      : hasDictOperand
        ? "dict"
        : hasSetOperand
          ? "set"
          : hasListOperand
            ? "list"
            : units === 0 && spanNode < 0 && condNode < 0 && aIn.kind !== "str" && bIn.kind !== "str"
              ? "other"
              : "str"
  const boolRes = evalBoolIntBounds(op, aIn, bIn, kind)
  const canHaveContainerElem = kind !== "cmp"
  const elemMerged = canHaveContainerElem
    ? mergeDepthIntInfo(aIn.elemIntDepthMask, aIn.elemBounds, bIn.elemIntDepthMask, bIn.elemBounds)
    : { mask: 0, bounds: null }
  const dictKeyMerged = canHaveContainerElem
    ? mergeDepthIntInfo(aIn.dictKeyIntDepthMask, aIn.dictKeyBounds, bIn.dictKeyIntDepthMask, bIn.dictKeyBounds)
    : { mask: 0, bounds: null }
  return {
    ...ZERO_STR,
    kind,
    units,
    nonCondUnits: fromCondCmp ? 0 : nonCondUnits,
    minNonCondUnits,
    condUnits,
    condSafe,
    spanNode,
    condSpanNode: condNode,
    selfHitNode,
    walrusHitNode: arenaPair(arena, aIn.walrusHitNode, bIn.walrusHitNode),
    unhitUnits: Math.max(pa.remUnhit, pb.remUnhit),
    fromCondCmp,
    mulIntMin: boolRes.mulIntMin,
    mulIntMax: boolRes.mulIntMax,
    noStrMul: kind === "other" && boolRes.noStrMul,
    mayBeInt: boolRes.mayBeInt,
    constTruth: boolRes.constTruth,
    elemIntDepthMask: elemMerged.mask,
    elemBounds: elemMerged.bounds,
    mayBeList: canHaveContainerElem && (aIn.kind === "list" || bIn.kind === "list" || aIn.mayBeList || bIn.mayBeList),
    mayBeDict: canHaveContainerElem && (aIn.kind === "dict" || bIn.kind === "dict" || aIn.mayBeDict || bIn.mayBeDict),
    mayBeSet: canHaveContainerElem && (aIn.kind === "set" || bIn.kind === "set" || aIn.mayBeSet || bIn.mayBeSet),
    hasUnknownOther: canHaveContainerElem && (aIn.hasUnknownOther || bIn.hasUnknownOther || isUnknownOtherContainer(aIn) || isUnknownOtherContainer(bIn)),
    elemListDepthMask: canHaveContainerElem ? ((aIn.elemListDepthMask | bIn.elemListDepthMask) >>> 0) : 0,
    elemDictDepthMask: canHaveContainerElem ? ((aIn.elemDictDepthMask | bIn.elemDictDepthMask) >>> 0) : 0,
    elemSetDepthMask: canHaveContainerElem ? ((aIn.elemSetDepthMask | bIn.elemSetDepthMask) >>> 0) : 0,
    dictKeyIntDepthMask: dictKeyMerged.mask,
    dictKeyBounds: dictKeyMerged.bounds,
    dictKeyListDepthMask: canHaveContainerElem ? ((aIn.dictKeyListDepthMask | bIn.dictKeyListDepthMask) >>> 0) : 0,
    dictKeySetDepthMask: canHaveContainerElem ? ((aIn.dictKeySetDepthMask | bIn.dictKeySetDepthMask) >>> 0) : 0,
    pairElems: canHaveContainerElem ? mergePairElems(aIn.pairElems, bIn.pairElems) : null,
    elemPairElems: canHaveContainerElem ? mergeElemPairElems(aIn, bIn) : null,
  }
}

function mulIntBounds(aIn: ExprVal, bIn: ExprVal): { min: number | null; max: number | null } {
  const ba = numBounds(aIn)
  const bb = numBounds(bIn)
  if (ba === null || bb === null) return { min: null, max: null }
  const p1 = ba.min * bb.min
  const p2 = ba.min * bb.max
  const p3 = ba.max * bb.min
  const p4 = ba.max * bb.max
  const pMin = Math.min(p1, p2, p3, p4)
  const pMax = Math.max(p1, p2, p3, p4)
  return {
    min: Number.isSafeInteger(pMin) ? (pMin === 0 ? 0 : pMin) : null,
    max: Number.isSafeInteger(pMax) ? (pMax === 0 ? 0 : pMax) : null,
  }
}

function evalSeqTimesInt(arena: SpanArena, s: ExprVal, other: ExprVal, mulSelfHit: number, mulWalrusHit: number): ExprVal {
  const isIntLikeOther = canBeIntMultiplier(other)
  const bounds = isIntLikeOther ? numBounds(other) : null
  const maxK = bounds ? bounds.max : null
  if (s.kind === "list" || (s.mayBeList && s.units <= 0 && s.spanNode < 0 && s.condSpanNode < 0 && !s.fromCondCmp)) {
    if (!isIntLikeOther) return { ...ZERO_OTHER, noStrMul: true, selfHitNode: mulSelfHit, walrusHitNode: mulWalrusHit }
    if (maxK !== null && maxK <= 0) {
      return { ...ZERO_OTHER, kind: "list", mayBeList: true, selfHitNode: mulSelfHit, walrusHitNode: mulWalrusHit, constTruth: false }
    }
    const out = cloneExprVal(s)
    finalizeSegRunInPlace(arena, out)
    return {
      ...out,
      kind: "list",
      mayBeList: true,
      mayBeDict: false,
      mayBeSet: false,
      hasUnknownOther: out.hasUnknownOther,
      pairElems: null,
      selfHitNode: arenaPair(arena, out.selfHitNode, other.selfHitNode),
      walrusHitNode: mulWalrusHit,
      intVal: null,
      mulIntMin: null,
      mulIntMax: null,
      noStrMul: false,
      mayBeInt: false,
      constTruth: null,
      isBareIdent: false,
      identName: null,
      isPlainStrLiteral: false,
      methodReceiver: null,
      methodReturnKind: null,
    }
  }
  if (!isIntLikeOther) {
    return { ...ZERO_OTHER, noStrMul: true, selfHitNode: mulSelfHit, walrusHitNode: mulWalrusHit }
  }
  if (maxK !== null && maxK <= 0) {
    return {
      ...ZERO_OTHER,
      kind: s.mayBeList ? "list" : "str",
      mayBeList: s.mayBeList,
      noStrMul: true,
      constTruth: false,
      selfHitNode: mulSelfHit,
      walrusHitNode: mulWalrusHit,
    }
  }
  if (s.units <= 0) {
    if (s.mayBeList) {
      const out = cloneExprVal(s)
      finalizeSegRunInPlace(arena, out)
      return {
        ...ZERO_STR,
        kind: out.spanNode >= 0 || out.condSpanNode >= 0 || out.fromCondCmp ? "str" : "list",
        noStrMul: true,
        spanNode: out.spanNode,
        condSpanNode: out.condSpanNode,
        condUnits: out.condUnits,
        condSafe: out.condSafe,
        unhitUnits: out.unhitUnits,
        fromCondCmp: out.fromCondCmp,
        selfHitNode: arenaPair(arena, out.selfHitNode, mulSelfHit),
        walrusHitNode: mulWalrusHit,
        constTruth: null,
        mayBeList: true,
        hasUnknownOther: out.hasUnknownOther,
        elemIntDepthMask: out.elemIntDepthMask,
        elemBounds: out.elemBounds,
        elemListDepthMask: out.elemListDepthMask,
        elemDictDepthMask: out.elemDictDepthMask,
        elemSetDepthMask: out.elemSetDepthMask,
        dictKeyIntDepthMask: out.dictKeyIntDepthMask,
        dictKeyBounds: out.dictKeyBounds,
        dictKeyListDepthMask: out.dictKeyListDepthMask,
        dictKeySetDepthMask: out.dictKeySetDepthMask,
        elemPairElems: out.elemPairElems,
      }
    }
    return {
      ...ZERO_STR,
      noStrMul: true,
      constTruth: s.constTruth === false ? false : null,
      selfHitNode: mulSelfHit,
      walrusHitNode: mulWalrusHit,
    }
  }
  if (maxK === null) {
    if (s.units >= 8) {
      const promoted = promoteForBranch(arena, s)
      return {
        ...ZERO_STR,
        units: 8,
        nonCondUnits: s.fromCondCmp ? 0 : 8,
        minNonCondUnits: s.minNonCondUnits >= 8 ? 8 : 0,
        selfHitNode: arenaPair(arena, promoted.selfHit, other.selfHitNode),
        walrusHitNode: mulWalrusHit,
        spanNode: promoted.remSpan,
        condSpanNode: promoted.remCond,
        condUnits: promoted.remCondUnits,
        condSafe: promoted.remCondSafe,
        unhitUnits: promoted.remUnhit,
        mayBeList: s.mayBeList,
        hasUnknownOther: s.hasUnknownOther,
        elemIntDepthMask: s.mayBeList ? s.elemIntDepthMask : 0,
        elemBounds: s.mayBeList ? s.elemBounds : null,
        elemListDepthMask: s.mayBeList ? s.elemListDepthMask : 0,
        elemDictDepthMask: s.mayBeList ? s.elemDictDepthMask : 0,
        elemSetDepthMask: s.mayBeList ? s.elemSetDepthMask : 0,
        dictKeyIntDepthMask: s.mayBeList ? s.dictKeyIntDepthMask : 0,
        dictKeyBounds: s.mayBeList ? s.dictKeyBounds : null,
        dictKeyListDepthMask: s.mayBeList ? s.dictKeyListDepthMask : 0,
        dictKeySetDepthMask: s.mayBeList ? s.dictKeySetDepthMask : 0,
        elemPairElems: s.mayBeList ? s.elemPairElems : null,
      }
    }
    if (s.mayBeList) {
      const out = cloneExprVal(s)
      finalizeSegRunInPlace(arena, out)
      const minK = bounds ? Math.max(0, bounds.min) : 0
      return {
        ...ZERO_STR,
        kind: out.units > 0 || out.spanNode >= 0 || out.condSpanNode >= 0 || out.fromCondCmp ? "str" : "list",
        noStrMul: true,
        units: out.units,
        nonCondUnits: out.nonCondUnits,
        minNonCondUnits: Math.min(8, out.minNonCondUnits * minK),
        condUnits: out.condUnits,
        condSafe: out.condSafe,
        spanNode: out.spanNode,
        condSpanNode: out.condSpanNode,
        selfHitNode: arenaPair(arena, out.selfHitNode, mulSelfHit),
        walrusHitNode: mulWalrusHit,
        unhitUnits: out.unhitUnits,
        fromCondCmp: out.fromCondCmp,
        mayBeList: true,
        hasUnknownOther: out.hasUnknownOther,
        elemIntDepthMask: out.elemIntDepthMask,
        elemBounds: out.elemBounds,
        elemListDepthMask: out.elemListDepthMask,
        elemDictDepthMask: out.elemDictDepthMask,
        elemSetDepthMask: out.elemSetDepthMask,
        dictKeyIntDepthMask: out.dictKeyIntDepthMask,
        dictKeyBounds: out.dictKeyBounds,
        dictKeyListDepthMask: out.dictKeyListDepthMask,
        dictKeySetDepthMask: out.dictKeySetDepthMask,
        elemPairElems: out.elemPairElems,
      }
    }
    const out = cloneExprVal(s)
    finalizeSegRunInPlace(arena, out)
    const minK = bounds ? Math.max(0, bounds.min) : 0
    return {
      ...ZERO_STR,
      kind: "str",
      noStrMul: true,
      units: out.units,
      nonCondUnits: out.nonCondUnits,
      minNonCondUnits: Math.min(8, out.minNonCondUnits * minK),
      condUnits: out.condUnits,
      condSafe: out.condSafe,
      spanNode: out.spanNode,
      condSpanNode: out.condSpanNode,
      selfHitNode: arenaPair(arena, out.selfHitNode, mulSelfHit),
      walrusHitNode: mulWalrusHit,
      unhitUnits: out.unhitUnits,
      fromCondCmp: out.fromCondCmp,
      hasUnknownOther: out.hasUnknownOther,
    }
  }
  const minK = other.intVal !== null ? Math.max(0, other.intVal) : 0
  const out = cloneExprVal(s)
  finalizeSegRunInPlace(arena, out)
  out.isPlainStrLiteral = false
  out.noStrMul = false
  out.mayBeInt = false
  out.constTruth = null
  out.pairElems = null
  out.methodReceiver = null
  out.methodReturnKind = null
  const newUnits = Math.min(8, out.units * maxK)
  const newMinNonCond = Math.min(8, out.minNonCondUnits * minK)
  const newCondUnits = out.condUnits > 0 ? Math.min(8, out.condUnits * maxK) : 0
  if (newUnits >= 8) {
    let selfHit = arenaPair(arena, out.selfHitNode, other.selfHitNode)
    if (out.spanNode >= 0) selfHit = arenaPair(arena, selfHit, out.spanNode)
    if ((!out.condSafe || newCondUnits >= 8) && out.condSpanNode >= 0) selfHit = arenaPair(arena, selfHit, out.condSpanNode)
    return {
      ...ZERO_STR,
      units: 8,
      nonCondUnits: out.fromCondCmp ? 0 : 8,
      minNonCondUnits: newMinNonCond,
      selfHitNode: selfHit,
      walrusHitNode: mulWalrusHit,
      fromCondCmp: false,
      mayBeList: out.mayBeList,
      hasUnknownOther: out.hasUnknownOther,
      elemIntDepthMask: out.mayBeList ? out.elemIntDepthMask : 0,
      elemBounds: out.mayBeList ? out.elemBounds : null,
      elemListDepthMask: out.mayBeList ? out.elemListDepthMask : 0,
      elemDictDepthMask: out.mayBeList ? out.elemDictDepthMask : 0,
      elemSetDepthMask: out.mayBeList ? out.elemSetDepthMask : 0,
      dictKeyIntDepthMask: out.mayBeList ? out.dictKeyIntDepthMask : 0,
      dictKeyBounds: out.mayBeList ? out.dictKeyBounds : null,
      dictKeyListDepthMask: out.mayBeList ? out.dictKeyListDepthMask : 0,
      dictKeySetDepthMask: out.mayBeList ? out.dictKeySetDepthMask : 0,
      elemPairElems: out.mayBeList ? out.elemPairElems : null,
    }
  }
  return {
    ...out,
    selfHitNode: arenaPair(arena, out.selfHitNode, other.selfHitNode),
    walrusHitNode: mulWalrusHit,
    units: newUnits,
    nonCondUnits: out.nonCondUnits > 0 ? newUnits : 0,
    minNonCondUnits: newMinNonCond,
    condUnits: newCondUnits,
    unhitUnits: Math.min(8, out.unhitUnits * maxK),
    intVal: null,
    mulIntMin: null,
    mulIntMax: null,
    isBareIdent: false,
    identName: null,
  }
}

function evalStringMul(arena: SpanArena, aIn: ExprVal, bIn: ExprVal): ExprVal {
  const mulSelfHit = arenaPair(arena, aIn.selfHitNode, bIn.selfHitNode)
  const mulWalrusHit = arenaPair(arena, aIn.walrusHitNode, bIn.walrusHitNode)
  const aIsSeq = aIn.kind === "str" || aIn.kind === "list" || aIn.mayBeList
  const bIsSeq = bIn.kind === "str" || bIn.kind === "list" || bIn.mayBeList
  const aCanMul = aIsSeq && canBeIntMultiplier(bIn)
  const bCanMul = bIsSeq && canBeIntMultiplier(aIn)
  if (!aCanMul && !bCanMul) {
    if (isNoPayloadOtherOrCmp(aIn) && isNoPayloadOtherOrCmp(bIn)) {
      const noStrMul = aIn.noStrMul || bIn.noStrMul
      const prod = !noStrMul ? mulIntBounds(aIn, bIn) : { min: null, max: null }
      return {
        ...ZERO_OTHER,
        noStrMul,
        mayBeInt: !noStrMul && (aIn.mayBeInt || bIn.mayBeInt),
        mulIntMin: prod.min,
        mulIntMax: prod.max,
        selfHitNode: mulSelfHit,
        walrusHitNode: mulWalrusHit,
      }
    }
    if (!aIn.noStrMul && !bIn.noStrMul && canBeIntMultiplier(aIn) && canBeIntMultiplier(bIn)) {
      const prod = mulIntBounds(aIn, bIn)
      return {
        ...ZERO_OTHER,
        mayBeInt: aIn.mayBeInt || bIn.mayBeInt,
        mulIntMin: prod.min,
        mulIntMax: prod.max,
        selfHitNode: mulSelfHit,
        walrusHitNode: mulWalrusHit,
      }
    }
    return { ...ZERO_OTHER, noStrMul: true, selfHitNode: mulSelfHit, walrusHitNode: mulWalrusHit }
  }
  let res: ExprVal
  if (aCanMul && bCanMul) {
    const r1 = evalSeqTimesInt(arena, aIn, bIn, mulSelfHit, mulWalrusHit)
    const r2 = evalSeqTimesInt(arena, bIn, aIn, mulSelfHit, mulWalrusHit)
    res = joinBranch(arena, r1, r2)
  } else {
    res = aCanMul
      ? evalSeqTimesInt(arena, aIn, bIn, mulSelfHit, mulWalrusHit)
      : evalSeqTimesInt(arena, bIn, aIn, mulSelfHit, mulWalrusHit)
  }
  if (canBeIntMultiplier(aIn) && canBeIntMultiplier(bIn)) {
    const prod = mulIntBounds(aIn, bIn)
    res.noStrMul = false
    res.mayBeInt = true
    res.mulIntMin = prod.min
    res.mulIntMax = prod.max
  }
  return res
}

type RhsTok =
  | { kind: "EOF"; start: number; end: number }
  | { kind: "UNCLOSED_STR"; start: number; end: number; contentStart: number }
  | {
      kind: "STR"
      start: number
      end: number
      quoteStart: number
      contentStart: number
      contentEnd: number
      matchEnd: number
      quoteKind: QuoteKind
      units: number
      staticUnits: number
      hasDynamicInterp: boolean
      isMask: boolean
    }
  | { kind: "INT"; start: number; end: number; val: number }
  | { kind: "NUM"; start: number; end: number; constTruth: boolean | null }
  | { kind: "IDENT"; start: number; end: number; word: string }
  | { kind: "KW"; start: number; end: number; word: string }
  | { kind: "STOP_KW"; start: number; end: number }
  | { kind: "DELIM"; start: number; end: number; ch: "(" | ")" | "[" | "]" | "{" | "}" | "," | ":" | "." | "=" | ":=" }
  | { kind: "OP"; start: number; end: number; op: string }
  | { kind: "OTHER"; start: number; end: number }

function normZero(n: number): number {
  return n === 0 ? 0 : n
}

function pyFloorDivNum(a: number, b: number): number | null {
  if (b === 0 || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null
  const ba = BigInt(a)
  const bb = BigInt(b)
  let q = ba / bb
  if ((ba < 0n) !== (bb < 0n) && ba % bb !== 0n) q -= 1n
  const res = Number(q)
  return Number.isSafeInteger(res) ? normZero(res) : null
}

function pyModNum(a: number, b: number): number | null {
  if (b === 0 || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null
  const ba = BigInt(a)
  const bb = BigInt(b)
  let r = ba % bb
  if (r !== 0n && (r < 0n) !== (bb < 0n)) r += bb
  const res = Number(r)
  return Number.isSafeInteger(res) ? normZero(res) : null
}

function pyPowNum(a: number, b: number): number | null {
  if (b < 0 || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null
  if (b === 0 || a === 1) return 1
  if (a === 0) return 0
  if (a === -1) return b % 2 === 0 ? 1 : -1
  if (b > 53) return null
  const res = BigInt(a) ** BigInt(b)
  const n = Number(res)
  return Number.isSafeInteger(n) ? normZero(n) : null
}

function bitMaskForMax(m: number): number | null {
  if (m < 0 || m > 0x7fffffff || !Number.isSafeInteger(m)) return null
  if (m === 0) return 0
  return 2 ** (32 - Math.clz32(m)) - 1
}

function evalNumLiteralTruth(text: string, start: number, end: number): boolean | null {
  const raw = text.slice(start, end)
  if (!PY_NUMERIC_LITERAL_RE.test(raw)) return null
  let clean = raw.replace(/_/g, "")
  if (clean.endsWith("j") || clean.endsWith("J")) clean = clean.slice(0, -1)
  const n = Number(clean)
  return Number.isNaN(n) ? null : n !== 0
}

function scanPythonNumberToken(
  text: string,
  start: number,
  scanLimit: number,
): { end: number; intVal: number | null; isFloatOrImag: boolean; constTruth: boolean | null } {
  let i = start
  const first = text[i]!
  if (first === "0" && i + 1 < scanLimit) {
    const nx = text[i + 1]!
    if (nx === "x" || nx === "X") {
      i += 2
      while (i < scanLimit && /[0-9a-fA-F_]/.test(text[i]!)) i++
      const rawDigits = text.slice(start + 2, i).replace(/_/g, "")
      if (rawDigits.length === 0) return { end: i, intVal: null, isFloatOrImag: false, constTruth: null }
      const parsed = Number.parseInt(rawDigits, 16)
      return { end: i, intVal: Number.isSafeInteger(parsed) ? normZero(parsed) : null, isFloatOrImag: false, constTruth: null }
    }
    if (nx === "b" || nx === "B") {
      i += 2
      while (i < scanLimit && /[01_]/.test(text[i]!)) i++
      const rawDigits = text.slice(start + 2, i).replace(/_/g, "")
      if (rawDigits.length === 0) return { end: i, intVal: null, isFloatOrImag: false, constTruth: null }
      const parsed = Number.parseInt(rawDigits, 2)
      return { end: i, intVal: Number.isSafeInteger(parsed) ? normZero(parsed) : null, isFloatOrImag: false, constTruth: null }
    }
    if (nx === "o" || nx === "O") {
      i += 2
      while (i < scanLimit && /[0-7_]/.test(text[i]!)) i++
      const rawDigits = text.slice(start + 2, i).replace(/_/g, "")
      if (rawDigits.length === 0) return { end: i, intVal: null, isFloatOrImag: false, constTruth: null }
      const parsed = Number.parseInt(rawDigits, 8)
      return { end: i, intVal: Number.isSafeInteger(parsed) ? normZero(parsed) : null, isFloatOrImag: false, constTruth: null }
    }
  }
  let isFloat = false
  if (first === ".") {
    isFloat = true
    i++
  }
  while (i < scanLimit && ((text[i]! >= "0" && text[i]! <= "9") || text[i] === "_")) i++
  if (!isFloat && i < scanLimit && text[i] === ".") {
    isFloat = true
    i++
    while (i < scanLimit && ((text[i]! >= "0" && text[i]! <= "9") || text[i] === "_")) i++
  }
  if (i < scanLimit && (text[i] === "e" || text[i] === "E")) {
    isFloat = true
    let ePos = i + 1
    if (ePos < scanLimit && (text[ePos] === "+" || text[ePos] === "-")) ePos++
    if (ePos < scanLimit && text[ePos]! >= "0" && text[ePos]! <= "9") {
      i = ePos
      while (i < scanLimit && ((text[i]! >= "0" && text[i]! <= "9") || text[i] === "_")) i++
    }
  }
  if (i < scanLimit && (text[i] === "j" || text[i] === "J")) {
    const end = i + 1
    return { end, intVal: null, isFloatOrImag: true, constTruth: evalNumLiteralTruth(text, start, end) }
  }
  if (isFloat) return { end: i, intVal: null, isFloatOrImag: true, constTruth: evalNumLiteralTruth(text, start, i) }
  const rawDigits = text.slice(start, i).replace(/_/g, "")
  if (rawDigits.length === 0 || (rawDigits.length > 1 && rawDigits[0] === "0" && !/^0+$/.test(rawDigits))) {
    return { end: i, intVal: null, isFloatOrImag: false, constTruth: null }
  }
  const parsed = Number(rawDigits)
  return { end: i, intVal: Number.isSafeInteger(parsed) ? normZero(parsed) : null, isFloatOrImag: false, constTruth: null }
}

function lexNextRhsToken(
  text: string,
  pos: number,
  allowNl: boolean,
  scanLimit: number,
  escapedOnly: boolean,
  outerQuote: OuterQuote,
  lineStrQ: '"' | "'" | null,
  lineEnd: number,
  inLineComment: boolean,
  unclosedMemo: UnclosedMemo,
): RhsTok {
  const cur = skipInlineWs(text, pos, allowNl, scanLimit)
  if (cur >= scanLimit) return { kind: "EOF", start: scanLimit, end: scanLimit }
  const ch = text[cur]!
  if (ch === "\n" || ch === "\r" || ch === ";" || (!allowNl && ch === "#")) {
    return { kind: "EOF", start: cur, end: cur }
  }
  if (
    ch === '"' ||
    ch === "'" ||
    ch === "\\" ||
    ((ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") &&
      cur + 1 < scanLimit)
  ) {
    const sub = detectStringStart(text, cur, { escapedAllowed: true, requireWordBoundary: true }, scanLimit)
    if (sub) {
      if (escapedOnly && !sub.kind.startsWith("\\")) {
        return { kind: "UNCLOSED_STR", start: cur, end: cur, contentStart: sub.contentStart }
      }
      const memoKey = `${sub.kind}:${sub.isFString ? 1 : 0}:${sub.isRaw ? 1 : 0}`
      if (isMemoizedUnclosed(unclosedMemo, memoKey, sub.contentStart)) {
        return { kind: "UNCLOSED_STR", start: cur, end: cur, contentStart: sub.contentStart }
      }
      const q: '"' | "'" = sub.kind.includes('"') ? '"' : "'"
      const allowOuterNl = !inLineComment && lineStrQ === q && sub.quoteStart < lineEnd
      const res = scanStringEnd(text, sub.contentStart, sub.kind, sub.isRaw, sub.isFString, outerQuote, scanLimit, allowOuterNl, unclosedMemo)
      if (!res.closed) {
        recordUnclosed(unclosedMemo, res)
        return { kind: "UNCLOSED_STR", start: cur, end: cur, contentStart: sub.contentStart }
      }
      const isMask = text.slice(sub.contentStart, res.contentEnd) === "[MASK]"
      return {
        kind: "STR",
        start: cur,
        end: res.matchEnd,
        quoteStart: sub.quoteStart,
        contentStart: sub.contentStart,
        contentEnd: res.contentEnd,
        matchEnd: res.matchEnd,
        quoteKind: sub.kind,
        units: isMask ? 0 : res.units,
        staticUnits: isMask ? 0 : res.staticUnits,
        hasDynamicInterp: res.hasDynamicInterp,
        isMask,
      }
    }
    if (ch === "\\") {
      return { kind: "OTHER", start: cur, end: cur + 1 }
    }
  }

  if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "{" || ch === "}" || ch === ",") {
    return { kind: "DELIM", start: cur, end: cur + 1, ch }
  }
  if (ch === ":") {
    if (cur + 1 < scanLimit && text[cur + 1] === "=") {
      return { kind: "DELIM", start: cur, end: cur + 2, ch: ":=" }
    }
    return { kind: "DELIM", start: cur, end: cur + 1, ch: ":" }
  }
  if (ch === "=") {
    if (cur + 1 < scanLimit && text[cur + 1] === "=") {
      return { kind: "OP", start: cur, end: cur + 2, op: "==" }
    }
    return { kind: "DELIM", start: cur, end: cur + 1, ch: "=" }
  }
  if (ch === "!" && cur + 1 < scanLimit && text[cur + 1] === "=") {
    return { kind: "OP", start: cur, end: cur + 2, op: "!=" }
  }
  if (ch === "<") {
    if (cur + 1 < scanLimit && text[cur + 1] === "=") return { kind: "OP", start: cur, end: cur + 2, op: "<=" }
    if (cur + 1 < scanLimit && text[cur + 1] === "<") return { kind: "OP", start: cur, end: cur + 2, op: "<<" }
    return { kind: "OP", start: cur, end: cur + 1, op: "<" }
  }
  if (ch === ">") {
    if (cur + 1 < scanLimit && text[cur + 1] === "=") return { kind: "OP", start: cur, end: cur + 2, op: ">=" }
    if (cur + 1 < scanLimit && text[cur + 1] === ">") return { kind: "OP", start: cur, end: cur + 2, op: ">>" }
    return { kind: "OP", start: cur, end: cur + 1, op: ">" }
  }
  if (ch === "*") {
    if (cur + 1 < scanLimit && text[cur + 1] === "*") return { kind: "OP", start: cur, end: cur + 2, op: "**" }
    return { kind: "OP", start: cur, end: cur + 1, op: "*" }
  }
  if (ch === "/") {
    if (cur + 1 < scanLimit && text[cur + 1] === "/") return { kind: "OP", start: cur, end: cur + 2, op: "//" }
    return { kind: "OP", start: cur, end: cur + 1, op: "/" }
  }
  if (ch === "+" || ch === "-" || ch === "%" || ch === "@" || ch === "|" || ch === "^" || ch === "&" || ch === "~") {
    return { kind: "OP", start: cur, end: cur + 1, op: ch }
  }
  if (ch === ".") {
    if (cur + 1 < scanLimit && text[cur + 1]! >= "0" && text[cur + 1]! <= "9") {
      const num = scanPythonNumberToken(text, cur, scanLimit)
      return { kind: "NUM", start: cur, end: num.end, constTruth: num.constTruth }
    }
    return { kind: "DELIM", start: cur, end: cur + 1, ch: "." }
  }
  if (ch >= "0" && ch <= "9") {
    const num = scanPythonNumberToken(text, cur, scanLimit)
    if (num.intVal !== null) return { kind: "INT", start: cur, end: num.end, val: num.intVal }
    if (num.isFloatOrImag) return { kind: "NUM", start: cur, end: num.end, constTruth: num.constTruth }
    return { kind: "OTHER", start: cur, end: num.end }
  }
  if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_") {
    let end = cur + 1
    while (end < scanLimit && IDENT_CHAR_RE.test(text[end]!)) end++
    const word = text.slice(cur, end)
    if (RHS_STOP_KEYWORDS.has(word)) return { kind: "STOP_KW", start: cur, end }
    if (RHS_OP_KEYWORDS.has(word)) return { kind: "KW", start: cur, end, word }
    return { kind: "IDENT", start: cur, end, word }
  }
  return { kind: "OTHER", start: cur, end: cur + 1 }
}

const PREC_WALRUS = 1
const PREC_TERNARY = 2
const PREC_OR = 3
const PREC_AND = 4
const PREC_NOT = 5
const PREC_CMP = 6
const PREC_BIT_OR = 7
const PREC_BIT_XOR = 8
const PREC_BIT_AND = 9
const PREC_SHIFT = 10
const PREC_ADD = 11
const PREC_MUL = 12
const PREC_UNARY = 13
const PREC_POW = 14

type OpEntry = {
  op:
    | ":="
    | "or"
    | "and"
    | "not"
    | "cmp"
    | "|"
    | "^"
    | "&"
    | "<<"
    | ">>"
    | "+"
    | "-"
    | "*"
    | "//"
    | "%"
    | "mul_other"
    | "**"
    | "unary_plus"
    | "unary_minus"
    | "unary_bitnot"
    | "unary_other"
    | "unary_unpack"
    | "unary_dict_unpack"
  prec: number
  unary: boolean
}

type CtrlFrame =
  | {
      kind: "root"
      opBase: number
      valBase: number
      allowNl: boolean
      allowWalrus: boolean
      aborted: boolean
      compPhase: "none"
    }
  | {
      kind: "group"
      delim: "(" | "[" | "{"
      openPos: number
      elemCount: number
      accVal: ExprVal
      isDict: boolean
      hasDictUnpack: boolean
      afterColon: boolean
      afterDictUnpack: boolean
      hasUnpack: boolean
      dictKeyHitNode: number
      dictKeyWalrusHitNode: number
      dictKeyIntDepthMask: number
      dictKeyBounds: ReadonlyArray<IntBound | null> | null
      dictKeyListDepthMask: number
      dictKeySetDepthMask: number
      firstPairPacked: ExprVal | null
      secondPairPacked: ExprVal | null
      compPhase: "none" | "target" | "iter" | "filter"
      compVal: ExprVal
      compElemVal: ExprVal | null
      opBase: number
      valBase: number
      allowNl: boolean
      allowWalrus: boolean
      aborted: boolean
    }
  | {
      kind: "call"
      openPos: number
      isCtor: boolean
      isDictCtor: boolean
      isSetCtor: boolean
      isStrCtor: boolean
      kwName: string | null
      methodReceiver: ExprVal | null
      methodReturnKind: "str" | "list" | null
      elemCount: number
      accVal: ExprVal
      afterKwEq: boolean
      afterDictUnpack: boolean
      hasPosUnpack: boolean
      hasUnpack: boolean
      compPhase: "none" | "target" | "iter" | "filter"
      compVal: ExprVal
      compElemVal: ExprVal | null
      opBase: number
      valBase: number
      allowNl: boolean
      allowWalrus: boolean
      aborted: boolean
    }
  | {
      kind: "subscript"
      openPos: number
      baseVal: ExprVal
      indexHitNode: number
      isSlice: boolean
      opBase: number
      valBase: number
      allowNl: boolean
      allowWalrus: boolean
      aborted: boolean
      compPhase: "none"
    }
  | {
      kind: "ternary_cond"
      afterIfPos: number
      trueVal: ExprVal
      opBase: number
      valBase: number
      allowNl: boolean
      allowWalrus: boolean
      aborted: boolean
      compPhase: "none"
    }
  | {
      kind: "ternary_else"
      trueVal: ExprVal
      opBase: number
      valBase: number
      allowNl: boolean
      allowWalrus: boolean
      aborted: boolean
      compPhase: "none"
    }
  | {
      kind: "lambda_params"
      opBase: number
      valBase: number
      allowNl: boolean
      allowWalrus: boolean
      aborted: boolean
      compPhase: "none"
    }
  | {
      kind: "lambda_body"
      opBase: number
      valBase: number
      allowNl: boolean
      allowWalrus: boolean
      aborted: boolean
      compPhase: "none"
    }

function evalSecretRhsExpression(
  text: string,
  rhsStart: number,
  scanLimit: number,
  allowRhsNewlines: boolean,
  inLineComment: boolean,
  escapedOnly: boolean,
  outerQuote: OuterQuote,
  lineStrQ: '"' | "'" | null,
  tripleStrQ: '"""' | "'''" | null,
  lineEnd: number,
  unclosedMemo: UnclosedMemo,
  arena: SpanArena,
): { val: ExprVal; unclosedStrResumePos: number } {
  const commentKey = inLineComment ? 1 : 0
  const valStack: ExprVal[] = []
  const opStack: OpEntry[] = []
  const frameStack: CtrlFrame[] = [
    {
      kind: "root",
      opBase: 0,
      valBase: 0,
      allowNl: allowRhsNewlines && !inLineComment,
      allowWalrus: false,
      aborted: false,
      compPhase: "none",
    },
  ]

  let cur = rhsStart
  let expectOperand = true
  let lastAtomWasStrLiteral = false
  let prevStrWasEscaped = false
  let hitUnclosedStr = -1

  const popVal = (valBase: number): ExprVal => (valStack.length > valBase ? valStack.pop()! : ZERO_OTHER)

  const reduceOps = (opBase: number, valBase: number, minPrec: number): void => {
    while (opStack.length > opBase && opStack[opStack.length - 1]!.prec >= minPrec) {
      const entry = opStack.pop()!
      if (entry.unary) {
        if (valStack.length <= valBase) continue
        const x = valStack.pop()!
        if (entry.op === "cmp") {
          valStack.push(ZERO_CMP)
        } else if (entry.op === "not") {
          valStack.push(
            x.selfHitNode >= 0 || x.walrusHitNode >= 0
              ? { ...ZERO_CMP, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode }
              : ZERO_CMP,
          )
        } else if (entry.op === "unary_unpack" || entry.op === "unary_dict_unpack") {
          const unpacked = clearGroupingProps(arena, x)
          unpacked.kind =
            unpacked.units > 0 ||
            unpacked.spanNode >= 0 ||
            unpacked.condSpanNode >= 0 ||
            unpacked.fromCondCmp
              ? "str"
              : "other"
          unpacked.noStrMul = true
          const isUnk = x.hasUnknownOther || isUnknownOtherContainer(x)
          if (entry.op === "unary_dict_unpack") {
            const d = shiftDepthDown(x.elemIntDepthMask, x.elemBounds)
            if (d.headMayBeInt || isUnk) {
              unpacked.mayBeInt = true
              if (d.headMayBeInt && !isUnk) {
                unpacked.mulIntMin = d.headBounds ? d.headBounds.min : null
                unpacked.mulIntMax = d.headBounds ? d.headBounds.max : null
              }
            }
            unpacked.elemIntDepthMask = d.nextMask
            unpacked.elemBounds = d.nextBounds
            unpacked.mayBeList = (x.elemListDepthMask & 1) !== 0 || isUnk
            unpacked.elemListDepthMask = x.elemListDepthMask >>> 1
            unpacked.mayBeDict = (x.elemDictDepthMask & 1) !== 0 || isUnk
            unpacked.elemDictDepthMask = x.elemDictDepthMask >>> 1
            unpacked.mayBeSet = (x.elemSetDepthMask & 1) !== 0 || isUnk
            unpacked.elemSetDepthMask = x.elemSetDepthMask >>> 1
            unpacked.dictKeyIntDepthMask = x.dictKeyIntDepthMask
            unpacked.dictKeyBounds = x.dictKeyBounds
            unpacked.dictKeyListDepthMask = x.dictKeyListDepthMask
            unpacked.dictKeySetDepthMask = x.dictKeySetDepthMask
          } else {
            const fromListOrSet = x.kind === "list" || x.kind === "set" || x.mayBeList || x.mayBeSet || isUnk
            const fromDict = x.kind === "dict" || x.mayBeDict
            let mayBeInt = false
            let mulIntMin: number | null = null
            let mulIntMax: number | null = null
            let elemInfo: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
            let dkInfo: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
            let dkListMask = 0
            let dkSetMask = 0
            if (fromListOrSet) {
              const d = shiftDepthDown(x.elemIntDepthMask, x.elemBounds)
              if (d.headMayBeInt || isUnk) {
                mayBeInt = true
                if (d.headMayBeInt && !isUnk) {
                  mulIntMin = d.headBounds ? d.headBounds.min : null
                  mulIntMax = d.headBounds ? d.headBounds.max : null
                }
              }
              elemInfo = { mask: d.nextMask, bounds: d.nextBounds }
              const dk = shiftDepthDown(x.dictKeyIntDepthMask, x.dictKeyBounds)
              dkInfo = { mask: dk.nextMask, bounds: dk.nextBounds }
              dkListMask = x.dictKeyListDepthMask >>> 1
              dkSetMask = x.dictKeySetDepthMask >>> 1
            }
            if (fromDict) {
              const d = shiftDepthDown(x.dictKeyIntDepthMask, x.dictKeyBounds)
              if (d.headMayBeInt) {
                const mergedHead = mergeIntBounds(mayBeInt, mulIntMin, mulIntMax, true, d.headBounds?.min ?? null, d.headBounds?.max ?? null)
                mayBeInt = mergedHead.mayBeInt
                mulIntMin = mergedHead.min
                mulIntMax = mergedHead.max
              }
              elemInfo = mergeDepthIntInfo(elemInfo.mask, elemInfo.bounds, d.nextMask, d.nextBounds)
            }
            unpacked.mayBeInt = mayBeInt
            unpacked.mulIntMin = mulIntMin
            unpacked.mulIntMax = mulIntMax
            unpacked.elemIntDepthMask = elemInfo.mask
            unpacked.elemBounds = elemInfo.bounds
            unpacked.mayBeList = (fromListOrSet && ((x.elemListDepthMask & 1) !== 0 || isUnk)) || (fromDict && (x.dictKeyListDepthMask & 1) !== 0)
            unpacked.elemListDepthMask = ((fromListOrSet ? (x.elemListDepthMask >>> 1) : 0) | (fromDict ? (x.dictKeyListDepthMask >>> 1) : 0)) >>> 0
            unpacked.mayBeDict = fromListOrSet && ((x.elemDictDepthMask & 1) !== 0 || isUnk)
            unpacked.elemDictDepthMask = fromListOrSet ? (x.elemDictDepthMask >>> 1) : 0
            unpacked.mayBeSet = (fromListOrSet && ((x.elemSetDepthMask & 1) !== 0 || isUnk)) || (fromDict && (x.dictKeySetDepthMask & 1) !== 0)
            unpacked.elemSetDepthMask = ((fromListOrSet ? (x.elemSetDepthMask >>> 1) : 0) | (fromDict ? (x.dictKeySetDepthMask >>> 1) : 0)) >>> 0
            unpacked.dictKeyIntDepthMask = dkInfo.mask
            unpacked.dictKeyBounds = dkInfo.bounds
            unpacked.dictKeyListDepthMask = dkListMask
            unpacked.dictKeySetDepthMask = dkSetMask
            unpacked.pairElems = fromListOrSet && !fromDict && !isUnk ? x.elemPairElems : null
          }
          valStack.push(unpacked)
        } else if (entry.op === "unary_plus") {
          if (x.intVal !== null) {
            valStack.push({ ...ZERO_OTHER, intVal: x.intVal, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode })
          } else {
            const noStrMul = x.noStrMul || !canBeIntMultiplier(x)
            const bx = !noStrMul ? numBounds(x) : null
            valStack.push({
              ...ZERO_OTHER,
              mulIntMin: bx ? bx.min : null,
              mulIntMax: bx ? bx.max : null,
              noStrMul,
              mayBeInt: !noStrMul && x.mayBeInt,
              constTruth: noStrMul ? x.constTruth : null,
              selfHitNode: x.selfHitNode,
              walrusHitNode: x.walrusHitNode,
            })
          }
        } else if (entry.op === "unary_minus") {
          const neg = x.intVal !== null ? -x.intVal : null
          if (neg !== null && Number.isSafeInteger(neg)) {
            valStack.push({ ...ZERO_OTHER, intVal: neg === 0 ? 0 : neg, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode })
          } else {
            const noStrMul = x.noStrMul || !canBeIntMultiplier(x)
            const bx = !noStrMul ? numBounds(x) : null
            const negMin = bx !== null ? (-bx.max === 0 ? 0 : -bx.max) : null
            const negMax = bx !== null ? (-bx.min === 0 ? 0 : -bx.min) : null
            valStack.push({
              ...ZERO_OTHER,
              mulIntMin: negMin !== null && Number.isSafeInteger(negMin) ? negMin : null,
              mulIntMax: negMax !== null && Number.isSafeInteger(negMax) ? negMax : null,
              noStrMul,
              mayBeInt: !noStrMul && x.mayBeInt,
              constTruth: noStrMul ? x.constTruth : null,
              selfHitNode: x.selfHitNode,
              walrusHitNode: x.walrusHitNode,
            })
          }
        } else if (entry.op === "unary_bitnot") {
          if (x.noStrMul || !canBeIntMultiplier(x)) {
            valStack.push({ ...ZERO_OTHER, noStrMul: true, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode })
          } else if (x.intVal !== null) {
            const inv = normZero(-x.intVal - 1)
            valStack.push(
              Number.isSafeInteger(inv)
                ? { ...ZERO_OTHER, intVal: inv, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode }
                : { ...ZERO_OTHER, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode },
            )
          } else {
            const bx = numBounds(x)
            const bMin = bx !== null ? normZero(-bx.max - 1) : null
            const bMax = bx !== null ? normZero(-bx.min - 1) : null
            valStack.push({
              ...ZERO_OTHER,
              mayBeInt: x.mayBeInt,
              mulIntMin: bMin !== null && Number.isSafeInteger(bMin) ? bMin : null,
              mulIntMax: bMax !== null && Number.isSafeInteger(bMax) ? bMax : null,
              selfHitNode: x.selfHitNode,
              walrusHitNode: x.walrusHitNode,
            })
          }
        } else {
          valStack.push({ ...ZERO_OTHER, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode })
        }
        continue
      }
      if (valStack.length < valBase + 2) {
        if (valStack.length > valBase) valStack[valStack.length - 1] = ZERO_OTHER
        continue
      }
      const b = valStack.pop()!
      const a = valStack.pop()!
      const walrusHit = arenaPair(arena, a.walrusHitNode, b.walrusHitNode)
      if (entry.op === "+") {
        if (a.intVal !== null && b.intVal !== null) {
          const sum = a.intVal + b.intVal
          const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
          valStack.push(
            Number.isSafeInteger(sum)
              ? { ...ZERO_OTHER, intVal: sum, selfHitNode: hit, walrusHitNode: walrusHit }
              : { ...ZERO_OTHER, selfHitNode: hit, walrusHitNode: walrusHit },
          )
        } else if (
          isNoPayloadOtherOrCmp(a) &&
          isNoPayloadOtherOrCmp(b) &&
          !a.mayBeList &&
          !b.mayBeList &&
          !a.mayBeDict &&
          !b.mayBeDict &&
          !a.mayBeSet &&
          !b.mayBeSet &&
          !a.hasUnknownOther &&
          !b.hasUnknownOther &&
          !hasAnyElemInfo(a) &&
          !hasAnyElemInfo(b)
        ) {
          const noStrMul = a.noStrMul || b.noStrMul
          const ba = !noStrMul ? numBounds(a) : null
          const bb = !noStrMul ? numBounds(b) : null
          const sumMin = ba !== null && bb !== null ? ba.min + bb.min : null
          const sumMax = ba !== null && bb !== null ? ba.max + bb.max : null
          valStack.push({
            ...ZERO_OTHER,
            noStrMul,
            mayBeInt: !noStrMul && (a.mayBeInt || b.mayBeInt),
            mulIntMin: sumMin !== null && Number.isSafeInteger(sumMin) ? sumMin : null,
            mulIntMax: sumMax !== null && Number.isSafeInteger(sumMax) ? sumMax : null,
            selfHitNode: arenaPair(arena, a.selfHitNode, b.selfHitNode),
            walrusHitNode: walrusHit,
          })
        } else {
          const plusRes = evalPlus(arena, text, a, b, inLineComment)
          if (!a.noStrMul && !b.noStrMul && canBeIntMultiplier(a) && canBeIntMultiplier(b)) {
            const ba = numBounds(a)
            const bb = numBounds(b)
            plusRes.mayBeInt = true
            if (ba !== null && bb !== null) {
              const sumMin = ba.min + bb.min
              const sumMax = ba.max + bb.max
              plusRes.mulIntMin = Number.isSafeInteger(sumMin) ? normZero(sumMin) : null
              plusRes.mulIntMax = Number.isSafeInteger(sumMax) ? normZero(sumMax) : null
            }
          }
          valStack.push(plusRes)
        }
      } else if (entry.op === "-") {
        if ((a.kind === "set" || a.mayBeSet) && canBeSet(b)) {
          const pa = promoteForBranch(arena, a)
          const pb = promoteForBranch(arena, b)
          const cantInt = cantBeIntMulPair(a, b)
          let mayBeInt = false
          let mulIntMin: number | null = null
          let mulIntMax: number | null = null
          if (!cantInt) {
            mayBeInt = true
            const ba = numBounds(a)
            const bb = numBounds(b)
            if (ba !== null && bb !== null) {
              const dMin = ba.min - bb.max
              const dMax = ba.max - bb.min
              mulIntMin = Number.isSafeInteger(dMin) ? normZero(dMin) : null
              mulIntMax = Number.isSafeInteger(dMax) ? normZero(dMax) : null
            }
          }
          const hasStrPayload = a.units > 0 || pa.remSpan >= 0 || pa.remCond >= 0 || a.fromCondCmp
          const outKind: ExprKind = a.kind === "set" ? "set" : hasStrPayload ? "str" : "set"
          valStack.push({
            ...ZERO_OTHER,
            kind: outKind,
            units: a.units,
            nonCondUnits: a.nonCondUnits,
            minNonCondUnits: a.minNonCondUnits,
            condUnits: pa.remCondUnits,
            condSafe: pa.remCondSafe,
            spanNode: pa.remSpan,
            condSpanNode: pa.remCond,
            selfHitNode: arenaPair(arena, pa.selfHit, pb.selfHit),
            walrusHitNode: walrusHit,
            unhitUnits: pa.remUnhit,
            fromCondCmp: a.fromCondCmp,
            noStrMul: false,
            mayBeInt,
            mulIntMin,
            mulIntMax,
            mayBeSet: true,
            hasUnknownOther: a.hasUnknownOther,
            elemIntDepthMask: a.elemIntDepthMask,
            elemBounds: a.elemBounds,
            elemListDepthMask: a.elemListDepthMask,
            elemDictDepthMask: a.elemDictDepthMask,
            elemSetDepthMask: a.elemSetDepthMask,
            elemPairElems: a.elemPairElems,
          })
        } else if (a.intVal !== null && b.intVal !== null) {
          const diff = a.intVal - b.intVal
          const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
          valStack.push(
            Number.isSafeInteger(diff)
              ? { ...ZERO_OTHER, intVal: diff, selfHitNode: hit, walrusHitNode: walrusHit }
              : { ...ZERO_OTHER, selfHitNode: hit, walrusHitNode: walrusHit },
          )
        } else {
          const noStrMul = cantBeIntMulPair(a, b)
          const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
          const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
          const diffMin = ba !== null && bb !== null ? ba.min - bb.max : null
          const diffMax = ba !== null && bb !== null ? ba.max - bb.min : null
          valStack.push({
            ...ZERO_OTHER,
            noStrMul,
            mayBeInt: !noStrMul && (a.mayBeInt || b.mayBeInt),
            mulIntMin: diffMin !== null && Number.isSafeInteger(diffMin) ? diffMin : null,
            mulIntMax: diffMax !== null && Number.isSafeInteger(diffMax) ? diffMax : null,
            selfHitNode: arenaPair(arena, a.selfHitNode, b.selfHitNode),
            walrusHitNode: walrusHit,
          })
        }
      } else if (entry.op === "or" || entry.op === "and") {
        valStack.push(evalBoolOp(arena, entry.op, a, b))
      } else if (entry.op === "cmp") {
        valStack.push(ZERO_CMP)
      } else if (entry.op === ":=") {
        const pb = promoteForBranch(arena, b)
        const out = clearGroupingProps(arena, b)
        out.selfHitNode = pb.selfHit
        out.walrusHitNode = arenaPair(arena, b.walrusHitNode, pb.selfHit)
        out.spanNode = pb.remSpan
        out.condSpanNode = pb.remCond
        out.unhitUnits = pb.remUnhit
        out.condUnits = pb.remCondUnits
        out.condSafe = pb.remCondSafe
        out.intVal = b.intVal
        out.mulIntMin = b.mulIntMin
        out.mulIntMax = b.mulIntMax
        out.noStrMul = b.noStrMul
        out.mayBeInt = b.mayBeInt
        out.constTruth = b.constTruth
        copyContainerMeta(out, b)
        valStack.push(out)
      } else if (entry.op === "*") {
        if (a.intVal !== null && b.intVal !== null) {
          const prod = a.intVal * b.intVal
          const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
          valStack.push(
            Number.isSafeInteger(prod)
              ? { ...ZERO_OTHER, intVal: prod, selfHitNode: hit, walrusHitNode: walrusHit }
              : { ...ZERO_OTHER, selfHitNode: hit, walrusHitNode: walrusHit },
          )
        } else {
          valStack.push(evalStringMul(arena, a, b))
        }
      } else if (entry.op === "**") {
        const noStrMul = cantBeIntMulPair(a, b)
        const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
        if (!noStrMul && a.intVal !== null && b.intVal !== null) {
          if (b.intVal < 0) {
            valStack.push({ ...ZERO_OTHER, noStrMul: true, selfHitNode: hit, walrusHitNode: walrusHit })
          } else {
            const p = pyPowNum(a.intVal, b.intVal)
            valStack.push({ ...ZERO_OTHER, intVal: p, selfHitNode: hit, walrusHitNode: walrusHit })
          }
        } else {
          const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
          const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
          if (ba !== null && bb !== null && bb.min >= 0 && bb.max <= 53) {
            const sa: number[] = [ba.min, ba.max]
            if (ba.min < 0 && ba.max > 0) sa.push(0)
            if (ba.min < -1 && ba.max >= -1) sa.push(-1)
            if (ba.min <= 1 && ba.max > 1) sa.push(1)
            const sb: number[] = [bb.min, bb.max]
            if (bb.max - 1 > bb.min) sb.push(bb.max - 1)
            if (bb.min === 0 && bb.max > 1) sb.push(1)
            let pMin: number | null = null
            let pMax: number | null = null
            let ok = true
            for (const x of sa) {
              for (const e of sb) {
                const v = pyPowNum(x, e)
                if (v === null) {
                  ok = false
                  break
                }
                if (pMin === null || v < pMin) pMin = v
                if (pMax === null || v > pMax) pMax = v
              }
              if (!ok) break
            }
            valStack.push({
              ...ZERO_OTHER,
              noStrMul,
              mulIntMin: ok ? pMin : null,
              mulIntMax: ok ? pMax : null,
              selfHitNode: hit,
              walrusHitNode: walrusHit,
            })
          } else {
            valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
          }
        }
      } else if (entry.op === "//") {
        const noStrMul = cantBeIntMulPair(a, b)
        const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
        if (!noStrMul && a.intVal !== null && b.intVal !== null && b.intVal !== 0) {
          valStack.push({ ...ZERO_OTHER, intVal: pyFloorDivNum(a.intVal, b.intVal), selfHitNode: hit, walrusHitNode: walrusHit })
        } else {
          const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
          const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
          if (ba !== null && bb !== null && (bb.min > 0 || bb.max < 0)) {
            const q1 = pyFloorDivNum(ba.min, bb.min)
            const q2 = pyFloorDivNum(ba.min, bb.max)
            const q3 = pyFloorDivNum(ba.max, bb.min)
            const q4 = pyFloorDivNum(ba.max, bb.max)
            if (q1 !== null && q2 !== null && q3 !== null && q4 !== null) {
              valStack.push({
                ...ZERO_OTHER,
                noStrMul,
                mulIntMin: Math.min(q1, q2, q3, q4),
                mulIntMax: Math.max(q1, q2, q3, q4),
                selfHitNode: hit,
                walrusHitNode: walrusHit,
              })
            } else {
              valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
            }
          } else {
            valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
          }
        }
      } else if (entry.op === "%") {
        const noStrMul = cantBeIntMulPair(a, b)
        const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
        if (!noStrMul && a.intVal !== null && b.intVal !== null && b.intVal !== 0) {
          valStack.push({ ...ZERO_OTHER, intVal: pyModNum(a.intVal, b.intVal), selfHitNode: hit, walrusHitNode: walrusHit })
        } else {
          const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
          const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
          if (ba !== null && bb !== null && (bb.min > 0 || bb.max < 0)) {
            const rMin = bb.min > 0 ? 0 : normZero(bb.min + 1)
            const rMax = bb.min > 0 ? normZero(bb.max - 1) : 0
            valStack.push({
              ...ZERO_OTHER,
              noStrMul,
              mulIntMin: Number.isSafeInteger(rMin) ? rMin : null,
              mulIntMax: Number.isSafeInteger(rMax) ? rMax : null,
              selfHitNode: hit,
              walrusHitNode: walrusHit,
            })
          } else {
            valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
          }
        }
      } else if (entry.op === "<<") {
        const noStrMul = cantBeIntMulPair(a, b)
        const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
        const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
        const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
        if (ba !== null && bb !== null && bb.min >= 0 && bb.max <= 30) {
          const multMin = 1 << bb.min
          const multMax = 1 << bb.max
          const s1 = ba.min * multMin
          const s2 = ba.min * multMax
          const s3 = ba.max * multMin
          const s4 = ba.max * multMax
          const sMin = Math.min(s1, s2, s3, s4)
          const sMax = Math.max(s1, s2, s3, s4)
          if (a.intVal !== null && b.intVal !== null && Number.isSafeInteger(sMin)) {
            valStack.push({ ...ZERO_OTHER, intVal: normZero(sMin), selfHitNode: hit, walrusHitNode: walrusHit })
          } else {
            valStack.push({
              ...ZERO_OTHER,
              noStrMul,
              mulIntMin: Number.isSafeInteger(sMin) ? normZero(sMin) : null,
              mulIntMax: Number.isSafeInteger(sMax) ? normZero(sMax) : null,
              selfHitNode: hit,
              walrusHitNode: walrusHit,
            })
          }
        } else {
          valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
        }
      } else if (entry.op === ">>") {
        const noStrMul = cantBeIntMulPair(a, b)
        const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
        const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
        const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
        if (ba !== null && bb !== null && bb.min >= 0 && bb.max <= 30) {
          const dMin = 2 ** bb.min
          const dMax = 2 ** bb.max
          const r1 = Math.floor(ba.min / dMin)
          const r2 = Math.floor(ba.min / dMax)
          const r3 = Math.floor(ba.max / dMin)
          const r4 = Math.floor(ba.max / dMax)
          const sMin = normZero(Math.min(r1, r2, r3, r4))
          const sMax = normZero(Math.max(r1, r2, r3, r4))
          if (a.intVal !== null && b.intVal !== null && Number.isSafeInteger(sMin)) {
            valStack.push({ ...ZERO_OTHER, intVal: sMin, selfHitNode: hit, walrusHitNode: walrusHit })
          } else {
            valStack.push({
              ...ZERO_OTHER,
              noStrMul,
              mulIntMin: Number.isSafeInteger(sMin) ? sMin : null,
              mulIntMax: Number.isSafeInteger(sMax) ? sMax : null,
              selfHitNode: hit,
              walrusHitNode: walrusHit,
            })
          }
        } else {
          valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
        }
      } else if (entry.op === "&" || entry.op === "^") {
        if (
          a.kind === "dict" ||
          b.kind === "dict" ||
          a.kind === "set" ||
          b.kind === "set" ||
          a.mayBeDict ||
          b.mayBeDict ||
          a.mayBeSet ||
          b.mayBeSet
        ) {
          let mayBeInt = false
          let mulIntMin: number | null = null
          let mulIntMax: number | null = null
          if (!cantBeIntMulPair(a, b)) {
            mayBeInt = true
            const ba = numBounds(a)
            const bb = numBounds(b)
            if (ba !== null && bb !== null && ba.min >= 0 && bb.min >= 0) {
              if (entry.op === "&") {
                mulIntMin = 0
                mulIntMax = normZero(Math.min(ba.max, bb.max))
              } else {
                const mask = bitMaskForMax(Math.max(ba.max, bb.max))
                if (mask !== null) {
                  mulIntMin = 0
                  mulIntMax = mask
                }
              }
            }
          }
          const bothSet = ((a.kind === "set" || a.mayBeSet) && canBeSet(b)) || ((b.kind === "set" || b.mayBeSet) && canBeSet(a))
          if (!bothSet) {
            const pa = promoteForBranch(arena, a)
            const pb = promoteForBranch(arena, b)
            valStack.push({
              ...ZERO_OTHER,
              selfHitNode: arenaPair(arena, pa.selfHit, pb.selfHit),
              walrusHitNode: walrusHit,
              noStrMul: !mayBeInt,
              mayBeInt,
              mulIntMin,
              mulIntMax,
            })
          } else {
            const joined = joinBranch(arena, a, b)
            const outKind: ExprKind =
              a.kind === "set" && b.kind === "set"
                ? "set"
                : (a.kind === "set" && isNoPayloadOtherOrCmp(b)) || (b.kind === "set" && isNoPayloadOtherOrCmp(a))
                  ? "set"
                  : joined.kind === "other"
                    ? "set"
                    : joined.kind
            valStack.push({
              ...joined,
              kind: outKind,
              noStrMul: false,
              mayBeList: false,
              mayBeDict: false,
              mayBeSet: true,
              dictKeyIntDepthMask: 0,
              dictKeyBounds: null,
              dictKeyListDepthMask: 0,
              dictKeySetDepthMask: 0,
              pairElems: null,
              constTruth: null,
              mayBeInt,
              mulIntMin,
              mulIntMax,
            })
          }
          continue
        }
        const noStrMul = cantBeIntMulPair(a, b)
        const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
        if (!noStrMul && a.intVal !== null && b.intVal !== null && Number.isSafeInteger(a.intVal) && Number.isSafeInteger(b.intVal)) {
          const r = Number(entry.op === "&" ? BigInt(a.intVal) & BigInt(b.intVal) : BigInt(a.intVal) ^ BigInt(b.intVal))
          valStack.push({
            ...ZERO_OTHER,
            intVal: Number.isSafeInteger(r) ? normZero(r) : null,
            selfHitNode: hit,
            walrusHitNode: walrusHit,
          })
        } else {
          const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
          const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
          if (ba !== null && bb !== null && ba.min >= 0 && bb.min >= 0) {
            if (entry.op === "&") {
              valStack.push({
                ...ZERO_OTHER,
                noStrMul,
                mulIntMin: 0,
                mulIntMax: normZero(Math.min(ba.max, bb.max)),
                selfHitNode: hit,
                walrusHitNode: walrusHit,
              })
            } else {
              const mask = bitMaskForMax(Math.max(ba.max, bb.max))
              valStack.push({
                ...ZERO_OTHER,
                noStrMul,
                mulIntMin: mask !== null ? 0 : null,
                mulIntMax: mask,
                selfHitNode: hit,
                walrusHitNode: walrusHit,
              })
            }
          } else {
            valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
          }
        }
      } else if (entry.op === "|") {
        if (
          a.kind === "dict" ||
          b.kind === "dict" ||
          a.kind === "set" ||
          b.kind === "set" ||
          a.mayBeDict ||
          b.mayBeDict ||
          a.mayBeSet ||
          b.mayBeSet
        ) {
          let mayBeInt = false
          let mulIntMin: number | null = null
          let mulIntMax: number | null = null
          if (canBeIntMultiplier(a) && canBeIntMultiplier(b) && !a.noStrMul && !b.noStrMul) {
            mayBeInt = true
            const ba = numBounds(a)
            const bb = numBounds(b)
            if (ba !== null && bb !== null && ba.min >= 0 && bb.min >= 0) {
              const mask = bitMaskForMax(Math.max(ba.max, bb.max))
              if (mask !== null) {
                mulIntMin = Math.max(ba.min, bb.min)
                mulIntMax = mask
              }
            }
          }
          const bothDict = ((a.kind === "dict" || a.mayBeDict) && canBeDict(b)) || ((b.kind === "dict" || b.mayBeDict) && canBeDict(a))
          const bothSet = ((a.kind === "set" || a.mayBeSet) && canBeSet(b)) || ((b.kind === "set" || b.mayBeSet) && canBeSet(a))
          if (!bothDict && !bothSet) {
            const pa = promoteForBranch(arena, a)
            const pb = promoteForBranch(arena, b)
            valStack.push({
              ...ZERO_OTHER,
              selfHitNode: arenaPair(arena, pa.selfHit, pb.selfHit),
              walrusHitNode: walrusHit,
              noStrMul: !mayBeInt,
              mayBeInt,
              mulIntMin,
              mulIntMax,
            })
          } else {
            const joined = joinBranch(arena, a, b)
            const outKind: ExprKind =
              a.kind === "dict" && b.kind === "dict"
                ? "dict"
                : a.kind === "set" && b.kind === "set"
                  ? "set"
                  : bothDict && !bothSet && ((a.kind === "dict" && isNoPayloadOtherOrCmp(b)) || (b.kind === "dict" && isNoPayloadOtherOrCmp(a)))
                    ? "dict"
                    : bothSet && !bothDict && ((a.kind === "set" && isNoPayloadOtherOrCmp(b)) || (b.kind === "set" && isNoPayloadOtherOrCmp(a)))
                      ? "set"
                      : joined.kind === "other"
                        ? bothDict && !bothSet
                          ? "dict"
                          : bothSet && !bothDict
                            ? "set"
                            : "other"
                        : joined.kind
            valStack.push({
              ...joined,
              kind: outKind,
              noStrMul: outKind === "other" ? !mayBeInt : joined.noStrMul,
              mayBeList: false,
              mayBeDict: bothDict,
              mayBeSet: bothSet,
              dictKeyIntDepthMask: bothDict ? joined.dictKeyIntDepthMask : 0,
              dictKeyBounds: bothDict ? joined.dictKeyBounds : null,
              dictKeyListDepthMask: bothDict ? joined.dictKeyListDepthMask : 0,
              dictKeySetDepthMask: bothDict ? joined.dictKeySetDepthMask : 0,
              constTruth: null,
              mayBeInt,
              mulIntMin,
              mulIntMax,
            })
          }
        } else {
          const noStrMul = cantBeIntMulPair(a, b)
          const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
          if (!noStrMul && a.intVal !== null && b.intVal !== null && Number.isSafeInteger(a.intVal) && Number.isSafeInteger(b.intVal)) {
            const r = Number(BigInt(a.intVal) | BigInt(b.intVal))
            valStack.push({
              ...ZERO_OTHER,
              intVal: Number.isSafeInteger(r) ? normZero(r) : null,
              selfHitNode: hit,
              walrusHitNode: walrusHit,
            })
          } else {
            const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
            const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
            if (ba !== null && bb !== null && ba.min >= 0 && bb.min >= 0) {
              const mask = bitMaskForMax(Math.max(ba.max, bb.max))
              valStack.push({
                ...ZERO_OTHER,
                noStrMul,
                mulIntMin: mask !== null ? Math.max(ba.min, bb.min) : null,
                mulIntMax: mask,
                selfHitNode: hit,
                walrusHitNode: walrusHit,
              })
            } else {
              valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
            }
          }
        }
      } else {
        valStack.push({
          ...ZERO_OTHER,
          noStrMul: cantBeIntMulPair(a, b),
          selfHitNode: arenaPair(arena, a.selfHitNode, b.selfHitNode),
          walrusHitNode: walrusHit,
        })
      }
    }
  }

  const finishExpressionFrame = (): void => {
    const f = frameStack[frameStack.length - 1]!
    if (f.kind === "ternary_cond") {
      const prev = unclosedMemo.failedTernaryIf.get(f.afterIfPos) ?? -1
      if (scanLimit > prev) unclosedMemo.failedTernaryIf.set(f.afterIfPos, scanLimit)
      if (expectOperand && opStack.length > f.opBase) opStack.pop()
      reduceOps(f.opBase, f.valBase, 0)
      const hasCondVal = valStack.length > f.valBase
      const condVal = hasCondVal ? popVal(f.valBase) : ZERO_OTHER
      valStack.length = f.valBase
      frameStack.pop()
      const condHit = hasCondVal ? promoteForBranch(arena, condVal).selfHit : -1
      const condWalrus = hasCondVal ? condVal.walrusHitNode : -1
      valStack.push(
        condHit >= 0 || condWalrus >= 0
          ? {
              ...f.trueVal,
              selfHitNode: arenaPair(arena, f.trueVal.selfHitNode, condHit),
              walrusHitNode: arenaPair(arena, f.trueVal.walrusHitNode, condWalrus),
            }
          : f.trueVal,
      )
      expectOperand = false
      lastAtomWasStrLiteral = false
      return
    }
    if (f.kind === "ternary_else") {
      if (expectOperand && opStack.length > f.opBase) opStack.pop()
      reduceOps(f.opBase, f.valBase, 0)
      const falseVal = popVal(f.valBase)
      valStack.length = f.valBase
      frameStack.pop()
      valStack.push(joinBranch(arena, f.trueVal, falseVal))
      expectOperand = false
      lastAtomWasStrLiteral = false
      return
    }
    if (f.kind === "lambda_body") {
      if (expectOperand && opStack.length > f.opBase) opStack.pop()
      opStack.length = f.opBase
      valStack.length = f.valBase
      frameStack.pop()
      valStack.push(ZERO_OTHER)
      expectOperand = false
      lastAtomWasStrLiteral = false
    }
  }

  const closeContainerFrame = (f: Extract<CtrlFrame, { kind: "group" | "call" | "subscript" }>, closed: boolean, endPos: number): ExprVal => {
    if (f.aborted) {
      opStack.length = f.opBase
      valStack.length = f.valBase
      const key = `${f.openPos}:${commentKey}`
      const entry: AbortedGroupEntry = { endPos, limit: scanLimit, closed }
      const existing = unclosedMemo.abortedGroups.get(key)
      if (!existing || (!existing.closed && (closed || scanLimit > existing.limit))) {
        unclosedMemo.abortedGroups.set(key, entry)
      }
      return ZERO_OTHER
    }

    if (expectOperand && opStack.length > f.opBase) opStack.pop()
    reduceOps(f.opBase, f.valBase, 0)
    const hasVal = valStack.length > f.valBase
    const tailVal = hasVal ? popVal(f.valBase) : ZERO_OTHER
    valStack.length = f.valBase

    let res: ExprVal = ZERO_OTHER
    let subscriptIndexHit = -1
    if (f.kind === "subscript") {
      subscriptIndexHit = arenaPair(arena, f.indexHitNode, tailVal.walrusHitNode)
      const baseRes = evalSubscriptResult(arena, f.baseVal, f.isSlice)
      res = subscriptIndexHit >= 0
        ? {
            ...baseRes,
            selfHitNode: arenaPair(arena, baseRes.selfHitNode, subscriptIndexHit),
            walrusHitNode: arenaPair(arena, baseRes.walrusHitNode, subscriptIndexHit),
          }
        : baseRes
    } else if (f.kind === "call") {
      if (f.isCtor) {
        const outKind: ExprKind = f.isDictCtor ? "dict" : f.isSetCtor ? "set" : "list"
        if (f.compPhase !== "none") {
          const joined = f.compPhase === "iter" && hasVal ? joinBranch(arena, f.compVal, tailVal) : f.compVal
          const cleanedJoined = clearGroupingProps(arena, joined)
          const compElem = f.compElemVal ?? ZERO_OTHER
          const elemPacked = f.isDictCtor
            ? packCtorArg(arena, packGroupElem(arena, compElem), true, true)
            : packGroupElem(arena, compElem)
          const filterHit = f.compPhase === "filter" && hasVal ? promoteForBranch(arena, tailVal).selfHit : -1
          const filterWalrusHit = f.compPhase === "filter" && hasVal ? tailVal.walrusHitNode : -1
          res = {
            ...cleanedJoined,
            selfHitNode: arenaPair(arena, cleanedJoined.selfHitNode, filterHit),
            walrusHitNode: arenaPair(arena, cleanedJoined.walrusHitNode, filterWalrusHit),
            kind: outKind,
            intVal: null,
            mulIntMin: null,
            mulIntMax: null,
            noStrMul: false,
            mayBeInt: false,
            mayBeList: outKind === "list",
            mayBeDict: outKind === "dict",
            mayBeSet: outKind === "set",
            hasUnknownOther: false,
            elemIntDepthMask: elemPacked.elemIntDepthMask,
            elemBounds: elemPacked.elemBounds,
            elemListDepthMask: elemPacked.elemListDepthMask,
            elemDictDepthMask: elemPacked.elemDictDepthMask,
            elemSetDepthMask: elemPacked.elemSetDepthMask,
            dictKeyIntDepthMask: elemPacked.dictKeyIntDepthMask,
            dictKeyBounds: elemPacked.dictKeyBounds,
            dictKeyListDepthMask: elemPacked.dictKeyListDepthMask,
            dictKeySetDepthMask: elemPacked.dictKeySetDepthMask,
            elemPairElems: f.isDictCtor ? null : elemPacked.elemPairElems,
          }
        } else {
          let acc = f.accVal
          if (hasVal) {
            const isDictUnpack = f.isDictCtor && f.afterDictUnpack
            const isSinglePos = !f.afterKwEq && !isDictUnpack && (f.elemCount === 0 || f.hasPosUnpack)
            const packed = packCtorArg(arena, tailVal, f.isDictCtor, isSinglePos, isDictUnpack)
            acc = f.elemCount === 0 ? packed : joinBranch(arena, acc, packed)
          }
          const ctorTruth = !f.hasUnpack
            ? !hasVal && f.elemCount === 0
              ? false
              : f.isDictCtor && f.afterKwEq
                ? true
                : null
            : null
          res = {
            ...acc,
            kind: outKind,
            intVal: null,
            mulIntMin: null,
            mulIntMax: null,
            noStrMul: false,
            mayBeInt: false,
            constTruth: ctorTruth,
            mayBeList: outKind === "list",
            mayBeDict: outKind === "dict",
            mayBeSet: outKind === "set",
            hasUnknownOther: false,
          }
        }
      } else if (f.isStrCtor) {
        if (f.compPhase !== "none") {
          res = ZERO_OTHER
        } else {
          let strArg = f.accVal
          if (hasVal && ((!f.afterKwEq && f.elemCount === 0) || (f.afterKwEq && f.kwName === "object"))) {
            strArg = clearGroupingProps(arena, tailVal)
          }
          const emptyStrCall = !hasVal && f.elemCount === 0 && !f.hasUnpack
          res = strArg.kind === "str" || strArg.units > 0 || strArg.selfHitNode >= 0 || strArg.condSpanNode >= 0
            ? { ...strArg, kind: "str" }
            : emptyStrCall
              ? { ...ZERO_STR, constTruth: false }
              : ZERO_OTHER
        }
      } else if (f.methodReceiver !== null && f.methodReturnKind !== null) {
        res = {
          ...f.methodReceiver,
          kind: f.methodReturnKind,
          intVal: null,
          mulIntMin: null,
          mulIntMax: null,
          mayBeInt: false,
          isPlainStrLiteral: false,
          noStrMul: false,
          mayBeList: f.methodReturnKind === "list",
          mayBeDict: false,
          mayBeSet: false,
          hasUnknownOther: false,
          elemIntDepthMask: 0,
          elemBounds: null,
          elemListDepthMask: 0,
          elemDictDepthMask: 0,
          elemSetDepthMask: 0,
          dictKeyIntDepthMask: 0,
          dictKeyBounds: null,
          dictKeyListDepthMask: 0,
          dictKeySetDepthMask: 0,
          pairElems: null,
          elemPairElems: null,
          methodReceiver: null,
          methodReturnKind: null,
        }
      } else {
        res = ZERO_OTHER
      }
    } else {
      if (f.compPhase !== "none") {
        const joined = f.compPhase === "iter" && hasVal ? joinBranch(arena, f.compVal, tailVal) : f.compVal
        const cleanedJoined = clearGroupingProps(arena, joined)
        const elemPacked = packGroupElem(arena, f.compElemVal ?? ZERO_OTHER)
        const filterHit = f.compPhase === "filter" && hasVal ? promoteForBranch(arena, tailVal).selfHit : -1
        const filterWalrusHit = f.compPhase === "filter" && hasVal ? tailVal.walrusHitNode : -1
        const outKind: ExprKind = f.delim === "{" ? (f.isDict ? "dict" : "set") : "list"
        const compDk = outKind === "dict"
          ? mergeDepthIntInfo(elemPacked.dictKeyIntDepthMask, elemPacked.dictKeyBounds, f.dictKeyIntDepthMask, f.dictKeyBounds)
          : { mask: elemPacked.dictKeyIntDepthMask, bounds: elemPacked.dictKeyBounds }
        res = {
          ...cleanedJoined,
          selfHitNode: arenaPair(arena, arenaPair(arena, cleanedJoined.selfHitNode, filterHit), f.dictKeyHitNode),
          walrusHitNode: arenaPair(arena, arenaPair(arena, cleanedJoined.walrusHitNode, filterWalrusHit), f.dictKeyWalrusHitNode),
          kind: outKind,
          intVal: null,
          mulIntMin: null,
          mulIntMax: null,
          noStrMul: false,
          mayBeInt: false,
          mayBeList: outKind === "list",
          mayBeDict: outKind === "dict",
          mayBeSet: outKind === "set",
          hasUnknownOther: false,
          elemIntDepthMask: elemPacked.elemIntDepthMask,
          elemBounds: elemPacked.elemBounds,
          elemListDepthMask: elemPacked.elemListDepthMask,
          elemDictDepthMask: elemPacked.elemDictDepthMask,
          elemSetDepthMask: elemPacked.elemSetDepthMask,
          dictKeyIntDepthMask: compDk.mask,
          dictKeyBounds: compDk.bounds,
          dictKeyListDepthMask: outKind === "dict" ? ((elemPacked.dictKeyListDepthMask | f.dictKeyListDepthMask) >>> 0) : elemPacked.dictKeyListDepthMask,
          dictKeySetDepthMask: outKind === "dict" ? ((elemPacked.dictKeySetDepthMask | f.dictKeySetDepthMask) >>> 0) : elemPacked.dictKeySetDepthMask,
          elemPairElems: outKind === "dict" ? null : elemPacked.elemPairElems,
        }
      } else if (f.delim === "(" && f.elemCount === 0) {
        if (hasVal) {
          const cleaned = clearGroupingProps(arena, tailVal)
          if (tailVal.intVal !== null) cleaned.intVal = tailVal.intVal
          if (tailVal.mulIntMin !== null) cleaned.mulIntMin = tailVal.mulIntMin
          if (tailVal.mulIntMax !== null) cleaned.mulIntMax = tailVal.mulIntMax
          if (tailVal.noStrMul) cleaned.noStrMul = true
          if (tailVal.mayBeInt) cleaned.mayBeInt = true
          if (tailVal.constTruth !== null) cleaned.constTruth = tailVal.constTruth
          copyContainerMeta(cleaned, tailVal)
          res = cleaned
        } else {
          res = { ...ZERO_OTHER, kind: "list", mayBeList: true, constTruth: false }
        }
      } else {
        let acc = f.accVal
        let dkMask = f.dictKeyIntDepthMask
        let dkBounds = f.dictKeyBounds
        let dkListMask = f.dictKeyListDepthMask
        let dkSetMask = f.dictKeySetDepthMask
        let pairElems: PairElems | null = null
        if (hasVal && (!f.isDict || f.afterColon || f.afterDictUnpack || f.elemCount === 0)) {
          const elem = packGroupElem(arena, tailVal)
          acc = f.elemCount === 0 ? elem : joinBranch(arena, acc, elem)
          if (
            f.afterDictUnpack &&
            (tailVal.dictKeyIntDepthMask !== 0 || tailVal.dictKeyListDepthMask !== 0 || tailVal.dictKeySetDepthMask !== 0)
          ) {
            const dkMerged = mergeDepthIntInfo(dkMask, dkBounds, tailVal.dictKeyIntDepthMask, tailVal.dictKeyBounds)
            dkMask = dkMerged.mask
            dkBounds = dkMerged.bounds
            dkListMask = (dkListMask | tailVal.dictKeyListDepthMask) >>> 0
            dkSetMask = (dkSetMask | tailVal.dictKeySetDepthMask) >>> 0
          }
          if (!f.isDict && !f.hasUnpack && (f.delim === "(" || f.delim === "[") && f.elemCount === 1 && f.firstPairPacked !== null) {
            pairElems = makePairElems(f.firstPairPacked, elem)
          }
        } else if (!hasVal && !f.isDict && !f.hasUnpack && (f.delim === "(" || f.delim === "[") && f.elemCount === 2 && f.firstPairPacked !== null && f.secondPairPacked !== null) {
          pairElems = makePairElems(f.firstPairPacked, f.secondPairPacked)
        }
        const groupTruth = !f.hasUnpack
          ? !hasVal && f.elemCount === 0
            ? false
            : f.elemCount > 0 || (hasVal && (!f.isDict || f.afterColon))
              ? true
              : null
          : null
        const isDictOut = f.isDict || f.hasDictUnpack || (!hasVal && f.elemCount === 0)
        const outKind: ExprKind = f.delim === "{" ? (isDictOut ? "dict" : "set") : "list"
        const finalDk = outKind === "dict"
          ? mergeDepthIntInfo(acc.dictKeyIntDepthMask, acc.dictKeyBounds, dkMask, dkBounds)
          : { mask: acc.dictKeyIntDepthMask, bounds: acc.dictKeyBounds }
        res = {
          ...acc,
          selfHitNode: arenaPair(arena, acc.selfHitNode, f.dictKeyHitNode),
          walrusHitNode: arenaPair(arena, acc.walrusHitNode, f.dictKeyWalrusHitNode),
          kind: outKind,
          intVal: null,
          mulIntMin: null,
          mulIntMax: null,
          noStrMul: false,
          mayBeInt: false,
          constTruth: groupTruth,
          mayBeList: outKind === "list",
          mayBeDict: outKind === "dict",
          mayBeSet: outKind === "set",
          hasUnknownOther: false,
          dictKeyIntDepthMask: finalDk.mask,
          dictKeyBounds: finalDk.bounds,
          dictKeyListDepthMask: outKind === "dict" ? ((acc.dictKeyListDepthMask | dkListMask) >>> 0) : acc.dictKeyListDepthMask,
          dictKeySetDepthMask: outKind === "dict" ? ((acc.dictKeySetDepthMask | dkSetMask) >>> 0) : acc.dictKeySetDepthMask,
          pairElems,
          elemPairElems: outKind === "dict" ? null : acc.elemPairElems,
        }
      }
    }

    const key = `${f.openPos}:${commentKey}`
    const existing = unclosedMemo.parsedGroups.get(key)
    if (!existing || (!existing.closed && (closed || scanLimit > existing.limit))) {
      unclosedMemo.parsedGroups.set(key, {
        endPos,
        limit: scanLimit,
        closed,
        val: res,
        ...(f.kind === "subscript" ? { indexSelfHitNode: subscriptIndexHit, isSlice: f.isSlice } : {}),
      })
    }
    return res
  }

  const unwindAll = (): ExprVal => {
    while (frameStack.length > 1) {
      const top = frameStack[frameStack.length - 1]!
      if (top.kind === "ternary_cond" || top.kind === "ternary_else" || top.kind === "lambda_body") {
        finishExpressionFrame()
      } else if (top.kind === "lambda_params") {
        opStack.length = top.opBase
        valStack.length = top.valBase
        frameStack.pop()
        valStack.push(ZERO_OTHER)
        expectOperand = false
      } else {
        frameStack.pop()
        const res = closeContainerFrame(top, false, scanLimit)
        valStack.push(res)
        expectOperand = false
      }
    }
    const root = frameStack[0]!
    if (expectOperand && opStack.length > root.opBase) opStack.pop()
    reduceOps(root.opBase, root.valBase, 0)
    const finalVal = popVal(root.valBase)
    valStack.length = 0
    opStack.length = 0
    return finalVal
  }

  const strTokToVal = (t: Extract<RhsTok, { kind: "STR" }>): ExprVal => {
    if (t.isMask) {
      return {
        ...ZERO_STR,
        constTruth: true,
        segRun: {
          quoteStart: t.quoteStart,
          contentStart: t.contentStart,
          contentEnd: t.contentEnd,
          matchEnd: t.matchEnd,
          kind: t.quoteKind,
          units: 0,
          allMasked: true,
        },
      }
    }
    return {
      ...ZERO_STR,
      units: t.units,
      nonCondUnits: t.units,
      minNonCondUnits: t.units,
      unhitUnits: t.units,
      isPlainStrLiteral: true,
      constTruth: t.hasDynamicInterp ? (t.staticUnits > 0 ? true : null) : t.units > 0,
      segRun: {
        quoteStart: t.quoteStart,
        contentStart: t.contentStart,
        contentEnd: t.contentEnd,
        matchEnd: t.matchEnd,
        kind: t.quoteKind,
        units: t.units,
        allMasked: false,
      },
    }
  }

  const trySkipAbortedGroup = (openPos: number): boolean => {
    const cacheKey = `${openPos}:${commentKey}`
    const cachedA = unclosedMemo.abortedGroups.get(cacheKey)
    if (cachedA) {
      if (cachedA.closed && cachedA.endPos <= scanLimit) {
        cur = cachedA.endPos
        return true
      }
      if (!cachedA.closed && cachedA.limit >= scanLimit) {
        cur = Math.min(cachedA.endPos, scanLimit)
        return true
      }
    }
    const cachedP = unclosedMemo.parsedGroups.get(cacheKey)
    if (cachedP) {
      if (cachedP.closed && cachedP.endPos <= scanLimit) {
        cur = cachedP.endPos
        return true
      }
      if (!cachedP.closed && cachedP.limit >= scanLimit) {
        cur = Math.min(cachedP.endPos, scanLimit)
        return true
      }
    }
    return false
  }

  const matchingDelim = (f: CtrlFrame, closeCh: ")" | "]" | "}"): boolean => {
    if (f.kind === "group") return (f.delim === "(" && closeCh === ")") || (f.delim === "[" && closeCh === "]") || (f.delim === "{" && closeCh === "}")
    if (f.kind === "call") return closeCh === ")"
    if (f.kind === "subscript") return closeCh === "]"
    return false
  }

  let iterGuard = 0
  const maxIters = (scanLimit - rhsStart + 4) * 4
  while (iterGuard++ < maxIters) {
    const frame = frameStack[frameStack.length - 1]!
    const tok = lexNextRhsToken(text, cur, frame.allowNl, scanLimit, escapedOnly, outerQuote, lineStrQ, lineEnd, inLineComment, unclosedMemo)

    if (tok.kind === "UNCLOSED_STR") {
      hitUnclosedStr = tok.contentStart
      break
    }

    if (frame.aborted) {
      if (tok.kind === "EOF") break
      if (tok.kind === "DELIM" && (tok.ch === "(" || tok.ch === "[" || tok.ch === "{")) {
        if (trySkipAbortedGroup(tok.start)) continue
        cur = tok.end
        frameStack.push({
          kind: "group",
          delim: tok.ch,
          openPos: tok.start,
          elemCount: 0,
          accVal: ZERO_OTHER,
          isDict: false,
          hasDictUnpack: false,
          afterColon: false,
          afterDictUnpack: false,
          hasUnpack: false,
          dictKeyHitNode: -1,
          dictKeyWalrusHitNode: -1,
          dictKeyIntDepthMask: 0,
          dictKeyBounds: null,
          dictKeyListDepthMask: 0,
          dictKeySetDepthMask: 0,
          firstPairPacked: null,
          secondPairPacked: null,
          compPhase: "none",
          compVal: ZERO_OTHER,
          compElemVal: null,
          opBase: opStack.length,
          valBase: valStack.length,
          allowNl: !inLineComment,
          allowWalrus: false,
          aborted: true,
        })
        continue
      }
      if (tok.kind === "DELIM" && (tok.ch === ")" || tok.ch === "]" || tok.ch === "}")) {
        if (matchingDelim(frame, tok.ch)) {
          cur = tok.end
          frameStack.pop()
          const res = closeContainerFrame(frame as Extract<CtrlFrame, { kind: "group" | "call" | "subscript" }>, true, tok.end)
          valStack.push(res)
          expectOperand = false
          lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      cur = tok.end
      continue
    }

    if (frame.kind === "lambda_params") {
      if (tok.kind === "EOF") break
      if (tok.kind === "DELIM" && tok.ch === ":") {
        cur = tok.end
        opStack.length = frame.opBase
        valStack.length = frame.valBase
        frameStack.pop()
        frameStack.push({
          kind: "lambda_body",
          opBase: opStack.length,
          valBase: valStack.length,
          allowNl: frame.allowNl,
          allowWalrus: false,
          aborted: false,
          compPhase: "none",
        })
        expectOperand = true
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.kind === "DELIM" && (tok.ch === "(" || tok.ch === "[" || tok.ch === "{")) {
        if (trySkipAbortedGroup(tok.start)) continue
        cur = tok.end
        frameStack.push({
          kind: "group",
          delim: tok.ch,
          openPos: tok.start,
          elemCount: 0,
          accVal: ZERO_OTHER,
          isDict: false,
          hasDictUnpack: false,
          afterColon: false,
          afterDictUnpack: false,
          hasUnpack: false,
          dictKeyHitNode: -1,
          dictKeyWalrusHitNode: -1,
          dictKeyIntDepthMask: 0,
          dictKeyBounds: null,
          dictKeyListDepthMask: 0,
          dictKeySetDepthMask: 0,
          firstPairPacked: null,
          secondPairPacked: null,
          compPhase: "none",
          compVal: ZERO_OTHER,
          compElemVal: null,
          opBase: opStack.length,
          valBase: valStack.length,
          allowNl: !inLineComment,
          allowWalrus: false,
          aborted: true,
        })
        continue
      }
      if (tok.kind === "DELIM" && (tok.ch === ")" || tok.ch === "]" || tok.ch === "}")) {
        let matchIdx = -1
        for (let idx = frameStack.length - 1; idx >= 1; idx--) {
          if (matchingDelim(frameStack[idx]!, tok.ch)) {
            matchIdx = idx
            break
          }
        }
        if (matchIdx < 0) break
        opStack.length = frame.opBase
        valStack.length = frame.valBase
        frameStack.pop()
        valStack.push(ZERO_OTHER)
        expectOperand = false
        lastAtomWasStrLiteral = false
        continue
      }
      cur = tok.end
      continue
    }

    if (frame.compPhase === "target") {
      if (tok.kind === "EOF") break
      if (tok.kind === "KW" && tok.word === "in") {
        cur = tok.end
        opStack.length = frame.opBase
        valStack.length = frame.valBase
        frame.compPhase = "iter"
        frame.allowWalrus = false
        expectOperand = true
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.kind === "DELIM" && (tok.ch === "(" || tok.ch === "[" || tok.ch === "{")) {
        if (trySkipAbortedGroup(tok.start)) continue
        cur = tok.end
        frameStack.push({
          kind: "group",
          delim: tok.ch,
          openPos: tok.start,
          elemCount: 0,
          accVal: ZERO_OTHER,
          isDict: false,
          hasDictUnpack: false,
          afterColon: false,
          afterDictUnpack: false,
          hasUnpack: false,
          dictKeyHitNode: -1,
          dictKeyWalrusHitNode: -1,
          dictKeyIntDepthMask: 0,
          dictKeyBounds: null,
          dictKeyListDepthMask: 0,
          dictKeySetDepthMask: 0,
          firstPairPacked: null,
          secondPairPacked: null,
          compPhase: "none",
          compVal: ZERO_OTHER,
          compElemVal: null,
          opBase: opStack.length,
          valBase: valStack.length,
          allowNl: !inLineComment,
          allowWalrus: false,
          aborted: true,
        })
        continue
      }
      if (tok.kind === "DELIM" && (tok.ch === ")" || tok.ch === "]" || tok.ch === "}")) {
        if (matchingDelim(frame, tok.ch)) {
          cur = tok.end
          frameStack.pop()
          const res = closeContainerFrame(frame, true, tok.end)
          valStack.push(res)
          expectOperand = false
          lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      cur = tok.end
      continue
    }

    if (expectOperand) {
      if (tok.kind === "STR") {
        cur = tok.end
        valStack.push(strTokToVal(tok))
        expectOperand = false
        lastAtomWasStrLiteral = true
        prevStrWasEscaped = tok.quoteKind.startsWith("\\")
        continue
      }
      if (tok.kind === "INT") {
        cur = tok.end
        valStack.push({ ...ZERO_OTHER, intVal: tok.val })
        expectOperand = false
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.kind === "NUM") {
        cur = tok.end
        valStack.push({ ...ZERO_OTHER, noStrMul: true, constTruth: tok.constTruth })
        expectOperand = false
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.kind === "IDENT") {
        cur = tok.end
        valStack.push({ ...ZERO_OTHER, isBareIdent: true, identName: tok.word })
        expectOperand = false
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.kind === "KW") {
        if (tok.word === "True") {
          cur = tok.end
          valStack.push({ ...ZERO_OTHER, intVal: 1 })
          expectOperand = false
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.word === "False") {
          cur = tok.end
          valStack.push({ ...ZERO_OTHER, intVal: 0 })
          expectOperand = false
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.word === "None") {
          cur = tok.end
          valStack.push({ ...ZERO_OTHER, noStrMul: true, constTruth: false })
          expectOperand = false
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.word === "not") {
          cur = tok.end
          opStack.push({ op: "not", prec: PREC_NOT, unary: true })
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.word === "await") {
          cur = tok.end
          opStack.push({ op: "unary_other", prec: PREC_UNARY, unary: true })
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.word === "lambda") {
          cur = tok.end
          frameStack.push({
            kind: "lambda_params",
            opBase: opStack.length,
            valBase: valStack.length,
            allowNl: frame.allowNl,
            allowWalrus: false,
            aborted: false,
            compPhase: "none",
          })
          lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      if (tok.kind === "OP") {
        if (tok.op === "+") {
          cur = tok.end
          opStack.push({ op: "unary_plus", prec: PREC_UNARY, unary: true })
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.op === "-") {
          cur = tok.end
          opStack.push({ op: "unary_minus", prec: PREC_UNARY, unary: true })
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.op === "~") {
          cur = tok.end
          opStack.push({ op: "unary_bitnot", prec: PREC_UNARY, unary: true })
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.op === "*" || tok.op === "**") {
          const atTopArgStart =
            frame.compPhase === "none" &&
            opStack.length === frame.opBase &&
            valStack.length === frame.valBase
          if (
            tok.op === "**" &&
            atTopArgStart &&
            ((frame.kind === "group" && frame.delim === "{" && !frame.afterColon) ||
              (frame.kind === "call" && frame.isDictCtor && !frame.afterKwEq))
          ) {
            frame.afterDictUnpack = true
            if (frame.kind === "group") frame.hasDictUnpack = true
          }
          if (atTopArgStart && frame.kind === "call" && tok.op === "*" && !frame.afterKwEq) {
            frame.hasPosUnpack = true
          }
          if (atTopArgStart && (frame.kind === "group" || frame.kind === "call")) {
            frame.hasUnpack = true
          }
          cur = tok.end
          opStack.push({ op: tok.op === "**" ? "unary_dict_unpack" : "unary_unpack", prec: PREC_UNARY, unary: true })
          lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      if (tok.kind === "DELIM") {
        if (tok.ch === "(" || tok.ch === "[" || tok.ch === "{") {
          const cacheKey = `${tok.start}:${commentKey}`
          const cached = unclosedMemo.parsedGroups.get(cacheKey)
          if (cached && ((cached.closed && cached.endPos <= scanLimit) || (!cached.closed && cached.limit === scanLimit))) {
            cur = cached.endPos
            valStack.push(cached.val)
            expectOperand = false
            lastAtomWasStrLiteral = false
            continue
          }
          cur = tok.end
          frameStack.push({
            kind: "group",
            delim: tok.ch,
            openPos: tok.start,
            elemCount: 0,
            accVal: ZERO_OTHER,
            isDict: false,
            hasDictUnpack: false,
            afterColon: false,
            afterDictUnpack: false,
            hasUnpack: false,
            dictKeyHitNode: -1,
            dictKeyWalrusHitNode: -1,
            dictKeyIntDepthMask: 0,
            dictKeyBounds: null,
            dictKeyListDepthMask: 0,
            dictKeySetDepthMask: 0,
            firstPairPacked: null,
            secondPairPacked: null,
            compPhase: "none",
            compVal: ZERO_OTHER,
            compElemVal: null,
            opBase: opStack.length,
            valBase: valStack.length,
            allowNl: !inLineComment,
            allowWalrus: true,
            aborted: false,
          })
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.ch === ":" && frame.kind === "subscript") {
          frame.isSlice = true
          cur = tok.end
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.ch === "," && frame.kind === "subscript") {
          cur = tok.end
          lastAtomWasStrLiteral = false
          continue
        }
        if (tok.ch === ")" || tok.ch === "]" || tok.ch === "}") {
          if (
            (frame.kind === "group" && matchingDelim(frame, tok.ch) && !frame.afterColon && frame.compPhase === "none" && opStack.length === frame.opBase) ||
            (frame.kind === "call" && tok.ch === ")" && !frame.afterKwEq && frame.compPhase === "none" && opStack.length === frame.opBase) ||
            (frame.kind === "subscript" && tok.ch === "]" && opStack.length === frame.opBase)
          ) {
            cur = tok.end
            frameStack.pop()
            const res = closeContainerFrame(frame, true, tok.end)
            valStack.push(res)
            expectOperand = false
            lastAtomWasStrLiteral = false
            continue
          }
          if (frameStack.length === 1) break
          if (frame.kind === "ternary_cond" || frame.kind === "ternary_else" || frame.kind === "lambda_body") {
            finishExpressionFrame()
            continue
          }
          break
        }
        break
      }
      break
    }

    // expectOperand === false: handle postfix operators, adjacent strings, infix ops, ternary, and delimiters
    if (tok.kind === "DELIM") {
      if (tok.ch === "[") {
        const cacheKey = `${tok.start}:${commentKey}`
        const cached = unclosedMemo.parsedGroups.get(cacheKey)
        if (cached && ((cached.closed && cached.endPos <= scanLimit) || (!cached.closed && cached.limit === scanLimit))) {
          cur = cached.endPos
          const baseVal = popVal(frame.valBase)
          const baseRes = evalSubscriptResult(arena, baseVal, cached.isSlice ?? false)
          const idxHit = cached.indexSelfHitNode ?? -1
          valStack.push(
            idxHit >= 0
              ? {
                  ...baseRes,
                  selfHitNode: arenaPair(arena, baseRes.selfHitNode, idxHit),
                  walrusHitNode: arenaPair(arena, baseRes.walrusHitNode, idxHit),
                }
              : baseRes,
          )
          lastAtomWasStrLiteral = false
          continue
        }
        cur = tok.end
        const baseVal = popVal(frame.valBase)
        frameStack.push({
          kind: "subscript",
          openPos: tok.start,
          baseVal,
          indexHitNode: -1,
          isSlice: false,
          opBase: opStack.length,
          valBase: valStack.length,
          allowNl: !inLineComment,
          allowWalrus: false,
          aborted: false,
          compPhase: "none",
        })
        expectOperand = true
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.ch === "(") {
        const cacheKey = `${tok.start}:${commentKey}`
        const cached = unclosedMemo.parsedGroups.get(cacheKey)
        if (cached && ((cached.closed && cached.endPos <= scanLimit) || (!cached.closed && cached.limit === scanLimit))) {
          cur = cached.endPos
          popVal(frame.valBase)
          valStack.push(cached.val)
          lastAtomWasStrLiteral = false
          continue
        }
        cur = tok.end
        const baseVal = popVal(frame.valBase)
        const isCtor = baseVal.isBareIdent && baseVal.identName !== null && CONTAINER_CTOR_NAMES.has(baseVal.identName)
        const isDictCtor = baseVal.isBareIdent && baseVal.identName === "dict"
        const isSetCtor = baseVal.isBareIdent && (baseVal.identName === "set" || baseVal.identName === "frozenset")
        const isStrCtor = baseVal.isBareIdent && baseVal.identName === "str"
        frameStack.push({
          kind: "call",
          openPos: tok.start,
          isCtor,
          isDictCtor,
          isSetCtor,
          isStrCtor,
          kwName: null,
          methodReceiver: baseVal.methodReceiver,
          methodReturnKind: baseVal.methodReturnKind,
          elemCount: 0,
          accVal: ZERO_OTHER,
          afterKwEq: false,
          afterDictUnpack: false,
          hasPosUnpack: false,
          hasUnpack: false,
          compPhase: "none",
          compVal: ZERO_OTHER,
          compElemVal: null,
          opBase: opStack.length,
          valBase: valStack.length,
          allowNl: !inLineComment,
          allowWalrus: true,
          aborted: false,
        })
        expectOperand = true
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.ch === ".") {
        const attrTok = lexNextRhsToken(text, tok.end, frame.allowNl, scanLimit, escapedOnly, outerQuote, lineStrQ, lineEnd, inLineComment, unclosedMemo)
        if (attrTok.kind === "IDENT" || attrTok.kind === "KW" || attrTok.kind === "STOP_KW") {
          cur = attrTok.end
          const baseVal = popVal(frame.valBase)
          if (attrTok.kind === "IDENT" && baseVal.kind === "str") {
            const returnKind = STR_PRESERVING_METHODS.has(attrTok.word)
              ? "str"
              : STR_SPLIT_METHODS.has(attrTok.word)
                ? "list"
                : null
            if (returnKind !== null) {
              valStack.push({
                ...ZERO_OTHER,
                methodReceiver: clearGroupingProps(arena, baseVal),
                methodReturnKind: returnKind,
              })
              lastAtomWasStrLiteral = false
              continue
            }
          }
          valStack.push(ZERO_OTHER)
          lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      if (tok.ch === ":=") {
        reduceOps(frame.opBase, frame.valBase, PREC_WALRUS + 1)
        const lhs = valStack.length > frame.valBase ? valStack[valStack.length - 1]! : ZERO_OTHER
        if (!frame.allowWalrus || !lhs.isBareIdent || lhs.identName === "True" || lhs.identName === "False" || lhs.identName === "None") {
          if (frameStack.length === 1) {
            valStack.length = 0
            opStack.length = 0
            return { val: ZERO_OTHER, unclosedStrResumePos: -1 }
          }
          frame.aborted = true
          cur = tok.end
          continue
        }
        cur = tok.end
        opStack.push({ op: ":=", prec: PREC_WALRUS, unary: false })
        expectOperand = true
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.ch === "=") {
        if (
          frame.kind === "call" &&
          frame.compPhase === "none" &&
          !frame.afterKwEq &&
          opStack.length === frame.opBase &&
          valStack.length === frame.valBase + 1 &&
          valStack[valStack.length - 1]!.isBareIdent
        ) {
          const kwTok = valStack.pop()!
          frame.afterKwEq = true
          frame.kwName = kwTok.identName
          cur = tok.end
          expectOperand = true
          lastAtomWasStrLiteral = false
          continue
        }
        if (frameStack.length === 1) break
        frame.aborted = true
        cur = tok.end
        continue
      }
      if (tok.ch === ":") {
        if (frame.kind === "ternary_cond" || frame.kind === "ternary_else" || frame.kind === "lambda_body") {
          finishExpressionFrame()
          continue
        }
        if (frame.kind === "group" && frame.delim === "{" && frame.compPhase === "none" && !frame.afterColon) {
          reduceOps(frame.opBase, frame.valBase, 0)
          const hasKey = valStack.length > frame.valBase
          const keyVal = hasKey ? popVal(frame.valBase) : ZERO_OTHER
          if (hasKey) {
            if (!keyVal.isPlainStrLiteral) {
              const keyHit = promoteForBranch(arena, keyVal).selfHit
              if (keyHit >= 0) {
                frame.dictKeyHitNode = arenaPair(arena, frame.dictKeyHitNode, keyHit)
              }
              if (keyVal.walrusHitNode >= 0) {
                frame.dictKeyWalrusHitNode = arenaPair(arena, frame.dictKeyWalrusHitNode, keyVal.walrusHitNode)
              }
            }
            const keyIsInt = canBeIntMultiplier(keyVal)
            const keyB = keyIsInt ? numBounds(keyVal) : null
            const keyShifted = shiftDepthUp(keyIsInt, keyB, keyVal.elemIntDepthMask, keyVal.elemBounds)
            const dkMerged = mergeDepthIntInfo(frame.dictKeyIntDepthMask, frame.dictKeyBounds, keyShifted.mask, keyShifted.bounds)
            frame.dictKeyIntDepthMask = dkMerged.mask
            frame.dictKeyBounds = dkMerged.bounds
            const keyUnk = keyVal.hasUnknownOther || isUnknownOtherContainer(keyVal)
            const keyIsList0 = keyVal.kind === "list" || keyVal.mayBeList || keyUnk
            const keyIsSet0 = keyVal.kind === "set" || keyVal.mayBeSet || keyUnk
            frame.dictKeyListDepthMask = (frame.dictKeyListDepthMask | (((keyVal.elemListDepthMask << 1) >>> 0) | (keyIsList0 ? 1 : 0))) >>> 0
            frame.dictKeySetDepthMask = (frame.dictKeySetDepthMask | (((keyVal.elemSetDepthMask << 1) >>> 0) | (keyIsSet0 ? 1 : 0))) >>> 0
          }
          frame.isDict = true
          frame.afterColon = true
          frame.afterDictUnpack = false
          cur = tok.end
          expectOperand = true
          lastAtomWasStrLiteral = false
          continue
        }
        if (frame.kind === "subscript") {
          frame.isSlice = true
          reduceOps(frame.opBase, frame.valBase, 0)
          if (valStack.length > frame.valBase) {
            const idxPart = valStack.pop()!
            if (idxPart.walrusHitNode >= 0) {
              frame.indexHitNode = arenaPair(arena, frame.indexHitNode, idxPart.walrusHitNode)
            }
          }
          cur = tok.end
          expectOperand = true
          lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      if (tok.ch === ",") {
        if (frame.kind === "ternary_cond" || frame.kind === "ternary_else" || frame.kind === "lambda_body") {
          finishExpressionFrame()
          continue
        }
        if (frame.kind === "group" && frame.compPhase === "none") {
          reduceOps(frame.opBase, frame.valBase, 0)
          const hasElem = valStack.length > frame.valBase
          const rawElem = hasElem ? popVal(frame.valBase) : ZERO_OTHER
          const elem = packGroupElem(arena, rawElem)
          if (!frame.isDict && !frame.hasUnpack && (frame.delim === "(" || frame.delim === "[") && hasElem) {
            if (frame.elemCount === 0) {
              frame.firstPairPacked = elem
            } else if (frame.elemCount === 1 && frame.firstPairPacked !== null) {
              frame.secondPairPacked = elem
            } else {
              frame.firstPairPacked = null
              frame.secondPairPacked = null
            }
          } else {
            frame.firstPairPacked = null
            frame.secondPairPacked = null
          }
          if (!frame.isDict || frame.afterColon || frame.afterDictUnpack || frame.elemCount === 0) {
            frame.accVal = frame.elemCount === 0 ? elem : joinBranch(arena, frame.accVal, elem)
            if (
              frame.afterDictUnpack &&
              (rawElem.dictKeyIntDepthMask !== 0 || rawElem.dictKeyListDepthMask !== 0 || rawElem.dictKeySetDepthMask !== 0)
            ) {
              const dkMerged = mergeDepthIntInfo(frame.dictKeyIntDepthMask, frame.dictKeyBounds, rawElem.dictKeyIntDepthMask, rawElem.dictKeyBounds)
              frame.dictKeyIntDepthMask = dkMerged.mask
              frame.dictKeyBounds = dkMerged.bounds
              frame.dictKeyListDepthMask = (frame.dictKeyListDepthMask | rawElem.dictKeyListDepthMask) >>> 0
              frame.dictKeySetDepthMask = (frame.dictKeySetDepthMask | rawElem.dictKeySetDepthMask) >>> 0
            }
          }
          frame.elemCount++
          frame.afterColon = false
          frame.afterDictUnpack = false
          cur = tok.end
          expectOperand = true
          lastAtomWasStrLiteral = false
          continue
        }
        if (frame.kind === "call" && frame.compPhase === "none") {
          reduceOps(frame.opBase, frame.valBase, 0)
          const hasArg = valStack.length > frame.valBase
          const rawArg = hasArg ? popVal(frame.valBase) : ZERO_OTHER
          if (frame.isCtor && hasArg) {
            const isDictUnpack = frame.isDictCtor && frame.afterDictUnpack
            const isSinglePos = !frame.afterKwEq && !isDictUnpack && (frame.elemCount === 0 || frame.hasPosUnpack)
            const packed = packCtorArg(arena, rawArg, frame.isDictCtor, isSinglePos, isDictUnpack)
            frame.accVal = frame.elemCount === 0 ? packed : joinBranch(arena, frame.accVal, packed)
          } else if (
            frame.isStrCtor &&
            hasArg &&
            ((!frame.afterKwEq && frame.elemCount === 0) || (frame.afterKwEq && frame.kwName === "object"))
          ) {
            frame.accVal = clearGroupingProps(arena, rawArg)
          }
          frame.elemCount++
          frame.afterKwEq = false
          frame.afterDictUnpack = false
          frame.kwName = null
          cur = tok.end
          expectOperand = true
          lastAtomWasStrLiteral = false
          continue
        }
        if (frame.kind === "subscript") {
          frame.isSlice = true
          reduceOps(frame.opBase, frame.valBase, 0)
          if (valStack.length > frame.valBase) {
            const idxPart = valStack.pop()!
            if (idxPart.walrusHitNode >= 0) {
              frame.indexHitNode = arenaPair(arena, frame.indexHitNode, idxPart.walrusHitNode)
            }
          }
          cur = tok.end
          expectOperand = true
          lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      if (tok.ch === ")" || tok.ch === "]" || tok.ch === "}") {
        if (frame.kind === "ternary_cond" || frame.kind === "ternary_else" || frame.kind === "lambda_body") {
          finishExpressionFrame()
          continue
        }
        if ((frame.kind === "group" || frame.kind === "call" || frame.kind === "subscript") && matchingDelim(frame, tok.ch)) {
          cur = tok.end
          frameStack.pop()
          const res = closeContainerFrame(frame, true, tok.end)
          valStack.push(res)
          expectOperand = false
          lastAtomWasStrLiteral = false
          continue
        }
        if (frameStack.length === 1) break
        let ancestorIdx = -1
        for (let idx = frameStack.length - 1; idx >= 1; idx--) {
          if (matchingDelim(frameStack[idx]!, tok.ch)) {
            ancestorIdx = idx
            break
          }
        }
        if (ancestorIdx < 0) break
        while (frameStack.length - 1 > ancestorIdx) {
          const top = frameStack[frameStack.length - 1]!
          if (top.kind === "ternary_cond" || top.kind === "ternary_else" || top.kind === "lambda_body") {
            finishExpressionFrame()
          } else if (top.kind === "lambda_params") {
            opStack.length = top.opBase
            valStack.length = top.valBase
            frameStack.pop()
            valStack.push(ZERO_OTHER)
            expectOperand = false
          } else {
            frameStack.pop()
            const res = closeContainerFrame(top, false, tok.start)
            valStack.push(res)
            expectOperand = false
          }
        }
        continue
      }
      break
    }

    if (tok.kind === "STR" && lastAtomWasStrLiteral) {
      if (escapedOnly || prevStrWasEscaped || tok.quoteKind.startsWith("\\") || tok.quoteKind === tripleStrQ) {
        break
      }
      if (frameStack.length === 1 && allowRhsNewlines) {
        const afterAdj = skipInlineWs(text, tok.matchEnd, true, scanLimit)
        if (afterAdj < scanLimit && text[afterAdj] === ":") break
      }
      cur = tok.end
      const a = popVal(frame.valBase)
      valStack.push(evalPlus(arena, text, a, strTokToVal(tok), inLineComment))
      expectOperand = false
      lastAtomWasStrLiteral = true
      prevStrWasEscaped = tok.quoteKind.startsWith("\\")
      continue
    }

    if (tok.kind === "OP") {
      let op: OpEntry["op"] = "mul_other"
      let prec = PREC_MUL
      let rightAssoc = false
      if (tok.op === "**") {
        op = "**"
        prec = PREC_POW
        rightAssoc = true
      } else if (tok.op === "*") {
        op = "*"
        prec = PREC_MUL
      } else if (tok.op === "//") {
        op = "//"
        prec = PREC_MUL
      } else if (tok.op === "%") {
        op = "%"
        prec = PREC_MUL
      } else if (tok.op === "/" || tok.op === "@") {
        op = "mul_other"
        prec = PREC_MUL
      } else if (tok.op === "+") {
        op = "+"
        prec = PREC_ADD
      } else if (tok.op === "-") {
        op = "-"
        prec = PREC_ADD
      } else if (tok.op === "<<") {
        op = "<<"
        prec = PREC_SHIFT
      } else if (tok.op === ">>") {
        op = ">>"
        prec = PREC_SHIFT
      } else if (tok.op === "&") {
        op = "&"
        prec = PREC_BIT_AND
      } else if (tok.op === "^") {
        op = "^"
        prec = PREC_BIT_XOR
      } else if (tok.op === "|") {
        op = "|"
        prec = PREC_BIT_OR
      } else {
        op = "cmp"
        prec = PREC_CMP
      }
      reduceOps(frame.opBase, frame.valBase, rightAssoc ? prec + 1 : prec)
      opStack.push({ op, prec, unary: false })
      cur = tok.end
      expectOperand = true
      lastAtomWasStrLiteral = false
      continue
    }

    if (tok.kind === "KW") {
      if (tok.word === "in") {
        reduceOps(frame.opBase, frame.valBase, PREC_CMP)
        opStack.push({ op: "cmp", prec: PREC_CMP, unary: false })
        cur = tok.end
        expectOperand = true
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.word === "is") {
        let endPos = tok.end
        const nextTok = lexNextRhsToken(text, tok.end, frame.allowNl, scanLimit, escapedOnly, outerQuote, lineStrQ, lineEnd, inLineComment, unclosedMemo)
        if (nextTok.kind === "KW" && nextTok.word === "not") endPos = nextTok.end
        reduceOps(frame.opBase, frame.valBase, PREC_CMP)
        opStack.push({ op: "cmp", prec: PREC_CMP, unary: false })
        cur = endPos
        expectOperand = true
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.word === "not") {
        const nextTok = lexNextRhsToken(text, tok.end, frame.allowNl, scanLimit, escapedOnly, outerQuote, lineStrQ, lineEnd, inLineComment, unclosedMemo)
        if (nextTok.kind === "KW" && nextTok.word === "in") {
          reduceOps(frame.opBase, frame.valBase, PREC_CMP)
          opStack.push({ op: "cmp", prec: PREC_CMP, unary: false })
          cur = nextTok.end
          expectOperand = true
          lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      if (tok.word === "and") {
        reduceOps(frame.opBase, frame.valBase, PREC_AND)
        opStack.push({ op: "and", prec: PREC_AND, unary: false })
        cur = tok.end
        expectOperand = true
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.word === "or") {
        reduceOps(frame.opBase, frame.valBase, PREC_OR)
        opStack.push({ op: "or", prec: PREC_OR, unary: false })
        cur = tok.end
        expectOperand = true
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.word === "if") {
        if (frame.compPhase === "iter" || frame.compPhase === "filter") {
          reduceOps(frame.opBase, frame.valBase, 0)
          const hasV = valStack.length > frame.valBase
          const v = hasV ? popVal(frame.valBase) : ZERO_OTHER
          if (frame.compPhase === "iter") {
            frame.compVal = joinBranch(arena, frame.compVal, v)
          } else if (hasV) {
            const filterHit = promoteForBranch(arena, v).selfHit
            if (filterHit >= 0 || v.walrusHitNode >= 0) {
              const cleaned = clearGroupingProps(arena, frame.compVal)
              frame.compVal = {
                ...cleaned,
                selfHitNode: arenaPair(arena, cleaned.selfHitNode, filterHit),
                walrusHitNode: arenaPair(arena, cleaned.walrusHitNode, v.walrusHitNode),
              }
            }
          }
          frame.compPhase = "filter"
          frame.allowWalrus = false
          cur = tok.end
          expectOperand = true
          lastAtomWasStrLiteral = false
          continue
        }
        if (frame.kind === "ternary_cond") {
          const prev = unclosedMemo.failedTernaryIf.get(frame.afterIfPos) ?? -1
          if (scanLimit > prev) unclosedMemo.failedTernaryIf.set(frame.afterIfPos, scanLimit)
          break
        }
        const failedLim = unclosedMemo.failedTernaryIf.get(tok.end)
        if (failedLim !== undefined && failedLim >= scanLimit) {
          break
        }
        reduceOps(frame.opBase, frame.valBase, PREC_TERNARY + 1)
        const trueVal = popVal(frame.valBase)
        frameStack.push({
          kind: "ternary_cond",
          afterIfPos: tok.end,
          trueVal,
          opBase: opStack.length,
          valBase: valStack.length,
          allowNl: frame.allowNl,
          allowWalrus: false,
          aborted: false,
          compPhase: "none",
        })
        cur = tok.end
        expectOperand = true
        lastAtomWasStrLiteral = false
        continue
      }
      if (tok.word === "else") {
        if (frame.kind === "ternary_cond") {
          reduceOps(frame.opBase, frame.valBase, 0)
          const hasCondVal = valStack.length > frame.valBase
          const condVal = hasCondVal ? popVal(frame.valBase) : ZERO_OTHER
          valStack.length = frame.valBase
          frameStack.pop()
          const condHit = hasCondVal ? promoteForBranch(arena, condVal).selfHit : -1
          const condWalrus = hasCondVal ? condVal.walrusHitNode : -1
          const nextTrueVal =
            condHit >= 0 || condWalrus >= 0
              ? {
                  ...frame.trueVal,
                  selfHitNode: arenaPair(arena, frame.trueVal.selfHitNode, condHit),
                  walrusHitNode: arenaPair(arena, frame.trueVal.walrusHitNode, condWalrus),
                }
              : frame.trueVal
          frameStack.push({
            kind: "ternary_else",
            trueVal: nextTrueVal,
            opBase: opStack.length,
            valBase: valStack.length,
            allowNl: frame.allowNl,
            allowWalrus: false,
            aborted: false,
            compPhase: "none",
          })
          cur = tok.end
          expectOperand = true
          lastAtomWasStrLiteral = false
          continue
        }
        if (frame.kind === "ternary_else" || frame.kind === "lambda_body") {
          finishExpressionFrame()
          continue
        }
        break
      }
      if (tok.word === "for") {
        if (frame.kind === "ternary_cond" || frame.kind === "ternary_else" || frame.kind === "lambda_body") {
          finishExpressionFrame()
          continue
        }
        if (
          (frame.kind === "group" || frame.kind === "call") &&
          (frame.compPhase === "none" || frame.compPhase === "iter" || frame.compPhase === "filter")
        ) {
          reduceOps(frame.opBase, frame.valBase, 0)
          const hasV = valStack.length > frame.valBase
          const v = hasV ? popVal(frame.valBase) : ZERO_OTHER
          if (frame.compPhase === "none") {
            frame.compVal = v
            frame.compElemVal = v
          } else if (frame.compPhase === "iter") {
            frame.compVal = joinBranch(arena, frame.compVal, v)
          } else if (frame.compPhase === "filter" && hasV) {
            const filterHit = promoteForBranch(arena, v).selfHit
            if (filterHit >= 0 || v.walrusHitNode >= 0) {
              const cleaned = clearGroupingProps(arena, frame.compVal)
              frame.compVal = {
                ...cleaned,
                selfHitNode: arenaPair(arena, cleaned.selfHitNode, filterHit),
                walrusHitNode: arenaPair(arena, cleaned.walrusHitNode, v.walrusHitNode),
              }
            }
          }
          frame.compPhase = "target"
          cur = tok.end
          expectOperand = true
          lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      break
    }

    break
  }

  const finalVal = unwindAll()
  return { val: finalVal, unclosedStrResumePos: hitUnclosedStr }
}

function emitArenaNode(
  arena: SpanArena,
  rootId: number,
  text: string,
  emit: (s: number, e: number, replacement: string) => boolean,
): boolean {
  if (rootId < 0 || arena.emitted[rootId] === 1) return false
  const stack: number[] = [rootId]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (id < 0 || arena.emitted[id] === 1) continue
    arena.emitted[id] = 1
    if (arena.kind[id] === 1) {
      const r = arena.right[id]!
      const l = arena.left[id]!
      if (r >= 0) stack.push(r)
      if (l >= 0) stack.push(l)
    } else {
      const s = arena.left[id]!
      const e = arena.right[id]!
      if (s < e && text.slice(s, e) !== "[MASK]") {
        if (emit(s, e, "[MASK]")) return true
      }
    }
  }
  return false
}

function emitTopLevelExprVal(
  arena: SpanArena,
  valIn: ExprVal,
  text: string,
  emit: (s: number, e: number, replacement: string) => boolean,
): boolean {
  const val = cloneExprVal(valIn)
  finalizeSegRunInPlace(arena, val)
  if (val.selfHitNode >= 0) {
    if (emitArenaNode(arena, val.selfHitNode, text, emit)) return true
  }
  if (val.unhitUnits >= 8) {
    if (val.spanNode >= 0) {
      if (emitArenaNode(arena, val.spanNode, text, emit)) return true
    }
    if ((!val.condSafe || val.condUnits >= 8) && val.condSpanNode >= 0) {
      if (emitArenaNode(arena, val.condSpanNode, text, emit)) return true
    }
  }
  return false
}

function findDefParamParenOnLine(
  text: string,
  lineStart: number,
  unclosedMemo: UnclosedMemo,
  scanLimit = text.length,
): number {
  const len = Math.min(scanLimit, text.length)
  let q = skipInlineWs(text, lineStart, false, len)
  if (q >= len) return -1
  if (text.startsWith("async", q)) {
    const nextQ = skipInlineWs(text, q + 5, false, len)
    if (nextQ > q + 5) q = nextQ
  }
  if (!text.startsWith("def", q)) return -1
  const afterDef = skipInlineWs(text, q + 3, false, len)
  if (afterDef === q + 3) return -1
  q = afterDef
  if (q >= len) return -1
  const firstCh = text[q]!
  if ((firstCh >= "0" && firstCh <= "9") || !IDENT_CHAR_RE.test(firstCh)) return -1
  while (q < len && IDENT_CHAR_RE.test(text[q]!)) q++
  q = skipInlineWs(text, q, false, len)
  if (q < len && text[q] === "[") {
    const openBracketPos = q
    const failedOuter = unclosedMemo.unclosedPep695Brackets.get(openBracketPos)
    if (failedOuter !== undefined && failedOuter >= len) return -1
    const bracketStack: number[] = [openBracketPos]
    let expectParamName = true
    let afterParamName = false
    let inTypeExpr = false
    let prevWasOperand = false
    let sawAnyParam = false
    const failPep695 = (): number => {
      for (const bPos of bracketStack) {
        const prev = unclosedMemo.unclosedPep695Brackets.get(bPos) ?? -1
        if (len > prev) unclosedMemo.unclosedPep695Brackets.set(bPos, len)
      }
      return -1
    }
    q++
    while (q < len && bracketStack.length > 0) {
      q = skipInlineWs(text, q, true, len)
      if (q >= len) return failPep695()
      const ch = text[q]!
      if (
        ch === '"' ||
        ch === "'" ||
        ch === "\\" ||
        ((ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") &&
          q + 1 < len)
      ) {
        const sub = detectStringStart(text, q, { escapedAllowed: true, requireWordBoundary: true }, len)
        if (sub) {
          if (bracketStack.length === 1) {
            if (!inTypeExpr || prevWasOperand) return failPep695()
          }
          const memoKey = `${sub.kind}:${sub.isFString ? 1 : 0}:${sub.isRaw ? 1 : 0}`
          if (isMemoizedUnclosed(unclosedMemo, memoKey, sub.contentStart)) return failPep695()
          const res = scanStringEnd(text, sub.contentStart, sub.kind, sub.isRaw, sub.isFString, null, len, false, unclosedMemo)
          if (!res.closed) {
            recordUnclosed(unclosedMemo, res)
            return failPep695()
          }
          prevWasOperand = true
          q = res.matchEnd
          continue
        }
        if (ch === "\\") {
          q += q + 1 < len && text[q + 1] === "\\" ? 2 : 1
          continue
        }
      }
      if (ch === "[" || ch === "(" || ch === "{") {
        if (bracketStack.length === 1 && !inTypeExpr) return failPep695()
        const failedInner = unclosedMemo.unclosedPep695Brackets.get(q)
        if (failedInner !== undefined && failedInner >= len) return failPep695()
        bracketStack.push(q)
        prevWasOperand = false
        q++
        continue
      }
      if (ch === "]" || ch === ")" || ch === "}") {
        const topOpen = bracketStack.pop()!
        const expected = ch === "]" ? "[" : ch === ")" ? "(" : "{"
        if (text[topOpen] !== expected) {
          const prev = unclosedMemo.unclosedPep695Brackets.get(topOpen) ?? -1
          if (len > prev) unclosedMemo.unclosedPep695Brackets.set(topOpen, len)
          return failPep695()
        }
        if (bracketStack.length === 0) {
          if (!sawAnyParam || (inTypeExpr && !prevWasOperand)) return -1
          q++
          break
        }
        prevWasOperand = true
        q++
        continue
      }
      if (bracketStack.length === 1) {
        if (ch === ",") {
          if (expectParamName || (inTypeExpr && !prevWasOperand)) return failPep695()
          expectParamName = true
          afterParamName = false
          inTypeExpr = false
          prevWasOperand = false
          q++
          continue
        }
        if (ch === ":") {
          if (!afterParamName || inTypeExpr) return failPep695()
          afterParamName = false
          inTypeExpr = true
          prevWasOperand = false
          q++
          continue
        }
        if (ch === "=") {
          if (!afterParamName && !(inTypeExpr && prevWasOperand)) return failPep695()
          afterParamName = false
          inTypeExpr = true
          prevWasOperand = false
          q++
          continue
        }
        if (ch === "*") {
          if (expectParamName) {
            q += text[q + 1] === "*" ? 2 : 1
            continue
          }
          if (!inTypeExpr) return failPep695()
          prevWasOperand = false
          q++
          continue
        }
      }
      if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_") {
        const wordStart = q
        const startsWithDigit = ch >= "0" && ch <= "9"
        while (q < len && IDENT_CHAR_RE.test(text[q]!)) q++
        const word = text.slice(wordStart, q)
        if (PEP695_STMT_STOP_KEYWORDS.has(word)) return failPep695()
        if (bracketStack.length === 1) {
          if (expectParamName) {
            if (startsWithDigit || PEP695_EXPR_OP_KEYWORDS.has(word)) return failPep695()
            expectParamName = false
            afterParamName = true
            sawAnyParam = true
            prevWasOperand = true
          } else if (afterParamName) {
            return failPep695()
          } else {
            const precededByDot = wordStart > openBracketPos && text[wordStart - 1] === "."
            if (prevWasOperand && !precededByDot && !PEP695_EXPR_OP_KEYWORDS.has(word)) {
              return failPep695()
            }
            prevWasOperand = !PEP695_EXPR_OP_KEYWORDS.has(word)
          }
        }
        continue
      }
      if (bracketStack.length === 1 && !inTypeExpr) return failPep695()
      prevWasOperand = false
      q++
    }
    if (bracketStack.length !== 0) return failPep695()
    q = skipInlineWs(text, q, false, len)
  }
  return q < len && text[q] === "(" ? q : -1
}

function scanSecretAssignmentsInLayer(
  text: string,
  mapStart: number[] | null,
  mapEnd: number[] | null,
  _depth: number,
  outerQuote: OuterQuote,
  escapedOnly: boolean,
  spans: RedactSpan[],
  earlyStop: boolean,
  outerIsFString = false,
): boolean {
  const keyRe = new RegExp(SECRET_KEY_SOURCE, "gi")
  const unclosedMemo = createUnclosedMemo()
  const spanArena = createSpanArena()
  let m: RegExpExecArray | null

  let lineScanPos = 0
  let lastLineStart = 0
  let checkedLineStart = -1
  const lineStack: LineFrame[] = []
  const outerBrackets: Array<"(" | "[" | "{"> = []
  const outerDblBraceDepths: number[] = []
  const outerNonParen: Array<{ ch: "[" | "{"; idx: number }> = []
  const lambdaHeaderDepths: number[] = []
  const outerDefParenDepths: number[] = []
  const clauseBreakByDepth: number[] = [0]
  let inLineComment = false
  let nextNewlinePos = 0
  const cfPrefixMemo = new Map<number, boolean>()
  const defParamParens = new Set<number>()
  const getEnclosingStrLimit = (frame: LineStrFrame): number => {
    if (frame.enclosingEnd === -2) {
      const encMemoKey = `${frame.quoteKind}:${frame.isFString ? 1 : 0}:${frame.isRaw ? 1 : 0}`
      if (isMemoizedUnclosed(unclosedMemo, encMemoKey, frame.contentStart)) {
        frame.enclosingEnd = -1
      } else {
        const encRes = scanStringEnd(
          text,
          frame.contentStart,
          frame.quoteKind,
          frame.isRaw,
          frame.isFString,
          outerQuote,
          text.length,
          false,
          unclosedMemo,
        )
        if (encRes.closed) {
          frame.enclosingEnd = encRes.contentEnd
        } else {
          recordUnclosed(unclosedMemo, encRes)
          frame.enclosingEnd = -1
        }
      }
    }
    return frame.enclosingEnd >= 0 ? frame.enclosingEnd : text.length
  }
  const clauseStartsWithControlFlow = (clauseStart: number, limitPos: number): boolean => {
    const cached = cfPrefixMemo.get(clauseStart)
    if (cached !== undefined) return cached
    let ws = clauseStart
    while (ws < limitPos && /\s/.test(text[ws]!)) ws++
    const res = CONTROL_FLOW_CLAUSE_HEAD_RE.test(text.slice(ws, Math.min(limitPos, ws + 16)))
    cfPrefixMemo.set(clauseStart, res)
    return res
  }
  const advanceStrBracketOrClause = (top: LineStrFrame, c: string, isDoubleBrace = false): boolean => {
    if (top.strInnerQuote !== null) {
      if (c === top.strInnerQuote) {
        top.strInnerQuote = null
        top.strInnerQuoteStart = -1
        top.strInnerQuoteEnd = -2
      }
      lineScanPos++
      return true
    }
    if (c === '"' || c === "'") {
      top.strInnerQuote = c
      top.strInnerQuoteStart = lineScanPos + 1
      top.strInnerQuoteEnd = -2
      lineScanPos++
      return true
    }
    if (c === "(" || c === "[" || c === "{") {
      if (c !== "(") top.strNonParen.push({ ch: c, idx: top.strBrackets.length })
      if (isDoubleBrace) top.strDblBraceDepths.push(top.strBrackets.length)
      top.strBrackets.push(c)
      if (c === "(" && defParamParens.has(lineScanPos)) {
        top.strDefParenDepths.push(top.strBrackets.length)
      }
      top.strClauseBreakByDepth[top.strBrackets.length] = lineScanPos + 1
      lineScanPos++
      return true
    }
    if (c === ")" || c === "]" || c === "}") {
      const expected = c === ")" ? "(" : c === "]" ? "[" : "{"
      if (top.strBrackets.length > 0 && top.strBrackets[top.strBrackets.length - 1] === expected) {
        top.strBrackets.pop()
      } else if (top.strBrackets.length > 0) {
        const start = Math.max(0, top.strBrackets.length - 16)
        for (let idx = top.strBrackets.length - 1; idx >= start; idx--) {
          if (top.strBrackets[idx] === expected) {
            top.strBrackets.length = idx
            break
          }
        }
      }
      top.strClauseBreakByDepth.length = top.strBrackets.length + 1
      while (top.strDblBraceDepths.length > 0 && top.strDblBraceDepths[top.strDblBraceDepths.length - 1]! >= top.strBrackets.length) {
        top.strDblBraceDepths.pop()
      }
      while (top.strNonParen.length > 0 && top.strNonParen[top.strNonParen.length - 1]!.idx >= top.strBrackets.length) {
        top.strNonParen.pop()
      }
      while (top.strLambdaHeaderDepths.length > 0 && top.strLambdaHeaderDepths[top.strLambdaHeaderDepths.length - 1]! > top.strBrackets.length) {
        top.strLambdaHeaderDepths.pop()
      }
      while (top.strDefParenDepths.length > 0 && top.strDefParenDepths[top.strDefParenDepths.length - 1]! > top.strBrackets.length) {
        top.strDefParenDepths.pop()
      }
      lineScanPos++
      return true
    }
    if (c === ":" && !text.startsWith(":=", lineScanPos)) {
      const depth = top.strBrackets.length
      let keepControlFlowClause = false
      if (top.strLambdaHeaderDepths.length > 0 && top.strLambdaHeaderDepths[top.strLambdaHeaderDepths.length - 1] === depth) {
        top.strLambdaHeaderDepths.pop()
        keepControlFlowClause = clauseStartsWithControlFlow(top.strClauseBreakByDepth[depth]!, lineScanPos)
      }
      if (!keepControlFlowClause) {
        top.strClauseBreakByDepth[depth] = lineScanPos + 1
      }
      lineScanPos++
      return true
    }
    if (c === ";") {
      while (top.strLambdaHeaderDepths.length > 0 && top.strLambdaHeaderDepths[top.strLambdaHeaderDepths.length - 1]! >= top.strBrackets.length) {
        top.strLambdaHeaderDepths.pop()
      }
      while (top.strDefParenDepths.length > 0 && top.strDefParenDepths[top.strDefParenDepths.length - 1]! >= top.strBrackets.length) {
        top.strDefParenDepths.pop()
      }
      top.strClauseBreakByDepth[top.strBrackets.length] = lineScanPos + 1
      lineScanPos++
      return true
    }
    if (
      c === "l" &&
      (lineScanPos === 0 || (!IDENT_CHAR_RE.test(text[lineScanPos - 1]!) && text[lineScanPos - 1] !== ".")) &&
      text.startsWith("lambda", lineScanPos) &&
      (lineScanPos + 6 >= text.length || !IDENT_CHAR_RE.test(text[lineScanPos + 6]!))
    ) {
      top.strLambdaHeaderDepths.push(top.strBrackets.length)
      lineScanPos += 6
      return true
    }
    return false
  }
  const currentLineStr = (): '"' | "'" | null => {
    const top = lineStack[lineStack.length - 1]
    return top && top.kind === "str" && !top.isTriple ? top.quote : null
  }
  const currentTripleStr = (): '"""' | "'''" | null => {
    const top = lineStack[lineStack.length - 1]
    return top && top.kind === "str" && top.isTriple ? (top.quote === '"' ? '"""' : "'''") : null
  }
  const advanceLineState = (target: number) => {
    while (lineScanPos < target) {
      const c = text[lineScanPos]!
      const top = lineStack.length > 0 ? lineStack[lineStack.length - 1]! : null
      if (c === "\n" || c === "\r") {
        lastLineStart = lineScanPos + 1
        inLineComment = false
        if (outerBrackets.length === 0) lambdaHeaderDepths.length = 0
        while (lineStack.length > 0) {
          const cur = lineStack[lineStack.length - 1]!
          if (
            (cur.kind === "str" && !cur.isTriple) ||
            (cur.kind === "expr" && cur.inFormatSpec && cur.braceDepth === 1 && !cur.enclosingTriple)
          ) {
            lineStack.pop()
          } else {
            break
          }
        }
        if (lineStack.length === 0) {
          if (outerDblBraceDepths.length > 0) {
            const cutIdx = outerDblBraceDepths[0]!
            outerBrackets.length = cutIdx
            outerDblBraceDepths.length = 0
            clauseBreakByDepth.length = cutIdx + 1
            while (outerNonParen.length > 0 && outerNonParen[outerNonParen.length - 1]!.idx >= cutIdx) {
              outerNonParen.pop()
            }
            while (lambdaHeaderDepths.length > 0 && lambdaHeaderDepths[lambdaHeaderDepths.length - 1]! > cutIdx) {
              lambdaHeaderDepths.pop()
            }
            while (outerDefParenDepths.length > 0 && outerDefParenDepths[outerDefParenDepths.length - 1]! > cutIdx) {
              outerDefParenDepths.pop()
            }
          }
          clauseBreakByDepth[outerBrackets.length] = lineScanPos + 1
        } else {
          const curTop = lineStack[lineStack.length - 1]!
          if (curTop.kind === "expr") {
            if (curTop.exprBrackets.length === 0) curTop.lambdaHeaderDepths.length = 0
            curTop.exprClauseBreakByDepth[curTop.exprBrackets.length] = lineScanPos + 1
          } else if (curTop.kind === "str") {
            curTop.strInnerQuote = null
            curTop.strInnerQuoteStart = -1
            curTop.strInnerQuoteEnd = -2
            if (curTop.strDblBraceDepths.length > 0) {
              const cutIdx = curTop.strDblBraceDepths[0]!
              curTop.strBrackets.length = cutIdx
              curTop.strDblBraceDepths.length = 0
              curTop.strClauseBreakByDepth.length = cutIdx + 1
              while (curTop.strNonParen.length > 0 && curTop.strNonParen[curTop.strNonParen.length - 1]!.idx >= cutIdx) {
                curTop.strNonParen.pop()
              }
              while (curTop.strLambdaHeaderDepths.length > 0 && curTop.strLambdaHeaderDepths[curTop.strLambdaHeaderDepths.length - 1]! > cutIdx) {
                curTop.strLambdaHeaderDepths.pop()
              }
              while (curTop.strDefParenDepths.length > 0 && curTop.strDefParenDepths[curTop.strDefParenDepths.length - 1]! > cutIdx) {
                curTop.strDefParenDepths.pop()
              }
            }
            if (curTop.strBrackets.length === 0) curTop.strLambdaHeaderDepths.length = 0
            curTop.strClauseBreakByDepth[curTop.strBrackets.length] = lineScanPos + 1
          }
        }
        lineScanPos++
        continue
      }
      if (!inLineComment && c !== " " && c !== "\t") {
        const effectiveLineStart = top?.kind === "str" ? Math.max(top.contentStart, lastLineStart) : lastLineStart
        if (effectiveLineStart > checkedLineStart) {
          checkedLineStart = effectiveLineStart
          if (
            (c === "d" && text.startsWith("def", lineScanPos)) ||
            (c === "a" && text.startsWith("async", lineScanPos))
          ) {
            const defLimit = top?.kind === "str" ? getEnclosingStrLimit(top) : text.length
            const parenPos = findDefParamParenOnLine(text, lineScanPos, unclosedMemo, defLimit)
            if (parenPos >= 0) defParamParens.add(parenPos)
          }
        }
      }
      if (top && top.kind === "str" && top.isEscaped) {
        if (c === "\\") {
          let bs = 0
          while (lineScanPos + bs < text.length && text[lineScanPos + bs] === "\\") bs++
          const after = lineScanPos + bs < text.length ? text[lineScanPos + bs] : undefined
          if (after === top.quote && bs % 4 === 1) {
            if (!top.isTriple) {
              lineStack.pop()
              lineScanPos += bs + 1
              continue
            }
            if (text.startsWith("\\" + top.quote + "\\" + top.quote, lineScanPos + bs + 1)) {
              lineStack.pop()
              inLineComment = false
              lineScanPos += bs + 5
              continue
            }
          }
          if (top.isFString && (after === "{" || after === "}")) {
            lineScanPos += bs
            continue
          }
          if (after === "\n" || after === "\r") {
            if (!top.isTriple && !top.isRaw && bs % 2 === 1) {
              lineScanPos += after === "\r" && text[lineScanPos + bs + 1] === "\n" ? bs + 2 : bs + 1
            } else {
              lineScanPos += bs
            }
            continue
          }
          lineScanPos += after !== undefined ? bs + 1 : bs
          continue
        }
        if (top.isFString && c === "{") {
          if (text[lineScanPos + 1] === "{") {
            lineScanPos++
            advanceStrBracketOrClause(top, "{", true)
            continue
          }
          lineStack.push({ kind: "expr", braceDepth: 1, exprBracketDepth: 0, exprBrackets: [], exprNonParen: [], lambdaHeaderDepths: [], exprDefParenDepths: [], exprClauseBreakByDepth: [lineScanPos + 1], inFormatSpec: false, enclosingTriple: top.isTriple, enclosingEscaped: true, enclosingQ: top.quote })
          lineScanPos++
          continue
        }
        if (top.isFString && c === "}" && text[lineScanPos + 1] === "}") {
          lineScanPos++
          advanceStrBracketOrClause(top, "}")
          continue
        }
        if (advanceStrBracketOrClause(top, c)) continue
        lineScanPos++
        continue
      }
      if (top && top.kind === "str" && top.isTriple) {
        if (c === "\\") {
          const next = text[lineScanPos + 1]
          if (next === "\n" || next === "\r" || lineScanPos + 1 >= text.length) {
            lineScanPos++
          } else if (top.isFString && (next === "{" || next === "}")) {
            lineScanPos++
          } else {
            lineScanPos += 2
          }
          continue
        }
        const quote3 = top.quote === '"' ? '"""' : "'''"
        if (text.startsWith(quote3, lineScanPos)) {
          lineStack.pop()
          inLineComment = false
          lineScanPos += 3
          continue
        }
        if (top.isFString && c === "{") {
          if (text[lineScanPos + 1] === "{") {
            lineScanPos++
            advanceStrBracketOrClause(top, "{", true)
            continue
          }
          lineStack.push({ kind: "expr", braceDepth: 1, exprBracketDepth: 0, exprBrackets: [], exprNonParen: [], lambdaHeaderDepths: [], exprDefParenDepths: [], exprClauseBreakByDepth: [lineScanPos + 1], inFormatSpec: false, enclosingTriple: top.isTriple, enclosingEscaped: false, enclosingQ: top.quote })
          lineScanPos++
          continue
        }
        if (top.isFString && c === "}" && text[lineScanPos + 1] === "}") {
          lineScanPos++
          advanceStrBracketOrClause(top, "}")
          continue
        }
        if (advanceStrBracketOrClause(top, c)) continue
        lineScanPos++
        continue
      }
      if (inLineComment) {
        if (c === ";" || (c === ":" && text[lineScanPos + 1] !== "=")) {
          if (lineStack.length === 0) {
            clauseBreakByDepth[outerBrackets.length] = lineScanPos + 1
          } else if (top && top.kind === "expr") {
            top.exprClauseBreakByDepth[top.exprBrackets.length] = lineScanPos + 1
          }
        }
        lineScanPos++
        continue
      }
      if (top && top.kind === "str") {
        if (c === "\\") {
          const next = text[lineScanPos + 1]
          if (top.isRaw && (next === "\n" || next === "\r")) {
            lineScanPos++
          } else if (top.isFString && (next === "{" || next === "}")) {
            lineScanPos++
          } else if (next === "\r" && text[lineScanPos + 2] === "\n") {
            lineScanPos += 3
          } else if (lineScanPos + 1 < text.length) {
            lineScanPos += 2
          } else {
            lineScanPos++
          }
          continue
        }
        if (top.isFString && c === "{") {
          if (text[lineScanPos + 1] === "{") {
            lineScanPos++
            advanceStrBracketOrClause(top, "{", true)
            continue
          }
          lineStack.push({ kind: "expr", braceDepth: 1, exprBracketDepth: 0, exprBrackets: [], exprNonParen: [], lambdaHeaderDepths: [], exprDefParenDepths: [], exprClauseBreakByDepth: [lineScanPos + 1], inFormatSpec: false, enclosingTriple: false, enclosingEscaped: false, enclosingQ: top.quote })
          lineScanPos++
          continue
        }
        if (top.isFString && c === "}" && text[lineScanPos + 1] === "}") {
          lineScanPos++
          advanceStrBracketOrClause(top, "}")
          continue
        }
        if (c === top.quote) {
          lineStack.pop()
          lineScanPos++
          continue
        }
        if (advanceStrBracketOrClause(top, c)) continue
        lineScanPos++
        continue
      }
      if (top && top.kind === "expr") {
        const inFmtLit = top.inFormatSpec && top.braceDepth === 1
        if (!inFmtLit && c === "#") {
          inLineComment = true
          top.exprClauseBreakByDepth[top.exprBrackets.length] = lineScanPos + 1
          lineScanPos++
          continue
        }
        if (inFmtLit) {
          if (top.enclosingEscaped) {
            if (c === "\\") {
              let bs = 0
              while (lineScanPos + bs < text.length && text[lineScanPos + bs] === "\\") bs++
              const after = lineScanPos + bs < text.length ? text[lineScanPos + bs] : undefined
              if (after === top.enclosingQ && bs % 4 === 1) {
                if (!top.enclosingTriple) {
                  while (lineStack.length > 0) {
                    const popped = lineStack.pop()!
                    if (popped.kind === "str") break
                  }
                  lineScanPos += bs + 1
                  continue
                }
                if (text.startsWith("\\" + top.enclosingQ + "\\" + top.enclosingQ, lineScanPos + bs + 1)) {
                  while (lineStack.length > 0) {
                    const popped = lineStack.pop()!
                    if (popped.kind === "str") break
                  }
                  inLineComment = false
                  lineScanPos += bs + 5
                  continue
                }
              }
              if (after === "{" || after === "}") {
                lineScanPos += bs
                continue
              }
              if (after === "\n" || after === "\r") {
                if (!top.enclosingTriple && bs % 2 === 1) {
                  lineScanPos += after === "\r" && text[lineScanPos + bs + 1] === "\n" ? bs + 2 : bs + 1
                } else {
                  lineScanPos += bs
                }
                continue
              }
              lineScanPos += after !== undefined ? bs + 1 : bs
              continue
            }
          } else {
            if (c === "\\") {
              const next = text[lineScanPos + 1]
              if (next === "\r" && text[lineScanPos + 2] === "\n") {
                lineScanPos += 3
              } else if (next === "{" || next === "}" || lineScanPos + 1 >= text.length) {
                lineScanPos += 1
              } else {
                lineScanPos += 2
              }
              continue
            }
            if (c === top.enclosingQ) {
              const q3 = top.enclosingQ === '"' ? '"""' : "'''"
              if (!top.enclosingTriple) {
                while (lineStack.length > 0) {
                  const popped = lineStack.pop()!
                  if (popped.kind === "str") break
                }
                lineScanPos++
                continue
              }
              if (text.startsWith(q3, lineScanPos)) {
                while (lineStack.length > 0) {
                  const popped = lineStack.pop()!
                  if (popped.kind === "str") break
                }
                lineScanPos += 3
                continue
              }
            }
          }
          if (c === "{") {
            lineStack.push({
              kind: "expr",
              braceDepth: 1,
              exprBracketDepth: 0,
              exprBrackets: [],
              exprNonParen: [],
              lambdaHeaderDepths: [],
              exprDefParenDepths: [],
              exprClauseBreakByDepth: [lineScanPos + 1],
              inFormatSpec: false,
              enclosingTriple: top.enclosingTriple,
              enclosingEscaped: top.enclosingEscaped,
              enclosingQ: top.enclosingQ,
            })
            lineScanPos++
            continue
          }
          if (c === "}") {
            top.braceDepth--
            if (top.braceDepth === 0) {
              lineStack.pop()
            }
            lineScanPos++
            continue
          }
          lineScanPos++
          continue
        }
        if (c === "\\" && (text[lineScanPos + 1] === "\n" || text[lineScanPos + 1] === "\r")) {
          lineScanPos += text[lineScanPos + 1] === "\r" && text[lineScanPos + 2] === "\n" ? 3 : 2
          continue
        }
        if (c === "{") {
          top.braceDepth++
          top.exprNonParen.push({ ch: "{", idx: top.exprBrackets.length })
          top.exprBrackets.push("{")
          top.exprClauseBreakByDepth[top.exprBrackets.length] = lineScanPos + 1
          lineScanPos++
          continue
        }
        if (c === "}") {
          top.braceDepth--
          if (top.braceDepth === 0) {
            lineStack.pop()
          } else {
            if (top.exprBrackets.length > 0 && top.exprBrackets[top.exprBrackets.length - 1] === "{") {
              top.exprBrackets.pop()
            } else if (top.exprBrackets.length > 0) {
              const start = Math.max(0, top.exprBrackets.length - 16)
              for (let idx = top.exprBrackets.length - 1; idx >= start; idx--) {
                if (top.exprBrackets[idx] === "{") {
                  top.exprBrackets.length = idx
                  break
                }
              }
            }
            top.exprClauseBreakByDepth.length = top.exprBrackets.length + 1
            while (top.exprNonParen.length > 0 && top.exprNonParen[top.exprNonParen.length - 1]!.idx >= top.exprBrackets.length) {
              top.exprNonParen.pop()
            }
            while (top.lambdaHeaderDepths.length > 0 && top.lambdaHeaderDepths[top.lambdaHeaderDepths.length - 1]! > top.exprBrackets.length) {
              top.lambdaHeaderDepths.pop()
            }
            while (top.exprDefParenDepths.length > 0 && top.exprDefParenDepths[top.exprDefParenDepths.length - 1]! > top.exprBrackets.length) {
              top.exprDefParenDepths.pop()
            }
          }
          lineScanPos++
          continue
        }
        if (c === "(" || c === "[") {
          top.exprBracketDepth++
          if (c === "[") top.exprNonParen.push({ ch: "[", idx: top.exprBrackets.length })
          top.exprBrackets.push(c)
          if (c === "(" && defParamParens.has(lineScanPos)) {
            top.exprDefParenDepths.push(top.exprBrackets.length)
          }
          top.exprClauseBreakByDepth[top.exprBrackets.length] = lineScanPos + 1
          lineScanPos++
          continue
        }
        if (c === ")" || c === "]") {
          if (top.exprBracketDepth > 0) top.exprBracketDepth--
          const expected = c === ")" ? "(" : "["
          if (top.exprBrackets.length > 0 && top.exprBrackets[top.exprBrackets.length - 1] === expected) {
            top.exprBrackets.pop()
          } else if (top.exprBrackets.length > 0) {
            const start = Math.max(0, top.exprBrackets.length - 16)
            for (let idx = top.exprBrackets.length - 1; idx >= start; idx--) {
              if (top.exprBrackets[idx] === expected) {
                top.exprBrackets.length = idx
                break
              }
            }
          }
          top.exprClauseBreakByDepth.length = top.exprBrackets.length + 1
          while (top.exprNonParen.length > 0 && top.exprNonParen[top.exprNonParen.length - 1]!.idx >= top.exprBrackets.length) {
            top.exprNonParen.pop()
          }
          while (top.lambdaHeaderDepths.length > 0 && top.lambdaHeaderDepths[top.lambdaHeaderDepths.length - 1]! > top.exprBrackets.length) {
            top.lambdaHeaderDepths.pop()
          }
          while (top.exprDefParenDepths.length > 0 && top.exprDefParenDepths[top.exprDefParenDepths.length - 1]! > top.exprBrackets.length) {
            top.exprDefParenDepths.pop()
          }
          lineScanPos++
          continue
        }
        if (c === ":" && top.braceDepth === 1 && top.exprBracketDepth === 0) {
          top.inFormatSpec = true
          lineScanPos++
          continue
        }
        if (c === ":" && !text.startsWith(":=", lineScanPos)) {
          const depth = top.exprBrackets.length
          let keepControlFlowClause = false
          if (top.lambdaHeaderDepths.length > 0 && top.lambdaHeaderDepths[top.lambdaHeaderDepths.length - 1] === depth) {
            top.lambdaHeaderDepths.pop()
            keepControlFlowClause = clauseStartsWithControlFlow(top.exprClauseBreakByDepth[depth]!, lineScanPos)
          }
          if (!keepControlFlowClause) {
            top.exprClauseBreakByDepth[depth] = lineScanPos + 1
          }
          lineScanPos++
          continue
        }
        if (c === ";") {
          while (top.lambdaHeaderDepths.length > 0 && top.lambdaHeaderDepths[top.lambdaHeaderDepths.length - 1]! >= top.exprBrackets.length) {
            top.lambdaHeaderDepths.pop()
          }
          while (top.exprDefParenDepths.length > 0 && top.exprDefParenDepths[top.exprDefParenDepths.length - 1]! >= top.exprBrackets.length) {
            top.exprDefParenDepths.pop()
          }
          top.exprClauseBreakByDepth[top.exprBrackets.length] = lineScanPos + 1
          lineScanPos++
          continue
        }
        if (
          c === "'" ||
          c === '"' ||
          c === "\\" ||
          ((c === "f" || c === "F" || c === "r" || c === "R" || c === "b" || c === "B" || c === "u" || c === "U") && lineScanPos + 1 < text.length)
        ) {
          const sub = detectStringStart(text, lineScanPos, { escapedAllowed: true, requireWordBoundary: true }, text.length)
          if (sub) {
            lineStack.push({
              kind: "str",
              quote: sub.kind.includes('"') ? '"' : "'",
              quoteKind: sub.kind,
              isTriple: sub.kind.length === 3 || sub.kind.length === 6,
              isRaw: sub.isRaw,
              isFString: sub.isFString,
              isEscaped: sub.kind.startsWith("\\"),
              contentStart: sub.contentStart,
              enclosingEnd: -2,
              strBrackets: [],
              strDblBraceDepths: [],
              strNonParen: [],
              strLambdaHeaderDepths: [],
              strDefParenDepths: [],
              strClauseBreakByDepth: [sub.contentStart],
              strInnerQuote: null,
              strInnerQuoteStart: -1,
              strInnerQuoteEnd: -2,
            })
            lineScanPos = sub.contentStart
            continue
          }
          if (c === "\\") {
            lineScanPos += lineScanPos + 1 < text.length && text[lineScanPos + 1] === "\\" ? 2 : 1
            continue
          }
        }
        if (
          c === "l" &&
          (lineScanPos === 0 || (!IDENT_CHAR_RE.test(text[lineScanPos - 1]!) && text[lineScanPos - 1] !== ".")) &&
          text.startsWith("lambda", lineScanPos) &&
          (lineScanPos + 6 >= text.length || !IDENT_CHAR_RE.test(text[lineScanPos + 6]!))
        ) {
          top.lambdaHeaderDepths.push(top.exprBrackets.length)
          lineScanPos += 6
          continue
        }
        lineScanPos++
        continue
      }
      if (c === "#") {
        inLineComment = true
        clauseBreakByDepth[outerBrackets.length] = lineScanPos + 1
        lineScanPos++
        continue
      }
      if (
        c === "'" ||
        c === '"' ||
        c === "\\" ||
        ((c === "f" || c === "F" || c === "r" || c === "R" || c === "b" || c === "B" || c === "u" || c === "U") && lineScanPos + 1 < text.length)
      ) {
        const sub = detectStringStart(text, lineScanPos, { escapedAllowed: true, requireWordBoundary: true }, text.length)
        if (sub) {
          lineStack.push({
            kind: "str",
            quote: sub.kind.includes('"') ? '"' : "'",
            quoteKind: sub.kind,
            isTriple: sub.kind.length === 3 || sub.kind.length === 6,
            isRaw: sub.isRaw,
            isFString: sub.isFString,
            isEscaped: sub.kind.startsWith("\\"),
            contentStart: sub.contentStart,
            enclosingEnd: -2,
            strBrackets: [],
            strDblBraceDepths: [],
            strNonParen: [],
            strLambdaHeaderDepths: [],
            strDefParenDepths: [],
            strClauseBreakByDepth: [sub.contentStart],
            strInnerQuote: null,
            strInnerQuoteStart: -1,
            strInnerQuoteEnd: -2,
          })
          lineScanPos = sub.contentStart
          continue
        }
        if (c === "\\") {
          const next = text[lineScanPos + 1]
          if (next === "\\") {
            lineScanPos += 2
          } else if (next === "\n" || next === "\r") {
            lineScanPos += next === "\r" && text[lineScanPos + 2] === "\n" ? 3 : 2
          } else {
            lineScanPos += 1
          }
          continue
        }
      }
      if (c === "(" || c === "[" || c === "{") {
        const isDblOpen = outerIsFString && c === "{" && text[lineScanPos + 1] === "{"
        if (c !== "(") outerNonParen.push({ ch: c, idx: outerBrackets.length })
        if (isDblOpen) outerDblBraceDepths.push(outerBrackets.length)
        outerBrackets.push(c)
        if (c === "(" && defParamParens.has(lineScanPos)) {
          outerDefParenDepths.push(outerBrackets.length)
        }
        clauseBreakByDepth[outerBrackets.length] = lineScanPos + 1
        lineScanPos += isDblOpen ? 2 : 1
        continue
      }
      if (c === ")" || c === "]" || c === "}") {
        const isDblClose =
          outerIsFString &&
          c === "}" &&
          text[lineScanPos + 1] === "}" &&
          outerDblBraceDepths.length > 0 &&
          outerDblBraceDepths[outerDblBraceDepths.length - 1] === outerBrackets.length - 1
        const expected = c === ")" ? "(" : c === "]" ? "[" : "{"
        if (outerBrackets.length > 0 && outerBrackets[outerBrackets.length - 1] === expected) {
          outerBrackets.pop()
        } else if (outerBrackets.length > 0) {
          const start = Math.max(0, outerBrackets.length - 16)
          for (let idx = outerBrackets.length - 1; idx >= start; idx--) {
            if (outerBrackets[idx] === expected) {
              outerBrackets.length = idx
              break
            }
          }
        }
        clauseBreakByDepth.length = outerBrackets.length + 1
        while (outerDblBraceDepths.length > 0 && outerDblBraceDepths[outerDblBraceDepths.length - 1]! >= outerBrackets.length) {
          outerDblBraceDepths.pop()
        }
        while (outerNonParen.length > 0 && outerNonParen[outerNonParen.length - 1]!.idx >= outerBrackets.length) {
          outerNonParen.pop()
        }
        while (lambdaHeaderDepths.length > 0 && lambdaHeaderDepths[lambdaHeaderDepths.length - 1]! > outerBrackets.length) {
          lambdaHeaderDepths.pop()
        }
        while (outerDefParenDepths.length > 0 && outerDefParenDepths[outerDefParenDepths.length - 1]! > outerBrackets.length) {
          outerDefParenDepths.pop()
        }
        lineScanPos += isDblClose ? 2 : 1
        continue
      }
      if (c === ":" && text[lineScanPos + 1] !== "=") {
        const depth = outerBrackets.length
        let keepControlFlowClause = false
        if (lambdaHeaderDepths.length > 0 && lambdaHeaderDepths[lambdaHeaderDepths.length - 1] === depth) {
          lambdaHeaderDepths.pop()
          keepControlFlowClause = clauseStartsWithControlFlow(clauseBreakByDepth[depth]!, lineScanPos)
        }
        if (!keepControlFlowClause) {
          clauseBreakByDepth[depth] = lineScanPos + 1
        }
        lineScanPos++
        continue
      }
      if (c === ";") {
        while (lambdaHeaderDepths.length > 0 && lambdaHeaderDepths[lambdaHeaderDepths.length - 1]! >= outerBrackets.length) {
          lambdaHeaderDepths.pop()
        }
        while (outerDefParenDepths.length > 0 && outerDefParenDepths[outerDefParenDepths.length - 1]! >= outerBrackets.length) {
          outerDefParenDepths.pop()
        }
        clauseBreakByDepth[outerBrackets.length] = lineScanPos + 1
        lineScanPos++
        continue
      }
      if (
        c === "l" &&
        (lineScanPos === 0 || (!IDENT_CHAR_RE.test(text[lineScanPos - 1]!) && text[lineScanPos - 1] !== ".")) &&
        text.startsWith("lambda", lineScanPos) &&
        (lineScanPos + 6 >= text.length || !IDENT_CHAR_RE.test(text[lineScanPos + 6]!))
      ) {
        lambdaHeaderDepths.push(outerBrackets.length)
        lineScanPos += 6
        continue
      }
      lineScanPos++
    }
  }
  const isInsideBracketAtKey = (keyStart: number, isQuotedKey: boolean): boolean => {
    if (lineStack.length === 0) return outerBrackets.length > 0
    const top = lineStack[lineStack.length - 1]!
    if (top.kind === "expr") {
      return !top.inFormatSpec && (top.exprBracketDepth > 0 || top.braceDepth > 1)
    }
    if (!isQuotedKey || keyStart < top.contentStart || keyStart - top.contentStart > 64) return false
    const keyPrefix = text.slice(top.contentStart, keyStart)
    if (!/^[A-Za-z0-9_.-]*$/.test(keyPrefix)) return false
    if (lineStack.length === 1) return outerBrackets.length > 0
    const parent = lineStack[lineStack.length - 2]!
    return parent.kind === "expr" && !parent.inFormatSpec && (parent.exprBracketDepth > 0 || parent.braceDepth > 1)
  }
  const getLineEnd = (from: number): number => {
    if (nextNewlinePos <= from) {
      nextNewlinePos = from
      while (nextNewlinePos < text.length && text[nextNewlinePos] !== "\n" && text[nextNewlinePos] !== "\r") nextNewlinePos++
    }
    return nextNewlinePos
  }

  const emit = (s: number, e: number, replacement: string): boolean => {
    if (s >= e) return false
    const start = mapStart ? mapStart[s]! : s
    const end = mapEnd ? mapEnd[e - 1]! : e
    spans.push({ start, end, replacement })
    return earlyStop
  }

  while ((m = keyRe.exec(text)) !== null) {
    const keyStart = m.index
    const keyEnd = keyRe.lastIndex
    const keyText = m[0]!
    advanceLineState(keyStart)
    const lineEnd = getLineEnd(keyStart)
    let scanLimit = inLineComment ? lineEnd : text.length
    const isQuotedKey = keyText.endsWith('"') || keyText.endsWith("'")
    const inBracket = isInsideBracketAtKey(keyStart, isQuotedKey)
    const topFrame = lineStack.length > 0 ? lineStack[lineStack.length - 1]! : null
    const keyClosedTopFrame =
      topFrame?.kind === "str" &&
      isQuotedKey &&
      keyStart >= topFrame.contentStart &&
      keyStart - topFrame.contentStart <= 64 &&
      /^[A-Za-z0-9_.-]*$/.test(text.slice(topFrame.contentStart, keyStart)) &&
      (topFrame.isTriple
        ? keyText.endsWith(topFrame.isEscaped ? ("\\" + topFrame.quote).repeat(3) : topFrame.quote.repeat(3))
        : topFrame.isEscaped
          ? keyText.endsWith("\\" + topFrame.quote)
          : keyText.endsWith(topFrame.quote) && (keyText.length < 2 || keyText[keyText.length - 2] !== "\\"))
    const enclosingStrFrame =
      topFrame?.kind === "str"
        ? keyClosedTopFrame
          ? lineStack.length >= 2 && lineStack[lineStack.length - 2]!.kind === "str"
            ? (lineStack[lineStack.length - 2] as LineStrFrame)
            : null
          : topFrame
        : null
    let encLimit = -1
    if (enclosingStrFrame) {
      if (enclosingStrFrame.enclosingEnd === -2) {
        const encMemoKey = `${enclosingStrFrame.quoteKind}:${enclosingStrFrame.isFString ? 1 : 0}:${enclosingStrFrame.isRaw ? 1 : 0}`
        if (isMemoizedUnclosed(unclosedMemo, encMemoKey, enclosingStrFrame.contentStart)) {
          enclosingStrFrame.enclosingEnd = -1
        } else {
          const encRes = scanStringEnd(
            text,
            enclosingStrFrame.contentStart,
            enclosingStrFrame.quoteKind,
            enclosingStrFrame.isRaw,
            enclosingStrFrame.isFString,
            outerQuote,
            text.length,
            false,
            unclosedMemo,
          )
          if (encRes.closed) {
            enclosingStrFrame.enclosingEnd = encRes.contentEnd
          } else {
            recordUnclosed(unclosedMemo, encRes)
            enclosingStrFrame.enclosingEnd = -1
          }
        }
      }
      if (enclosingStrFrame.enclosingEnd >= keyEnd) {
        encLimit = enclosingStrFrame.enclosingEnd
      }
      if (enclosingStrFrame === topFrame && enclosingStrFrame.strInnerQuote !== null) {
        const keyClosedInnerQuote =
          isQuotedKey &&
          enclosingStrFrame.strInnerQuoteStart >= 0 &&
          keyStart >= enclosingStrFrame.strInnerQuoteStart &&
          keyStart - enclosingStrFrame.strInnerQuoteStart <= 64 &&
          /^[A-Za-z0-9_.-]*$/.test(text.slice(enclosingStrFrame.strInnerQuoteStart, keyStart)) &&
          keyText.endsWith(enclosingStrFrame.strInnerQuote) &&
          (keyText.length < 2 || keyText[keyText.length - 2] !== "\\")
        if (!keyClosedInnerQuote) {
          if (enclosingStrFrame.strInnerQuoteEnd === -2) {
            let qScan = keyStart
            const qLim = encLimit >= keyEnd ? Math.min(encLimit, lineEnd) : lineEnd
            let foundClose = false
            while (qScan < qLim) {
              const qCh = text[qScan]!
              if (qCh === "\\") {
                qScan += 2
                continue
              }
              if (qCh === enclosingStrFrame.strInnerQuote) {
                foundClose = true
                break
              }
              qScan++
            }
            enclosingStrFrame.strInnerQuoteEnd = foundClose ? qScan : -1
          }
          if (enclosingStrFrame.strInnerQuoteEnd >= keyEnd) {
            encLimit = encLimit >= 0 ? Math.min(encLimit, enclosingStrFrame.strInnerQuoteEnd) : enclosingStrFrame.strInnerQuoteEnd
          }
        }
      }
      if (encLimit >= keyEnd) {
        scanLimit = Math.min(scanLimit, encLimit)
      }
    }
    const activeExprFrame =
      topFrame && topFrame.kind === "expr" && !topFrame.inFormatSpec
        ? topFrame
        : lineStack.length >= 2 && topFrame?.kind === "str" && isQuotedKey && inBracket
          ? (() => {
              const parent = lineStack[lineStack.length - 2]!
              return parent.kind === "expr" && !parent.inFormatSpec ? parent : null
            })()
          : null
    const innerBracket =
      lineStack.length === 0
        ? outerNonParen[outerNonParen.length - 1]?.ch
        : activeExprFrame
          ? activeExprFrame.exprNonParen[activeExprFrame.exprNonParen.length - 1]?.ch
          : undefined
    const directBracket =
      lineStack.length === 0
        ? outerBrackets[outerBrackets.length - 1]
        : activeExprFrame
          ? activeExprFrame.exprBrackets[activeExprFrame.exprBrackets.length - 1]
          : undefined
    const insideBrace = innerBracket === "{"
    const strInBracket = topFrame?.kind === "str" && topFrame.strBrackets.length > 0
    const strInnerBracket = topFrame?.kind === "str" ? topFrame.strNonParen[topFrame.strNonParen.length - 1]?.ch : undefined
    const strDirectBracket = topFrame?.kind === "str" ? topFrame.strBrackets[topFrame.strBrackets.length - 1] : undefined
    const strInsideBrace = strInnerBracket === "{"
    const isDirectDefParen =
      lineStack.length === 0
        ? outerDefParenDepths.length > 0 && outerDefParenDepths[outerDefParenDepths.length - 1] === outerBrackets.length
        : activeExprFrame && topFrame?.kind === "expr"
          ? activeExprFrame.exprDefParenDepths.length > 0 &&
            activeExprFrame.exprDefParenDepths[activeExprFrame.exprDefParenDepths.length - 1] ===
              activeExprFrame.exprBrackets.length
          : topFrame?.kind === "str"
            ? topFrame.strDefParenDepths.length > 0 &&
              topFrame.strDefParenDepths[topFrame.strDefParenDepths.length - 1] === topFrame.strBrackets.length
            : false
    const lambdaOverride =
      lineStack.length === 0
        ? lambdaHeaderDepths.length > 0 &&
          (!insideBrace || lambdaHeaderDepths[lambdaHeaderDepths.length - 1] === outerBrackets.length)
        : activeExprFrame && topFrame?.kind === "expr"
          ? activeExprFrame.lambdaHeaderDepths.length > 0 &&
            (!insideBrace ||
              activeExprFrame.lambdaHeaderDepths[activeExprFrame.lambdaHeaderDepths.length - 1] ===
                activeExprFrame.exprBrackets.length)
          : topFrame?.kind === "str"
            ? topFrame.strLambdaHeaderDepths.length > 0 &&
              (!strInsideBrace ||
                topFrame.strLambdaHeaderDepths[topFrame.strLambdaHeaderDepths.length - 1] === topFrame.strBrackets.length)
            : undefined
    const getClauseStart = (targetDepth?: number): number => {
      if (lineStack.length === 0) {
        const d = Math.min(Math.max(0, targetDepth ?? outerBrackets.length), clauseBreakByDepth.length - 1)
        return clauseBreakByDepth[d]!
      }
      if (topFrame?.kind === "expr" && !topFrame.inFormatSpec) {
        const d = Math.min(Math.max(0, targetDepth ?? topFrame.exprBrackets.length), topFrame.exprClauseBreakByDepth.length - 1)
        return topFrame.exprClauseBreakByDepth[d]!
      }
      if (topFrame?.kind === "str") {
        const d = Math.min(Math.max(0, targetDepth ?? topFrame.strBrackets.length), topFrame.strClauseBreakByDepth.length - 1)
        return topFrame.strClauseBreakByDepth[d]!
      }
      return getClauseBreakBeforeKey(text, keyStart)
    }
    let sepPos = skipInlineWs(text, keyEnd, false, scanLimit)
    let subscriptClosedOuter = false
    let precomputedEqPos = -2
    let clauseTargetDepth: number | undefined
    if (sepPos < scanLimit && !inLineComment && lineStack.length <= 1) {
      if (isQuotedKey && outerBrackets.length > 0) {
        let pIdx = sepPos
        let obIdx = outerBrackets.length - 1
        while (obIdx >= 0 && outerBrackets[obIdx] === "(") {
          const closeP = skipInlineWs(text, pIdx, true, scanLimit)
          if (closeP >= scanLimit || text[closeP] !== ")") break
          pIdx = closeP + 1
          obIdx--
        }
        if (obIdx < outerBrackets.length - 1 && obIdx >= 0 && outerBrackets[obIdx] === "{") {
          const afterParens = skipInlineWs(text, pIdx, true, scanLimit)
          if (afterParens < scanLimit && text[afterParens] === ":" && !text.startsWith(":=", afterParens)) {
            sepPos = afterParens
            clauseTargetDepth = obIdx + 1
          }
        } else if (obIdx >= 0 && outerBrackets[obIdx] === "[") {
          const closeSq = skipInlineWs(text, pIdx, true, scanLimit)
          if (closeSq < scanLimit && text[closeSq] === "]") {
            let outerOb = obIdx - 1
            let outerP = closeSq + 1
            while (outerOb >= 0 && outerBrackets[outerOb] === "(") {
              const closeOuterP = skipInlineWs(text, outerP, true, scanLimit)
              if (closeOuterP >= scanLimit || text[closeOuterP] !== ")") break
              outerP = closeOuterP + 1
              outerOb--
            }
            const afterBracket = skipInlineWs(text, outerP, outerOb >= 0, scanLimit)
            if (afterBracket < scanLimit && text[afterBracket] === "=" && (afterBracket + 1 >= scanLimit || text[afterBracket + 1] !== "=")) {
              sepPos = afterBracket
              if (outerOb < 0) subscriptClosedOuter = true
            } else if (afterBracket < scanLimit && text[afterBracket] === ":" && !text.startsWith(":=", afterBracket)) {
              const eqPos = findTypeAnnotationEquals(text, afterBracket, keyStart, keyText, scanLimit, outerOb >= 0, unclosedMemo, true, lambdaOverride, () => getClauseStart(outerOb + 1))
              if (eqPos >= 0) {
                sepPos = afterBracket
                precomputedEqPos = eqPos
                clauseTargetDepth = outerOb + 1
                if (outerOb < 0) subscriptClosedOuter = true
              }
            }
          }
        }
      } else if (!isQuotedKey && keyText.endsWith("]") && outerBrackets.length > 0 && outerBrackets[outerBrackets.length - 1] === "[") {
        let outerOb = outerBrackets.length - 2
        let outerP = sepPos
        while (outerOb >= 0 && outerBrackets[outerOb] === "(") {
          const closeOuterP = skipInlineWs(text, outerP, true, scanLimit)
          if (closeOuterP >= scanLimit || text[closeOuterP] !== ")") break
          outerP = closeOuterP + 1
          outerOb--
        }
        const afterBracket = skipInlineWs(text, outerP, outerOb >= 0, scanLimit)
        if (afterBracket < scanLimit && text[afterBracket] === "=" && (afterBracket + 1 >= scanLimit || text[afterBracket + 1] !== "=")) {
          sepPos = afterBracket
          if (outerOb < 0) subscriptClosedOuter = true
        } else if (afterBracket < scanLimit && text[afterBracket] === ":" && !text.startsWith(":=", afterBracket)) {
          const eqPos = findTypeAnnotationEquals(text, afterBracket, keyStart, keyText, scanLimit, outerOb >= 0, unclosedMemo, true, lambdaOverride, () => getClauseStart(outerOb + 1))
          if (eqPos >= 0) {
            sepPos = afterBracket
            precomputedEqPos = eqPos
            clauseTargetDepth = outerOb + 1
            if (outerOb < 0) subscriptClosedOuter = true
          } else {
            precomputedEqPos = -1
            clauseTargetDepth = outerOb + 1
          }
        }
      } else if (!isQuotedKey && lineStack.length === 0 && outerBrackets.length > 0 && outerBrackets[outerBrackets.length - 1] === "(") {
        let pIdx = sepPos
        let obIdx = outerBrackets.length - 1
        while (obIdx >= 0 && outerBrackets[obIdx] === "(") {
          const closeP = skipInlineWs(text, pIdx, true, scanLimit)
          if (closeP >= scanLimit || text[closeP] !== ")") break
          pIdx = closeP + 1
          obIdx--
        }
        if (obIdx < outerBrackets.length - 1) {
          const afterParens = skipInlineWs(text, pIdx, obIdx >= 0, scanLimit)
          if (afterParens < scanLimit && text[afterParens] === "=" && (afterParens + 1 >= scanLimit || text[afterParens + 1] !== "=")) {
            sepPos = afterParens
            if (obIdx < 0) subscriptClosedOuter = true
          } else if (afterParens < scanLimit && text[afterParens] === ":" && !text.startsWith(":=", afterParens)) {
            if (obIdx >= 0 && outerBrackets[obIdx] === "{") {
              sepPos = afterParens
              clauseTargetDepth = obIdx + 1
            } else if (obIdx < 0 || outerBrackets[obIdx] !== "[") {
              const eqPos = findTypeAnnotationEquals(text, afterParens, keyStart, keyText, scanLimit, obIdx >= 0, unclosedMemo, false, lambdaOverride, () => getClauseStart(obIdx + 1))
              if (eqPos >= 0) {
                sepPos = afterParens
                precomputedEqPos = eqPos
                clauseTargetDepth = obIdx + 1
                if (obIdx < 0) subscriptClosedOuter = true
              }
            }
          }
        }
      }
    } else if (
      sepPos < scanLimit &&
      !inLineComment &&
      inBracket &&
      lineStack.length >= 2 &&
      (isQuotedKey || !keyText.endsWith("]"))
    ) {
      const exprFrame = isQuotedKey ? lineStack[lineStack.length - 2]! : lineStack[lineStack.length - 1]!
      if (exprFrame.kind === "expr" && !exprFrame.inFormatSpec && exprFrame.exprBrackets.length > 0) {
        let pIdx = sepPos
        let ebIdx = exprFrame.exprBrackets.length - 1
        while (ebIdx >= 0 && exprFrame.exprBrackets[ebIdx] === "(") {
          const closeP = skipInlineWs(text, pIdx, true, scanLimit)
          if (closeP >= scanLimit || text[closeP] !== ")") break
          pIdx = closeP + 1
          ebIdx--
        }
        if (ebIdx < exprFrame.exprBrackets.length - 1 && ebIdx >= 0 && exprFrame.exprBrackets[ebIdx] === "{") {
          const afterParens = skipInlineWs(text, pIdx, true, scanLimit)
          if (afterParens < scanLimit && text[afterParens] === ":" && !text.startsWith(":=", afterParens)) {
            sepPos = afterParens
            if (exprFrame === topFrame) clauseTargetDepth = ebIdx + 1
          }
        }
      }
    }
    if (sepPos < scanLimit && !inLineComment) {
      const sepCh = text[sepPos]!
      if (sepCh === "\n" || sepCh === "\r" || sepCh === "#") {
        const nlSepPos = skipInlineWs(text, sepPos, true, scanLimit)
        if (nlSepPos < scanLimit) {
          if (
            text.startsWith(":=", nlSepPos) ||
            (isQuotedKey && text[nlSepPos] === ":") ||
            (inBracket && !isQuotedKey && text[nlSepPos] === "=" && (nlSepPos + 1 >= scanLimit || text[nlSepPos + 1] !== "="))
          ) {
            sepPos = nlSepPos
          } else if (inBracket && !isQuotedKey && text[nlSepPos] === ":" && !text.startsWith(":=", nlSepPos)) {
            const eqPos = findTypeAnnotationEquals(text, nlSepPos, keyStart, keyText, scanLimit, inBracket, unclosedMemo, false, lambdaOverride, () => getClauseStart(clauseTargetDepth))
            if (eqPos >= 0) {
              sepPos = nlSepPos
              precomputedEqPos = eqPos
            }
          }
        }
      }
    }
    if (sepPos >= scanLimit) continue

    let rhsStart = -1
    let allowRhsNewlines = false
    const isDirectAssignEq = text[sepPos] === "=" && (sepPos + 1 >= scanLimit || text[sepPos + 1] !== "=")
    if (sepPos + 2 <= scanLimit && text.startsWith(":=", sepPos)) {
      rhsStart = sepPos + 2
      allowRhsNewlines = !inLineComment
    } else if (isDirectAssignEq) {
      rhsStart = sepPos + 1
      allowRhsNewlines = inBracket && !subscriptClosedOuter && !inLineComment
    } else if (text[sepPos] === ":") {
      let cachedClauseStart: number | undefined
      const getLazyClauseStart = (): number => (cachedClauseStart ??= getClauseStart(clauseTargetDepth))
      const eqPos =
        precomputedEqPos >= -1
          ? precomputedEqPos
          : findTypeAnnotationEquals(text, sepPos, keyStart, keyText, scanLimit, inBracket, unclosedMemo, false, lambdaOverride, getLazyClauseStart)
      if (eqPos < 0 && keyText.endsWith("]")) continue
      const effectiveInsideBrace = insideBrace || strInsideBrace
      const effectiveDirectBracket = directBracket ?? strDirectBracket
      if (eqPos < 0 && !isQuotedKey && !inLineComment && !effectiveInsideBrace && (effectiveDirectBracket === "[" || (effectiveDirectBracket === "(" && isDirectDefParen))) continue
      const suppressControlFlow = inBracket || insideBrace || strInBracket || strInsideBrace
      if (
        eqPos < 0 &&
        !isQuotedKey &&
        (lambdaOverride === true || !suppressControlFlow || lambdaOverride === undefined) &&
        isControlFlowOrLambdaClause(text, getLazyClauseStart(), keyStart, suppressControlFlow, lambdaOverride, unclosedMemo, scanLimit)
      ) {
        continue
      }
      rhsStart = eqPos >= 0 ? eqPos + 1 : sepPos + 1
      allowRhsNewlines = (eqPos < 0 ? isQuotedKey || insideBrace : inBracket && !subscriptClosedOuter) && !inLineComment
    } else {
      continue
    }

    const baseScanLimit = inLineComment ? lineEnd : text.length
    let pos = skipInlineWs(text, rhsStart, allowRhsNewlines, baseScanLimit)
    pos = skipChainedAssignEqTargets(text, pos, allowRhsNewlines, baseScanLimit, unclosedMemo, isDirectAssignEq)
    pos = skipInlineWs(text, pos, allowRhsNewlines, baseScanLimit)
    if (encLimit > pos) {
      scanLimit = Math.min(baseScanLimit, encLimit)
    } else {
      scanLimit = baseScanLimit
    }

    const rhsRes = evalSecretRhsExpression(
      text,
      pos,
      scanLimit,
      allowRhsNewlines,
      inLineComment,
      escapedOnly,
      outerQuote,
      currentLineStr(),
      currentTripleStr(),
      lineEnd,
      unclosedMemo,
      spanArena,
    )
    if (emitTopLevelExprVal(spanArena, rhsRes.val, text, emit)) return true
    if (rhsRes.unclosedStrResumePos >= 0) {
      keyRe.lastIndex = rhsRes.unclosedStrResumePos
    } else if (pos > keyRe.lastIndex) {
      keyRe.lastIndex = pos
    }
  }
  return false
}

function scanLayer(
  text: string,
  mapStart: number[] | null,
  mapEnd: number[] | null,
  depth: number,
  outerQuote: OuterQuote,
  spans: RedactSpan[],
  earlyStop: boolean,
  outerIsFString = false,
): boolean {
  if (scanSecretAssignmentsInLayer(text, mapStart, mapEnd, depth, outerQuote, false, spans, earlyStop, outerIsFString)) {
    return true
  }
  if (depth + 1 >= MAX_SCAN_DEPTH) return false

  const unclosedOuter = createUnclosedMemo()
  let i = 0
  let inComment = false
  let atLineStart = true
  let commentEnd = text.length
  while (i < text.length) {
    const ch = text[i]!
    if (ch === "\n" || ch === "\r") { inComment = false; atLineStart = true; i++; continue }
    if (!inComment && ch === "#") {
      if (depth === 0 || atLineStart) {
        while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++
        continue
      }
      inComment = true
      commentEnd = i
      while (commentEnd < text.length && text[commentEnd] !== "\n" && text[commentEnd] !== "\r") commentEnd++
      i++
      continue
    }
    if (ch !== " " && ch !== "\t") atLineStart = false
    const layerLimit = inComment ? commentEnd : text.length

    const start = detectStringStart(text, i, { escapedAllowed: false, requireWordBoundary: true }, layerLimit)
    if (!start) { i++; continue }
    const isTriple = start.kind.length === 3
    if (inComment && isTriple) { i = start.contentStart; continue }

    const memoKey = `${start.kind}:${start.isFString ? 1 : 0}:${start.isRaw ? 1 : 0}`
    if (isMemoizedUnclosed(unclosedOuter, memoKey, start.contentStart)) {
      i = start.contentStart
      continue
    }

    const res = scanStringEnd(text, start.contentStart, start.kind, start.isRaw, start.isFString, outerQuote, layerLimit, false, unclosedOuter)
    if (!res.closed) {
      recordUnclosed(unclosedOuter, res)
      i = start.contentStart
      continue
    }

    const rawBody = text.slice(start.contentStart, res.contentEnd)
    const bodyOuterQuote: OuterQuote = start.kind.includes('"') ? '"' : "'"

    if (SECRET_KEY_HINT_RE.test(rawBody)) {
      const subStart = mapStart ? mapStart.slice(start.contentStart, res.contentEnd) : Array.from({ length: rawBody.length }, (_, k) => start.contentStart + k)
      const subEnd = mapEnd ? mapEnd.slice(start.contentStart, res.contentEnd) : Array.from({ length: rawBody.length }, (_, k) => start.contentStart + k + 1)
      if (scanSecretAssignmentsInLayer(rawBody, subStart, subEnd, depth + 1, bodyOuterQuote, true, spans, earlyStop, start.isFString)) {
        return true
      }
    }

    if (SECRET_KEY_HINT_RE.test(rawBody) || rawBody.includes("\\\n") || rawBody.includes("\\\r")) {
      const dec = decodeOuterString(text, start.contentStart, res.contentEnd, start.isRaw, isTriple)
      if (SECRET_KEY_HINT_RE.test(dec.decoded) && dec.decoded.length > 0) {
        const mappedStart = mapStart ? dec.origStart.map(idx => mapStart[idx]!) : dec.origStart
        const mappedEnd = mapEnd ? dec.origEnd.map(idx => mapEnd[idx - 1]!) : dec.origEnd
        if (scanLayer(dec.decoded, mappedStart, mappedEnd, depth + 1, bodyOuterQuote, spans, earlyStop, start.isFString)) {
          return true
        }
      }
    }

    i = res.matchEnd
  }
  return false
}

export function hasSecretAssignment(v: string): boolean {
  if (!SECRET_KEY_HINT_RE.test(v) && !v.includes("\\\n") && !v.includes("\\\r")) return false
  const spans: RedactSpan[] = []
  return scanLayer(v, null, null, 0, null, spans, true) || spans.length > 0
}

function redactSecretAssignments(v: string): string {
  if (!SECRET_KEY_HINT_RE.test(v) && !v.includes("\\\n") && !v.includes("\\\r")) return v
  const spans: RedactSpan[] = []
  scanLayer(v, null, null, 0, null, spans, false)
  if (spans.length === 0) return v
  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: RedactSpan[] = []
  for (const span of spans) {
    if (span.start >= span.end) continue
    const prev = merged[merged.length - 1]
    if (!prev || span.start > prev.end) {
      merged.push({ ...span })
      continue
    }
    if (span.end <= prev.end) continue
    if (prev.replacement === span.replacement) {
      prev.end = span.end
    } else if (span.start === prev.end) {
      merged.push({ ...span })
    } else {
      merged.push({ start: prev.end, end: span.end, replacement: span.replacement })
    }
  }
  if (merged.length === 0) return v
  const chunks: string[] = []
  let cursor = 0
  for (const span of merged) {
    chunks.push(v.slice(cursor, span.start), span.replacement)
    cursor = span.end
  }
  chunks.push(v.slice(cursor))
  return chunks.join("")
}

const WIN_PATH_PREFIX_RE = /[a-zA-Z]:(?:\\\\|\/|\\(?!["'\r\n{}]))/
const WIN_PATH_PREFIX_GLOBAL_RE = /[a-zA-Z]:(?:\\\\|\/|\\(?!["'\r\n{}]))/g
const WIN_PATH_RE = /[a-zA-Z]:(?:\\\\|\/|\\(?!["'\r\n{}]))(?:[^\s"'`)\]\\{}]|\\\\|\\[^\s"'`)\]\\{}])*/g

type FmtColonStrFrame = {
  kind: "str"
  quote: '"' | "'"
  isTriple: boolean
  isRaw: boolean
  isFString: boolean
}
type FmtColonExprFrame = {
  kind: "expr"
  braceDepth: number
  exprBracketDepth: number
  inFormatSpec: boolean
  pendingColon: number
  enclosingTriple: boolean
  enclosingQ: '"' | "'"
}
type FmtColonFrame = FmtColonStrFrame | FmtColonExprFrame

function collectFStringFormatSpecColons(text: string): Set<number> {
  const colons = new Set<number>()
  const stack: FmtColonFrame[] = []
  let i = 0
  while (i < text.length) {
    const top = stack.length > 0 ? stack[stack.length - 1]! : null
    const ch = text[i]!

    if (top && top.kind === "str") {
      if (ch === "\\") {
        if (i + 1 >= text.length) break
        const next = text[i + 1]!
        if (!top.isRaw && (next === "\n" || next === "\r")) {
          i += next === "\r" && i + 2 < text.length && text[i + 2] === "\n" ? 3 : 2
          continue
        }
        if (top.isRaw && (next === "\n" || next === "\r")) {
          if (!top.isTriple) {
            stack.pop()
            i += 1
            continue
          }
          i += 1
          continue
        }
        if (top.isFString && (next === "{" || next === "}")) {
          i += 1
          continue
        }
        i += 2
        continue
      }
      if (top.isFString) {
        if (ch === "{") {
          if (i + 1 < text.length && text[i + 1] === "{") { i += 2; continue }
          stack.push({
            kind: "expr",
            braceDepth: 1,
            exprBracketDepth: 0,
            inFormatSpec: false,
            pendingColon: -1,
            enclosingTriple: top.isTriple,
            enclosingQ: top.quote,
          })
          i++
          continue
        }
        if (ch === "}" && i + 1 < text.length && text[i + 1] === "}") { i += 2; continue }
      }
      if (!top.isTriple && (ch === "\n" || ch === "\r")) {
        stack.pop()
        i++
        continue
      }
      if (ch === top.quote) {
        if (!top.isTriple || (i + 2 < text.length && text[i + 1] === top.quote && text[i + 2] === top.quote)) {
          const step = top.isTriple ? 3 : 1
          stack.pop()
          i += step
          continue
        }
      }
      i++
      continue
    }

    if (top && top.kind === "expr") {
      const inFmtLit = top.inFormatSpec && top.braceDepth === 1
      if (!inFmtLit && ch === "#") {
        while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++
        continue
      }
      if (inFmtLit) {
        if (ch === "\\") {
          if (i + 1 >= text.length) break
          const next = text[i + 1]!
          if (next === "\n" || next === "\r") {
            i += next === "\r" && i + 2 < text.length && text[i + 2] === "\n" ? 3 : 2
            continue
          }
          if (next === "{" || next === "}") {
            i += 1
            continue
          }
          i += 2
          continue
        }
        if (!top.enclosingTriple && (ch === "\n" || ch === "\r")) {
          while (stack.length > 0) {
            const popped = stack.pop()!
            if (popped.kind === "str") break
          }
          i++
          continue
        }
        if (ch === top.enclosingQ) {
          if (!top.enclosingTriple) {
            while (stack.length > 0) {
              const popped = stack.pop()!
              if (popped.kind === "str") break
            }
            i++
            continue
          }
          if (i + 2 < text.length && text[i + 1] === top.enclosingQ && text[i + 2] === top.enclosingQ) {
            while (stack.length > 0) {
              const popped = stack.pop()!
              if (popped.kind === "str") break
            }
            i += 3
            continue
          }
        }
        if (ch === "{") {
          stack.push({
            kind: "expr",
            braceDepth: 1,
            exprBracketDepth: 0,
            inFormatSpec: false,
            pendingColon: -1,
            enclosingTriple: top.enclosingTriple,
            enclosingQ: top.enclosingQ,
          })
          i++
          continue
        }
        if (ch === "}") {
          top.braceDepth--
          if (top.braceDepth === 0) {
            const poppedExpr = stack.pop() as FmtColonExprFrame
            if (poppedExpr.pendingColon >= 0) colons.add(poppedExpr.pendingColon)
          }
          i++
          continue
        }
        i++
        continue
      }
      if (ch === "\\" && i + 1 < text.length && (text[i + 1] === "\n" || text[i + 1] === "\r")) {
        i += text[i + 1] === "\r" && i + 2 < text.length && text[i + 2] === "\n" ? 3 : 2
        continue
      }
      if (ch === "{") { top.braceDepth++; i++; continue }
      if (ch === "}") {
        top.braceDepth--
        if (top.braceDepth === 0) {
          const poppedExpr = stack.pop() as FmtColonExprFrame
          if (poppedExpr.pendingColon >= 0) colons.add(poppedExpr.pendingColon)
        }
        i++
        continue
      }
      if (ch === "(" || ch === "[") { top.exprBracketDepth++; i++; continue }
      if ((ch === ")" || ch === "]") && top.exprBracketDepth > 0) { top.exprBracketDepth--; i++; continue }
      if (ch === ":" && top.braceDepth === 1 && top.exprBracketDepth === 0) {
        top.inFormatSpec = true
        top.pendingColon = i
        i++
        continue
      }
      if (
        ch === "'" ||
        ch === '"' ||
        ((ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") &&
          i + 1 < text.length)
      ) {
        const sub = detectStringStart(text, i, { escapedAllowed: false, requireWordBoundary: true }, text.length)
        if (sub) {
          stack.push({
            kind: "str",
            quote: sub.kind.includes('"') ? '"' : "'",
            isTriple: sub.kind.length === 3,
            isRaw: sub.isRaw,
            isFString: sub.isFString,
          })
          i = sub.contentStart
          continue
        }
      }
      i++
      continue
    }

    if (ch === "#") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++
      continue
    }
    if (
      ch === "'" ||
      ch === '"' ||
      ((ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") &&
        i + 1 < text.length)
    ) {
      const sub = detectStringStart(text, i, { escapedAllowed: false, requireWordBoundary: true }, text.length)
      if (sub) {
        stack.push({
          kind: "str",
          quote: sub.kind.includes('"') ? '"' : "'",
          isTriple: sub.kind.length === 3,
          isRaw: sub.isRaw,
          isFString: sub.isFString,
        })
        i = sub.contentStart
        continue
      }
    }
    i++
  }
  return colons
}

function hasPrivateWinPath(v: string): boolean {
  if (!WIN_PATH_PREFIX_RE.test(v)) return false
  const formatSpecColons = collectFStringFormatSpecColons(v)
  const re = new RegExp(WIN_PATH_PREFIX_GLOBAL_RE.source, "g")
  let m: RegExpExecArray | null
  while ((m = re.exec(v)) !== null) {
    if (formatSpecColons.has(m.index + 1)) {
      re.lastIndex = m.index + 2
      continue
    }
    return true
  }
  return false
}

function redactWinPaths(v: string): string {
  if (!WIN_PATH_PREFIX_RE.test(v)) return v
  const formatSpecColons = collectFStringFormatSpecColons(v)
  const re = new RegExp(WIN_PATH_RE.source, "g")
  let m: RegExpExecArray | null
  const chunks: string[] = []
  let cursor = 0
  while ((m = re.exec(v)) !== null) {
    if (formatSpecColons.has(m.index + 1)) {
      re.lastIndex = m.index + 2
      continue
    }
    chunks.push(v.slice(cursor, m.index), "[REDACTED_WIN_PATH]")
    cursor = m.index + m[0]!.length
  }
  if (cursor === 0) return v
  chunks.push(v.slice(cursor))
  return chunks.join("")
}

function privateLiteral(v: string) {
  need(
    !/\/(?:Users|home)(?:\/|\b)|file:\/\/|\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i.test(v) &&
      !hasPrivateWinPath(v) &&
      !hasSecretAssignment(v),
  )
}
function text(v: any, nonempty = true, maximum = 16000): string {
  need(typeof v === "string" && (!nonempty || v.trim().length > 0) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v) && Buffer.from(v).toString("utf8") === v)
  need(Buffer.byteLength(v) <= maximum, "method_limit"); privateLiteral(v); return v
}
const fold = (v: string) => v.normalize("NFKC").toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ")
function relative(v: any, asset = false): string {
  need(typeof v === "string" && v.length > 0 && Buffer.byteLength(v) <= 512 && !/[\x00-\x1f\x7f\\:]/.test(v) && v === v.normalize("NFC") && !path.posix.isAbsolute(v))
  const parts = v.split("/"); need(parts.length <= 8 && parts.every(p => p !== "" && p !== "." && p !== ".." && p.trim() === p && !/[.]$/.test(p)))
  if (asset) need([".py", ".json", ".md"].includes(path.posix.extname(v)) && fold(parts[0]!) !== "manifest.json")
  return v
}
function names(v: any, maximum = 1000): string[] {
  need(Array.isArray(v)); need(v.length <= maximum, "method_limit")
  const result = v.map(item => text(item)); need(new Set(result).size === result.length); return result
}
function json(raw: Buffer): any {
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw), stack: (Set<string> | null)[] = []
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (c === '"') {
      const start = i; for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++
      let next = i + 1; while (next < source.length && /\s/.test(source[next]!)) next++
      if (source[next] === ":") { const keys = stack.at(-1), key = JSON.parse(source.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) }
    } else if (c === "{" || c === "[") { stack.push(c === "{" ? new Set() : null); need(stack.length <= 64) }
    else if (c === "}" || c === "]") stack.pop()
  }
  const value = JSON.parse(source)
  function finite(v: any): void {
    if (typeof v === "number") need(Number.isFinite(v))
    else if (typeof v === "string") need(Buffer.from(v).toString("utf8") === v)
    else if (Array.isArray(v)) v.forEach(finite)
    else if (object(v)) for (const [k, item] of Object.entries(v)) { finite(k); finite(item) }
  }
  finite(value); return value
}
function parameter(raw: any): MethodParameter {
  fields(raw, "type required default enum minimum maximum"); need(["number", "integer", "string", "boolean", "column"].includes(raw.type) && typeof raw.required === "boolean")
  const numeric = raw.type === "number" || raw.type === "integer"
  for (const k of ["minimum", "maximum"]) need(raw[k] === null || numeric && typeof raw[k] === "number" && Number.isFinite(raw[k]))
  need(raw.minimum === null || raw.maximum === null || raw.minimum <= raw.maximum)
  function scalar(v: any): MethodScalar {
    if (numeric) need(typeof v === "number" && Number.isFinite(v) && (raw.type !== "integer" || Number.isSafeInteger(v)) && (raw.minimum === null || v >= raw.minimum) && (raw.maximum === null || v <= raw.maximum))
    else if (raw.type === "boolean") need(typeof v === "boolean")
    else text(v, raw.type === "column")
    return v
  }
  need(raw.enum === null || Array.isArray(raw.enum) && raw.enum.length > 0 && raw.enum.length <= 1000)
  const values = raw.enum === null ? null : raw.enum.map(scalar); if (values) need(new Set(values.map((v: MethodScalar) => canonical(v))).size === values.length)
  const fallback = raw.default === null ? null : scalar(raw.default); need(fallback === null || values === null || values.includes(fallback))
  return { type: raw.type, required: raw.required, default: fallback, enum: values, minimum: raw.minimum, maximum: raw.maximum }
}
function draft(raw: any): MethodPackageDraft {
  fields(raw, "schema version name description tags inputContract parameters entrypoint resultAdapter dependencies syntheticExample selfCheck validatorRef applicability limitations files")
  need(raw.schema === "killstata_method_draft" && raw.version === 1)
  const input = fields(raw.inputContract, "description requiredColumns uniqueKeys"), columns = names(input.requiredColumns)
  need(Array.isArray(input.uniqueKeys)); need(input.uniqueKeys.length <= 1000, "method_limit")
  const uniqueKeys = input.uniqueKeys.map((v: any) => { const key = names(v); need(key.length > 0 && key.every(c => columns.includes(c))); return key })
  need(new Set(uniqueKeys.map(canonical)).size === uniqueKeys.length)
  need(object(raw.parameters) && object(raw.dependencies)); need(Object.keys(raw.parameters).length <= 1000 && Object.keys(raw.dependencies).length <= 100, "method_limit")
  const parameters: Record<string, MethodParameter> = {}, dependencies: Record<string, string> = {}, dependencyNames = new Set<string>()
  for (const key of Object.keys(raw.parameters).sort()) { need(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) && !["__proto__", "constructor", "prototype"].includes(key)); parameters[key] = parameter(raw.parameters[key]) }
  for (const key of Object.keys(raw.dependencies).sort()) {
    const normalized = key.toLowerCase().replace(/[-_.]+/g, "-"); need(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key) && !dependencyNames.has(normalized)); dependencyNames.add(normalized)
    const version = text(raw.dependencies[key], true, 128); need(/^[A-Za-z0-9][A-Za-z0-9.!+_-]*$/.test(version)); Object.defineProperty(dependencies, key, { value: version, enumerable: true, writable: true, configurable: true })
  }
  need(Array.isArray(raw.files) && raw.files.length > 0); need(raw.files.length <= MAX_FILES, "method_limit")
  const aliases = new Map<string, string>(), leaves = new Set<string>(); let total = 0
  const files = raw.files.map((v: any) => {
    fields(v, "path sha256 bytes"); const name = relative(v.path, true); need(digest(v.sha256) && count(v.bytes)); need(v.bytes <= FILE_BYTES, "method_limit"); total += v.bytes
    const parts = name.split("/"); for (let i = 1; i <= parts.length; i++) { const prefix = parts.slice(0, i).join("/"), key = fold(prefix); need(!aliases.has(key) || aliases.get(key) === prefix); aliases.set(key, prefix); if (i < parts.length) need(!leaves.has(key)) }
    need(!leaves.has(fold(name)) && ![...aliases.keys()].some(key => key.startsWith(fold(name) + "/"))); leaves.add(fold(name))
    return { path: name, sha256: v.sha256, bytes: v.bytes }
  }).sort((a: any, b: any) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  need(total <= TOTAL_BYTES, "method_limit")
  const entrypoint = relative(raw.entrypoint, true), example = relative(raw.syntheticExample, true), check = relative(raw.selfCheck, true), adapter = fields(raw.resultAdapter, "kind path")
  need([entrypoint, example, check].every(v => v.endsWith(".py") && files.some((f: any) => f.path === v)))
  need(["json", "killstata_result_v2"].includes(adapter.kind)); const adapterPath = adapter.path === null ? null : relative(adapter.path, true); need(adapterPath === null || files.some((f: any) => f.path === adapterPath))
  let validatorRef: MethodPackageDraft["validatorRef"] = null
  if (raw.validatorRef !== null) { fields(raw.validatorRef, "id version"); validatorRef = { id: text(raw.validatorRef.id, true, 256), version: text(raw.validatorRef.version, true, 128) } }
  const limitations = names(raw.limitations, 100); need(limitations.length > 0)
  return { schema: "killstata_method_draft", version: 1, name: text(raw.name, true, 512), description: text(raw.description), tags: names(raw.tags, 20), inputContract: { description: text(input.description), requiredColumns: columns, uniqueKeys }, parameters, entrypoint, resultAdapter: { kind: adapter.kind, path: adapterPath }, dependencies, syntheticExample: example, selfCheck: check, validatorRef, applicability: text(raw.applicability), limitations, files }
}
export function parseMethodDraft(raw: Buffer): MethodPackageDraft {
  return guard(() => { need(Buffer.isBuffer(raw)); need(raw.length <= DRAFT_BYTES, "method_limit"); return draft(json(raw)) }, "method_invalid")
}
const contentHash = (v: MethodPackageDraft) => sha("KillStata.method-package.v1\0" + canonical(v))
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs, s.nlink].join(":")
function optional(file: string) { try { return lstatSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e } }
function directories(directory: string, create = false): string {
  need(path.isAbsolute(directory) && path.resolve(directory) === directory)
  let current = path.parse(directory).root; const result: string[] = []
  for (const segment of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (segment && create) { const aliases = readdirSync(current).filter(name => fold(name) === fold(segment)); need(aliases.length === 0 || aliases.length === 1 && aliases[0] === segment) }
    if (segment) current = path.join(current, segment)
    let s = optional(current)
    if (!s && create) { try { mkdirSync(current, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }; s = lstatSync(current) }
    need(s !== null && s.isDirectory() && !s.isSymbolicLink(), "method_invalid"); result.push(current + "\0" + s.dev + ":" + s.ino)
  }
  return JSON.stringify(result)
}
function exactPath(base: string, relativePath: string) {
  let current = base
  for (const segment of relativePath.split("/")) { directories(current); const aliases = readdirSync(current).filter(name => fold(name) === fold(segment)); need(aliases.length > 0, "method_missing"); need(aliases.length === 1 && aliases[0] === segment); current = path.join(current, segment) }
  return current
}
function stable(file: string, maximum: number, mode: number | null = null) {
  const parents = directories(path.dirname(file)), before = lstatSync(file)
  need(isSecureFileStat(before, mode)); need(count(before.size) && before.size <= maximum, "method_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "method_changed")
    const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)), "method_changed")
    const bytes = raw.subarray(0, length); return { raw: bytes, sha256: sha(bytes), bytes: length, stamp: stamp(before), parents, maximum, mode }
  } finally { closeSync(fd) }
}
type Frozen = ReturnType<typeof stable>
type Pins = Map<string, Frozen>
function recheck(pins: Pins) { for (const [file, before] of pins) { const after = guard(() => stable(file, before.maximum, before.mode), "method_changed"); need(before.stamp === after.stamp && before.parents === after.parents && before.sha256 === after.sha256 && before.bytes === after.bytes, "method_changed") } }
function utf8(raw: Buffer) { const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); text(value, false, FILE_BYTES); return value }
function workspace(w: Workspace) {
  need(object(w) && typeof w.root === "string" && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && !/[\x00-\x1f\x7f]/.test(w.root) && uuid(path.basename(w.root)))
  need(w.inputs === path.join(w.root, "inputs") && w.outputs === path.join(w.root, "outputs") && w.codexHome === path.join(w.root, "codex-home"))
  for (const name of ["inputs", "outputs", "codex-home"]) directories(exactPath(w.root, name))
  const id = path.basename(w.root), file = path.join(w.root, "workspace.json"), frozen = stable(file, 16384), value = fields(json(frozen.raw), "id name createdAt")
  need(value.id === id && typeof value.name === "string" && count(value.createdAt)); return { id, pins: new Map([[file, frozen]]) }
}
function sourceDraft(w: Workspace, request: MethodDraftRequest) {
  fields(request, "draftPath expectedDraftSHA256"); const scope = workspace(w), name = relative(request.draftPath); need(name.endsWith(".json") && digest(request.expectedDraftSHA256))
  directories(w.outputs); const file = exactPath(w.outputs, name); need(optional(file), "method_missing")
  const frozen = stable(file, DRAFT_BYTES); need(frozen.sha256 === request.expectedDraftSHA256, "method_changed")
  const value = parseMethodDraft(frozen.raw), pins: Pins = new Map([...scope.pins, [file, frozen]]), directory = path.dirname(file)
  for (const asset of value.files) {
    const assetFile = exactPath(directory, asset.path), bytes = stable(assetFile, FILE_BYTES); need(bytes.sha256 === asset.sha256 && bytes.bytes === asset.bytes, "method_changed"); utf8(bytes.raw)
    if (asset.path.endsWith(".json")) json(bytes.raw)
    pins.set(assetFile, bytes)
  }
  recheck(pins); return { draft: value, contentHash: contentHash(value), files: value.files.length, bytes: value.files.reduce((n, f) => n + f.bytes, 0), pins }
}
export function listMethodDrafts(w: Workspace): MethodDraftCandidate[] {
  return guard(() => {
    const scope = workspace(w), result: MethodDraftCandidate[] = [], identities = new Map<string, string>(); let entries = 0
    function walk(directory: string, prefix: string, depth: number) {
      need(depth <= 8, "method_limit"); identities.set(directory, directories(directory)); const names = readdirSync(directory).sort(), aliases = new Set<string>()
      for (const name of names) {
        need(++entries <= 4096, "method_limit"); const key = fold(name); need(!aliases.has(key)); aliases.add(key)
        const file = path.join(directory, name), s = lstatSync(file); if (s.isSymbolicLink()) continue
        const relativePath = prefix + name
        if (s.isDirectory()) walk(file, relativePath + "/", depth + 1)
        else if (s.isFile() && s.nlink === 1 && name.toLowerCase().endsWith(".json")) { relative(relativePath); const frozen = stable(file, DRAFT_BYTES); scope.pins.set(file, frozen); result.push({ path: relativePath, sha256: frozen.sha256, bytes: frozen.bytes }); need(result.length <= MAX_ITEMS, "method_limit") }
      }
    }
    walk(w.outputs, "", 0); recheck(scope.pins); for (const [directory, identity] of identities) need(directories(directory) === identity, "method_changed")
    return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  })
}
export function previewMethodDraft(w: Workspace, request: MethodDraftRequest): MethodDraftPreview {
  return guard(() => { const { pins, ...preview } = sourceDraft(w, request); return preview })
}
const store = () => { const directory = path.join(paths.data, "method-packages"); if (optional(directory)) exactPath(paths.data, "method-packages"); return directory }
function revisionNames(directory: string, maximum = Number.MAX_SAFE_INTEGER): number[] {
  if (!optional(directory)) return []; directories(directory)
  const values: number[] = []
  for (const name of readdirSync(directory)) {
    const s = lstatSync(path.join(directory, name)); need(s.isFile() && !s.isSymbolicLink(), "method_unavailable")
    if (/^\.method-[a-f0-9-]{36}\.tmp$/.test(name)) continue
    const n = Number(name.slice(0, -5)); need(count(n) && n > 0 && name === n + ".json", "method_unavailable"); values.push(n)
  }
  need(values.length <= maximum, "method_limit"); values.sort((a, b) => a - b); need(values.every((v, i) => v === i + 1), "method_unavailable"); return values
}
function storedVersion(raw: Buffer): MethodPackageVersion {
  try {
    const v = fields(json(raw), "schema version packageId revision contentHash createdAt draft")
    need(v.schema === "killstata_method_package" && v.version === 1 && uuid(v.packageId) && count(v.revision) && v.revision > 0 && digest(v.contentHash) && count(v.createdAt))
    const value: MethodPackageVersion = { schema: "killstata_method_package", version: 1, packageId: v.packageId, revision: v.revision, contentHash: v.contentHash, createdAt: v.createdAt, draft: draft(v.draft) }
    need(contentHash(value.draft) === value.contentHash && raw.equals(document(value))); return value
  } catch { throw new MethodPackageError("method_unavailable") }
}
function history(packageId: string) {
  need(uuid(packageId)); const root = store(), directory = path.join(root, packageId); if (optional(directory)) exactPath(root, packageId)
  const revisions = path.join(directory, "revisions"); if (optional(revisions)) exactPath(directory, "revisions")
  const numbers = revisionNames(revisions, MAX_ITEMS), pins: Pins = new Map()
  const records = numbers.map(n => { const file = path.join(revisions, n + ".json"), frozen = stable(file, FILE_BYTES, 0o600), value = storedVersion(frozen.raw); need(value.packageId === packageId && value.revision === n, "method_unavailable"); pins.set(file, frozen); return value })
  need(new Set(records.map(v => v.contentHash)).size === records.length, "method_unavailable")
  return { directory, revisions, records, assertRecords() { recheck(pins) }, assertCurrent() { recheck(pins); need(same(numbers, revisionNames(revisions, MAX_ITEMS)), "method_changed") } }
}
function tree(directory: string, files: MethodPackageDraft["files"]) {
  const expectedFiles = new Set(["manifest.json", ...files.map(v => v.path)]), expectedDirectories = new Set<string>(), observed: string[] = []
  for (const file of expectedFiles) { let parent = path.posix.dirname(file); while (parent !== ".") { expectedDirectories.add(parent); parent = path.posix.dirname(parent) } }
  function walk(current: string, prefix: string) {
    observed.push(prefix + "\0" + directories(current))
    for (const name of readdirSync(current).sort()) {
      const relativePath = prefix + name, file = path.join(current, name), s = lstatSync(file)
      if (s.isDirectory() && !s.isSymbolicLink()) { need(expectedDirectories.delete(relativePath), "method_unavailable"); walk(file, relativePath + "/") }
      else need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1 && expectedFiles.delete(relativePath), "method_unavailable")
    }
  }
  walk(directory, ""); need(expectedFiles.size === 0 && expectedDirectories.size === 0, "method_unavailable"); return canonical(observed)
}
function snapshotDirectory(directory: string, record: MethodPackageVersion, mode: number) {
  try {
    const identity = tree(directory, record.draft.files), pins: Pins = new Map(), manifestFile = path.join(directory, "manifest.json"), manifest = stable(manifestFile, FILE_BYTES, mode)
    need(same(storedVersion(manifest.raw), record), "method_unavailable"); pins.set(manifestFile, manifest)
    const assets = new Map<string, Frozen>()
    for (const ref of record.draft.files) { const file = path.join(directory, ref.path), frozen = stable(file, FILE_BYTES, mode); need(frozen.sha256 === ref.sha256 && frozen.bytes === ref.bytes, "method_unavailable"); utf8(frozen.raw); if (ref.path.endsWith(".json")) json(frozen.raw); pins.set(file, frozen); assets.set(ref.path, frozen) }
    const assertCurrent = () => { recheck(pins); need(tree(directory, record.draft.files) === identity, "method_changed") }; assertCurrent(); return { assets, manifest, assertCurrent }
  } catch { throw new MethodPackageError("method_unavailable") }
}
function snapshotVersion(packageId: string, hash: string) {
  need(uuid(packageId) && digest(hash)); const h = history(packageId), record = h.records.find(v => v.contentHash === hash); need(record, "method_missing")
  const snapshot = snapshotDirectory(exactPath(h.directory, "versions/" + hash), record, 0o600); h.assertCurrent()
  return { record, ...snapshot, assertCurrent() { snapshot.assertCurrent(); h.assertCurrent() } }
}
function write(file: string, raw: Buffer, mode: number) {
  const parents = directories(path.dirname(file)), fd = openSync(file, SAFE_WRITE_EXCL_NONBLOCK_FLAGS, mode)
  try { writeFileSync(fd, raw); safeFchmodSync(fd, mode); fsyncSync(fd); need(parents === directories(path.dirname(file)) && stamp(fstatSync(fd)) === stamp(lstatSync(file)), "method_changed") } finally { closeSync(fd) }
  finalizeFileMode(file, mode)
  const frozen = stable(file, FILE_BYTES, mode); need(frozen.sha256 === sha(raw), "method_changed"); return frozen
}
function publish(file: string, raw: Buffer, assertCurrent: () => void) {
  directories(path.dirname(file), true); const temporary = path.join(path.dirname(file), `.method-${randomUUID()}.tmp`), frozen = write(temporary, raw, 0o600); let registered = false
  try {
    assertCurrent()
    try { linkSync(temporary, file); registered = true } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new MethodPackageError("method_conflict"); throw e }
    unlinkSync(temporary); assertCurrent(); const actual = stable(file, FILE_BYTES, 0o600); need(actual.sha256 === frozen.sha256, "method_changed")
  } catch (e) {
    if (registered) { const current = optional(file); if (current && current.dev + ":" + current.ino === frozen.stamp.split(":").slice(0, 2).join(":")) unlinkSync(file) }
    throw e
  } finally { if (optional(temporary)) unlinkSync(temporary) }
}
function copyVersion(parent: string, destination: string, record: MethodPackageVersion, assets: Map<string, Frozen>, mode: number, assertCurrent: () => void) {
  directories(parent, true); const temporary = path.join(parent, `.method-${randomUUID()}.tmp`); mkdirSync(temporary, { mode: 0o700 })
  for (const ref of record.draft.files) { const file = path.join(temporary, ref.path); directories(path.dirname(file), true); write(file, assets.get(ref.path)!.raw, mode) }
  write(path.join(temporary, "manifest.json"), document(record), mode); snapshotDirectory(temporary, record, mode).assertCurrent(); assertCurrent()
  try { renameSync(temporary, destination) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST" && (e as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw e }
  const snapshot = snapshotDirectory(destination, record, mode); assertCurrent(); return snapshot
}
export function saveMethodVersion(w: Workspace, request: MethodPackageSaveRequest): MethodPackageVersion {
  return guard(() => {
    fields(request, "draftPath expectedDraftSHA256 packageId expectedRevision expectedContentHash"); need(count(request.expectedRevision))
    need(request.packageId === null ? request.expectedRevision === 0 && request.expectedContentHash === null : uuid(request.packageId) && request.expectedRevision > 0 && digest(request.expectedContentHash))
    const source = sourceDraft(w, { draftPath: request.draftPath, expectedDraftSHA256: request.expectedDraftSHA256 }), id = request.packageId ?? randomUUID(), h = history(id), head = h.records.at(-1)
    need((head?.revision ?? 0) === request.expectedRevision && (head?.contentHash ?? null) === request.expectedContentHash, "method_conflict")
    const previous = h.records.find(v => v.contentHash === source.contentHash)
    if (previous) { snapshotVersion(id, previous.contentHash).assertCurrent(); recheck(source.pins); h.assertCurrent(); return previous }
    need(h.records.length < MAX_ITEMS, "method_limit")
    if (request.packageId === null) need(listMethodPackages().length < MAX_ITEMS, "method_limit")
    let record: MethodPackageVersion = { schema: "killstata_method_package", version: 1, packageId: id, revision: (head?.revision ?? 0) + 1, contentHash: source.contentHash, createdAt: Date.now(), draft: source.draft }
    const versionParent = path.join(h.directory, "versions"), destination = path.join(versionParent, record.contentHash), assets = new Map(record.draft.files.map(ref => [ref.path, source.pins.get(path.join(path.dirname(path.join(w.outputs, request.draftPath)), ref.path))!]))
    const assertSource = () => recheck(source.pins)
    let saved: ReturnType<typeof snapshotDirectory>
    if (optional(destination)) {
      const existing = storedVersion(stable(path.join(destination, "manifest.json"), FILE_BYTES, 0o600).raw)
      need(existing.packageId === id && existing.revision === record.revision && existing.contentHash === record.contentHash && same(existing.draft, record.draft), "method_conflict")
      record = existing; saved = snapshotDirectory(destination, record, 0o600)
    }
    else saved = copyVersion(versionParent, destination, record, assets, 0o600, assertSource)
    assertSource(); saved.assertCurrent(); h.assertCurrent()
    const headRevision = head?.revision ?? 0
    let registered = false
    publish(path.join(h.revisions, record.revision + ".json"), document(record), () => {
      assertSource(); saved.assertCurrent(); h.assertRecords()
      const actual = revisionNames(h.revisions, MAX_ITEMS), expected = Array.from({ length: headRevision + (registered ? 1 : 0) }, (_, i) => i + 1)
      need(same(actual, expected), "method_conflict"); registered = true
    })
    return record
  })
}
export function listMethodPackages(): MethodPackageSummary[] {
  return guard(() => {
    const directory = store(); if (!optional(directory)) return []; directories(directory); const summaries: MethodPackageSummary[] = []
    for (const id of readdirSync(directory).sort()) {
      need(uuid(id), "method_unavailable"); directories(path.join(directory, id)); const h = history(id), record = h.records.at(-1); if (!record) continue
      snapshotVersion(id, record.contentHash).assertCurrent(); summaries.push({ packageId: id, revision: record.revision, contentHash: record.contentHash, name: record.draft.name, description: record.draft.description, tags: record.draft.tags, qualification: methodQualification(record.packageId, record.contentHash) }); need(summaries.length <= MAX_ITEMS, "method_limit")
    }
    return summaries
  })
}
export function listMethodVersions(packageId: string): MethodPackageVersion[] {
  return guard(() => { const h = history(packageId); need(h.records.length > 0, "method_missing"); const result = h.records.map(v => snapshotVersion(packageId, v.contentHash).record); h.assertCurrent(); return result })
}
export function deleteMethodPackage(packageId: string): { ok: true; packageId: string } {
  return guard(() => {
    need(uuid(packageId), "method_invalid")
    const root = store()
    need(optional(root), "method_missing")
    const target = exactPath(root, packageId)
    directories(target)
    safeRmSync(target, { recursive: true, force: true })
    return { ok: true as const, packageId }
  })
}
export function readMethodVersion(packageId: string, hash: string): MethodPackageVersion { return guard(() => snapshotVersion(packageId, hash).record) }
export function readMethodAsset(packageId: string, hash: string, assetPath: string): string {
  return guard(() => { const name = relative(assetPath, true), snapshot = snapshotVersion(packageId, hash), frozen = snapshot.assets.get(name); need(frozen, "method_missing"); const result = utf8(frozen.raw); snapshot.assertCurrent(); return result })
}
/** 全文预览和下载共用同一确定字节；不带研究身份、选择或资格记录。 */
export function prepareMethodPackageShare(packageId: string, hash: string) {
  return guard(() => {
    const snapshot = snapshotVersion(packageId, hash)
    const bundle: SharedMethodBundle = { schema: "killstata_shared_method", version: 1, draft: snapshot.record.draft,
      files: snapshot.record.draft.files.map(ref => ({ path: ref.path, content: utf8(snapshot.assets.get(ref.path)!.raw) })) }
    const raw = document(bundle)
    need(raw.length <= 6 * 1024 * 1024, "method_limit"); snapshot.assertCurrent()
    return { bundle, raw, sha256: sha(raw), bytes: raw.length, filename: `killstata-method-${hash.slice(0, 12)}.json` }
  })
}
function packageRefs(raw: any): MethodPackageSelection["packages"] {
  need(Array.isArray(raw)); need(raw.length <= 20, "method_limit"); const seen = new Set<string>()
  return raw.map(v => { fields(v, "packageId contentHash"); need(uuid(v.packageId) && digest(v.contentHash) && !seen.has(v.packageId)); seen.add(v.packageId); return { packageId: v.packageId, contentHash: v.contentHash } }).sort((a, b) => a.packageId < b.packageId ? -1 : a.packageId > b.packageId ? 1 : 0)
}
const FORBIDDEN_OVERRIDE_KEYS = new Set(["__proto__", "constructor", "prototype", "approved", "command", "qualification", "grantsExecution", "shellAllowed", "exec", "entrypoint", "run", "script"])
function fieldsWithOptional(v: any, required: string[], optionalKeys: string[] = []): Record<string, any> {
  need(object(v))
  const allowed = new Set([...required, ...optionalKeys])
  for (const k of required) need(Object.hasOwn(v, k))
  for (const k of Object.keys(v)) need(allowed.has(k))
  return v
}
function sanitizeParameterOverrides(raw: unknown): Record<string, MethodScalar> | undefined {
  if (raw === undefined) return undefined
  need(object(raw))
  const keys = Object.keys(raw).sort()
  need(keys.length <= 32, "method_limit")
  const out: Record<string, MethodScalar> = {}
  for (const k of keys) {
    need(!FORBIDDEN_OVERRIDE_KEYS.has(k) && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(k))
    const val = raw[k]
    if (typeof val === "string") {
      need(Buffer.byteLength(val) <= 256 && !val.includes("\0") && !hasSecretAssignment(val))
      privateLiteral(val)
      out[k] = val
    } else if (typeof val === "number") {
      need(Number.isFinite(val))
      out[k] = val
    } else if (typeof val === "boolean") {
      out[k] = val
    } else {
      throw new MethodPackageError("method_invalid")
    }
  }
  return Object.keys(out).length ? out : undefined
}

function selection(w: Workspace) {
  const scope = workspace(w), parent = path.join(w.codexHome, "harness-methods"); if (optional(parent)) exactPath(w.codexHome, "harness-methods")
  const directory = path.join(parent, "revisions"); if (optional(directory)) exactPath(parent, "revisions")
  const numbers = revisionNames(directory), revision = numbers.at(-1) ?? 0
  let value: MethodPackageSelection = { schema: "killstata_method_selection", version: 1, workspaceId: scope.id, revision: 0, updatedAt: null, packages: [] }
  if (revision > 0) {
    try {
      const file = path.join(directory, revision + ".json"), frozen = stable(file, DRAFT_BYTES, 0o600), raw = fieldsWithOptional(json(frozen.raw), ["schema", "version", "workspaceId", "revision", "updatedAt", "packages"], ["parameterOverrides", "grantsExecution"])
      need(raw.schema === "killstata_method_selection" && raw.version === 1 && raw.workspaceId === scope.id && raw.revision === revision && count(raw.updatedAt))
      const parameterOverrides = raw.parameterOverrides !== undefined ? sanitizeParameterOverrides(raw.parameterOverrides) : undefined
      value = {
        schema: "killstata_method_selection",
        version: 1,
        workspaceId: scope.id,
        revision,
        updatedAt: raw.updatedAt,
        packages: packageRefs(raw.packages),
        ...(parameterOverrides ? { parameterOverrides } : {}),
        ...(raw.grantsExecution !== undefined ? (need(raw.grantsExecution === false), { grantsExecution: false as const }) : {}),
      }
      need(frozen.raw.equals(document(value))); scope.pins.set(file, frozen)
    } catch { throw new MethodPackageError("method_unavailable") }
  }
  return { value, directory, assertRecords() { recheck(scope.pins) }, assertCurrent() { recheck(scope.pins); need(same(numbers, revisionNames(directory)), "method_changed") } }
}
export function readMethodSelection(w: Workspace): MethodPackageSelection { return guard(() => { const current = selection(w); current.assertCurrent(); return current.value }) }
/** 仅用于状态与 DynamicHarness 只读遥测的 fail-safe 读取；损坏版本返回空列表而不污染 /method-packages/selection 的 fail-closed 契约。 */
export function readActiveMethodRecipesBestEffort(w: Workspace): Array<{
  packageId: string
  contentHash: string
  name: string
  tags: string[]
  parameterOverrides?: Record<string, MethodScalar>
  grantsExecution: false
}> {
  try {
    const sel = readMethodSelection(w)
    const out: Array<{
      packageId: string
      contentHash: string
      name: string
      tags: string[]
      parameterOverrides?: Record<string, MethodScalar>
      grantsExecution: false
    }> = []
    for (const ref of sel.packages) {
      try {
        const ver = readMethodVersion(ref.packageId, ref.contentHash)
        out.push({
          packageId: ver.packageId,
          contentHash: ver.contentHash,
          name: ver.draft.name,
          tags: [...ver.draft.tags],
          ...(sel.parameterOverrides ? { parameterOverrides: { ...sel.parameterOverrides } } : {}),
          grantsExecution: false,
        })
      } catch {
        // 单个缺失或损坏的方法版本不影响其余或状态接口
      }
    }
    return out
  } catch {
    return []
  }
}
export function selectMethodVersions(w: Workspace, request: MethodPackageSelectionRequest): MethodPackageSelection {
  return guard(() => {
    fieldsWithOptional(request, ["expectedRevision", "packages"], ["parameterOverrides"]); need(count(request.expectedRevision)); const packages = packageRefs(request.packages), current = selection(w)
    need(request.expectedRevision === current.value.revision, "method_conflict"); need(count(current.value.revision + 1), "method_limit")
    const parameterOverrides = sanitizeParameterOverrides(request.parameterOverrides)
    const snapshots = packages.map(ref => snapshotVersion(ref.packageId, ref.contentHash))
    const value: MethodPackageSelection = {
      schema: "killstata_method_selection",
      version: 1,
      workspaceId: current.value.workspaceId,
      revision: current.value.revision + 1,
      updatedAt: Date.now(),
      packages,
      ...(parameterOverrides ? { parameterOverrides, grantsExecution: false as const } : {}),
    }
    let registered = false
    publish(path.join(current.directory, value.revision + ".json"), document(value), () => {
      current.assertRecords(); for (const snapshot of snapshots) snapshot.assertCurrent()
      const actual = selection(w); need(actual.value.revision === (registered ? value.revision : current.value.revision), "method_conflict"); need(registered ? same(actual.value, value) : same(actual.value, current.value), "method_conflict"); registered = true
    })
    return value
  })
}
export function materializeMethodVersion(w: Workspace, request: { packageId: string; contentHash: string; selectionRevision: number }): MethodMaterialization {
  return guard(() => {
    fields(request, "packageId contentHash selectionRevision"); need(uuid(request.packageId) && digest(request.contentHash) && count(request.selectionRevision))
    const current = selection(w); need(current.value.revision === request.selectionRevision, "method_changed"); need(current.value.packages.some(v => v.packageId === request.packageId && v.contentHash === request.contentHash), "method_not_applicable")
    const snapshot = snapshotVersion(request.packageId, request.contentHash), directory = `inputs/.ks-methods/${request.packageId}/${request.contentHash}`, destination = path.join(w.root, directory)
    const assertCurrent = () => { current.assertCurrent(); snapshot.assertCurrent(); need(same(selection(w).value, current.value), "method_changed") }
    let copied: ReturnType<typeof snapshotDirectory>
    if (optional(destination)) copied = snapshotDirectory(exactPath(w.inputs, `.ks-methods/${request.packageId}/${request.contentHash}`), snapshot.record, 0o444)
    else { directories(w.inputs); copied = copyVersion(path.dirname(destination), destination, snapshot.record, snapshot.assets, 0o444, assertCurrent) }
    assertCurrent(); copied.assertCurrent()
    return { schema: "killstata_method_materialization", version: 1, workspaceId: current.value.workspaceId, packageId: request.packageId, contentHash: request.contentHash, selectionRevision: request.selectionRevision, directory, manifest: directory + "/manifest.json", entrypoint: directory + "/" + snapshot.record.draft.entrypoint, files: snapshot.record.draft.files, qualification: methodQualification(snapshot.record.packageId, snapshot.record.contentHash), grantsExecution: false }
  })
}

const truncate = (value: string, maximum: number) => Array.from(value).slice(0, maximum).join("")
function pyLiteral(value: MethodScalar | null): string {
  if (value === null) return "None"
  if (typeof value === "boolean") return value ? "True" : "False"
  return JSON.stringify(value)
}
function pyDict(record: Record<string, MethodScalar | null>): string {
  return "{" + Object.entries(record).map(([k, v]) => `${JSON.stringify(k)}: ${pyLiteral(v)}`).join(", ") + "}"
}
export function sanitizeDraftText(raw: string, extraIds: string[] = []): string {
  let out = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
  out = redactSecretAssignments(out)
  out = out
    .replace(/file:\/\/(?:[^\s"'`)\]\\{}]|\\\\|\\[^\s"'`)\]\\{}])*/gi, "[REDACTED_URI]")
    .replace(/\/(?:Users|home)\/(?:[^\s"'`)\]\\{}]|\\\\|\\[^\s"'`)\]\\{}])+/gi, "[REDACTED_PATH]")
    .replace(/\/(?:Users|home)\b/gi, "[REDACTED_HOME]")
  out = redactWinPaths(out)
    .replace(/\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/gi, "[REDACTED_SECRET]")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [REDACTED_SECRET]")
  for (const id of extraIds) {
    if (id) out = out.split(id).join("[WORKSPACE]")
  }
  return out
}

function boundDraftBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value
  const suffix = "\n# [TRUNCATED_AFTER_REDACTION]\n"
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"))
  let used = 0, end = 0
  for (let i = 0; i < value.length; ) {
    const cp = value.codePointAt(i)!
    const charLen = cp > 0xffff ? 2 : 1
    const chBytes = Buffer.byteLength(value.slice(i, i + charLen), "utf8")
    if (used + chBytes > budget) break
    used += chBytes; end += charLen; i += charLen
  }
  const clipped = value.slice(0, end) + suffix
  return Buffer.byteLength(clipped, "utf8") <= maxBytes ? clipped : value.slice(0, end)
}

function cleanColumnNames(values: unknown[]): string[] {
  const seen = new Set<string>(), out: string[] = []
  for (const item of values) {
    if (typeof item !== "string") continue
    const trimmed = sanitizeDraftText(item).trim()
    if (!trimmed || seen.has(trimmed) || Buffer.byteLength(trimmed) > 512) continue
    seen.add(trimmed); out.push(trimmed)
  }
  return out
}

function extractDependencies(env: Record<string, unknown> | undefined): Record<string, string> {
  const allowed = new Set(["numpy", "pandas", "scipy", "statsmodels", "linearmodels", "pyfixest", "openpyxl"])
  const deps: Record<string, string> = {}
  if (!object(env)) return deps
  for (const key of Object.keys(env).sort()) {
    const norm = key.toLowerCase().replace(/[-_.]+/g, "-")
    if (!allowed.has(norm)) continue
    const raw = env[key]
    if (typeof raw !== "string") continue
    const ver = raw.trim()
    if (/^[A-Za-z0-9][A-Za-z0-9.!+_-]*$/.test(ver) && Buffer.byteLength(ver) <= 128) deps[key] = ver
  }
  return deps
}

function stableDelivery(file: string, manifestFile: string, maximum: number) {
  const parents = directories(path.dirname(file)), before = lstatSync(file)
  need(before.isFile() && !before.isSymbolicLink())
  let manifestParents: string | null = null
  if (before.nlink === 2) {
    manifestParents = directories(path.dirname(manifestFile))
    const manifestStat = optional(manifestFile)
    need(manifestStat !== null && manifestStat.isFile() && !manifestStat.isSymbolicLink() && manifestStat.dev === before.dev && manifestStat.ino === before.ino)
  } else {
    need(before.nlink === 1)
  }
  need(count(before.size) && before.size <= maximum, "method_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "method_changed")
    const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)) && (manifestParents === null || manifestParents === directories(path.dirname(manifestFile))), "method_changed")
    return { raw: raw.subarray(0, length) }
  } finally { closeSync(fd) }
}

/** 从已交付研究确定性生成脱敏方法草稿；不执行包内代码，不保存、不启用、不授执行权。 */
export function scaffoldMethodDraft(w: WorkspacePaths, request: MethodScaffoldRequest): MethodDraftScaffoldResult {
  return guard(() => {
    fieldsWithOptional(request, ["deliveryId"], ["includeCleaning", "includeMultiColumnSpecs"]); need(uuid(request.deliveryId))
    if (request.includeCleaning !== undefined) need(typeof request.includeCleaning === "boolean")
    if (request.includeMultiColumnSpecs !== undefined) need(typeof request.includeMultiColumnSpecs === "boolean")
    const includeCleaning = Boolean(request.includeCleaning)
    const includeMultiColumnSpecs = Boolean(request.includeMultiColumnSpecs)
    need(w.deliveries === path.join(w.root, "deliveries") && w.repro === path.join(w.root, "repro"))
    const scope = workspace(w), deliveryFile = path.join(w.deliveries, request.deliveryId + ".json"), manifestFile = path.join(w.deliveries, request.deliveryId, "manifest.json")
    need(optional(deliveryFile), "method_missing")
    const deliveryRaw = stableDelivery(deliveryFile, manifestFile, 4 * 1024 * 1024)
    const delivery = json(deliveryRaw.raw) as Delivery
    need(object(delivery) && delivery.id === request.deliveryId && uuid(delivery.threadId))
    need(delivery.ledger?.estimation === true, "method_not_applicable")

    const redactIds = [scope.id, delivery.threadId, delivery.id]
    const cleanTitle = truncate(sanitizeDraftText(delivery.title || "研究方法草稿", redactIds).trim(), 120).trim() || "研究方法草稿"
    const cleanSummary = truncate(sanitizeDraftText(delivery.summary || "由已交付估计研究自动生成的方法包草稿。", redactIds).trim(), 2000).trim() || "由已交付估计研究自动生成的方法包草稿。"
    const limitations = [
      "由已交付研究自动生成草稿；包内自检未运行，尚未独立核验。",
      "启用不授予执行权限，复用前须人工审查输入契约、代码与适用范围。",
    ]

    let name = `${cleanTitle}（草稿）`
    let description = cleanSummary
    let tags: string[] = ["scaffold"]
    let inputDescription = "面板或截面实证数据表（DataFrame），须包含契约所列必需列。"
    let requiredColumns: string[] = []
    let uniqueKeys: string[][] = []
    let parameters: Record<string, MethodParameter> = {}
    let resultAdapter: MethodPackageDraft["resultAdapter"] = { kind: "killstata_result_v2", path: null }
    let validatorRef: MethodPackageDraft["validatorRef"] = null
    let dependencies: Record<string, string> = {}
    let applicability = "由历史交付规格推导；仅作结构化复用起点，使用前须人工确认识别假设与样本口径。"
    const assetTexts: Record<string, string> = {}
    let managedExecSteps: ExecutionStep[] = []

    if (delivery.ledger?.managed?.runId) {
      const runId = delivery.ledger.managed.runId
      need(uuid(runId), "method_not_applicable")
      redactIds.push(runId)
      let receipt: ReturnType<typeof readCompletedManagedRun>
      try { receipt = readCompletedManagedRun(w, runId) } catch { receipt = null }
      need(receipt && receipt.spec.execution, "method_not_applicable")
      const spec = receipt.spec, execPlan = spec.execution!
      managedExecSteps = Array.isArray(execPlan.steps) ? execPlan.steps : []
      const isArF = execPlan.model.engine === "killstata.ar_f@1"
      const stepCols: string[] = []
      const mergeKeyCandidates: string[][] = []
      for (const step of execPlan.steps ?? []) {
        if (step.kind === "merge") {
          stepCols.push(...step.leftOn, ...step.rightOn)
          if (step.leftOn.length) mergeKeyCandidates.push(step.leftOn)
        } else if (step.kind === "filter") {
          for (const pred of step.predicates) stepCols.push(pred.column)
        } else if (step.kind === "winsor") {
          stepCols.push(...step.columns, ...step.by)
        } else if (step.kind === "unit") {
          stepCols.push(step.column)
        }
      }
      if (!isArF && execPlan.model.weights?.column) stepCols.push(execPlan.model.weights.column)
      requiredColumns = cleanColumnNames([
        spec.dependent,
        ...spec.explanatory,
        ...spec.controls,
        ...spec.fixedEffects,
        ...spec.clusterBy,
        ...(isArF ? [execPlan.model.instrument] : []),
        ...stepCols,
      ])
      if (!requiredColumns.length) requiredColumns = ["y", "x"]
      const colSet = new Set(requiredColumns), seenKeys = new Set<string>()
      for (const tuple of mergeKeyCandidates) {
        const cleaned = cleanColumnNames(tuple)
        if (cleaned.length && cleaned.every(c => colSet.has(c))) {
          const sig = canonical(cleaned)
          if (!seenKeys.has(sig)) { seenKeys.add(sig); uniqueKeys.push(cleaned) }
        }
      }

      if (isArF) {
        tags = ["managed", "ar-f", "iv"]
        resultAdapter = { kind: "json", path: null }
        validatorRef = { id: "ar-f-synthetic", version: "1" }
        const arFControl = cleanColumnNames(spec.controls)[0] ?? null
        parameters = {
          alpha: { type: "number", required: false, default: 0.05, enum: [0.05], minimum: 0.001, maximum: 0.5 },
          control: { type: "column", required: arFControl !== null, default: arFControl, enum: null, minimum: null, maximum: null },
          dependent: { type: "column", required: true, default: cleanColumnNames([spec.dependent])[0] ?? null, enum: null, minimum: null, maximum: null },
          endogenous: { type: "column", required: true, default: cleanColumnNames(spec.explanatory)[0] ?? null, enum: null, minimum: null, maximum: null },
          homoskedastic: { type: "boolean", required: false, default: true, enum: [true], minimum: null, maximum: null },
          instrument: { type: "column", required: true, default: cleanColumnNames([execPlan.model.instrument])[0] ?? null, enum: null, minimum: null, maximum: null },
          intercept: { type: "boolean", required: false, default: true, enum: [true], minimum: null, maximum: null },
          missing: { type: "string", required: false, default: "error", enum: ["error"], minimum: null, maximum: null },
        }
        dependencies = extractDependencies(receipt.observations?.environment ?? delivery.environment)
        applicability = sanitizeDraftText(`受管弱工具变量 AR-F 置信集估计；识别口径：${spec.identification || "工具变量"}。`, redactIds)
        assetTexts["method.py"] = [
          '"""Scaffolded AR-F estimator stub (candidate only; not independently verified)."""',
          "import numpy as np",
          "",
          "def run(frame, parameters):",
          '    """Placeholder AR-F entry point matching killstata.ar_f@1 parameter contract."""',
          "    cols = [parameters['dependent'], parameters['endogenous'], parameters['instrument']]",
          "    if parameters.get('control'):",
          "        cols.append(parameters['control'])",
          "    sub = frame[cols].dropna()",
          "    return {",
          "        'schema': 'killstata_ar_f_result',",
          "        'version': 1,",
          "        'nobs': int(len(sub)),",
          "        'alpha': float(parameters.get('alpha', 0.05)),",
          "        'dfn': 1,",
          "        'dfd': max(int(len(sub)) - 3, 1),",
          "        'confidenceSet': {'intervals': []},",
          "    }",
          "",
        ].join("\n")
        const depCol = (parameters.dependent!.default as string | null) ?? "y"
        const endogCol = (parameters.endogenous!.default as string | null) ?? "x"
        const instCol = (parameters.instrument!.default as string | null) ?? "z"
        const controlCol = parameters.control!.default as string | null
        const exampleCols: string[] = [`${JSON.stringify(depCol)}: y`, `${JSON.stringify(endogCol)}: x`, `${JSON.stringify(instCol)}: z`]
        if (controlCol && ![depCol, endogCol, instCol].includes(controlCol)) exampleCols.push(`${JSON.stringify(controlCol)}: c`)
        assetTexts["example.py"] = [
          '"""Synthetic example for scaffolded AR-F draft (no private data)."""',
          "import numpy as np",
          "import pandas as pd",
          "from method import run",
          "",
          "rng = np.random.default_rng(0)",
          "n = 60",
          "z = rng.normal(size=n)",
          "c = rng.normal(size=n)",
          "x = 0.8 * z + 0.3 * c + rng.normal(size=n)",
          "y = 1.5 * x + 0.4 * c + rng.normal(size=n)",
          "df = pd.DataFrame({",
          ...exampleCols.map(line => `    ${line},`),
          "})",
          "params = {",
          `    'dependent': ${pyLiteral(depCol)},`,
          `    'endogenous': ${pyLiteral(endogCol)},`,
          `    'instrument': ${pyLiteral(instCol)},`,
          `    'control': ${pyLiteral(controlCol)},`,
          "    'alpha': 0.05, 'intercept': True, 'homoskedastic': True, 'missing': 'error',",
          "}",
          "print(run(df, params))",
          "",
        ].join("\n")
      } else {
        const kindTag = truncate(sanitizeDraftText((delivery.ledger.method?.kind ?? "").trim() || "panel_fe", redactIds).trim(), 32).trim() || "panel_fe"
        tags = [...new Set(["managed", "feols", kindTag])]
        const defaultDep = cleanColumnNames([spec.dependent])[0] ?? requiredColumns[0]!
        const defaultTreat = cleanColumnNames(spec.explanatory)[0] ?? requiredColumns[1] ?? defaultDep
        const defaultVcov = sanitizeDraftText(execPlan.model.vcov || "iid", redactIds)
        parameters = {
          dependent: { type: "column", required: true, default: defaultDep, enum: null, minimum: null, maximum: null },
          treatment: { type: "column", required: true, default: defaultTreat, enum: null, minimum: null, maximum: null },
          vcov: { type: "string", required: false, default: defaultVcov, enum: null, minimum: null, maximum: null },
        }
        dependencies = extractDependencies({ ...(object(receipt.resultRecord?.environment) ? receipt.resultRecord.environment : {}), ...(object(delivery.environment) ? delivery.environment : {}) })
        applicability = sanitizeDraftText(`受管固定效应估计（${spec.identification || "主规格"}）；推断口径：${spec.inference || "按主规格"}。`, redactIds)
        assetTexts["method.py"] = [
          '"""Scaffolded Feols estimator stub (candidate only; review before use)."""',
          "import numpy as np",
          "",
          "def run(frame, parameters):",
          '    """Minimal OLS/FE placeholder using confirmed contract columns."""',
          "    dep = parameters['dependent']",
          "    treat = parameters['treatment']",
          "    sub = frame[[dep, treat]].dropna()",
          "    x = np.column_stack([np.ones(len(sub)), sub[treat].to_numpy(dtype=float)])",
          "    y = sub[dep].to_numpy(dtype=float)",
          "    beta, *_ = np.linalg.lstsq(x, y, rcond=None)",
          "    return {'dependent': dep, 'treatment': treat, 'nobs': int(len(sub)), 'estimate': float(beta[1])}",
          "",
        ].join("\n")
        assetTexts["example.py"] = [
          '"""Synthetic example for scaffolded managed draft (no private data)."""',
          "import numpy as np",
          "import pandas as pd",
          "from method import run",
          "",
          "rng = np.random.default_rng(0)",
          "n = 50",
          "x = rng.normal(size=n)",
          "y = 2.0 * x + rng.normal(size=n)",
          `df = pd.DataFrame({${JSON.stringify(defaultDep)}: y, ${JSON.stringify(defaultTreat)}: x})`,
          `print(run(df, {'dependent': ${JSON.stringify(defaultDep)}, 'treatment': ${JSON.stringify(defaultTreat)}, 'vcov': ${JSON.stringify(defaultVcov)}}))`,
          "",
        ].join("\n")
      }
      assetTexts["check.py"] = [
        '"""Self-check on deterministic synthetic data (does not run automatically on save)."""',
        "import numpy as np",
        "import pandas as pd",
        "from method import run",
        "",
        "def main():",
        "    rng = np.random.default_rng(42)",
        "    n = 40",
        `    df = pd.DataFrame({${requiredColumns.map((c, idx) => `${JSON.stringify(c)}: rng.normal(size=n) + ${idx}`).join(", ")}})`,
        `    params = ${pyDict(Object.fromEntries(Object.entries(parameters).map(([k, v]) => [k, v.default])))}`,
        "    out = run(df, params)",
        "    assert isinstance(out, dict) and out.get('nobs', 0) > 0",
        "",
        "if __name__ == '__main__':",
        "    main()",
        "",
      ].join("\n")
      assetTexts["README.md"] = sanitizeDraftText([
        `# ${name}`,
        "",
        "由已交付受管运行自动生成的方法包草稿（候选状态，未运行自检，未独立核验，启用不授予执行权限）。",
        "",
        `- 必需列：${requiredColumns.join("、")}`,
        `- 唯一键：${uniqueKeys.length ? uniqueKeys.map(k => k.join(" + ")).join("；") : "未声明"}`,
        `- 执行步骤数：${execPlan.steps?.length ?? 0}`,
        `- 依赖声明：${Object.entries(dependencies).map(([k, v]) => `${k}==${v}`).join("、") || "无"}`,
        "",
      ].join("\n"), redactIds)
    } else {
      // Free Python delivery: require entrypoint inside frozen delivery files
      const entryRel = delivery.entrypoint
      need(typeof entryRel === "string" && entryRel.length > 0, "method_not_applicable")
      const filesRoot = path.join(w.deliveries, delivery.id, "files")
      directories(filesRoot)
      const entryFile = exactPath(filesRoot, entryRel)
      const entryBytes = stable(entryFile, FILE_BYTES)
      const sanitizedSource = boundDraftBytes(
        sanitizeDraftText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(entryBytes.raw), redactIds),
        FILE_BYTES,
      )
      privateLiteral(sanitizedSource)

      let mainResultDoc: Record<string, any> | null = null
      if (delivery.ledger?.mainResult) {
        try {
          const resFile = exactPath(filesRoot, delivery.ledger.mainResult)
          mainResultDoc = json(stable(resFile, FILE_BYTES).raw)
        } catch { mainResultDoc = null }
      }
      const coefNames = Array.isArray(mainResultDoc?.coefficients?.names)
        ? mainResultDoc!.coefficients.names.filter((n: unknown) => n !== "Intercept" && n !== "const")
        : []
      const feCols = Array.isArray(mainResultDoc?.fixed_effects) ? mainResultDoc!.fixed_effects : []
      const clCols = Array.isArray(mainResultDoc?.clusters?.variables) ? mainResultDoc!.clusters.variables : []
      requiredColumns = cleanColumnNames([
        ...(typeof mainResultDoc?.dependent === "string" ? [mainResultDoc.dependent] : []),
        ...coefNames,
        ...feCols,
        ...clCols,
      ])
      if (!requiredColumns.length) requiredColumns = ["y", "x"]
      const colSet = new Set(requiredColumns), seenKeys = new Set<string>()
      for (const m of delivery.ledger?.dataChecks?.merges ?? []) {
        const cleaned = cleanColumnNames(m.on ?? [])
        if (cleaned.length && cleaned.every(c => colSet.has(c))) {
          const sig = canonical(cleaned)
          if (!seenKeys.has(sig)) { seenKeys.add(sig); uniqueKeys.push(cleaned) }
        }
      }
      dependencies = extractDependencies(delivery.environment)
      const methodKind = truncate(sanitizeDraftText((delivery.ledger?.method?.kind ?? "").trim() || "custom_python", redactIds).trim(), 32).trim() || "custom_python"
      tags = [...new Set(["scaffold", "python", methodKind])]
      const defaultDep = requiredColumns[0]!
      const defaultTreat = requiredColumns.find(c => c !== defaultDep) ?? null
      parameters = {
        dependent: { type: "column", required: true, default: defaultDep, enum: null, minimum: null, maximum: null },
        treatment: { type: "column", required: defaultTreat !== null, default: defaultTreat, enum: null, minimum: null, maximum: null },
      }
      applicability = sanitizeDraftText(`由自由 Python 交付（${path.posix.basename(entryRel)}）自动提取；原脚本另存为 reference_analysis.py 供人工核对。`, redactIds)
      assetTexts["reference_analysis.py"] = sanitizedSource
      assetTexts["method.py"] = [
        '"""Scaffolded adapter stub extracted from a free Python delivery (review before use)."""',
        "import numpy as np",
        "",
        "def run(frame, parameters):",
        '    """Minimal DataFrame entry point; see reference_analysis.py for full original logic."""',
        "    dep = parameters['dependent']",
        "    treat = parameters.get('treatment')",
        "    if treat and treat != dep:",
        "        sub = frame[[dep, treat]].dropna()",
        "        x = np.column_stack([np.ones(len(sub)), sub[treat].to_numpy(dtype=float)])",
        "        y = sub[dep].to_numpy(dtype=float)",
        "        beta, *_ = np.linalg.lstsq(x, y, rcond=None)",
        "        return {'dependent': dep, 'treatment': treat, 'nobs': int(len(sub)), 'estimate': float(beta[1])}",
        "    sub = frame[[dep]].dropna()",
        "    y = sub[dep].to_numpy(dtype=float)",
        "    est = float(np.mean(y)) if len(y) else 0.0",
        "    return {'dependent': dep, 'treatment': None, 'nobs': int(len(sub)), 'estimate': est}",
        "",
      ].join("\n")
      assetTexts["example.py"] = [
        '"""Synthetic example for scaffolded free-Python draft (no private data)."""',
        "import numpy as np",
        "import pandas as pd",
        "from method import run",
        "",
        "rng = np.random.default_rng(0)",
        "n = 50",
        ...(defaultTreat !== null
          ? [
              "x = rng.normal(size=n)",
              "y = 1.2 * x + rng.normal(size=n)",
              `df = pd.DataFrame({${JSON.stringify(defaultDep)}: y, ${JSON.stringify(defaultTreat)}: x})`,
              `print(run(df, {'dependent': ${JSON.stringify(defaultDep)}, 'treatment': ${JSON.stringify(defaultTreat)}}))`,
            ]
          : [
              "y = rng.normal(size=n)",
              `df = pd.DataFrame({${JSON.stringify(defaultDep)}: y})`,
              `print(run(df, {'dependent': ${JSON.stringify(defaultDep)}, 'treatment': None}))`,
            ]),
        "",
      ].join("\n")
      assetTexts["check.py"] = [
        '"""Self-check on deterministic synthetic data (does not run automatically on save)."""',
        "import numpy as np",
        "import pandas as pd",
        "from method import run",
        "",
        "def main():",
        "    rng = np.random.default_rng(42)",
        "    n = 40",
        `    df = pd.DataFrame({${requiredColumns.map((c, idx) => `${JSON.stringify(c)}: rng.normal(size=n) + ${idx}`).join(", ")}})`,
        `    params = {'dependent': ${JSON.stringify(defaultDep)}, 'treatment': ${pyLiteral(defaultTreat)}}`,
        "    out = run(df, params)",
        "    assert isinstance(out, dict) and out.get('nobs', 0) > 0",
        "",
        "if __name__ == '__main__':",
        "    main()",
        "",
      ].join("\n")
      const flowNote = delivery.ledger?.sampleFlow
        ? `${delivery.ledger.sampleFlow.startRows} -> ${delivery.ledger.sampleFlow.finalRows}（${delivery.ledger.sampleFlow.steps.length} 步）`
        : "未提供"
      assetTexts["README.md"] = sanitizeDraftText([
        `# ${name}`,
        "",
        "由自由 Python 交付自动生成的方法包草稿（候选状态，未运行自检，未独立核验，启用不授予执行权限）。",
        "",
        `- 原入口脚本：${path.posix.basename(entryRel)}（已脱敏保存为 reference_analysis.py）`,
        `- 样本流转：${flowNote}`,
        `- 必需列：${requiredColumns.join("、")}`,
        `- 唯一键：${uniqueKeys.length ? uniqueKeys.map(k => k.join(" + ")).join("；") : "未声明"}`,
        `- 依赖声明：${Object.entries(dependencies).map(([k, v]) => `${k}==${v}`).join("、") || "无"}`,
        "",
      ].join("\n"), redactIds)
    }

    let cleaningWorkflow: MethodDraftScaffoldResult["cleaningWorkflow"]
    let multiColumnSpecs: MethodDraftScaffoldResult["multiColumnSpecs"]
    const filesRootForExtras = path.join(w.deliveries, delivery.id, "files")
    if (includeCleaning) {
      const summarizeExecutionStep = (step: ExecutionStep): { kind: string; details?: string } => {
        const kind = truncate(sanitizeDraftText(String(step.kind), redactIds).trim(), 64) || "step"
        let rawDetails = ""
        if (step.kind === "merge") {
          rawDetails = `${step.left} ${step.how} ${step.right} on [${step.leftOn.join(", ")}] (${step.relationship})`
        } else if (step.kind === "filter") {
          rawDetails = `${step.input} -> ${step.output} (${step.predicates.length} predicates, match=${step.match})`
        } else if (step.kind === "winsor") {
          rawDetails = `${step.columns.join(", ")} [${step.lower}, ${step.upper}]`
        } else if (step.kind === "unit") {
          rawDetails = `${step.column}: ${step.from} -> ${step.to} (*${step.factor})`
        } else if (step.kind === "coerce_numeric") {
          rawDetails = `${step.columns.join(", ")} (on_error=${step.on_error})`
        } else if (step.kind === "pad_code") {
          rawDetails = `${step.columns.join(", ")} (width=${step.width}, side=${step.side})`
        } else if (step.kind === "deduplicate") {
          rawDetails = `${step.subset.join(", ")} (keep=${step.keep})`
        } else if (step.kind === "dropna") {
          rawDetails = `${step.subset.join(", ")} (how=${step.how})`
        }
        const details = truncate(sanitizeDraftText(rawDetails, redactIds).trim(), 240)
        return details ? { kind, details } : { kind }
      }
      const sampleFlowSteps = Array.isArray(delivery.ledger?.sampleFlow?.steps)
        ? delivery.ledger!.sampleFlow!.steps.map((s: any) => {
            const kind = truncate(sanitizeDraftText(String(s?.kind ?? "step"), redactIds).trim(), 64) || "step"
            const reason = typeof s?.reason === "string" && s.reason.trim()
              ? truncate(sanitizeDraftText(s.reason, redactIds).trim(), 240)
              : ""
            const details = typeof s?.details === "string" && s.details.trim()
              ? truncate(sanitizeDraftText(s.details, redactIds).trim(), 240)
              : typeof s?.before === "number" && typeof s?.after === "number"
                ? `${s.before} -> ${s.after}${typeof s?.dropped === "number" ? ` (dropped ${s.dropped})` : ""}`
                : ""
            return {
              kind,
              ...(reason ? { reason } : {}),
              ...(details ? { details } : {}),
            }
          })
        : []
      const execSteps = managedExecSteps.map(summarizeExecutionStep)
      const flowSteps = [...sampleFlowSteps, ...execSteps].slice(0, 30)
      const ledgerMerges = Array.isArray(delivery.ledger?.dataChecks?.merges)
        ? delivery.ledger!.dataChecks!.merges.slice(0, 12).map((m: any) => ({
            left: truncate(sanitizeDraftText(String(m?.left ?? "left"), redactIds).trim(), 64) || "left",
            right: truncate(sanitizeDraftText(String(m?.right ?? "right"), redactIds).trim(), 64) || "right",
            on: cleanColumnNames(Array.isArray(m?.on) ? m.on : []),
            relationship: truncate(sanitizeDraftText(String(m?.relationship ?? "many_to_one"), redactIds).trim(), 32) || "many_to_one",
            how: truncate(sanitizeDraftText(String(m?.how ?? "inner"), redactIds).trim(), 32) || "inner",
          }))
        : []
      const managedMerges = !ledgerMerges.length
        ? managedExecSteps
            .filter((s): s is Extract<ExecutionStep, { kind: "merge" }> => s.kind === "merge")
            .slice(0, 12)
            .map((m) => ({
              left: truncate(sanitizeDraftText(String(m.left || "left"), redactIds).trim(), 64) || "left",
              right: truncate(sanitizeDraftText(String(m.right || "right"), redactIds).trim(), 64) || "right",
              on: cleanColumnNames(Array.isArray(m.leftOn) ? m.leftOn : []),
              relationship: truncate(sanitizeDraftText(String(m.relationship || "many_to_one"), redactIds).trim(), 32) || "many_to_one",
              how: truncate(sanitizeDraftText(String(m.how || "inner"), redactIds).trim(), 32) || "inner",
            }))
        : []
      const merges = ledgerMerges.length ? ledgerMerges : managedMerges
      const sourceOperations = [...new Set(flowSteps.map((s) => s.kind))]
      cleaningWorkflow = { steps: flowSteps, merges, sourceOperations }
      const cleaningText = sanitizeDraftText(JSON.stringify({ schema: "killstata_cleaning_workflow_recipe", version: 1, grantsExecution: false, ...cleaningWorkflow }, null, 2) + "\n", redactIds)
      privateLiteral(cleaningText)
      assetTexts["cleaning_workflow.json"] = cleaningText
      if (!tags.includes("recipe")) tags.push("recipe")
    }
    if (includeMultiColumnSpecs) {
      const resultPaths = new Set<string>()
      if (typeof delivery.ledger?.mainResult === "string" && delivery.ledger.mainResult) resultPaths.add(delivery.ledger.mainResult)
      for (const f of delivery.files ?? []) {
        if (f.role === "result" && typeof f.path === "string" && f.path.toLowerCase().endsWith(".json")) {
          resultPaths.add(f.path)
        }
        if (resultPaths.size >= 12) break
      }
      const columns: NonNullable<MethodDraftScaffoldResult["multiColumnSpecs"]>["columns"] = []
      if (optional(filesRootForExtras)) {
        directories(filesRootForExtras)
        for (const rel of [...resultPaths].sort()) {
          try {
            const rf = exactPath(filesRootForExtras, rel)
            const rdoc = json(stable(rf, FILE_BYTES).raw)
            if (!object(rdoc) || !Array.isArray(rdoc.coefficients?.names)) continue
            columns.push({
              path: rel,
              label: typeof rdoc.label === "string" && rdoc.label.trim() ? truncate(sanitizeDraftText(rdoc.label, redactIds).trim(), 80) : null,
              dependent: typeof rdoc.dependent === "string" && rdoc.dependent.trim() ? cleanColumnNames([rdoc.dependent])[0] ?? null : null,
              terms: cleanColumnNames(rdoc.coefficients.names.filter((n: unknown) => n !== "Intercept" && n !== "const")),
              fixedEffects: cleanColumnNames(Array.isArray(rdoc.fixed_effects) ? rdoc.fixed_effects : []),
              clusterBy: cleanColumnNames(Array.isArray(rdoc.clusters?.variables) ? rdoc.clusters.variables : []),
            })
          } catch {
            // 非结果 JSON（如诊断文件）跳过
          }
        }
      }
      multiColumnSpecs = { columns }
      const specsText = sanitizeDraftText(JSON.stringify({ schema: "killstata_multi_column_specs_recipe", version: 1, grantsExecution: false, ...multiColumnSpecs }, null, 2) + "\n", redactIds)
      privateLiteral(specsText)
      assetTexts["multi_column_specs.json"] = specsText
      if (!tags.includes("recipe")) tags.push("recipe")
    }

    for (const relPath of Object.keys(assetTexts).sort()) {
      utf8(Buffer.from(assetTexts[relPath]!, "utf8"))
    }

    const parentDir = path.join(w.outputs, "method-drafts")
    directories(parentDir, true)
    const baseSlug = `delivery-${delivery.id.slice(0, 8)}`
    let slug = baseSlug, destDir = path.join(parentDir, slug)
    for (let i = 1; i <= MAX_ITEMS; i++) {
      const candidateSlug = i === 1 ? baseSlug : `${baseSlug}-${i}`
      const candidateDir = path.join(parentDir, candidateSlug)
      if (!optional(candidateDir)) {
        try {
          mkdirSync(candidateDir, { mode: 0o700 })
          slug = candidateSlug; destDir = candidateDir
          break
        } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }
      }
      if (i === MAX_ITEMS) throw new MethodPackageError("method_limit")
    }

    try {
      const fileEntries: MethodPackageDraft["files"] = []
      for (const relPath of Object.keys(assetTexts).sort()) {
        const raw = Buffer.from(assetTexts[relPath]!, "utf8")
        utf8(raw)
        const destFile = path.join(destDir, relPath)
        const written = write(destFile, raw, 0o600)
        fileEntries.push({ path: relPath, sha256: written.sha256, bytes: written.bytes })
      }

      const draftObj: MethodPackageDraft = {
        schema: "killstata_method_draft",
        version: 1,
        name,
        description,
        tags,
        inputContract: { description: inputDescription, requiredColumns, uniqueKeys },
        parameters,
        entrypoint: "method.py",
        resultAdapter,
        dependencies,
        syntheticExample: "example.py",
        selfCheck: "check.py",
        validatorRef,
        applicability,
        limitations,
        files: fileEntries,
      }
      const draftRaw = document(draftObj)
      const parsedDraft = parseMethodDraft(draftRaw)
      const writtenDraft = write(path.join(destDir, "draft.json"), draftRaw, 0o600)
      const draftPath = path.posix.join("method-drafts", slug, "draft.json")
      previewMethodDraft(w, { draftPath, expectedDraftSHA256: writtenDraft.sha256 })
      recheck(scope.pins)
      return {
        schema: "killstata_method_draft_scaffold",
        version: 1,
        workspaceId: scope.id,
        deliveryId: delivery.id,
        draftPath,
        sha256: writtenDraft.sha256,
        bytes: writtenDraft.bytes,
        draft: parsedDraft,
        grantsExecution: false,
        ...(cleaningWorkflow ? { cleaningWorkflow } : {}),
        ...(multiColumnSpecs ? { multiColumnSpecs } : {}),
      }
    } catch (error) {
      try { safeRmSync(destDir, { recursive: true, force: true }) } catch {}
      throw error
    }
  })
}
