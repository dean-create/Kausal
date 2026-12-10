import { evalBoolOp, evalStringMul } from "./secret-expr-mul"
import { canBeIntMultiplier, cantBeIntMulPair, evalPlus, isNoPayloadOtherOrCmp, numBounds, promoteForBranch } from "./secret-expr-ops"
import { ZERO_CMP, ZERO_OTHER, arenaPair, canBeSet, clearGroupingProps, copyContainerMeta, hasAnyElemInfo } from "./secret-expr-val"
import { type CtrlFrame, type OpEntry, normZero, pyFloorDivNum, pyModNum, pyPowNum } from "./secret-rhs-lexer"
import { type ExprKind, type ExprVal, type OuterQuote, type SpanArena, type UnclosedMemo } from "./secret-types"

export type RhsEvalState = {
  readonly text: string
  readonly rhsStart: number
  readonly scanLimit: number
  readonly allowRhsNewlines: boolean
  readonly inLineComment: boolean
  readonly escapedOnly: boolean
  readonly outerQuote: OuterQuote
  readonly lineStrQ: '"' | "'" | null
  readonly tripleStrQ: '"""' | "'''" | null
  readonly lineEnd: number
  readonly unclosedMemo: UnclosedMemo
  readonly arena: SpanArena
  readonly commentKey: number
  readonly valStack: ExprVal[]
  readonly opStack: OpEntry[]
  readonly frameStack: CtrlFrame[]
  cur: number
  expectOperand: boolean
  lastAtomWasStrLiteral: boolean
  prevStrWasEscaped: boolean
  hitUnclosedStr: number
}

export type RhsStepResult = "continue" | "break" | "fallthrough" | { done: true; value: { val: ExprVal; unclosedStrResumePos: number } }

export const popVal = (st: RhsEvalState, valBase: number): ExprVal => (st.valStack.length > valBase ? st.valStack.pop()! : ZERO_OTHER)

export function reduceBinaryArith(st: RhsEvalState, entry: OpEntry, a: ExprVal, b: ExprVal, walrusHit: number): boolean {
const { text, inLineComment, arena, valStack } = st
  if (entry.op === "+") {
    if (a.intVal !== null && b.intVal !== null) {
      const sum = a.intVal + b.intVal
      const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
      valStack.push(
        Number.isSafeInteger(sum)
          ? { ...ZERO_OTHER, intVal: sum, selfHitNode: hit, walrusHitNode: walrusHit }
          : { ...ZERO_OTHER, selfHitNode: hit, walrusHitNode: walrusHit },
      )
    } else if (
      isNoPayloadOtherOrCmp(a) &&
      isNoPayloadOtherOrCmp(b) &&
      !a.mayBeList &&
      !b.mayBeList &&
      !a.mayBeDict &&
      !b.mayBeDict &&
      !a.mayBeSet &&
      !b.mayBeSet &&
      !a.hasUnknownOther &&
      !b.hasUnknownOther &&
      !hasAnyElemInfo(a) &&
      !hasAnyElemInfo(b)
    ) {
      const noStrMul = a.noStrMul || b.noStrMul
      const ba = !noStrMul ? numBounds(a) : null
      const bb = !noStrMul ? numBounds(b) : null
      const sumMin = ba !== null && bb !== null ? ba.min + bb.min : null
      const sumMax = ba !== null && bb !== null ? ba.max + bb.max : null
      valStack.push({
        ...ZERO_OTHER,
        noStrMul,
        mayBeInt: !noStrMul && (a.mayBeInt || b.mayBeInt),
        mulIntMin: sumMin !== null && Number.isSafeInteger(sumMin) ? sumMin : null,
        mulIntMax: sumMax !== null && Number.isSafeInteger(sumMax) ? sumMax : null,
        selfHitNode: arenaPair(arena, a.selfHitNode, b.selfHitNode),
        walrusHitNode: walrusHit,
      })
    } else {
      const plusRes = evalPlus(arena, text, a, b, inLineComment)
      if (!a.noStrMul && !b.noStrMul && canBeIntMultiplier(a) && canBeIntMultiplier(b)) {
        const ba = numBounds(a)
        const bb = numBounds(b)
        plusRes.mayBeInt = true
        if (ba !== null && bb !== null) {
          const sumMin = ba.min + bb.min
          const sumMax = ba.max + bb.max
          plusRes.mulIntMin = Number.isSafeInteger(sumMin) ? normZero(sumMin) : null
          plusRes.mulIntMax = Number.isSafeInteger(sumMax) ? normZero(sumMax) : null
        }
      }
      valStack.push(plusRes)
    }
  } else if (entry.op === "-") {
    if ((a.kind === "set" || a.mayBeSet) && canBeSet(b)) {
      const pa = promoteForBranch(arena, a)
      const pb = promoteForBranch(arena, b)
      const cantInt = cantBeIntMulPair(a, b)
      let mayBeInt = false
      let mulIntMin: number | null = null
      let mulIntMax: number | null = null
      if (!cantInt) {
        mayBeInt = true
        const ba = numBounds(a)
        const bb = numBounds(b)
        if (ba !== null && bb !== null) {
          const dMin = ba.min - bb.max
          const dMax = ba.max - bb.min
          mulIntMin = Number.isSafeInteger(dMin) ? normZero(dMin) : null
          mulIntMax = Number.isSafeInteger(dMax) ? normZero(dMax) : null
        }
      }
      const hasStrPayload = a.units > 0 || pa.remSpan >= 0 || pa.remCond >= 0 || a.fromCondCmp
      const outKind: ExprKind = a.kind === "set" ? "set" : hasStrPayload ? "str" : "set"
      valStack.push({
        ...ZERO_OTHER,
        kind: outKind,
        units: a.units,
        nonCondUnits: a.nonCondUnits,
        minNonCondUnits: a.minNonCondUnits,
        condUnits: pa.remCondUnits,
        condSafe: pa.remCondSafe,
        spanNode: pa.remSpan,
        condSpanNode: pa.remCond,
        selfHitNode: arenaPair(arena, pa.selfHit, pb.selfHit),
        walrusHitNode: walrusHit,
        unhitUnits: pa.remUnhit,
        fromCondCmp: a.fromCondCmp,
        noStrMul: false,
        mayBeInt,
        mulIntMin,
        mulIntMax,
        mayBeSet: true,
        hasUnknownOther: a.hasUnknownOther,
        elemIntDepthMask: a.elemIntDepthMask,
        elemBounds: a.elemBounds,
        elemListDepthMask: a.elemListDepthMask,
        elemDictDepthMask: a.elemDictDepthMask,
        elemSetDepthMask: a.elemSetDepthMask,
        elemPairElems: a.elemPairElems,
      })
    } else if (a.intVal !== null && b.intVal !== null) {
      const diff = a.intVal - b.intVal
      const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
      valStack.push(
        Number.isSafeInteger(diff)
          ? { ...ZERO_OTHER, intVal: diff, selfHitNode: hit, walrusHitNode: walrusHit }
          : { ...ZERO_OTHER, selfHitNode: hit, walrusHitNode: walrusHit },
      )
    } else {
      const noStrMul = cantBeIntMulPair(a, b)
      const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
      const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
      const diffMin = ba !== null && bb !== null ? ba.min - bb.max : null
      const diffMax = ba !== null && bb !== null ? ba.max - bb.min : null
      valStack.push({
        ...ZERO_OTHER,
        noStrMul,
        mayBeInt: !noStrMul && (a.mayBeInt || b.mayBeInt),
        mulIntMin: diffMin !== null && Number.isSafeInteger(diffMin) ? diffMin : null,
        mulIntMax: diffMax !== null && Number.isSafeInteger(diffMax) ? diffMax : null,
        selfHitNode: arenaPair(arena, a.selfHitNode, b.selfHitNode),
        walrusHitNode: walrusHit,
      })
    }
  } else if (entry.op === "or" || entry.op === "and") {
    valStack.push(evalBoolOp(arena, entry.op, a, b))
  } else if (entry.op === "cmp") {
    valStack.push(ZERO_CMP)
  } else if (entry.op === ":=") {
    const pb = promoteForBranch(arena, b)
    const out = clearGroupingProps(arena, b)
    out.selfHitNode = pb.selfHit
    out.walrusHitNode = arenaPair(arena, b.walrusHitNode, pb.selfHit)
    out.spanNode = pb.remSpan
    out.condSpanNode = pb.remCond
    out.unhitUnits = pb.remUnhit
    out.condUnits = pb.remCondUnits
    out.condSafe = pb.remCondSafe
    out.intVal = b.intVal
    out.mulIntMin = b.mulIntMin
    out.mulIntMax = b.mulIntMax
    out.noStrMul = b.noStrMul
    out.mayBeInt = b.mayBeInt
    out.constTruth = b.constTruth
    copyContainerMeta(out, b)
    valStack.push(out)
  } else if (entry.op === "*") {
    if (a.intVal !== null && b.intVal !== null) {
      const prod = a.intVal * b.intVal
      const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
      valStack.push(
        Number.isSafeInteger(prod)
          ? { ...ZERO_OTHER, intVal: prod, selfHitNode: hit, walrusHitNode: walrusHit }
          : { ...ZERO_OTHER, selfHitNode: hit, walrusHitNode: walrusHit },
      )
    } else {
      valStack.push(evalStringMul(arena, a, b))
    }
  } else if (entry.op === "**") {
    const noStrMul = cantBeIntMulPair(a, b)
    const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
    if (!noStrMul && a.intVal !== null && b.intVal !== null) {
      if (b.intVal < 0) {
        valStack.push({ ...ZERO_OTHER, noStrMul: true, selfHitNode: hit, walrusHitNode: walrusHit })
      } else {
        const p = pyPowNum(a.intVal, b.intVal)
        valStack.push({ ...ZERO_OTHER, intVal: p, selfHitNode: hit, walrusHitNode: walrusHit })
      }
    } else {
      const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
      const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
      if (ba !== null && bb !== null && bb.min >= 0 && bb.max <= 53) {
        const sa: number[] = [ba.min, ba.max]
        if (ba.min < 0 && ba.max > 0) sa.push(0)
        if (ba.min < -1 && ba.max >= -1) sa.push(-1)
        if (ba.min <= 1 && ba.max > 1) sa.push(1)
        const sb: number[] = [bb.min, bb.max]
        if (bb.max - 1 > bb.min) sb.push(bb.max - 1)
        if (bb.min === 0 && bb.max > 1) sb.push(1)
        let pMin: number | null = null
        let pMax: number | null = null
        let ok = true
        for (const x of sa) {
          for (const e of sb) {
            const v = pyPowNum(x, e)
            if (v === null) {
              ok = false
              break
            }
            if (pMin === null || v < pMin) pMin = v
            if (pMax === null || v > pMax) pMax = v
          }
          if (!ok) break
        }
        valStack.push({
          ...ZERO_OTHER,
          noStrMul,
          mulIntMin: ok ? pMin : null,
          mulIntMax: ok ? pMax : null,
          selfHitNode: hit,
          walrusHitNode: walrusHit,
        })
      } else {
        valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
      }
    }
  } else if (entry.op === "//") {
    const noStrMul = cantBeIntMulPair(a, b)
    const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
    if (!noStrMul && a.intVal !== null && b.intVal !== null && b.intVal !== 0) {
      valStack.push({ ...ZERO_OTHER, intVal: pyFloorDivNum(a.intVal, b.intVal), selfHitNode: hit, walrusHitNode: walrusHit })
    } else {
      const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
      const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
      if (ba !== null && bb !== null && (bb.min > 0 || bb.max < 0)) {
        const q1 = pyFloorDivNum(ba.min, bb.min)
        const q2 = pyFloorDivNum(ba.min, bb.max)
        const q3 = pyFloorDivNum(ba.max, bb.min)
        const q4 = pyFloorDivNum(ba.max, bb.max)
        if (q1 !== null && q2 !== null && q3 !== null && q4 !== null) {
          valStack.push({
            ...ZERO_OTHER,
            noStrMul,
            mulIntMin: Math.min(q1, q2, q3, q4),
            mulIntMax: Math.max(q1, q2, q3, q4),
            selfHitNode: hit,
            walrusHitNode: walrusHit,
          })
        } else {
          valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
        }
      } else {
        valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
      }
    }
  } else if (entry.op === "%") {
    const noStrMul = cantBeIntMulPair(a, b)
    const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
    if (!noStrMul && a.intVal !== null && b.intVal !== null && b.intVal !== 0) {
      valStack.push({ ...ZERO_OTHER, intVal: pyModNum(a.intVal, b.intVal), selfHitNode: hit, walrusHitNode: walrusHit })
    } else {
      const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
      const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
      if (ba !== null && bb !== null && (bb.min > 0 || bb.max < 0)) {
        const rMin = bb.min > 0 ? 0 : normZero(bb.min + 1)
        const rMax = bb.min > 0 ? normZero(bb.max - 1) : 0
        valStack.push({
          ...ZERO_OTHER,
          noStrMul,
          mulIntMin: Number.isSafeInteger(rMin) ? rMin : null,
          mulIntMax: Number.isSafeInteger(rMax) ? rMax : null,
          selfHitNode: hit,
          walrusHitNode: walrusHit,
        })
      } else {
        valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
      }
    }
  } else if (entry.op === "<<") {
    const noStrMul = cantBeIntMulPair(a, b)
    const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
    const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
    const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
    if (ba !== null && bb !== null && bb.min >= 0 && bb.max <= 30) {
      const multMin = 1 << bb.min
      const multMax = 1 << bb.max
      const s1 = ba.min * multMin
      const s2 = ba.min * multMax
      const s3 = ba.max * multMin
      const s4 = ba.max * multMax
      const sMin = Math.min(s1, s2, s3, s4)
      const sMax = Math.max(s1, s2, s3, s4)
      if (a.intVal !== null && b.intVal !== null && Number.isSafeInteger(sMin)) {
        valStack.push({ ...ZERO_OTHER, intVal: normZero(sMin), selfHitNode: hit, walrusHitNode: walrusHit })
      } else {
        valStack.push({
          ...ZERO_OTHER,
          noStrMul,
          mulIntMin: Number.isSafeInteger(sMin) ? normZero(sMin) : null,
          mulIntMax: Number.isSafeInteger(sMax) ? normZero(sMax) : null,
          selfHitNode: hit,
          walrusHitNode: walrusHit,
        })
      }
    } else {
      valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
    }
  } else if (entry.op === ">>") {
    const noStrMul = cantBeIntMulPair(a, b)
    const ba = !noStrMul && (isNoPayloadOtherOrCmp(a) || a.mayBeInt) ? numBounds(a) : null
    const bb = !noStrMul && (isNoPayloadOtherOrCmp(b) || b.mayBeInt) ? numBounds(b) : null
    const hit = arenaPair(arena, a.selfHitNode, b.selfHitNode)
    if (ba !== null && bb !== null && bb.min >= 0 && bb.max <= 30) {
      const dMin = 2 ** bb.min
      const dMax = 2 ** bb.max
      const r1 = Math.floor(ba.min / dMin)
      const r2 = Math.floor(ba.min / dMax)
      const r3 = Math.floor(ba.max / dMin)
      const r4 = Math.floor(ba.max / dMax)
      const sMin = normZero(Math.min(r1, r2, r3, r4))
      const sMax = normZero(Math.max(r1, r2, r3, r4))
      if (a.intVal !== null && b.intVal !== null && Number.isSafeInteger(sMin)) {
        valStack.push({ ...ZERO_OTHER, intVal: sMin, selfHitNode: hit, walrusHitNode: walrusHit })
      } else {
        valStack.push({
          ...ZERO_OTHER,
          noStrMul,
          mulIntMin: Number.isSafeInteger(sMin) ? sMin : null,
          mulIntMax: Number.isSafeInteger(sMax) ? sMax : null,
          selfHitNode: hit,
          walrusHitNode: walrusHit,
        })
      }
    } else {
      valStack.push({ ...ZERO_OTHER, noStrMul, selfHitNode: hit, walrusHitNode: walrusHit })
    }
  } else {
    return false
  }
  return true
}