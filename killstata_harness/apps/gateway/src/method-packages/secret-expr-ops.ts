import { ZERO_STR, arenaPair, canBeList, clearGroupingProps, cloneExprVal, finalizeSegRunInPlace, hasAnyElemInfo, isUnknownOtherContainer, mergeDepthIntInfo, mergeElemPairElems, mergePairElems, shiftDepthDown, withUnknownBit0 } from "./secret-expr-val"
import { type ExprKind, type ExprVal, type IntBound, type PairElems, type SegRun, type SpanArena } from "./secret-types"

export function evalSubscriptResult(arena: SpanArena, baseVal: ExprVal, isSlice = false): ExprVal {
  const cleaned = clearGroupingProps(arena, baseVal)
  if (baseVal.kind === "cmp") return { ...cleaned, kind: "cmp" }
  const hasStrPayload =
    baseVal.kind === "str" ||
    cleaned.units > 0 ||
    cleaned.spanNode >= 0 ||
    cleaned.condSpanNode >= 0 ||
    cleaned.fromCondCmp
  const baseCanBeUnk =
    baseVal.hasUnknownOther ||
    (baseVal.kind === "other" &&
      !baseVal.noStrMul &&
      !baseVal.mayBeInt &&
      baseVal.intVal === null &&
      baseVal.mulIntMax === null &&
      !baseVal.mayBeList &&
      !baseVal.mayBeDict &&
      !baseVal.mayBeSet)
  if ((baseVal.kind === "set" || baseVal.mayBeSet) && !baseVal.mayBeList && !baseVal.mayBeDict && !baseVal.hasUnknownOther) {
    return {
      ...cleaned,
      kind: hasStrPayload ? "str" : "other",
      noStrMul: !hasStrPayload,
    }
  }
  const canHaveElems =
    baseVal.kind === "list" ||
    baseVal.kind === "dict" ||
    baseVal.kind === "str" ||
    baseVal.mayBeList ||
    baseVal.mayBeDict ||
    hasAnyElemInfo(baseVal)
  if (isSlice) {
    return {
      ...cleaned,
      kind: baseVal.kind === "list" ? "list" : hasStrPayload ? "str" : "other",
      noStrMul: !hasStrPayload && !baseCanBeUnk,
      mayBeList: baseVal.kind === "list" || baseVal.mayBeList,
      mayBeDict: baseVal.kind === "dict" || baseVal.mayBeDict,
      mayBeSet: baseVal.kind === "set" || baseVal.mayBeSet,
      hasUnknownOther: baseCanBeUnk,
      elemIntDepthMask: canHaveElems ? baseVal.elemIntDepthMask : 0,
      elemBounds: canHaveElems ? baseVal.elemBounds : null,
      elemListDepthMask: canHaveElems ? baseVal.elemListDepthMask : 0,
      elemDictDepthMask: canHaveElems ? baseVal.elemDictDepthMask : 0,
      elemSetDepthMask: canHaveElems ? baseVal.elemSetDepthMask : 0,
      dictKeyIntDepthMask: canHaveElems ? baseVal.dictKeyIntDepthMask : 0,
      dictKeyBounds: canHaveElems ? baseVal.dictKeyBounds : null,
      dictKeyListDepthMask: canHaveElems ? baseVal.dictKeyListDepthMask : 0,
      dictKeySetDepthMask: canHaveElems ? baseVal.dictKeySetDepthMask : 0,
      elemPairElems: canHaveElems ? baseVal.elemPairElems : null,
    }
  }
  const d = canHaveElems
    ? shiftDepthDown(baseVal.elemIntDepthMask, baseVal.elemBounds)
    : { headMayBeInt: false, headBounds: null, nextMask: 0, nextBounds: null }
  const dk = canHaveElems
    ? shiftDepthDown(baseVal.dictKeyIntDepthMask, baseVal.dictKeyBounds)
    : { headMayBeInt: false, headBounds: null, nextMask: 0, nextBounds: null }
  const mayBeInt = d.headMayBeInt || baseVal.hasUnknownOther
  const mulIntMin = d.headMayBeInt && d.headBounds ? d.headBounds.min : null
  const mulIntMax = d.headMayBeInt && d.headBounds ? d.headBounds.max : null
  const mayBeList = canHaveElems && (baseVal.elemListDepthMask & 1) !== 0
  const mayBeDict = canHaveElems && (baseVal.elemDictDepthMask & 1) !== 0
  const mayBeSet = canHaveElems && (baseVal.elemSetDepthMask & 1) !== 0
  const elemListDepthMask = canHaveElems ? (baseVal.elemListDepthMask >>> 1) : 0
  const elemDictDepthMask = canHaveElems ? (baseVal.elemDictDepthMask >>> 1) : 0
  const elemSetDepthMask = canHaveElems ? (baseVal.elemSetDepthMask >>> 1) : 0
  const noStrMul = !mayBeInt && !hasStrPayload && !baseCanBeUnk
  return {
    ...cleaned,
    kind: hasStrPayload ? "str" : "other",
    mayBeInt,
    mulIntMin,
    mulIntMax,
    noStrMul,
    mayBeList,
    mayBeDict,
    mayBeSet,
    hasUnknownOther: baseCanBeUnk,
    elemIntDepthMask: d.nextMask,
    elemBounds: d.nextBounds,
    elemListDepthMask,
    elemDictDepthMask,
    elemSetDepthMask,
    dictKeyIntDepthMask: dk.nextMask,
    dictKeyBounds: dk.nextBounds,
    dictKeyListDepthMask: canHaveElems ? (baseVal.dictKeyListDepthMask >>> 1) : 0,
    dictKeySetDepthMask: canHaveElems ? (baseVal.dictKeySetDepthMask >>> 1) : 0,
    pairElems: canHaveElems ? baseVal.elemPairElems : null,
  }
}

export function evalPlus(arena: SpanArena, text: string, aIn: ExprVal, bIn: ExprVal, inLineComment: boolean): ExprVal {
  const a = cloneExprVal(aIn)
  const b = cloneExprVal(bIn)
  let extraSelfHit = -1
  let aCondSpan = a.condSpanNode
  let aCondUnits = a.condUnits
  if (aCondSpan >= 0 && !a.condSafe && a.unhitUnits >= 8) {
    extraSelfHit = arenaPair(arena, extraSelfHit, aCondSpan)
    aCondSpan = -1
    aCondUnits = 0
  }
  let bCondSpan = b.condSpanNode
  let bCondUnits = b.condUnits
  if (bCondSpan >= 0 && !b.condSafe && b.unhitUnits >= 8) {
    extraSelfHit = arenaPair(arena, extraSelfHit, bCondSpan)
    bCondSpan = -1
    bCondUnits = 0
  }
  const aCondSafe = aCondSpan < 0 ? false : a.condSafe || b.minNonCondUnits >= 8
  const bCondSafe = bCondSpan < 0 ? false : b.condSafe || a.minNonCondUnits >= 8
  const condSafe = (aCondSpan >= 0 || bCondSpan >= 0) && (aCondSpan < 0 || aCondSafe) && (bCondSpan < 0 || bCondSafe)
  const condSpanNode = arenaPair(arena, aCondSpan, bCondSpan)
  const condUnits = aCondUnits + bCondUnits
  const minNonCondUnits = a.minNonCondUnits + b.minNonCondUnits

  if (
    !inLineComment &&
    a.segRun !== null &&
    b.segRun !== null &&
    a.segRun.kind === b.segRun.kind &&
    a.segRun.matchEnd <= b.segRun.quoteStart &&
    !/[()[\]{}#]/.test(text.slice(a.segRun.matchEnd, b.segRun.quoteStart))
  ) {
    const merged: SegRun = {
      quoteStart: a.segRun.quoteStart,
      contentStart: a.segRun.contentStart,
      contentEnd: b.segRun.contentEnd,
      matchEnd: b.segRun.matchEnd,
      kind: a.segRun.kind,
      units: a.segRun.units + b.segRun.units,
      allMasked: a.segRun.allMasked && b.segRun.allMasked,
    }
    const mergedMustEmit = a.segRunMustEmit || (a.units >= 8 && b.units > 0 && !b.fromCondCmp)
    const spanNode = arenaPair(arena, a.spanNode, b.spanNode)
    const selfHitNode = arenaPair(arena, arenaPair(arena, a.selfHitNode, b.selfHitNode), extraSelfHit)
    const walrusHitNode = arenaPair(arena, a.walrusHitNode, b.walrusHitNode)
    const units = a.units + b.units
    const nonCondUnits = a.nonCondUnits + b.nonCondUnits
    const unhitUnits = a.unhitUnits + b.unhitUnits
    const fastConstTruth =
      !a.mayBeInt && !b.mayBeInt
        ? a.constTruth === true || b.constTruth === true
          ? true
          : a.constTruth === false && b.constTruth === false
            ? false
            : null
        : null
    return {
      ...ZERO_STR,
      units,
      nonCondUnits,
      minNonCondUnits,
      condUnits,
      condSafe,
      spanNode,
      condSpanNode,
      selfHitNode,
      walrusHitNode,
      unhitUnits,
      segRun: merged,
      segRunMustEmit: mergedMustEmit,
      constTruth: fastConstTruth,
    }
  }

  finalizeSegRunInPlace(arena, a)
  let selfHitNode = arenaPair(arena, arenaPair(arena, a.selfHitNode, b.selfHitNode), extraSelfHit)
  let aSpan = a.spanNode
  let bSpan = b.spanNode
  const bSegRun = b.segRun
  let bSegRunMustEmit = b.segRunMustEmit

  if (a.units >= 8 && !b.fromCondCmp && b.units > 0) {
    if (bSpan >= 0) {
      selfHitNode = arenaPair(arena, selfHitNode, bSpan)
      bSpan = -1
    }
    if (bSegRun !== null && !bSegRun.allMasked) {
      bSegRunMustEmit = true
    }
  }
  if (b.units >= 8 && !a.fromCondCmp && a.units > 0) {
    if (aSpan >= 0) {
      selfHitNode = arenaPair(arena, selfHitNode, aSpan)
      aSpan = -1
    }
  }

  const aList = a.kind === "list"
  const bList = b.kind === "list"
  const aHasList = aList || a.mayBeList
  const bHasList = bList || b.mayBeList
  const resultCanBeList = (aHasList && canBeList(b)) || (bHasList && canBeList(a))
  const outKind: ExprKind =
    resultCanBeList && (aList || bList || (a.kind !== "str" && b.kind !== "str"))
      ? "list"
      : "str"

  const outConstTruth =
    ((a.kind === "str" && b.kind === "str") || (aList && bList)) && !a.mayBeInt && !b.mayBeInt
      ? a.constTruth === true || b.constTruth === true
        ? true
        : a.constTruth === false && b.constTruth === false
          ? false
          : null
      : null

  let elemIntDepthMask = 0
  let elemBounds: ReadonlyArray<IntBound | null> | null = null
  let elemListDepthMask = 0
  let elemDictDepthMask = 0
  let elemSetDepthMask = 0
  let dictKeyIntDepthMask = 0
  let dictKeyBounds: ReadonlyArray<IntBound | null> | null = null
  let dictKeyListDepthMask = 0
  let dictKeySetDepthMask = 0
  let elemPairElems: PairElems | null = null
  let plusHasUnknownOther = false
  if (resultCanBeList) {
    const aUnk = a.hasUnknownOther || isUnknownOtherContainer(a)
    const bUnk = b.hasUnknownOther || isUnknownOtherContainer(b)
    plusHasUnknownOther = aUnk || bUnk
    const aInfo = aUnk ? withUnknownBit0(a.elemIntDepthMask, a.elemBounds) : { mask: a.elemIntDepthMask, bounds: a.elemBounds }
    const bInfo = bUnk ? withUnknownBit0(b.elemIntDepthMask, b.elemBounds) : { mask: b.elemIntDepthMask, bounds: b.elemBounds }
    const mergedElems = mergeDepthIntInfo(aInfo.mask, aInfo.bounds, bInfo.mask, bInfo.bounds)
    elemIntDepthMask = mergedElems.mask
    elemBounds = mergedElems.bounds
    const unkBit = aUnk || bUnk ? 1 : 0
    elemListDepthMask = (a.elemListDepthMask | b.elemListDepthMask | unkBit) >>> 0
    elemDictDepthMask = (a.elemDictDepthMask | b.elemDictDepthMask | unkBit) >>> 0
    elemSetDepthMask = (a.elemSetDepthMask | b.elemSetDepthMask | unkBit) >>> 0
    const dkMerged = mergeDepthIntInfo(a.dictKeyIntDepthMask, a.dictKeyBounds, b.dictKeyIntDepthMask, b.dictKeyBounds)
    dictKeyIntDepthMask = dkMerged.mask
    dictKeyBounds = dkMerged.bounds
    dictKeyListDepthMask = (a.dictKeyListDepthMask | b.dictKeyListDepthMask) >>> 0
    dictKeySetDepthMask = (a.dictKeySetDepthMask | b.dictKeySetDepthMask) >>> 0
    elemPairElems = mergeElemPairElems(a, b)
  }

  return {
    ...ZERO_STR,
    kind: outKind,
    units: a.units + b.units,
    nonCondUnits: a.nonCondUnits + b.nonCondUnits,
    minNonCondUnits,
    condUnits,
    condSafe,
    spanNode: arenaPair(arena, aSpan, bSpan),
    condSpanNode,
    selfHitNode,
    walrusHitNode: arenaPair(arena, a.walrusHitNode, b.walrusHitNode),
    unhitUnits: a.unhitUnits + b.unhitUnits,
    segRun: bSegRun,
    segRunMustEmit: bSegRunMustEmit,
    constTruth: outConstTruth,
    mayBeList: resultCanBeList,
    hasUnknownOther: plusHasUnknownOther,
    elemIntDepthMask,
    elemBounds,
    elemListDepthMask,
    elemDictDepthMask,
    elemSetDepthMask,
    dictKeyIntDepthMask,
    dictKeyBounds,
    dictKeyListDepthMask,
    dictKeySetDepthMask,
    elemPairElems,
  }
}

export function isNoPayloadOtherOrCmp(v: ExprVal): boolean {
  return (v.kind === "other" || v.kind === "cmp") && v.units === 0 && v.spanNode < 0 && v.condSpanNode < 0
}

export function canBeIntMultiplier(v: ExprVal): boolean {
  return ((v.kind === "other" || v.kind === "cmp") && !v.noStrMul) || v.mayBeInt
}

export function cantBeIntMulPair(a: ExprVal, b: ExprVal): boolean {
  return a.noStrMul || b.noStrMul || !canBeIntMultiplier(a) || !canBeIntMultiplier(b)
}

export function exprTruth(v: ExprVal): boolean | null {
  if (v.kind === "other" && !v.noStrMul && v.intVal !== null) return v.intVal !== 0
  return v.constTruth
}

export function numBounds(v: ExprVal): { min: number; max: number } | null {
  if (v.noStrMul && !v.mayBeInt) return null
  if (v.kind === "cmp") return { min: 0, max: 1 }
  if (v.kind === "other" || v.mayBeInt) {
    if (v.intVal !== null) return { min: v.intVal, max: v.intVal }
    if (v.mulIntMax !== null) return { min: v.mulIntMin ?? 0, max: v.mulIntMax }
  }
  return null
}

export function promoteForBranch(
  arena: SpanArena,
  vIn: ExprVal,
): { selfHit: number; remSpan: number; remCond: number; remUnhit: number; remCondUnits: number; remCondSafe: boolean } {
  const v = cloneExprVal(vIn)
  finalizeSegRunInPlace(arena, v)
  let selfHit = v.selfHitNode
  if (v.unhitUnits >= 8) {
    if (v.spanNode >= 0) selfHit = arenaPair(arena, selfHit, v.spanNode)
    if ((!v.condSafe || v.condUnits >= 8) && v.condSpanNode >= 0) {
      selfHit = arenaPair(arena, selfHit, v.condSpanNode)
      return { selfHit, remSpan: -1, remCond: -1, remUnhit: 0, remCondUnits: 0, remCondSafe: false }
    }
    return { selfHit, remSpan: -1, remCond: v.condSpanNode, remUnhit: 0, remCondUnits: v.condUnits, remCondSafe: v.condSafe }
  }
  return { selfHit, remSpan: v.spanNode, remCond: v.condSpanNode, remUnhit: v.unhitUnits, remCondUnits: v.condUnits, remCondSafe: v.condSafe }
}

export function joinBranch(arena: SpanArena, a: ExprVal, b: ExprVal): ExprVal {
  const pa = promoteForBranch(arena, a)
  const pb = promoteForBranch(arena, b)
  const units = Math.max(a.units, b.units)
  const nonCondUnits = Math.max(a.nonCondUnits, b.nonCondUnits)
  const minNonCondUnits = Math.min(a.minNonCondUnits, b.minNonCondUnits)
  const hasCond = pa.remCond >= 0 || pb.remCond >= 0
  const condSafe = hasCond && (pa.remCond < 0 || pa.remCondSafe) && (pb.remCond < 0 || pb.remCondSafe)
  const kind: ExprKind =
    a.kind === "cmp" && b.kind === "cmp"
      ? "cmp"
      : (a.kind === "other" || a.kind === "cmp") && (b.kind === "other" || b.kind === "cmp") && (a.kind === "other" || b.kind === "other")
        ? isNoPayloadOtherOrCmp(a) && isNoPayloadOtherOrCmp(b)
          ? "other"
          : "str"
        : a.kind === "list" && b.kind === "list"
          ? "list"
          : a.kind === "dict" && b.kind === "dict"
            ? "dict"
            : a.kind === "set" && b.kind === "set"
              ? "set"
              : (a.kind === "dict" && isNoPayloadOtherOrCmp(b)) || (b.kind === "dict" && isNoPayloadOtherOrCmp(a))
                ? "dict"
                : (a.kind === "set" && isNoPayloadOtherOrCmp(b)) || (b.kind === "set" && isNoPayloadOtherOrCmp(a))
                  ? "set"
                  : (a.kind === "list" && isNoPayloadOtherOrCmp(b)) || (b.kind === "list" && isNoPayloadOtherOrCmp(a))
                    ? "list"
                    : "str"
  const intVal = kind === "other" && a.intVal !== null && b.intVal !== null && a.intVal === b.intVal ? a.intVal : null
  const noStrMul = kind === "other" && a.noStrMul && b.noStrMul
  const aCanInt = canBeIntMultiplier(a)
  const bCanInt = canBeIntMultiplier(b)
  const mayBeInt = kind !== "other" && kind !== "cmp" && (aCanInt || bCanInt)
  const ba = aCanInt ? numBounds(a) : null
  const bb = bCanInt ? numBounds(b) : null
  let mulIntMin: number | null = null
  let mulIntMax: number | null = null
  if (kind === "other" || mayBeInt) {
    if (aCanInt && bCanInt) {
      if (ba !== null && bb !== null) {
        mulIntMin = Math.min(ba.min, bb.min)
        mulIntMax = Math.max(ba.max, bb.max)
      }
    } else if (aCanInt && ba !== null) {
      mulIntMin = ba.min
      mulIntMax = ba.max
    } else if (bCanInt && bb !== null) {
      mulIntMin = bb.min
      mulIntMax = bb.max
    }
  }
  const ta = exprTruth(a)
  const tb = exprTruth(b)
  const constTruth = ta !== null && tb !== null && ta === tb ? ta : null
  const mayBeList = kind === "list" || a.kind === "list" || b.kind === "list" || a.mayBeList || b.mayBeList
  const mayBeDict = kind === "dict" || a.kind === "dict" || b.kind === "dict" || a.mayBeDict || b.mayBeDict
  const mayBeSet = kind === "set" || a.kind === "set" || b.kind === "set" || a.mayBeSet || b.mayBeSet
  const aUnk = a.hasUnknownOther || isUnknownOtherContainer(a)
  const bUnk = b.hasUnknownOther || isUnknownOtherContainer(b)
  const hasUnknownOther = aUnk || bUnk
  const canHaveContainerElem = kind === "list" || kind === "dict" || kind === "set" || mayBeList || mayBeDict || mayBeSet
  const aInfo = canHaveContainerElem && aUnk
    ? withUnknownBit0(a.elemIntDepthMask, a.elemBounds)
    : { mask: a.elemIntDepthMask, bounds: a.elemBounds }
  const bInfo = canHaveContainerElem && bUnk
    ? withUnknownBit0(b.elemIntDepthMask, b.elemBounds)
    : { mask: b.elemIntDepthMask, bounds: b.elemBounds }
  const elemMerged = mergeDepthIntInfo(aInfo.mask, aInfo.bounds, bInfo.mask, bInfo.bounds)
  const unkBit = canHaveContainerElem && (aUnk || bUnk) ? 1 : 0
  const elemListDepthMask = (a.elemListDepthMask | b.elemListDepthMask | unkBit) >>> 0
  const elemDictDepthMask = (a.elemDictDepthMask | b.elemDictDepthMask | unkBit) >>> 0
  const elemSetDepthMask = (a.elemSetDepthMask | b.elemSetDepthMask | unkBit) >>> 0
  const dictKeyMerged = mergeDepthIntInfo(a.dictKeyIntDepthMask, a.dictKeyBounds, b.dictKeyIntDepthMask, b.dictKeyBounds)
  const dictKeyListDepthMask = (a.dictKeyListDepthMask | b.dictKeyListDepthMask) >>> 0
  const dictKeySetDepthMask = (a.dictKeySetDepthMask | b.dictKeySetDepthMask) >>> 0
  return {
    ...ZERO_STR,
    kind,
    units,
    nonCondUnits,
    minNonCondUnits,
    condUnits: Math.max(pa.remCondUnits, pb.remCondUnits),
    condSafe,
    spanNode: arenaPair(arena, pa.remSpan, pb.remSpan),
    condSpanNode: arenaPair(arena, pa.remCond, pb.remCond),
    selfHitNode: arenaPair(arena, pa.selfHit, pb.selfHit),
    walrusHitNode: arenaPair(arena, a.walrusHitNode, b.walrusHitNode),
    unhitUnits: Math.max(pa.remUnhit, pb.remUnhit),
    fromCondCmp: (a.fromCondCmp || b.fromCondCmp) && nonCondUnits === 0 && units > 0 && units < 8,
    intVal,
    mulIntMin,
    mulIntMax,
    noStrMul,
    mayBeInt,
    constTruth,
    elemIntDepthMask: elemMerged.mask,
    elemBounds: elemMerged.bounds,
    mayBeList,
    mayBeDict,
    mayBeSet,
    hasUnknownOther,
    elemListDepthMask,
    elemDictDepthMask,
    elemSetDepthMask,
    dictKeyIntDepthMask: dictKeyMerged.mask,
    dictKeyBounds: dictKeyMerged.bounds,
    dictKeyListDepthMask,
    dictKeySetDepthMask,
    pairElems: mergePairElems(a.pairElems, b.pairElems),
    elemPairElems: mergeElemPairElems(a, b),
  }
}

export function mergeDeadBoolBranch(arena: SpanArena, keep: ExprVal, drop: ExprVal): ExprVal {
  const pDrop = promoteForBranch(arena, drop)
  const out = cloneExprVal(keep)
  out.selfHitNode = arenaPair(arena, out.selfHitNode, pDrop.selfHit)
  out.walrusHitNode = arenaPair(arena, out.walrusHitNode, drop.walrusHitNode)
  return out
}

export function evalBoolIntBounds(
  op: "or" | "and",
  aIn: ExprVal,
  bIn: ExprVal,
  outKind: ExprKind,
): { mayBeInt: boolean; mulIntMin: number | null; mulIntMax: number | null; noStrMul: boolean; constTruth: boolean | null } {
  const aCanInt = canBeIntMultiplier(aIn)
  const bCanInt = canBeIntMultiplier(bIn)
  const ba = aCanInt ? numBounds(aIn) : null
  const bb = bCanInt ? numBounds(bIn) : null
  const allowIntFlag = outKind !== "other" && outKind !== "cmp"
  const aAlwaysTruthy =
    exprTruth(aIn) === true ||
    (aIn.kind === "other" &&
      !aIn.noStrMul &&
      !aIn.mayBeList &&
      !aIn.mayBeDict &&
      !aIn.mayBeSet &&
      !aIn.hasUnknownOther &&
      aIn.constTruth !== false &&
      ba !== null &&
      (ba.min > 0 || ba.max < 0))
  let mayBeInt = false
  let mulIntMin: number | null = null
  let mulIntMax: number | null = null
  let noStrMul = aIn.noStrMul && bIn.noStrMul
  if (op === "or" && (aCanInt || bCanInt)) {
    mayBeInt = allowIntFlag
    if (aAlwaysTruthy) noStrMul = aIn.noStrMul
    if (aCanInt && bCanInt) {
      if (ba !== null && (exprTruth(aIn) === true || bIn.noStrMul)) {
        mulIntMin = ba.min
        mulIntMax = ba.max
      } else if (ba !== null && bb !== null) {
        mulIntMin = Math.min(ba.min, bb.min)
        mulIntMax = Math.max(ba.max, bb.max)
      }
    } else if (aCanInt) {
      if (ba !== null) {
        mulIntMin = ba.min
        mulIntMax = ba.max
      }
    } else if (bCanInt) {
      if (bb !== null) {
        mulIntMin = bb.min
        mulIntMax = bb.max
      }
    }
  } else if (op === "and") {
    if (aAlwaysTruthy) noStrMul = bIn.noStrMul
    if (aCanInt || bCanInt) {
      if (bCanInt) {
        mayBeInt = allowIntFlag
        if (bb !== null) {
          if (!aCanInt || aAlwaysTruthy) {
            mulIntMin = bb.min
            mulIntMax = bb.max
          } else {
            mulIntMin = Math.min(0, bb.min)
            mulIntMax = Math.max(0, bb.max)
          }
        }
      } else if (aCanInt && (ba === null || (ba.min <= 0 && ba.max >= 0))) {
        mayBeInt = allowIntFlag
        mulIntMin = 0
        mulIntMax = 0
      }
    }
  }
  const constTruth = op === "and" && exprTruth(bIn) === false ? false : null
  return { mayBeInt, mulIntMin, mulIntMax, noStrMul, constTruth }
}