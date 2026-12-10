import { ZERO_OTHER } from "./secret-expr-val"
import { closeContainerFrame, finishExpressionFrame, matchingDelim, strTokToVal, trySkipAbortedGroup } from "./secret-rhs-frames"
import { type CtrlFrame, PREC_NOT, PREC_UNARY, type RhsTok } from "./secret-rhs-lexer"
import { type RhsEvalState, type RhsStepResult } from "./secret-rhs-reduce-arith"

export function handleAbortedOrOperandToken(st: RhsEvalState, frame: CtrlFrame, tok: RhsTok): RhsStepResult {
  const { scanLimit, inLineComment, commentKey, unclosedMemo, valStack, opStack, frameStack } = st
  if (frame.aborted) {
    if (tok.kind === "EOF") return "break"
    if (tok.kind === "DELIM" && (tok.ch === "(" || tok.ch === "[" || tok.ch === "{")) {
      if (trySkipAbortedGroup(st, tok.start)) return "continue"
      st.cur = tok.end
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
      return "continue"
    }
    if (tok.kind === "DELIM" && (tok.ch === ")" || tok.ch === "]" || tok.ch === "}")) {
      if (matchingDelim(st, frame, tok.ch)) {
        st.cur = tok.end
        frameStack.pop()
        const res = closeContainerFrame(st, frame as Extract<CtrlFrame, { kind: "group" | "call" | "subscript" }>, true, tok.end)
        valStack.push(res)
        st.expectOperand = false
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      return "break"
    }
    st.cur = tok.end
    return "continue"
  }

  if (frame.kind === "lambda_params") {
    if (tok.kind === "EOF") return "break"
    if (tok.kind === "DELIM" && tok.ch === ":") {
      st.cur = tok.end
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
      st.expectOperand = true
      st.lastAtomWasStrLiteral = false
      return "continue"
    }
    if (tok.kind === "DELIM" && (tok.ch === "(" || tok.ch === "[" || tok.ch === "{")) {
      if (trySkipAbortedGroup(st, tok.start)) return "continue"
      st.cur = tok.end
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
      return "continue"
    }
    if (tok.kind === "DELIM" && (tok.ch === ")" || tok.ch === "]" || tok.ch === "}")) {
      let matchIdx = -1
      for (let idx = frameStack.length - 1; idx >= 1; idx--) {
        if (matchingDelim(st, frameStack[idx]!, tok.ch)) {
          matchIdx = idx
          break
        }
      }
      if (matchIdx < 0) return "break"
      opStack.length = frame.opBase
      valStack.length = frame.valBase
      frameStack.pop()
      valStack.push(ZERO_OTHER)
      st.expectOperand = false
      st.lastAtomWasStrLiteral = false
      return "continue"
    }
    st.cur = tok.end
    return "continue"
  }

  if (frame.compPhase === "target") {
    if (tok.kind === "EOF") return "break"
    if (tok.kind === "KW" && tok.word === "in") {
      st.cur = tok.end
      opStack.length = frame.opBase
      valStack.length = frame.valBase
      frame.compPhase = "iter"
      frame.allowWalrus = false
      st.expectOperand = true
      st.lastAtomWasStrLiteral = false
      return "continue"
    }
    if (tok.kind === "DELIM" && (tok.ch === "(" || tok.ch === "[" || tok.ch === "{")) {
      if (trySkipAbortedGroup(st, tok.start)) return "continue"
      st.cur = tok.end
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
      return "continue"
    }
    if (tok.kind === "DELIM" && (tok.ch === ")" || tok.ch === "]" || tok.ch === "}")) {
      if (matchingDelim(st, frame, tok.ch)) {
        st.cur = tok.end
        frameStack.pop()
        const res = closeContainerFrame(st, frame, true, tok.end)
        valStack.push(res)
        st.expectOperand = false
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      return "break"
    }
    st.cur = tok.end
    return "continue"
  }

  if (st.expectOperand) {
    if (tok.kind === "STR") {
      st.cur = tok.end
      valStack.push(strTokToVal(st, tok))
      st.expectOperand = false
      st.lastAtomWasStrLiteral = true
      st.prevStrWasEscaped = tok.quoteKind.startsWith("\\")
      return "continue"
    }
    if (tok.kind === "INT") {
      st.cur = tok.end
      valStack.push({ ...ZERO_OTHER, intVal: tok.val })
      st.expectOperand = false
      st.lastAtomWasStrLiteral = false
      return "continue"
    }
    if (tok.kind === "NUM") {
      st.cur = tok.end
      valStack.push({ ...ZERO_OTHER, noStrMul: true, constTruth: tok.constTruth })
      st.expectOperand = false
      st.lastAtomWasStrLiteral = false
      return "continue"
    }
    if (tok.kind === "IDENT") {
      st.cur = tok.end
      valStack.push({ ...ZERO_OTHER, isBareIdent: true, identName: tok.word })
      st.expectOperand = false
      st.lastAtomWasStrLiteral = false
      return "continue"
    }
    if (tok.kind === "KW") {
      if (tok.word === "True") {
        st.cur = tok.end
        valStack.push({ ...ZERO_OTHER, intVal: 1 })
        st.expectOperand = false
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (tok.word === "False") {
        st.cur = tok.end
        valStack.push({ ...ZERO_OTHER, intVal: 0 })
        st.expectOperand = false
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (tok.word === "None") {
        st.cur = tok.end
        valStack.push({ ...ZERO_OTHER, noStrMul: true, constTruth: false })
        st.expectOperand = false
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (tok.word === "not") {
        st.cur = tok.end
        opStack.push({ op: "not", prec: PREC_NOT, unary: true })
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (tok.word === "await") {
        st.cur = tok.end
        opStack.push({ op: "unary_other", prec: PREC_UNARY, unary: true })
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (tok.word === "lambda") {
        st.cur = tok.end
        frameStack.push({
          kind: "lambda_params",
          opBase: opStack.length,
          valBase: valStack.length,
          allowNl: frame.allowNl,
          allowWalrus: false,
          aborted: false,
          compPhase: "none",
        })
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      return "break"
    }
    if (tok.kind === "OP") {
      if (tok.op === "+") {
        st.cur = tok.end
        opStack.push({ op: "unary_plus", prec: PREC_UNARY, unary: true })
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (tok.op === "-") {
        st.cur = tok.end
        opStack.push({ op: "unary_minus", prec: PREC_UNARY, unary: true })
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (tok.op === "~") {
        st.cur = tok.end
        opStack.push({ op: "unary_bitnot", prec: PREC_UNARY, unary: true })
        st.lastAtomWasStrLiteral = false
        return "continue"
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
        st.cur = tok.end
        opStack.push({ op: tok.op === "**" ? "unary_dict_unpack" : "unary_unpack", prec: PREC_UNARY, unary: true })
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      return "break"
    }
    if (tok.kind === "DELIM") {
      if (tok.ch === "(" || tok.ch === "[" || tok.ch === "{") {
        const cacheKey = `${tok.start}:${commentKey}`
        const cached = unclosedMemo.parsedGroups.get(cacheKey)
        if (cached && ((cached.closed && cached.endPos <= scanLimit) || (!cached.closed && cached.limit === scanLimit))) {
          st.cur = cached.endPos
          valStack.push(cached.val)
          st.expectOperand = false
          st.lastAtomWasStrLiteral = false
          return "continue"
        }
        st.cur = tok.end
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
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (tok.ch === ":" && frame.kind === "subscript") {
        frame.isSlice = true
        st.cur = tok.end
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (tok.ch === "," && frame.kind === "subscript") {
        st.cur = tok.end
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (tok.ch === ")" || tok.ch === "]" || tok.ch === "}") {
        if (
          (frame.kind === "group" && matchingDelim(st, frame, tok.ch) && !frame.afterColon && frame.compPhase === "none" && opStack.length === frame.opBase) ||
          (frame.kind === "call" && tok.ch === ")" && !frame.afterKwEq && frame.compPhase === "none" && opStack.length === frame.opBase) ||
          (frame.kind === "subscript" && tok.ch === "]" && opStack.length === frame.opBase)
        ) {
          st.cur = tok.end
          frameStack.pop()
          const res = closeContainerFrame(st, frame, true, tok.end)
          valStack.push(res)
          st.expectOperand = false
          st.lastAtomWasStrLiteral = false
          return "continue"
        }
        if (frameStack.length === 1) return "break"
        if (frame.kind === "ternary_cond" || frame.kind === "ternary_else" || frame.kind === "lambda_body") {
          finishExpressionFrame(st)
          return "continue"
        }
        return "break"
      }
      return "break"
    }
    return "break"
  }
  return "fallthrough"
}