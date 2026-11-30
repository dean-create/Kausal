// 可信operator入口。审批文件不是签名；模型、请求体和候选不能指定owner或批准状态。
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { BudgetOwner, type BatchGrant, type BudgetSnapshot } from "./budget"
import { endpointId, type AdapterAccounting } from "../../packages/model-adapter/src/accounting"
import type { QuestionCard } from "../../packages/contract/src"
import type { ExperimentProviderId } from "../../apps/gateway/src/gateway-experiment"

export const PLAN_OWNER_ID = "harness-local-web-2026-11-13"
export const PLAN_LIMIT = null
// 只计算路径，不初始化真实owner；跨源码/frozen副本保持同一宿主控制目录。
export const PLAN_CONTROL_DIR = path.join(homedir(), ".killstata-harness/eval-control", PLAN_OWNER_ID)
export type ExperimentPolicy = { sourceRoot: string; controlDirectory: string; ownerId: string; limit: number | null; sourcePaths: string[]; allowedBaseURL: string; provider?: ExperimentProviderId; modelPrefix?: string; now?: () => number }
export type ExperimentPreset = { mainSpecCard: QuestionCard | null; answers: { match: string; answer: string }[]; readSpecs: Record<string, unknown> }
export type ExperimentCase = { id: string; directory: string; reps: number; files: Record<string, string>; preset: ExperimentPreset }
export type ExperimentManifest = { schema: "killstata_experiment_manifest"; version: 1; experimentId: string; batchId: string; provider: ExperimentProviderId; createdAt: number; expiresAt: number; sourcePins: Record<string, string>; scorer: { path: string; sha256: string; version: string }; roles: string[]; model: string; baseURL: string; maxRequests: number; maxInputBytes: number; maxOutputTokens: number; reservationTokens: number; estimatedTokens: number; stopConditions: { unknownUsage: "stop"; provider402: "stop"; scopeViolation: "stop"; caseFailure: "stop" }; cases: ExperimentCase[] }
export type RunSelection = { caseId: string; rep: number; role: string }
export type ApprovedRunSpec = RunSelection & { manifestSha256: string; experimentId: string; caseDirectory: string; caseSpec: any; prompt: string; files: Record<string, Buffer>; preset: ExperimentPreset; scorer: ExperimentManifest["scorer"] }
export type ExperimentStart = { accounting: AdapterAccounting; model: string; baseURL: string; apiKey: string; providerId?: ExperimentProviderId }
export type ApprovedRun = { accounting: AdapterAccounting; providerId: ExperimentProviderId; upstream: { model: string; baseURL: string }; controlDirectory: string; runSpec: ApprovedRunSpec; snapshot(): BudgetSnapshot; close(): void; start<T>(deps: { readKey(): string; start(options: ExperimentStart): T }): T }
export class ExperimentError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = "ExperimentError" } }
const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)
const text = (v: unknown, limit = 2000): v is string => typeof v === "string" && !!v.trim() && v.length <= limit && !/[\x00-\x1f\x7f]/.test(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const hash = (b: string | Buffer) => createHash("sha256").update(b).digest("hex")
function need(ok: unknown, code: string, message: string): asserts ok { if (!ok) throw new ExperimentError(code, message) }
function relative(v: unknown): v is string { return typeof v === "string" && v.length > 0 && v.length <= 300 && !/[\\:\x00-\x1f]/.test(v) && v.split("/").every((p) => p && p !== "." && p !== ".." && p.trim() === p && p !== ".env") }
function inside(root: string, file: string) {
  const rel = path.relative(root, path.resolve(file)); need(relative(rel), "PATH", "Experiment path must remain inside its trusted root")
  let cursor = root; need(lstatSync(root).isDirectory() && !lstatSync(root).isSymbolicLink(), "PATH", "Trusted root must be a regular directory")
  for (const segment of rel.split(path.sep)) { cursor = path.join(cursor, segment); need(!lstatSync(cursor).isSymbolicLink(), "PATH", "Experiment paths cannot follow symbolic links") }
  return cursor
}
function bytes(root: string, file: string, max = 128 * 1024 * 1024) {
  const resolved = inside(root, file), fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { const s = fstatSync(fd); need(s.isFile() && s.size <= max, "FILE", "Experiment file is missing or too large"); const b = readFileSync(fd); need(b.length === s.size, "FILE", "Experiment file changed while reading"); return b } finally { closeSync(fd) }
}
function json(b: Buffer) { try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(b)) } catch { throw new ExperimentError("JSON", "Experiment metadata is not valid JSON") } }
function canonicalURL(value: unknown) {
  need(text(value), "SCOPE", "Approved endpoint is required")
  const u = new URL(value); need(!u.username && !u.password && !u.search && !u.hash && ["https:", "http:"].includes(u.protocol), "SCOPE", "Invalid approved endpoint")
  return u.href.replace(/\/$/, "")
}
export function captureExperimentSourcePins(policy: ExperimentPolicy): Record<string, string> {
  const root = path.resolve(policy.sourceRoot), files: string[] = []
  const walk = (rel: string) => {
    need(relative(rel), "SOURCE", "Invalid source pin path")
    const file = inside(root, path.join(root, rel)), s = lstatSync(file)
    if (s.isDirectory()) for (const entry of readdirSync(file).sort()) {
      if (entry === "__pycache__" || entry.endsWith(".pyc") || entry === ".DS_Store") continue
      need(!["node_modules", ".cache", ".git", ".control"].includes(entry), "SOURCE", "Unexpected generated or control tree inside pinned source")
      walk(`${rel}/${entry}`)
    }
    else { need(s.isFile(), "SOURCE", "Source pins require regular files"); files.push(rel) }
  }
  for (const rel of policy.sourcePaths) walk(rel)
  need(files.length > 0 && new Set(files).size === files.length, "SOURCE", "Source pin set must be nonempty and unique")
  return Object.fromEntries(files.sort().map((rel) => [rel, hash(bytes(root, path.join(root, rel)))]))
}
function preset(v: unknown): v is ExperimentPreset {
  if (!obj(v) || !Array.isArray(v.answers) || v.answers.length > 100 || !obj(v.readSpecs)) return false
  for (const answer of v.answers) { if (!obj(answer) || !text(answer.match, 500) || !text(answer.answer, 10000)) return false; try { new RegExp(answer.match, "s") } catch { return false } }
  if (v.mainSpecCard !== null) {
    const c = v.mainSpecCard, labels = ["被解释变量", "核心解释变量", "控制变量", "样本范围", "固定效应", "推断方式", "识别假设"]
    if (!obj(c) || c.title !== "主规格卡" || !Array.isArray(c.rows) || c.rows.length !== labels.length || !c.rows.every((r: any, i: number) => obj(r) && r.label === labels[i] && text(r.value, 10000))) return false
  }
  return Object.keys(v.readSpecs).every(relative)
}
export function createExperimentFactory(rawPolicy: ExperimentPolicy) {
  need(rawPolicy.limit === null || uint(rawPolicy.limit) && rawPolicy.limit > 0, "SCOPE", "Invalid experiment owner limit")
  const provider = rawPolicy.provider === undefined ? "deepseek" : rawPolicy.provider
  need(provider === "deepseek" || provider === "zhipu", "SCOPE", "Invalid experiment provider")
  need(rawPolicy.modelPrefix === undefined || text(rawPolicy.modelPrefix, 128) && rawPolicy.modelPrefix.trim() === rawPolicy.modelPrefix, "SCOPE", "Invalid experiment model prefix")
  const policy = { ...rawPolicy, provider, sourcePaths: [...rawPolicy.sourcePaths], sourceRoot: path.resolve(rawPolicy.sourceRoot), controlDirectory: path.resolve(rawPolicy.controlDirectory) }
  const now = policy.now ?? Date.now
  function inspect(manifestPath: string, approvalPath: string) {
    const manifestBytes = readFileSync(manifestPath); need(manifestBytes.length <= 256 * 1024, "MANIFEST", "Manifest is too large")
    const m = json(manifestBytes), manifestSha256 = hash(manifestBytes)
    const approval = json(bytes(policy.controlDirectory, inside(policy.controlDirectory, approvalPath), 16384))
    need(path.relative(path.join(policy.controlDirectory, "approvals"), path.resolve(approvalPath)).split(path.sep).every((p) => p && p !== ".." && p !== "."), "APPROVAL", "Approval must be inside the fixed control approvals directory")
    const t = now()
    need(obj(m) && m.schema === "killstata_experiment_manifest" && m.version === 1 && id(m.experimentId) && id(m.batchId) && m.provider === policy.provider && uint(m.createdAt) && uint(m.expiresAt) && m.createdAt <= t && m.expiresAt > t, "MANIFEST", "Invalid or expired experiment manifest")
    need(obj(approval) && approval.schema === "killstata_experiment_approval" && approval.version === 1 && approval.manifestSha256 === manifestSha256 && text(approval.approvalRef, 512) && uint(approval.approvedAt) && uint(approval.expiresAt) && approval.approvedAt >= m.createdAt && approval.approvedAt <= t && approval.expiresAt > t && approval.expiresAt <= m.expiresAt, "APPROVAL", "Approval does not bind this exact manifest or has expired")
    need(obj(m.sourcePins) && JSON.stringify(Object.entries(m.sourcePins).sort()) === JSON.stringify(Object.entries(captureExperimentSourcePins(policy)).sort()), "STALE_SOURCE", "Source pins do not match the approved source")
    need(obj(m.scorer) && relative(m.scorer.path) && sha(m.scorer.sha256) && m.sourcePins[m.scorer.path] === m.scorer.sha256 && text(m.scorer.version), "SCORER", "Scorer version and source pin are required")
    need(Array.isArray(m.roles) && m.roles.length > 0 && m.roles.every(id) && new Set(m.roles).size === m.roles.length && text(m.model) && (policy.modelPrefix === undefined || m.model.startsWith(policy.modelPrefix)) && canonicalURL(m.baseURL) === canonicalURL(policy.allowedBaseURL), "SCOPE", "Unapproved model provider or endpoint scope")
    need([m.maxRequests, m.maxOutputTokens, m.reservationTokens, m.estimatedTokens].every((n) => uint(n) && n > 0) && uint(m.maxInputBytes) && m.maxOutputTokens <= m.reservationTokens && (policy.limit === null || m.estimatedTokens <= policy.limit), "SCOPE", "Invalid request or token reservation limits")
    need(obj(m.stopConditions) && ["unknownUsage", "provider402", "scopeViolation", "caseFailure"].every((key) => m.stopConditions[key] === "stop"), "SCOPE", "Required experiment stop conditions are missing")
    need(Array.isArray(m.cases) && m.cases.length > 0 && new Set(m.cases.map((c: any) => c.id)).size === m.cases.length, "CASE", "Approved cases must be nonempty and unique")
    const cases = new Map<string, { scope: ExperimentCase; files: Record<string, Buffer>; spec: any }>()
    for (const c of m.cases) {
      need(obj(c) && id(c.id) && relative(c.directory) && uint(c.reps) && c.reps > 0 && obj(c.files) && preset(c.preset), "CASE", "Invalid approved case, repetitions or preset answers")
      const files: Record<string, Buffer> = {}
      const present: string[] = []
      const list = (prefix: string) => {
        const directory = inside(policy.sourceRoot, path.join(policy.sourceRoot, c.directory, prefix))
        for (const name of readdirSync(directory).sort()) {
          if (name === "__pycache__" || name.endsWith(".pyc") || name === ".DS_Store") continue
          const rel = prefix ? `${prefix}/${name}` : name, full = inside(policy.sourceRoot, path.join(policy.sourceRoot, c.directory, rel)), stat = lstatSync(full)
          if (stat.isDirectory()) list(rel); else { need(stat.isFile(), "CASE", "Case snapshots require ordinary files"); present.push(rel) }
        }
      }
      list("")
      need(JSON.stringify(present.sort()) === JSON.stringify(Object.keys(c.files).sort()), "CASE", "Every case file, including reference answers, must be pinned")
      for (const [file, expected] of Object.entries(c.files)) { need(relative(file) && sha(expected), "CASE", "Invalid case file pin"); const b = bytes(policy.sourceRoot, path.join(policy.sourceRoot, c.directory, file)); need(hash(b) === expected, "CASE", "Case input bytes changed since approval"); files[file] = b }
      need(files["case.json"] && files["prompt.txt"], "CASE", "Case metadata and prompt pins are required")
      const spec = json(files["case.json"])
      need(obj(spec) && spec.id === c.id && Array.isArray(spec.data) && spec.data.every((f: any) => obj(f) && relative(f.name) && files[f.name]), "CASE", "Every input file must be approved")
      cases.set(c.id, { scope: c as ExperimentCase, files, spec })
    }
    need(m.cases.reduce((n: number, c: any) => n + c.reps, 0) * m.roles.length <= m.maxRequests, "SCOPE", "Approved repetitions exceed the request count")
    const grant: BatchGrant = { batchId: m.batchId, manifestSha256, approvalRef: approval.approvalRef, model: m.model, endpointId: endpointId(m.baseURL), maxRequests: m.maxRequests, maxInputBytes: m.maxInputBytes, maxOutputTokens: m.maxOutputTokens, reservationTokens: m.reservationTokens }
    return { manifest: m as ExperimentManifest, manifestSha256, grant, cases }
  }
  const openOwner = () => BudgetOwner.open(policy.controlDirectory, { expectedOwnerId: policy.ownerId, expectedLimit: policy.limit })
  return {
    sourcePins: () => captureExperimentSourcePins(policy),
    verify(manifestPath: string, approvalPath: string) { const approved = inspect(manifestPath, approvalPath); return { manifest: structuredClone(approved.manifest), manifestSha256: approved.manifestSha256 } },
    prepare(manifestPath: string, approvalPath: string) { const approved = inspect(manifestPath, approvalPath), owner = openOwner(); try { owner.registerBatch(approved.grant); return { manifest: structuredClone(approved.manifest), manifestSha256: approved.manifestSha256 } } finally { owner.close() } },
    openRun(manifestPath: string, approvalPath: string, selection: RunSelection): ApprovedRun {
      const approved = inspect(manifestPath, approvalPath), { manifest, grant } = approved, selected = approved.cases.get(selection.caseId)
      need(selected && uint(selection.rep) && selection.rep >= 1 && selection.rep <= selected.scope.reps && manifest.roles.includes(selection.role), "SCOPE", "Case, repetition or role is outside the approved manifest")
      const owner = openOwner()
      try {
        const registered = owner.snapshot().batches.find((b) => b.batchId === grant.batchId)
        need(registered && Object.keys(grant).every((k) => (registered as any)[k] === (grant as any)[k]), "UNAPPROVED", "Batch grant must be prepared by the trusted parent first")
        const ready = () => { const view = owner.snapshot(); need(!view.blocked && (view.limit === null || view.availableTokens !== null && view.availableTokens >= grant.reservationTokens) && view.batches.find((b) => b.batchId === grant.batchId)!.usedRequests < grant.maxRequests, "HALTED", "Experiment owner is blocked or exhausted") }
        ready()
        const runs = path.join(policy.controlDirectory, "runs")
        try { mkdirSync(runs, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }
        need(lstatSync(runs).isDirectory() && !lstatSync(runs).isSymbolicLink(), "PATH", "Run claims require a private directory")
        const runId = hash(JSON.stringify([approved.manifestSha256, selection.caseId, selection.rep, selection.role]))
        const fd = openSync(path.join(runs, `${runId}.json`), "wx", 0o600)
        try { writeFileSync(fd, JSON.stringify({ schema: "killstata_experiment_run_claim", version: 1, manifestSha256: approved.manifestSha256, experimentId: manifest.experimentId, ...selection }) + "\n"); fsyncSync(fd) } finally { closeSync(fd) }
        let active = false, closed = false
        const revalidate = () => {
          const current = inspect(manifestPath, approvalPath)
          need(current.manifestSha256 === approved.manifestSha256, "APPROVAL", "Approved manifest changed before a new request")
          need(current.grant.approvalRef === grant.approvalRef, "APPROVAL", "Approval reference changed before a new request")
          need(current.cases.has(selection.caseId) && selection.rep <= current.cases.get(selection.caseId)!.scope.reps && current.manifest.roles.includes(selection.role), "SCOPE", "Run scope changed before a new request")
        }
        const accounting: AdapterAccounting = { maxOutputTokens: grant.maxOutputTokens,
          reserve(meta) { need(active && !closed && meta.maxOutputTokens !== null, "SCOPE", "Experiment has not started or lacks a final output cap"); revalidate(); owner.reserve({ requestId: meta.requestId, batchId: grant.batchId, experimentId: `${manifest.experimentId}:${runId.slice(0, 16)}`, role: selection.role, model: meta.model, endpointId: meta.endpointId, inputBytes: meta.inputBytes, maxOutputTokens: meta.maxOutputTokens }) },
          settle(meta, terminal) { const result = owner.settle(meta.requestId, terminal); need(result.outcome !== "unknown", "UNKNOWN_USAGE", "Unknown terminal usage halted the experiment owner") },
        }
        const runSpec: ApprovedRunSpec = { ...selection, manifestSha256: approved.manifestSha256, experimentId: manifest.experimentId, caseDirectory: path.join(policy.sourceRoot, selected.scope.directory), caseSpec: structuredClone(selected.spec), prompt: selected.files["prompt.txt"]!.toString("utf8").trim(), files: selected.files, preset: structuredClone(selected.scope.preset), scorer: structuredClone(manifest.scorer) }
        return { accounting, providerId: manifest.provider, upstream: { model: manifest.model, baseURL: manifest.baseURL }, controlDirectory: policy.controlDirectory, runSpec, snapshot: () => owner.snapshot(), close() { if (!closed) { closed = true; owner.close() } },
          start<T>(deps: { readKey(): string; start(options: ExperimentStart): T }): T {
            need(!active && !closed, "RUN_STARTED", "An approved run can only start once")
            revalidate()
            ready(); const apiKey = deps.readKey(); need(typeof apiKey === "string" && !!apiKey.trim(), "KEY", "Approved experiment has no key")
            active = true; return deps.start({ accounting, model: manifest.model, baseURL: manifest.baseURL, apiKey, ...(manifest.provider === "zhipu" ? { providerId: manifest.provider } : {}) })
          },
        }
      } catch (e) { owner.close(); throw e }
    },
  }
}

export type PlanExperimentTarget = "deepseek" | "scnet-glm"
export function createPlanExperimentFactory(target: PlanExperimentTarget = "deepseek") {
  need(target === "deepseek" || target === "scnet-glm", "SCOPE", "Unknown experiment target")
  return createExperimentFactory({ sourceRoot: path.resolve(import.meta.dir, "../.."), controlDirectory: PLAN_CONTROL_DIR, ownerId: PLAN_OWNER_ID, limit: PLAN_LIMIT, allowedBaseURL: "https://api.deepseek.com/v1",
    ...(target === "scnet-glm" ? { provider: "zhipu", allowedBaseURL: "https://api.scnet.cn/api/llm/v1", modelPrefix: "GLM-" } : {}),
    sourcePaths: ["apps/gateway/src", "apps/gateway/hooks", "packages/codex-client/src", "packages/model-adapter/src", "packages/contract/src", "engine/src", "engine/python", "engine/requirements.lock", "engine/pyproject.toml", "config", "skills", "evals/runner", "evals/score.py", "codex.lock", "package.json", "bun.lock"] })
}

/** 旧探针仅留作历史；批准批次统一走受控runner，不读取旧入口的key。 */
export function rejectLegacyRealEntry(entry: string): void {
  throw new ExperimentError("LEGACY_REAL_DISABLED", `${entry}: legacy real calls are disabled. Use bun --no-env-file evals/runner/run-all.ts --manifest <reviewed manifest> --approval <fixed control approval> --out <results>. This does not approve a real batch.`)
}
