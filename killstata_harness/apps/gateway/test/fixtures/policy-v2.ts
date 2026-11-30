import { expect } from "bun:test"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { paths } from "../../src/config"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../../src/workspaces"
import { captureThreadInstructions } from "../../src/codex-home"
import { bindThreadInstructions } from "../../src/instruction-snapshots"
import { confirmMainSpec, parseMainSpec } from "../../src/ledger"
import { prepareDataChangePreview } from "../../src/data-changes"
import { readCompletedManagedRun, runManagedExecution } from "../../src/managed-run"

export const policyCache = path.join(paths.harnessRoot, ".cache/policy-fixture-migration-20261115")
fs.mkdirSync(policyCache, { recursive: true })
export const policyDirectory = (name: string) => fs.mkdtempSync(path.join(policyCache, name + "-"))
export const hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
export const actualCalls = { python: 0, fit: 0, preview: 0, ledgerSetup: 0, plainReplay: 0 }

// 沿用managed-v2的克隆方式；仅改私有路径定位，不改输入/预览/数学结果bytes。
export function clonePolicyFixture<T extends { w: WorkspacePaths }>(original: T): T {
  const root = path.join(policyDirectory("clone"), path.basename(original.w.root))
  fs.cpSync(original.w.root, root, { recursive: true, preserveTimestamps: true })
  const w = Object.fromEntries(Object.entries(original.w).map(([key, value]) => [key, value.replace(original.w.root, root)])) as WorkspacePaths
  const rebase = (value: any): boolean => {
    let changed = false
    if (value && typeof value === "object") for (const key of Object.keys(value)) {
      if (key === "workspaceRoot" && value[key] === original.w.root) { value[key] = root; changed = true }
      else if (rebase(value[key])) changed = true
    }
    return changed
  }
  const visit = (directory: string) => {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name), stat = fs.lstatSync(file)
      if (stat.isDirectory()) visit(file)
      else if (name.endsWith(".json")) {
        const value = JSON.parse(fs.readFileSync(file, "utf8"))
        if (rebase(value)) { fs.chmodSync(file, 0o600); fs.writeFileSync(file, JSON.stringify(value) + "\n"); fs.chmodSync(file, stat.mode & 0o777) }
      }
    }
  }
  visit(path.join(w.inputs, ".ks-managed")); visit(path.join(w.codexHome, "harness-runs"))
  const copied = JSON.parse(JSON.stringify(original)); rebase(copied); copied.w = w
  if (copied.scope) copied.scope.isCurrent = () => true
  return copied
}

export async function policyExec(command: string[], cwd: string, env: Record<string, string>, timeout: number, kind: "managed" | "ledgerSetup" | "plainReplay" = "managed") {
  expect(command[0]).toBe(paths.python)
  expect(env.PATH).toBe(path.dirname(paths.python) + ":/usr/bin:/bin")
  expect(Object.keys(env).sort()).toEqual(["MPLBACKEND", "PATH", "PYTHONDONTWRITEBYTECODE", "PYTHONHASHSEED", "PYTHONPATH"])
  if (kind === "managed") {
    expect(command.slice(1, 3)).toEqual(["-P", "-m"])
    expect(["killstata_econometrics_engine.managed_preview", "killstata_econometrics_engine.managed_execution"]).toContain(command[3])
    if (command[3] === "killstata_econometrics_engine.managed_preview") actualCalls.preview++
    else actualCalls.fit++
  } else actualCalls[kind]++
  actualCalls.python++
  const runtime = policyDirectory("python")
  for (const name of ["home", "tmp", "mpl", "jit-cache"]) fs.mkdirSync(path.join(runtime, name))
  const childEnv = { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit-cache") }
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = "", timedOut = false
    child.stdout.on("data", b => { stdout += b }); child.stderr.on("data", b => { stderr += b })
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeout)
    child.on("error", error => { clearTimeout(timer); reject(error) })
    child.on("close", exitCode => { clearTimeout(timer); const outcome = { exitCode, stdout, stderr, timedOut }; fs.writeFileSync(path.join(runtime, "actual.json"), JSON.stringify({ command, cwd, env: childEnv, outcome }) + "\n"); resolve(outcome) })
  })
}

async function initializeManagedFixture() {
  const previousData = process.env.KILLSTATA_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = policyDirectory("managed")
  try {
    const w = workspacePaths(createWorkspace("严格交付13controls合成").id), threadId = randomUUID()
    bindThreadInstructions(w, threadId, captureThreadInstructions(w))
    let seed = 7; const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2**32 }
    const controls = Array.from({ length: 13 }, (_, i) => `z${i}`), left = ["id,firm,x,y,freq"], right = ["id," + controls.join(",")]
    for (let i = 0; i < 64; i++) {
      const x = random() * 10, zs = controls.map(() => random() * 5), firm = Math.floor(i / 8), y = 2.5 * x + firm + zs.reduce((a, z, j) => a + z * (j + 1) / 100, 0) + random() / 10
      left.push([i, firm, x, y, 2].join(",")); if (i < 63) right.push([i, ...zs].join(","))
    }
    fs.writeFileSync(path.join(w.inputs, "panel.csv"), left.join("\n") + "\n"); fs.writeFileSync(path.join(w.inputs, "controls.csv"), right.join("\n") + "\n")
    const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], controls, sample: "公开合成64行", fixedEffects: ["firm"], clusterBy: ["firm"], inference: "显式CRV1", identification: "机械核对", execution: {
      reads: [{ name: "a", inputName: "panel.csv" }, { name: "b", inputName: "controls.csv" }], steps: [{ kind: "merge", left: "a", right: "b", output: "m", leftOn: ["id"], rightOn: ["id"], relationship: "one_to_one", how: "left", suffixes: ["", "_right"] }], data: "m", model: { vcov: "CRV1", weights: { column: "freq", type: "fweights" } } } })
    const scope = { threadId, turnId: randomUUID(), mode: "default" as const, modeDeveloperInstructionsSHA256: hash("actual default turn"), isCurrent: () => true }
    const preview = await prepareDataChangePreview(w, spec, scope, policyExec), decision = confirmMainSpec(w, threadId, "approved", spec, preview.binding)
    const completed = await runManagedExecution(w, scope, decision.id, policyExec), fixture = { w, spec, scope, decision, threadId, completed }
    const receipt = readCompletedManagedRun(w, completed.runId)!
    expect(receipt.version).toBe(2); expect(receipt.spec.controls).toHaveLength(13)
    expect(receipt.observations.fit.physical_count).toBe(63); expect(receipt.observations.fit.statistical_nobs).toBe(126)
    const frozen = clonePolicyFixture(fixture), index = path.join(policyDirectory("managed-frozen"), "index.json")
    fs.writeFileSync(index, JSON.stringify(frozen) + "\n", { flag: "wx" })
    console.log(JSON.stringify({ policyManagedFixture: index, actualCalls }))
    return frozen
  } finally { if (previousData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = previousData }
}
export type PolicyManagedFixture = Awaited<ReturnType<typeof initializeManagedFixture>>
const initialize = (): PolicyManagedFixture | Promise<PolicyManagedFixture> => {
  const reuse = process.env.KILLSTATA_POLICY_MANAGED_FIXTURE
  return reuse ? JSON.parse(fs.readFileSync(reuse, "utf8")) : initializeManagedFixture()
}
// 初始化含真实预览与拟合（独立复跑实测约5.7秒），处于Bun默认5秒单测超时的临界：
// 之前在首个测试内初始化，超时会SIGKILL子进程并把run_failed rejection缓存在模块Promise里，
// 同进程后续所有消费者都被同一错误毒化（2026-11-17全量日志final-08-ts-full.log）。
// 改为导入期顶层await完成一次：不占任何单个测试的时限；失败则导入失败、如实报错，不缓存可拒绝状态。
const managed = await initialize()
export async function policyManagedFixture() {
  return clonePolicyFixture(managed)
}
