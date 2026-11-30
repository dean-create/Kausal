// Gateway实际请求的私有指令收据；不是权限、研究状态或来源认证。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { readProductSnapshot } from "./execution-snapshot"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync } from "./lib/file-safety"

type Workspace = { root: string; codexHome: string }
export type WorkspaceInstructionInput = { developerBase: string; conventionsBefore: string; conventionsAfter: string }
export type WorkspaceInstructions = WorkspaceInstructionInput & { schema: "killstata_workspace_instructions"; version: 1; workspaceId: string; contextDigest: string }
export type ThreadInstructionInput = { productDigest: string | null; contextDigest: string | null; conventionsText: string; baseInstructions: string; developerInstructions: string; parentThreadId?: string | null }
export type ThreadInstructions = Omit<ThreadInstructionInput, "parentThreadId"> & {
  schema: "killstata_thread_instructions"; version: 1; workspaceId: string; threadId: string
  conventionsSHA256: string; baseInstructionsSHA256: string; developerInstructionsSHA256: string; parentThreadId: string | null; source: "new_thread" | "fork"
}
export const MAX_INSTRUCTION_TEXT_BYTES = 64 * 1024, MAX_INSTRUCTION_CONVENTIONS_BYTES = 8 * 1024, MAX_INSTRUCTION_FILE_BYTES = 256 * 1024
export class InstructionSnapshotError extends Error {
  constructor(readonly code: "instructions_invalid" | "instructions_exists" | "instructions_limit" | "instructions_io") {
    super(({ instructions_invalid: "私有指令收据格式或来源绑定无效。", instructions_exists: "私有指令收据已存在，不能覆盖。", instructions_limit: "私有指令文本或收据超过大小限制。", instructions_io: "私有指令收据无法读取或写入。" })[code])
  }
}
function invalid(): never { throw new InstructionSnapshotError("instructions_invalid") }
const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const keys = (v: Record<string, unknown>, fields: string[]) => Object.keys(v).length === fields.length && fields.every(k => Object.hasOwn(v, k))
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v)
const digest = (v: unknown): v is string | null => v === null || typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
function text(value: unknown, maximum = MAX_INSTRUCTION_TEXT_BYTES): string {
  if (typeof value !== "string" || value.includes("\0") || Buffer.from(value, "utf8").toString("utf8") !== value) invalid()
  if (Buffer.byteLength(value as string) > maximum) throw new InstructionSnapshotError("instructions_limit")
  return value as string
}
function workspace(w: Workspace): string {
  if (!object(w) || typeof w.root !== "string" || !path.isAbsolute(w.root) || path.resolve(w.root) !== w.root || /[\0\r\n]/.test(w.root) || w.codexHome !== path.join(w.root, "codex-home")) invalid()
  const id = path.basename(w.root); if (!uuid(id)) invalid(); return id
}
function directories(directory: string) {
  let current = path.parse(directory).root
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment); const stat = lstatSync(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) invalid()
  }
}
const contextFile = (w: Workspace) => path.join(w.codexHome, "harness-context.json")
function threadFile(w: Workspace, id: string) { if (!uuid(id)) invalid(); return path.join(w.codexHome, "harness-threads", id + ".json") }
function stamp(s: Stats) { return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":") }
function load<T>(file: string, validate: (raw: unknown) => T): T | null {
  let expected
  try { directories(path.dirname(file)); expected = lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
  if (!isSecureFileStat(expected, 0o600, { singleLink: false })) invalid()
  if (expected.size > MAX_INSTRUCTION_FILE_BYTES) throw new InstructionSnapshotError("instructions_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    const before = fstatSync(fd); if (!before.isFile() || stamp(before) !== stamp(expected)) invalid()
    const buffer = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += n
    if (length !== before.size || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file))) invalid()
    let document, raw
    try { document = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)); raw = JSON.parse(document) } catch { return invalid() }
    const value = validate(raw)
    if (JSON.stringify(value) + "\n" !== document) invalid() // 不接受被JSON.parse折叠的重复字段或另一种记录拼写。
    return value
  } finally { closeSync(fd) }
}
function publish(file: string, value: unknown) {
  const document = JSON.stringify(value) + "\n"
  if (Buffer.byteLength(document) > MAX_INSTRUCTION_FILE_BYTES) throw new InstructionSnapshotError("instructions_limit")
  const directory = path.dirname(file); directories(path.dirname(directory))
  try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
  directories(directory)
  try { lstatSync(file); throw new InstructionSnapshotError("instructions_exists") } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
  const temp = path.join(directory, `.instructions-${randomUUID()}.tmp`); let fd: number | undefined, created = false
  try {
    fd = openSync(temp, SAFE_WRITE_EXCL_FLAGS, 0o600); created = true
    writeFileSync(fd, document); safeFchmodSync(fd, 0o600); fsyncSync(fd); closeSync(fd); fd = undefined
    directories(directory)
    try { linkSync(temp, file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new InstructionSnapshotError("instructions_exists"); throw error }
  } finally { if (fd !== undefined) closeSync(fd); if (created) try { unlinkSync(temp) } catch { /* 仅清理本次拥有的临时文件；完整目标不动。 */ } }
}
function context(workspaceId: string, input: WorkspaceInstructionInput): WorkspaceInstructions {
  if (!object(input) || !keys(input, ["developerBase", "conventionsBefore", "conventionsAfter"])) invalid()
  const body = { workspaceId, developerBase: text(input.developerBase), conventionsBefore: text(input.conventionsBefore), conventionsAfter: text(input.conventionsAfter) }
  return { schema: "killstata_workspace_instructions", version: 1, ...body, contextDigest: hash("KillStata.workspace-instructions.v1\0" + JSON.stringify(body)) }
}
function thread(workspaceId: string, threadId: string, input: ThreadInstructionInput): ThreadInstructions {
  if (!uuid(threadId) || !object(input) || !keys(input, ["productDigest", "contextDigest", "conventionsText", "baseInstructions", "developerInstructions", ...(Object.hasOwn(input, "parentThreadId") ? ["parentThreadId"] : [])]) || !digest(input.productDigest) || !digest(input.contextDigest)) invalid()
  const parentThreadId = input.parentThreadId ?? null
  if (parentThreadId !== null && (!uuid(parentThreadId) || parentThreadId === threadId)) invalid()
  const conventionsText = text(input.conventionsText, MAX_INSTRUCTION_CONVENTIONS_BYTES), baseInstructions = text(input.baseInstructions), developerInstructions = text(input.developerInstructions)
  return { schema: "killstata_thread_instructions", version: 1, workspaceId, threadId, productDigest: input.productDigest, contextDigest: input.contextDigest,
    conventionsText, conventionsSHA256: hash(conventionsText), baseInstructions, baseInstructionsSHA256: hash(baseInstructions), developerInstructions, developerInstructionsSHA256: hash(developerInstructions), parentThreadId, source: parentThreadId === null ? "new_thread" : "fork" }
}
function references(w: Workspace, value: ThreadInstructions) {
  if (value.contextDigest !== null && readWorkspaceInstructions(w)?.contextDigest !== value.contextDigest) invalid()
  if (value.productDigest !== null && readProductSnapshot(path.join(w.codexHome, "harness-product"))?.digest !== value.productDigest) invalid()
}
function guard<T>(run: () => T): T { try { return run() } catch (error) { if (error instanceof InstructionSnapshotError) throw error; throw new InstructionSnapshotError("instructions_io") } }

export function captureWorkspaceInstructions(w: Workspace, input: WorkspaceInstructionInput): WorkspaceInstructions {
  return guard(() => { const value = context(workspace(w), input); directories(w.codexHome); publish(contextFile(w), value); return value })
}
export function readWorkspaceInstructions(w: Workspace): WorkspaceInstructions | null {
  return guard(() => { const workspaceId = workspace(w); return load(contextFile(w), raw => {
    if (!object(raw) || !keys(raw, ["schema", "version", "workspaceId", "developerBase", "conventionsBefore", "conventionsAfter", "contextDigest"]) || raw.schema !== "killstata_workspace_instructions" || raw.version !== 1 || raw.workspaceId !== workspaceId) invalid()
    const value = context(workspaceId, { developerBase: raw.developerBase, conventionsBefore: raw.conventionsBefore, conventionsAfter: raw.conventionsAfter })
    if (raw.contextDigest !== value.contextDigest) invalid(); return value
  }) })
}
export function bindThreadInstructions(w: Workspace, id: string, input: ThreadInstructionInput): ThreadInstructions {
  return guard(() => { const value = thread(workspace(w), id, input); directories(w.codexHome); references(w, value); publish(threadFile(w, id), value); return value })
}
export function readThreadInstructions(w: Workspace, id: string): ThreadInstructions | null {
  return guard(() => { const workspaceId = workspace(w); return load(threadFile(w, id), raw => {
    const fields = ["schema", "version", "workspaceId", "threadId", "productDigest", "contextDigest", "conventionsText", "conventionsSHA256", "baseInstructions", "baseInstructionsSHA256", "developerInstructions", "developerInstructionsSHA256", "parentThreadId", "source"]
    if (!object(raw) || !keys(raw, fields) || raw.schema !== "killstata_thread_instructions" || raw.version !== 1 || raw.workspaceId !== workspaceId || raw.threadId !== id) invalid()
    const value = thread(workspaceId, id, { productDigest: raw.productDigest, contextDigest: raw.contextDigest, conventionsText: raw.conventionsText, baseInstructions: raw.baseInstructions, developerInstructions: raw.developerInstructions, parentThreadId: raw.parentThreadId })
    if (raw.source !== value.source || raw.conventionsSHA256 !== value.conventionsSHA256 || raw.baseInstructionsSHA256 !== value.baseInstructionsSHA256 || raw.developerInstructionsSHA256 !== value.developerInstructionsSHA256) invalid()
    references(w, value); return value
  }) })
}
