import { type LayerScanState, clauseStartsWithControlFlow } from "./secret-layer-helpers"
import { detectStringStart } from "./secret-lexical"
import { IDENT_CHAR_RE, type LineFrame } from "./secret-types"

export function advanceLineCodeChar(st: LayerScanState, c: string, top: LineFrame | null): boolean {
  const { text, outerIsFString, lineStack, outerBrackets, outerDblBraceDepths, outerNonParen, lambdaHeaderDepths, outerDefParenDepths, clauseBreakByDepth, defParamParens } = st
  if (top && top.kind === "expr") {
    const inFmtLit = top.inFormatSpec && top.braceDepth === 1
    if (!inFmtLit && c === "#") {
      st.inLineComment = true
      top.exprClauseBreakByDepth[top.exprBrackets.length] = st.lineScanPos + 1
      st.lineScanPos++
      return true
    }
    if (inFmtLit) {
      if (top.enclosingEscaped) {
        if (c === "\\") {
          let bs = 0
          while (st.lineScanPos + bs < text.length && text[st.lineScanPos + bs] === "\\") bs++
          const after = st.lineScanPos + bs < text.length ? text[st.lineScanPos + bs] : undefined
          if (after === top.enclosingQ && bs % 4 === 1) {
            if (!top.enclosingTriple) {
              while (lineStack.length > 0) {
                const popped = lineStack.pop()!
                if (popped.kind === "str") break
              }
              st.lineScanPos += bs + 1
              return true
            }
            if (text.startsWith("\\" + top.enclosingQ + "\\" + top.enclosingQ, st.lineScanPos + bs + 1)) {
              while (lineStack.length > 0) {
                const popped = lineStack.pop()!
                if (popped.kind === "str") break
              }
              st.inLineComment = false
              st.lineScanPos += bs + 5
              return true
            }
          }
          if (after === "{" || after === "}") {
            st.lineScanPos += bs
            return true
          }
          if (after === "\n" || after === "\r") {
            if (!top.enclosingTriple && bs % 2 === 1) {
              st.lineScanPos += after === "\r" && text[st.lineScanPos + bs + 1] === "\n" ? bs + 2 : bs + 1
            } else {
              st.lineScanPos += bs
            }
            return true
          }
          st.lineScanPos += after !== undefined ? bs + 1 : bs
          return true
        }
      } else {
        if (c === "\\") {
          const next = text[st.lineScanPos + 1]
          if (next === "\r" && text[st.lineScanPos + 2] === "\n") {
            st.lineScanPos += 3
          } else if (next === "{" || next === "}" || st.lineScanPos + 1 >= text.length) {
            st.lineScanPos += 1
          } else {
            st.lineScanPos += 2
          }
          return true
        }
        if (c === top.enclosingQ) {
          const q3 = top.enclosingQ === '"' ? '"""' : "'''"
          if (!top.enclosingTriple) {
            while (lineStack.length > 0) {
              const popped = lineStack.pop()!
              if (popped.kind === "str") break
            }
            st.lineScanPos++
            return true
          }
          if (text.startsWith(q3, st.lineScanPos)) {
            while (lineStack.length > 0) {
              const popped = lineStack.pop()!
              if (popped.kind === "str") break
            }
            st.lineScanPos += 3
            return true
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
          exprClauseBreakByDepth: [st.lineScanPos + 1],
          inFormatSpec: false,
          enclosingTriple: top.enclosingTriple,
          enclosingEscaped: top.enclosingEscaped,
          enclosingQ: top.enclosingQ,
        })
        st.lineScanPos++
        return true
      }
      if (c === "}") {
        top.braceDepth--
        if (top.braceDepth === 0) {
          lineStack.pop()
        }
        st.lineScanPos++
        return true
      }
      st.lineScanPos++
      return true
    }
    if (c === "\\" && (text[st.lineScanPos + 1] === "\n" || text[st.lineScanPos + 1] === "\r")) {
      st.lineScanPos += text[st.lineScanPos + 1] === "\r" && text[st.lineScanPos + 2] === "\n" ? 3 : 2
      return true
    }
    if (c === "{") {
      top.braceDepth++
      top.exprNonParen.push({ ch: "{", idx: top.exprBrackets.length })
      top.exprBrackets.push("{")
      top.exprClauseBreakByDepth[top.exprBrackets.length] = st.lineScanPos + 1
      st.lineScanPos++
      return true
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
      st.lineScanPos++
      return true
    }
    if (c === "(" || c === "[") {
      top.exprBracketDepth++
      if (c === "[") top.exprNonParen.push({ ch: "[", idx: top.exprBrackets.length })
      top.exprBrackets.push(c)
      if (c === "(" && defParamParens.has(st.lineScanPos)) {
        top.exprDefParenDepths.push(top.exprBrackets.length)
      }
      top.exprClauseBreakByDepth[top.exprBrackets.length] = st.lineScanPos + 1
      st.lineScanPos++
      return true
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
      st.lineScanPos++
      return true
    }
    if (c === ":" && top.braceDepth === 1 && top.exprBracketDepth === 0) {
      top.inFormatSpec = true
      st.lineScanPos++
      return true
    }
    if (c === ":" && !text.startsWith(":=", st.lineScanPos)) {
      const depth = top.exprBrackets.length
      let keepControlFlowClause = false
      if (top.lambdaHeaderDepths.length > 0 && top.lambdaHeaderDepths[top.lambdaHeaderDepths.length - 1] === depth) {
        top.lambdaHeaderDepths.pop()
        keepControlFlowClause = clauseStartsWithControlFlow(st, top.exprClauseBreakByDepth[depth]!, st.lineScanPos)
      }
      if (!keepControlFlowClause) {
        top.exprClauseBreakByDepth[depth] = st.lineScanPos + 1
      }
      st.lineScanPos++
      return true
    }
    if (c === ";") {
      while (top.lambdaHeaderDepths.length > 0 && top.lambdaHeaderDepths[top.lambdaHeaderDepths.length - 1]! >= top.exprBrackets.length) {
        top.lambdaHeaderDepths.pop()
      }
      while (top.exprDefParenDepths.length > 0 && top.exprDefParenDepths[top.exprDefParenDepths.length - 1]! >= top.exprBrackets.length) {
        top.exprDefParenDepths.pop()
      }
      top.exprClauseBreakByDepth[top.exprBrackets.length] = st.lineScanPos + 1
      st.lineScanPos++
      return true
    }
    if (
      c === "'" ||
      c === '"' ||
      c === "\\" ||
      ((c === "f" || c === "F" || c === "r" || c === "R" || c === "b" || c === "B" || c === "u" || c === "U") && st.lineScanPos + 1 < text.length)
    ) {
      const sub = detectStringStart(text, st.lineScanPos, { escapedAllowed: true, requireWordBoundary: true }, text.length)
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
        st.lineScanPos = sub.contentStart
        return true
      }
      if (c === "\\") {
        st.lineScanPos += st.lineScanPos + 1 < text.length && text[st.lineScanPos + 1] === "\\" ? 2 : 1
        return true
      }
    }
    if (
      c === "l" &&
      (st.lineScanPos === 0 || (!IDENT_CHAR_RE.test(text[st.lineScanPos - 1]!) && text[st.lineScanPos - 1] !== ".")) &&
      text.startsWith("lambda", st.lineScanPos) &&
      (st.lineScanPos + 6 >= text.length || !IDENT_CHAR_RE.test(text[st.lineScanPos + 6]!))
    ) {
      top.lambdaHeaderDepths.push(top.exprBrackets.length)
      st.lineScanPos += 6
      return true
    }
    st.lineScanPos++
    return true
  }
  if (c === "#") {
    st.inLineComment = true
    clauseBreakByDepth[outerBrackets.length] = st.lineScanPos + 1
    st.lineScanPos++
    return true
  }
  if (
    c === "'" ||
    c === '"' ||
    c === "\\" ||
    ((c === "f" || c === "F" || c === "r" || c === "R" || c === "b" || c === "B" || c === "u" || c === "U") && st.lineScanPos + 1 < text.length)
  ) {
    const sub = detectStringStart(text, st.lineScanPos, { escapedAllowed: true, requireWordBoundary: true }, text.length)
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
      st.lineScanPos = sub.contentStart
      return true
    }
    if (c === "\\") {
      const next = text[st.lineScanPos + 1]
      if (next === "\\") {
        st.lineScanPos += 2
      } else if (next === "\n" || next === "\r") {
        st.lineScanPos += next === "\r" && text[st.lineScanPos + 2] === "\n" ? 3 : 2
      } else {
        st.lineScanPos += 1
      }
      return true
    }
  }
  if (c === "(" || c === "[" || c === "{") {
    const isDblOpen = outerIsFString && c === "{" && text[st.lineScanPos + 1] === "{"
    if (c !== "(") outerNonParen.push({ ch: c, idx: outerBrackets.length })
    if (isDblOpen) outerDblBraceDepths.push(outerBrackets.length)
    outerBrackets.push(c)
    if (c === "(" && defParamParens.has(st.lineScanPos)) {
      outerDefParenDepths.push(outerBrackets.length)
    }
    clauseBreakByDepth[outerBrackets.length] = st.lineScanPos + 1
    st.lineScanPos += isDblOpen ? 2 : 1
    return true
  }
  if (c === ")" || c === "]" || c === "}") {
    const isDblClose =
      outerIsFString &&
      c === "}" &&
      text[st.lineScanPos + 1] === "}" &&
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
    st.lineScanPos += isDblClose ? 2 : 1
    return true
  }
  if (c === ":" && text[st.lineScanPos + 1] !== "=") {
    const depth = outerBrackets.length
    let keepControlFlowClause = false
    if (lambdaHeaderDepths.length > 0 && lambdaHeaderDepths[lambdaHeaderDepths.length - 1] === depth) {
      lambdaHeaderDepths.pop()
      keepControlFlowClause = clauseStartsWithControlFlow(st, clauseBreakByDepth[depth]!, st.lineScanPos)
    }
    if (!keepControlFlowClause) {
      clauseBreakByDepth[depth] = st.lineScanPos + 1
    }
    st.lineScanPos++
    return true
  }
  if (c === ";") {
    while (lambdaHeaderDepths.length > 0 && lambdaHeaderDepths[lambdaHeaderDepths.length - 1]! >= outerBrackets.length) {
      lambdaHeaderDepths.pop()
    }
    while (outerDefParenDepths.length > 0 && outerDefParenDepths[outerDefParenDepths.length - 1]! >= outerBrackets.length) {
      outerDefParenDepths.pop()
    }
    clauseBreakByDepth[outerBrackets.length] = st.lineScanPos + 1
    st.lineScanPos++
    return true
  }
  if (
    c === "l" &&
    (st.lineScanPos === 0 || (!IDENT_CHAR_RE.test(text[st.lineScanPos - 1]!) && text[st.lineScanPos - 1] !== ".")) &&
    text.startsWith("lambda", st.lineScanPos) &&
    (st.lineScanPos + 6 >= text.length || !IDENT_CHAR_RE.test(text[st.lineScanPos + 6]!))
  ) {
    lambdaHeaderDepths.push(outerBrackets.length)
    st.lineScanPos += 6
    return true
  }
  return false
}