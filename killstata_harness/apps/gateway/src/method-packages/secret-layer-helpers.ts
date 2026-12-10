import { cloneExprVal, finalizeSegRunInPlace } from "./secret-expr-val"
import { detectStringStart, isMemoizedUnclosed, recordUnclosed, skipInlineWs } from "./secret-lexical"
import { scanStringEnd } from "./secret-string-decode"
import { CONTROL_FLOW_CLAUSE_HEAD_RE, type ExprVal, IDENT_CHAR_RE, type LineFrame, type LineStrFrame, type OuterQuote, PEP695_EXPR_OP_KEYWORDS, PEP695_STMT_STOP_KEYWORDS, type RedactSpan, type SpanArena, type UnclosedMemo } from "./secret-types"

export function emitArenaNode(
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

export function emitTopLevelExprVal(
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

export function findDefParamParenOnLine(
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

export type LayerScanState = {
  readonly text: string
  readonly mapStart: number[] | null
  readonly mapEnd: number[] | null
  readonly outerQuote: OuterQuote
  readonly escapedOnly: boolean
  readonly spans: RedactSpan[]
  readonly earlyStop: boolean
  readonly outerIsFString: boolean
  readonly unclosedMemo: UnclosedMemo
  readonly spanArena: SpanArena
  readonly lineStack: LineFrame[]
  readonly outerBrackets: Array<"(" | "[" | "{">
  readonly outerDblBraceDepths: number[]
  readonly outerNonParen: Array<{ ch: "[" | "{"; idx: number }>
  readonly lambdaHeaderDepths: number[]
  readonly outerDefParenDepths: number[]
  readonly clauseBreakByDepth: number[]
  readonly cfPrefixMemo: Map<number, boolean>
  readonly defParamParens: Set<number>
  lineScanPos: number
  lastLineStart: number
  checkedLineStart: number
  inLineComment: boolean
  nextNewlinePos: number
}

export function popAtOrAbove(arr: number[], cut: number): void { while (arr.length > 0 && arr[arr.length - 1]! >= cut) arr.pop() }
export function popAbove(arr: number[], cut: number): void { while (arr.length > 0 && arr[arr.length - 1]! > cut) arr.pop() }
export function popIndexedAtOrAbove(arr: Array<{ ch: "[" | "{"; idx: number }>, cut: number): void { while (arr.length > 0 && arr[arr.length - 1]!.idx >= cut) arr.pop() }

export function getEnclosingStrLimit(st: LayerScanState, frame: LineStrFrame): number {
  const { text, outerQuote, unclosedMemo } = st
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
export function clauseStartsWithControlFlow(st: LayerScanState, clauseStart: number, limitPos: number): boolean {
  const { text, cfPrefixMemo } = st
  const cached = cfPrefixMemo.get(clauseStart)
  if (cached !== undefined) return cached
  let ws = clauseStart
  while (ws < limitPos && /\s/.test(text[ws]!)) ws++
  const res = CONTROL_FLOW_CLAUSE_HEAD_RE.test(text.slice(ws, Math.min(limitPos, ws + 16)))
  cfPrefixMemo.set(clauseStart, res)
  return res
}
export function advanceStrBracketOrClause(st: LayerScanState, top: LineStrFrame, c: string, isDoubleBrace = false): boolean {
  const { text, defParamParens } = st
  if (top.strInnerQuote !== null) {
    if (c === top.strInnerQuote) {
      top.strInnerQuote = null
      top.strInnerQuoteStart = -1
      top.strInnerQuoteEnd = -2
    }
    st.lineScanPos++
    return true
  }
  if (c === '"' || c === "'") {
    top.strInnerQuote = c
    top.strInnerQuoteStart = st.lineScanPos + 1
    top.strInnerQuoteEnd = -2
    st.lineScanPos++
    return true
  }
  if (c === "(" || c === "[" || c === "{") {
    if (c !== "(") top.strNonParen.push({ ch: c, idx: top.strBrackets.length })
    if (isDoubleBrace) top.strDblBraceDepths.push(top.strBrackets.length)
    top.strBrackets.push(c)
    if (c === "(" && defParamParens.has(st.lineScanPos)) {
      top.strDefParenDepths.push(top.strBrackets.length)
    }
    top.strClauseBreakByDepth[top.strBrackets.length] = st.lineScanPos + 1
    st.lineScanPos++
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
    st.lineScanPos++
    return true
  }
  if (c === ":" && !text.startsWith(":=", st.lineScanPos)) {
    const depth = top.strBrackets.length
    let keepControlFlowClause = false
    if (top.strLambdaHeaderDepths.length > 0 && top.strLambdaHeaderDepths[top.strLambdaHeaderDepths.length - 1] === depth) {
      top.strLambdaHeaderDepths.pop()
      keepControlFlowClause = clauseStartsWithControlFlow(st, top.strClauseBreakByDepth[depth]!, st.lineScanPos)
    }
    if (!keepControlFlowClause) {
      top.strClauseBreakByDepth[depth] = st.lineScanPos + 1
    }
    st.lineScanPos++
    return true
  }
  if (c === ";") {
    while (top.strLambdaHeaderDepths.length > 0 && top.strLambdaHeaderDepths[top.strLambdaHeaderDepths.length - 1]! >= top.strBrackets.length) {
      top.strLambdaHeaderDepths.pop()
    }
    while (top.strDefParenDepths.length > 0 && top.strDefParenDepths[top.strDefParenDepths.length - 1]! >= top.strBrackets.length) {
      top.strDefParenDepths.pop()
    }
    top.strClauseBreakByDepth[top.strBrackets.length] = st.lineScanPos + 1
    st.lineScanPos++
    return true
  }
  if (
    c === "l" &&
    (st.lineScanPos === 0 || (!IDENT_CHAR_RE.test(text[st.lineScanPos - 1]!) && text[st.lineScanPos - 1] !== ".")) &&
    text.startsWith("lambda", st.lineScanPos) &&
    (st.lineScanPos + 6 >= text.length || !IDENT_CHAR_RE.test(text[st.lineScanPos + 6]!))
  ) {
    top.strLambdaHeaderDepths.push(top.strBrackets.length)
    st.lineScanPos += 6
    return true
  }
  return false
}
export const currentLineStr = (st: LayerScanState): '"' | "'" | null => { const top = st.lineStack[st.lineStack.length - 1]; return top && top.kind === "str" && !top.isTriple ? top.quote : null }
export const currentTripleStr = (st: LayerScanState): '"""' | "'''" | null => { const top = st.lineStack[st.lineStack.length - 1]; return top && top.kind === "str" && top.isTriple ? (top.quote === '"' ? '"""' : "'''") : null }
export function isInsideBracketAtKey(st: LayerScanState, keyStart: number, isQuotedKey: boolean): boolean {
  const { text, lineStack, outerBrackets } = st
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
export function getLineEnd(st: LayerScanState, from: number): number {
  const { text } = st
  if (st.nextNewlinePos <= from) {
    st.nextNewlinePos = from
    while (st.nextNewlinePos < text.length && text[st.nextNewlinePos] !== "\n" && text[st.nextNewlinePos] !== "\r") st.nextNewlinePos++
  }
  return st.nextNewlinePos
}
export function emit(st: LayerScanState, s: number, e: number, replacement: string): boolean {
  const { mapStart, mapEnd, spans, earlyStop } = st
  if (s >= e) return false
  const start = mapStart ? mapStart[s]! : s
  const end = mapEnd ? mapEnd[e - 1]! : e
  spans.push({ start, end, replacement })
  return earlyStop
}