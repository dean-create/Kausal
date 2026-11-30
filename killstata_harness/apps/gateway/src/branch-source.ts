// 精确父运行的只读来源及独立副本；复制事实不复制批准，不生成child估计。
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, writeFileSync, writeSync, type Stats } from "node:fs"
import path from "node:path"
import type { ExecutionBinding, MainSpec } from "../../../packages/contract/src"
import { finalizeFileMode, hasExpectedFileMode, isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync } from "./lib/file-safety"
import { readAnswerReceipts } from "./answer-receipts"
import { readDataChangePreview } from "./data-changes"
import { readProductSnapshot } from "./execution-snapshot"
import { readThreadInstructions, readWorkspaceInstructions } from "./instruction-snapshots"
import { parseMainSpec, readLedger } from "./ledger"
import { readCompletedManagedRun } from "./managed-run"
import type { WorkspacePaths } from "./workspaces"
import { inspectPrefixCacheGroup } from "./prefix-cache"

type Code = "branch_invalid" | "branch_missing" | "branch_changed" | "branch_limit" | "branch_not_applicable" | "branch_failed"
export class BranchSourceError extends Error {
  constructor(readonly code: Code) { super(({ branch_invalid: "研究分支来源请求无效。", branch_missing: "指定的父运行或来源不存在。", branch_changed: "父来源或分支副本已变化，未发布。", branch_limit: "研究分支来源超过大小、数量或处理时限。", branch_not_applicable: "父运行缺少可用于分支的固定来源。", branch_failed: "研究分支来源暂时无法稳定读写。" })[code]) }
}
export type BranchSourceFile = { path: string; sha256: string; bytes: number; mode: number }
export type BranchBasisData = {
  schema: "killstata_branch_basis"; version: 1
  source: { workspaceId: string; threadId: string; turnId: string; runId: string; specId: string; specRevision: 1; resultSHA256: string }
  spec: MainSpec
  decision: { id: string; at: number; sha256: string; binding: ExecutionBinding; answers: { interactionId: string; receivedSHA256: string; outcome: string }[]; answerEvidence: "recorded" | "unknown" }
  inputs: { name: string; inputName: string; sha256: string; bytes: number; confirmation: { sha256: string; bytes: number } | null; effectiveReadSHA256: string }[]
  processing: { planHash: string; previewDigest: string; previewSHA256: string; prefixHashes: string[]; finalProof: Record<string, unknown> }
  code: { digest: string; files: { path: string; sha256: string; bytes: number }[] }
  product: { digest: string; contextDigest: string; baseInstructionsSHA256: string; developerInstructionsSHA256: string; conventionsSHA256: string }
  environment: { declared: Record<string, string>; previewPythonSHA256: string; platform: null; effectiveEnv: null; cacheReusable: false }
  artifacts: { path: string; sha256: string; bytes: number }[]
  sourceFiles: BranchSourceFile[]
}
export type BranchCopyReceipt = { schema: "killstata_branch_copy"; version: 1; branchId: string; childWorkspaceId: string; basisSHA256: string; source: BranchBasisData["source"]; files: BranchSourceFile[] }
export type FrozenBranchSource = { basis: BranchBasisData; digest: string; files: BranchSourceFile[]; assertCurrent(): void; copyTo(child: WorkspacePaths, branchId: string): BranchCopyReceipt }
const META = 2 * 1024 * 1024, TOTAL = 512 * 1024 * 1024, MAX_FILES = 4096
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, SHA = /^[a-f0-9]{64}$/
const uuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v), digest = (v: unknown): v is string => typeof v === "string" && SHA.test(v)
const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
const object = (v: any): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const canonical = (v: any): string => JSON.stringify(Array.isArray(v) ? v.map(normalize) : normalize(v))
const normalize = (v: any): any => Array.isArray(v) ? v.map(normalize) : object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, normalize(v[k])])) : v
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs, s.nlink].join(":")
function need(v: unknown, code: Code = "branch_changed"): asserts v { if (!v) throw new BranchSourceError(code) }
function guard<T>(run: () => T): T { try { return run() } catch (e) { if (e instanceof BranchSourceError) throw e; throw new BranchSourceError("branch_changed") } }
function relative(v: unknown): string { need(typeof v === "string" && !!v && Buffer.byteLength(v) <= 4096 && !/[\\:\x00-\x1f\x7f]/.test(v) && Buffer.from(v).toString("utf8") === v && v.split("/").every(p => !!p && p !== "." && p !== "..")); return v as string }
function inputName(v: unknown): string { const name = relative(v); need(!name.includes("/") && !name.startsWith(".") && Buffer.byteLength(name) <= 200 && /\.(?:csv|tsv|xlsx?|xlsm)$/i.test(name)); return name }
function directories(directory: string) {
  let current = path.parse(directory).root; const state: string[] = []
  for (const part of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) { if (part) current = path.join(current, part); const s = lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); state.push(current + "\0" + s.dev + ":" + s.ino) }
  return JSON.stringify(state)
}
function optional(file: string) { try { directories(path.dirname(file)); return lstatSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e } }
function workspace(w: WorkspacePaths) {
  need(object(w) && typeof w.root === "string" && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && uuid(path.basename(w.root)), "branch_invalid")
  for (const key of ["inputs", "outputs", "repro", "deliveries"] as const) need(w[key] === path.join(w.root, key), "branch_invalid")
  need(w.codexHome === path.join(w.root, "codex-home"), "branch_invalid")
  return [w.root, w.inputs, w.outputs, w.repro, w.deliveries, w.codexHome, path.join(w.codexHome, "home")].map(directory => directories(directory))
}
function disjointRoots(a: string, b: string) {
  const rejectAncestor = (root: string, descendant: string) => {
    const identity = lstatSync(root)
    for (let current = descendant;;) {
      const stat = lstatSync(current)
      need(stat.dev !== identity.dev || stat.ino !== identity.ino, "branch_invalid")
      const parent = path.dirname(current); if (parent === current) break; current = parent
    }
  }
  rejectAncestor(a, b); rejectAncestor(b, a)
}
function stable(file: string, maximum: number, retain = false, consume?: (chunk: Buffer) => void) {
  const ancestors = directories(path.dirname(file)), before = lstatSync(file)
  need(isSecureFileStat(before))
  need(Number.isSafeInteger(before.size) && before.size >= 0 && before.size <= maximum, "branch_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)))
    const hasher = createHash("sha256"), buffer = Buffer.alloc(64 * 1024), chunks: Buffer[] = []; let n, bytes = 0
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) { bytes += n; need(bytes <= before.size); const part = buffer.subarray(0, n); hasher.update(part); if (retain) chunks.push(Buffer.from(part)); consume?.(part) }
    need(bytes === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && ancestors === directories(path.dirname(file)))
    return { sha256: hasher.digest("hex"), bytes, mode: before.mode & 0o777, stamp: stamp(before), ancestors, raw: retain ? Buffer.concat(chunks) : null }
  } finally { closeSync(fd) }
}
function json(raw: Buffer) { const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); return value }
const basisHash = (basis: BranchBasisData) => hash("KillStata.branch-basis.v1\0" + canonical(basis))
function copyPlan(basis: BranchBasisData, branchId: string) {
  const sourceRoot = `codex-home/harness-branches/${branchId}/source`, visible = `inputs/.ks-branch/${branchId}/code`
  const plan = basis.sourceFiles.map(file => ({ ...file, from: file.path, path: `${sourceRoot}/${file.path}` }))
  const add = (from: string, destination: string) => { const file = basis.sourceFiles.find(f => f.path === from); need(file); plan.push({ ...file, from, path: destination, mode: 0o444 }) }
  for (const name of new Set(basis.inputs.map(item => inputName(item.inputName)))) {
    const prefix = `inputs/.ks-managed/${basis.source.runId}/inputs/`, item = basis.inputs.find(i => i.inputName === name)!
    add(prefix + name, "inputs/" + name)
    if (item.confirmation) add(prefix + ".ks-meta/" + name + ".read.json", "inputs/.ks-meta/" + name + ".read.json")
  }
  for (const file of basis.code.files) add(`inputs/.ks-managed/${basis.source.runId}/code/${relative(file.path)}`, `${visible}/${file.path}`)
  for (const artifact of basis.artifacts) {
    const name = path.basename(relative(artifact.path)), privateRoot = `codex-home/harness-runs/${basis.source.runId}/`
    const origin = ({ "model.result.json": privateRoot + "result.json", "model.result.csv": "outputs/" + artifact.path, "run.observed.json": privateRoot + "observed.json", "data.preview.observed.json": privateRoot + "data.preview.observed.json" } as Record<string, string>)[name]
    need(origin); add(origin, `inputs/.ks-branch/${branchId}/artifacts/${name}`)
  }
  const canonicalNames = new Set<string>()
  for (const file of plan) { relative(file.path); const key = file.path.normalize("NFC").toLowerCase(); need(!canonicalNames.has(key)); canonicalNames.add(key) }
  need(plan.length + 3 <= MAX_FILES && plan.reduce((n, file) => n + file.bytes, 0) <= TOTAL, "branch_limit")
  return plan.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}
function copiedFiles(basis: BranchBasisData, branchId: string, document: string): BranchSourceFile[] {
  const files: BranchSourceFile[] = copyPlan(basis, branchId).map(({ from, ...file }) => file)
  for (const [file, mode] of [[`codex-home/harness-branches/${branchId}/basis.json`, 0o600], ["inputs/research-branch.json", 0o444]] as const) files.push({ path: file, mode, sha256: hash(document), bytes: Buffer.byteLength(document) })
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}
function verifyCopied(child: WorkspacePaths, files: BranchSourceFile[]) {
  for (const file of files) { const actual = stable(path.join(child.root, relative(file.path)), file.bytes); need(actual.sha256 === file.sha256 && actual.bytes === file.bytes && hasExpectedFileMode(actual.mode, file.mode)) }
}

export function inspectBranchSource(w: WorkspacePaths, threadId: string, runId: string, expectedResultSHA256: string): FrozenBranchSource {
  return guard(() => {
    workspace(w); need(uuid(threadId) && uuid(runId) && digest(expectedResultSHA256), "branch_invalid")
    const completedRel = `codex-home/harness-runs/${runId}/completed.json`, completed = path.join(w.root, completedRel)
    need(optional(completed), "branch_missing")
    // 在成熟reader扫描大输入前先做拒绝性限额检查；这里不赋予来源真实性。
    const preflight = json(stable(completed, META, true).raw!), preflightSpec = parseMainSpec(preflight.spec)
    need(preflight.version === 2 && preflightSpec.execution, "branch_not_applicable")
    for (const read of preflightSpec.execution.reads) {
      const file = path.join(w.inputs, ".ks-managed", runId, "inputs", inputName(read.inputName)), stat = optional(file)
      need(stat && stat.isFile() && !stat.isSymbolicLink()); need(stat.size <= TOTAL, "branch_limit")
    }
    const receipt = readCompletedManagedRun(w, runId)
    need(receipt, "branch_missing"); need(receipt.threadId === threadId, "branch_missing"); need(receipt.version === 2, "branch_not_applicable")
    need(receipt.result.sha256 === expectedResultSHA256)
    const preview = readDataChangePreview(w, receipt.preview.preparedRunId), thread = readThreadInstructions(w, threadId), context = readWorkspaceInstructions(w), product = readProductSnapshot(path.join(w.codexHome, "harness-product"))
    need(preview && thread && context && product && thread.productDigest === product.digest && thread.contextDigest === context.contextDigest, "branch_not_applicable")
    const decisions = readLedger(w, threadId).filter(d => d.id === receipt.specId); need(decisions.length === 1)
    const files = new Map<string, BranchSourceFile>(), states = new Map<string, ReturnType<typeof stable>>(), missing = new Set<string>(), sets = new Map<string, string>()
    const add = (rel: string, maximum = META, expected?: { sha256: string; bytes: number }) => {
      relative(rel); const value = stable(path.join(w.root, rel), maximum)
      if (expected) need(value.sha256 === expected.sha256 && value.bytes === expected.bytes)
      const old = states.get(rel); if (old) need(same(old, value))
      states.set(rel, value); files.set(rel, { path: rel, sha256: value.sha256, bytes: value.bytes, mode: value.mode }); need(files.size <= MAX_FILES, "branch_limit")
    }
    add(completedRel)
    for (const id of new Set([runId, receipt.executionBinding.preparedRunId])) {
      const prepared = id === runId ? receipt.prepared : preview.prepared, code = id === runId ? receipt.code : preview.code, snapshot = `inputs/.ks-managed/${id}/`, privateRoot = `codex-home/harness-runs/${id}/`
      add(snapshot + "manifest.json"); add(privateRoot + "prepared.json"); add(privateRoot + "code.json"); add(snapshot + "code/manifest.json")
      for (const input of prepared.inputs) { add(snapshot + "inputs/" + input.inputName, TOTAL, input); if (input.confirmation) add(snapshot + "inputs/.ks-meta/" + input.inputName + ".read.json", META, input.confirmation) }
      for (const file of code.files) add(snapshot + "code/" + relative(file.path), 1024 * 1024, file)
    }
    add(`inputs/.ks-managed/${runId}/execution.json`); add(`inputs/.ks-managed/${runId}/expected-preview.json`)
    add(`inputs/.ks-managed/${preview.preparedRunId}/preview-execution.json`)
    add(`codex-home/harness-runs/${preview.preparedRunId}/preview.json`); add(`codex-home/harness-runs/${preview.preparedRunId}/preview.observed.json`)
    add(`codex-home/harness-runs/${runId}/result.json`, META, receipt.result)
    add(`codex-home/harness-runs/${runId}/observed.json`, META, receipt.observed)
    add(`codex-home/harness-runs/${runId}/data.preview.observed.json`, META, receipt.preview.observed)
    // CSV没有私有原始副本，必须匹配该run已固定的public artifact；不借最新结果。
    const csv = receipt.artifacts.find(a => a.path === `managed/${runId}/model.result.csv`); need(csv); add("outputs/" + csv.path, META, csv)
    add("ledger/" + threadId + ".json"); add("codex-home/harness-context.json"); add("codex-home/harness-threads/" + threadId + ".json")
    add("codex-home/harness-product/manifest.json")
    for (const [name, file] of Object.entries(product.files)) add("codex-home/harness-product/" + name, 1024 * 1024, file)
    const answerRoot = `answer-receipts/${threadId}`, answerPath = path.join(w.root, answerRoot), answerState = optional(answerPath)
    if (answerState) { directories(answerPath); sets.set(answerRoot, JSON.stringify(readdirSync(answerPath).sort())) } else missing.add(answerRoot)
    const answers = readAnswerReceipts(w, threadId), selected = answers.records.filter(record => record.dispatch?.gateway.confirmedSpecId === receipt.specId)
    for (const record of selected) { const prefix = `${answerRoot}/${record.received.interactionId}/`; add(prefix + "received.json"); add(prefix + "dispatch.json") }
    const processingCache = inspectPrefixCacheGroup(w, preview)
    if (processingCache) for (const file of processingCache.files) {
      add(file.path, 64 * 1024 * 1024, file); need(files.get(file.path)!.mode === file.mode)
    }
    const inputFacts = receipt.observations.reads.map((read: any) => {
      const item = receipt.prepared.inputs.find(i => i.inputName === read.inputName)!; need(digest(read.receipt.rowIdentity.readSha256))
      return { name: read.name, inputName: item.inputName, sha256: item.sha256, bytes: item.bytes, confirmation: item.confirmation, effectiveReadSHA256: read.receipt.rowIdentity.readSha256 }
    })
    const basis: BranchBasisData = {
      schema: "killstata_branch_basis", version: 1,
      source: { workspaceId: receipt.workspaceId, threadId, turnId: receipt.turnId, runId, specId: receipt.specId, specRevision: 1, resultSHA256: receipt.result.sha256 }, spec: receipt.spec,
      decision: { id: decisions[0]!.id, at: decisions[0]!.at, sha256: hash(canonical(decisions[0])), binding: receipt.executionBinding, answers: selected.map(a => ({ interactionId: a.received.interactionId, receivedSHA256: a.receivedSHA256, outcome: a.outcome })), answerEvidence: selected.length && answers.omitted === 0 ? "recorded" : "unknown" },
      inputs: inputFacts, processing: { planHash: preview.preview.planHash, previewDigest: receipt.preview.previewDigest, previewSHA256: receipt.preview.observed.sha256, prefixHashes: preview.preview.steps.map((step: any) => step.prefixHash), finalProof: preview.preview.final.proof },
      code: { digest: receipt.code.digest, files: receipt.code.files }, product: { digest: product.digest, contextDigest: context.contextDigest, baseInstructionsSHA256: thread.baseInstructionsSHA256, developerInstructionsSHA256: thread.developerInstructionsSHA256, conventionsSHA256: thread.conventionsSHA256 },
      environment: { declared: { ...receipt.resultRecord.environment, [receipt.observations.fit.library]: receipt.observations.fit.library_version }, previewPythonSHA256: preview.python.sha256, platform: null, effectiveEnv: null, cacheReusable: false },
      artifacts: receipt.artifacts, sourceFiles: [...files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    }
    const document = canonical(basis) + "\n", basisSHA256 = basisHash(basis)
    need(Buffer.byteLength(document) <= META, "branch_limit"); copyPlan(basis, "00000000-0000-0000-0000-000000000000")
    const assertCurrent = () => guard(() => {
      for (const [rel, expected] of states) need(same(stable(path.join(w.root, rel), expected.bytes), expected))
      for (const rel of missing) need(!optional(path.join(w.root, rel)))
      for (const [rel, expected] of sets) need(JSON.stringify(readdirSync(path.join(w.root, rel)).sort()) === expected)
      need(same(readCompletedManagedRun(w, runId), receipt) && same(readDataChangePreview(w, preview.preparedRunId), preview) && same(readThreadInstructions(w, threadId), thread) && same(readWorkspaceInstructions(w), context) && readProductSnapshot(path.join(w.codexHome, "harness-product"))?.digest === product.digest)
    })
    assertCurrent()
    return { basis, digest: basisSHA256, files: basis.sourceFiles, assertCurrent, copyTo: (child, branchId) => guard(() => {
      workspace(child); need(uuid(branchId), "branch_invalid"); need(child.root !== w.root && !child.root.startsWith(w.root + path.sep) && !w.root.startsWith(child.root + path.sep), "branch_invalid")
      disjointRoots(w.root, child.root)
      const deadline = Date.now() + 300_000, dirs = new Map<string, string>()
      const remember = (directory: string) => { const value = directories(directory), old = dirs.get(directory); need(old === undefined || old === value); dirs.set(directory, value) }
      for (const d of [child.inputs, child.outputs, child.deliveries, child.repro, child.codexHome, path.join(child.codexHome, "home")]) remember(d)
      need(readdirSync(child.inputs).length === 0); assertCurrent()
      const plan = copyPlan(basis, branchId), privateRoot = `codex-home/harness-branches/${branchId}`
      const result: BranchCopyReceipt = { schema: "killstata_branch_copy", version: 1, branchId, childWorkspaceId: path.basename(child.root), basisSHA256, source: basis.source, files: copiedFiles(basis, branchId, document) }
      const resultDocument = canonical(result) + "\n"
      need(Buffer.byteLength(resultDocument) <= META && result.files.reduce((n, file) => n + file.bytes, 0) + Buffer.byteLength(resultDocument) <= TOTAL, "branch_limit")
      const ensure = (relativeDirectory: string) => { let directory = child.root; remember(directory); for (const part of relative(relativeDirectory).split("/")) { directory = path.join(directory, part); if (!optional(directory)) mkdirSync(directory, { mode: 0o700 }); remember(directory) } }
      for (const file of plan) {
        need(Date.now() <= deadline, "branch_limit"); ensure(path.dirname(file.path)); const destination = path.join(child.root, file.path)
        const fd = openSync(destination, SAFE_WRITE_EXCL_FLAGS, file.mode)
        try {
          const copied = stable(path.join(w.root, file.from), file.bytes, false, chunk => { need(Date.now() <= deadline, "branch_limit"); let offset = 0; while (offset < chunk.length) offset += writeSync(fd, chunk, offset, chunk.length - offset) })
          need(copied.sha256 === file.sha256 && copied.bytes === file.bytes); safeFchmodSync(fd, file.mode)
        } finally { closeSync(fd) }
        finalizeFileMode(destination, file.mode)
        const copied = stable(destination, file.bytes); need(copied.sha256 === file.sha256 && copied.bytes === file.bytes && hasExpectedFileMode(copied.mode, file.mode))
        need(copied.stamp.split(":").slice(0, 2).join(":") !== states.get(file.from)!.stamp.split(":").slice(0, 2).join(":"))
      }
      ensure(privateRoot); writeFileSync(path.join(child.root, privateRoot, "basis.json"), document, { flag: "wx", mode: 0o600 })
      writeFileSync(path.join(child.inputs, "research-branch.json"), document, { flag: "wx", mode: 0o444 })
      chmodSync(path.join(child.inputs, "research-branch.json"), 0o444)
      assertCurrent(); verifyCopied(child, result.files)
      for (const [directory, expected] of dirs) need(directories(directory) === expected)
      const published = path.join(child.root, privateRoot, "copy.json"); let created = false
      try {
        need(Date.now() <= deadline, "branch_limit"); writeFileSync(published, resultDocument, { flag: "wx", mode: 0o600 }); created = true
        for (const [directory, expected] of dirs) need(directories(directory) === expected)
        assertCurrent(); need(same(readBranchCopy(child, branchId, basisSHA256), result))
        for (const [directory, expected] of dirs) need(directories(directory) === expected)
        return result
      } catch (error) {
        // 仅隔离本次独占创建的回执；恢复目录后也不能把失败操作读成完成。
        if (created) renameSync(published, published + ".failed-" + randomUUID())
        throw error
      }
    }) }
  })
}

function readCopy(child: WorkspacePaths, branchId: string, expectedBasisSHA256: string, activeInputsMayDiffer: boolean): BranchCopyReceipt {
  return guard(() => {
    const identities = workspace(child); need(uuid(branchId) && digest(expectedBasisSHA256), "branch_invalid")
    const prefix = `codex-home/harness-branches/${branchId}`, basisBytes = stable(path.join(child.root, prefix, "basis.json"), META, true)
    need(hasExpectedFileMode(basisBytes.mode, 0o600)); const basis = json(basisBytes.raw!) as BranchBasisData
    need(basis.schema === "killstata_branch_basis" && basis.version === 1 && basisHash(basis) === expectedBasisSHA256 && canonical(basis) + "\n" === basisBytes.raw!.toString("utf8"))
    const valueBytes = stable(path.join(child.root, prefix, "copy.json"), META, true); need(hasExpectedFileMode(valueBytes.mode, 0o600))
    const value = json(valueBytes.raw!) as BranchCopyReceipt, plan = copiedFiles(basis, branchId, basisBytes.raw!.toString("utf8"))
    const expected: BranchCopyReceipt = { schema: "killstata_branch_copy", version: 1, branchId, childWorkspaceId: path.basename(child.root), basisSHA256: expectedBasisSHA256, source: basis.source, files: plan }
    need(same(value, expected) && canonical(expected) + "\n" === valueBytes.raw!.toString("utf8"))
    const activeInputs = new Set(basis.inputs.flatMap(input => ["inputs/" + input.inputName, ...(input.confirmation ? ["inputs/.ks-meta/" + input.inputName + ".read.json"] : [])]))
    verifyCopied(child, activeInputsMayDiffer ? plan.filter(file => !activeInputs.has(file.path)) : plan)
    need(same(workspace(child), identities))
    return expected
  })
}

/** 创建/发布时核验全部副本，不依赖父当前路径，也不解释为child批准。 */
export function readBranchCopy(child: WorkspacePaths, branchId: string, expectedBasisSHA256: string): BranchCopyReceipt {
  return readCopy(child, branchId, expectedBasisSHA256, false)
}
/** 读取固定来源时允许child活动输入/读法演化；私有原件及其余冻结副本仍逐字节核验。 */
export function readBranchOriginCopy(child: WorkspacePaths, branchId: string, expectedBasisSHA256: string): BranchCopyReceipt {
  return readCopy(child, branchId, expectedBasisSHA256, true)
}
