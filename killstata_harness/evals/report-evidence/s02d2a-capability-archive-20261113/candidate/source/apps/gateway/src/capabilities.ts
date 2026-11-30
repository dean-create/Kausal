// 有限探针的私有记录，不执行研究、不读取凭据，也不认证探针结果。
import { randomBytes } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { CapabilityCheck, CapabilityName, CapabilitySnapshot } from "../../../packages/contract/src"

const MAX_BYTES = 64 * 1024
const names: CapabilityName[] = ["text_reply", "tool_readback", "tool_chain", "turn_cancel"]
const binding = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const run = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const keys = (v: Record<string, unknown>, wanted: string[]) => Object.keys(v).length === wanted.length && wanted.every(k => Object.hasOwn(v, k))
const copy = <T>(v: T): T => structuredClone(v)
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const empty = (reasonCode: "pending" | "not_checked" = "not_checked"): CapabilitySnapshot["checks"] => Object.fromEntries(names.map(n => [n, { status: "unknown", reasonCode, checkedAt: null, evidence: { modelRequests: 0, toolReceipts: 0 } }])) as CapabilitySnapshot["checks"]

function check(name: CapabilityName, raw: unknown): CapabilityCheck | undefined {
  if (!object(raw) || !keys(raw, ["status", "reasonCode", "checkedAt", "evidence"]) || typeof raw.reasonCode !== "string" || !object(raw.evidence) || !keys(raw.evidence, ["modelRequests", "toolReceipts"])) return
  const { modelRequests, toolReceipts } = raw.evidence
  if (!uint(modelRequests) || !uint(toolReceipts) || !(raw.checkedAt === null || uint(raw.checkedAt))) return
  if (raw.status === "verified") {
    const requests = name === "tool_readback" || name === "tool_chain" ? 2 : 1
    const receipts = name === "tool_chain" ? 2 : name === "text_reply" ? 0 : 1
    if (raw.reasonCode !== "probe_passed" || raw.checkedAt === null || modelRequests < requests || toolReceipts < receipts) return
  } else if (raw.status === "unsupported") {
    if (raw.reasonCode !== "provider_feature_unsupported" || raw.checkedAt === null) return
  } else if (raw.status === "unknown") {
    if (raw.reasonCode === "pending" || raw.reasonCode === "not_checked") {
      if (raw.checkedAt !== null || modelRequests !== 0 || toolReceipts !== 0) return
    } else if (!["probe_failed", "cancelled", "binding_changed", "provider_error", "permission_denied", "usage_unknown"].includes(raw.reasonCode) || raw.checkedAt === null) return
  } else return
  return { status: raw.status, reasonCode: raw.reasonCode as CapabilityCheck["reasonCode"], checkedAt: raw.checkedAt, evidence: { modelRequests, toolReceipts } }
}
function snapshot(raw: unknown, bindingId: string): CapabilitySnapshot | undefined {
  if (!object(raw) || !keys(raw, ["schema", "version", "bindingId", "revision", "runId", "updatedAt", "availability", "checks"]) || raw.schema !== "killstata_capability_snapshot" || raw.version !== 1 || raw.bindingId !== bindingId || !uint(raw.revision) || raw.revision < 1 || !run(raw.runId) || !uint(raw.updatedAt) || raw.availability !== "available" || !object(raw.checks) || !keys(raw.checks, names)) return
  const checks = {} as CapabilitySnapshot["checks"]
  for (const name of names) {
    const value = check(name, raw.checks[name])
    if (!value || value.checkedAt !== null && value.checkedAt > raw.updatedAt) return
    checks[name] = value
  }
  return { schema: "killstata_capability_snapshot", version: 1, bindingId, revision: raw.revision, runId: raw.runId, updatedAt: raw.updatedAt, availability: "available", checks }
}

/** 单Gateway写者；revision/run CAS不替代跨进程锁或controller的新run身份管理。 */
export class CapabilityStore {
  private readonly directory: string
  private readonly latest = new Map<string, CapabilitySnapshot>()
  private readonly failures = new Set<string>()
  constructor(dataRoot: string, private now: () => number = Date.now) { this.directory = path.join(path.resolve(dataRoot), "capabilities") }
  private file(bindingId: string) { return path.join(this.directory, `${bindingId}.json`) }
  private fresh(bindingId: string): CapabilitySnapshot { return { schema: "killstata_capability_snapshot", version: 1, bindingId, revision: 0, runId: null, updatedAt: null, availability: "available", checks: empty() } }
  private unavailable(bindingId: string) {
    this.failures.add(bindingId)
    return { ...(this.latest.get(bindingId) ?? this.fresh(bindingId)), availability: "unavailable" as const, checks: empty() }
  }
  private directories(create = false) {
    let cursor = path.parse(this.directory).root
    for (const segment of this.directory.slice(cursor.length).split(path.sep)) {
      cursor = path.join(cursor, segment)
      let stat
      try { stat = lstatSync(cursor) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        if (!create) return false
        mkdirSync(cursor, { mode: 0o700 }); stat = lstatSync(cursor)
      }
      if (!stat.isDirectory() || stat.isSymbolicLink() || cursor === this.directory && (stat.mode & 0o077) !== 0) throw Error("unsafe capability directory")
    }
    return true
  }
  private load(bindingId: string): CapabilitySnapshot {
    let fd: number | undefined
    try {
      if (!this.directories()) { if (this.latest.has(bindingId) || this.failures.has(bindingId)) throw Error("missing history"); return this.fresh(bindingId) }
      let stat
      try { stat = lstatSync(this.file(bindingId)) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && !this.latest.has(bindingId) && !this.failures.has(bindingId)) return this.fresh(bindingId)
        throw error
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_BYTES) throw Error("unsafe capability file")
      fd = openSync(this.file(bindingId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const before = fstatSync(fd)
      if (!before.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || before.size !== stat.size || before.size > MAX_BYTES) throw Error("capability file changed")
      const bytes = Buffer.alloc(MAX_BYTES + 1); let length = 0, count
      while (length < bytes.length && (count = readSync(fd, bytes, length, bytes.length - length, length)) > 0) length += count
      const after = fstatSync(fd), current = lstatSync(this.file(bindingId))
      if (length !== before.size || length > MAX_BYTES || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || current.dev !== after.dev || current.ino !== after.ino || current.isSymbolicLink()) throw Error("capability file changed")
      const value = snapshot(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))), bindingId), previous = this.latest.get(bindingId)
      if (!value || previous && (value.revision < previous.revision || value.revision === previous.revision && !equal(value, previous))) throw Error("invalid capability history")
      this.latest.set(bindingId, value)
      return value
    } finally { if (fd !== undefined) closeSync(fd) }
  }
  private commit(value: CapabilitySnapshot, previous: CapabilitySnapshot) {
    const temp = path.join(this.directory, `.capability-${randomBytes(12).toString("hex")}.tmp`)
    let fd: number | undefined, created = false
    try {
      const revision = previous.revision + 1, now = this.now()
      if (!uint(revision) || !uint(now)) throw Error("capability counter exhausted")
      value.revision = revision; value.updatedAt = Math.max(previous.updatedAt ?? 0, now, ...names.map(n => value.checks[n].checkedAt ?? 0))
      const bytes = JSON.stringify(value) + "\n"
      if (Buffer.byteLength(bytes) > MAX_BYTES) throw Error("capability file too large")
      this.directories(true)
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = true
      writeFileSync(fd, bytes); fsyncSync(fd); closeSync(fd); fd = undefined
      this.directories()
      // 单写者仍检查目标没有在准备临时文件时被替换。
      if (!equal(this.load(value.bindingId), previous)) throw Error("capability history changed")
      renameSync(temp, this.file(value.bindingId)); created = false
      this.latest.set(value.bindingId, copy(value)); this.failures.delete(value.bindingId)
      return true
    } catch { this.unavailable(value.bindingId); return false }
    finally { if (fd !== undefined) closeSync(fd); if (created) try { unlinkSync(temp) } catch { /* 仅清理本次创建的临时文件。 */ } }
  }
  read(bindingId: string): CapabilitySnapshot {
    if (!binding(bindingId)) throw Error("Invalid capability binding ID")
    try { const value = this.load(bindingId); return copy(this.failures.has(bindingId) ? this.unavailable(bindingId) : value) }
    catch { return copy(this.unavailable(bindingId)) }
  }
  /** caller负责mint新run并携带原revision；same run的合法旧revision仍幂等。 */
  begin(bindingId: string, runId: string, expectedRevision: number): boolean {
    if (!binding(bindingId) || !run(runId) || !uint(expectedRevision)) return false
    try {
      const previous = this.load(bindingId)
      if (previous.runId === runId) return !this.failures.has(bindingId)
      if (previous.revision !== expectedRevision) return false
      return this.commit({ ...previous, runId, checks: empty("pending") }, previous)
    } catch { this.unavailable(bindingId); return false }
  }
  record(bindingId: string, expectedRunId: string, name: CapabilityName, rawCheck: CapabilityCheck): boolean {
    if (!binding(bindingId) || !run(expectedRunId) || !names.includes(name)) return false
    const value = check(name, rawCheck)
    if (!value) return false
    try {
      const previous = this.load(bindingId)
      if (previous.runId !== expectedRunId) return false
      if (equal(previous.checks[name], value)) return !this.failures.has(bindingId)
      return this.commit({ ...previous, checks: { ...previous.checks, [name]: value } }, previous)
    } catch { this.unavailable(bindingId); return false }
  }
}
