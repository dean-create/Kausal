import { canBeIntMultiplier, evalSubscriptResult, joinBranch, numBounds, promoteForBranch } from "./secret-expr-ops"
import { ZERO_OTHER, arenaPair, clearGroupingProps, isUnknownOtherContainer, mergeDepthIntInfo, packCtorArg, packGroupElem, shiftDepthUp } from "./secret-expr-val"
import { closeContainerFrame, finishExpressionFrame, matchingDelim } from "./secret-rhs-frames"
import { type CtrlFrame, PREC_WALRUS, type RhsTok, lexNextRhsToken } from "./secret-rhs-lexer"
import { type RhsEvalState, type RhsStepResult, popVal } from "./secret-rhs-reduce-arith"
import { reduceOps } from "./secret-rhs-reduce"
import { CONTAINER_CTOR_NAMES, STR_PRESERVING_METHODS, STR_SPLIT_METHODS } from "./secret-types"

export function handleDelimToken(st: RhsEvalState, frame: CtrlFrame, tok: RhsTok): RhsStepResult {
  const { text, scanLimit, escapedOnly, outerQuote, lineStrQ, lineEnd, inLineComment, commentKey, unclosedMemo, arena, valStack, opStack, frameStack } = st
  if (tok.kind === "DELIM") {
    if (tok.ch === "[") {
      const cacheKey = `${tok.start}:${commentKey}`
      const cached = unclosedMemo.parsedGroups.get(cacheKey)
      if (cached && ((cached.closed && cached.endPos <= scanLimit) || (!cached.closed && cached.limit === scanLimit))) {
        st.cur = cached.endPos
        const baseVal = popVal(st, frame.valBase)
        const baseRes = evalSubscriptResult(arena, baseVal, cached.isSlice ?? false)
        const idxHit = cached.indexSelfHitNode ?? -1
        valStack.push(
          idxHit >= 0
            ? {
                ...baseRes,
                selfHitNode: arenaPair(arena, baseRes.selfHitNode, idxHit),
                walrusHitNode: arenaPair(arena, baseRes.walrusHitNode, idxHit),
              }
            : baseRes,
        )
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      st.cur = tok.end
      const baseVal = popVal(st, frame.valBase)
      frameStack.push({
        kind: "subscript",
        openPos: tok.start,
        baseVal,
        indexHitNode: -1,
        isSlice: false,
        opBase: opStack.length,
        valBase: valStack.length,
        allowNl: !inLineComment,
        allowWalrus: false,
        aborted: false,
        compPhase: "none",
      })
      st.expectOperand = true
      st.lastAtomWasStrLiteral = false
      return "continue"
    }
    if (tok.ch === "(") {
      const cacheKey = `${tok.start}:${commentKey}`
      const cached = unclosedMemo.parsedGroups.get(cacheKey)
      if (cached && ((cached.closed && cached.endPos <= scanLimit) || (!cached.closed && cached.limit === scanLimit))) {
        st.cur = cached.endPos
        popVal(st, frame.valBase)
        valStack.push(cached.val)
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      st.cur = tok.end
      const baseVal = popVal(st, frame.valBase)
      const isCtor = baseVal.isBareIdent && baseVal.identName !== null && CONTAINER_CTOR_NAMES.has(baseVal.identName)
      const isDictCtor = baseVal.isBareIdent && baseVal.identName === "dict"
      const isSetCtor = baseVal.isBareIdent && (baseVal.identName === "set" || baseVal.identName === "frozenset")
      const isStrCtor = baseVal.isBareIdent && baseVal.identName === "str"
      frameStack.push({
        kind: "call",
        openPos: tok.start,
        isCtor,
        isDictCtor,
        isSetCtor,
        isStrCtor,
        kwName: null,
        methodReceiver: baseVal.methodReceiver,
        methodReturnKind: baseVal.methodReturnKind,
        elemCount: 0,
        accVal: ZERO_OTHER,
        afterKwEq: false,
        afterDictUnpack: false,
        hasPosUnpack: false,
        hasUnpack: false,
        compPhase: "none",
        compVal: ZERO_OTHER,
        compElemVal: null,
        opBase: opStack.length,
        valBase: valStack.length,
        allowNl: !inLineComment,
        allowWalrus: true,
        aborted: false,
      })
      st.expectOperand = true
      st.lastAtomWasStrLiteral = false
      return "continue"
    }
    if (tok.ch === ".") {
      const attrTok = lexNextRhsToken(text, tok.end, frame.allowNl, scanLimit, escapedOnly, outerQuote, lineStrQ, lineEnd, inLineComment, unclosedMemo)
      if (attrTok.kind === "IDENT" || attrTok.kind === "KW" || attrTok.kind === "STOP_KW") {
        st.cur = attrTok.end
        const baseVal = popVal(st, frame.valBase)
        if (attrTok.kind === "IDENT" && baseVal.kind === "str") {
          const returnKind = STR_PRESERVING_METHODS.has(attrTok.word)
            ? "str"
            : STR_SPLIT_METHODS.has(attrTok.word)
              ? "list"
              : null
          if (returnKind !== null) {
            valStack.push({
              ...ZERO_OTHER,
              methodReceiver: clearGroupingProps(arena, baseVal),
              methodReturnKind: returnKind,
            })
            st.lastAtomWasStrLiteral = false
            return "continue"
          }
        }
        valStack.push(ZERO_OTHER)
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      return "break"
    }
    if (tok.ch === ":=") {
      reduceOps(st, frame.opBase, frame.valBase, PREC_WALRUS + 1)
      const lhs = valStack.length > frame.valBase ? valStack[valStack.length - 1]! : ZERO_OTHER
      if (!frame.allowWalrus || !lhs.isBareIdent || lhs.identName === "True" || lhs.identName === "False" || lhs.identName === "None") {
        if (frameStack.length === 1) {
          valStack.length = 0
          opStack.length = 0
          return { done: true, value: { val: ZERO_OTHER, unclosedStrResumePos: -1 } }
        }
        frame.aborted = true
        st.cur = tok.end
        return "continue"
      }
      st.cur = tok.end
      opStack.push({ op: ":=", prec: PREC_WALRUS, unary: false })
      st.expectOperand = true
      st.lastAtomWasStrLiteral = false
      return "continue"
    }
    if (tok.ch === "=") {
      if (
        frame.kind === "call" &&
        frame.compPhase === "none" &&
        !frame.afterKwEq &&
        opStack.length === frame.opBase &&
        valStack.length === frame.valBase + 1 &&
        valStack[valStack.length - 1]!.isBareIdent
      ) {
        const kwTok = valStack.pop()!
        frame.afterKwEq = true
        frame.kwName = kwTok.identName
        st.cur = tok.end
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (frameStack.length === 1) return "break"
      frame.aborted = true
      st.cur = tok.end
      return "continue"
    }
    if (tok.ch === ":") {
      if (frame.kind === "ternary_cond" || frame.kind === "ternary_else" || frame.kind === "lambda_body") {
        finishExpressionFrame(st)
        return "continue"
      }
      if (frame.kind === "group" && frame.delim === "{" && frame.compPhase === "none" && !frame.afterColon) {
        reduceOps(st, frame.opBase, frame.valBase, 0)
        const hasKey = valStack.length > frame.valBase
        const keyVal = hasKey ? popVal(st, frame.valBase) : ZERO_OTHER
        if (hasKey) {
          if (!keyVal.isPlainStrLiteral) {
            const keyHit = promoteForBranch(arena, keyVal).selfHit
            if (keyHit >= 0) {
              frame.dictKeyHitNode = arenaPair(arena, frame.dictKeyHitNode, keyHit)
            }
            if (keyVal.walrusHitNode >= 0) {
              frame.dictKeyWalrusHitNode = arenaPair(arena, frame.dictKeyWalrusHitNode, keyVal.walrusHitNode)
            }
          }
          const keyIsInt = canBeIntMultiplier(keyVal)
          const keyB = keyIsInt ? numBounds(keyVal) : null
          const keyShifted = shiftDepthUp(keyIsInt, keyB, keyVal.elemIntDepthMask, keyVal.elemBounds)
          const dkMerged = mergeDepthIntInfo(frame.dictKeyIntDepthMask, frame.dictKeyBounds, keyShifted.mask, keyShifted.bounds)
          frame.dictKeyIntDepthMask = dkMerged.mask
          frame.dictKeyBounds = dkMerged.bounds
          const keyUnk = keyVal.hasUnknownOther || isUnknownOtherContainer(keyVal)
          const keyIsList0 = keyVal.kind === "list" || keyVal.mayBeList || keyUnk
          const keyIsSet0 = keyVal.kind === "set" || keyVal.mayBeSet || keyUnk
          frame.dictKeyListDepthMask = (frame.dictKeyListDepthMask | (((keyVal.elemListDepthMask << 1) >>> 0) | (keyIsList0 ? 1 : 0))) >>> 0
          frame.dictKeySetDepthMask = (frame.dictKeySetDepthMask | (((keyVal.elemSetDepthMask << 1) >>> 0) | (keyIsSet0 ? 1 : 0))) >>> 0
        }
        frame.isDict = true
        frame.afterColon = true
        frame.afterDictUnpack = false
        st.cur = tok.end
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (frame.kind === "subscript") {
        frame.isSlice = true
        reduceOps(st, frame.opBase, frame.valBase, 0)
        if (valStack.length > frame.valBase) {
          const idxPart = valStack.pop()!
          if (idxPart.walrusHitNode >= 0) {
            frame.indexHitNode = arenaPair(arena, frame.indexHitNode, idxPart.walrusHitNode)
          }
        }
        st.cur = tok.end
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      return "break"
    }
    if (tok.ch === ",") {
      if (frame.kind === "ternary_cond" || frame.kind === "ternary_else" || frame.kind === "lambda_body") {
        finishExpressionFrame(st)
        return "continue"
      }
      if (frame.kind === "group" && frame.compPhase === "none") {
        reduceOps(st, frame.opBase, frame.valBase, 0)
        const hasElem = valStack.length > frame.valBase
        const rawElem = hasElem ? popVal(st, frame.valBase) : ZERO_OTHER
        const elem = packGroupElem(arena, rawElem)
        if (!frame.isDict && !frame.hasUnpack && (frame.delim === "(" || frame.delim === "[") && hasElem) {
          if (frame.elemCount === 0) {
            frame.firstPairPacked = elem
          } else if (frame.elemCount === 1 && frame.firstPairPacked !== null) {
            frame.secondPairPacked = elem
          } else {
            frame.firstPairPacked = null
            frame.secondPairPacked = null
          }
        } else {
          frame.firstPairPacked = null
          frame.secondPairPacked = null
        }
        if (!frame.isDict || frame.afterColon || frame.afterDictUnpack || frame.elemCount === 0) {
          frame.accVal = frame.elemCount === 0 ? elem : joinBranch(arena, frame.accVal, elem)
          if (
            frame.afterDictUnpack &&
            (rawElem.dictKeyIntDepthMask !== 0 || rawElem.dictKeyListDepthMask !== 0 || rawElem.dictKeySetDepthMask !== 0)
          ) {
            const dkMerged = mergeDepthIntInfo(frame.dictKeyIntDepthMask, frame.dictKeyBounds, rawElem.dictKeyIntDepthMask, rawElem.dictKeyBounds)
            frame.dictKeyIntDepthMask = dkMerged.mask
            frame.dictKeyBounds = dkMerged.bounds
            frame.dictKeyListDepthMask = (frame.dictKeyListDepthMask | rawElem.dictKeyListDepthMask) >>> 0
            frame.dictKeySetDepthMask = (frame.dictKeySetDepthMask | rawElem.dictKeySetDepthMask) >>> 0
          }
        }
        frame.elemCount++
        frame.afterColon = false
        frame.afterDictUnpack = false
        st.cur = tok.end
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (frame.kind === "call" && frame.compPhase === "none") {
        reduceOps(st, frame.opBase, frame.valBase, 0)
        const hasArg = valStack.length > frame.valBase
        const rawArg = hasArg ? popVal(st, frame.valBase) : ZERO_OTHER
        if (frame.isCtor && hasArg) {
          const isDictUnpack = frame.isDictCtor && frame.afterDictUnpack
          const isSinglePos = !frame.afterKwEq && !isDictUnpack && (frame.elemCount === 0 || frame.hasPosUnpack)
          const packed = packCtorArg(arena, rawArg, frame.isDictCtor, isSinglePos, isDictUnpack)
          frame.accVal = frame.elemCount === 0 ? packed : joinBranch(arena, frame.accVal, packed)
        } else if (
          frame.isStrCtor &&
          hasArg &&
          ((!frame.afterKwEq && frame.elemCount === 0) || (frame.afterKwEq && frame.kwName === "object"))
        ) {
          frame.accVal = clearGroupingProps(arena, rawArg)
        }
        frame.elemCount++
        frame.afterKwEq = false
        frame.afterDictUnpack = false
        frame.kwName = null
        st.cur = tok.end
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (frame.kind === "subscript") {
        frame.isSlice = true
        reduceOps(st, frame.opBase, frame.valBase, 0)
        if (valStack.length > frame.valBase) {
          const idxPart = valStack.pop()!
          if (idxPart.walrusHitNode >= 0) {
            frame.indexHitNode = arenaPair(arena, frame.indexHitNode, idxPart.walrusHitNode)
          }
        }
        st.cur = tok.end
        st.expectOperand = true
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      return "break"
    }
    if (tok.ch === ")" || tok.ch === "]" || tok.ch === "}") {
      if (frame.kind === "ternary_cond" || frame.kind === "ternary_else" || frame.kind === "lambda_body") {
        finishExpressionFrame(st)
        return "continue"
      }
      if ((frame.kind === "group" || frame.kind === "call" || frame.kind === "subscript") && matchingDelim(st, frame, tok.ch)) {
        st.cur = tok.end
        frameStack.pop()
        const res = closeContainerFrame(st, frame, true, tok.end)
        valStack.push(res)
        st.expectOperand = false
        st.lastAtomWasStrLiteral = false
        return "continue"
      }
      if (frameStack.length === 1) return "break"
      let ancestorIdx = -1
      for (let idx = frameStack.length - 1; idx >= 1; idx--) {
        if (matchingDelim(st, frameStack[idx]!, tok.ch)) {
          ancestorIdx = idx
          break
        }
      }
      if (ancestorIdx < 0) return "break"
      while (frameStack.length - 1 > ancestorIdx) {
        const top = frameStack[frameStack.length - 1]!
        if (top.kind === "ternary_cond" || top.kind === "ternary_else" || top.kind === "lambda_body") {
          finishExpressionFrame(st)
        } else if (top.kind === "lambda_params") {
          opStack.length = top.opBase
          valStack.length = top.valBase
          frameStack.pop()
          valStack.push(ZERO_OTHER)
          st.expectOperand = false
        } else if (top.kind !== "root") {
          frameStack.pop()
          const res = closeContainerFrame(st, top, false, tok.start)
          valStack.push(res)
          st.expectOperand = false
        } else {
          break
        }
      }
      return "continue"
    }
    return "break"
  }
  return "fallthrough"
}