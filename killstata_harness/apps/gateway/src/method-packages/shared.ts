import { createHash } from "node:crypto"

export type Workspace = { root: string; inputs: string; outputs: string; codexHome: string }
export type ErrorCode = "method_invalid" | "method_missing" | "method_conflict" | "method_changed" | "method_limit" | "method_not_applicable" | "method_unavailable"
export class MethodPackageError extends Error {
  readonly status: number
  constructor(readonly code: ErrorCode) {
    super(({ method_invalid: "方法包参数、草稿或资源无效。", method_missing: "指定的方法包、版本或草稿不存在。", method_conflict: "方法包或启用版本已变化，请重新读取后保存。", method_changed: "方法包来源、当前选择或只读副本发生变化。", method_limit: "方法包超过固定文件、数量或大小限制。", method_not_applicable: "当前工作区未启用指定的方法包版本。", method_unavailable: "方法包记录无法稳定读取或发布，未回退旧版本。" })[code])
    this.status = ({ method_invalid: 400, method_missing: 404, method_conflict: 409, method_changed: 409, method_limit: 413, method_not_applicable: 422, method_unavailable: 503 })[code]
  }
}
export const DRAFT_BYTES = 256 * 1024, FILE_BYTES = 512 * 1024, TOTAL_BYTES = 2 * 1024 * 1024, MAX_FILES = 32, MAX_ITEMS = 200
export const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
export const uuid = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
export const digest = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
export const count = (v: any): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
export function need(v: unknown, code: ErrorCode = "method_invalid"): asserts v { if (!v) throw new MethodPackageError(code) }
export function guard<T>(run: () => T, code: ErrorCode = "method_unavailable"): T { try { return run() } catch (e) { if (e instanceof MethodPackageError) throw e; throw new MethodPackageError(code) } }
export const sha = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
export const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : object(v) ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
export const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
export const document = (v: unknown) => Buffer.from(JSON.stringify(v) + "\n")
export function fields(v: any, names: string) { const keys = names.split(" "); need(object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k))); return v }
export function fieldsWithOptional(v: any, required: string[], optionalKeys: string[] = []): Record<string, any> {
  need(object(v))
  const allowed = new Set([...required, ...optionalKeys])
  for (const k of required) need(Object.hasOwn(v, k))
  for (const k of Object.keys(v)) need(allowed.has(k))
  return v
}