// 固定受管运行的输入字节；prepared不代表规格批准、实际读取或运行完成。
import { createHash } from "node:crypto"
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import type { ExecutionPlan } from "../../../packages/contract/src"
import { copyOutputSnapshot } from "./delivery"
import { needsConfirmation } from "./inputs-read"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import type { WorkspacePaths } from "./workspaces"

type Fingerprint = { sha256: string; bytes: number }
export type ManagedInput = Fingerprint & { inputName: string; confirmation: Fingerprint | null; effectiveReadSHA256: null }
export type ManagedInputsPrepared = {
  schema: "killstata_managed_inputs"; version: 1; status: "prepared"
  workspaceId: string; workspaceRoot: string; runId: string
  reads: ExecutionPlan["reads"]; inputs: ManagedInput[]
}
export const MAX_MANAGED_INPUT_METADATA_BYTES = 2 * 1024 * 1024
export class ManagedInputsError extends Error {
  constructor(readonly code: "inputs_invalid" | "inputs_exists" | "inputs_changed" | "inputs_io") {
    super(({ inputs_invalid: "受管输入、读取确认或准备记录无效。", inputs_exists: "受管运行目录已存在，不能覆盖。", inputs_changed: "输入或读取确认在准备期间发生变化。", inputs_io: "受管输入准备记录无法读取或写入。" })[code])
  }
}
function invalid(): never { throw new ManagedInputsError("inputs_invalid") }
const changed = (): never => { throw new ManagedInputsError("inputs_changed") }
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const keys = (v: Record<string, unknown>, fields: string[]) => Object.keys(v).length === fields.length && fields.every(k => Object.hasOwn(v, k))
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v)
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
const integer = (v: unknown, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max
function directories(directory: string) {
  let current = path.parse(directory).root
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment); const stat = lstatSync(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) invalid()
  }
}
function optionalStat(file: string): Stats | null {
  try { return lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
}
function regular(file: string): Stats {
  directories(path.dirname(file)); const stat = lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || !integer(stat.size)) invalid(); return stat
}
function inspect(file: string, maximum?: number): { fingerprint: Fingerprint; data: Buffer | null } {
  const before = regular(file)
  if (maximum !== undefined && before.size > maximum) invalid()
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    if (stamp(before) !== stamp(fstatSync(fd))) changed()
    const hasher = createHash("sha256"), buffer = Buffer.alloc(64 * 1024), chunks: Buffer[] = []; let bytes = 0, n
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      bytes += n; if (bytes > before.size) changed()
      hasher.update(buffer.subarray(0, n)); if (maximum !== undefined) chunks.push(Buffer.from(buffer.subarray(0, n)))
    }
    if (bytes !== before.size || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(regular(file))) changed()
    return { fingerprint: { sha256: hasher.digest("hex"), bytes }, data: maximum === undefined ? null : Buffer.concat(chunks) }
  } finally { closeSync(fd) }
}
function json(data: Buffer): any {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)) } catch { return invalid() }
}
function workspace(w: WorkspacePaths, runId: string) {
  if (!object(w) || typeof w.root !== "string" || !path.isAbsolute(w.root) || path.resolve(w.root) !== w.root || /[\0\r\n]/.test(w.root) || !uuid(path.basename(w.root)) || !uuid(runId) || w.inputs !== path.join(w.root, "inputs") || w.codexHome !== path.join(w.root, "codex-home")) invalid()
  directories(w.inputs); directories(w.codexHome)
  return { workspaceId: path.basename(w.root), snapshot: path.join(w.inputs, ".ks-managed", runId), canonical: path.join(w.codexHome, "harness-runs", runId) }
}
function validateReads(raw: unknown): ExecutionPlan["reads"] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 10) invalid()
  const aliases = new Set<string>()
  return raw.map(r => {
    if (!object(r) || !keys(r, ["name", "inputName"]) || typeof r.name !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(r.name) || aliases.has(r.name) || typeof r.inputName !== "string" || r.inputName !== r.inputName.trim() || r.inputName.startsWith(".") || /[\\/\x00-\x1f\x7f]/.test(r.inputName) || Buffer.byteLength(r.inputName) > 200 || Buffer.from(r.inputName).toString("utf8") !== r.inputName || !/\.(csv|tsv|xls|xlsx|xlsm|dta|sav|zsav|parquet|pq)$/i.test(r.inputName)) invalid()
    aliases.add(r.name); return { name: r.name, inputName: r.inputName }
  })
}
function validateConfirmation(spec: any, sha256: string, excel: boolean, profile?: any) {
  const excelRequired = ["sha256", "sheet", "headerRows", "nameRow", "namesMode", "footerRows", "textColumns", "textColumnIndexes", "confirmedBy"]
  const fields = [...excelRequired, "headerRow", "encoding", "useValueLabels"]
  if (!object(spec) || Object.keys(spec).some(k => !fields.includes(k)) || Object.hasOwn(spec, "sha256") && spec.sha256 !== sha256
    || Object.hasOwn(spec, "confirmedBy") && spec.confirmedBy !== "user" || spec.sheet != null && (typeof spec.sheet !== "string" || !spec.sheet)
    || spec.headerRows != null && !integer(spec.headerRows, 20) || spec.headerRow != null && !integer(spec.headerRow, 20) || spec.footerRows != null && !integer(spec.footerRows, 200)
    || spec.nameRow != null && (!integer(spec.nameRow, 20) || spec.nameRow < 1 || (spec.headerRows ?? 1) > 0 && spec.nameRow > (spec.headerRows ?? 1))
    || spec.namesMode != null && !["row", "combine"].includes(spec.namesMode)
    || spec.encoding != null && (typeof spec.encoding !== "string" || !spec.encoding)
    || spec.useValueLabels != null && typeof spec.useValueLabels !== "boolean"
    || spec.textColumns != null && (!Array.isArray(spec.textColumns) || spec.textColumns.length > 200 || spec.textColumns.some((v: any) => typeof v !== "string"))
    || spec.textColumnIndexes != null && (!Array.isArray(spec.textColumnIndexes) || spec.textColumnIndexes.length > 200 || spec.textColumnIndexes.some((v: any) => !integer(v)))) invalid()
  if (!excel) return
  if (!excelRequired.every(k => Object.hasOwn(spec, k)) || spec.confirmedBy !== "user" || spec.sha256 !== sha256 || typeof spec.sheet !== "string" || !spec.sheet || !integer(spec.headerRows, 20) || !integer(spec.footerRows, 200)
    || (spec.headerRows ? !integer(spec.nameRow, spec.headerRows) || spec.nameRow < 1 || !["row", "combine"].includes(spec.namesMode) : spec.nameRow !== null || spec.namesMode !== null)
    || !Array.isArray(spec.textColumns) || spec.textColumns.length > 200 || spec.textColumns.some((v: any) => typeof v !== "string") || !Array.isArray(spec.textColumnIndexes) || spec.textColumnIndexes.length > 200 || spec.textColumnIndexes.some((v: any) => !integer(v))) invalid()
  if (profile === undefined) return // 读回固定副本时不依赖live派生profile。
  if (!object(profile) || profile.error || profile.sha256 !== sha256 || !Array.isArray(profile.sheets)) invalid()
  const sheet = profile.sheets.find((s: any) => object(s) && s.name === spec.sheet)
  if (!sheet || !integer(sheet.rows) || !integer(sheet.cols) || spec.headerRows + spec.footerRows > sheet.rows || spec.textColumnIndexes.some((v: number) => v >= sheet.cols)) invalid()
}
function ensureParent(directory: string) {
  directories(path.dirname(directory))
  try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
  directories(directory)
}
function exclusiveDirectory(directory: string) {
  try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ManagedInputsError("inputs_exists"); throw error }
}
const guard = <T>(run: () => T): T => { try { return run() } catch (error) { if (error instanceof ManagedInputsError) throw error; throw new ManagedInputsError("inputs_io") } }

export function captureManagedInputs(w: WorkspacePaths, runId: string, rawReads: ExecutionPlan["reads"]): ManagedInputsPrepared {
  return guard(() => {
    const location = workspace(w, runId), reads = validateReads(rawReads)
    const meta = path.join(w.inputs, ".ks-meta"); if (optionalStat(meta)) directories(meta)
    for (const directory of [location.snapshot, location.canonical]) if (optionalStat(directory)) throw new ManagedInputsError("inputs_exists")
    // 在复制任何一个表之前固定全批次来源及确认文件是否存在；最后再核整批。
    const sources = new Map<string, string | null>()
    const remember = (file: string, optional = false) => {
      if (optional && !optionalStat(file)) { sources.set(file, null); return false }
      sources.set(file, stamp(regular(file))); return true
    }
    const names = [...new Set(reads.map(r => r.inputName))]
    for (const name of names) {
      remember(path.join(w.inputs, name))
      const present = remember(path.join(w.inputs, ".ks-meta", name + ".read.json"), true)
      if (needsConfirmation(name)) { if (!present) invalid(); remember(path.join(w.inputs, ".ks-meta", name + ".profile.json")) }
    }
    ensureParent(path.dirname(location.snapshot)); ensureParent(path.dirname(location.canonical))
    exclusiveDirectory(location.snapshot); exclusiveDirectory(location.canonical)
    const inputRoot = path.join(location.snapshot, "inputs"); mkdirSync(inputRoot, { mode: 0o700 })
    const inputs: ManagedInput[] = [], view = { ...w, outputs: w.inputs }
    for (const inputName of names) {
      const destination = path.join(inputRoot, inputName), copied = copyOutputSnapshot(view, inputName, destination); chmodSync(destination, 0o444)
      const rel = `.ks-meta/${inputName}.read.json`, source = path.join(w.inputs, rel); let confirmation: Fingerprint | null = null
      if (sources.get(source) !== null) {
        if (regular(source).size > MAX_MANAGED_INPUT_METADATA_BYTES) invalid()
        const frozen = path.join(inputRoot, rel), specCopy = copyOutputSnapshot(view, rel, frozen); chmodSync(frozen, 0o444)
        confirmation = { sha256: specCopy.sha256, bytes: specCopy.size }
        const inspected = inspect(frozen, MAX_MANAGED_INPUT_METADATA_BYTES)
        if (inspected.fingerprint.sha256 !== confirmation.sha256) changed()
        const profile = needsConfirmation(inputName) ? json(inspect(path.join(w.inputs, ".ks-meta", inputName + ".profile.json"), MAX_MANAGED_INPUT_METADATA_BYTES).data!) : undefined
        validateConfirmation(json(inspected.data!), copied.sha256, needsConfirmation(inputName), profile)
      }
      inputs.push({ inputName, sha256: copied.sha256, bytes: copied.size, confirmation, effectiveReadSHA256: null })
    }
    directories(w.inputs); directories(w.codexHome)
    for (const [file, expected] of sources) {
      const actual = optionalStat(file)
      if (expected === null ? actual !== null : !actual || stamp(regular(file)) !== expected) changed()
    }
    const value: ManagedInputsPrepared = { schema: "killstata_managed_inputs", version: 1, status: "prepared", workspaceId: location.workspaceId, workspaceRoot: w.root, runId, reads, inputs }
    const document = JSON.stringify(value) + "\n"
    if (Buffer.byteLength(document) > MAX_MANAGED_INPUT_METADATA_BYTES) invalid()
    directories(location.snapshot); directories(location.canonical)
    // 清单末发布；任一步失败保留本次不完整目录，不覆盖/清理旧run或原输入。
    writeFileSync(path.join(location.snapshot, "manifest.json"), document, { flag: "wx", mode: 0o444 })
    chmodSync(path.join(location.snapshot, "manifest.json"), 0o444)
    writeFileSync(path.join(location.canonical, "prepared.json"), document, { flag: "wx", mode: 0o600 })
    return value
  })
}

export function readManagedInputs(w: WorkspacePaths, runId: string): ManagedInputsPrepared | null {
  return guard(() => {
    const location = workspace(w, runId)
    const publicExists = optionalStat(location.snapshot), privateExists = optionalStat(location.canonical)
    if (!publicExists && !privateExists) return null
    if (!publicExists || !privateExists) invalid()
    directories(location.snapshot); directories(location.canonical)
    const prepared = path.join(location.canonical, "prepared.json")
    if (!isSecureFileStat(regular(prepared), 0o600, { singleLink: false })) invalid()
    const canonical = inspect(prepared, MAX_MANAGED_INPUT_METADATA_BYTES).data!
    const raw = json(canonical)
    if (!object(raw) || !keys(raw, ["schema", "version", "status", "workspaceId", "workspaceRoot", "runId", "reads", "inputs"]) || raw.schema !== "killstata_managed_inputs" || raw.version !== 1 || raw.status !== "prepared" || raw.workspaceId !== location.workspaceId || raw.workspaceRoot !== w.root || raw.runId !== runId) invalid()
    const reads = validateReads(raw.reads), names = [...new Set(reads.map(r => r.inputName))]
    if (!Array.isArray(raw.inputs) || raw.inputs.length !== names.length) invalid()
    const inputRoot = path.join(location.snapshot, "inputs"), inputs: ManagedInput[] = []
    for (const [i, inputName] of names.entries()) {
      const item = raw.inputs[i]
      if (!object(item) || !keys(item, ["inputName", "sha256", "bytes", "confirmation", "effectiveReadSHA256"]) || item.inputName !== inputName || item.effectiveReadSHA256 !== null) invalid()
      const actual = inspect(path.join(inputRoot, inputName)).fingerprint
      if (item.sha256 !== actual.sha256 || item.bytes !== actual.bytes) invalid()
      const specFile = path.join(inputRoot, ".ks-meta", inputName + ".read.json"); let confirmation: Fingerprint | null = null
      if (item.confirmation === null) { if (needsConfirmation(inputName) || optionalStat(specFile)) invalid() }
      else {
        if (!object(item.confirmation) || !keys(item.confirmation, ["sha256", "bytes"])) invalid()
        const spec = inspect(specFile, MAX_MANAGED_INPUT_METADATA_BYTES); confirmation = spec.fingerprint
        if (item.confirmation.sha256 !== confirmation.sha256 || item.confirmation.bytes !== confirmation.bytes) invalid()
        validateConfirmation(json(spec.data!), actual.sha256, needsConfirmation(inputName))
      }
      inputs.push({ inputName, ...actual, confirmation, effectiveReadSHA256: null })
    }
    const value: ManagedInputsPrepared = { schema: "killstata_managed_inputs", version: 1, status: "prepared", workspaceId: location.workspaceId, workspaceRoot: w.root, runId, reads, inputs }
    if (!canonical.equals(Buffer.from(JSON.stringify(value) + "\n")) || !canonical.equals(inspect(path.join(location.snapshot, "manifest.json"), MAX_MANAGED_INPUT_METADATA_BYTES).data!)) invalid()
    return value
  })
}

/** 批准/运行前核固定副本与全部live源、确认；不复制新run，不把profile当读取事实。 */
export function assertManagedInputsCurrent(w: WorkspacePaths, runId: string): ManagedInputsPrepared {
  return guard(() => {
    const prepared = readManagedInputs(w, runId); if (!prepared) invalid()
    const sources = new Map<string, string | null>()
    for (const item of prepared.inputs) {
      const source = path.join(w.inputs, item.inputName), spec = path.join(w.inputs, ".ks-meta", item.inputName + ".read.json")
      sources.set(source, stamp(regular(source)))
      const present = optionalStat(spec)
      if (!!present !== !!item.confirmation) changed()
      sources.set(spec, present ? stamp(regular(spec)) : null)
    }
    for (const item of prepared.inputs) {
      const actual = inspect(path.join(w.inputs, item.inputName)).fingerprint
      if (actual.sha256 !== item.sha256 || actual.bytes !== item.bytes) changed()
      if (item.confirmation) {
        const actual = inspect(path.join(w.inputs, ".ks-meta", item.inputName + ".read.json"), MAX_MANAGED_INPUT_METADATA_BYTES).fingerprint
        if (actual.sha256 !== item.confirmation.sha256 || actual.bytes !== item.confirmation.bytes) changed()
      }
    }
    for (const [file, expected] of sources) {
      const actual = optionalStat(file)
      if (expected === null ? actual !== null : !actual || stamp(regular(file)) !== expected) changed()
    }
    return prepared
  })
}
