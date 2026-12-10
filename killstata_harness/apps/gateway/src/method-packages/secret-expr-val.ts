import { canBeIntMultiplier, numBounds } from "./secret-expr-ops"
import { type ExprVal, type IntBound, type PairElems, type SpanArena } from "./secret-types"

export const ZERO_OTHER: ExprVal = {
  kind: "other",
  units: 0,
  nonCondUnits: 0,
  minNonCondUnits: 0,
  condUnits: 0,
  condSafe: false,
  spanNode: -1,
  condSpanNode: -1,
  selfHitNode: -1,
  walrusHitNode: -1,
  unhitUnits: 0,
  segRun: null,
  segRunMustEmit: false,
  fromCondCmp: false,
  intVal: null,
  mulIntMin: null,
  mulIntMax: null,
  noStrMul: false,
  mayBeInt: false,
  constTruth: null,
  elemIntDepthMask: 0,
  elemBounds: null,
  mayBeList: false,
  mayBeDict: false,
  mayBeSet: false,
  hasUnknownOther: false,
  elemListDepthMask: 0,
  elemDictDepthMask: 0,
  elemSetDepthMask: 0,
  dictKeyIntDepthMask: 0,
  dictKeyBounds: null,
  dictKeyListDepthMask: 0,
  dictKeySetDepthMask: 0,
  pairElems: null,
  elemPairElems: null,
  isBareIdent: false,
  identName: null,
  isPlainStrLiteral: false,
  methodReceiver: null,
  methodReturnKind: null,
}
export const ZERO_CMP: ExprVal = { ...ZERO_OTHER, kind: "cmp" }
export const ZERO_STR: ExprVal = { ...ZERO_OTHER, kind: "str" }

export function createSpanArena(): SpanArena {
  return { kind: [], left: [], right: [], emitted: [] }
}

export function arenaAllocLeaf(arena: SpanArena, start: number, end: number): number {
  if (start >= end) return -1
  const id = arena.kind.length
  arena.kind.push(0)
  arena.left.push(start)
  arena.right.push(end)
  arena.emitted.push(0)
  return id
}

export function arenaPair(arena: SpanArena, a: number, b: number): number {
  if (a < 0) return b
  if (b < 0) return a
  if (a === b) return a
  const id = arena.kind.length
  arena.kind.push(1)
  arena.left.push(a)
  arena.right.push(b)
  arena.emitted.push(0)
  return id
}

export function cloneExprVal(v: ExprVal): ExprVal {
  return { ...v }
}

export function finalizeSegRunInPlace(arena: SpanArena, v: ExprVal): void {
  if (!v.segRun) return
  const sr = v.segRun
  v.segRun = null
  const mustEmit = v.segRunMustEmit
  v.segRunMustEmit = false
  if (sr.allMasked) return
  const leaf = arenaAllocLeaf(arena, sr.contentStart, sr.contentEnd)
  if (leaf < 0) return
  if (mustEmit) {
    v.selfHitNode = arenaPair(arena, v.selfHitNode, leaf)
  } else {
    v.spanNode = arenaPair(arena, v.spanNode, leaf)
  }
}

export function clearGroupingProps(arena: SpanArena, v: ExprVal): ExprVal {
  const out = cloneExprVal(v)
  finalizeSegRunInPlace(arena, out)
  out.intVal = null
  out.mulIntMin = null
  out.mulIntMax = null
  out.noStrMul = false
  out.mayBeInt = false
  out.constTruth = null
  out.elemIntDepthMask = 0
  out.elemBounds = null
  out.mayBeList = false
  out.mayBeDict = false
  out.mayBeSet = false
  out.hasUnknownOther = false
  out.elemListDepthMask = 0
  out.elemDictDepthMask = 0
  out.elemSetDepthMask = 0
  out.dictKeyIntDepthMask = 0
  out.dictKeyBounds = null
  out.dictKeyListDepthMask = 0
  out.dictKeySetDepthMask = 0
  out.pairElems = null
  out.elemPairElems = null
  out.isBareIdent = false
  out.identName = null
  out.isPlainStrLiteral = false
  out.methodReceiver = null
  out.methodReturnKind = null
  return out
}

export function copyContainerMeta(dst: ExprVal, src: ExprVal): void {
  dst.elemIntDepthMask = src.elemIntDepthMask
  dst.elemBounds = src.elemBounds
  dst.mayBeList = src.mayBeList
  dst.mayBeDict = src.mayBeDict
  dst.mayBeSet = src.mayBeSet
  dst.hasUnknownOther = src.hasUnknownOther
  dst.elemListDepthMask = src.elemListDepthMask
  dst.elemDictDepthMask = src.elemDictDepthMask
  dst.elemSetDepthMask = src.elemSetDepthMask
  dst.dictKeyIntDepthMask = src.dictKeyIntDepthMask
  dst.dictKeyBounds = src.dictKeyBounds
  dst.dictKeyListDepthMask = src.dictKeyListDepthMask
  dst.dictKeySetDepthMask = src.dictKeySetDepthMask
  dst.pairElems = src.pairElems
  dst.elemPairElems = src.elemPairElems
}

export function hasAnyElemInfo(v: ExprVal): boolean {
  return (
    v.elemIntDepthMask !== 0 ||
    v.elemListDepthMask !== 0 ||
    v.elemDictDepthMask !== 0 ||
    v.elemSetDepthMask !== 0 ||
    v.dictKeyIntDepthMask !== 0 ||
    v.dictKeyListDepthMask !== 0 ||
    v.dictKeySetDepthMask !== 0
  )
}

export function makePairElems(kPacked: ExprVal, vPacked: ExprVal): PairElems {
  return {
    keyIntMask: kPacked.elemIntDepthMask,
    keyBounds: kPacked.elemBounds,
    keyListMask: kPacked.elemListDepthMask,
    keyDictMask: kPacked.elemDictDepthMask,
    keySetMask: kPacked.elemSetDepthMask,
    valIntMask: vPacked.elemIntDepthMask,
    valBounds: vPacked.elemBounds,
    valListMask: vPacked.elemListDepthMask,
    valDictMask: vPacked.elemDictDepthMask,
    valSetMask: vPacked.elemSetDepthMask,
    valDictKeyMask: vPacked.dictKeyIntDepthMask,
    valDictKeyBounds: vPacked.dictKeyBounds,
    valDictKeyListMask: vPacked.dictKeyListDepthMask,
    valDictKeySetMask: vPacked.dictKeySetDepthMask,
  }
}

export function mergePairElems(a: PairElems | null, b: PairElems | null): PairElems | null {
  if (a === null || b === null) return null
  if (a === b) return a
  const kInt = mergeDepthIntInfo(a.keyIntMask, a.keyBounds, b.keyIntMask, b.keyBounds)
  const vInt = mergeDepthIntInfo(a.valIntMask, a.valBounds, b.valIntMask, b.valBounds)
  const vDk = mergeDepthIntInfo(a.valDictKeyMask, a.valDictKeyBounds, b.valDictKeyMask, b.valDictKeyBounds)
  return {
    keyIntMask: kInt.mask,
    keyBounds: kInt.bounds,
    keyListMask: (a.keyListMask | b.keyListMask) >>> 0,
    keyDictMask: (a.keyDictMask | b.keyDictMask) >>> 0,
    keySetMask: (a.keySetMask | b.keySetMask) >>> 0,
    valIntMask: vInt.mask,
    valBounds: vInt.bounds,
    valListMask: (a.valListMask | b.valListMask) >>> 0,
    valDictMask: (a.valDictMask | b.valDictMask) >>> 0,
    valSetMask: (a.valSetMask | b.valSetMask) >>> 0,
    valDictKeyMask: vDk.mask,
    valDictKeyBounds: vDk.bounds,
    valDictKeyListMask: (a.valDictKeyListMask | b.valDictKeyListMask) >>> 0,
    valDictKeySetMask: (a.valDictKeySetMask | b.valDictKeySetMask) >>> 0,
  }
}

export function isEmptyKnownContainer(v: ExprVal): boolean {
  return (
    v.constTruth === false &&
    (v.kind === "list" || v.kind === "dict" || v.kind === "set") &&
    !hasAnyElemInfo(v) &&
    v.units === 0 &&
    v.spanNode < 0 &&
    v.condSpanNode < 0
  )
}

export function mergeElemPairElems(a: ExprVal, b: ExprVal): PairElems | null {
  if (a.elemPairElems !== null && b.elemPairElems !== null) return mergePairElems(a.elemPairElems, b.elemPairElems)
  if (a.elemPairElems !== null && isEmptyKnownContainer(b)) return a.elemPairElems
  if (b.elemPairElems !== null && isEmptyKnownContainer(a)) return b.elemPairElems
  return null
}

export function canBeList(v: ExprVal): boolean {
  return v.kind === "list" || v.mayBeList || v.hasUnknownOther || isUnknownOtherContainer(v)
}

export function canBeDict(v: ExprVal): boolean {
  return v.kind === "dict" || v.mayBeDict || v.hasUnknownOther || isUnknownOtherContainer(v)
}

export function canBeSet(v: ExprVal): boolean {
  return v.kind === "set" || v.mayBeSet || v.hasUnknownOther || isUnknownOtherContainer(v)
}

export function depthBoundsEqual(
  mask: number,
  a: ReadonlyArray<IntBound | null> | null,
  b: ReadonlyArray<IntBound | null> | null,
): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  const len = 32 - Math.clz32(mask)
  for (let d = 0; d < len; d++) {
    if (((mask >>> d) & 1) === 0) continue
    const ba = d < a.length ? (a[d] ?? null) : null
    const bb = d < b.length ? (b[d] ?? null) : null
    if (ba === bb) continue
    if (ba === null || bb === null || ba.min !== bb.min || ba.max !== bb.max) return false
  }
  return true
}

export function mergeDepthIntInfo(
  aMask: number,
  aBounds: ReadonlyArray<IntBound | null> | null,
  bMask: number,
  bBounds: ReadonlyArray<IntBound | null> | null,
): { mask: number; bounds: ReadonlyArray<IntBound | null> | null } {
  const outMask = (aMask | bMask) >>> 0
  if (outMask === 0) return { mask: 0, bounds: null }
  if (aMask === 0) return { mask: bMask, bounds: bBounds }
  if (bMask === 0) return { mask: aMask, bounds: aBounds }
  if (aMask === bMask && depthBoundsEqual(aMask, aBounds, bBounds)) {
    return { mask: aMask, bounds: aBounds }
  }
  const len = 32 - Math.clz32(outMask)
  const out: Array<IntBound | null> = new Array(len)
  for (let d = 0; d < len; d++) {
    const inA = ((aMask >>> d) & 1) !== 0
    const inB = ((bMask >>> d) & 1) !== 0
    if (!inA && !inB) {
      out[d] = null
    } else if (inA && inB) {
      const ba = aBounds && d < aBounds.length ? (aBounds[d] ?? null) : null
      const bb = bBounds && d < bBounds.length ? (bBounds[d] ?? null) : null
      out[d] = ba !== null && bb !== null ? { min: Math.min(ba.min, bb.min), max: Math.max(ba.max, bb.max) } : null
    } else if (inA) {
      out[d] = aBounds && d < aBounds.length ? (aBounds[d] ?? null) : null
    } else {
      out[d] = bBounds && d < bBounds.length ? (bBounds[d] ?? null) : null
    }
  }
  return { mask: outMask, bounds: out }
}

export function shiftDepthUp(
  rawMayBeInt: boolean,
  rawBounds0: IntBound | null,
  mask: number,
  bounds: ReadonlyArray<IntBound | null> | null,
): { mask: number; bounds: ReadonlyArray<IntBound | null> | null } {
  const nextMask = (((mask << 1) >>> 0) | (rawMayBeInt ? 1 : 0)) >>> 0
  if (nextMask === 0) return { mask: 0, bounds: null }
  const len = 32 - Math.clz32(nextMask)
  const out: Array<IntBound | null> = new Array(len)
  out[0] = rawMayBeInt ? rawBounds0 : null
  const srcLen = bounds ? bounds.length : 0
  for (let d = 1; d < len; d++) {
    out[d] = ((nextMask >>> d) & 1) !== 0 && d - 1 < srcLen ? (bounds![d - 1] ?? null) : null
  }
  return { mask: nextMask, bounds: out }
}

export function shiftDepthDown(
  mask: number,
  bounds: ReadonlyArray<IntBound | null> | null,
): { headMayBeInt: boolean; headBounds: IntBound | null; nextMask: number; nextBounds: ReadonlyArray<IntBound | null> | null } {
  const headMayBeInt = (mask & 1) !== 0
  const headBounds = headMayBeInt && bounds && bounds.length > 0 ? (bounds[0] ?? null) : null
  const nextMask = mask >>> 1
  if (nextMask === 0) return { headMayBeInt, headBounds, nextMask: 0, nextBounds: null }
  const nextBounds = bounds && bounds.length > 1 ? bounds.slice(1) : null
  return { headMayBeInt, headBounds, nextMask, nextBounds }
}

export function withUnknownBit0(
  mask: number,
  bounds: ReadonlyArray<IntBound | null> | null,
): { mask: number; bounds: ReadonlyArray<IntBound | null> | null } {
  const outMask = (mask | 1) >>> 0
  const cur0 = bounds && bounds.length > 0 ? (bounds[0] ?? null) : null
  if ((mask & 1) !== 0 && cur0 === null) return { mask: outMask, bounds }
  const len = 32 - Math.clz32(outMask)
  const out: Array<IntBound | null> = new Array(len)
  out[0] = null
  for (let d = 1; d < len; d++) {
    out[d] = ((outMask >>> d) & 1) !== 0 && bounds && d < bounds.length ? (bounds[d] ?? null) : null
  }
  return { mask: outMask, bounds: out }
}

export function mergeIntBounds(
  aMay: boolean,
  aMin: number | null,
  aMax: number | null,
  bMay: boolean,
  bMin: number | null,
  bMax: number | null,
): { mayBeInt: boolean; min: number | null; max: number | null } {
  if (!aMay && !bMay) return { mayBeInt: false, min: null, max: null }
  if (aMay && bMay) {
    if (aMax !== null && bMax !== null) {
      return { mayBeInt: true, min: Math.min(aMin ?? 0, bMin ?? 0), max: Math.max(aMax, bMax) }
    }
    return { mayBeInt: true, min: null, max: null }
  }
  if (aMay) return { mayBeInt: true, min: aMin, max: aMax }
  return { mayBeInt: true, min: bMin, max: bMax }
}

export function isUnknownOtherContainer(v: ExprVal): boolean {
  return v.kind === "other" && !v.noStrMul && v.intVal === null && v.mulIntMax === null
}

export function packGroupElem(arena: SpanArena, raw: ExprVal): ExprVal {
  const cleaned = clearGroupingProps(arena, raw)
  cleaned.noStrMul = true
  const rawIsInt = canBeIntMultiplier(raw)
  const rawBound = rawIsInt ? numBounds(raw) : null
  const shifted = shiftDepthUp(rawIsInt, rawBound, raw.elemIntDepthMask, raw.elemBounds)
  cleaned.elemIntDepthMask = shifted.mask
  cleaned.elemBounds = shifted.bounds
  const isUnk = raw.hasUnknownOther || isUnknownOtherContainer(raw)
  const rawIsList0 = raw.kind === "list" || raw.mayBeList || isUnk
  const rawIsDict0 = raw.kind === "dict" || raw.mayBeDict || isUnk
  const rawIsSet0 = raw.kind === "set" || raw.mayBeSet || isUnk
  cleaned.elemListDepthMask = (((raw.elemListDepthMask << 1) >>> 0) | (rawIsList0 ? 1 : 0)) >>> 0
  cleaned.elemDictDepthMask = (((raw.elemDictDepthMask << 1) >>> 0) | (rawIsDict0 ? 1 : 0)) >>> 0
  cleaned.elemSetDepthMask = (((raw.elemSetDepthMask << 1) >>> 0) | (rawIsSet0 ? 1 : 0)) >>> 0
  if (raw.dictKeyIntDepthMask !== 0) {
    const dkShifted = shiftDepthUp(false, null, raw.dictKeyIntDepthMask, raw.dictKeyBounds)
    cleaned.dictKeyIntDepthMask = dkShifted.mask
    cleaned.dictKeyBounds = dkShifted.bounds
  }
  cleaned.dictKeyListDepthMask = (raw.dictKeyListDepthMask << 1) >>> 0
  cleaned.dictKeySetDepthMask = (raw.dictKeySetDepthMask << 1) >>> 0
  cleaned.elemPairElems = raw.pairElems
  return cleaned
}

export function packCtorArg(
  arena: SpanArena,
  raw: ExprVal,
  isDictCtor: boolean,
  isSinglePositional: boolean,
  isDictUnpack = false,
): ExprVal {
  if (isDictCtor && isDictUnpack) {
    const elem = packGroupElem(arena, raw)
    elem.dictKeyIntDepthMask = raw.dictKeyIntDepthMask
    elem.dictKeyBounds = raw.dictKeyBounds
    elem.dictKeyListDepthMask = raw.dictKeyListDepthMask
    elem.dictKeySetDepthMask = raw.dictKeySetDepthMask
    return elem
  }
  if (!isSinglePositional) return packGroupElem(arena, raw)
  const cleaned = clearGroupingProps(arena, raw)
  cleaned.noStrMul = true
  const isUnk = raw.hasUnknownOther || isUnknownOtherContainer(raw)
  if (isDictCtor) {
    let info: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
    let dkInfo: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
    let listMask = 0
    let dictMask = 0
    let setMask = 0
    let dkListMask = 0
    let dkSetMask = 0
    if (raw.kind === "list" || raw.kind === "set" || raw.mayBeList || raw.mayBeSet) {
      if (raw.elemPairElems !== null) {
        const p = raw.elemPairElems
        info = mergeDepthIntInfo(info.mask, info.bounds, p.valIntMask, p.valBounds)
        listMask |= p.valListMask
        dictMask |= p.valDictMask
        setMask |= p.valSetMask
        dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, p.keyIntMask, p.keyBounds)
        dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, p.valDictKeyMask, p.valDictKeyBounds)
        dkListMask |= p.keyListMask | p.valDictKeyListMask
        dkSetMask |= p.keySetMask | p.valDictKeySetMask
      } else {
        const d = shiftDepthDown(raw.elemIntDepthMask, raw.elemBounds)
        info = mergeDepthIntInfo(info.mask, info.bounds, d.nextMask, d.nextBounds)
        listMask |= raw.elemListDepthMask >>> 1
        dictMask |= raw.elemDictDepthMask >>> 1
        setMask |= raw.elemSetDepthMask >>> 1
        const dk = shiftDepthDown(raw.dictKeyIntDepthMask, raw.dictKeyBounds)
        dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, dk.nextMask, dk.nextBounds)
        dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, d.nextMask, d.nextBounds)
        dkListMask |= (raw.dictKeyListDepthMask >>> 1) | (raw.elemListDepthMask >>> 1)
        dkSetMask |= (raw.dictKeySetDepthMask >>> 1) | (raw.elemSetDepthMask >>> 1)
      }
    }
    if (raw.kind === "dict" || raw.mayBeDict) {
      info = mergeDepthIntInfo(info.mask, info.bounds, raw.elemIntDepthMask, raw.elemBounds)
      listMask |= raw.elemListDepthMask
      dictMask |= raw.elemDictDepthMask
      setMask |= raw.elemSetDepthMask
      dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, raw.dictKeyIntDepthMask, raw.dictKeyBounds)
      dkListMask |= raw.dictKeyListDepthMask
      dkSetMask |= raw.dictKeySetDepthMask
    }
    if (isUnk) {
      info = withUnknownBit0(info.mask, info.bounds)
      dkInfo = withUnknownBit0(dkInfo.mask, dkInfo.bounds)
      if (raw.kind === "other") {
        info = mergeDepthIntInfo(info.mask, info.bounds, raw.elemIntDepthMask, raw.elemBounds)
        listMask |= raw.elemListDepthMask
        dictMask |= raw.elemDictDepthMask
        setMask |= raw.elemSetDepthMask
        dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, raw.dictKeyIntDepthMask, raw.dictKeyBounds)
        dkListMask |= raw.dictKeyListDepthMask
        dkSetMask |= raw.dictKeySetDepthMask
      }
    }
    cleaned.elemIntDepthMask = info.mask
    cleaned.elemBounds = info.bounds
    cleaned.elemListDepthMask = listMask >>> 0
    cleaned.elemDictDepthMask = dictMask >>> 0
    cleaned.elemSetDepthMask = setMask >>> 0
    cleaned.dictKeyIntDepthMask = dkInfo.mask
    cleaned.dictKeyBounds = dkInfo.bounds
    cleaned.dictKeyListDepthMask = dkListMask >>> 0
    cleaned.dictKeySetDepthMask = dkSetMask >>> 0
    return cleaned
  }
  let info: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
  let dkInfo: { mask: number; bounds: ReadonlyArray<IntBound | null> | null } = { mask: 0, bounds: null }
  let listMask = 0
  let dictMask = 0
  let setMask = 0
  let dkListMask = 0
  let dkSetMask = 0
  const canIterAsSeq = raw.kind === "list" || raw.kind === "set" || raw.mayBeList || raw.mayBeSet || isUnk
  if (canIterAsSeq) {
    info = mergeDepthIntInfo(info.mask, info.bounds, raw.elemIntDepthMask, raw.elemBounds)
    listMask |= raw.elemListDepthMask
    dictMask |= raw.elemDictDepthMask
    setMask |= raw.elemSetDepthMask
    dkInfo = mergeDepthIntInfo(dkInfo.mask, dkInfo.bounds, raw.dictKeyIntDepthMask, raw.dictKeyBounds)
    dkListMask |= raw.dictKeyListDepthMask
    dkSetMask |= raw.dictKeySetDepthMask
  }
  if (raw.kind === "dict" || raw.mayBeDict) {
    info = mergeDepthIntInfo(info.mask, info.bounds, raw.dictKeyIntDepthMask, raw.dictKeyBounds)
    listMask |= raw.dictKeyListDepthMask
    setMask |= raw.dictKeySetDepthMask
  }
  if (isUnk) {
    info = withUnknownBit0(info.mask, info.bounds)
  }
  cleaned.elemIntDepthMask = info.mask
  cleaned.elemBounds = info.bounds
  cleaned.elemListDepthMask = listMask >>> 0
  cleaned.elemDictDepthMask = dictMask >>> 0
  cleaned.elemSetDepthMask = setMask >>> 0
  cleaned.dictKeyIntDepthMask = dkInfo.mask
  cleaned.dictKeyBounds = dkInfo.bounds
  cleaned.dictKeyListDepthMask = dkListMask >>> 0
  cleaned.dictKeySetDepthMask = dkSetMask >>> 0
  cleaned.elemPairElems = canIterAsSeq && raw.kind !== "dict" && !raw.mayBeDict ? raw.elemPairElems : null
  return cleaned
}