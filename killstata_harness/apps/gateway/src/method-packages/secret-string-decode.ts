import { scanFStringStack } from "./secret-fstring-stack"
import { detectStringStart, isMemoizedUnclosed, recordUnclosed, skipInlineWs } from "./secret-lexical"
import { EMPTY_EXPR_INFOS, EMPTY_EXPR_SPANS, IDENT_CHAR_RE, type OuterQuote, type QuoteKind, SECRET_ASSIGN_AT_RE, type ScanEndResult, type StrFrame, type UnclosedMemo, isExprMemoizedUnclosed } from "./secret-types"

export function scanStringEnd(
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

export function decodeOuterString(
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

export function skipChainedAssignEqTargets(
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