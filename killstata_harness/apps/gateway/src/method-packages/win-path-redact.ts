import { hasSecretAssignment, redactSecretAssignments } from "./secret-layer-scan"
import { detectStringStart } from "./secret-lexical"
import { need } from "./shared"

export const WIN_PATH_PREFIX_RE = /[a-zA-Z]:(?:\\\\|\/|\\(?!["'\r\n{}]))/
export const WIN_PATH_PREFIX_GLOBAL_RE = /[a-zA-Z]:(?:\\\\|\/|\\(?!["'\r\n{}]))/g
export const WIN_PATH_RE = /[a-zA-Z]:(?:\\\\|\/|\\(?!["'\r\n{}]))(?:[^\s"'`)\]\\{}]|\\\\|\\[^\s"'`)\]\\{}])*/g

export type FmtColonStrFrame = {
  kind: "str"
  quote: '"' | "'"
  isTriple: boolean
  isRaw: boolean
  isFString: boolean
}
export type FmtColonExprFrame = {
  kind: "expr"
  braceDepth: number
  exprBracketDepth: number
  inFormatSpec: boolean
  pendingColon: number
  enclosingTriple: boolean
  enclosingQ: '"' | "'"
}
export type FmtColonFrame = FmtColonStrFrame | FmtColonExprFrame

export function collectFStringFormatSpecColons(text: string): Set<number> {
  const colons = new Set<number>()
  const stack: FmtColonFrame[] = []
  let i = 0
  while (i < text.length) {
    const top = stack.length > 0 ? stack[stack.length - 1]! : null
    const ch = text[i]!

    if (top && top.kind === "str") {
      if (ch === "\\") {
        if (i + 1 >= text.length) break
        const next = text[i + 1]!
        if (!top.isRaw && (next === "\n" || next === "\r")) {
          i += next === "\r" && i + 2 < text.length && text[i + 2] === "\n" ? 3 : 2
          continue
        }
        if (top.isRaw && (next === "\n" || next === "\r")) {
          if (!top.isTriple) {
            stack.pop()
            i += 1
            continue
          }
          i += 1
          continue
        }
        if (top.isFString && (next === "{" || next === "}")) {
          i += 1
          continue
        }
        i += 2
        continue
      }
      if (top.isFString) {
        if (ch === "{") {
          if (i + 1 < text.length && text[i + 1] === "{") { i += 2; continue }
          stack.push({
            kind: "expr",
            braceDepth: 1,
            exprBracketDepth: 0,
            inFormatSpec: false,
            pendingColon: -1,
            enclosingTriple: top.isTriple,
            enclosingQ: top.quote,
          })
          i++
          continue
        }
        if (ch === "}" && i + 1 < text.length && text[i + 1] === "}") { i += 2; continue }
      }
      if (!top.isTriple && (ch === "\n" || ch === "\r")) {
        stack.pop()
        i++
        continue
      }
      if (ch === top.quote) {
        if (!top.isTriple || (i + 2 < text.length && text[i + 1] === top.quote && text[i + 2] === top.quote)) {
          const step = top.isTriple ? 3 : 1
          stack.pop()
          i += step
          continue
        }
      }
      i++
      continue
    }

    if (top && top.kind === "expr") {
      const inFmtLit = top.inFormatSpec && top.braceDepth === 1
      if (!inFmtLit && ch === "#") {
        while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++
        continue
      }
      if (inFmtLit) {
        if (ch === "\\") {
          if (i + 1 >= text.length) break
          const next = text[i + 1]!
          if (next === "\n" || next === "\r") {
            i += next === "\r" && i + 2 < text.length && text[i + 2] === "\n" ? 3 : 2
            continue
          }
          if (next === "{" || next === "}") {
            i += 1
            continue
          }
          i += 2
          continue
        }
        if (!top.enclosingTriple && (ch === "\n" || ch === "\r")) {
          while (stack.length > 0) {
            const popped = stack.pop()!
            if (popped.kind === "str") break
          }
          i++
          continue
        }
        if (ch === top.enclosingQ) {
          if (!top.enclosingTriple) {
            while (stack.length > 0) {
              const popped = stack.pop()!
              if (popped.kind === "str") break
            }
            i++
            continue
          }
          if (i + 2 < text.length && text[i + 1] === top.enclosingQ && text[i + 2] === top.enclosingQ) {
            while (stack.length > 0) {
              const popped = stack.pop()!
              if (popped.kind === "str") break
            }
            i += 3
            continue
          }
        }
        if (ch === "{") {
          stack.push({
            kind: "expr",
            braceDepth: 1,
            exprBracketDepth: 0,
            inFormatSpec: false,
            pendingColon: -1,
            enclosingTriple: top.enclosingTriple,
            enclosingQ: top.enclosingQ,
          })
          i++
          continue
        }
        if (ch === "}") {
          top.braceDepth--
          if (top.braceDepth === 0) {
            const poppedExpr = stack.pop() as FmtColonExprFrame
            if (poppedExpr.pendingColon >= 0) colons.add(poppedExpr.pendingColon)
          }
          i++
          continue
        }
        i++
        continue
      }
      if (ch === "\\" && i + 1 < text.length && (text[i + 1] === "\n" || text[i + 1] === "\r")) {
        i += text[i + 1] === "\r" && i + 2 < text.length && text[i + 2] === "\n" ? 3 : 2
        continue
      }
      if (ch === "{") { top.braceDepth++; i++; continue }
      if (ch === "}") {
        top.braceDepth--
        if (top.braceDepth === 0) {
          const poppedExpr = stack.pop() as FmtColonExprFrame
          if (poppedExpr.pendingColon >= 0) colons.add(poppedExpr.pendingColon)
        }
        i++
        continue
      }
      if (ch === "(" || ch === "[") { top.exprBracketDepth++; i++; continue }
      if ((ch === ")" || ch === "]") && top.exprBracketDepth > 0) { top.exprBracketDepth--; i++; continue }
      if (ch === ":" && top.braceDepth === 1 && top.exprBracketDepth === 0) {
        top.inFormatSpec = true
        top.pendingColon = i
        i++
        continue
      }
      if (
        ch === "'" ||
        ch === '"' ||
        ((ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") &&
          i + 1 < text.length)
      ) {
        const sub = detectStringStart(text, i, { escapedAllowed: false, requireWordBoundary: true }, text.length)
        if (sub) {
          stack.push({
            kind: "str",
            quote: sub.kind.includes('"') ? '"' : "'",
            isTriple: sub.kind.length === 3,
            isRaw: sub.isRaw,
            isFString: sub.isFString,
          })
          i = sub.contentStart
          continue
        }
      }
      i++
      continue
    }

    if (ch === "#") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++
      continue
    }
    if (
      ch === "'" ||
      ch === '"' ||
      ((ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") &&
        i + 1 < text.length)
    ) {
      const sub = detectStringStart(text, i, { escapedAllowed: false, requireWordBoundary: true }, text.length)
      if (sub) {
        stack.push({
          kind: "str",
          quote: sub.kind.includes('"') ? '"' : "'",
          isTriple: sub.kind.length === 3,
          isRaw: sub.isRaw,
          isFString: sub.isFString,
        })
        i = sub.contentStart
        continue
      }
    }
    i++
  }
  return colons
}

export function hasPrivateWinPath(v: string): boolean {
  if (!WIN_PATH_PREFIX_RE.test(v)) return false
  const formatSpecColons = collectFStringFormatSpecColons(v)
  const re = new RegExp(WIN_PATH_PREFIX_GLOBAL_RE.source, "g")
  let m: RegExpExecArray | null
  while ((m = re.exec(v)) !== null) {
    if (formatSpecColons.has(m.index + 1)) {
      re.lastIndex = m.index + 2
      continue
    }
    return true
  }
  return false
}

export function redactWinPaths(v: string): string {
  if (!WIN_PATH_PREFIX_RE.test(v)) return v
  const formatSpecColons = collectFStringFormatSpecColons(v)
  const re = new RegExp(WIN_PATH_RE.source, "g")
  let m: RegExpExecArray | null
  const chunks: string[] = []
  let cursor = 0
  while ((m = re.exec(v)) !== null) {
    if (formatSpecColons.has(m.index + 1)) {
      re.lastIndex = m.index + 2
      continue
    }
    chunks.push(v.slice(cursor, m.index), "[REDACTED_WIN_PATH]")
    cursor = m.index + m[0]!.length
  }
  if (cursor === 0) return v
  chunks.push(v.slice(cursor))
  return chunks.join("")
}

export function privateLiteral(v: string) {
  need(
    !/\/(?:Users|home)(?:\/|\b)|file:\/\/|\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i.test(v) &&
      !hasPrivateWinPath(v) &&
      !hasSecretAssignment(v),
  )
}
export function text(v: any, nonempty = true, maximum = 16000): string {
  need(typeof v === "string" && (!nonempty || v.trim().length > 0) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v) && Buffer.from(v).toString("utf8") === v)
  need(Buffer.byteLength(v) <= maximum, "method_limit"); privateLiteral(v); return v
}

export function sanitizeDraftText(raw: string, extraIds: string[] = []): string {
  let out = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
  out = redactSecretAssignments(out)
  out = out
    .replace(/file:\/\/(?:[^\s"'`)\]\\{}]|\\\\|\\[^\s"'`)\]\\{}])*/gi, "[REDACTED_URI]")
    .replace(/\/(?:Users|home)\/(?:[^\s"'`)\]\\{}]|\\\\|\\[^\s"'`)\]\\{}])+/gi, "[REDACTED_PATH]")
    .replace(/\/(?:Users|home)\b/gi, "[REDACTED_HOME]")
  out = redactWinPaths(out)
    .replace(/\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/gi, "[REDACTED_SECRET]")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [REDACTED_SECRET]")
  for (const id of extraIds) {
    if (id) out = out.split(id).join("[WORKSPACE]")
  }
  return out
}