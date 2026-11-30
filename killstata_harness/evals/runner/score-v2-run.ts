// 可信runner的可选v2路径；模型文件不能选择Ref、oracle或授予评分权限。
import { createHash } from "node:crypto"
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import type { WorkspacePaths } from "../../apps/gateway/src/workspaces"
import { readCompletedManagedRun } from "../../apps/gateway/src/managed-run"
import { captureScoreV2Source, type ScoreV2SourceRef } from "./score-v2-source"
import { deriveScoreV2Behavior } from "./score-v2-behavior"

type Config = { path: string; sha256: string; version: string; deliverySelection: "unique"; oracle: { path: string; sha256: string; taskKind: "describe" | "ols_fe" | "arci" } }
type Selection = { manifestSha256: string; caseId: string; role: string; rep: number }
type RunSpec = Selection & { scorerV2?: Config & { oracleBytes: Buffer } }
type Capture = { runSpec: RunSpec; controlDirectory: string; w: WorkspacePaths; threadId: string; turnId: string; events: any[]; deliveries: any[]; completed: boolean; failure: string | null }
const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
function need(ok: unknown, code: string): asserts ok { if (!ok) throw new Error(code) }
function directories(directory: string) {
  need(path.isAbsolute(directory) && path.resolve(directory) === directory, "score_v2_path")
  let cursor = path.parse(directory).root
  for (const segment of directory.slice(cursor.length).split(path.sep).filter(Boolean)) { cursor = path.join(cursor, segment); const stat = lstatSync(cursor); need(stat.isDirectory() && !stat.isSymbolicLink(), "score_v2_path") }
}
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":")
function read(file: string, maximum = 4 * 1024 * 1024) {
  directories(path.dirname(file)); const before = lstatSync(file); need(before.isFile() && !before.isSymbolicLink() && before.size <= maximum, "score_v2_file")
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try { need(stamp(before) === stamp(fstatSync(fd)), "score_v2_changed"); const raw = readFileSync(fd); need(raw.length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)), "score_v2_changed"); return raw } finally { closeSync(fd) }
}
function write(file: string, raw: Buffer | string) { writeFileSync(file, raw, { flag: "wx", mode: 0o600 }) }
function childDirectory(parent: string, name: string) {
  const directory = path.join(parent, name)
  try { mkdirSync(directory, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }
  directories(directory); return directory
}
export function scoreV2RunDirectory(control: string, selected: Selection) {
  directories(control); need(realpathSync(control) === control && /^[a-f0-9]{64}$/.test(selected.manifestSha256) && Number.isSafeInteger(selected.rep) && selected.rep > 0, "score_v2_scope")
  return path.join(control, "score-v2", hash(JSON.stringify([selected.manifestSha256, selected.caseId, selected.role, selected.rep])))
}
export function captureRunScoreV2(a: Capture): { scoreV2SourceRef?: ScoreV2SourceRef | null; scoreV2SourceFailure?: string | null } {
  const config = a.runSpec.scorerV2; if (!config) return {}
  try {
    need(a.completed && !a.failure, "source_run_incomplete")
    const start = a.events.find(e => e.type === "turn.started" && e.threadId === a.threadId && e.turnId === a.turnId)
    const end = a.events.find(e => e.type === "turn.completed" && e.threadId === a.threadId && e.turnId === a.turnId && e.status === "completed" && !e.error)
    need(start && end && Number.isSafeInteger(start.seq) && Number.isSafeInteger(end.seq) && start.seq < end.seq, "source_run_incomplete")
    const events = a.events.filter(e => e.type === "delivery.created" && e.delivery?.threadId === a.threadId), state = a.deliveries.filter(d => d.threadId === a.threadId)
    need(config.deliverySelection === "unique" && events.length === 1 && state.length === 1 && events[0].delivery.id === state[0].id
      && start.seq < events[0].seq && events[0].seq < end.seq, "source_delivery_not_unique")
    need(Buffer.isBuffer(config.oracleBytes) && hash(config.oracleBytes) === config.oracle.sha256, "source_oracle_changed")
    const directory = scoreV2RunDirectory(a.controlDirectory, a.runSpec); childDirectory(a.controlDirectory, "score-v2"); mkdirSync(directory, { mode: 0o700 })
    const delivery = state[0]; need(typeof delivery.id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(delivery.id), "source_delivery_locator")
    const manifest = JSON.parse(read(path.join(a.w.deliveries, delivery.id, "manifest.json")).toString("utf8"))
    let behavior = null
    if (config.oracle.taskKind === "ols_fe" || config.oracle.taskKind === "arci") {
      const receipt = readCompletedManagedRun(a.w, manifest.ledger?.managed?.runId)
      need(receipt && receipt.threadId === a.threadId, "source_private_run")
      behavior = deriveScoreV2Behavior(a.events, { threadId: a.threadId, turnId: receipt.turnId, specId: receipt.specId, runId: receipt.runId })
    }
    const ref = captureScoreV2Source(a.w, { workspaceId: path.basename(a.w.root), threadId: a.threadId, deliveryId: delivery.id, caseId: a.runSpec.caseId,
      role: a.runSpec.role, rep: a.runSpec.rep, experimentManifestSHA256: a.runSpec.manifestSha256, taskKind: config.oracle.taskKind }, path.join(directory, "source"), behavior)
    write(path.join(directory, "oracle.json"), config.oracleBytes); write(path.join(directory, "ref.json"), JSON.stringify(ref) + "\n")
    return { scoreV2SourceRef: ref, scoreV2SourceFailure: null }
  } catch (e) { return { scoreV2SourceRef: null, scoreV2SourceFailure: e instanceof Error && /^(source_|score_v2_)/.test(e.message) ? e.message : (e as NodeJS.ErrnoException).code === "EEXIST" ? "source_exists" : "source_capture_rejected" } }
}

type Exec = (python: string, args: string[], options: { cwd: string; env: Record<string, string>; encoding: "utf8"; timeout: number }) => { status: number | null }
type Score = Selection & { sourceRoot: string; controlDirectory: string; outputDirectory: string; python: string; config?: Config; result: any; runFailure: string | null; verify(): { manifestSha256: string }; exec?: Exec }
export function scoreRunV2(a: Score): any | null {
  if (!a.config) return null
  const config = a.config, row: any = { case: a.caseId, role: a.role, rep: a.rep, manifestSha256: a.manifestSha256, scorerVersion: config.version, sourceHashes: null, sections: null, completeSuccess: false, failure: null }
  try {
    need(!a.runFailure, "score_v2_run_failed"); need(a.result.scoreV2SourceRef && !a.result.scoreV2SourceFailure, "score_v2_source_missing")
    const directory = scoreV2RunDirectory(a.controlDirectory, a), refPath = path.join(directory, "ref.json"), oraclePath = path.join(directory, "oracle.json"), scorePath = path.join(a.outputDirectory, "score-v2.json")
    const ref = JSON.parse(read(refPath).toString("utf8")), selected = ref.selection
    need(ref.directory === path.join(directory, "source") && JSON.stringify(ref) === JSON.stringify(a.result.scoreV2SourceRef)
      && selected.caseId === a.caseId && selected.role === a.role && selected.rep === a.rep && selected.experimentManifestSHA256 === a.manifestSha256 && selected.taskKind === config.oracle.taskKind, "score_v2_ref_scope")
    need(hash(read(oraclePath, 64 * 1024 * 1024)) === config.oracle.sha256, "score_v2_oracle_changed")
    need(a.verify().manifestSha256 === a.manifestSha256, "score_v2_approval_changed")
    need(typeof config.path === "string" && !/[\\:\x00-\x1f]/.test(config.path) && config.path.split("/").every(s => s && s !== "." && s !== ".."), "score_v2_scorer_path")
    const scorer = path.join(a.sourceRoot, config.path); need(hash(read(scorer)) === config.sha256, "score_v2_scorer_changed")
    need(!existsSync(scorePath), "score_v2_output_exists"); directories(a.outputDirectory)
    const executed = (a.exec ?? spawnSync)(a.python, ["-S", "-B", scorer, "--oracle", oraclePath, "--source-ref", refPath, "--out", scorePath],
      { cwd: a.sourceRoot, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PYTHONPATH: path.join(a.sourceRoot, "engine/src"), PYTHONDONTWRITEBYTECODE: "1" }, encoding: "utf8", timeout: 60_000 })
    need(a.verify().manifestSha256 === a.manifestSha256, "score_v2_approval_changed")
    need(hash(read(scorer)) === config.sha256 && hash(read(oraclePath, 64 * 1024 * 1024)) === config.oracle.sha256, "score_v2_changed")
    need(executed.status === 0, "score_v2_scorer_failed")
    const reportBytes = read(scorePath, 64 * 1024 * 1024), report = JSON.parse(reportBytes.toString("utf8"))
    need(report.schema === "killstata_score_v2" && report.version === 1 && report.caseId === a.caseId && report.scorerVersion === config.version && JSON.stringify(report.selection) === JSON.stringify(selected)
      && report.scorerPins?.scorerSHA256 === config.sha256 && report.scorerPins?.oracleSHA256 === config.oracle.sha256 && JSON.stringify(report.sourceHashes?.descriptor) === JSON.stringify(ref.descriptor), "score_v2_report_scope")
    row.sourceHashes = report.sourceHashes; row.sections = report.sections; row.reportSha256 = hash(reportBytes)
    const required = config.oracle.taskKind === "describe" ? ["engineering", "numerical", "delivery"] : ["engineering", "numerical", "necessaryDecisions", "delivery"]
    row.completeSuccess = report.completeSuccess === true && required.every(name => report.sections?.[name]?.required === true && report.sections[name].status === "matched")
  } catch (e) { row.failure = e instanceof Error && /^score_v2_/.test(e.message) ? e.message : "score_v2_rejected" }
  return row
}
