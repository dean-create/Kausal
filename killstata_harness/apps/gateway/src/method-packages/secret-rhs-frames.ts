import { evalSubscriptResult, joinBranch, promoteForBranch } from "./secret-expr-ops"
import { ZERO_OTHER, ZERO_STR, arenaPair, clearGroupingProps, copyContainerMeta, makePairElems, mergeDepthIntInfo, packCtorArg, packGroupElem } from "./secret-expr-val"
import { type CtrlFrame, type RhsTok } from "./secret-rhs-lexer"
import { type RhsEvalState, popVal } from "./secret-rhs-reduce-arith"
import { reduceOps } from "./secret-rhs-reduce"
import { type AbortedGroupEntry, type ExprKind, type ExprVal, type PairElems } from "./secret-types"

export function finishExpressionFrame(st: RhsEvalState): void {
  const { scanLimit, unclosedMemo, arena, valStack, opStack, frameStack } = st
  const f = frameStack[frameStack.length - 1]!
  if (f.kind === "ternary_cond") {
    const prev = unclosedMemo.failedTernaryIf.get(f.afterIfPos) ?? -1
    if (scanLimit > prev) unclosedMemo.failedTernaryIf.set(f.afterIfPos, scanLimit)
    if (st.expectOperand && opStack.length > f.opBase) opStack.pop()
    reduceOps(st, f.opBase, f.valBase, 0)
    const hasCondVal = valStack.length > f.valBase
    const condVal = hasCondVal ? popVal(st, f.valBase) : ZERO_OTHER
    valStack.length = f.valBase
    frameStack.pop()
    const condHit = hasCondVal ? promoteForBranch(arena, condVal).selfHit : -1
    const condWalrus = hasCondVal ? condVal.walrusHitNode : -1
    valStack.push(
      condHit >= 0 || condWalrus >= 0
        ? {
            ...f.trueVal,
            selfHitNode: arenaPair(arena, f.trueVal.selfHitNode, condHit),
            walrusHitNode: arenaPair(arena, f.trueVal.walrusHitNode, condWalrus),
          }
        : f.trueVal,
    )
    st.expectOperand = false
    st.lastAtomWasStrLiteral = false
    return
  }
  if (f.kind === "ternary_else") {
    if (st.expectOperand && opStack.length > f.opBase) opStack.pop()
    reduceOps(st, f.opBase, f.valBase, 0)
    const falseVal = popVal(st, f.valBase)
    valStack.length = f.valBase
    frameStack.pop()
    valStack.push(joinBranch(arena, f.trueVal, falseVal))
    st.expectOperand = false
    st.lastAtomWasStrLiteral = false
    return
  }
  if (f.kind === "lambda_body") {
    if (st.expectOperand && opStack.length > f.opBase) opStack.pop()
    opStack.length = f.opBase
    valStack.length = f.valBase
    frameStack.pop()
    valStack.push(ZERO_OTHER)
    st.expectOperand = false
    st.lastAtomWasStrLiteral = false
  }
}

export function closeContainerFrame(st: RhsEvalState, f: Extract<CtrlFrame, { kind: "group" | "call" | "subscript" }>, closed: boolean, endPos: number): ExprVal {
  const { scanLimit, commentKey, unclosedMemo, arena, valStack, opStack } = st
  if (f.aborted) {
    opStack.length = f.opBase
    valStack.length = f.valBase
    const key = `${f.openPos}:${commentKey}`
    const entry: AbortedGroupEntry = { endPos, limit: scanLimit, closed }
    const existing = unclosedMemo.abortedGroups.get(key)
    if (!existing || (!existing.closed && (closed || scanLimit > existing.limit))) {
      unclosedMemo.abortedGroups.set(key, entry)
    }
    return ZERO_OTHER
  }

  if (st.expectOperand && opStack.length > f.opBase) opStack.pop()
  reduceOps(st, f.opBase, f.valBase, 0)
  const hasVal = valStack.length > f.valBase
  const tailVal = hasVal ? popVal(st, f.valBase) : ZERO_OTHER
  valStack.length = f.valBase

  let res: ExprVal = ZERO_OTHER
  let subscriptIndexHit = -1
  if (f.kind === "subscript") {
    subscriptIndexHit = arenaPair(arena, f.indexHitNode, tailVal.walrusHitNode)
    const baseRes = evalSubscriptResult(arena, f.baseVal, f.isSlice)
    res = subscriptIndexHit >= 0
      ? {
          ...baseRes,
          selfHitNode: arenaPair(arena, baseRes.selfHitNode, subscriptIndexHit),
          walrusHitNode: arenaPair(arena, baseRes.walrusHitNode, subscriptIndexHit),
        }
      : baseRes
  } else if (f.kind === "call") {
    if (f.isCtor) {
      const outKind: ExprKind = f.isDictCtor ? "dict" : f.isSetCtor ? "set" : "list"
      if (f.compPhase !== "none") {
        const joined = f.compPhase === "iter" && hasVal ? joinBranch(arena, f.compVal, tailVal) : f.compVal
        const cleanedJoined = clearGroupingProps(arena, joined)
        const compElem = f.compElemVal ?? ZERO_OTHER
        const elemPacked = f.isDictCtor
          ? packCtorArg(arena, packGroupElem(arena, compElem), true, true)
          : packGroupElem(arena, compElem)
        const filterHit = f.compPhase === "filter" && hasVal ? promoteForBranch(arena, tailVal).selfHit : -1
        const filterWalrusHit = f.compPhase === "filter" && hasVal ? tailVal.walrusHitNode : -1
        res = {
          ...cleanedJoined,
          selfHitNode: arenaPair(arena, cleanedJoined.selfHitNode, filterHit),
          walrusHitNode: arenaPair(arena, cleanedJoined.walrusHitNode, filterWalrusHit),
          kind: outKind,
          intVal: null,
          mulIntMin: null,
          mulIntMax: null,
          noStrMul: false,
          mayBeInt: false,
          mayBeList: outKind === "list",
          mayBeDict: outKind === "dict",
          mayBeSet: outKind === "set",
          hasUnknownOther: false,
          elemIntDepthMask: elemPacked.elemIntDepthMask,
          elemBounds: elemPacked.elemBounds,
          elemListDepthMask: elemPacked.elemListDepthMask,
          elemDictDepthMask: elemPacked.elemDictDepthMask,
          elemSetDepthMask: elemPacked.elemSetDepthMask,
          dictKeyIntDepthMask: elemPacked.dictKeyIntDepthMask,
          dictKeyBounds: elemPacked.dictKeyBounds,
          dictKeyListDepthMask: elemPacked.dictKeyListDepthMask,
          dictKeySetDepthMask: elemPacked.dictKeySetDepthMask,
          elemPairElems: f.isDictCtor ? null : elemPacked.elemPairElems,
        }
      } else {
        let acc = f.accVal
        if (hasVal) {
          const isDictUnpack = f.isDictCtor && f.afterDictUnpack
          const isSinglePos = !f.afterKwEq && !isDictUnpack && (f.elemCount === 0 || f.hasPosUnpack)
          const packed = packCtorArg(arena, tailVal, f.isDictCtor, isSinglePos, isDictUnpack)
          acc = f.elemCount === 0 ? packed : joinBranch(arena, acc, packed)
        }
        const ctorTruth = !f.hasUnpack
          ? !hasVal && f.elemCount === 0
            ? false
            : f.isDictCtor && f.afterKwEq
              ? true
              : null
          : null
        res = {
          ...acc,
          kind: outKind,
          intVal: null,
          mulIntMin: null,
          mulIntMax: null,
          noStrMul: false,
          mayBeInt: false,
          constTruth: ctorTruth,
          mayBeList: outKind === "list",
          mayBeDict: outKind === "dict",
          mayBeSet: outKind === "set",
          hasUnknownOther: false,
        }
      }
    } else if (f.isStrCtor) {
      if (f.compPhase !== "none") {
        res = ZERO_OTHER
      } else {
        let strArg = f.accVal
        if (hasVal && ((!f.afterKwEq && f.elemCount === 0) || (f.afterKwEq && f.kwName === "object"))) {
          strArg = clearGroupingProps(arena, tailVal)
        }
        const emptyStrCall = !hasVal && f.elemCount === 0 && !f.hasUnpack
        res = strArg.kind === "str" || strArg.units > 0 || strArg.selfHitNode >= 0 || strArg.condSpanNode >= 0
          ? { ...strArg, kind: "str" }
          : emptyStrCall
            ? { ...ZERO_STR, constTruth: false }
            : ZERO_OTHER
      }
    } else if (f.methodReceiver !== null && f.methodReturnKind !== null) {
      res = {
        ...f.methodReceiver,
        kind: f.methodReturnKind,
        intVal: null,
        mulIntMin: null,
        mulIntMax: null,
        mayBeInt: false,
        isPlainStrLiteral: false,
        noStrMul: false,
        mayBeList: f.methodReturnKind === "list",
        mayBeDict: false,
        mayBeSet: false,
        hasUnknownOther: false,
        elemIntDepthMask: 0,
        elemBounds: null,
        elemListDepthMask: 0,
        elemDictDepthMask: 0,
        elemSetDepthMask: 0,
        dictKeyIntDepthMask: 0,
        dictKeyBounds: null,
        dictKeyListDepthMask: 0,
        dictKeySetDepthMask: 0,
        pairElems: null,
        elemPairElems: null,
        methodReceiver: null,
        methodReturnKind: null,
      }
    } else {
      res = ZERO_OTHER
    }
  } else {
    if (f.compPhase !== "none") {
      const joined = f.compPhase === "iter" && hasVal ? joinBranch(arena, f.compVal, tailVal) : f.compVal
      const cleanedJoined = clearGroupingProps(arena, joined)
      const elemPacked = packGroupElem(arena, f.compElemVal ?? ZERO_OTHER)
      const filterHit = f.compPhase === "filter" && hasVal ? promoteForBranch(arena, tailVal).selfHit : -1
      const filterWalrusHit = f.compPhase === "filter" && hasVal ? tailVal.walrusHitNode : -1
      const outKind: ExprKind = f.delim === "{" ? (f.isDict ? "dict" : "set") : "list"
      const compDk = outKind === "dict"
        ? mergeDepthIntInfo(elemPacked.dictKeyIntDepthMask, elemPacked.dictKeyBounds, f.dictKeyIntDepthMask, f.dictKeyBounds)
        : { mask: elemPacked.dictKeyIntDepthMask, bounds: elemPacked.dictKeyBounds }
      res = {
        ...cleanedJoined,
        selfHitNode: arenaPair(arena, arenaPair(arena, cleanedJoined.selfHitNode, filterHit), f.dictKeyHitNode),
        walrusHitNode: arenaPair(arena, arenaPair(arena, cleanedJoined.walrusHitNode, filterWalrusHit), f.dictKeyWalrusHitNode),
        kind: outKind,
        intVal: null,
        mulIntMin: null,
        mulIntMax: null,
        noStrMul: false,
        mayBeInt: false,
        mayBeList: outKind === "list",
        mayBeDict: outKind === "dict",
        mayBeSet: outKind === "set",
        hasUnknownOther: false,
        elemIntDepthMask: elemPacked.elemIntDepthMask,
        elemBounds: elemPacked.elemBounds,
        elemListDepthMask: elemPacked.elemListDepthMask,
        elemDictDepthMask: elemPacked.elemDictDepthMask,
        elemSetDepthMask: elemPacked.elemSetDepthMask,
        dictKeyIntDepthMask: compDk.mask,
        dictKeyBounds: compDk.bounds,
        dictKeyListDepthMask: outKind === "dict" ? ((elemPacked.dictKeyListDepthMask | f.dictKeyListDepthMask) >>> 0) : elemPacked.dictKeyListDepthMask,
        dictKeySetDepthMask: outKind === "dict" ? ((elemPacked.dictKeySetDepthMask | f.dictKeySetDepthMask) >>> 0) : elemPacked.dictKeySetDepthMask,
        elemPairElems: outKind === "dict" ? null : elemPacked.elemPairElems,
      }
    } else if (f.delim === "(" && f.elemCount === 0) {
      if (hasVal) {
        const cleaned = clearGroupingProps(arena, tailVal)
        if (tailVal.intVal !== null) cleaned.intVal = tailVal.intVal
        if (tailVal.mulIntMin !== null) cleaned.mulIntMin = tailVal.mulIntMin
        if (tailVal.mulIntMax !== null) cleaned.mulIntMax = tailVal.mulIntMax
        if (tailVal.noStrMul) cleaned.noStrMul = true
        if (tailVal.mayBeInt) cleaned.mayBeInt = true
        if (tailVal.constTruth !== null) cleaned.constTruth = tailVal.constTruth
        copyContainerMeta(cleaned, tailVal)
        res = cleaned
      } else {
        res = { ...ZERO_OTHER, kind: "list", mayBeList: true, constTruth: false }
      }
    } else {
      let acc = f.accVal
      let dkMask = f.dictKeyIntDepthMask
      let dkBounds = f.dictKeyBounds
      let dkListMask = f.dictKeyListDepthMask
      let dkSetMask = f.dictKeySetDepthMask
      let pairElems: PairElems | null = null
      if (hasVal && (!f.isDict || f.afterColon || f.afterDictUnpack || f.elemCount === 0)) {
        const elem = packGroupElem(arena, tailVal)
        acc = f.elemCount === 0 ? elem : joinBranch(arena, acc, elem)
        if (
          f.afterDictUnpack &&
          (tailVal.dictKeyIntDepthMask !== 0 || tailVal.dictKeyListDepthMask !== 0 || tailVal.dictKeySetDepthMask !== 0)
        ) {
          const dkMerged = mergeDepthIntInfo(dkMask, dkBounds, tailVal.dictKeyIntDepthMask, tailVal.dictKeyBounds)
          dkMask = dkMerged.mask
          dkBounds = dkMerged.bounds
          dkListMask = (dkListMask | tailVal.dictKeyListDepthMask) >>> 0
          dkSetMask = (dkSetMask | tailVal.dictKeySetDepthMask) >>> 0
        }
        if (!f.isDict && !f.hasUnpack && (f.delim === "(" || f.delim === "[") && f.elemCount === 1 && f.firstPairPacked !== null) {
          pairElems = makePairElems(f.firstPairPacked, elem)
        }
      } else if (!hasVal && !f.isDict && !f.hasUnpack && (f.delim === "(" || f.delim === "[") && f.elemCount === 2 && f.firstPairPacked !== null && f.secondPairPacked !== null) {
        pairElems = makePairElems(f.firstPairPacked, f.secondPairPacked)
      }
      const groupTruth = !f.hasUnpack
        ? !hasVal && f.elemCount === 0
          ? false
          : f.elemCount > 0 || (hasVal && (!f.isDict || f.afterColon))
            ? true
            : null
        : null
      const isDictOut = f.isDict || f.hasDictUnpack || (!hasVal && f.elemCount === 0)
      const outKind: ExprKind = f.delim === "{" ? (isDictOut ? "dict" : "set") : "list"
      const finalDk = outKind === "dict"
        ? mergeDepthIntInfo(acc.dictKeyIntDepthMask, acc.dictKeyBounds, dkMask, dkBounds)
        : { mask: acc.dictKeyIntDepthMask, bounds: acc.dictKeyBounds }
      res = {
        ...acc,
        selfHitNode: arenaPair(arena, acc.selfHitNode, f.dictKeyHitNode),
        walrusHitNode: arenaPair(arena, acc.walrusHitNode, f.dictKeyWalrusHitNode),
        kind: outKind,
        intVal: null,
        mulIntMin: null,
        mulIntMax: null,
        noStrMul: false,
        mayBeInt: false,
        constTruth: groupTruth,
        mayBeList: outKind === "list",
        mayBeDict: outKind === "dict",
        mayBeSet: outKind === "set",
        hasUnknownOther: false,
        dictKeyIntDepthMask: finalDk.mask,
        dictKeyBounds: finalDk.bounds,
        dictKeyListDepthMask: outKind === "dict" ? ((acc.dictKeyListDepthMask | dkListMask) >>> 0) : acc.dictKeyListDepthMask,
        dictKeySetDepthMask: outKind === "dict" ? ((acc.dictKeySetDepthMask | dkSetMask) >>> 0) : acc.dictKeySetDepthMask,
        pairElems,
        elemPairElems: outKind === "dict" ? null : acc.elemPairElems,
      }
    }
  }

  const key = `${f.openPos}:${commentKey}`
  const existing = unclosedMemo.parsedGroups.get(key)
  if (!existing || (!existing.closed && (closed || scanLimit > existing.limit))) {
    unclosedMemo.parsedGroups.set(key, {
      endPos,
      limit: scanLimit,
      closed,
      val: res,
      ...(f.kind === "subscript" ? { indexSelfHitNode: subscriptIndexHit, isSlice: f.isSlice } : {}),
    })
  }
  return res
}

export function unwindAll(st: RhsEvalState): ExprVal {
  const { scanLimit, valStack, opStack, frameStack } = st
  while (frameStack.length > 1) {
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
      const res = closeContainerFrame(st, top, false, scanLimit)
      valStack.push(res)
      st.expectOperand = false
    } else {
      break
    }
  }
  const root = frameStack[0]!
  if (st.expectOperand && opStack.length > root.opBase) opStack.pop()
  reduceOps(st, root.opBase, root.valBase, 0)
  const finalVal = popVal(st, root.valBase)
  valStack.length = 0
  opStack.length = 0
  return finalVal
}

export function strTokToVal(st: RhsEvalState, t: Extract<RhsTok, { kind: "STR" }>): ExprVal {

  if (t.isMask) {
    return {
      ...ZERO_STR,
      constTruth: true,
      segRun: {
        quoteStart: t.quoteStart,
        contentStart: t.contentStart,
        contentEnd: t.contentEnd,
        matchEnd: t.matchEnd,
        kind: t.quoteKind,
        units: 0,
        allMasked: true,
      },
    }
  }
  return {
    ...ZERO_STR,
    units: t.units,
    nonCondUnits: t.units,
    minNonCondUnits: t.units,
    unhitUnits: t.units,
    isPlainStrLiteral: true,
    constTruth: t.hasDynamicInterp ? (t.staticUnits > 0 ? true : null) : t.units > 0,
    segRun: {
      quoteStart: t.quoteStart,
      contentStart: t.contentStart,
      contentEnd: t.contentEnd,
      matchEnd: t.matchEnd,
      kind: t.quoteKind,
      units: t.units,
      allMasked: false,
    },
  }
}

export function trySkipAbortedGroup(st: RhsEvalState, openPos: number): boolean {
  const { scanLimit, commentKey, unclosedMemo } = st
  const cacheKey = `${openPos}:${commentKey}`
  const cachedA = unclosedMemo.abortedGroups.get(cacheKey)
  if (cachedA) {
    if (cachedA.closed && cachedA.endPos <= scanLimit) {
      st.cur = cachedA.endPos
      return true
    }
    if (!cachedA.closed && cachedA.limit >= scanLimit) {
      st.cur = Math.min(cachedA.endPos, scanLimit)
      return true
    }
  }
  const cachedP = unclosedMemo.parsedGroups.get(cacheKey)
  if (cachedP) {
    if (cachedP.closed && cachedP.endPos <= scanLimit) {
      st.cur = cachedP.endPos
      return true
    }
    if (!cachedP.closed && cachedP.limit >= scanLimit) {
      st.cur = Math.min(cachedP.endPos, scanLimit)
      return true
    }
  }
  return false
}

export function matchingDelim(st: RhsEvalState, f: CtrlFrame, closeCh: ")" | "]" | "}"): boolean {
  if (f.kind === "group") return (f.delim === "(" && closeCh === ")") || (f.delim === "[" && closeCh === "]") || (f.delim === "{" && closeCh === "}")
  if (f.kind === "call") return closeCh === ")"
  if (f.kind === "subscript") return closeCh === "]"
  return false
}