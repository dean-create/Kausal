import { detectStringStart, failStackScan } from "./secret-lexical"
import { type ExprFrame, SECRET_ASSIGN_AT_RE, type ScanEndResult, type ScanFrame, type StrFrame, type UnclosedMemo, isExprMemoizedUnclosed } from "./secret-types"

export function scanFStringStack(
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