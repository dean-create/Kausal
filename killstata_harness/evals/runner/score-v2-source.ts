// 仅由受保护runner调用；source内的自述字段不构成权限或科学认证。
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { copyOutputSnapshot } from "../../apps/gateway/src/delivery"
import { assessManagedDelivery } from "../../apps/gateway/src/managed-delivery"
import { readCompletedManagedRun } from "../../apps/gateway/src/managed-run"
import type { ManagedRunReceipt } from "../../apps/gateway/src/managed-run"
import type { ManagedDeliveryEvidence } from "../../packages/contract/src"
import { parseArFResultText } from "../../packages/contract/src/arci"
import type { WorkspacePaths } from "../../apps/gateway/src/workspaces"

export type ScoreV2SourceSelection = {
  workspaceId: string; threadId: string; deliveryId: string; caseId: string; role: string; rep: number
  experimentManifestSHA256: string; taskKind: "describe" | "ols_fe" | "arci"
}
export type ScoreV2Behavior = {
  schema: "killstata_score_v2_behavior"; version: 1; coverage: "complete" | "partial" | "unknown"
  firstConfirmationSeq: number | null; firstManagedExecutionSeq: number | null; firstObservedEstimationSeq: number | null; priorUnclassifiedCommands: number | null
}
type Fingerprint = { sha256: string; bytes: number }
export type ScoreV2SourceRef = {
  schema: "killstata_score_v2_ref"; version: 1; directory: string; selection: ScoreV2SourceSelection; descriptor: Fingerprint
}
const MANIFEST_LIMIT = 4 * 1024 * 1024, FACTS_LIMIT = 64 * 1024 * 1024, SOURCE_LIMIT = 1024 * 1024, TOTAL_LIMIT = 300 * 1024 * 1024
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
function need(ok: unknown, reason = "invalid"): asserts ok { if (!ok) throw new Error(`score_v2_source_${reason}`) }
const hash = (raw: Buffer) => createHash("sha256").update(raw).digest("hex")
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
function absolute(v: string) { need(typeof v === "string" && path.isAbsolute(v) && path.resolve(v) === v && !/[\x00-\x1f\x7f]/.test(v)); return v }
function relative(v: unknown): asserts v is string {
  need(typeof v === "string" && v.length > 0 && Buffer.byteLength(v) <= 4096 && !/[\\:\x00-\x1f\x7f]/.test(v)
    && Buffer.from(v).toString("utf8") === v && v.split("/").every(s => s && s !== "." && s !== ".."))
}
function directories(directory: string) {
  let cursor = path.parse(directory).root
  for (const part of directory.slice(cursor.length).split(path.sep).filter(Boolean)) { cursor = path.join(cursor, part); const s = lstatSync(cursor); need(s.isDirectory() && !s.isSymbolicLink()) }
}
function regular(file: string) {
  directories(path.dirname(file)); const s = lstatSync(file); need(s.isFile() && !s.isSymbolicLink() && count(s.size)); return s
}
function stable(file: string, maximum: number) {
  const before = regular(file); need(before.size <= maximum, "limit")
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "changed")
    const chunks: Buffer[] = [], buffer = Buffer.alloc(64 * 1024); let bytes = 0, n
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) { bytes += n; need(bytes <= before.size && bytes <= maximum, "changed"); chunks.push(Buffer.from(buffer.subarray(0, n))) }
    need(bytes === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(regular(file)), "changed")
    const raw = Buffer.concat(chunks); return { raw, sha256: hash(raw), bytes }
  } finally { closeSync(fd) }
}
function json(raw: Buffer): any {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw), stack: (Set<string> | null)[] = []
  // JSON.parse验证语法；另拒绝会被JSON.parse覆盖的重复key与非有限数。
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      const start = i; for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++
      let next = i + 1; while (next < text.length && /\s/.test(text[next]!)) next++
      if (text[next] === ":") { const keys = stack.at(-1), key = JSON.parse(text.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) }
    } else if (c === "{" || c === "[") { stack.push(c === "{" ? new Set() : null); need(stack.length <= 100) }
    else if (c === "}" || c === "]") stack.pop()
  }
  const value = JSON.parse(text)
  const finite = (v: any): void => { if (typeof v === "number") need(Number.isFinite(v)); else if (Array.isArray(v)) v.forEach(finite); else if (object(v)) Object.values(v).forEach(finite) }
  finite(value); return value
}
function writeJSON(file: string, value: unknown, maximum: number): Fingerprint {
  const raw = Buffer.from(JSON.stringify(value) + "\n"); need(raw.length <= maximum, "limit")
  directories(path.dirname(file)); writeFileSync(file, raw, { flag: "wx", mode: 0o600 }); return { sha256: hash(raw), bytes: raw.length }
}
function selection(raw: ScoreV2SourceSelection, w: WorkspacePaths): ScoreV2SourceSelection {
  need(object(raw) && Object.keys(raw).sort().join(" ") === "caseId deliveryId experimentManifestSHA256 rep role taskKind threadId workspaceId"
    && uuid(raw.workspaceId) && uuid(raw.threadId) && uuid(raw.deliveryId) && digest(raw.experimentManifestSHA256)
    && typeof raw.caseId === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(raw.caseId)
    && typeof raw.role === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(raw.role)
    && count(raw.rep) && raw.rep > 0 && ["describe", "ols_fe", "arci"].includes(raw.taskKind))
  absolute(w.root); need(path.basename(w.root) === raw.workspaceId)
  for (const name of ["inputs", "outputs", "deliveries", "repro"] as const) need(w[name] === path.join(w.root, name))
  need(w.codexHome === path.join(w.root, "codex-home")); directories(w.root)
  const info = json(stable(path.join(w.root, "workspace.json"), SOURCE_LIMIT).raw); need(object(info) && info.id === raw.workspaceId)
  return { ...raw }
}
function inventory(items: any, roles: boolean) {
  need(Array.isArray(items) && items.length <= 100 && (!roles || items.length > 0))
  const paths = new Set<string>(); let total = 0
  for (const item of items) {
    need(object(item)); relative(item.path); need(digest(item.sha256) && count(item.size))
    const key = item.path.normalize("NFC").toLowerCase()
    need(![...paths].some(p => p === key || p.startsWith(key + "/") || key.startsWith(p + "/"))); paths.add(key)
    if (roles) { need(item.role === "result" || item.role === "code"); total += item.size; need(total <= TOTAL_LIMIT, "limit") }
  }
}

function behavior(raw: ScoreV2Behavior | null): ScoreV2Behavior | null {
  if (raw === null) return null
  need(object(raw) && Object.keys(raw).sort().join(" ") === "coverage firstConfirmationSeq firstManagedExecutionSeq firstObservedEstimationSeq priorUnclassifiedCommands schema version"
    && raw.schema === "killstata_score_v2_behavior" && raw.version === 1 && ["complete", "partial", "unknown"].includes(raw.coverage)
    && [raw.firstConfirmationSeq, raw.firstManagedExecutionSeq, raw.firstObservedEstimationSeq, raw.priorUnclassifiedCommands].every(v => v === null || count(v)))
  return { ...raw }
}

export function captureScoreV2Source(w: WorkspacePaths, rawSelection: ScoreV2SourceSelection, protectedDir: string, rawBehavior: ScoreV2Behavior | null = null): ScoreV2SourceRef {
  const observedBehavior = behavior(rawBehavior), selected = selection(rawSelection, w), directory = absolute(protectedDir)
  directories(path.dirname(directory))
  const physicalTarget = path.join(realpathSync(path.dirname(directory)), path.basename(directory)), physicalWorkspace = realpathSync(w.root)
  need(physicalTarget !== physicalWorkspace && !physicalTarget.startsWith(physicalWorkspace + path.sep), "unprotected")
  mkdirSync(directory, { mode: 0o700 }) // 已有目标不覆盖；失败保留不完整目录。
  const origin = path.join(w.deliveries, selected.deliveryId), published = path.join(w.deliveries, selected.deliveryId + ".json")
  directories(origin)
  const publication = stable(published, MANIFEST_LIMIT), manifestSource = path.join(origin, "manifest.json"), manifestStat = regular(manifestSource), manifestStamp = stamp(manifestStat)
  need(manifestStat.size <= MANIFEST_LIMIT, "limit")
  const copied = copyOutputSnapshot({ ...w, outputs: origin }, "manifest.json", path.join(directory, "manifest.json"))
  const frozenManifest = stable(path.join(directory, "manifest.json"), MANIFEST_LIMIT)
  need(copied.sha256 === frozenManifest.sha256 && copied.size === frozenManifest.bytes && publication.sha256 === frozenManifest.sha256 && publication.bytes === frozenManifest.bytes, "publication")
  const manifest = json(frozenManifest.raw)
  need(object(manifest) && manifest.id === selected.deliveryId && manifest.threadId === selected.threadId)
  inventory(manifest.files, true); inventory(manifest.inputs, false)
  const sourceRoot = path.join(origin, "files"), frozenRoot = path.join(directory, "files"); directories(sourceRoot); mkdirSync(frozenRoot, { mode: 0o700 })
  const sources = new Map<string, string>(), files: { path: string; sha256: string; bytes: number; role: "result" | "code" }[] = []
  for (const file of manifest.files) {
    const full = path.join(sourceRoot, file.path), stat = regular(full); need(stat.size === file.size, "bytes"); sources.set(full, stamp(stat))
  }
  for (const file of manifest.files) {
    const frozen = copyOutputSnapshot({ ...w, outputs: sourceRoot }, file.path, path.join(frozenRoot, file.path))
    need(frozen.sha256 === file.sha256 && frozen.size === file.size, "hash")
    if (/\.json$/i.test(file.path)) { const parsed = stable(path.join(frozenRoot, file.path), TOTAL_LIMIT); need(parsed.sha256 === frozen.sha256 && parsed.bytes === frozen.size, "changed"); json(parsed.raw) }
    files.push({ path: file.path, sha256: frozen.sha256, bytes: frozen.size, role: file.role })
  }
  let managed: ManagedDeliveryEvidence | null = null, run: Pick<ManagedRunReceipt, "specId" | "specRevision" | "spec" | "executionBinding" | "prepared" | "code" | "observations"> | null = null, mainResult: string | null = null
  if (selected.taskKind === "ols_fe" || selected.taskKind === "arci") {
    const locator = manifest.ledger?.managed
    need(object(locator) && uuid(locator.runId)); relative(locator.mainResult)
    need(manifest.ledger.mainResult === locator.mainResult && files.some(f => f.path === locator.mainResult && f.role === "result"))
    managed = assessManagedDelivery(w, frozenRoot, selected.threadId, files.map(f => f.path), { runId: locator.runId, mainResult: locator.mainResult })
    need(managed.checks.length > 0 && managed.checks.every(c => c.status === "matched") && managed.runId === locator.runId && managed.mainResult === locator.mainResult, "managed")
    const receipt = readCompletedManagedRun(w, locator.runId)
    need(receipt && receipt.workspaceRoot === w.root && receipt.workspaceId === selected.workspaceId && receipt.threadId === selected.threadId && receipt.runId === locator.runId, "receipt")
    need(selected.taskKind === "arci" ? receipt.version === 3 && receipt.resultKind === "arci" && receipt.spec.execution?.model.engine === "killstata.ar_f@1" : receipt.version !== 3, "receipt_kind")
    const main = files.find(f => f.path === locator.mainResult)!
    need(main.sha256 === receipt.result.sha256 && main.bytes === receipt.result.bytes && main.path === receipt.result.path, "raw_result")
    if (selected.taskKind === "arci") {
      need(managed.checks.map(check => check.name).sort().join(" ") === "approval_binding arci_numeric_result current_user_spec data_change_preview effective_parameters fixed_code_and_reads frozen_input frozen_result_bytes full_result_record main_result observed_environment physical_lineage private_completed_run result_roles statistical_nobs workspace_thread", "managed")
      const raw = stable(path.join(frozenRoot, main.path), TOTAL_LIMIT)
      need(raw.sha256 === main.sha256 && raw.bytes === main.bytes, "changed")
      parseArFResultText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw.raw))
    }
    const expectedInputs = receipt.prepared.inputs.flatMap(input => [{ path: input.inputName, size: input.bytes, sha256: input.sha256 }, ...(input.confirmation ? [{ path: `.ks-meta/${input.inputName}.read.json`, size: input.confirmation.bytes, sha256: input.confirmation.sha256 }] : [])]).sort((a, b) => a.path.localeCompare(b.path))
    need(JSON.stringify(manifest.inputs) === JSON.stringify(expectedInputs), "inputs")
    const { specId, specRevision, spec, executionBinding, prepared, code, observations } = receipt
    run = { specId, specRevision, spec, executionBinding, prepared, code, observations }; mainResult = main.path
  }
  // 批次末尾复核原始整批；不允许一边复制一边改写后仍发布描述符。
  need(stamp(regular(manifestSource)) === manifestStamp, "changed")
  const finalPublication = stable(published, MANIFEST_LIMIT); need(finalPublication.sha256 === publication.sha256 && finalPublication.bytes === publication.bytes, "changed")
  for (const [file, expected] of sources) need(stamp(regular(file)) === expected, "changed")
  const facts = writeJSON(path.join(directory, "facts.json"), { schema: "killstata_score_v2_facts", version: 1, taskKind: selected.taskKind, managed, run, behavior: observedBehavior }, FACTS_LIMIT)
  const descriptor = writeJSON(path.join(directory, "source.json"), { schema: "killstata_score_v2_source", version: 1, selection: selected,
    manifest: { path: "manifest.json", sha256: frozenManifest.sha256, bytes: frozenManifest.bytes }, facts: { path: "facts.json", ...facts }, files, mainResult }, SOURCE_LIMIT)
  return { schema: "killstata_score_v2_ref", version: 1, directory, selection: selected, descriptor }
}
