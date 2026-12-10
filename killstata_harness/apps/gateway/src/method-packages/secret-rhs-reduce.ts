import { canBeIntMultiplier, cantBeIntMulPair, isNoPayloadOtherOrCmp, joinBranch, numBounds, promoteForBranch } from "./secret-expr-ops"
import { ZERO_CMP, ZERO_OTHER, arenaPair, canBeDict, canBeSet, clearGroupingProps, isUnknownOtherContainer, mergeDepthIntInfo, mergeIntBounds, shiftDepthDown } from "./secret-expr-val"
import { type OpEntry, bitMaskForMax, normZero } from "./secret-rhs-lexer"
import { type RhsEvalState, reduceBinaryArith } from "./secret-rhs-reduce-arith"
import { type ExprKind, type ExprVal, type IntBound } from "./secret-types"

function reduceUnary(st: RhsEvalState, entry: OpEntry, valBase: number): boolean {
  const { arena, valStack } = st
  if (entry.unary) {
    if (valStack.length <= valBase) return true
    const x = valStack.pop()!
    if (entry.op === "cmp") {
      valStack.push(ZERO_CMP)
    } else if (entry.op === "not") {
      valStack.push(
        x.selfHitNode >= 0 || x.walrusHitNode >= 0
          ? { ...ZERO_CMP, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode }
          : ZERO_CMP,
      )
    } else if (entry.op === "unary_unpack" || entry.op === "unary_dict_unpack") {
      const unpacked = clearGroupingProps(arena, x)
      unpacked.kind =
        unpacked.units > 0 ||
        unpacked.spanNode >= 0 ||
        unpacked.condSpanNode >= 0 ||
        unpacked.fromCondCmp
          ? "str"
          : "other"
      unpacked.noStrMul = true
      const isUnk = x.hasUnknownOther || isUnknownOtherContainer(x)
      if (entry.op === "unary_dict_unpack") {
        const d = shiftDepthDown(x.elemIntDepthMask, x.elemBounds)
        if (d.headMayBeInt || isUnk) {
          unpacked.mayBeInt = true
          if (d.headMayBeInt && !isUnk) {
            unpacked.mulIntMin = d.headBounds ? d.headBounds.min : null
            unpacked.mulIntMax = d.headBounds ? d.headBounds.max : null
          }
        }
        unpacked.elemIntDepthMask = d.nextMask
        unpacked.elemBounds = d.nextBounds
        unpacked.mayBeList = (x.elemListDepthMask & 1) !== 0 || isUnk
        unpacked.elemListDepthMask = x.elemListDepthMask >>> 1
        unpacked.mayBeDict = (x.elemDictDepthMask & 1) !== 0 || isUnk
        unpacked.elemDictDepthMask = x.elemDictDepthMask >>> 1
        unpacked.mayBeSet = (x.elemSetDepthMask & 1) !== 0 || isUnk
        unpacked.elemSetDepthMask = x.elemSetDepthMask >>> 1
        unpacked.dictKeyIntDepthMask = x.dictKeyIntDepthMask
        unpacked.dictKeyBounds = x.dictKeyBounds
        unpacked.dictKeyListDepthMask = x.dictKeyListDepthMask
        unpacked.dictKeySetDepthMask = x.dictKeySetDepthMask
      } else {
        const fromListOrSet = x.kind === "list" || x.kind === "set" || x.mayBeList || x.mayBeSet || isUnk
        const fromDict = x.kind === "dict" || x.mayBeDict
        let mayBeInt = false
        let mulIntMin: number | null = null
        let mulIntMax: number | null = null
        let elemInfo: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
        let dkInfo: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
        let dkListMask = 0
        let dkSetMask = 0
        if (fromListOrSet) {
          const d = shiftDepthDown(x.elemIntDepthMask, x.elemBounds)
          if (d.headMayBeInt || isUnk) {
            mayBeInt = true
            if (d.headMayBeInt && !isUnk) {
              mulIntMin = d.headBounds ? d.headBounds.min : null
              mulIntMax = d.headBounds ? d.headBounds.max : null
            }
          }
          elemInfo = { mask: d.nextMask, bounds: d.nextBounds }
          const dk = shiftDepthDown(x.dictKeyIntDepthMask, x.dictKeyBounds)
          dkInfo = { mask: dk.nextMask, bounds: dk.nextBounds }
          dkListMask = x.dictKeyListDepthMask >>> 1
          dkSetMask = x.dictKeySetDepthMask >>> 1
        }
        if (fromDict) {
          const d = shiftDepthDown(x.dictKeyIntDepthMask, x.dictKeyBounds)
          if (d.headMayBeInt) {
            const mergedHead = mergeIntBounds(mayBeInt, mulIntMin, mulIntMax, true, d.headBounds?.min ?? null, d.headBounds?.max ?? null)
            mayBeInt = mergedHead.mayBeInt
            mulIntMin = mergedHead.min
            mulIntMax = mergedHead.max
          }
          elemInfo = mergeDepthIntInfo(elemInfo.mask, elemInfo.bounds, d.nextMask, d.nextBounds)
        }
        unpacked.mayBeInt = mayBeInt
        unpacked.mulIntMin = mulIntMin
        unpacked.mulIntMax = mulIntMax
        unpacked.elemIntDepthMask = elemInfo.mask
        unpacked.elemBounds = elemInfo.bounds
        unpacked.mayBeList = (fromListOrSet && ((x.elemListDepthMask & 1) !== 0 || isUnk)) || (fromDict && (x.dictKeyListDepthMask & 1) !== 0)
        unpacked.elemListDepthMask = ((fromListOrSet ? (x.elemListDepthMask >>> 1) : 0) | (fromDict ? (x.dictKeyListDepthMask >>> 1) : 0)) >>> 0
        unpacked.mayBeDict = fromListOrSet && ((x.elemDictDepthMask & 1) !== 0 || isUnk)
        unpacked.elemDictDepthMask = fromListOrSet ? (x.elemDictDepthMask >>> 1) : 0
        unpacked.mayBeSet = (fromListOrSet && ((x.elemSetDepthMask & 1) !== 0 || isUnk)) || (fromDict && (x.dictKeySetDepthMask & 1) !== 0)
        unpacked.elemSetDepthMask = ((fromListOrSet ? (x.elemSetDepthMask >>> 1) : 0) | (fromDict ? (x.dictKeySetDepthMask >>> 1) : 0)) >>> 0
        unpacked.dictKeyIntDepthMask = dkInfo.mask
        unpacked.dictKeyBounds = dkInfo.bounds
        unpacked.dictKeyListDepthMask = dkListMask
        unpacked.dictKeySetDepthMask = dkSetMask
        unpacked.pairElems = fromListOrSet && !fromDict && !isUnk ? x.elemPairElems : null
      }
      valStack.push(unpacked)
    } else if (entry.op === "unary_plus") {
      if (x.intVal !== null) {
        valStack.push({ ...ZERO_OTHER, intVal: x.intVal, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode })
      } else {
        const noStrMul = x.noStrMul || !canBeIntMultiplier(x)
        const bx = !noStrMul ? numBounds(x) : null
        valStack.push({
          ...ZERO_OTHER,
          mulIntMin: bx ? bx.min : null,
          mulIntMax: bx ? bx.max : null,
          noStrMul,
          mayBeInt: !noStrMul && x.mayBeInt,
          constTruth: noStrMul ? x.constTruth : null,
          selfHitNode: x.selfHitNode,
          walrusHitNode: x.walrusHitNode,
        })
      }
    } else if (entry.op === "unary_minus") {
      const neg = x.intVal !== null ? -x.intVal : null
      if (neg !== null && Number.isSafeInteger(neg)) {
        valStack.push({ ...ZERO_OTHER, intVal: neg === 0 ? 0 : neg, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode })
      } else {
        const noStrMul = x.noStrMul || !canBeIntMultiplier(x)
        const bx = !noStrMul ? numBounds(x) : null
        const negMin = bx !== null ? (-bx.max === 0 ? 0 : -bx.max) : null
        const negMax = bx !== null ? (-bx.min === 0 ? 0 : -bx.min) : null
        valStack.push({
          ...ZERO_OTHER,
          mulIntMin: negMin !== null && Number.isSafeInteger(negMin) ? negMin : null,
          mulIntMax: negMax !== null && Number.isSafeInteger(negMax) ? negMax : null,
          noStrMul,
          mayBeInt: !noStrMul && x.mayBeInt,
          constTruth: noStrMul ? x.constTruth : null,
          selfHitNode: x.selfHitNode,
          walrusHitNode: x.walrusHitNode,
        })
      }
    } else if (entry.op === "unary_bitnot") {
      if (x.noStrMul || !canBeIntMultiplier(x)) {
        valStack.push({ ...ZERO_OTHER, noStrMul: true, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode })
      } else if (x.intVal !== null) {
        const inv = normZero(-x.intVal - 1)
        valStack.push(
          Number.isSafeInteger(inv)
            ? { ...ZERO_OTHER, intVal: inv, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode }
            : { ...ZERO_OTHER, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode },
        )
      } else {
        const bx = numBounds(x)
        const bMin = bx !== null ? normZero(-bx.max - 1) : null
        const bMax = bx !== null ? normZero(-bx.min - 1) : null
        valStack.push({
          ...ZERO_OTHER,
          mayBeInt: x.mayBeInt,
          mulIntMin: bMin !== null && Number.isSafeInteger(bMin) ? bMin : null,
          mulIntMax: bMax !== null && Number.isSafeInteger(bMax) ? bMax : null,
          selfHitNode: x.selfHitNode,
          walrusHitNode: x.walrusHitNode,
        })
      }
    } else {
      valStack.push({ ...ZERO_OTHER, selfHitNode: x.selfHitNode, walrusHitNode: x.walrusHitNode })
    }
    return true
  }
  return false
}

function reduceBinaryBitwise(st: RhsEvalState, entry: OpEntry, a: ExprVal, b: ExprVal, walrusHit: number): void {
  const { arena, valStack } = st
  if (entry.op === "&" || entry.op === "^") {
    if (
      a.kind === "dict" ||
      b.kind === "dict" ||
      a.kind === "set" ||
      b.kind === "set" ||
      a.mayBeDict ||
      b.mayBeDict ||
      a.mayBeSet ||
      b.mayBeSet
    ) {
      let mayBeInt = false
      let mulIntMin: number | null = null
      let mulIntMax: number | null = null
      if (!cantBeIntMulPair(a, b)) {
        mayBeInt = true
        const ba = numBounds(a)
        const bb = numBounds(b)
        if (ba !== null && bb !== null && ba.min >= 0 && bb.min >= 0) {
          if (entry.op === "&") {
            mulIntMin = 0
            mulIntMax = normZero(Math.min(ba.max, bb.max))
          } else {
            const mask = bitMaskForMax(Math.max(ba.max, bb.max))
            if (mask !== null) {
              mulIntMin = 0
              mulIntMax = mask
            }
          }
        }
      }
      const bothSet = ((a.kind === "set" || a.mayBeSet) && canBeSet(b)) || ((b.kind === "set" || b.mayBeSet) && canBeSet(a))
      if (!bothSet) {
        const pa = promoteForBranch(arena, a)
        const pb = promoteForBranch(arena, b)
        valStack.push({
          ...ZERO_OTHER,
          selfHitNode: arenaPair(arena, pa.selfHit, pb.selfHit),
          walrusHitNode: walrusHit,
          noStrMul: !mayBeInt,
          mayBeInt,
          mulIntMin,
          mulIntMax,
        })
      } else {
        const joined = joinBranch(arena, a, b)
        const outKind: ExprKind =
          a.kind === "set" && b.kind === "set"
            ? "set"
            : (a.kind === "set" && isNoPayloadOtherOrCmp(b)) || (b.kind === "set" && isNoPayloadOtherOrCmp(a))
              ? "set"
              : joined.kind === "other"
                ? "set"
                : joined.kind
        valStack.push({
          ...joined,
          kind: outKind,
          noStrMul: false,
          mayBeList: false,
          mayBeDict: false,
          mayBeSet: true,
          dictKeyIntDepthMask: 0,
          dictKeyBounds: null,
          dictKeyListDepthMask: 0,
          dictKeySetDepthMask: 0,
          pairElems: null,
          constTruth: null,
          mayBeInt,
          mulIntMin,
          mulIntMax,
        })
      }
      return
    }
    const noStrMul = cantBeIntMulPair(a, b)
    const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
    if (!noStrMul && a.intVal !== null && b.intVal !== null && Number.isSafeInteger(a.intVal) && Number.isSafeInteger(b.intVal)) {
      const r = Number(entry.op === "&" ? BigInt(a.intVal) & BigInt(b.intVal) : BigInt(a.intVal) ^ BigInt(b.intVal))
      valStack.push({
        ...ZERO_OTHER,
        intVal: Number.isSafeInteger(r) ? normZero(r) : null,
        selfHitNode: hit,
        walrusHitNode: walrusHit,
      })
    } else {
      const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
      const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
      if (ba !== null && bb !== null && ba.min >= 0 && bb.min >= 0) {
        if (entry.op === "&") {
          valStack.push({
            ...ZERO_OTHER,
            noStrMul,
            mulIntMin: 0,
            mulIntMax: normZero(Math.min(ba.max, bb.max)),
            selfHitNode: hit,
            walrusHitNode: walrusHit,
          })
        } else {
          const mask = bitMaskForMax(Math.max(ba.max, bb.max))
          valStack.push({
            ...ZERO_OTHER,
            noStrMul,
            mulIntMin: mask !== null ? 0 : null,
            mulIntMax: mask,
            selfHitNode: hit,
            walrusHitNode: walrusHit,
          })
        }
      } else {
        valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
      }
    }
  } else if (entry.op === "|") {
    if (
      a.kind === "dict" ||
      b.kind === "dict" ||
      a.kind === "set" ||
      b.kind === "set" ||
      a.mayBeDict ||
      b.mayBeDict ||
      a.mayBeSet ||
      b.mayBeSet
    ) {
      let mayBeInt = false
      let mulIntMin: number | null = null
      let mulIntMax: number | null = null
      if (canBeIntMultiplier(a) && canBeIntMultiplier(b) && !a.noStrMul && !b.noStrMul) {
        mayBeInt = true
        const ba = numBounds(a)
        const bb = numBounds(b)
        if (ba !== null && bb !== null && ba.min >= 0 && bb.min >= 0) {
          const mask = bitMaskForMax(Math.max(ba.max, bb.max))
          if (mask !== null) {
            mulIntMin = Math.max(ba.min, bb.min)
            mulIntMax = mask
          }
        }
      }
      const bothDict = ((a.kind === "dict" || a.mayBeDict) && canBeDict(b)) || ((b.kind === "dict" || b.mayBeDict) && canBeDict(a))
      const bothSet = ((a.kind === "set" || a.mayBeSet) && canBeSet(b)) || ((b.kind === "set" || b.mayBeSet) && canBeSet(a))
      if (!bothDict && !bothSet) {
        const pa = promoteForBranch(arena, a)
        const pb = promoteForBranch(arena, b)
        valStack.push({
          ...ZERO_OTHER,
          selfHitNode: arenaPair(arena, pa.selfHit, pb.selfHit),
          walrusHitNode: walrusHit,
          noStrMul: !mayBeInt,
          mayBeInt,
          mulIntMin,
          mulIntMax,
        })
      } else {
        const joined = joinBranch(arena, a, b)
        const outKind: ExprKind =
          a.kind === "dict" && b.kind === "dict"
            ? "dict"
            : a.kind === "set" && b.kind === "set"
              ? "set"
              : bothDict && !bothSet && ((a.kind === "dict" && isNoPayloadOtherOrCmp(b)) || (b.kind === "dict" && isNoPayloadOtherOrCmp(a)))
                ? "dict"
                : bothSet && !bothDict && ((a.kind === "set" && isNoPayloadOtherOrCmp(b)) || (b.kind === "set" && isNoPayloadOtherOrCmp(a)))
                  ? "set"
                  : joined.kind === "other"
                    ? bothDict && !bothSet
                      ? "dict"
                      : bothSet && !bothDict
                        ? "set"
                        : "other"
                    : joined.kind
        valStack.push({
          ...joined,
          kind: outKind,
          noStrMul: outKind === "other" ? !mayBeInt : joined.noStrMul,
          mayBeList: false,
          mayBeDict: bothDict,
          mayBeSet: bothSet,
          dictKeyIntDepthMask: bothDict ? joined.dictKeyIntDepthMask : 0,
          dictKeyBounds: bothDict ? joined.dictKeyBounds : null,
          dictKeyListDepthMask: bothDict ? joined.dictKeyListDepthMask : 0,
          dictKeySetDepthMask: bothDict ? joined.dictKeySetDepthMask : 0,
          constTruth: null,
          mayBeInt,
          mulIntMin,
          mulIntMax,
        })
      }
    } else {
      const noStrMul = cantBeIntMulPair(a, b)
      const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
      if (!noStrMul && a.intVal !== null && b.intVal !== null && Number.isSafeInteger(a.intVal) && Number.isSafeInteger(b.intVal)) {
        const r = Number(BigInt(a.intVal) | BigInt(b.intVal))
        valStack.push({
          ...ZERO_OTHER,
          intVal: Number.isSafeInteger(r) ? normZero(r) : null,
          selfHitNode: hit,
          walrusHitNode: walrusHit,
        })
      } else {
        const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
        const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
        if (ba !== null && bb !== null && ba.min >= 0 && bb.min >= 0) {
          const mask = bitMaskForMax(Math.max(ba.max, bb.max))
          valStack.push({
            ...ZERO_OTHER,
            noStrMul,
            mulIntMin: mask !== null ? Math.max(ba.min, bb.min) : null,
            mulIntMax: mask,
            selfHitNode: hit,
            walrusHitNode: walrusHit,
          })
        } else {
          valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
        }
      }
    }
  } else {
    valStack.push({
      ...ZERO_OTHER,
      noStrMul: cantBeIntMulPair(a, b),
      selfHitNode: arenaPair(arena, a.selfHitNode, b.selfHitNode),
      walrusHitNode: walrusHit,
    })
  }
}

export function reduceOps(st: RhsEvalState, opBase: number, valBase: number, minPrec: number): void {
  const { arena, valStack, opStack } = st
  while (opStack.length > opBase && opStack[opStack.length - 1]!.prec >= minPrec) {
    const entry = opStack.pop()!
    if (reduceUnary(st, entry, valBase)) continue
    if (valStack.length < valBase + 2) {
      if (valStack.length > valBase) valStack[valStack.length - 1] = ZERO_OTHER
      continue
    }
    const b = valStack.pop()!
    const a = valStack.pop()!
    const walrusHit = arenaPair(arena, a.walrusHitNode, b.walrusHitNode)
    if (reduceBinaryArith(st, entry, a, b, walrusHit)) continue
    reduceBinaryBitwise(st, entry, a, b, walrusHit)
  }
}