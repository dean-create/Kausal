import { detectStringStart, isMemoizedUnclosed, recordUnclosed, skipInlineWs } from "./secret-lexical"
import { scanStringEnd } from "./secret-string-decode"
import { type ExprVal, IDENT_CHAR_RE, type IntBound, type OuterQuote, PY_NUMERIC_LITERAL_RE, type QuoteKind, RHS_OP_KEYWORDS, RHS_STOP_KEYWORDS, type UnclosedMemo } from "./secret-types"

export type RhsTok =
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

export function normZero(n: number): number {
  return n === 0 ? 0 : n
}

export function pyFloorDivNum(a: number, b: number): number | null {
  if (b === 0 || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null
  const ba = BigInt(a)
  const bb = BigInt(b)
  let q = ba / bb
  if ((ba < 0n) !== (bb < 0n) && ba % bb !== 0n) q -= 1n
  const res = Number(q)
  return Number.isSafeInteger(res) ? normZero(res) : null
}

export function pyModNum(a: number, b: number): number | null {
  if (b === 0 || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null
  const ba = BigInt(a)
  const bb = BigInt(b)
  let r = ba % bb
  if (r !== 0n && (r < 0n) !== (bb < 0n)) r += bb
  const res = Number(r)
  return Number.isSafeInteger(res) ? normZero(res) : null
}

export function pyPowNum(a: number, b: number): number | null {
  if (b < 0 || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null
  if (b === 0 || a === 1) return 1
  if (a === 0) return 0
  if (a === -1) return b % 2 === 0 ? 1 : -1
  if (b > 53) return null
  const res = BigInt(a) ** BigInt(b)
  const n = Number(res)
  return Number.isSafeInteger(n) ? normZero(n) : null
}

export function bitMaskForMax(m: number): number | null {
  if (m < 0 || m > 0x7fffffff || !Number.isSafeInteger(m)) return null
  if (m === 0) return 0
  return 2 ** (32 - Math.clz32(m)) - 1
}

export function evalNumLiteralTruth(text: string, start: number, end: number): boolean | null {
  const raw = text.slice(start, end)
  if (!PY_NUMERIC_LITERAL_RE.test(raw)) return null
  let clean = raw.replace(/_/g, "")
  if (clean.endsWith("j") || clean.endsWith("J")) clean = clean.slice(0, -1)
  const n = Number(clean)
  return Number.isNaN(n) ? null : n !== 0
}

export function scanPythonNumberToken(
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

export function lexNextRhsToken(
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

export const PREC_WALRUS = 1
export const PREC_TERNARY = 2
export const PREC_OR = 3
export const PREC_AND = 4
export const PREC_NOT = 5
export const PREC_CMP = 6
export const PREC_BIT_OR = 7
export const PREC_BIT_XOR = 8
export const PREC_BIT_AND = 9
export const PREC_SHIFT = 10
export const PREC_ADD = 11
export const PREC_MUL = 12
export const PREC_UNARY = 13
export const PREC_POW = 14

export type OpEntry = {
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

export type CtrlFrame =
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
