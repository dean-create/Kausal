// branch只选择child私有固定来源；来源事实不授予当前研究批准。
import { createHash } from "node:crypto"
import { closeSync, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs"
import path from "node:path"
import { BranchSourceError } from "./branch-source"
import { paths } from "./config"
import type { DataChangePreviewReceipt } from "./data-changes"
import { hasExpectedFileMode, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import { inventoryManagedCode } from "./managed-code"
import type { InheritedPrefixCache } from "./prefix-cache"
import { readResearchBranchOriginDetails } from "./research-branches"
import { cleanName, type WorkspacePaths } from "./workspaces"

export type ManagedExecutionSource = { engineRoot: string; assertCurrent(): void; inheritedCache?: InheritedPrefixCache }
const META = 2 * 1024 * 1024, CACHE_BYTES = 64 * 1024 * 1024, UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, SHA = /^[a-f0-9]{64}$/
const sha = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v !== null && typeof v === "object"
  ? "{" + Object.keys(v).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
const same = (a: any, b: any) => canonical(a) === canonical(b)
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs, s.nlink].join(":")
function need(v: unknown): asserts v { if (!v) throw new BranchSourceError("branch_changed") }
function guard<T>(run: () => T): T { try { return run() } catch (e) { if (e instanceof BranchSourceError) throw e; throw new BranchSourceError("branch_changed") } }
function directories(directory: string): string {
  let current = path.parse(directory).root; const identities: string[] = []
  for (const part of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part)
    const s = lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); identities.push(current + "\0" + s.dev + ":" + s.ino)
  }
  return JSON.stringify(identities)
}
function optional(file: string) { try { return lstatSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e } }
function stable(file: string, maximum = META) {
  const parents = directories(path.dirname(file)), before = lstatSync(file)
  need(before.isFile() && !before.isSymbolicLink() && before.nlink === 1 && Number.isSafeInteger(before.size) && before.size >= 0 && before.size <= maximum)
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)))
    const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)))
    const bytes = raw.subarray(0, length)
    return { raw: bytes, sha256: sha(bytes), bytes: length, mode: before.mode & 0o777, stamp: stamp(before), parents }
  } finally { closeSync(fd) }
}
const json = (raw: Buffer): any => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))

export function resolveManagedExecutionSource(w: WorkspacePaths): ManagedExecutionSource {
  return guard(() => {
    const marker = path.join(w.codexHome, "harness-branch.json"), branches = path.join(w.codexHome, "harness-branches")
    directories(w.codexHome)
    if (!optional(marker) && !optional(branches)) {
      const engineRoot = paths.engine
      return { engineRoot, assertCurrent: () => guard(() => { directories(w.codexHome); need(paths.engine === engineRoot && !optional(marker) && !optional(branches)) }) }
    }
    const pins = new Map<string, ReturnType<typeof stable>>()
    const remember = (file: string, expected?: { sha256: string; bytes: number; mode?: number }, target = pins) => {
      const value = stable(file, expected?.bytes ?? META)
      if (expected) need(value.sha256 === expected.sha256 && value.bytes === expected.bytes && (expected.mode === undefined || hasExpectedFileMode(value.mode, expected.mode)))
      const previous = target.get(file); if (previous) need(previous.stamp === value.stamp && previous.sha256 === value.sha256 && previous.parents === value.parents)
      target.set(file, value); return value
    }
    const markerBytes = remember(marker), saved = json(markerBytes.raw)
    need(UUID.test(saved.branchId) && UUID.test(saved.child?.threadId))
    const directory = path.join(branches, saved.branchId), sourceRoot = path.join(directory, "source")
    for (const file of [path.join(directory, "basis.json"), path.join(directory, "copy.json"), path.join(w.inputs, "research-branch.json"),
      path.join(w.codexHome, "harness-threads", saved.child.threadId + ".json"), path.join(w.codexHome, "harness-product/manifest.json")]) remember(file)
    // 此reader初次核完整固定副本；之后只复核当前真正使用的来源。
    const { record, preview: { basis } } = readResearchBranchOriginDetails(w)
    need(record.branchId === saved.branchId && record.copySHA256 === pins.get(path.join(directory, "copy.json"))!.sha256)
    const engineRoot = path.join(sourceRoot, "inputs/.ks-managed", record.source.runId, "code")
    const sourceFile = (relative: string, target = pins, maximum = META) => {
      const expected = basis.sourceFiles.find(file => file.path === relative); need(expected && expected.bytes <= maximum)
      return remember(path.join(sourceRoot, relative), expected, target)
    }
    for (const relative of ["codex-home/harness-context.json", "codex-home/harness-threads/" + record.source.threadId + ".json"]) sourceFile(relative)
    const code = inventoryManagedCode(engineRoot); need(code.digest === basis.code.digest)
    for (const file of code.files) sourceFile(`inputs/.ks-managed/${record.source.runId}/code/${file.path}`)
    const identities = new Map([w.root, w.inputs, w.outputs, w.deliveries, w.repro, w.codexHome, path.join(w.codexHome, "home"), engineRoot].map(p => [p, directories(p)]))
    const assertPins = (selected: typeof pins) => {
      for (const [file, expected] of selected) {
        const actual = stable(file, expected.bytes)
        need(actual.stamp === expected.stamp && actual.parents === expected.parents && actual.sha256 === expected.sha256 && actual.bytes === expected.bytes)
      }
    }
    const assertCurrent = () => guard(() => {
      for (const [directory, identity] of identities) need(directories(directory) === identity)
      const workspaceBytes = stable(path.join(w.root, "workspace.json")).raw, workspace = json(workspaceBytes)
      need(same(Object.keys(workspace).sort(), ["createdAt", "id", "name"]) && JSON.stringify(workspace) === workspaceBytes.toString("utf8").trimEnd()
        && workspace.id === record.child.workspace.id && workspace.createdAt === record.child.workspace.createdAt
        && typeof workspace.name === "string" && workspace.name === cleanName(workspace.name) && Buffer.from(workspace.name).toString("utf8") === workspace.name)
      assertPins(pins)
      need(inventoryManagedCode(engineRoot).digest === basis.code.digest)
    })
    assertCurrent()
    let inheritedCache: InheritedPrefixCache | undefined
    const id = basis.decision.binding.preparedRunId, cachePrefix = `codex-home/harness-prefix-cache/${id}/`, cachePins = new Map<string, ReturnType<typeof stable>>()
    if (basis.sourceFiles.some(file => file.path === cachePrefix + "index.json")) {
      const frozen = sourceFile(cachePrefix + "index.json", cachePins), index = json(frozen.raw)
      // 旧group不补签；缺cache时仍由原固定代码全量执行。
      if (index.version === 2) {
        const preview = json(sourceFile(`codex-home/harness-runs/${id}/preview.json`, cachePins).raw) as DataChangePreviewReceipt
        const originalRoot = preview.workspaceRoot
        need(preview.schema === "killstata_data_change_preview_receipt" && preview.version === 1 && preview.status === "ready" && preview.workspaceId === record.source.workspaceId
          && typeof originalRoot === "string" && path.isAbsolute(originalRoot) && path.resolve(originalRoot) === originalRoot && !/[\x00-\x1f\x7f]/.test(originalRoot) && path.basename(originalRoot) === record.source.workspaceId
          && preview.threadId === record.source.threadId && preview.preparedRunId === id && same(preview.spec, basis.spec) && same(preview.binding, basis.decision.binding)
          && preview.code.digest === basis.code.digest && same(preview.code.files, basis.code.files) && preview.python.sha256 === basis.environment.previewPythonSHA256
          && preview.previewDigest === basis.processing.previewDigest && sha(canonical(preview.preview)) === preview.previewDigest && preview.preview.planHash === basis.processing.planHash
          && same(preview.spec.execution, preview.preview.plan) && same(preview.preview.steps.map((step: any) => step.prefixHash), basis.processing.prefixHashes))
        for (const prepared of [preview.prepared, preview.code]) need(prepared.workspaceId === record.source.workspaceId && prepared.workspaceRoot === originalRoot && prepared.runId === id)
        need(same(preview.prepared.reads, basis.spec.execution!.reads) && same(preview.prepared.inputs, basis.inputs.map(({ inputName, sha256, bytes, confirmation }) => ({ inputName, sha256, bytes, confirmation, effectiveReadSHA256: null }))))
        need(index.schema === "killstata_prefix_cache_group" && index.workspaceId === record.source.workspaceId && index.threadId === record.source.threadId && index.preparedRunId === id
          && index.codeSHA256 === basis.code.digest && index.pythonSHA256 === preview.python.sha256 && index.previewDigest === preview.previewDigest
          && Array.isArray(index.entries) && index.entries.length > 0 && index.entries.length <= 30)
        let total = 0
        for (const entry of index.entries) for (const [kind, suffix] of [["packet", ".frame.json"], ["step", ".step.json"]] as const) {
          const asset = entry[kind]
          need(SHA.test(entry.key) && asset?.path === entry.key + suffix && SHA.test(asset.sha256) && Number.isSafeInteger(asset.bytes) && asset.bytes > 0)
          const actual = sourceFile(cachePrefix + asset.path, cachePins, CACHE_BYTES)
          need(actual.sha256 === asset.sha256 && actual.bytes === asset.bytes && (total += actual.bytes) <= CACHE_BYTES)
        }
        inheritedCache = { directory: path.join(sourceRoot, "codex-home/harness-prefix-cache", id), source: { workspaceId: record.source.workspaceId, workspaceRoot: originalRoot, threadId: record.source.threadId, preparedRunId: id },
          preview, indexSHA256: frozen.sha256, indexBytes: frozen.bytes, assertCurrent: () => guard(() => { assertCurrent(); assertPins(cachePins); assertCurrent() }) }
        inheritedCache.assertCurrent()
      }
    }
    return { engineRoot, assertCurrent, ...(inheritedCache ? { inheritedCache } : {}) }
  })
}
