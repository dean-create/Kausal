// Wave 1 Track 1C 回归测试：research-state（existsSync/sourceFiles + inferMethodKind）、
// verifications（create finally 清理 + verifyOracle 成功路径清理）与 KAUSAL_DATA_DIR preload 隔离。
import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { captureThreadInstructions } from "../src/codex-home"
import { paths } from "../src/config"
import { prepareDataChangePreview, readDataChangePreview } from "../src/data-changes"
import { decisionReferenceScope } from "../src/decision-reference-scope"
import { captureProductSnapshot } from "../src/execution-snapshot"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { confirmMainSpec, parseMainSpec } from "../src/ledger"
import { runManagedExecution } from "../src/managed-run"
import { buildDynamicHarnessTurnInstructions } from "../src/research-state"
import { ORACLE_POLICIES } from "../src/verification-report"
import { VerificationService } from "../src/verifications"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../src/workspaces"
import { captureEnvSnapshot, restoreEnvSnapshot } from "../../../scripts/test-env-isolation"

const savedEnv = captureEnvSnapshot()
const originalEngine = paths.engine
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
const canon = (v: any): string =>
  Array.isArray(v)
    ? "[" + v.map(canon).join(",") + "]"
    : v !== null && typeof v === "object"
      ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}"
      : JSON.stringify(v)
const framed = (b: Buffer) => {
  const s = Buffer.alloc(8)
  s.writeBigUInt64BE(BigInt(b.length))
  return Buffer.concat([s, b])
}

function makeProductRef(root: string) {
  mkdirSync(root, { recursive: true })
  const base = path.join(root, "base.md")
  const compact = path.join(root, "compact.md")
  const skills = path.join(root, "skills")
  writeFileSync(base, "BASE\n")
  writeFileSync(compact, "COMPACT\n")
  const defs: Record<string, string> = {
    "research-workflow": "---\nname: research-workflow\ndescription: 通用研究流程\n---\n# rw\n",
    "data-check": "---\nname: data-check\ndescription: 数据体检\n---\n# dc\n",
    did: "---\nname: did\ndescription: 双重差分 did 平行趋势\n---\n# did\n",
    iv: "---\nname: iv\ndescription: 工具变量 2sls\n---\n# iv\n",
  }
  for (const [name, content] of Object.entries(defs)) {
    mkdirSync(path.join(skills, name), { recursive: true })
    writeFileSync(path.join(skills, name, "SKILL.md"), content)
  }
  const prod = captureProductSnapshot(path.join(root, "product"), { baseInstructions: base, compactPrompt: compact, skills })
  return { directory: prod.directory, expectedDigest: prod.digest }
}

function makeFakeEngine(root: string): string {
  const engine = path.join(root, "fake-engine")
  const pkg = path.join(engine, "src", "killstata_econometrics_engine")
  mkdirSync(pkg, { recursive: true })
  writeFileSync(path.join(engine, "pyproject.toml"), '[project]\nname = "wave1-fixture"\n')
  writeFileSync(path.join(engine, "requirements.lock"), "")
  for (const name of ["__init__.py", "managed_execution.py", "verification_cli.py", "verification.py", "verification_oracles.py", "verification_sample.py"]) {
    writeFileSync(path.join(pkg, name), `# ${name}\n`)
  }
  return engine
}

async function createMinimalManagedV2Run(w: WorkspacePaths, threadId: string, turnId: string) {
  const fakePython = path.join(w.root, "fake-python")
  writeFileSync(fakePython, "#!/bin/sh\n", { mode: 0o755 })
  process.env.KILLSTATA_PYTHON = fakePython
  writeFileSync(path.join(w.inputs, "panel.csv"), "id,x,y\n1,1,3\n2,2,5\n3,3,7\n4,4,9\n")
  const binding = bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    sample: "4行合成样本",
    inference: "iid",
    identification: "线性回归",
    execution: { reads: [{ name: "a", inputName: "panel.csv" }], steps: [], data: "a", model: { vcov: "iid" } },
  })
  const inputSHA = sha(readFileSync(path.join(w.inputs, "panel.csv")))
  const effRead = { schema: "killstata_effective_read_spec", version: 1, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "single", footerRows: 0, sourcePositionBase: 1, versions: { pandas: "2.2.0", openpyxl: null } }
  const readSha256 = sha(Buffer.concat([Buffer.from("KillStata.read-spec.v1\0"), framed(Buffer.from(canon(effRead)))]))
  const ns = sha(Buffer.concat([Buffer.from("KillStata.read-namespace.v1\0"), Buffer.from(inputSHA, "hex"), Buffer.from(readSha256, "hex")]))
  const mapping = [1, 2, 3, 4].map(i => [`row:v2:${ns}:${i + 1}`])
  const components = [{ column: "__ks_managed_row_a", source_ref: "a", namespace: ns }]
  const rowsBuf = mapping.map(row => Buffer.concat(row.map(v => framed(Buffer.concat([Buffer.from("s"), framed(Buffer.from(v))])))))
  const idObj = { schema: "killstata_lineage_fingerprint", version: 1, components }
  const idFrame = framed(Buffer.from(canon(idObj)))
  const hdr = framed(Buffer.from(canon({ ...idObj, physical_count: 4 })))
  const hRows = (dom: string, items: Buffer[]) => sha(Buffer.concat([Buffer.from(dom + "\0"), hdr, ...items.map(framed)]))
  const lineage = {
    ...idObj,
    physical_count: 4,
    missing_counts: [0],
    ordered_hash: hRows("KillStata.lineage.ordered.v1", rowsBuf),
    set_hash: hRows("KillStata.lineage.set.v1", [...rowsBuf].sort(Buffer.compare)),
    row_ids: rowsBuf.map(r => "lineage:v1:" + sha(Buffer.concat([Buffer.from("KillStata.lineage.row.v1\0"), idFrame, framed(r)]))),
  }
  const colStat = (name: string, index: number) => ({
    index, name, pandasDtype: "Int64", logicalType: "numeric", observed: 4, missing: 0, nonFinite: 0, uniqueNonMissing: 4, constant: false, leadingZeroRetainedCount: 0,
    numeric: { n: 4, arithmetic: "float64", min: 1, q25: 2, median: 2.5, q75: 3, max: 9, mean: 3, std: 1 },
    topValues: [1, 2, 3, 4].map(v => ({ type: "number" as const, value: v, truncated: false, count: 1 })),
  })
  const state = {
    proof: {
      schema: "killstata_frame_proof", version: 1, rows: 4,
      columns: [{ name: "id", dtype: "Int64" }, { name: "x", dtype: "Int64" }, { name: "y", dtype: "Int64" }, { name: "__ks_managed_row_a", dtype: "string" }],
      contentHash: sha(canon({ rows: 4 })), lineage,
    },
    mapping,
    statistics: { scope: "full_frame", rows: 4, columns: [colStat("id", 0), colStat("x", 1), colStat("y", 2)], keys: [], duplicateRows: 0, duplicateExcessRows: 0, units: { status: "unknown", count: null, keys: null } },
  }
  const receipt = {
    source: "panel.csv", sha256: inputSHA, confirmedByUser: false, fromCache: false, rows: 4, cols: 3, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "single", footerRows: 0,
    sourcePositions: [2, 3, 4, 5], versions: effRead.versions, effectiveReadSpec: effRead,
    rowIdentity: { version: 2, column: "__ks_managed_row_a", namespace: ns, readSha256, evidence: "declared" },
  }
  const envVars = Object.fromEntries("PYTHONHASHSEED TZ LANG LC_ALL OMP_NUM_THREADS OPENBLAS_NUM_THREADS MKL_NUM_THREADS NUMEXPR_NUM_THREADS VECLIB_MAXIMUM_THREADS".split(" ").map(k => [k, null]))
  const envObj = { pythonVersion: "3.12.0", pythonImplementation: "CPython", pythonSHA256: sha(readFileSync(fakePython)), platform: { system: "Darwin", release: "24.0", machine: "arm64", byteorder: "little" }, pandasVersion: "2.2.0", numpyVersion: "2.0.0", variables: envVars }
  const envSHA = sha(canon(envObj))
  const previewData = {
    schema: "killstata_data_change_preview", version: 1, status: "ready", algorithmVersion: 1,
    plan: spec.execution, planHash: sha(canon(spec.execution)),
    implementation: { algorithm: "managed_data_preview", algorithmVersion: 1, pandas: "2.2.0", numpy: "2.0.0" },
    reads: [{ name: "a", inputName: "panel.csv", receipt, state }], steps: [], final: state, error: null,
  }
  const scope = { threadId, turnId, mode: "default" as const, modeDeveloperInstructionsSHA256: binding.developerInstructionsSHA256, isCurrent: () => true }
  const ready = await prepareDataChangePreview(w, spec, scope, async (cmd: string[]) => {
    const manifest = JSON.parse(readFileSync(cmd[cmd.indexOf("--manifest") + 1]!, "utf8"))
    const outDir = cmd[cmd.indexOf("--output") + 1]!
    mkdirSync(path.join(outDir, "prefix-cache"), { recursive: true })
    writeFileSync(path.join(outDir, "preview.observed.json"), JSON.stringify({
      schema: "killstata_managed_preview_observations", version: 1,
      workspaceId: manifest.workspaceId, threadId: manifest.threadId, turnId: manifest.turnId, preparedRunId: manifest.preparedRunId, codeSHA256: manifest.codeSHA256, preview: previewData,
    }))
    const reportRaw = Buffer.from(JSON.stringify({ schema: "killstata_prefix_cache_report", version: 2, workspaceId: manifest.workspaceId, threadId: manifest.threadId, runId: manifest.preparedRunId, codeSHA256: manifest.codeSHA256, pythonSHA256: envObj.pythonSHA256, environment: envObj, environmentSHA256: envSHA, entries: [] }))
    writeFileSync(path.join(outDir, "prefix-cache.report.json"), reportRaw)
    return { exitCode: 0, timedOut: false, stdout: JSON.stringify({ preparedRunId: manifest.preparedRunId, prefixCache: { path: "prefix-cache.report.json", sha256: sha(reportRaw), bytes: reportRaw.length } }), stderr: "" }
  })
  const refDigest = decisionReferenceScope(w, readDataChangePreview(w, ready.binding.preparedRunId)!).digest
  const decision = confirmMainSpec(w, threadId, "approved", spec, ready.binding, refDigest)
  const run = await runManagedExecution(w, scope, decision.id, async (cmd: string[]) => {
    const manifest = JSON.parse(readFileSync(cmd[cmd.indexOf("--manifest") + 1]!, "utf8"))
    const outDir = cmd[cmd.indexOf("--output") + 1]!
    mkdirSync(outDir, { recursive: true })
    const inference = { distribution: "t", df: 2, ci_level: 0.95, small_sample: true, library_config: { method: "feols", is_iv: false, vcov_detail: "iid", ssc: spec.execution!.model.ssc } }
    const extracted = {
      library: "pyfixest", library_version: "0.60.0", model_class: "Feols", spec: "ksv0 ~ ksv1", dependent: "ksv0",
      coefficients: { names: ["Intercept", "ksv1"], estimate: [1, 2], std_error: [0, 0], t: [1e9, 1e9], p: [0, 0], ci_low: [1, 2], ci_high: [1, 2] },
      vcov: { names: ["Intercept", "ksv1"], matrix: [[0, 0], [0, 0]], type: "iid", detail: "iid" },
      nobs: 4, df: { t_dist: 2, k: 2 }, fixed_effects: [], r2: 1, r2_within: null, clusters: { variables: [], counts: {}, note: null },
    }
    const fit = {
      schema: "killstata_managed_fit_observations", version: 1, library: "pyfixest", library_version: "0.60.0", entrypoint: "fit_managed_feols",
      input: lineage, expected: lineage, actual: lineage, input_mapping: mapping, used_mapping: mapping,
      expected_positions: [0, 1, 2, 3], used_positions: [0, 1, 2, 3], dropped_positions: [], physical_count: 4, statistical_nobs: 4,
      column_map: [{ original: "y", internal: "ksv0" }, { original: "x", internal: "ksv1" }, { original: "__ks_managed_row_a", internal: "ksv2" }],
      term_map: [{ term: "Intercept", column: null }, { term: "ksv1", column: "x" }], dropped_terms: [], has_intercept: true,
      parameters: { dependent: "y", explanatory: ["x"], controls: [], fixedEffects: [], clusterBy: [], model: spec.execution!.model },
      extracted, inference,
    }
    const resultRec = {
      schema_version: 2, library: "pyfixest", library_version: "0.60.0", model_class: "Feols",
      spec: JSON.stringify({ dependent: "y", explanatory: ["x"], controls: [], fixedEffects: [], clusterBy: [] }),
      dependent: "y", label: null,
      coefficients: { names: ["Intercept", JSON.stringify("x")], estimate: [1, 2], std_error: [0, 0], t: [1e9, 1e9], p: [0, 0], ci_low: [1, 2], ci_high: [1, 2] },
      vcov: { names: ["Intercept", JSON.stringify("x")], matrix: [[0, 0], [0, 0]], type: "iid", detail: "iid" },
      nobs: 4, df: { t_dist: 2, k: 2 }, fixed_effects: [], clusters: { variables: [], counts: {}, note: null },
      sample: { nobs: 4, used_rows: 4, mask: null, mask_note: "full", index: [0, 1, 2, 3] },
      r2: 1, r2_within: null, environment: { python: "3.12.0", numpy: "2.0.0", pandas: "2.2.0", scipy: "1.14.0" },
      identity: { run_id: manifest.runId, spec_id: manifest.specId, spec_revision: 1, inputs: [{ source_ref: "a", content_sha256: inputSHA, read_sha256: readSha256 }], code_sha256: manifest.codeSHA256 },
      analysis_sample: { count: 4, identity_columns: ["__ks_managed_row_a"], source_refs: ["a"], ordered_hash: lineage.ordered_hash, set_hash: lineage.set_hash, derivation_refs: ["run.observed.json"], alignment: "unknown", reason: "synthetic" },
      inference, evidence: { "": { source: "library_extracted", reason: null } },
    }
    const resRaw = Buffer.from(JSON.stringify(resultRec) + "\n")
    const previewRaw = Buffer.from(JSON.stringify(previewData))
    writeFileSync(path.join(outDir, "model.result.json"), resRaw)
    writeFileSync(path.join(outDir, "model.result.csv"), "term,estimate\nIntercept,1\nx,2\n")
    writeFileSync(path.join(outDir, "data.preview.observed.json"), previewRaw)
    writeFileSync(path.join(outDir, "run.observed.json"), JSON.stringify({
      schema: "killstata_managed_execution_observations", version: 2,
      workspaceId: manifest.workspaceId, threadId: manifest.threadId, turnId: manifest.turnId, runId: manifest.runId, specId: manifest.specId, specRevision: 1, codeSHA256: manifest.codeSHA256,
      reads: [{ name: "a", inputName: "panel.csv", receipt }], steps: [], fit,
      result: { path: "model.result.json", sha256: sha(resRaw), bytes: resRaw.length },
      preview: { path: "data.preview.observed.json", sha256: sha(previewRaw), bytes: previewRaw.length },
    }) + "\n")
    const repRaw = Buffer.from(JSON.stringify({ schema: "killstata_prefix_cache_report", version: 2, workspaceId: manifest.workspaceId, threadId: manifest.threadId, runId: manifest.runId, codeSHA256: manifest.codeSHA256, pythonSHA256: envObj.pythonSHA256, environment: envObj, environmentSHA256: envSHA, entries: [] }))
    writeFileSync(path.join(outDir, "prefix-cache.report.json"), repRaw)
    return { exitCode: 0, timedOut: false, stdout: JSON.stringify({ runId: manifest.runId, prefixCache: { path: "prefix-cache.report.json", sha256: sha(repRaw), bytes: repRaw.length } }), stderr: "" }
  })
  return { run }
}

afterEach(() => {
  paths.engine = originalEngine
  restoreEnvSnapshot(savedEnv)
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("research-state.ts 回归：existsSync 与 inferMethodKind", () => {
  test("exploration_cleaning 阶段正确扫描 workdir 数据文件并输出非空 sourceFiles", () => {
    const root = makeTempDir("wave1-rs-src-")
    process.env.KILLSTATA_DATA_DIR = path.join(root, "data")
    const ref = makeProductRef(path.join(root, "prod"))
    const ws = createWorkspace("source-files-test", ref)
    const w = workspacePaths(ws.id)
    const workdir = path.join(w.root, "workdir")
    mkdirSync(workdir, { recursive: true })
    writeFileSync(path.join(workdir, "panel.csv"), "id,y\n1,2\n")
    writeFileSync(path.join(workdir, "survey.dta"), "stub")
    writeFileSync(path.join(workdir, ".hidden.csv"), "skip")
    writeFileSync(path.join(workdir, "notes.txt"), "skip")

    const tid = randomUUID()
    const { instructions, snapshot } = buildDynamicHarnessTurnInstructions(w, tid)
    expect(snapshot.contextStage).toBe("exploration_cleaning")
    expect(instructions).not.toBeNull()
    const m = /WorkspaceFiles:\s*(\{[^\n]+\})/.exec(instructions!)
    expect(m).not.toBeNull()
    const files = JSON.parse(m![1]!) as { inputs: string[]; sourceFiles: string[] }
    expect(files.sourceFiles.sort()).toEqual(["panel.csv", "survey.dta"])
  })

  test("modeling_diagnostics 阶段通过 inferMethodKind 从 MainSpec 推导 methodKind 并路由对应技能", () => {
    const root = makeTempDir("wave1-rs-spec-")
    process.env.KILLSTATA_DATA_DIR = path.join(root, "data")
    const ref = makeProductRef(path.join(root, "prod"))
    const ws = createWorkspace("infer-method-kind", ref)
    const w = workspacePaths(ws.id)
    const tid = randomUUID()
    const spec = parseMainSpec({
      dependent: "y",
      explanatory: ["treat_post"],
      fixedEffects: ["firm", "year"],
      clusterBy: ["firm"],
      sample: "2018-2022",
      inference: "CRV1",
      identification: "双重差分 DID 估计政策冲击",
    })
    confirmMainSpec(w, tid, "确认 DID 主规格", spec)

    const { instructions, snapshot } = buildDynamicHarnessTurnInstructions(w, tid)
    expect(snapshot.contextStage).toBe("modeling_diagnostics")
    expect(snapshot.skills).toContain("did")
    expect(instructions).not.toBeNull()
    const m = /MainSpec:\s*(\{[^\n]+\})/.exec(instructions!)
    expect(m).not.toBeNull()
    const specJson = JSON.parse(m![1]!) as { methodKind: string | null }
    expect(specJson.methodKind).toBe("did")
  })
})

describe("verifications.ts 回归：临时目录清理", () => {
  test("create() 执行失败时 finally 正确清理 repro/verification-<id> 且不残留记录", async () => {
    const root = makeTempDir("wave1-ver-create-")
    process.env.KILLSTATA_DATA_DIR = path.join(root, "data")
    paths.engine = makeFakeEngine(root)
    const ws = createWorkspace("ver-create-cleanup")
    const w = workspacePaths(ws.id)
    const threadId = randomUUID()
    const turnId = randomUUID()
    const { run } = await createMinimalManagedV2Run(w, threadId, turnId)

    let seenJobDir = ""
    const svc = new VerificationService(w, async (_cmd, cwd) => {
      seenJobDir = cwd
      expect(existsSync(cwd)).toBe(true)
      return {
        exitCode: 1,
        timedOut: false,
        stdout: "KILLSTATA_VERIFICATION_READY\n" + JSON.stringify({ error: { code: "VERIFICATION_FAILED" } }) + "\n",
        stderr: "synthetic failure",
      }
    })

    await expect(svc.create(threadId, run.runId, { expectedResultSHA256: run.result.sha256, checks: ["row_permutation"] })).rejects.toMatchObject({ code: "verification_failed" })
    expect(seenJobDir).toContain("verification-")
    expect(existsSync(seenJobDir)).toBe(false)
    expect(readdirSync(w.repro).filter(n => n.startsWith("verification-"))).toEqual([])
  })

  test("verifyOracle() 成功持久化后清理临时 jobRoot 与 inputRoot，且持久化记录完整可读", async () => {
    const root = makeTempDir("wave1-ver-oracle-")
    process.env.KILLSTATA_DATA_DIR = path.join(root, "data")
    paths.engine = makeFakeEngine(root)
    const ws = createWorkspace("ver-oracle-cleanup")
    const w = workspacePaths(ws.id)
    const threadId = randomUUID()

    writeFileSync(path.join(w.inputs, "ols.csv"), "y,x\n3,1\n5,2\n7,3\n")
    const resRaw = Buffer.from(JSON.stringify({ schema_version: 2, dependent: "y", nobs: 3 }) + "\n")
    writeFileSync(path.join(w.outputs, "ols.result.json"), resRaw)

    let observedJobRoot = ""
    let observedInputRoot = ""
    const policy = ORACLE_POLICIES["builtin-free-ols-v1"]
    const svc = new VerificationService(w, async (cmd, cwd) => {
      observedJobRoot = cwd
      const reqFile = cmd[cmd.indexOf("--request") + 1]!
      observedInputRoot = path.dirname(reqFile)
      const reqDoc = JSON.parse(readFileSync(reqFile, "utf8"))
      const oracleCode = reqDoc.verifier.files.find((f: any) => f.path === "src/killstata_econometrics_engine/verification_oracles.py")
      const report = {
        schema: "killstata_verification",
        version: 1,
        verificationId: reqDoc.verificationId,
        workspaceId: reqDoc.workspaceId,
        threadId: reqDoc.threadId,
        runId: reqDoc.runId,
        resultSHA256: reqDoc.source.result.sha256,
        specSHA256: reqDoc.source.spec.sha256,
        sampleProof: { physicalCount: 3, statisticalNobs: 3, orderedHash: "a".repeat(64), setHash: "b".repeat(64), matrixHash: "c".repeat(64) },
        verifier: {
          name: policy.verifierName,
          version: policy.verifierVersion,
          codeSHA256: oracleCode.sha256,
          libraries: { statsmodels: "0.14.0", numpy: "2.0.0", pandas: "2.2.0", scipy: "1.14.0" },
        },
        oracle: { id: policy.id, version: policy.version, sha256: policy.sha256 },
        items: [],
        diagnostics: [],
        executionOutcome: "completed",
      }
      const reportBytes = Buffer.from(JSON.stringify(report) + "\n")
      writeFileSync(path.join(cwd, "report.json"), reportBytes, { flag: "wx", mode: 0o600 })
      const manifest = { schema: "killstata_verification_file", version: 1, path: "report.json", sha256: sha(reportBytes), bytes: reportBytes.length }
      return { exitCode: 0, timedOut: false, stdout: `KILLSTATA_VERIFICATION_READY\n${JSON.stringify(manifest)}\n`, stderr: "" }
    })

    const rec = await svc.verifyOracle(threadId, {
      method: "free_ols",
      dataPath: "inputs/ols.csv",
      resultPath: "outputs/ols.result.json",
      expectedResultSHA256: sha(resRaw),
      spec: { dependent: "y", explanatory: ["x"] },
      checks: [],
    })

    expect(existsSync(observedJobRoot)).toBe(false)
    expect(existsSync(observedInputRoot)).toBe(false)
    expect(readdirSync(w.repro)).toEqual([])
    expect(readdirSync(path.join(w.inputs, ".ks-verifications"))).toEqual([])
    expect(svc.readOracle(threadId, rec.report.verificationId)).toEqual(rec)
    expect(svc.listOracles(threadId).map(s => s.verificationId)).toEqual([rec.report.verificationId])
  })
})

describe("KAUSAL_DATA_DIR 测试隔离护卫", () => {
  test("bunfig.toml preload 在外部注入 KAUSAL_DATA_DIR 时自动剥离且零写入宿主目录", () => {
    const fakeHost = makeTempDir("wave1-fake-host-kausal-")
    const probeTest = path.join(makeTempDir("wave1-preload-probe-"), "probe.test.ts")
    const tmpData = makeTempDir("wave1-isolated-data-")
    const envMod = path.resolve(import.meta.dir, "../src/env.ts")
    writeFileSync(
      probeTest,
      [
        `import { expect, test } from "bun:test"`,
        `import { configuredDataDir } from ${JSON.stringify(envMod)}`,
        `test("preload strips host KAUSAL_DATA_DIR", () => {`,
        `  expect(process.env.KAUSAL_DATA_DIR).toBeUndefined()`,
        `  process.env.KILLSTATA_DATA_DIR = ${JSON.stringify(tmpData)}`,
        `  expect(configuredDataDir()).toBe(${JSON.stringify(tmpData)})`,
        `})`,
      ].join("\n"),
    )
    const r = Bun.spawnSync([process.execPath, "--no-env-file", "test", probeTest], {
      cwd: path.resolve(import.meta.dir, "../../.."),
      env: { ...process.env, KAUSAL_DATA_DIR: fakeHost },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(r.exitCode, r.stderr.toString() + "\n" + r.stdout.toString()).toBe(0)
    expect(readdirSync(fakeHost)).toEqual([])
  })
})
