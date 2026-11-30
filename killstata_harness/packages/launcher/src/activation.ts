// 此指针只选择已准备的本地资产/环境，不记录或迁移研究状态。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { safeTarget } from "./install"
import type { ReadyRelease } from "./runtime"

type VersionRef = { releaseId: string; environmentId: string }
export type CurrentRelease = VersionRef & { schema: "killstata_current"; version: 1; activatedAt: string; previous?: VersionRef }
export type CurrentSnapshot = { value: CurrentRelease; sha256: string }
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const digest = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)
const reference = (v: any): boolean => !!v && digest(v.releaseId) && digest(v.environmentId)
const read = (file: string) => {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) throw new Error("Unsafe activation receipt")
  return readFileSync(file)
}

export function currentRelease(installRoot: string): CurrentSnapshot | null {
  const file = path.join(safeTarget(installRoot), "current.json")
  if (!existsSync(file)) return null
  const bytes = read(file), value = JSON.parse(bytes.toString("utf8"))
  if (value.schema !== "killstata_current" || value.version !== 1 || !reference(value) || typeof value.activatedAt !== "string" || !Number.isFinite(Date.parse(value.activatedAt)) || (value.previous !== undefined && !reference(value.previous))) throw new Error("Invalid current release pointer; preserved for inspection")
  return { value, sha256: sha(bytes) }
}

export function activatePreparedRelease(ready: ReadyRelease, options: { expectedCurrentSha256: string | null }): CurrentSnapshot {
  const expected = options.expectedCurrentSha256
  if (expected !== null && !digest(expected)) throw new Error("Invalid expected current SHA-256 digest")
  if (ready.status !== "runtime_ready" || !digest(ready.release.id) || !digest(ready.environmentId)) throw new Error("Release is not runtime ready")
  const root = safeTarget(path.dirname(path.dirname(ready.release.directory)))
  if (path.resolve(ready.release.directory) !== path.join(root, "versions", ready.release.id) || path.resolve(ready.environmentDir) !== path.join(root, "runtime/environments", ready.environmentId)) throw new Error("Release/environment path does not match its identity")
  const marker = JSON.parse(read(path.join(root, ".killstata-install.json")).toString("utf8"))
  if (marker.schema !== "killstata_install_root" || marker.version !== 1) throw new Error("Install root is not owned by Kausal")
  safeTarget(ready.environmentDir)
  const receipt = JSON.parse(read(path.join(ready.environmentDir, "ready.json")).toString("utf8"))
  if (receipt.schema !== "killstata_python_ready" || receipt.version !== 1 || receipt.environmentId !== ready.environmentId) throw new Error("Python ready environment receipt mismatch")
  const lock = path.join(root, ".activation.lock")
  let fd: number
  try { fd = openSync(lock, "wx", 0o600) }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Another activation is in progress; retry after it finishes"); throw e }
  const temporary = path.join(root, `.current-${randomUUID()}.json`)
  try {
    writeFileSync(fd, JSON.stringify({ schema: "killstata_activation_lock", version: 1, pid: process.pid }) + "\n")
    const before = currentRelease(root)
    if ((before?.sha256 ?? null) !== expected) throw new Error("Current release changed; refusing a stale activation")
    if (before?.value.releaseId === ready.release.id && before.value.environmentId === ready.environmentId) return before
    const value: CurrentRelease = { schema: "killstata_current", version: 1, releaseId: ready.release.id, environmentId: ready.environmentId, activatedAt: new Date().toISOString() }
    if (before) value.previous = { releaseId: before.value.releaseId, environmentId: before.value.environmentId }
    const contents = Buffer.from(JSON.stringify(value, null, 2) + "\n")
    const tempFd = openSync(temporary, "wx", 0o600)
    try { writeFileSync(tempFd, contents); fsyncSync(tempFd) } finally { closeSync(tempFd) }
    if ((currentRelease(root)?.sha256 ?? null) !== expected) throw new Error("Current release changed before activation")
    renameSync(temporary, path.join(root, "current.json"))
    return { value, sha256: sha(contents) }
  } finally { if (existsSync(temporary)) unlinkSync(temporary); closeSync(fd); unlinkSync(lock) }
}
