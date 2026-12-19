// 新回答的完整接收/本地发送证据；不替代Native会话，不授予执行权。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync, writeFileSync, type Stats } from "node:fs"
import path from "node:path"
import type { Interaction } from "../../../packages/contract/src"
import { isSecureDirStat, isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync } from "./lib/file-safety"
import type { WorkspacePaths } from "./workspaces"
import { MAX_ANSWER_REPLY_BYTES } from "./interaction-body"
export { MAX_ANSWER_REPLY_BYTES } from "./interaction-body"
export const MAX_ANSWER_RECEIPT_BYTES = 2 * 1024 * 1024
export type AnswerSource = { rpcInstanceId: string; requestId: number | string | null; method: string | null; turnId: string | null; itemId: string | null; callId: string | null; tool: string | null }
type QuestionInteraction = Omit<Extract<Interaction, { kind: "question" }>, "turnId"> & { turnId: string | null }
export type AnswerReceived = { schema: "killstata_answer_received"; version: 1; workspaceId: string; threadId: string; interactionId: string; at: number; source: AnswerSource; interaction: QuestionInteraction; nativeQuestions: unknown[] | null; answers: Record<string, string[]> }
export type AnswerDispatch = { schema: "killstata_answer_dispatch"; version: 1; workspaceId: string; threadId: string; interactionId: string; receivedSHA256: string; at: number; gateway: { status: "returned" | "failed"; result: unknown; confirmedSpecId: string | null }; rpc: { status: "written" | "failed" | "not_attempted"; nativeAck: "unknown" } }
export type AnswerReceiptRecord = { received: AnswerReceived; receivedSHA256: string; dispatch: AnswerDispatch | null; outcome: "unknown" | "gateway_failed" | "rpc_write_failed" | "rpc_write_returned" }
export class AnswerReceiptError extends Error {
  constructor(readonly code: "answer_invalid" | "answer_limit" | "answer_receipt_exists" | "answer_receipt_io" | "answer_outcome_unknown", detail?: string) {
    super(detail ?? ({ answer_invalid: "回答或回答来源无效。", answer_limit: "回答或原问题超过保存限制。", answer_receipt_exists: "这条回答已接收，不能重复提交。", answer_receipt_io: "回答证据无法安全读取或保存。", answer_outcome_unknown: "回答处理结果尚无法完整记录，请先核对原记录，不要重复提交。" })[code])
  }
}
function fail(code: AnswerReceiptError["code"] = "answer_invalid"): never { throw new AnswerReceiptError(code) }
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v))
const exact = (v: unknown, keys: string[]): v is Record<string, any> => object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k))
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v)
const text = (v: unknown): v is string => typeof v === "string" && !v.includes("\0") && Buffer.from(v).toString("utf8") === v
const nullableId = (v: unknown) => v === null || text(v) && v.length > 0 && Buffer.byteLength(v) <= 1024
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex")
function jsonSafe(v: unknown, depth = 0): boolean {
  if (depth > 64) return false
  if (v === null || typeof v === "boolean") return true
  if (typeof v === "string") return text(v)
  if (typeof v === "number") return Number.isFinite(v)
  if (Array.isArray(v)) return Object.keys(v).length === v.length && Array.from({ length: v.length }, (_, i) => Object.hasOwn(v, i) && jsonSafe(v[i], depth + 1)).every(Boolean)
  return object(v) && Object.values(Object.getOwnPropertyDescriptors(v)).every(d => "value" in d && jsonSafe(d.value, depth + 1))
}
function document(value: unknown): string {
  if (!jsonSafe(value)) fail()
  const result = JSON.stringify(value) + "\n"
  if (Buffer.byteLength(result) > MAX_ANSWER_RECEIPT_BYTES) fail("answer_limit")
  return result
}
export function parseAnswerReply(raw: unknown, interaction: Pick<QuestionInteraction, "questions">): { kind: "answers"; answers: Record<string, string[]> } {
  if (!exact(raw, ["kind", "answers"]) || raw.kind !== "answers" || !object(raw.answers) || !Array.isArray(interaction.questions) || interaction.questions.length > 64) fail()
  const ids = interaction.questions.map(q => q.id)
  if (ids.some(id => !text(id) || !id) || new Set(ids).size !== ids.length || Object.keys(raw.answers).some(k => !ids.includes(k))) fail()
  for (const value of Object.values(raw.answers)) if (!Array.isArray(value) || value.length > 32 || Object.keys(value).length !== value.length || !Array.from({ length: value.length }, (_, i) => Object.hasOwn(value, i) && text(value[i])).every(Boolean)) fail()
  if (!jsonSafe(raw)) fail()
  if (Buffer.byteLength(JSON.stringify(raw)) > MAX_ANSWER_REPLY_BYTES) fail("answer_limit")
  return structuredClone(raw) as { kind: "answers"; answers: Record<string, string[]> }
}
function received(value: unknown, workspaceId: string, threadId: string, interactionId: string): AnswerReceived {
  if (!exact(value, ["schema", "version", "workspaceId", "threadId", "interactionId", "at", "source", "interaction", "nativeQuestions", "answers"]) || value.schema !== "killstata_answer_received" || value.version !== 1 || value.workspaceId !== workspaceId || value.threadId !== threadId || value.interactionId !== interactionId || !Number.isSafeInteger(value.at) || value.at < 0 || !(value.nativeQuestions === null || Array.isArray(value.nativeQuestions))) fail()
  const source = value.source, interaction = value.interaction
  if (!exact(source, ["rpcInstanceId", "requestId", "method", "turnId", "itemId", "callId", "tool"]) || !uuid(source.rpcInstanceId) || !(source.requestId === null || text(source.requestId) || Number.isSafeInteger(source.requestId)) || ![source.method, source.turnId, source.itemId, source.callId, source.tool].every(nullableId)) fail()
  if (!exact(interaction, ["id", "threadId", "turnId", "kind", "questions"]) || interaction.id !== interactionId || interaction.threadId !== threadId || interaction.kind !== "question" || interaction.turnId !== source.turnId) fail()
  parseAnswerReply({ kind: "answers", answers: value.answers }, { questions: interaction.questions })
  for (const q of interaction.questions) if (!object(q) || ![q.id, q.header, q.question].every(text) || typeof q.isOther !== "boolean" || !Array.isArray(q.options) || !q.options.every((o: unknown) => object(o) && text(o.label) && text(o.description))) fail()
  document(value)
  return value as AnswerReceived
}
function dispatch(value: unknown, raw: AnswerReceived, receivedSHA256: string): AnswerDispatch {
  if (!exact(value, ["schema", "version", "workspaceId", "threadId", "interactionId", "receivedSHA256", "at", "gateway", "rpc"]) || value.schema !== "killstata_answer_dispatch" || value.version !== 1 || value.workspaceId !== raw.workspaceId || value.threadId !== raw.threadId || value.interactionId !== raw.interactionId || value.receivedSHA256 !== receivedSHA256 || !Number.isSafeInteger(value.at) || value.at < 0) fail()
  if (!exact(value.gateway, ["status", "result", "confirmedSpecId"]) || !["returned", "failed"].includes(value.gateway.status) || !(value.gateway.confirmedSpecId === null || typeof value.gateway.confirmedSpecId === "string" && /^[a-f0-9]{16}$/.test(value.gateway.confirmedSpecId))) fail()
  if (!exact(value.rpc, ["status", "nativeAck"]) || !["written", "failed", "not_attempted"].includes(value.rpc.status) || value.rpc.nativeAck !== "unknown" || value.gateway.status === "failed" && value.rpc.status !== "not_attempted") fail()
  document(value)
  return value as AnswerDispatch
}
function directories(directory: string) {
  let current = path.parse(directory).root; const marks: string[] = []
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) { current = path.join(current, segment); const s = lstatSync(current); if (!s.isDirectory() || s.isSymbolicLink()) fail("answer_receipt_io"); marks.push(current + ":" + [s.dev, s.ino, s.mode].join(":")) }
  return JSON.stringify(marks)
}
function base(w: WorkspacePaths, threadId: string) {
  if (!path.isAbsolute(w.root) || path.resolve(w.root) !== w.root || !uuid(path.basename(w.root)) || !uuid(threadId)) fail()
  directories(w.root)
  return path.join(w.root, "answer-receipts", threadId)
}
function privateDirectory(directory: string, create: boolean) {
  if (create) try { mkdirSync(directory, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }
  const s = lstatSync(directory); if (!isSecureDirStat(s, { exactMode: 0o700 })) fail("answer_receipt_io")
}
function location(w: WorkspacePaths, threadId: string, interactionId: string, create = false) {
  if (!uuid(interactionId)) fail()
  const thread = base(w, threadId)
  for (const directory of [path.dirname(thread), thread, path.join(thread, interactionId)]) privateDirectory(directory, create)
  return path.join(thread, interactionId)
}
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode, s.nlink].join(":")
function load(file: string): { value: unknown; sha256: string; bytes: number } | null {
  let expected: Stats, parents: string
  try { parents = directories(path.dirname(file)); expected = lstatSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e }
  if (!isSecureFileStat(expected, 0o600)) fail("answer_receipt_io")
  if (expected.size > MAX_ANSWER_RECEIPT_BYTES) fail("answer_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    const before = fstatSync(fd); if (stamp(before) !== stamp(expected)) fail("answer_receipt_io")
    const buffer = Buffer.alloc(before.size + 1); let length = 0, n: number
    while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += n
    if (length !== before.size || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file)) || parents !== directories(path.dirname(file))) fail("answer_receipt_io")
    const bytes = buffer.subarray(0, length), decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes), value: unknown = JSON.parse(decoded)
    if (document(value) !== decoded) fail()
    return { value, sha256: hash(bytes), bytes: length }
  } finally { closeSync(fd) }
}
function publish(directory: string, name: string, value: unknown) {
  const bytes = document(value), file = path.join(directory, name), temp = path.join(directory, `.answer-${randomUUID()}.tmp`)
  privateDirectory(directory, false)
  let fd: number | undefined, created = false
  try {
    fd = openSync(temp, SAFE_WRITE_EXCL_FLAGS, 0o600); created = true
    writeFileSync(fd, bytes); safeFchmodSync(fd, 0o600); fsyncSync(fd); closeSync(fd); fd = undefined
    directories(directory); privateDirectory(directory, false)
    try { linkSync(temp, file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") fail("answer_receipt_exists"); throw e }
  } finally { if (fd !== undefined) closeSync(fd); if (created) try { unlinkSync(temp) } catch { /* 仅清本次自有临时文件，不覆盖不可变目标。 */ } }
}
function guard<T>(fn: () => T): T { try { return fn() } catch (e) { if (e instanceof AnswerReceiptError) throw e; throw new AnswerReceiptError("answer_receipt_io") } }
export function saveAnswerReceived(w: WorkspacePaths, interaction: Extract<Interaction, { kind: "question" }>, source: AnswerSource, answers: Record<string, string[]>, nativeQuestions: unknown[] | null = null) {
  return guard(() => {
    const raw = received({ schema: "killstata_answer_received", version: 1, workspaceId: path.basename(w.root), threadId: interaction.threadId, interactionId: interaction.id, at: Date.now(), source,
      interaction: { ...structuredClone(interaction), turnId: source.turnId }, nativeQuestions: structuredClone(nativeQuestions), answers: structuredClone(answers) }, path.basename(w.root), interaction.threadId, interaction.id)
    const directory = location(w, raw.threadId, raw.interactionId, true)
    publish(directory, "received.json", raw)
    return { received: raw, receivedSHA256: hash(document(raw)) }
  })
}
export function saveAnswerDispatch(w: WorkspacePaths, saved: { received: AnswerReceived; receivedSHA256: string }, gateway: AnswerDispatch["gateway"], rpc: AnswerDispatch["rpc"]) {
  return guard(() => {
    const raw = saved.received, directory = location(w, raw.threadId, raw.interactionId), original = load(path.join(directory, "received.json"))
    if (!original || original.sha256 !== saved.receivedSHA256) fail("answer_receipt_io")
    const value = dispatch({ schema: "killstata_answer_dispatch", version: 1, workspaceId: raw.workspaceId, threadId: raw.threadId, interactionId: raw.interactionId, receivedSHA256: saved.receivedSHA256, at: Date.now(), gateway, rpc }, raw, saved.receivedSHA256)
    publish(directory, "dispatch.json", value)
    return value
  })
}
export function readAnswerReceipt(w: WorkspacePaths, threadId: string, interactionId: string): AnswerReceiptRecord | null {
  return guard(() => {
    let directory: string
    try { directory = location(w, threadId, interactionId) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e }
    const a = load(path.join(directory, "received.json"))
    if (!a) return null
    const raw = received(a.value, path.basename(w.root), threadId, interactionId), b = load(path.join(directory, "dispatch.json")), terminal = b ? dispatch(b.value, raw, a.sha256) : null
    return { received: raw, receivedSHA256: a.sha256, dispatch: terminal, outcome: !terminal ? "unknown" : terminal.gateway.status === "failed" ? "gateway_failed" : terminal.rpc.status === "failed" ? "rpc_write_failed" : terminal.rpc.status === "written" ? "rpc_write_returned" : "unknown" }
  })
}
export function readAnswerReceipts(w: WorkspacePaths, threadId: string): { records: AnswerReceiptRecord[]; omitted: number } {
  return guard(() => {
    const thread = base(w, threadId); let names: string[]
    try { privateDirectory(path.dirname(thread), false); privateDirectory(thread, false); names = readdirSync(thread).sort() } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { records: [], omitted: 0 }; throw e }
    if (names.length > 4096 || names.some(name => !uuid(name))) fail("answer_limit")
    const records: AnswerReceiptRecord[] = []; let bytes = 0
    for (const name of names) {
      if (records.length >= 128 || bytes >= 8 * 1024 * 1024) break
      const record = readAnswerReceipt(w, threadId, name)
      if (!record) fail("answer_receipt_io")
      const size = Buffer.byteLength(document(record.received)) + (record.dispatch ? Buffer.byteLength(document(record.dispatch)) : 0)
      if (bytes + size > 8 * 1024 * 1024) break
      bytes += size; records.push(record)
    }
    return { records, omitted: names.length - records.length }
  })
}
