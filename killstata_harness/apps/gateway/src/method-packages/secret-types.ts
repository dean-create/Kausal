
export type QuoteKind = '"""' | "'''" | '\\"\\"\\"' | "\\'\\'\\'" | '"' | "'" | '\\"' | "\\'"
export type OuterQuote = '"' | "'" | null
export type RedactSpan = { start: number; end: number; replacement: string }
export type UnclosedStrInfo = {
  memoKey: string
  contentStart: number
  closedExprSpans: Array<[number, number]>
  unclosedExprStart: number
}
export type BraceEntry = {
  pos: number
  eb: number
  colonPoisoned: boolean
}
export type UnclosedExprInfo = {
  memoKey: string
  exprStart: number
  scanLimit: number
}
export type ScanEndResult =
  | { closed: true; matchEnd: number; contentEnd: number; units: number; staticUnits: number; hasDynamicInterp: boolean }
  | { closed: false; failUntil: number; unclosedStrStarts: UnclosedStrInfo[]; unclosedExprStarts: UnclosedExprInfo[] }
export type UnclosedEntry = {
  contentStart: number
  coverEnd: number
  closedExprSpans: Array<[number, number]>
  spanCursor: number
}
export type ParsedGroupEntry = {
  endPos: number
  limit: number
  closed: boolean
  val: ExprVal
  indexSelfHitNode?: number
  isSlice?: boolean
}
export type AbortedGroupEntry = {
  endPos: number
  limit: number
  closed: boolean
}
export type UnclosedMemo = {
  exactStarts: Map<string, Set<number>>
  entriesByKey: Map<string, UnclosedEntry[]>
  exprByKey: Map<string, Map<number, number>>
  lastCommentStart: number
  lastCommentEnd: number
  closedAnnBrackets: Map<number, { end: number; limit: number }>
  unclosedAnnBrackets: Map<number, number>
  failedTernaryIf: Map<number, number>
  unclosedPep695Brackets: Map<number, number>
  parsedGroups: Map<string, ParsedGroupEntry>
  abortedGroups: Map<string, AbortedGroupEntry>
}
export type StrFrame = {
  kind: "str"
  quoteKind: QuoteKind
  q: '"' | "'"
  isTriple: boolean
  isRaw: boolean
  isFString: boolean
  isEscaped: boolean
  insideOuterOnLine: boolean
  crossedNewline: boolean
  crossedAnyNewline: boolean
  contentStart: number
  units: number
  staticUnits: number
  hasDynamicInterp: boolean
  closedExprSpans: Array<[number, number]>
  unclosedExprStart: number
}
export type ExprFrame = {
  kind: "expr"
  exprStart: number
  braceDepth: number
  exprBracketDepth: number
  inFormatSpec: boolean
  literalUnits: number
  enclosingTriple: boolean
  enclosingEscaped: boolean
  enclosingQ: '"' | "'"
  braceEntries: BraceEntry[]
}
export type ScanFrame = StrFrame | ExprFrame
export type LineStrFrame = {
  kind: "str"
  quote: '"' | "'"
  quoteKind: QuoteKind
  isTriple: boolean
  isRaw: boolean
  isFString: boolean
  isEscaped: boolean
  contentStart: number
  enclosingEnd: number
  strBrackets: Array<"(" | "[" | "{">
  strDblBraceDepths: number[]
  strNonParen: Array<{ ch: "[" | "{"; idx: number }>
  strLambdaHeaderDepths: number[]
  strDefParenDepths: number[]
  strClauseBreakByDepth: number[]
  strInnerQuote: '"' | "'" | null
  strInnerQuoteStart: number
  strInnerQuoteEnd: number
}
export type LineExprFrame = {
  kind: "expr"
  braceDepth: number
  exprBracketDepth: number
  exprBrackets: Array<"(" | "[" | "{">
  exprNonParen: Array<{ ch: "[" | "{"; idx: number }>
  lambdaHeaderDepths: number[]
  exprDefParenDepths: number[]
  exprClauseBreakByDepth: number[]
  inFormatSpec: boolean
  enclosingTriple: boolean
  enclosingEscaped: boolean
  enclosingQ: '"' | "'"
}
export type LineFrame = LineStrFrame | LineExprFrame
export type ExprKind = "str" | "cmp" | "other" | "list" | "dict" | "set"
export type IntBound = { readonly min: number; readonly max: number }
export type PairElems = {
  readonly keyIntMask: number
  readonly keyBounds: ReadonlyArray<IntBound | null> | null
  readonly keyListMask: number
  readonly keyDictMask: number
  readonly keySetMask: number
  readonly valIntMask: number
  readonly valBounds: ReadonlyArray<IntBound | null> | null
  readonly valListMask: number
  readonly valDictMask: number
  readonly valSetMask: number
  readonly valDictKeyMask: number
  readonly valDictKeyBounds: ReadonlyArray<IntBound | null> | null
  readonly valDictKeyListMask: number
  readonly valDictKeySetMask: number
}
export type SegRun = {
  quoteStart: number
  contentStart: number
  contentEnd: number
  matchEnd: number
  kind: QuoteKind
  units: number
  allMasked: boolean
}
export type ExprVal = {
  kind: ExprKind
  units: number
  nonCondUnits: number
  minNonCondUnits: number
  condUnits: number
  condSafe: boolean
  spanNode: number
  condSpanNode: number
  selfHitNode: number
  walrusHitNode: number
  unhitUnits: number
  segRun: SegRun | null
  segRunMustEmit: boolean
  fromCondCmp: boolean
  intVal: number | null
  mulIntMin: number | null
  mulIntMax: number | null
  noStrMul: boolean
  mayBeInt: boolean
  constTruth: boolean | null
  elemIntDepthMask: number
  elemBounds: ReadonlyArray<IntBound | null> | null
  mayBeList: boolean
  mayBeDict: boolean
  mayBeSet: boolean
  hasUnknownOther: boolean
  elemListDepthMask: number
  elemDictDepthMask: number
  elemSetDepthMask: number
  dictKeyIntDepthMask: number
  dictKeyBounds: ReadonlyArray<IntBound | null> | null
  dictKeyListDepthMask: number
  dictKeySetDepthMask: number
  pairElems: PairElems | null
  elemPairElems: PairElems | null
  isBareIdent: boolean
  identName: string | null
  isPlainStrLiteral: boolean
  methodReceiver: ExprVal | null
  methodReturnKind: "str" | "list" | null
}
export type SpanArena = {
  kind: number[]
  left: number[]
  right: number[]
  emitted: number[]
}

export const SECRET_KEY_SOURCE = String.raw`(?:api[_-]?key|access[_-]?token|secret[_-]?key)[A-Za-z0-9_.-]{0,32}(?:"""|'''|(?:\\"){3}|(?:\\'){3}|\\?["'])?(?:\s*\])?`
export const SECRET_KEY_HINT_RE = /(?:api[_-]?key|access[_-]?token|secret[_-]?key)/i
export const SECRET_ASSIGN_AT_RE = /(?:api[_-]?key|access[_-]?token|secret[_-]?key)[A-Za-z0-9_.-]{0,32}(?:"""|'''|(?:\\"){3}|(?:\\'){3}|\\?["'])?(?:[ \t]*\])?[ \t]*(?::=|[:=])/iy
export const MAX_SCAN_DEPTH = 4
export const IDENT_CHAR_RE = /[A-Za-z0-9_]/
export const PY_STRING_PREDECESSOR_KEYWORDS = new Set([
  "and",
  "assert",
  "await",
  "case",
  "elif",
  "else",
  "except",
  "from",
  "if",
  "in",
  "is",
  "match",
  "not",
  "or",
  "raise",
  "return",
  "while",
  "with",
  "yield",
])
export const PY_NUMERIC_LITERAL_RE = /^(?:0[xX](?:_?[0-9a-fA-F])+|0[bB](?:_?[01])+|0[oO](?:_?[0-7])+|(?:\d(?:_?\d)*\.(?:\d(?:_?\d)*)?|\.\d(?:_?\d)*|\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?[jJ]?)$/
export const TWO_CHAR_PY_PREFIXES = new Set(["fr", "rf", "br", "rb"])
export const ONE_CHAR_PY_PREFIXES = new Set(["f", "r", "b", "u"])
export const CONTROL_FLOW_CLAUSE_HEAD_RE = /^(?:if|elif|while|for|with|assert|except|case|match)\b/i
export const EMPTY_EXPR_SPANS: Array<[number, number]> = []
export const EMPTY_EXPR_INFOS: UnclosedExprInfo[] = []

export function createUnclosedMemo(): UnclosedMemo {
  return {
    exactStarts: new Map(),
    entriesByKey: new Map(),
    exprByKey: new Map(),
    lastCommentStart: -1,
    lastCommentEnd: -1,
    closedAnnBrackets: new Map(),
    unclosedAnnBrackets: new Map(),
    failedTernaryIf: new Map(),
    unclosedPep695Brackets: new Map(),
    parsedGroups: new Map(),
    abortedGroups: new Map(),
  }
}

export function isExprMemoizedUnclosed(memo: UnclosedMemo | undefined, memoKey: string, exprStart: number, scanLimit: number): boolean {
  const recordedLimit = memo?.exprByKey.get(memoKey)?.get(exprStart)
  return recordedLimit !== undefined && recordedLimit >= scanLimit
}

export const CONTAINER_CTOR_NAMES = new Set(["list", "tuple", "set", "frozenset", "dict"])
export const STR_PRESERVING_METHODS = new Set([
  "capitalize",
  "casefold",
  "center",
  "decode",
  "encode",
  "expandtabs",
  "ljust",
  "lower",
  "lstrip",
  "removeprefix",
  "removesuffix",
  "replace",
  "rjust",
  "rstrip",
  "strip",
  "swapcase",
  "title",
  "translate",
  "upper",
  "zfill",
])
export const STR_SPLIT_METHODS = new Set(["partition", "rpartition", "rsplit", "split", "splitlines"])
export const PEP695_STMT_STOP_KEYWORDS = new Set([
  "def",
  "class",
  "async",
  "import",
  "return",
  "yield",
  "raise",
  "assert",
  "try",
  "except",
  "finally",
  "while",
  "with",
  "match",
  "case",
  "elif",
])
export const PEP695_EXPR_OP_KEYWORDS = new Set(["or", "and", "not", "if", "else", "in", "is"])
export const RHS_STOP_KEYWORDS = new Set([
  "def",
  "class",
  "return",
  "yield",
  "raise",
  "assert",
  "while",
  "match",
  "case",
  "with",
  "import",
  "from",
  "pass",
  "break",
  "continue",
  "except",
  "finally",
  "try",
  "elif",
  "async",
])
export const RHS_OP_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "in",
  "not",
  "is",
  "and",
  "or",
  "lambda",
  "await",
  "True",
  "False",
  "None",
])
