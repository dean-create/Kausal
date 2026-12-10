import { createSpanArena } from "./secret-expr-val"
import { type LayerScanState, currentLineStr, currentTripleStr, emit, emitTopLevelExprVal, getLineEnd, isInsideBracketAtKey } from "./secret-layer-helpers"
import { advanceLineState } from "./secret-layer-state"
import { detectStringStart, findTypeAnnotationEquals, getClauseBreakBeforeKey, isControlFlowOrLambdaClause, isMemoizedUnclosed, recordUnclosed, skipInlineWs } from "./secret-lexical"
import { evalSecretRhsExpression } from "./secret-rhs-eval"
import { decodeOuterString, scanStringEnd, skipChainedAssignEqTargets } from "./secret-string-decode"
import { type LineStrFrame, MAX_SCAN_DEPTH, type OuterQuote, type RedactSpan, SECRET_KEY_HINT_RE, SECRET_KEY_SOURCE, createUnclosedMemo } from "./secret-types"

export function scanSecretAssignmentsInLayer(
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
  const st: LayerScanState = {
    text, mapStart, mapEnd, outerQuote, escapedOnly, spans, earlyStop, outerIsFString,
    unclosedMemo: createUnclosedMemo(), spanArena: createSpanArena(),
    lineStack: [], outerBrackets: [], outerDblBraceDepths: [], outerNonParen: [],
    lambdaHeaderDepths: [], outerDefParenDepths: [], clauseBreakByDepth: [0],
    cfPrefixMemo: new Map(), defParamParens: new Set(),
    lineScanPos: 0, lastLineStart: 0, checkedLineStart: -1, inLineComment: false, nextNewlinePos: 0,
  }
  const { unclosedMemo, spanArena, lineStack, outerBrackets, outerNonParen, lambdaHeaderDepths, outerDefParenDepths, clauseBreakByDepth } = st
  let m: RegExpExecArray | null
  while ((m = keyRe.exec(text)) !== null) {
    const keyStart = m.index
    const keyEnd = keyRe.lastIndex
    const keyText = m[0]!
    advanceLineState(st, keyStart)
    const lineEnd = getLineEnd(st, keyStart)
    let scanLimit = st.inLineComment ? lineEnd : text.length
    const isQuotedKey = keyText.endsWith('"') || keyText.endsWith("'")
    const inBracket = isInsideBracketAtKey(st, keyStart, isQuotedKey)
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
    if (sepPos < scanLimit && !st.inLineComment && lineStack.length <= 1) {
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
      !st.inLineComment &&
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
    if (sepPos < scanLimit && !st.inLineComment) {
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
      allowRhsNewlines = !st.inLineComment
    } else if (isDirectAssignEq) {
      rhsStart = sepPos + 1
      allowRhsNewlines = inBracket && !subscriptClosedOuter && !st.inLineComment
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
      if (eqPos < 0 && !isQuotedKey && !st.inLineComment && !effectiveInsideBrace && (effectiveDirectBracket === "[" || (effectiveDirectBracket === "(" && isDirectDefParen))) continue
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
      allowRhsNewlines = (eqPos < 0 ? isQuotedKey || insideBrace : inBracket && !subscriptClosedOuter) && !st.inLineComment
    } else {
      continue
    }

    const baseScanLimit = st.inLineComment ? lineEnd : text.length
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
      st.inLineComment,
      escapedOnly,
      outerQuote,
      currentLineStr(st),
      currentTripleStr(st),
      lineEnd,
      unclosedMemo,
      spanArena,
    )
    if (emitTopLevelExprVal(spanArena, rhsRes.val, text, (s, e, r) => emit(st, s, e, r))) return true
    if (rhsRes.unclosedStrResumePos >= 0) {
      keyRe.lastIndex = rhsRes.unclosedStrResumePos
    } else if (pos > keyRe.lastIndex) {
      keyRe.lastIndex = pos
    }
  }
  return false
}

export function scanLayer(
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

export function redactSecretAssignments(v: string): string {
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