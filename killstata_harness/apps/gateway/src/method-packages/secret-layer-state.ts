import { advanceLineCodeChar } from "./secret-layer-code"
import { type LayerScanState, advanceStrBracketOrClause, findDefParamParenOnLine, getEnclosingStrLimit } from "./secret-layer-helpers"

export function advanceLineState(st: LayerScanState, target: number): void {
  const { text, unclosedMemo, lineStack, outerBrackets, outerDblBraceDepths, outerNonParen, lambdaHeaderDepths, outerDefParenDepths, clauseBreakByDepth, defParamParens } = st
  while (st.lineScanPos < target) {
    const c = text[st.lineScanPos]!
    const top = lineStack.length > 0 ? lineStack[lineStack.length - 1]! : null
    if (c === "\n" || c === "\r") {
      st.lastLineStart = st.lineScanPos + 1
      st.inLineComment = false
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
        clauseBreakByDepth[outerBrackets.length] = st.lineScanPos + 1
      } else {
        const curTop = lineStack[lineStack.length - 1]!
        if (curTop.kind === "expr") {
          if (curTop.exprBrackets.length === 0) curTop.lambdaHeaderDepths.length = 0
          curTop.exprClauseBreakByDepth[curTop.exprBrackets.length] = st.lineScanPos + 1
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
          curTop.strClauseBreakByDepth[curTop.strBrackets.length] = st.lineScanPos + 1
        }
      }
      st.lineScanPos++
      continue
    }
    if (!st.inLineComment && c !== " " && c !== "\t") {
      const effectiveLineStart = top?.kind === "str" ? Math.max(top.contentStart, st.lastLineStart) : st.lastLineStart
      if (effectiveLineStart > st.checkedLineStart) {
        st.checkedLineStart = effectiveLineStart
        if (
          (c === "d" && text.startsWith("def", st.lineScanPos)) ||
          (c === "a" && text.startsWith("async", st.lineScanPos))
        ) {
          const defLimit = top?.kind === "str" ? getEnclosingStrLimit(st, top) : text.length
          const parenPos = findDefParamParenOnLine(text, st.lineScanPos, unclosedMemo, defLimit)
          if (parenPos >= 0) defParamParens.add(parenPos)
        }
      }
    }
    if (top && top.kind === "str" && top.isEscaped) {
      if (c === "\\") {
        let bs = 0
        while (st.lineScanPos + bs < text.length && text[st.lineScanPos + bs] === "\\") bs++
        const after = st.lineScanPos + bs < text.length ? text[st.lineScanPos + bs] : undefined
        if (after === top.quote && bs % 4 === 1) {
          if (!top.isTriple) {
            lineStack.pop()
            st.lineScanPos += bs + 1
            continue
          }
          if (text.startsWith("\\" + top.quote + "\\" + top.quote, st.lineScanPos + bs + 1)) {
            lineStack.pop()
            st.inLineComment = false
            st.lineScanPos += bs + 5
            continue
          }
        }
        if (top.isFString && (after === "{" || after === "}")) {
          st.lineScanPos += bs
          continue
        }
        if (after === "\n" || after === "\r") {
          if (!top.isTriple && !top.isRaw && bs % 2 === 1) {
            st.lineScanPos += after === "\r" && text[st.lineScanPos + bs + 1] === "\n" ? bs + 2 : bs + 1
          } else {
            st.lineScanPos += bs
          }
          continue
        }
        st.lineScanPos += after !== undefined ? bs + 1 : bs
        continue
      }
      if (top.isFString && c === "{") {
        if (text[st.lineScanPos + 1] === "{") {
          st.lineScanPos++
          advanceStrBracketOrClause(st, top, "{", true)
          continue
        }
        lineStack.push({ kind: "expr", braceDepth: 1, exprBracketDepth: 0, exprBrackets: [], exprNonParen: [], lambdaHeaderDepths: [], exprDefParenDepths: [], exprClauseBreakByDepth: [st.lineScanPos + 1], inFormatSpec: false, enclosingTriple: top.isTriple, enclosingEscaped: true, enclosingQ: top.quote })
        st.lineScanPos++
        continue
      }
      if (top.isFString && c === "}" && text[st.lineScanPos + 1] === "}") {
        st.lineScanPos++
        advanceStrBracketOrClause(st, top, "}")
        continue
      }
      if (advanceStrBracketOrClause(st, top, c)) continue
      st.lineScanPos++
      continue
    }
    if (top && top.kind === "str" && top.isTriple) {
      if (c === "\\") {
        const next = text[st.lineScanPos + 1]
        if (next === "\n" || next === "\r" || st.lineScanPos + 1 >= text.length) {
          st.lineScanPos++
        } else if (top.isFString && (next === "{" || next === "}")) {
          st.lineScanPos++
        } else {
          st.lineScanPos += 2
        }
        continue
      }
      const quote3 = top.quote === '"' ? '"""' : "'''"
      if (text.startsWith(quote3, st.lineScanPos)) {
        lineStack.pop()
        st.inLineComment = false
        st.lineScanPos += 3
        continue
      }
      if (top.isFString && c === "{") {
        if (text[st.lineScanPos + 1] === "{") {
          st.lineScanPos++
          advanceStrBracketOrClause(st, top, "{", true)
          continue
        }
        lineStack.push({ kind: "expr", braceDepth: 1, exprBracketDepth: 0, exprBrackets: [], exprNonParen: [], lambdaHeaderDepths: [], exprDefParenDepths: [], exprClauseBreakByDepth: [st.lineScanPos + 1], inFormatSpec: false, enclosingTriple: top.isTriple, enclosingEscaped: false, enclosingQ: top.quote })
        st.lineScanPos++
        continue
      }
      if (top.isFString && c === "}" && text[st.lineScanPos + 1] === "}") {
        st.lineScanPos++
        advanceStrBracketOrClause(st, top, "}")
        continue
      }
      if (advanceStrBracketOrClause(st, top, c)) continue
      st.lineScanPos++
      continue
    }
    if (st.inLineComment) {
      if (c === ";" || (c === ":" && text[st.lineScanPos + 1] !== "=")) {
        if (lineStack.length === 0) {
          clauseBreakByDepth[outerBrackets.length] = st.lineScanPos + 1
        } else if (top && top.kind === "expr") {
          top.exprClauseBreakByDepth[top.exprBrackets.length] = st.lineScanPos + 1
        }
      }
      st.lineScanPos++
      continue
    }
    if (top && top.kind === "str") {
      if (c === "\\") {
        const next = text[st.lineScanPos + 1]
        if (top.isRaw && (next === "\n" || next === "\r")) {
          st.lineScanPos++
        } else if (top.isFString && (next === "{" || next === "}")) {
          st.lineScanPos++
        } else if (next === "\r" && text[st.lineScanPos + 2] === "\n") {
          st.lineScanPos += 3
        } else if (st.lineScanPos + 1 < text.length) {
          st.lineScanPos += 2
        } else {
          st.lineScanPos++
        }
        continue
      }
      if (top.isFString && c === "{") {
        if (text[st.lineScanPos + 1] === "{") {
          st.lineScanPos++
          advanceStrBracketOrClause(st, top, "{", true)
          continue
        }
        lineStack.push({ kind: "expr", braceDepth: 1, exprBracketDepth: 0, exprBrackets: [], exprNonParen: [], lambdaHeaderDepths: [], exprDefParenDepths: [], exprClauseBreakByDepth: [st.lineScanPos + 1], inFormatSpec: false, enclosingTriple: false, enclosingEscaped: false, enclosingQ: top.quote })
        st.lineScanPos++
        continue
      }
      if (top.isFString && c === "}" && text[st.lineScanPos + 1] === "}") {
        st.lineScanPos++
        advanceStrBracketOrClause(st, top, "}")
        continue
      }
      if (c === top.quote) {
        lineStack.pop()
        st.lineScanPos++
        continue
      }
      if (advanceStrBracketOrClause(st, top, c)) continue
      st.lineScanPos++
      continue
    }
    if (advanceLineCodeChar(st, c, top)) continue
    st.lineScanPos++
  }
}