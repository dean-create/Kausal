import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import { ORACLE_POLICIES } from "../src/verification-report"
import { VerificationService } from "../src/verifications"
import type { WorkspacePaths } from "../src/workspaces"

const ROOT = path.resolve(import.meta.dir, "../../..")
const originalEngine = paths.engine
const tempDirs: string[] = []

afterEach(() => {
  paths.engine = originalEngine
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const rawDoc = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n")

function workspaceFixture() {
  mkdirSync(path.join(ROOT, ".cache"), { recursive: true })
  const base = mkdtempSync(path.join(ROOT, ".cache/oracle-verify-"))
  tempDirs.push(base)
  const wid = randomUUID(), tid = randomUUID()
  const wRoot = path.join(base, wid)
  const w: WorkspacePaths = {
    root: wRoot,
    inputs: path.join(wRoot, "inputs"),
    outputs: path.join(wRoot, "outputs"),
    repro: path.join(wRoot, "repro"),
    deliveries: path.join(wRoot, "deliveries"),
    codexHome: path.join(wRoot, "codex-home"),
  }
  for (const dir of Object.values(w)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(path.join(wRoot, "workspace.json"), rawDoc({ id: wid, name: "oracle-test", createdAt: 0 }))
  return { base, wid, tid, w }
}

async function refused(promise: Promise<unknown>, code: string, status: number) {
  try {
    await promise
    throw Error("unexpected success")
  } catch (error: any) {
    expect(error.code).toBe(code)
    expect(error.status).toBe(status)
    expect(error.message).not.toContain("/Users/")
  }
}

test("verifyOracle validates request schema, relative paths, symlinks, result SHA, and missing verification_oracles.py", async () => {
  const { tid, w } = workspaceFixture()
  const dataPath = path.join(w.inputs, "data.csv")
  const resultPath = path.join(w.outputs, "res.json")
  writeFileSync(dataPath, "y,x\n1,2\n3,4\n")
  const resBuf = rawDoc({ schema_version: 2, ok: true })
  writeFileSync(resultPath, resBuf)

  const calls: any[] = []
  const service = new VerificationService(w, async (...args) => {
    calls.push(args)
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false }
  })

  const validReq = {
    method: "free_ols",
    dataPath: "inputs/data.csv",
    resultPath: "outputs/res.json",
    expectedResultSHA256: hash(resBuf),
    spec: { dependent: "y" },
    checks: ["row_permutation"],
  }
  for (const bad of [
    null,
    {},
    { ...validReq, method: "unknown_method" },
    { ...validReq, dataPath: "../outside.csv" },
    { ...validReq, dataPath: "/etc/passwd" },
    { ...validReq, dataPath: "codex-home/secret.csv" },
    { ...validReq, resultPath: "inputs/res.json" },
    { ...validReq, resultPath: "outputs/res.txt" },
    { ...validReq, checks: ["bad_check"] },
    { ...validReq, extra: 1 },
  ]) {
    await refused(service.verifyOracle(tid, bad), "verification_invalid", 400)
  }
  await refused(service.verifyOracle(tid, { ...validReq, expectedResultSHA256: "0".repeat(64) }), "verification_changed", 409)

  // Symlinked data file must be rejected before spawning Python
  const linkData = path.join(w.inputs, "link.csv")
  symlinkSync(dataPath, linkData)
  await refused(service.verifyOracle(tid, { ...validReq, dataPath: "inputs/link.csv" }), "verification_changed", 409)

  // Missing verification_oracles.py in engine inventory returns verification_not_applicable
  const mockEngine = path.join(w.root, "mock-engine")
  for (const [rel, body] of Object.entries({
    "pyproject.toml": "[project]\nname='mock'\n",
    "requirements.lock": "# mock\n",
    "src/killstata_econometrics_engine/__init__.py": "",
    "src/killstata_econometrics_engine/managed_execution.py": "",
    "src/killstata_econometrics_engine/verification_cli.py": "",
    "src/killstata_econometrics_engine/verification_sample.py": "",
  })) {
    const file = path.join(mockEngine, rel)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, body)
  }
  paths.engine = mockEngine
  await refused(service.verifyOracle(tid, validReq), "verification_not_applicable", 422)
  expect(calls).toHaveLength(0)
})

test("verifyOracle executes real verification_cli.py oracle end-to-end, persists separately from harness-verifications, and survives engine removal on read", async () => {
  const { tid, w } = workspaceFixture()
  const rows = ["y,x"]
  for (let i = 0; i < 30; i++) {
    const xVal = Math.floor(i / 2) + 1
    const eVal = i % 2 === 0 ? 0.5 : -0.5
    rows.push(`${(1.5 + 2.0 * xVal + eVal).toFixed(6)},${xVal.toFixed(6)}`)
  }
  const csvBuf = Buffer.from(rows.join("\n") + "\n")
  writeFileSync(path.join(w.inputs, "ols.csv"), csvBuf)

  const n = 30
  const recordV2 = {
    schema_version: 2,
    library: "statsmodels",
    library_version: "0.15.0",
    model_class: "OLS",
    spec: "y ~ x",
    dependent: "y",
    label: null,
    coefficients: {
      names: ["Intercept", "x"],
      estimate: [1.5, 2.0],
      std_error: [0.1988487272439293, 0.021870444131992656],
      t: [7.543422685124548, 91.44761706390533],
      p: [3.234306064267201e-8, 3.178509432417507e-36],
      ci_low: [1.0926768469766406, 1.9552004260457918],
      ci_high: [1.9073231530233594, 2.044799573954207],
    },
    vcov: {
      names: ["Intercept", "x"],
      matrix: [[0.03954081632653059, -0.003826530612244896], [-0.003826530612244896, 0.00047831632653061196]],
      type: "nonrobust",
      detail: null,
    },
    nobs: n,
    df: { resid: 28, model: 1 },
    fixed_effects: [],
    clusters: { variables: [], counts: {}, note: "非聚类标准误" },
    sample: { nobs: n, used_rows: n, mask: null, mask_note: null, index: null },
    r2: 0.996662958843159,
    r2_within: null,
    environment: { python: "3.12.13" },
    identity: { run_id: null, spec_id: null, spec_revision: null, inputs: [], code_sha256: null },
    analysis_sample: { count: n, identity_columns: [], ordered_hash: null, set_hash: null, source_refs: [], derivation_refs: [], alignment: "unknown", reason: "test" },
    inference: { distribution: "t", df: 28, ci_level: 0.95, small_sample: { use_correction: null, adjust_df: null }, library_config: { cov_type: "nonrobust", use_t: true } },
    evidence: { "": { source: "unknown", reason: "test" } },
  }
  const resBuf = rawDoc(recordV2)
  writeFileSync(path.join(w.outputs, "ols.result.json"), resBuf)

  const execReal = async (command: string[], cwd: string, env: Record<string, string>) => {
    const proc = spawnSync(command[0]!, command.slice(1), {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 30_000,
    })
    return { exitCode: proc.status, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "", timedOut: false }
  }

  const service = new VerificationService(w, execReal)
  const record = await service.verifyOracle(tid, {
    method: "free_ols",
    dataPath: "inputs/ols.csv",
    resultPath: "outputs/ols.result.json",
    expectedResultSHA256: hash(resBuf),
    spec: { dependent: "y", explanatory: ["x"] },
    checks: ["row_permutation", "ols_scale"],
  })

  expect(record.method).toBe("free_ols")
  expect(record.oracleId).toBe("builtin-free-ols-v1")
  expect(record.report.executionOutcome).toBe("completed")
  expect(record.report.oracle.sha256).toBe(ORACLE_POLICIES["builtin-free-ols-v1"].sha256)
  expect(record.report.items.filter(i => i.scope === "coefficient").every(i => i.status === "matched")).toBe(true)
  expect(record.report.items.filter(i => i.scope === "inference").every(i => i.status === "matched")).toBe(true)
  expect(record.report.items.filter(i => i.scope === "invariant").every(i => i.status === "matched")).toBe(true)

  // Stored strictly under harness-oracle-verifications/, never polluting harness-verifications/
  const vid = record.report.verificationId
  const oracleDir = path.join(w.codexHome, "harness-oracle-verifications", vid)
  for (const name of ["request.json", "descriptor.json", "report.json", "record.json"]) {
    expect(existsSync(path.join(oracleDir, name))).toBe(true)
    expect(lstatSync(path.join(oracleDir, name)).mode & 0o777).toBe(0o600)
  }
  expect(existsSync(path.join(w.codexHome, "harness-verifications"))).toBe(false)
  expect(service.list(tid, randomUUID())).toEqual([])

  // Read/list work even without current engine path
  paths.engine = path.join(w.root, "missing-engine")
  expect(service.readOracle(tid, vid)).toEqual(record)
  expect(service.listOracles(tid)).toHaveLength(1)
  expect(service.listOracles(tid)[0]!.oracleId).toBe("builtin-free-ols-v1")

  // Foreign threadId must not read
  expect(() => service.readOracle(randomUUID(), vid)).toThrow()

  // Coordinated descriptor + report + record scope tampering must fail cross-file binding against request.json
  const origDescriptor = readFileSync(path.join(oracleDir, "descriptor.json"))
  const origReport = readFileSync(path.join(oracleDir, "report.json"))
  const origRecord = readFileSync(path.join(oracleDir, "record.json"))
  for (const [scopeField, tamperedVal] of [
    ["runId", randomUUID()],
    ["resultSHA256", "0".repeat(64)],
    ["specSHA256", "1".repeat(64)],
  ] as const) {
    const descDoc = JSON.parse(origDescriptor.toString("utf8"))
    const repDoc = JSON.parse(origReport.toString("utf8"))
    const recDoc = JSON.parse(origRecord.toString("utf8"))
    descDoc.scope[scopeField] = tamperedVal
    repDoc[scopeField] = tamperedVal
    if (scopeField === "runId") {
      for (const d of repDoc.diagnostics) {
        d.runId = tamperedVal
        d.modelId = tamperedVal
      }
    }
    const repBuf = rawDoc(repDoc)
    recDoc.report = repDoc
    recDoc.reportSHA256 = hash(repBuf)
    recDoc.bytes = repBuf.length
    writeFileSync(path.join(oracleDir, "descriptor.json"), rawDoc(descDoc))
    writeFileSync(path.join(oracleDir, "report.json"), repBuf)
    writeFileSync(path.join(oracleDir, "record.json"), rawDoc(recDoc))
    expect(() => service.readOracle(tid, vid)).toThrow()
  }
  writeFileSync(path.join(oracleDir, "descriptor.json"), origDescriptor)
  writeFileSync(path.join(oracleDir, "report.json"), origReport)
  writeFileSync(path.join(oracleDir, "record.json"), origRecord)
  expect(service.readOracle(tid, vid)).toEqual(record)

  // Tampering with persisted report.json is rejected on readOracle
  chmodSync(path.join(oracleDir, "report.json"), 0o600)
  writeFileSync(path.join(oracleDir, "report.json"), "{}\n")
  expect(() => service.readOracle(tid, vid)).toThrow()
}, 30_000)

test("Tier 5 硬化：verifyOracle 校验 free_ols spec 与非空数组元素，并在校验/执行失败时清理临时目录", async () => {
  const { tid, w } = workspaceFixture()
  const dataPath = path.join(w.inputs, "data.csv")
  const resultPath = path.join(w.outputs, "res.json")
  writeFileSync(dataPath, "y,x\n1,2\n3,4\n")
  const resBuf = rawDoc({ schema_version: 2, ok: true })
  writeFileSync(resultPath, resBuf)
  const resSha = hash(resBuf)

  const calls: any[] = []
  const service = new VerificationService(w, async (...args) => {
    calls.push(args)
    return { exitCode: 1, stdout: "", stderr: "boom", timedOut: false }
  })

  const badSpecs: Array<{ method: string; spec: Record<string, any> }> = [
    { method: "free_ols", spec: {} },
    { method: "free_ols", spec: { dependent: "   " } },
    { method: "free_ols", spec: { dependent: "y", explanatory: [""] } },
    { method: "free_ols", spec: { dependent: "y", dependentVar: "z" } },
    { method: "free_ols", spec: { dependent: "y", unitVar: "unit_id" } },
    { method: "iv_2sls", spec: { dependentVar: "y", treatmentVar: "x", instrumentVars: [123] } },
    { method: "iv_2sls", spec: { dependentVar: "y", treatmentVar: "x", instrumentVars: ["z"], covariance: "HC1" } },
    { method: "iv_test", spec: { dependentVar: "y", treatmentVar: "x", instrumentVars: ["   "] } },
    { method: "iv_test", spec: { dependentVar: "y", treatmentVar: "x", instrumentVars: ["z"], covariance: 123 } },
    { method: "psm_matching", spec: { dependentVar: "y", treatmentVar: "t", covariates: [""] } },
    { method: "psm_matching", spec: { dependentVar: "y", treatmentVar: "t", covariates: ["x"], unitVar: "unit_id" } },
    { method: "psm_matching", spec: { dependentVar: "y", treatmentVar: "t", covariates: ["x"], analysisUnitVar: 123 } },
    { method: "psm_matching", spec: { dependentVar: "y", treatmentVar: "t", covariates: ["x"], analysisUnitVar: "" } },
    { method: "psm_matching", spec: { dependentVar: "y", treatmentVar: "t", covariates: ["x"], analysisUnitVar: "   " } },
    { method: "psm_matching", spec: { dependentVar: "y", treatmentVar: "t", covariates: ["x"], analysisUnitVar: ["unit_id"] } },
    { method: "psm_matching", spec: { dependentVar: "y", treatmentVar: "t", covariates: ["x"], preTreatmentAggregation: "invalid_mode" } },
    { method: "did2s", spec: { dependentVar: "y", treatmentVar: "d", entityVar: "e", timeVar: "t", relativeTimeVar: "r", clusterVar: " ", referencePeriod: -1 } },
  ]
  for (const item of badSpecs) {
    await refused(
      service.verifyOracle(tid, {
        method: item.method,
        dataPath: "inputs/data.csv",
        resultPath: "outputs/res.json",
        expectedResultSHA256: resSha,
        spec: item.spec,
        checks: [],
      }),
      "verification_invalid",
      400,
    )
  }
  expect(calls).toHaveLength(0)
  expect(readdirSync(w.repro)).toEqual([])
  expect(existsSync(path.join(w.inputs, ".ks-verifications"))).toBe(false)

  // Downstream execution failure also cleans up unpersisted staging dirs
  await refused(
    service.verifyOracle(tid, {
      method: "free_ols",
      dataPath: "inputs/data.csv",
      resultPath: "outputs/res.json",
      expectedResultSHA256: resSha,
      spec: { dependent: "y", explanatory: ["x"] },
      checks: [],
    }),
    "verification_output_invalid",
    503,
  )
  expect(calls).toHaveLength(1)
  expect(readdirSync(w.repro)).toEqual([])
  expect(readdirSync(path.join(w.inputs, ".ks-verifications"))).toEqual([])
  expect(readdirSync(path.join(w.codexHome, "harness-oracle-verifications"))).toEqual([])
})

test("Tier 5 跨语言：psm_matching analysisUnitVar 真实 verification_cli.py 端到端校验（唯一通过、重复拒绝、unitVar 网关拦截）", async () => {
  const { tid, w } = workspaceFixture()
  const buildCsv = (duplicateUnits: boolean) => {
    const lines = ["unit_id,y,t,x1"]
    for (let i = 0; i < 40; i++) {
      const uid = duplicateUnits ? `u${i % 20}` : `u${i}`
      const t = i < 20 ? 0 : 1
      const x1 = ((i * 7) % 19) / 5.0 - 1.5 + 0.25 * t
      const y = 1.0 + 1.8 * t + 0.7 * x1 + ((i % 3) - 1) * 0.1
      lines.push(`${uid},${y.toFixed(6)},${t},${x1.toFixed(6)}`)
    }
    return Buffer.from(lines.join("\n") + "\n")
  }

  const uniqueCsvPath = path.join(w.inputs, "psm_unique.csv")
  const dupCsvPath = path.join(w.inputs, "psm_dup.csv")
  writeFileSync(uniqueCsvPath, buildCsv(false))
  writeFileSync(dupCsvPath, buildCsv(true))

  // Generate genuine observed PSM result from the Python runner on unique units
  const genOutDir = path.join(w.root, "gen-psm-out")
  mkdirSync(genOutDir, { recursive: true })
  const genCode = `
import json, sys
from pathlib import Path
from killstata_econometrics_engine.protocol import handle_request
res = handle_request({
    "protocol_version": 1,
    "request_id": "tier5-psm-gen",
    "operation": "execute",
    "payload": {
        "method_id": "psm_matching",
        "data_path": sys.argv[1],
        "output_dir": sys.argv[2],
        "arguments": {
            "dependentVar": "y",
            "treatmentVar": "t",
            "analysisUnitVar": "unit_id",
            "preTreatmentAggregation": "not_applicable",
            "covariates": ["x1"],
        },
    },
})
assert res["ok"], res
print(Path(res["result"]["payload"]["resultPath"]).read_text(encoding="utf-8"))
`
  const genProc = spawnSync(paths.python, ["-P", "-c", genCode, uniqueCsvPath, genOutDir], {
    env: { ...process.env, PYTHONPATH: path.join(paths.engine, "src"), PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0" },
    encoding: "utf8",
    timeout: 45_000,
  })
  expect(genProc.status, genProc.stderr).toBe(0)
  const resBuf = Buffer.from(genProc.stdout.trim() + "\n")
  const resultPath = path.join(w.outputs, "psm.result.json")
  writeFileSync(resultPath, resBuf)
  const resSha = hash(resBuf)

  let execCount = 0
  const execReal = async (command: string[], cwd: string, env: Record<string, string>) => {
    execCount++
    const proc = spawnSync(command[0]!, command.slice(1), {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 45_000,
    })
    return { exitCode: proc.status, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "", timedOut: false }
  }

  const service = new VerificationService(w, execReal)

  // 1) Positive: unique unit_id with analysisUnitVar completes and matches
  const okRecord = await service.verifyOracle(tid, {
    method: "psm_matching",
    dataPath: "inputs/psm_unique.csv",
    resultPath: "outputs/psm.result.json",
    expectedResultSHA256: resSha,
    spec: {
      dependentVar: "y",
      treatmentVar: "t",
      covariates: ["x1"],
      analysisUnitVar: "unit_id",
      preTreatmentAggregation: "not_applicable",
    },
    checks: ["row_permutation"],
  })
  expect(execCount).toBe(1)
  expect(okRecord.method).toBe("psm_matching")
  expect(okRecord.report.executionOutcome).toBe("completed")
  expect(okRecord.report.items.filter(i => i.scope === "coefficient" || i.scope === "identity").every(i => i.status === "matched")).toBe(true)

  // 2) Negative (Gateway boundary): unitVar rejected 400 verification_invalid without spawning Python
  const callsBeforeUnitVar = execCount
  await refused(
    service.verifyOracle(tid, {
      method: "psm_matching",
      dataPath: "inputs/psm_dup.csv",
      resultPath: "outputs/psm.result.json",
      expectedResultSHA256: resSha,
      spec: {
        dependentVar: "y",
        treatmentVar: "t",
        covariates: ["x1"],
        unitVar: "unit_id",
      },
      checks: [],
    }),
    "verification_invalid",
    400,
  )
  expect(execCount).toBe(callsBeforeUnitVar)

  // 3) Negative (Cross-language duplicate unit rejection): real verification_cli.py rejects duplicate analysisUnitVar
  await refused(
    service.verifyOracle(tid, {
      method: "psm_matching",
      dataPath: "inputs/psm_dup.csv",
      resultPath: "outputs/psm.result.json",
      expectedResultSHA256: resSha,
      spec: {
        dependentVar: "y",
        treatmentVar: "t",
        covariates: ["x1"],
        analysisUnitVar: "unit_id",
      },
      checks: [],
    }),
    "verification_failed",
    503,
  )
  expect(execCount).toBe(callsBeforeUnitVar + 1)
  // Failed verification did not leave stale staging dirs or persist into harness-oracle-verifications
  expect(readdirSync(w.repro)).toEqual([`verification-${okRecord.report.verificationId}`])
  expect(readdirSync(path.join(w.inputs, ".ks-verifications"))).toEqual([okRecord.report.verificationId])
  expect(readdirSync(path.join(w.codexHome, "harness-oracle-verifications"))).toEqual([okRecord.report.verificationId])
}, 90_000)
