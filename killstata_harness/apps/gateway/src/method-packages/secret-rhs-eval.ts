import { evalPlus, joinBranch, promoteForBranch } from "./secret-expr-ops"
import { ZERO_OTHER, arenaPair, clearGroupingProps } from "./secret-expr-val"
import { skipInlineWs } from "./secret-lexical"
import { handleDelimToken } from "./secret-rhs-delim"
import { finishExpressionFrame, strTokToVal, unwindAll } from "./secret-rhs-frames"
import { type OpEntry, PREC_ADD, PREC_AND, PREC_BIT_AND, PREC_BIT_OR, PREC_BIT_XOR, PREC_CMP, PREC_MUL, PREC_OR, PREC_POW, PREC_SHIFT, PREC_TERNARY, lexNextRhsToken } from "./secret-rhs-lexer"
import { handleAbortedOrOperandToken } from "./secret-rhs-operand"
import { type RhsEvalState, popVal } from "./secret-rhs-reduce-arith"
import { reduceOps } from "./secret-rhs-reduce"
import { type ExprVal, type OuterQuote, type SpanArena, type UnclosedMemo } from "./secret-types"

export function evalSecretRhsExpression(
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
  const st: RhsEvalState = {
    text, rhsStart, scanLimit, allowRhsNewlines, inLineComment, escapedOnly, outerQuote, lineStrQ, tripleStrQ, lineEnd, unclosedMemo, arena,
    commentKey: inLineComment ? 1 : 0,
    valStack: [], opStack: [],
    frameStack: [{ kind: "root", opBase: 0, valBase: 0, allowNl: allowRhsNewlines && !inLineComment, allowWalrus: false, aborted: false, compPhase: "none" }],
    cur: rhsStart, expectOperand: true, lastAtomWasStrLiteral: false, prevStrWasEscaped: false, hitUnclosedStr: -1,
  }
  const { valStack, opStack, frameStack } = st
  let iterGuard = 0
  const maxIters = (scanLimit - rhsStart + 4) * 4
  while (iterGuard++ < maxIters) {
    const frame = frameStack[frameStack.length - 1]!
    const tok = lexNextRhsToken(text, st.cur, frame.allowNl, scanLimit, escapedOnly, outerQuote, lineStrQ, lineEnd, inLineComment, unclosedMemo)
    if (tok.kind === "UNCLOSED_STR") {
      st.hitUnclosedStr = tok.contentStart
      break
    }
    const opStep = handleAbortedOrOperandToken(st, frame, tok)
    if (opStep === "continue") continue
    if (opStep === "break") break
    if (tok.kind === "DELIM") {
      const delimStep = handleDelimToken(st, frame, tok)
      if (delimStep === "continue") continue
      if (delimStep === "break") break
      if (typeof delimStep === "object") return delimStep.value
    }
    if (tok.kind === "STR" && st.lastAtomWasStrLiteral) {
      if (escapedOnly || st.prevStrWasEscaped || tok.quoteKind.startsWith("\\") || tok.quoteKind === tripleStrQ) {
        break
      }
      if (frameStack.length === 1 && allowRhsNewlines) {
        const afterAdj = skipInlineWs(text, tok.matchEnd, true, scanLimit)
        if (afterAdj < scanLimit && text[afterAdj] === ":") break
      }
      st.cur = tok.end
      const a = popVal(st, frame.valBase)
      valStack.push(evalPlus(arena, text, a, strTokToVal(st, tok), inLineComment))
      st.expectOperand = false
      st.lastAtomWasStrLiteral = true
      st.prevStrWasEscaped = tok.quoteKind.startsWith("\\")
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
      reduceOps(st, frame.opBase, frame.valBase, rightAssoc ? prec + 1 : prec)
      opStack.push({ op, prec, unary: false })
      st.cur = tok.end
      st.expectOperand = true
      st.lastAtomWasStrLiteral = false
      continue
    }

    if (tok.kind === "KW") {
      if (tok.word === "in") {
        reduceOps(st, frame.opBase, frame.valBase, PREC_CMP)
        opStack.push({ op: "cmp", prec: PREC_CMP, unary: false })
        st.cur = tok.end
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        continue
      }
      if (tok.word === "is") {
        let endPos = tok.end
        const nextTok = lexNextRhsToken(text, tok.end, frame.allowNl, scanLimit, escapedOnly, outerQuote, lineStrQ, lineEnd, inLineComment, unclosedMemo)
        if (nextTok.kind === "KW" && nextTok.word === "not") endPos = nextTok.end
        reduceOps(st, frame.opBase, frame.valBase, PREC_CMP)
        opStack.push({ op: "cmp", prec: PREC_CMP, unary: false })
        st.cur = endPos
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        continue
      }
      if (tok.word === "not") {
        const nextTok = lexNextRhsToken(text, tok.end, frame.allowNl, scanLimit, escapedOnly, outerQuote, lineStrQ, lineEnd, inLineComment, unclosedMemo)
        if (nextTok.kind === "KW" && nextTok.word === "in") {
          reduceOps(st, frame.opBase, frame.valBase, PREC_CMP)
          opStack.push({ op: "cmp", prec: PREC_CMP, unary: false })
          st.cur = nextTok.end
          st.expectOperand = true
          st.lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      if (tok.word === "and") {
        reduceOps(st, frame.opBase, frame.valBase, PREC_AND)
        opStack.push({ op: "and", prec: PREC_AND, unary: false })
        st.cur = tok.end
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        continue
      }
      if (tok.word === "or") {
        reduceOps(st, frame.opBase, frame.valBase, PREC_OR)
        opStack.push({ op: "or", prec: PREC_OR, unary: false })
        st.cur = tok.end
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        continue
      }
      if (tok.word === "if") {
        if (frame.compPhase === "iter" || frame.compPhase === "filter") {
          reduceOps(st, frame.opBase, frame.valBase, 0)
          const hasV = valStack.length > frame.valBase
          const v = hasV ? popVal(st, frame.valBase) : ZERO_OTHER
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
          st.cur = tok.end
          st.expectOperand = true
          st.lastAtomWasStrLiteral = false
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
        reduceOps(st, frame.opBase, frame.valBase, PREC_TERNARY + 1)
        const trueVal = popVal(st, frame.valBase)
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
        st.cur = tok.end
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        continue
      }
      if (tok.word === "else") {
        if (frame.kind === "ternary_cond") {
          reduceOps(st, frame.opBase, frame.valBase, 0)
          const hasCondVal = valStack.length > frame.valBase
          const condVal = hasCondVal ? popVal(st, frame.valBase) : ZERO_OTHER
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
          st.cur = tok.end
          st.expectOperand = true
          st.lastAtomWasStrLiteral = false
          continue
        }
        if (frame.kind === "ternary_else" || frame.kind === "lambda_body") {
          finishExpressionFrame(st)
          continue
        }
        break
      }
      if (tok.word === "for") {
        if (frame.kind === "ternary_cond" || frame.kind === "ternary_else" || frame.kind === "lambda_body") {
          finishExpressionFrame(st)
          continue
        }
        if (
          (frame.kind === "group" || frame.kind === "call") &&
          (frame.compPhase === "none" || frame.compPhase === "iter" || frame.compPhase === "filter")
        ) {
          reduceOps(st, frame.opBase, frame.valBase, 0)
          const hasV = valStack.length > frame.valBase
          const v = hasV ? popVal(st, frame.valBase) : ZERO_OTHER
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
          st.cur = tok.end
          st.expectOperand = true
          st.lastAtomWasStrLiteral = false
          continue
        }
        break
      }
      break
    }

    break
  }
  const finalVal = unwindAll(st)
  return { val: finalVal, unclosedStrResumePos: st.hitUnclosedStr }
}