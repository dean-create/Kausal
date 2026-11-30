import { createHash, randomUUID } from "node:crypto"
import { closeSync, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import type { DecisionReference, DecisionReferenceAction, DecisionReferenceIndex, DecisionReferenceSuggestion } from "../../../packages/contract/src"
import { readConventionsStrict } from "./conventions"
import { readDataChangePreview } from "./data-changes"
import { decisionReferenceScope, type DecisionReferenceInput } from "./decision-reference-scope"
import { readApprovedManagedSpec } from "./ledger"
import type { WorkspacePaths } from "./workspaces"

const LIMIT = 64, MAX_BYTES = 256 * 1024
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, SHA = /^[a-f0-9]{64}$/
const isId = (value: unknown): value is string => typeof value === "string" && UUID.test(value)
const isHash = (value: unknown): value is string => typeof value === "string" && SHA.test(value)
const isDecisionId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{16}$/.test(value)
const uint = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value)
const fields = (value: Record<string, any>, names: string[]) => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name))
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const errors = {
  invalid: [400, "决定引用参数无效。"], conflict: [409, "决定引用已变化，请刷新后重试。"], missing: [404, "找不到这个决定引用。"],
  incompatible: [409, "原决定、输入、读取方式或数据含义已变化。请用当前资料重新确认主规格。"],
  unavailable: [503, "本地决定引用暂不可读取。"], limit: [413, "可保存的决定引用已达到上限。"],
} as const
export class DecisionReferenceError extends Error {
  readonly status: number
  constructor(readonly reason: keyof typeof errors) {
    super(errors[reason][1]); this.status = errors[reason][0]
  }
}
function need(ok: unknown, reason: keyof typeof errors): asserts ok {
  if (!ok) throw new DecisionReferenceError(reason)
}

type StoredReference = Omit<DecisionReference, "inputs"> & { inputs: DecisionReferenceInput[]; sourceSHA256: string; conventionsSHA256: string }
type Index = { schema: "killstata_decision_references"; version: 1; workspaceId: string; revision: number; references: StoredReference[] }
const indexFile = (w: WorkspacePaths) => path.join(w.root, "decision-references.json")
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mode, s.nlink, s.mtimeMs, s.ctimeMs].join(":")
function validateStored(value: any, workspaceId: string): asserts value is Index {
  need(object(value) && fields(value, ["schema", "version", "workspaceId", "revision", "references"]) && value.schema === "killstata_decision_references"
    && value.version === 1 && value.workspaceId === workspaceId && uint(value.revision) && Array.isArray(value.references) && value.references.length <= LIMIT, "unavailable")
  for (const ref of value.references) {
    need(object(ref) && fields(ref, ["id", "sourceThreadId", "sourceDecisionId", "savedAt", "label", "inputs", "sourceSHA256", "conventionsSHA256"])
      && isId(ref.id) && isId(ref.sourceThreadId) && isDecisionId(ref.sourceDecisionId) && uint(ref.savedAt) && typeof ref.label === "string" && ref.label.length <= 300
      && isHash(ref.sourceSHA256) && isHash(ref.conventionsSHA256) && Array.isArray(ref.inputs) && ref.inputs.length >= 1 && ref.inputs.length <= 10, "unavailable")
    for (const pin of ref.inputs) need(object(pin) && fields(pin, ["inputName", "inputSHA256", "readSpecHash", "confirmationSHA256", "dictionarySHA256"])
      && typeof pin.inputName === "string" && pin.inputName.length > 0 && pin.inputName.length <= 200 && !/[\\/\x00-\x1f\x7f]/.test(pin.inputName)
      && isHash(pin.inputSHA256) && isHash(pin.readSpecHash) && (pin.confirmationSHA256 === null || isHash(pin.confirmationSHA256)) && isHash(pin.dictionarySHA256), "unavailable")
  }
  need(new Set(value.references.map((ref: StoredReference) => ref.id)).size === value.references.length, "unavailable")
}
function read(w: WorkspacePaths): Index {
  const workspaceId = path.basename(w.root), root = lstatSync(w.root), file = indexFile(w)
  need(isId(workspaceId) && root.isDirectory() && !root.isSymbolicLink(), "unavailable")
  let expected: Stats
  try { expected = lstatSync(file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return { schema: "killstata_decision_references", version: 1, workspaceId, revision: 0, references: [] }
  }
  need(isSecureFileStat(expected, 0o600) && expected.size <= MAX_BYTES, "unavailable")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(fstatSync(fd)) === stamp(expected), "unavailable")
    const bytes = Buffer.alloc(expected.size + 1); let at = 0, n: number
    while (at < bytes.length && (n = readSync(fd, bytes, at, bytes.length - at, at)) > 0) at += n
    const currentRoot = lstatSync(w.root)
    need(at === expected.size && stamp(fstatSync(fd)) === stamp(expected) && stamp(lstatSync(file)) === stamp(expected)
      && currentRoot.dev === root.dev && currentRoot.ino === root.ino, "unavailable")
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, at)), value = JSON.parse(raw)
    validateStored(value, workspaceId)
    need(JSON.stringify(value) + "\n" === raw, "unavailable")
    return value
  } finally { closeSync(fd) }
}
function publish(w: WorkspacePaths, old: Index, references: StoredReference[]) {
  const index: Index = { ...old, revision: old.revision + 1, references }, raw = JSON.stringify(index) + "\n"
  validateStored(index, old.workspaceId)
  need(Buffer.byteLength(raw) <= MAX_BYTES, "limit")
  const temp = path.join(w.root, `.decision-references-${randomUUID()}.tmp`)
  writeFileSync(temp, raw, { flag: "wx", mode: 0o600 })
  let published = false
  try {
    need(equal(read(w), old), "conflict")
    renameSync(temp, indexFile(w)); published = true
  } finally { if (!published) unlinkSync(temp) }
  return project(index)
}
const summary = (ref: StoredReference): DecisionReference => ({ id: ref.id, sourceThreadId: ref.sourceThreadId, sourceDecisionId: ref.sourceDecisionId, savedAt: ref.savedAt, label: ref.label,
  inputs: ref.inputs.map(({ inputName, inputSHA256, readSpecHash }) => ({ inputName, inputSHA256, readSpecHash })) })
const project = (index: Index): DecisionReferenceIndex => ({ workspaceId: index.workspaceId, revision: index.revision, references: index.references.map(summary) })

/** 通过原批准读取读法和数据身份。投影结果只作为建议，不写入批准账本。 */
function source(w: WorkspacePaths, threadId: string, decisionId: string) {
  try {
    const { decision, prepared } = readApprovedManagedSpec(w, threadId, decisionId)
    const binding = decision.executionBinding!
    const spec = decision.spec!, preview = readDataChangePreview(w, binding.preparedRunId)
    need(decision.threadId === threadId && !decision.claimed && typeof decision.content === "string" && preview?.threadId === threadId
      && equal(preview.spec, spec) && equal(preview.binding, binding) && equal(preview.prepared, prepared), "incompatible")
    need(createHash("sha256").update(readConventionsStrict(w)).digest("hex") === binding.conventionsSHA256, "incompatible")
    const { inputs, digest } = decisionReferenceScope(w, preview)
    need(decision.decisionReferenceSHA256 === digest, "incompatible")
    return { spec, label: decision.content.slice(0, 300), sourceSHA256: sha(decision), conventionsSHA256: binding.conventionsSHA256, inputs }
  } catch { throw new DecisionReferenceError("incompatible") }
}

function action(raw: unknown): DecisionReferenceAction {
  need(object(raw) && uint(raw.expectedRevision), "invalid")
  if (raw.action === "save") {
    need(fields(raw, ["action", "expectedRevision", "sourceThreadId", "sourceDecisionId"]) && isId(raw.sourceThreadId) && isDecisionId(raw.sourceDecisionId), "invalid")
    return { action: raw.action, expectedRevision: raw.expectedRevision, sourceThreadId: raw.sourceThreadId, sourceDecisionId: raw.sourceDecisionId }
  }
  need((raw.action === "forget" || raw.action === "suggest") && fields(raw, ["action", "expectedRevision", "id"]) && isId(raw.id), "invalid")
  return { action: raw.action, expectedRevision: raw.expectedRevision, id: raw.id }
}
export function listDecisionReferences(w: WorkspacePaths): DecisionReferenceIndex { return project(read(w)) }
export function actOnDecisionReference(w: WorkspacePaths, raw: unknown): DecisionReferenceIndex | DecisionReferenceSuggestion {
  const request = action(raw), index = read(w)
  need(index.revision === request.expectedRevision, "conflict")
  if (request.action === "save") {
    const { spec: _, ...current } = source(w, request.sourceThreadId, request.sourceDecisionId)
    const previous = index.references.find(ref => ref.sourceThreadId === request.sourceThreadId && ref.sourceDecisionId === request.sourceDecisionId)
    if (previous) {
      need(previous.sourceSHA256 === current.sourceSHA256 && equal(previous.inputs, current.inputs), "incompatible")
      return project(index)
    }
    need(index.references.length < LIMIT, "limit")
    const ref: StoredReference = { id: randomUUID(), sourceThreadId: request.sourceThreadId, sourceDecisionId: request.sourceDecisionId, savedAt: Date.now(), ...current }
    return publish(w, index, [ref, ...index.references])
  }
  const ref = index.references.find(row => row.id === request.id)
  need(ref, "missing")
  if (request.action === "forget") return publish(w, index, index.references.filter(row => row.id !== request.id))
  const current = source(w, ref.sourceThreadId, ref.sourceDecisionId)
  need(current.sourceSHA256 === ref.sourceSHA256 && current.conventionsSHA256 === ref.conventionsSHA256 && equal(current.inputs, ref.inputs), "incompatible")
  need(equal(read(w), index), "conflict")
  return { status: "suggestion", workspaceId: index.workspaceId, revision: index.revision, reference: summary(ref), spec: current.spec }
}
