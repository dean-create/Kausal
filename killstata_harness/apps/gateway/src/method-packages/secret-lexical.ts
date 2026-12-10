
import { scanStringEnd } from "./secret-string-decode"
import { IDENT_CHAR_RE, ONE_CHAR_PY_PREFIXES, PY_NUMERIC_LITERAL_RE, PY_STRING_PREDECESSOR_KEYWORDS, type QuoteKind, type ScanEndResult, type ScanFrame, TWO_CHAR_PY_PREFIXES, type UnclosedExprInfo, type UnclosedMemo, type UnclosedStrInfo } from "./secret-types"

export function isMemoizedUnclosed(memo: UnclosedMemo, memoKey: string, pos: number): boolean {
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

export function recordUnclosed(memo: UnclosedMemo, res: Extract<ScanEndResult, { closed: false }>): void {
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

export function isKeywordBeforeQuote(text: string, pos: number): boolean {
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

export function detectQuoteKind(text: string, pos: number, scanLimit = text.length): { kind: QuoteKind; openLen: number } | null {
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

export function detectStringStart(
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

export function skipInlineWs(text: string, pos: number, allowNewlines: boolean, scanLimit = text.length): number {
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

export function getClauseBreakBeforeKey(text: string, keyStart: number): number {
  let clauseStart = keyStart
  while (clauseStart > 0) {
    const prev = text[clauseStart - 1]!
    if (prev === "\n" || prev === "\r" || prev === ";" || prev === ":") break
    clauseStart--
  }
  return clauseStart
}

export function hasUnquotedLambdaWithoutOpenBraceRange(text: string, clauseStart: number, keyStart: number): boolean {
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

export function hasUnquotedIfOrElifRange(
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

export function isControlFlowOrLambdaClause(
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

export function findTypeAnnotationEquals(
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

export function failStackScan(failUntil: number, scanLimit: number, stack: ScanFrame[]): ScanEndResult {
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