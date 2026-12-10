import { canBeIntMultiplier, evalBoolIntBounds, exprTruth, isNoPayloadOtherOrCmp, joinBranch, mergeDeadBoolBranch, numBounds, promoteForBranch } from "./secret-expr-ops"
import { ZERO_OTHER, ZERO_STR, arenaPair, cloneExprVal, finalizeSegRunInPlace, isUnknownOtherContainer, mergeDepthIntInfo, mergeElemPairElems, mergePairElems } from "./secret-expr-val"
import { type ExprKind, type ExprVal, type SpanArena } from "./secret-types"

export function evalBoolOp(arena: SpanArena, op: "or" | "and", aIn: ExprVal, bIn: ExprVal): ExprVal {
  const ta = exprTruth(aIn)
  if (ta !== null) {
    if (op === "or") {
      return ta ? mergeDeadBoolBranch(arena, aIn, bIn) : mergeDeadBoolBranch(arena, bIn, aIn)
    }
    return ta ? mergeDeadBoolBranch(arena, bIn, aIn) : mergeDeadBoolBranch(arena, aIn, bIn)
  }
  const aHasCmp = aIn.kind === "cmp" || aIn.fromCondCmp
  const bHasCmp = bIn.kind === "cmp" || bIn.fromCondCmp
  if (!aHasCmp && !bHasCmp) {
    if (
      aIn.kind === "other" &&
      bIn.kind === "other" &&
      aIn.units === 0 &&
      bIn.units === 0 &&
      aIn.spanNode < 0 &&
      bIn.spanNode < 0 &&
      aIn.condSpanNode < 0 &&
      bIn.condSpanNode < 0
    ) {
      const selfHitNode = arenaPair(arena, aIn.selfHitNode, bIn.selfHitNode)
      const walrusHitNode = arenaPair(arena, aIn.walrusHitNode, bIn.walrusHitNode)
      const boolRes = evalBoolIntBounds(op, aIn, bIn, "other")
      const elemMerged = mergeDepthIntInfo(aIn.elemIntDepthMask, aIn.elemBounds, bIn.elemIntDepthMask, bIn.elemBounds)
      const dictKeyMerged = mergeDepthIntInfo(aIn.dictKeyIntDepthMask, aIn.dictKeyBounds, bIn.dictKeyIntDepthMask, bIn.dictKeyBounds)
      return {
        ...ZERO_OTHER,
        mulIntMin: boolRes.mulIntMin,
        mulIntMax: boolRes.mulIntMax,
        noStrMul: boolRes.noStrMul,
        constTruth: boolRes.constTruth,
        selfHitNode,
        walrusHitNode,
        elemIntDepthMask: elemMerged.mask,
        elemBounds: elemMerged.bounds,
        mayBeList: aIn.mayBeList || bIn.mayBeList,
        mayBeDict: aIn.mayBeDict || bIn.mayBeDict,
        mayBeSet: aIn.mayBeSet || bIn.mayBeSet,
        hasUnknownOther: aIn.hasUnknownOther || bIn.hasUnknownOther || isUnknownOtherContainer(aIn) || isUnknownOtherContainer(bIn),
        elemListDepthMask: (aIn.elemListDepthMask | bIn.elemListDepthMask) >>> 0,
        elemDictDepthMask: (aIn.elemDictDepthMask | bIn.elemDictDepthMask) >>> 0,
        elemSetDepthMask: (aIn.elemSetDepthMask | bIn.elemSetDepthMask) >>> 0,
        dictKeyIntDepthMask: dictKeyMerged.mask,
        dictKeyBounds: dictKeyMerged.bounds,
        dictKeyListDepthMask: (aIn.dictKeyListDepthMask | bIn.dictKeyListDepthMask) >>> 0,
        dictKeySetDepthMask: (aIn.dictKeySetDepthMask | bIn.dictKeySetDepthMask) >>> 0,
        pairElems: mergePairElems(aIn.pairElems, bIn.pairElems),
        elemPairElems: mergeElemPairElems(aIn, bIn),
      }
    }
    const joined = joinBranch(arena, aIn, bIn)
    const boolRes = evalBoolIntBounds(op, aIn, bIn, joined.kind)
    joined.mayBeInt = boolRes.mayBeInt
    joined.mulIntMin = boolRes.mulIntMin
    joined.mulIntMax = boolRes.mulIntMax
    if (joined.kind === "other") joined.noStrMul = boolRes.noStrMul
    joined.constTruth = boolRes.constTruth
    return joined
  }
  const pa = promoteForBranch(arena, aIn)
  const pb = promoteForBranch(arena, bIn)
  const aMoveToCond = bHasCmp && !aHasCmp && aIn.units < 8 ? pa.remSpan : -1
  const bMoveToCond = aHasCmp && !bHasCmp && bIn.units < 8 ? pb.remSpan : -1
  const remA = aMoveToCond >= 0 ? -1 : pa.remSpan
  const remB = bMoveToCond >= 0 ? -1 : pb.remSpan
  const condNode = arenaPair(arena, arenaPair(arena, pa.remCond, pb.remCond), arenaPair(arena, aMoveToCond, bMoveToCond))
  const aCleared = aIn.kind === "cmp" || aIn.fromCondCmp || aMoveToCond >= 0
  const bCleared = bIn.kind === "cmp" || bIn.fromCondCmp || bMoveToCond >= 0
  const nonCondUnits = Math.max(aCleared ? 0 : aIn.nonCondUnits, bCleared ? 0 : bIn.nonCondUnits)
  const minNonCondUnits = Math.min(aCleared ? 0 : aIn.minNonCondUnits, bCleared ? 0 : bIn.minNonCondUnits)
  const condUnits = Math.max(pa.remCondUnits, pb.remCondUnits, aMoveToCond >= 0 ? pa.remUnhit : 0, bMoveToCond >= 0 ? pb.remUnhit : 0)
  const condSafe = condNode >= 0 && aMoveToCond < 0 && bMoveToCond < 0 && (pa.remCond < 0 || pa.remCondSafe) && (pb.remCond < 0 || pb.remCondSafe)
  const units = Math.max(aIn.units, bIn.units)
  const spanNode = arenaPair(arena, remA, remB)
  const selfHitNode = arenaPair(arena, pa.selfHit, pb.selfHit)
  const fromCondCmp = nonCondUnits === 0 && units > 0 && units < 8 && (aHasCmp || bHasCmp)
  const hasDictOperand =
    (aIn.kind === "dict" || bIn.kind === "dict") &&
    aIn.kind !== "str" &&
    bIn.kind !== "str" &&
    aIn.kind !== "list" &&
    bIn.kind !== "list" &&
    aIn.kind !== "set" &&
    bIn.kind !== "set"
  const hasSetOperand =
    (aIn.kind === "set" || bIn.kind === "set") &&
    aIn.kind !== "str" &&
    bIn.kind !== "str" &&
    aIn.kind !== "list" &&
    bIn.kind !== "list" &&
    aIn.kind !== "dict" &&
    bIn.kind !== "dict"
  const hasListOperand =
    (aIn.kind === "list" || bIn.kind === "list") &&
    aIn.kind !== "str" &&
    bIn.kind !== "str" &&
    aIn.kind !== "dict" &&
    bIn.kind !== "dict" &&
    aIn.kind !== "set" &&
    bIn.kind !== "set"
  const kind: ExprKind =
    aIn.kind === "cmp" && bIn.kind === "cmp"
      ? "cmp"
      : hasDictOperand
        ? "dict"
        : hasSetOperand
          ? "set"
          : hasListOperand
            ? "list"
            : units === 0 && spanNode < 0 && condNode < 0 && aIn.kind !== "str" && bIn.kind !== "str"
              ? "other"
              : "str"
  const boolRes = evalBoolIntBounds(op, aIn, bIn, kind)
  const canHaveContainerElem = kind !== "cmp"
  const elemMerged = canHaveContainerElem
    ? mergeDepthIntInfo(aIn.elemIntDepthMask, aIn.elemBounds, bIn.elemIntDepthMask, bIn.elemBounds)
    : { mask: 0, bounds: null }
  const dictKeyMerged = canHaveContainerElem
    ? mergeDepthIntInfo(aIn.dictKeyIntDepthMask, aIn.dictKeyBounds, bIn.dictKeyIntDepthMask, bIn.dictKeyBounds)
    : { mask: 0, bounds: null }
  return {
    ...ZERO_STR,
    kind,
    units,
    nonCondUnits: fromCondCmp ? 0 : nonCondUnits,
    minNonCondUnits,
    condUnits,
    condSafe,
    spanNode,
    condSpanNode: condNode,
    selfHitNode,
    walrusHitNode: arenaPair(arena, aIn.walrusHitNode, bIn.walrusHitNode),
    unhitUnits: Math.max(pa.remUnhit, pb.remUnhit),
    fromCondCmp,
    mulIntMin: boolRes.mulIntMin,
    mulIntMax: boolRes.mulIntMax,
    noStrMul: kind === "other" && boolRes.noStrMul,
    mayBeInt: boolRes.mayBeInt,
    constTruth: boolRes.constTruth,
    elemIntDepthMask: elemMerged.mask,
    elemBounds: elemMerged.bounds,
    mayBeList: canHaveContainerElem && (aIn.kind === "list" || bIn.kind === "list" || aIn.mayBeList || bIn.mayBeList),
    mayBeDict: canHaveContainerElem && (aIn.kind === "dict" || bIn.kind === "dict" || aIn.mayBeDict || bIn.mayBeDict),
    mayBeSet: canHaveContainerElem && (aIn.kind === "set" || bIn.kind === "set" || aIn.mayBeSet || bIn.mayBeSet),
    hasUnknownOther: canHaveContainerElem && (aIn.hasUnknownOther || bIn.hasUnknownOther || isUnknownOtherContainer(aIn) || isUnknownOtherContainer(bIn)),
    elemListDepthMask: canHaveContainerElem ? ((aIn.elemListDepthMask | bIn.elemListDepthMask) >>> 0) : 0,
    elemDictDepthMask: canHaveContainerElem ? ((aIn.elemDictDepthMask | bIn.elemDictDepthMask) >>> 0) : 0,
    elemSetDepthMask: canHaveContainerElem ? ((aIn.elemSetDepthMask | bIn.elemSetDepthMask) >>> 0) : 0,
    dictKeyIntDepthMask: dictKeyMerged.mask,
    dictKeyBounds: dictKeyMerged.bounds,
    dictKeyListDepthMask: canHaveContainerElem ? ((aIn.dictKeyListDepthMask | bIn.dictKeyListDepthMask) >>> 0) : 0,
    dictKeySetDepthMask: canHaveContainerElem ? ((aIn.dictKeySetDepthMask | bIn.dictKeySetDepthMask) >>> 0) : 0,
    pairElems: canHaveContainerElem ? mergePairElems(aIn.pairElems, bIn.pairElems) : null,
    elemPairElems: canHaveContainerElem ? mergeElemPairElems(aIn, bIn) : null,
  }
}

export function mulIntBounds(aIn: ExprVal, bIn: ExprVal): { min: number | null; max: number | null } {
  const ba = numBounds(aIn)
  const bb = numBounds(bIn)
  if (ba === null || bb === null) return { min: null, max: null }
  const p1 = ba.min * bb.min
  const p2 = ba.min * bb.max
  const p3 = ba.max * bb.min
  const p4 = ba.max * bb.max
  const pMin = Math.min(p1, p2, p3, p4)
  const pMax = Math.max(p1, p2, p3, p4)
  return {
    min: Number.isSafeInteger(pMin) ? (pMin === 0 ? 0 : pMin) : null,
    max: Number.isSafeInteger(pMax) ? (pMax === 0 ? 0 : pMax) : null,
  }
}

export function evalSeqTimesInt(arena: SpanArena, s: ExprVal, other: ExprVal, mulSelfHit: number, mulWalrusHit: number): ExprVal {
  const isIntLikeOther = canBeIntMultiplier(other)
  const bounds = isIntLikeOther ? numBounds(other) : null
  const maxK = bounds ? bounds.max : null
  if (s.kind === "list" || (s.mayBeList && s.units <= 0 && s.spanNode < 0 && s.condSpanNode < 0 && !s.fromCondCmp)) {
    if (!isIntLikeOther) return { ...ZERO_OTHER, noStrMul: true, selfHitNode: mulSelfHit, walrusHitNode: mulWalrusHit }
    if (maxK !== null && maxK <= 0) {
      return { ...ZERO_OTHER, kind: "list", mayBeList: true, selfHitNode: mulSelfHit, walrusHitNode: mulWalrusHit, constTruth: false }
    }
    const out = cloneExprVal(s)
    finalizeSegRunInPlace(arena, out)
    return {
      ...out,
      kind: "list",
      mayBeList: true,
      mayBeDict: false,
      mayBeSet: false,
      hasUnknownOther: out.hasUnknownOther,
      pairElems: null,
      selfHitNode: arenaPair(arena, out.selfHitNode, other.selfHitNode),
      walrusHitNode: mulWalrusHit,
      intVal: null,
      mulIntMin: null,
      mulIntMax: null,
      noStrMul: false,
      mayBeInt: false,
      constTruth: null,
      isBareIdent: false,
      identName: null,
      isPlainStrLiteral: false,
      methodReceiver: null,
      methodReturnKind: null,
    }
  }
  if (!isIntLikeOther) {
    return { ...ZERO_OTHER, noStrMul: true, selfHitNode: mulSelfHit, walrusHitNode: mulWalrusHit }
  }
  if (maxK !== null && maxK <= 0) {
    return {
      ...ZERO_OTHER,
      kind: s.mayBeList ? "list" : "str",
      mayBeList: s.mayBeList,
      noStrMul: true,
      constTruth: false,
      selfHitNode: mulSelfHit,
      walrusHitNode: mulWalrusHit,
    }
  }
  if (s.units <= 0) {
    if (s.mayBeList) {
      const out = cloneExprVal(s)
      finalizeSegRunInPlace(arena, out)
      return {
        ...ZERO_STR,
        kind: out.spanNode >= 0 || out.condSpanNode >= 0 || out.fromCondCmp ? "str" : "list",
        noStrMul: true,
        spanNode: out.spanNode,
        condSpanNode: out.condSpanNode,
        condUnits: out.condUnits,
        condSafe: out.condSafe,
        unhitUnits: out.unhitUnits,
        fromCondCmp: out.fromCondCmp,
        selfHitNode: arenaPair(arena, out.selfHitNode, mulSelfHit),
        walrusHitNode: mulWalrusHit,
        constTruth: null,
        mayBeList: true,
        hasUnknownOther: out.hasUnknownOther,
        elemIntDepthMask: out.elemIntDepthMask,
        elemBounds: out.elemBounds,
        elemListDepthMask: out.elemListDepthMask,
        elemDictDepthMask: out.elemDictDepthMask,
        elemSetDepthMask: out.elemSetDepthMask,
        dictKeyIntDepthMask: out.dictKeyIntDepthMask,
        dictKeyBounds: out.dictKeyBounds,
        dictKeyListDepthMask: out.dictKeyListDepthMask,
        dictKeySetDepthMask: out.dictKeySetDepthMask,
        elemPairElems: out.elemPairElems,
      }
    }
    return {
      ...ZERO_STR,
      noStrMul: true,
      constTruth: s.constTruth === false ? false : null,
      selfHitNode: mulSelfHit,
      walrusHitNode: mulWalrusHit,
    }
  }
  if (maxK === null) {
    if (s.units >= 8) {
      const promoted = promoteForBranch(arena, s)
      return {
        ...ZERO_STR,
        units: 8,
        nonCondUnits: s.fromCondCmp ? 0 : 8,
        minNonCondUnits: s.minNonCondUnits >= 8 ? 8 : 0,
        selfHitNode: arenaPair(arena, promoted.selfHit, other.selfHitNode),
        walrusHitNode: mulWalrusHit,
        spanNode: promoted.remSpan,
        condSpanNode: promoted.remCond,
        condUnits: promoted.remCondUnits,
        condSafe: promoted.remCondSafe,
        unhitUnits: promoted.remUnhit,
        mayBeList: s.mayBeList,
        hasUnknownOther: s.hasUnknownOther,
        elemIntDepthMask: s.mayBeList ? s.elemIntDepthMask : 0,
        elemBounds: s.mayBeList ? s.elemBounds : null,
        elemListDepthMask: s.mayBeList ? s.elemListDepthMask : 0,
        elemDictDepthMask: s.mayBeList ? s.elemDictDepthMask : 0,
        elemSetDepthMask: s.mayBeList ? s.elemSetDepthMask : 0,
        dictKeyIntDepthMask: s.mayBeList ? s.dictKeyIntDepthMask : 0,
        dictKeyBounds: s.mayBeList ? s.dictKeyBounds : null,
        dictKeyListDepthMask: s.mayBeList ? s.dictKeyListDepthMask : 0,
        dictKeySetDepthMask: s.mayBeList ? s.dictKeySetDepthMask : 0,
        elemPairElems: s.mayBeList ? s.elemPairElems : null,
      }
    }
    if (s.mayBeList) {
      const out = cloneExprVal(s)
      finalizeSegRunInPlace(arena, out)
      const minK = bounds ? Math.max(0, bounds.min) : 0
      return {
        ...ZERO_STR,
        kind: out.units > 0 || out.spanNode >= 0 || out.condSpanNode >= 0 || out.fromCondCmp ? "str" : "list",
        noStrMul: true,
        units: out.units,
        nonCondUnits: out.nonCondUnits,
        minNonCondUnits: Math.min(8, out.minNonCondUnits * minK),
        condUnits: out.condUnits,
        condSafe: out.condSafe,
        spanNode: out.spanNode,
        condSpanNode: out.condSpanNode,
        selfHitNode: arenaPair(arena, out.selfHitNode, mulSelfHit),
        walrusHitNode: mulWalrusHit,
        unhitUnits: out.unhitUnits,
        fromCondCmp: out.fromCondCmp,
        mayBeList: true,
        hasUnknownOther: out.hasUnknownOther,
        elemIntDepthMask: out.elemIntDepthMask,
        elemBounds: out.elemBounds,
        elemListDepthMask: out.elemListDepthMask,
        elemDictDepthMask: out.elemDictDepthMask,
        elemSetDepthMask: out.elemSetDepthMask,
        dictKeyIntDepthMask: out.dictKeyIntDepthMask,
        dictKeyBounds: out.dictKeyBounds,
        dictKeyListDepthMask: out.dictKeyListDepthMask,
        dictKeySetDepthMask: out.dictKeySetDepthMask,
        elemPairElems: out.elemPairElems,
      }
    }
    const out = cloneExprVal(s)
    finalizeSegRunInPlace(arena, out)
    const minK = bounds ? Math.max(0, bounds.min) : 0
    return {
      ...ZERO_STR,
      kind: "str",
      noStrMul: true,
      units: out.units,
      nonCondUnits: out.nonCondUnits,
      minNonCondUnits: Math.min(8, out.minNonCondUnits * minK),
      condUnits: out.condUnits,
      condSafe: out.condSafe,
      spanNode: out.spanNode,
      condSpanNode: out.condSpanNode,
      selfHitNode: arenaPair(arena, out.selfHitNode, mulSelfHit),
      walrusHitNode: mulWalrusHit,
      unhitUnits: out.unhitUnits,
      fromCondCmp: out.fromCondCmp,
      hasUnknownOther: out.hasUnknownOther,
    }
  }
  const minK = other.intVal !== null ? Math.max(0, other.intVal) : 0
  const out = cloneExprVal(s)
  finalizeSegRunInPlace(arena, out)
  out.isPlainStrLiteral = false
  out.noStrMul = false
  out.mayBeInt = false
  out.constTruth = null
  out.pairElems = null
  out.methodReceiver = null
  out.methodReturnKind = null
  const newUnits = Math.min(8, out.units * maxK)
  const newMinNonCond = Math.min(8, out.minNonCondUnits * minK)
  const newCondUnits = out.condUnits > 0 ? Math.min(8, out.condUnits * maxK) : 0
  if (newUnits >= 8) {
    let selfHit = arenaPair(arena, out.selfHitNode, other.selfHitNode)
    if (out.spanNode >= 0) selfHit = arenaPair(arena, selfHit, out.spanNode)
    if ((!out.condSafe || newCondUnits >= 8) && out.condSpanNode >= 0) selfHit = arenaPair(arena, selfHit, out.condSpanNode)
    return {
      ...ZERO_STR,
      units: 8,
      nonCondUnits: out.fromCondCmp ? 0 : 8,
      minNonCondUnits: newMinNonCond,
      selfHitNode: selfHit,
      walrusHitNode: mulWalrusHit,
      fromCondCmp: false,
      mayBeList: out.mayBeList,
      hasUnknownOther: out.hasUnknownOther,
      elemIntDepthMask: out.mayBeList ? out.elemIntDepthMask : 0,
      elemBounds: out.mayBeList ? out.elemBounds : null,
      elemListDepthMask: out.mayBeList ? out.elemListDepthMask : 0,
      elemDictDepthMask: out.mayBeList ? out.elemDictDepthMask : 0,
      elemSetDepthMask: out.mayBeList ? out.elemSetDepthMask : 0,
      dictKeyIntDepthMask: out.mayBeList ? out.dictKeyIntDepthMask : 0,
      dictKeyBounds: out.mayBeList ? out.dictKeyBounds : null,
      dictKeyListDepthMask: out.mayBeList ? out.dictKeyListDepthMask : 0,
      dictKeySetDepthMask: out.mayBeList ? out.dictKeySetDepthMask : 0,
      elemPairElems: out.mayBeList ? out.elemPairElems : null,
    }
  }
  return {
    ...out,
    selfHitNode: arenaPair(arena, out.selfHitNode, other.selfHitNode),
    walrusHitNode: mulWalrusHit,
    units: newUnits,
    nonCondUnits: out.nonCondUnits > 0 ? newUnits : 0,
    minNonCondUnits: newMinNonCond,
    condUnits: newCondUnits,
    unhitUnits: Math.min(8, out.unhitUnits * maxK),
    intVal: null,
    mulIntMin: null,
    mulIntMax: null,
    isBareIdent: false,
    identName: null,
  }
}

export function evalStringMul(arena: SpanArena, aIn: ExprVal, bIn: ExprVal): ExprVal {
  const mulSelfHit = arenaPair(arena, aIn.selfHitNode, bIn.selfHitNode)
  const mulWalrusHit = arenaPair(arena, aIn.walrusHitNode, bIn.walrusHitNode)
  const aIsSeq = aIn.kind === "str" || aIn.kind === "list" || aIn.mayBeList
  const bIsSeq = bIn.kind === "str" || bIn.kind === "list" || bIn.mayBeList
  const aCanMul = aIsSeq && canBeIntMultiplier(bIn)
  const bCanMul = bIsSeq && canBeIntMultiplier(aIn)
  if (!aCanMul && !bCanMul) {
    if (isNoPayloadOtherOrCmp(aIn) && isNoPayloadOtherOrCmp(bIn)) {
      const noStrMul = aIn.noStrMul || bIn.noStrMul
      const prod = !noStrMul ? mulIntBounds(aIn, bIn) : { min: null, max: null }
      return {
        ...ZERO_OTHER,
        noStrMul,
        mayBeInt: !noStrMul && (aIn.mayBeInt || bIn.mayBeInt),
        mulIntMin: prod.min,
        mulIntMax: prod.max,
        selfHitNode: mulSelfHit,
        walrusHitNode: mulWalrusHit,
      }
    }
    if (!aIn.noStrMul && !bIn.noStrMul && canBeIntMultiplier(aIn) && canBeIntMultiplier(bIn)) {
      const prod = mulIntBounds(aIn, bIn)
      return {
        ...ZERO_OTHER,
        mayBeInt: aIn.mayBeInt || bIn.mayBeInt,
        mulIntMin: prod.min,
        mulIntMax: prod.max,
        selfHitNode: mulSelfHit,
        walrusHitNode: mulWalrusHit,
      }
    }
    return { ...ZERO_OTHER, noStrMul: true, selfHitNode: mulSelfHit, walrusHitNode: mulWalrusHit }
  }
  let res: ExprVal
  if (aCanMul && bCanMul) {
    const r1 = evalSeqTimesInt(arena, aIn, bIn, mulSelfHit, mulWalrusHit)
    const r2 = evalSeqTimesInt(arena, bIn, aIn, mulSelfHit, mulWalrusHit)
    res = joinBranch(arena, r1, r2)
  } else {
    res = aCanMul
      ? evalSeqTimesInt(arena, aIn, bIn, mulSelfHit, mulWalrusHit)
      : evalSeqTimesInt(arena, bIn, aIn, mulSelfHit, mulWalrusHit)
  }
  if (canBeIntMultiplier(aIn) && canBeIntMultiplier(bIn)) {
    const prod = mulIntBounds(aIn, bIn)
    res.noStrMul = false
    res.mayBeInt = true
    res.mulIntMin = prod.min
    res.mulIntMax = prod.max
  }
  return res
}