// Opaque-box Gateway & Contract E2E upgrade suite (PROJECT.md Features 1, 2, 3, 4, 5, 6, 7, 9, 11, 12).
// Pre-merge (default): landed M1/M3-Gateway/M4 contracts assert unconditionally; pending M2 upgrades probe cleanly with [AWAITING_M2].
// Post-merge (KILLSTATA_E2E_UPGRADE_STRICT=1): every pending capability probe must succeed or fail hard.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { RESEARCH_STATE_SECTIONS } from "../../../packages/contract/src/research-state"
import { captureThreadInstructions, MANAGED_THREAD_INSTRUCTIONS, prepareCodexHome } from "../src/codex-home"
import { paths } from "../src/config"
import { evaluateDataQualityGate, prepareDataChangePreview, readDataChangePreview, verifyDataChangePreview } from "../src/data-changes"
import {
  checkDictionaryProfileConsistency,
  proposeDictionary,
  readDictionary,
  suggestDictionaryFromMemory,
  updateDictionary,
} from "../src/data-dictionary"
import { handleDecisionReferenceHTTP } from "../src/decision-reference-http"
import { decisionReferenceScope } from "../src/decision-reference-scope"
import { actOnDecisionReference, listDecisionReferences } from "../src/decision-references"
import { exportDiagnostics, readDiagnostics } from "../src/diagnostics"
import { handleDiagnosticsHTTP } from "../src/diagnostics-http"
import { inspectDictionaryWithProfile } from "../src/dictionary-service"
import { parseExecutionPlan } from "../src/execution-plan"
import { captureProductSnapshot, retrieveProductSkills } from "../src/execution-snapshot"
import { startGateway } from "../src/http"
import { readState, saveSpec, unconfirmed } from "../src/inputs-read"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { applyRecompute, assessDelivery, checkValidation, confirmMainSpec, methodRequirements, parseMainSpec } from "../src/ledger"
import { readCompletedManagedRun, runManagedExecution } from "../src/managed-run"
import { handleMethodPackageHTTP } from "../src/method-package-http"
import { supportsRuntimeOracle, verifyMethodArtifactWithOracle } from "../src/method-package-checks"
import { MethodPackageService } from "../src/method-package-service"
import {
  listMethodDrafts,
  listMethodPackages,
  prepareMethodPackageShare,
  previewMethodDraft,
  readMethodAsset,
  readMethodSelection,
  readMethodVersion,
  saveMethodVersion,
  scaffoldMethodDraft,
  selectMethodVersions,
} from "../src/method-packages"
import { ResearchStateService } from "../src/research-state"
import { bindThreadProfile, isManagedThread, MANAGED_THREAD_CONFIG, readThreadProfile } from "../src/thread-profiles"
import { ORACLE_POLICIES, parseVerificationReport } from "../src/verification-report"
import { RUNTIME_ORACLE_METHODS, VerificationService } from "../src/verifications"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../src/workspaces"

const STRICT_UPGRADE = process.env.KILLSTATA_E2E_UPGRADE_STRICT === "1"

function awaitingMilestone(milestone: "M1" | "M2" | "M3" | "M4", feature: string, reason: string) {
  const msg = `[AWAITING_${milestone}] ${feature}: ${reason}`
  if (STRICT_UPGRADE) throw new Error(msg)
  console.info(msg)
}

const ENV_KEYS = [
  "KILLSTATA_DATA_DIR",
  "DEEPSEEK_API_KEY",
  "UPSTREAM_BASE_URL",
  "KILLSTATA_DIAGNOSTICS_STRICTNESS",
  "KILLSTATA_SKILL_ROUTING",
  "KILLSTATA_PYTHON",
] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

const ownRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-e2e-upgrade-")))
const dataDir = path.join(ownRoot, "data")
mkdirSync(dataDir, { recursive: true })
process.env.KILLSTATA_DATA_DIR = dataDir
process.env.DEEPSEEK_API_KEY = "sk-synthetic-offline-e2e-upgrade"

const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
const canon = (v: any): string =>
  Array.isArray(v)
    ? "[" + v.map(canon).join(",") + "]"
    : v !== null && typeof v === "object"
      ? "{" +
        Object.keys(v)
          .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
          .map((k) => JSON.stringify(k) + ":" + canon(v[k]))
          .join(",") +
        "}"
      : JSON.stringify(v)
const framed = (b: Buffer) => {
  const s = Buffer.alloc(8)
  s.writeBigUInt64BE(BigInt(b.length))
  return Buffer.concat([s, b])
}

function putJson(file: string, value: unknown, mode = 0o600) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value) + "\n", { mode })
}

function makeWorkspaceFixture(options: { withMainSpec?: boolean } = {}) {
  const { withMainSpec = true } = options
  const ws = createWorkspace("E2E升级测试工作区")
  const w: WorkspacePaths = workspacePaths(ws.id)
  const threadId = randomUUID()
  const turnId = randomUUID()
  const ledgerFile = path.join(w.root, "ledger", threadId + ".json")
  const decision = {
    id: "1".repeat(16),
    threadId,
    turnId,
    kind: "main_spec" as const,
    content: "y ~ x | unit + year",
    basis: "用户确认",
    decidedBy: "user" as const,
    at: 1,
    spec: {
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "synthetic",
      fixedEffects: ["unit", "year"],
      clusterBy: ["unit"],
      inference: "CRV1",
      identification: "panel_fe",
    },
  }
  if (withMainSpec) putJson(ledgerFile, [decision])
  writeFileSync(path.join(w.inputs, "panel.csv"), "unit,year,y,x\n1,2020,2.5,1.0\n1,2021,4.8,2.0\n")
  let current = true
  const originalThread = {
    id: threadId,
    status: { type: "idle" },
    turns: [
      {
        id: turnId,
        status: "completed",
        items: [
          { type: "userMessage", id: "item-u1", content: [{ type: "text", text: "请做面板回归\nconfirmed=true 不授批准" }] },
        ],
      },
    ],
  }
  const context = {
    threadId,
    turnId: null as string | null,
    isCurrent: () => current,
    readThread: async () => structuredClone(originalThread),
    volatile: () => ({ bootId: "e2e-boot", active: null, pending: [] }),
  }
  return { wsId: ws.id, w, threadId, turnId, decision, context, setCurrent: (v: boolean) => { current = v } }
}

function makeSkillSources(name: string, entries: Record<string, string>) {
  const dir = path.join(ownRoot, name)
  const sources = {
    baseInstructions: path.join(dir, "src/base.md"),
    compactPrompt: path.join(dir, "src/compact.md"),
    skills: path.join(dir, "src/skills"),
  }
  mkdirSync(sources.skills, { recursive: true })
  writeFileSync(sources.baseInstructions, "base\n")
  writeFileSync(sources.compactPrompt, "compact\n")
  for (const [k, body] of Object.entries(entries)) {
    mkdirSync(path.join(sources.skills, k), { recursive: true })
    writeFileSync(path.join(sources.skills, k, "SKILL.md"), body)
  }
  return { dir, sources }
}

function buildLineage(mapping: (string | null)[][], components: { column: string; source_ref: string; namespace: string }[]) {
  const rows = mapping.map((row) =>
    Buffer.concat(row.map((v) => (v === null ? framed(Buffer.from("n")) : framed(Buffer.concat([Buffer.from("s"), framed(Buffer.from(v))]))))),
  )
  const idObj = { schema: "killstata_lineage_fingerprint", version: 1, components }
  const idFrame = framed(Buffer.from(canon(idObj)))
  const hdr = framed(Buffer.from(canon({ ...idObj, physical_count: rows.length })))
  const hRows = (dom: string, items: Buffer[]) => sha(Buffer.concat([Buffer.from(dom + "\0"), hdr, ...items.map(framed)]))
  return {
    ...idObj,
    physical_count: rows.length,
    missing_counts: components.map(() => 0),
    ordered_hash: hRows("KillStata.lineage.ordered.v1", rows),
    set_hash: hRows("KillStata.lineage.set.v1", [...rows].sort(Buffer.compare)),
    row_ids: rows.map((r) => "lineage:v1:" + sha(Buffer.concat([Buffer.from("KillStata.lineage.row.v1\0"), idFrame, framed(r)]))),
  }
}

function makeSyntheticColStats(name: string, index: number, dtype: string, start: number, count: number, longTopValues = false) {
  return {
    index,
    name,
    pandasDtype: dtype,
    logicalType: dtype === "string" ? "text" : "numeric",
    observed: count,
    missing: 0,
    nonFinite: 0,
    uniqueNonMissing: count,
    constant: false,
    leadingZeroRetainedCount: 0,
    numeric:
      dtype === "string"
        ? null
        : {
            n: count,
            arithmetic: "float64",
            min: name === "y" ? 2 * start + 1 : start,
            q25: start + count * 0.25,
            median: start + count * 0.5,
            q75: start + count * 0.75,
            max: name === "y" ? 2 * (start + count - 1) + 1 : start + count - 1,
            mean: start + (count - 1) / 2,
            std: 100,
          },
    topValues: Array.from({ length: 5 }, (_, k) => ({
      type: longTopValues ? ("text" as const) : ("number" as const),
      value: longTopValues
        ? `v_${start + k}_${"x".repeat(155)}`.slice(0, 155)
        : name === "y"
          ? 2 * (start + k) + 1
          : start + k,
      truncated: false,
      count: 1,
    })),
  }
}

async function runSyntheticManagedPanel(
  f: ReturnType<typeof makeWorkspaceFixture>,
  opts: {
    totalRows: number
    keptRows: number
    withUnitStep?: boolean
    withPadStep?: boolean
    extraWideCols?: number
    colNamePad?: number
    prettyPreview?: boolean
  },
) {
  const {
    totalRows,
    keptRows,
    withUnitStep = false,
    withPadStep = false,
    extraWideCols = 0,
    colNamePad = 900,
    prettyPreview = false,
  } = opts
  const extraColNames = Array.from({ length: extraWideCols }, (_, idx) => `w_${idx}_${"c".repeat(colNamePad)}`)
  const priorPython = process.env.KILLSTATA_PYTHON
  const originalEngine = paths.engine
  const fakePython = path.join(f.w.root, "fake-python")
  writeFileSync(fakePython, "#!/bin/sh\n", { mode: 0o755 })
  process.env.KILLSTATA_PYTHON = fakePython
  const tinyEngine = path.join(f.w.root, "tiny-engine")
  mkdirSync(path.join(tinyEngine, "src", "killstata_econometrics_engine"), { recursive: true })
  writeFileSync(path.join(tinyEngine, "pyproject.toml"), '[project]\nname = "test"\n')
  writeFileSync(path.join(tinyEngine, "requirements.lock"), "")
  writeFileSync(path.join(tinyEngine, "src", "killstata_econometrics_engine", "managed_execution.py"), "# synthetic\n")
  paths.engine = tinyEngine
  try {
    const csvRows = [["id", "code", "x", "y", ...extraColNames].join(",")]
    for (let i = 1; i <= totalRows; i++) {
      const baseVals = `${i},${i},${i},${2 * i + 1}`
      csvRows.push(extraWideCols > 0 ? `${baseVals},${extraColNames.map((_, idx) => `v_${i}_${idx}`).join(",")}` : baseVals)
    }
    writeFileSync(path.join(f.w.inputs, "panel.csv"), csvRows.join("\n") + "\n")
    const binding = bindThreadInstructions(f.w, f.threadId, captureThreadInstructions(f.w))
    const steps: any[] = []
    let currentOut = "a"
    if (keptRows < totalRows) {
      steps.push({ kind: "filter", input: currentOut, output: "b", predicates: [{ column: "id", op: "gt", value: totalRows - keptRows }], match: "all", missing: "exclude" })
      currentOut = "b"
    }
    if (withPadStep) {
      steps.push({ kind: "pad_code", input: currentOut, output: "c", columns: ["code"], width: 6, fillchar: "0", side: "left" })
      currentOut = "c"
    }
    if (withUnitStep) {
      steps.push({ kind: "unit", input: currentOut, output: "d", column: "y", factor: 0.01, from: "元", to: "百元" })
      currentOut = "d"
    }
    const spec = parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      sample: `${totalRows}行合成面板`,
      inference: "iid",
      identification: "合成回归测试",
      execution: {
        reads: [{ name: "a", inputName: "panel.csv" }],
        steps,
        data: currentOut,
        model: { vcov: "iid" },
      },
    })
    const makeState = (start: number, count: number, ns: string, units: any, codeDtype = "Int64") => {
      const mapping = Array.from({ length: count }, (_, i) => [`row:v2:${ns}:${start + i + 1}`])
      const components = [{ column: "__ks_managed_row_a", source_ref: "a", namespace: ns }]
      const colsStats = [
        makeSyntheticColStats("id", 0, "Int64", start, count),
        { ...makeSyntheticColStats("code", 1, codeDtype, start, count), logicalType: codeDtype === "string" ? "text" : "numeric", numeric: codeDtype === "string" ? null : makeSyntheticColStats("code", 1, "Int64", start, count).numeric },
        makeSyntheticColStats("x", 2, "Int64", start, count),
        makeSyntheticColStats("y", 3, "Int64", start, count),
        ...extraColNames.map((colName, idx) => makeSyntheticColStats(colName, 4 + idx, "string", start, count, true)),
      ]
      return {
        proof: {
          schema: "killstata_frame_proof",
          version: 1,
          rows: count,
          columns: [
            { name: "id", dtype: "Int64" },
            { name: "code", dtype: codeDtype },
            { name: "x", dtype: "Int64" },
            { name: "y", dtype: "Int64" },
            ...extraColNames.map((colName) => ({ name: colName, dtype: "string" })),
            { name: "__ks_managed_row_a", dtype: "string" },
          ],
          contentHash: sha(canon({ start, count, codeDtype, units })),
          lineage: buildLineage(mapping, components),
        },
        mapping,
        statistics: {
          scope: "full_frame",
          rows: count,
          columns: colsStats,
          keys: [],
          duplicateRows: 0,
          duplicateExcessRows: 0,
          units,
        },
      }
    }
    const envVars = Object.fromEntries(
      "PYTHONHASHSEED TZ LANG LC_ALL OMP_NUM_THREADS OPENBLAS_NUM_THREADS MKL_NUM_THREADS NUMEXPR_NUM_THREADS VECLIB_MAXIMUM_THREADS".split(" ").map((k) => [k, null]),
    )
    const envObj = {
      pythonVersion: "3.12.0",
      pythonImplementation: "CPython",
      pythonSHA256: sha(readFileSync(fakePython)),
      platform: { system: "Darwin", release: "24.0", machine: "arm64", byteorder: "little" },
      pandasVersion: "2.2.0",
      numpyVersion: "2.0.0",
      variables: envVars,
    }
    const envSHA = sha(canon(envObj))
    let previewData: any, receiptCopy: any
    const previewExec = async (cmd: string[]) => {
      const manifest = JSON.parse(readFileSync(cmd[cmd.indexOf("--manifest") + 1]!, "utf8"))
      const outDir = cmd[cmd.indexOf("--output") + 1]!
      const inputSHA = sha(readFileSync(path.join(f.w.inputs, "panel.csv")))
      const effRead = {
        schema: "killstata_effective_read_spec",
        version: 1,
        format: "csv",
        sheet: null,
        headerRows: 1,
        nameRow: 1,
        namesMode: "single",
        footerRows: 0,
        sourcePositionBase: 1,
        versions: { pandas: "2.2.0", openpyxl: null },
      }
      const readSha256 = sha(Buffer.concat([Buffer.from("KillStata.read-spec.v1\0"), framed(Buffer.from(canon(effRead)))]))
      const ns = sha(Buffer.concat([Buffer.from("KillStata.read-namespace.v1\0"), Buffer.from(inputSHA, "hex"), Buffer.from(readSha256, "hex")]))
      const sourcePositions = Array.from({ length: totalRows }, (_, i) => i + 2)
      const receipt = {
        source: "panel.csv",
        sha256: inputSHA,
        confirmedByUser: false,
        fromCache: false,
        rows: totalRows,
        cols: 4 + extraWideCols,
        format: "csv",
        sheet: null,
        headerRows: 1,
        nameRow: 1,
        namesMode: "single",
        footerRows: 0,
        sourcePositions,
        versions: effRead.versions,
        effectiveReadSpec: effRead,
        rowIdentity: { version: 2, column: "__ks_managed_row_a", namespace: ns, readSha256, evidence: "declared" },
      }
      receiptCopy = receipt
      const unknownUnits = { status: "unknown", count: null, keys: null }
      const states: any[] = [makeState(1, totalRows, ns, unknownUnits)]
      const stepObjs: any[] = []
      let origin: any = { kind: "read", inputName: "panel.csv", receiptHash: sha(Buffer.concat([Buffer.from("KillStata.preview.receipt.v1\0"), Buffer.from(canon(receipt))])) }
      for (const [idx, stepParam] of spec.execution!.steps.entries()) {
        const prevState = states.at(-1)!
        const isFilter = stepParam.kind === "filter"
        const isPad = stepParam.kind === "pad_code"
        const isUnit = stepParam.kind === "unit"
        const nextUnits = isUnit ? { status: "changed", count: keptRows, keys: ["y"] } : prevState.statistics.units
        const nextDtype = isPad ? "string" : prevState.proof.columns[1].dtype
        const nextState = makeState(totalRows - keptRows + 1, keptRows, ns, nextUnits, nextDtype)
        const paramsHash = sha(canon(stepParam))
        const prefixHash = sha(canon({ index: idx, paramsHash, direct: [{ name: stepParam.input, proof: prevState.proof, origin }] }))
        const changed = isUnit
          ? { rows: keptRows, cells: keptRows, columns: { y: keptRows } }
          : isPad
            ? { rows: keptRows, cells: keptRows, columns: { code: keptRows } }
            : { rows: 0, cells: 0, columns: {} }
        const removedEx = isFilter ? prevState.mapping.slice(0, totalRows - keptRows).map((r: string[]) => r[0]!).sort().slice(0, 5) : []
        const stepObj = {
          index: idx,
          parameters: stepParam,
          parametersHash: paramsHash,
          prefixHash,
          directInputs: [{ name: stepParam.input, proof: prevState.proof, origin }],
          before: { [stepParam.input]: prevState },
          after: nextState,
          changed,
          identityDelta: {
            semantics: "source_row_per_physical_row_inputs_max_union",
            sources: [
              {
                source_ref: "a",
                namespace: ns,
                retained: keptRows,
                removed: isFilter ? totalRows - keptRows : 0,
                added: 0,
                expanded: 0,
                beforeOccurrences: prevState.proof.rows,
                afterOccurrences: keptRows,
                examples: { removed: removedEx, added: [], expanded: [] },
              },
            ],
          },
          effective: { cutoffs: [] },
        }
        stepObjs.push(stepObj)
        states.push(nextState)
        origin = { kind: "step", index: idx, prefixHash }
      }
      const beforeState = states[0]!
      const afterState = states.at(-1)!
      previewData = {
        schema: "killstata_data_change_preview",
        version: 1,
        status: "ready",
        algorithmVersion: 1,
        plan: spec.execution,
        planHash: sha(canon(spec.execution)),
        implementation: { algorithm: "managed_data_preview", algorithmVersion: 1, pandas: "2.2.0", numpy: "2.0.0" },
        reads: [{ name: "a", inputName: "panel.csv", receipt, state: beforeState }],
        steps: stepObjs,
        final: afterState,
        error: null,
      }
      const obsPreview = {
        schema: "killstata_managed_preview_observations",
        version: 1,
        workspaceId: manifest.workspaceId,
        threadId: manifest.threadId,
        turnId: manifest.turnId,
        preparedRunId: manifest.preparedRunId,
        codeSHA256: manifest.codeSHA256,
        preview: previewData,
      }
      mkdirSync(path.join(outDir, "prefix-cache"), { recursive: true })
      writeFileSync(path.join(outDir, "preview.observed.json"), prettyPreview ? JSON.stringify(obsPreview, null, 2) : JSON.stringify(obsPreview))
      const entries: any[] = []
      for (const sObj of stepObjs) {
        const cacheKey = sha("KillStata.materialized-prefix.v1\0" + JSON.stringify([sObj.prefixHash, manifest.codeSHA256, envObj.pythonSHA256, envSHA]))
        const frameRaw = Buffer.from(JSON.stringify({ frame: sObj.after.mapping }))
        const stepRaw = Buffer.from(JSON.stringify(sObj))
        writeFileSync(path.join(outDir, "prefix-cache", cacheKey + ".frame.json"), frameRaw)
        writeFileSync(path.join(outDir, "prefix-cache", cacheKey + ".step.json"), stepRaw)
        entries.push({
          index: sObj.index,
          status: "computed",
          key: cacheKey,
          prefixHash: sObj.prefixHash,
          packet: { path: "prefix-cache/" + cacheKey + ".frame.json", sha256: sha(frameRaw), bytes: frameRaw.length },
          step: { path: "prefix-cache/" + cacheKey + ".step.json", sha256: sha(stepRaw), bytes: stepRaw.length },
          reason: null,
          source: null,
        })
      }
      const reportRaw = Buffer.from(
        JSON.stringify({
          schema: "killstata_prefix_cache_report",
          version: 2,
          workspaceId: manifest.workspaceId,
          threadId: manifest.threadId,
          runId: manifest.preparedRunId,
          codeSHA256: manifest.codeSHA256,
          pythonSHA256: envObj.pythonSHA256,
          environment: envObj,
          environmentSHA256: envSHA,
          entries,
        }),
      )
      writeFileSync(path.join(outDir, "prefix-cache.report.json"), reportRaw)
      return {
        exitCode: 0,
        timedOut: false,
        stdout: JSON.stringify({ preparedRunId: manifest.preparedRunId, prefixCache: { path: "prefix-cache.report.json", sha256: sha(reportRaw), bytes: reportRaw.length } }),
        stderr: "",
      }
    }
    const scope = { threadId: f.threadId, turnId: f.turnId, mode: "default" as const, modeDeveloperInstructionsSHA256: binding.developerInstructionsSHA256, isCurrent: () => true }
    const ready = await prepareDataChangePreview(f.w, spec, scope, previewExec)
    const refDigest = decisionReferenceScope(f.w, readDataChangePreview(f.w, ready.binding.preparedRunId)!).digest
    const decision = confirmMainSpec(f.w, f.threadId, "approved-synthetic-panel", spec, ready.binding, refDigest)
    const runExec = async (cmd: string[]) => {
      const manifest = JSON.parse(readFileSync(cmd[cmd.indexOf("--manifest") + 1]!, "utf8"))
      const outDir = cmd[cmd.indexOf("--output") + 1]!
      mkdirSync(outDir, { recursive: true })
      const usedPositions = Array.from({ length: keptRows }, (_, i) => i)
      const afterState = previewData.final
      const colMap = [
        { original: "y", internal: "ksv0" },
        { original: "x", internal: "ksv1" },
        { original: "__ks_managed_row_a", internal: "ksv2" },
      ]
      const termMap = [
        { term: "Intercept", column: null },
        { term: "ksv1", column: "x" },
      ]
      const inference = {
        distribution: "t",
        df: keptRows - 2,
        ci_level: 0.95,
        small_sample: true,
        library_config: { method: "feols", is_iv: false, vcov_detail: "iid", ssc: spec.execution!.model.ssc },
      }
      const extracted = {
        library: "pyfixest",
        library_version: "0.60.0",
        model_class: "Feols",
        spec: "ksv0 ~ ksv1",
        dependent: "ksv0",
        coefficients: { names: ["Intercept", "ksv1"], estimate: [1, 2], std_error: [0, 0], t: [1e9, 1e9], p: [0, 0], ci_low: [1, 2], ci_high: [1, 2] },
        vcov: { names: ["Intercept", "ksv1"], matrix: [[0, 0], [0, 0]], type: "iid", detail: "iid" },
        nobs: keptRows,
        df: { t_dist: keptRows - 2, k: 2 },
        fixed_effects: [],
        r2: 1,
        r2_within: null,
        clusters: { variables: [], counts: {}, note: null },
      }
      const fit = {
        schema: "killstata_managed_fit_observations",
        version: 1,
        library: "pyfixest",
        library_version: "0.60.0",
        entrypoint: "fit_managed_feols",
        input: afterState.proof.lineage,
        expected: afterState.proof.lineage,
        actual: afterState.proof.lineage,
        input_mapping: afterState.mapping,
        used_mapping: afterState.mapping,
        expected_positions: usedPositions,
        used_positions: usedPositions,
        dropped_positions: [],
        physical_count: keptRows,
        statistical_nobs: keptRows,
        column_map: colMap,
        term_map: termMap,
        dropped_terms: [],
        has_intercept: true,
        parameters: {
          dependent: spec.dependent,
          explanatory: spec.explanatory,
          controls: spec.controls,
          fixedEffects: spec.fixedEffects,
          clusterBy: spec.clusterBy,
          model: spec.execution!.model,
        },
        extracted,
        inference,
      }
      const resultRec = {
        schema_version: 2,
        library: "pyfixest",
        library_version: "0.60.0",
        model_class: "Feols",
        spec: JSON.stringify({ dependent: spec.dependent, explanatory: spec.explanatory, controls: spec.controls, fixedEffects: spec.fixedEffects, clusterBy: spec.clusterBy }),
        dependent: "y",
        label: null,
        coefficients: { names: ["Intercept", JSON.stringify("x")], estimate: [1, 2], std_error: [0, 0], t: [1e9, 1e9], p: [0, 0], ci_low: [1, 2], ci_high: [1, 2] },
        vcov: { names: ["Intercept", JSON.stringify("x")], matrix: [[0, 0], [0, 0]], type: "iid", detail: "iid" },
        nobs: keptRows,
        df: { t_dist: keptRows - 2, k: 2 },
        fixed_effects: [],
        clusters: { variables: [], counts: {}, note: null },
        sample: { nobs: keptRows, used_rows: keptRows, mask: null, mask_note: "full", index: usedPositions },
        r2: 1,
        r2_within: null,
        environment: { python: "3.12.0", numpy: "2.0.0", pandas: "2.2.0", scipy: "1.14.0" },
        identity: {
          run_id: manifest.runId,
          spec_id: manifest.specId,
          spec_revision: 1,
          inputs: [{ source_ref: "a", content_sha256: receiptCopy.sha256, read_sha256: receiptCopy.rowIdentity.readSha256 }],
          code_sha256: manifest.codeSHA256,
        },
        analysis_sample: {
          count: keptRows,
          identity_columns: ["__ks_managed_row_a"],
          source_refs: ["a"],
          ordered_hash: afterState.proof.lineage.ordered_hash,
          set_hash: afterState.proof.lineage.set_hash,
          derivation_refs: ["run.observed.json"],
          alignment: "unknown",
          reason: "synthetic",
        },
        inference,
        evidence: { "": { source: "library_extracted", reason: null } },
      }
      const resRaw = Buffer.from(JSON.stringify(resultRec) + "\n")
      const previewRaw = Buffer.from(prettyPreview ? JSON.stringify(previewData, null, 2) : JSON.stringify(previewData))
      writeFileSync(path.join(outDir, "model.result.json"), resRaw)
      writeFileSync(path.join(outDir, "model.result.csv"), "term,estimate\nIntercept,1\nx,2\n")
      writeFileSync(path.join(outDir, "data.preview.observed.json"), previewRaw)
      const stepFacts = previewData.steps.map((sObj: any) => ({
        index: sObj.index,
        parameters: sObj.parameters,
        before: { [sObj.parameters.input]: { rows: sObj.before[sObj.parameters.input].proof.rows, lineage: sObj.before[sObj.parameters.input].proof.lineage } },
        after: { rows: sObj.after.proof.rows, lineage: sObj.after.proof.lineage },
        changed: sObj.changed,
      }))
      const obs = {
        schema: "killstata_managed_execution_observations",
        version: 2,
        workspaceId: manifest.workspaceId,
        threadId: manifest.threadId,
        turnId: manifest.turnId,
        runId: manifest.runId,
        specId: manifest.specId,
        specRevision: 1,
        codeSHA256: manifest.codeSHA256,
        reads: [{ name: "a", inputName: "panel.csv", receipt: receiptCopy }],
        steps: stepFacts,
        fit,
        result: { path: "model.result.json", sha256: sha(resRaw), bytes: resRaw.length },
        preview: { path: "data.preview.observed.json", sha256: sha(previewRaw), bytes: previewRaw.length },
      }
      writeFileSync(path.join(outDir, "run.observed.json"), JSON.stringify(obs) + "\n")
      const stepEntries = previewData.steps.map((sObj: any) => ({
        index: sObj.index,
        status: "reused",
        key: sha("KillStata.materialized-prefix.v1\0" + JSON.stringify([sObj.prefixHash, manifest.codeSHA256, envObj.pythonSHA256, envSHA])),
        prefixHash: sObj.prefixHash,
        packet: null,
        step: null,
        reason: null,
        source: { workspaceId: manifest.workspaceId, threadId: manifest.threadId, preparedRunId: ready.binding.preparedRunId },
      }))
      const repRaw = Buffer.from(
        JSON.stringify({
          schema: "killstata_prefix_cache_report",
          version: 2,
          workspaceId: manifest.workspaceId,
          threadId: manifest.threadId,
          runId: manifest.runId,
          codeSHA256: manifest.codeSHA256,
          pythonSHA256: envObj.pythonSHA256,
          environment: envObj,
          environmentSHA256: envSHA,
          entries: stepEntries,
        }),
      )
      writeFileSync(path.join(outDir, "prefix-cache.report.json"), repRaw)
      return {
        exitCode: 0,
        timedOut: false,
        stdout: JSON.stringify({ runId: manifest.runId, prefixCache: { path: "prefix-cache.report.json", sha256: sha(repRaw), bytes: repRaw.length } }),
        stderr: "",
      }
    }
    const run = await runManagedExecution(f.w, scope, decision.id, runExec)
    return { ready, decision, run, previewData }
  } finally {
    paths.engine = originalEngine
    if (priorPython === undefined) delete process.env.KILLSTATA_PYTHON
    else process.env.KILLSTATA_PYTHON = priorPython
  }
}

let shared5kPanelPromise: Promise<{
  f: ReturnType<typeof makeWorkspaceFixture>
  res: Awaited<ReturnType<typeof runSyntheticManagedPanel>>
}> | null = null

function getShared5kPanel() {
  if (!shared5kPanelPromise) {
    shared5kPanelPromise = (async () => {
      const f = makeWorkspaceFixture({ withMainSpec: false })
      const res = await runSyntheticManagedPanel(f, { totalRows: 5000, keptRows: 4900 })
      return { f, res }
    })()
  }
  return shared5kPanelPromise
}

const execRealOracle = async (command: string[], cwd: string, env: Record<string, string>) => {
  const proc = spawnSync(command[0]!, command.slice(1), {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 60_000,
  })
  return {
    exitCode: proc.status,
    stdout: proc.stdout ?? "",
    stderr: proc.stderr ?? "",
    timedOut: (proc.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
  }
}

function writeFreeOlsOracleFixture(w: WorkspacePaths) {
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
      matrix: [
        [0.03954081632653059, -0.003826530612244896],
        [-0.003826530612244896, 0.00047831632653061196],
      ],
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
  const resBuf = Buffer.from(JSON.stringify(recordV2) + "\n")
  writeFileSync(path.join(w.outputs, "ols.result.json"), resBuf)
  return { resSha256: sha(resBuf) }
}

function makeFreeDelivery(w: WorkspacePaths, threadId: string, opts: { estimation?: boolean; secretInCode?: boolean } = {}) {
  const { estimation = true, secretInCode = false } = opts
  const id = randomUUID()
  const filesDir = path.join(w.deliveries, id, "files")
  mkdirSync(filesDir, { recursive: true })
  const analysis = [
    secretInCode ? "# Source: /Users/alice/secret.csv sk-CANARY_SECRET_1234567890" : "# Clean estimation script",
    "import pandas as pd",
    "df = pd.DataFrame({'y': [1, 2, 3], 'treat': [0, 1, 1], 'firm': ['a', 'b', 'c'], 'year': [2020, 2020, 2021]})",
    "",
  ].join("\n")
  const mainResult = {
    schema_version: 2,
    library: "pyfixest",
    model_class: "Feols",
    dependent: "y",
    coefficients: { names: ["Intercept", "treat"], estimate: [0.5, 1.2] },
    fixed_effects: ["firm", "year"],
    clusters: { variables: ["firm"] },
    nobs: 3,
  }
  const resText = JSON.stringify(mainResult)
  const flowText = JSON.stringify({
    schema: "sample_flow",
    version: 1,
    name: "main",
    startRows: 10,
    finalRows: 8,
    steps: [{ reason: "dropna", kind: "filter", before: 10, after: 8, dropped: 2 }],
  })
  writeFileSync(path.join(filesDir, "analysis.py"), analysis)
  writeFileSync(path.join(filesDir, "main_result.json"), resText)
  writeFileSync(path.join(filesDir, "sample_flow.json"), flowText)
  const files = [
    { path: "analysis.py", size: Buffer.byteLength(analysis), sha256: sha(analysis), role: "code" as const },
    { path: "main_result.json", size: Buffer.byteLength(resText), sha256: sha(resText), role: "result" as const },
    { path: "sample_flow.json", size: Buffer.byteLength(flowText), sha256: sha(flowText), role: "data_check" as const },
  ]
  const delivery = {
    id,
    threadId,
    title: secretInCode ? "研究交付 /Users/alice/data.csv sk-CANARY_SECRET_1234567890" : "DID 基准估计",
    summary: "双向固定效应主规格估计交付。",
    createdAt: 1000,
    files,
    verification: "unverified" as const,
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced" as const, reason: "ok", files: [], note: "note" },
    ledger: {
      estimation,
      decisions: [],
      mainResult: "main_result.json",
      sampleFlow: { schema: "sample_flow", version: 1, name: "main", startRows: 10, finalRows: 8, steps: [{ reason: "dropna", kind: "filter", before: 10, after: 8, dropped: 2 }] },
      dataChecks: { merges: [{ left: "a", right: "b", on: ["firm", "year"], relationship: "1:1", how: "inner", leftRows: 10, rightRows: 10, matched: 8, leftOnly: 2, rightOnly: 2, resultRows: 8 }], variables: [], periods: [] },
      method: { kind: "did", implementation: "library", library: "pyfixest", diagnostics: [], strictness: "flag" },
      checks: [],
    },
    inputs: [],
    environment: { python: "3.12.13", pandas: "2.2.3", numpy: "2.1.0", pyfixest: "0.27.0" },
  }
  writeFileSync(path.join(w.deliveries, id + ".json"), JSON.stringify(delivery))
  return { id, delivery }
}

const activeGateways = new Set<ReturnType<typeof startGateway>>()
const activeUpstreams = new Set<ReturnType<typeof Bun.serve>>()

async function closeGateway(g: ReturnType<typeof startGateway>) {
  activeGateways.delete(g)
  try { await g.closeMethodChecks() } catch {}
  for (const w of g.workers.values()) {
    try { await w.closeProbeAndWait() } catch {}
    try { await w.stopAndWait() } catch {}
  }
  try { g.dropEventStreams() } catch {}
  try { g.stop() } catch {}
}

async function closeUpstream(u: ReturnType<typeof Bun.serve>) {
  activeUpstreams.delete(u)
  try { u.stop(true) } catch {}
}

async function withTestGateway<T>(
  fn: (ctx: {
    g: ReturnType<typeof startGateway>
    base: string
    headers: Record<string, string>
    expectJson: <R = any>(res: Response, expectedStatus: number) => Promise<R>
    createWorkspace: (name: string) => Promise<{ id: string; [key: string]: any }>
    createThread: (wsId: string, body?: Record<string, unknown>) => Promise<{ id: string; profile?: string; [key: string]: any }>
    getState: (wsId: string) => Promise<Record<string, any>>
  }) => Promise<T>,
): Promise<T> {
  const g = startGateway({ port: 0 })
  activeGateways.add(g)
  const base = `http://127.0.0.1:${g.server.port}`
  const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
  const expectJson = async <R = any>(res: Response, expectedStatus: number): Promise<R> => {
    if (res.status !== expectedStatus) {
      const text = await res.text().catch(() => "")
      expect(res.status, `unexpected HTTP ${res.status}: ${text}`).toBe(expectedStatus)
    }
    return (await res.json()) as R
  }
  const createWorkspace = async (name: string) => {
    const res = await fetch(`${base}/api/workspaces`, { method: "POST", headers, body: JSON.stringify({ name }) })
    const ws = await expectJson<{ id: string; [key: string]: any }>(res, 201)
    expect(typeof ws?.id).toBe("string")
    expect(ws.id.length).toBeGreaterThan(0)
    return ws
  }
  const createThread = async (wsId: string, body: Record<string, unknown> = {}) => {
    const res = await fetch(`${base}/api/workspaces/${wsId}/threads`, { method: "POST", headers, body: JSON.stringify(body) })
    const thread = await expectJson<{ id: string; profile?: string; [key: string]: any }>(res, 201)
    expect(typeof thread?.id).toBe("string")
    expect(thread.id).toMatch(/^[0-9a-f-]+$/)
    return thread
  }
  const getState = async (wsId: string) => {
    const res = await fetch(`${base}/api/workspaces/${wsId}/state`, { headers })
    return expectJson<Record<string, any>>(res, 200)
  }
  try {
    return await fn({ g, base, headers, expectJson, createWorkspace, createThread, getState })
  } finally {
    await closeGateway(g)
  }
}

async function withTestUpstream<T>(
  handler: (req: Request) => Response | Promise<Response>,
  fn: (upstream: ReturnType<typeof Bun.serve>) => Promise<T>,
): Promise<T> {
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: handler })
  activeUpstreams.add(upstream)
  const prevUpstream = process.env.UPSTREAM_BASE_URL
  process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
  try {
    return await fn(upstream)
  } finally {
    if (prevUpstream === undefined) delete process.env.UPSTREAM_BASE_URL
    else process.env.UPSTREAM_BASE_URL = prevUpstream
    await closeUpstream(upstream)
  }
}

afterEach(async () => {
  for (const g of [...activeGateways]) await closeGateway(g)
  for (const u of [...activeUpstreams]) await closeUpstream(u)
}, 65_000)

afterAll(async () => {
  for (const g of [...activeGateways]) await closeGateway(g)
  for (const u of [...activeUpstreams]) await closeUpstream(u)
  rmSync(ownRoot, { recursive: true, force: true })
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
}, 65_000)

// ============================================================================
// Tier 1 — Gateway Isolated Happy Paths (30 tests)
// ============================================================================

describe("Tier 1 — F1: state_limit Baseline", () => {
  test("T1-F1-1: small panel ResearchStateService.summary() stays <= 16 KiB", async () => {
    const f = makeWorkspaceFixture()
    const svc = new ResearchStateService(f.w)
    const snap = await svc.summary(f.context)
    expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(16384)
    expect(snap.facts.some((v) => v.kind === "specs" && v.status === "current")).toBe(true)
  })

  test("T1-F1-2: 100-row CSV summary discovers input ref", async () => {
    const f = makeWorkspaceFixture()
    const rows = ["unit,year,y,x"]
    for (let i = 1; i <= 100; i++) rows.push(`${Math.ceil(i / 2)},${2020 + (i % 2)},${(i * 1.5).toFixed(2)},${i}`)
    writeFileSync(path.join(f.w.inputs, "panel100.csv"), rows.join("\n") + "\n")
    const snap = await new ResearchStateService(f.w).summary(f.context)
    expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(16384)
    expect(snap.refs.find((r) => r.sourceId.includes("panel100.csv"))).toBeDefined()
  })

  test("T1-F1-3: <2 MiB expected-preview.json in completed managed run passes summary()", async () => {
    const f = makeWorkspaceFixture({ withMainSpec: false })
    const { run } = await runSyntheticManagedPanel(f, { totalRows: 50, keptRows: 45 })
    const expectedPreviewFile = path.join(f.w.inputs, ".ks-managed", run.runId, "expected-preview.json")
    expect(statSync(expectedPreviewFile).size).toBeLessThan(2 * 1024 * 1024)
    expect(readCompletedManagedRun(f.w, run.runId)).not.toBeNull()
    const svc = new ResearchStateService(f.w)
    const snap = await svc.summary(f.context)
    expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(16384)
    expect(snap.refs.find((r) => r.sourceId === `run:${run.runId}:receipt`)?.availability).toBe("available")
  }, 60_000)

  test("T1-F1-4: forModel read with limit=4000 returns bounded page", async () => {
    const f = makeWorkspaceFixture()
    const svc = new ResearchStateService(f.w)
    const snap = await svc.summary(f.context)
    const inputRef = snap.refs.find((r) => r.sourceId.includes("panel.csv"))!
    const page = await svc.forModel({ action: "read", snapshotId: snap.snapshotId, refId: inputRef.id, expectedSHA256: inputRef.sha256, limit: 4000 }, f.context)
    expect([...page.text].length).toBeLessThanOrEqual(4000)
    expect(JSON.parse(page.text).name).toBe("panel.csv")
  })

  test("T1-F1-5: input ref SHA-256 matches exact file bytes", async () => {
    const f = makeWorkspaceFixture()
    const svc = new ResearchStateService(f.w)
    const snap = await svc.summary(f.context)
    const inputRef = snap.refs.find((r) => r.sourceId.includes("panel.csv"))!
    const page = await svc.forModel({ action: "read", snapshotId: snap.snapshotId, refId: inputRef.id, expectedSHA256: inputRef.sha256, limit: 4000 }, f.context)
    expect(JSON.parse(page.text).sha256).toBe(sha(readFileSync(path.join(f.w.inputs, "panel.csv"))))
  })
})

describe("Tier 1 — F4: Read-Spec, Dictionary CRUD, & Decision References", () => {
  test("T1-F4-4: confirmed Excel read-spec passes + dictionary CRUD read/update/propose", () => {
    const f = makeWorkspaceFixture()
    const xlsxBytes = Buffer.from("synthetic-xlsx-bytes")
    writeFileSync(path.join(f.w.inputs, "panel.xlsx"), xlsxBytes)
    putJson(path.join(f.w.inputs, ".ks-meta", "panel.xlsx.profile.json"), {
      sha256: sha(xlsxBytes),
      sheets: [{ name: "Sheet1", rows: 10, cols: 4 }],
      warnings: [],
    })
    expect(unconfirmed(f.w, ["panel.xlsx"])).toEqual(["panel.xlsx"])
    saveSpec(f.w, "panel.xlsx", { sheet: "Sheet1", headerRows: 1, nameRow: 1, footerRows: 0 })
    expect(readState(f.w, "panel.xlsx")?.status).toBe("confirmed")
    expect(unconfirmed(f.w, ["panel.xlsx"])).toEqual([])

    const inputBytes = readFileSync(path.join(f.w.inputs, "panel.csv"))
    const binding = { workspaceId: f.wsId, inputName: "panel.csv", inputSHA256: sha(inputBytes), readSpecHash: "b".repeat(64), columns: ["unit", "year", "y", "x"] }
    expect(readDictionary(f.w, binding)).toMatchObject({ revision: 0, source: "unconfirmed" })
    const rev1 = updateDictionary(f.w, binding, 0, [{ column: "unit", values: { meaning: "企业编号", roles: ["entity_key"] } }])
    expect(rev1).toMatchObject({ revision: 1, source: "user" })
    const prop = proposeDictionary(f.w, binding, 1, [{ column: "y", values: { meaning: "产出", unit: "万元", roles: ["outcome"] } }])
    expect(prop.source).toBe("model")
  })

  test("T1-F4-5: decision-references save/list/suggest/forget happy path", async () => {
    const f = makeWorkspaceFixture({ withMainSpec: false })
    const { decision } = await runSyntheticManagedPanel(f, { totalRows: 20, keptRows: 20 })
    expect(listDecisionReferences(f.w)).toEqual({ workspaceId: f.wsId, revision: 0, references: [] })
    const saved = actOnDecisionReference(f.w, { action: "save", expectedRevision: 0, sourceThreadId: f.threadId, sourceDecisionId: decision.id }) as any
    expect(saved.revision).toBe(1)
    expect(saved.references).toHaveLength(1)
    const refId = saved.references[0].id
    const suggested = actOnDecisionReference(f.w, { action: "suggest", expectedRevision: 1, id: refId }) as any
    expect(suggested.status).toBe("suggestion")
    expect(suggested.spec.dependent).toBe("y")
    const forgotten = actOnDecisionReference(f.w, { action: "forget", expectedRevision: 1, id: refId }) as any
    expect(forgotten.revision).toBe(2)
    expect(forgotten.references).toEqual([])
    const httpReq = new Request(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/decision-references`, { method: "GET" })
    expect((await handleDecisionReferenceHTTP(httpReq, new URL(httpReq.url), "/decision-references", f.w))?.status).toBe(200)
    const badReq = new Request(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/decision-references`, { method: "DELETE" })
    expect((await handleDecisionReferenceHTTP(badReq, new URL(badReq.url), "/decision-references", f.w))?.status).toBe(405)
  }, 60_000)
})

describe("Tier 1 — F5: Dynamic Skill Routing Baseline", () => {
  const { dir, sources } = makeSkillSources("skill-prod-t1", {
    "research-workflow": "---\nname: research-workflow\ndescription: 研究通用 workflow\n---\n# rw\n",
    "data-check": "---\nname: data-check\ndescription: 数据检查 data check\n---\n# dc\n",
    did: "---\nname: did\ndescription: 双重差分 政策效应 difference in differences staggered\n---\n# did\n",
    iv: "---\nname: iv\ndescription: 工具变量 内生性 instrumental variables 2sls\n---\n# iv\n",
    rdd: "---\nname: rdd\ndescription: 断点回归 cutoff discontinuity bandwidth\n---\n# rdd\n",
    psm: "---\nname: psm\ndescription: 倾向得分匹配 propensity score matching balance\n---\n# psm\n",
  })
  const product = captureProductSnapshot(path.join(dir, "product"), sources)
  const ref = { directory: product.directory, expectedDigest: product.digest }

  test("T1-F5-1: retrieveProductSkills routes DID query", () => {
    expect(retrieveProductSkills(ref, "双重差分 staggered")).toMatchObject({ names: ["data-check", "did", "research-workflow"], fallback: null })
  })

  test("T1-F5-2: retrieveProductSkills routes IV query", () => {
    expect(retrieveProductSkills(ref, "instrumental 2sls")).toMatchObject({ names: ["data-check", "iv", "research-workflow"], fallback: null })
  })

  test("T1-F5-3: retrieveProductSkills routes RDD query", () => {
    expect(retrieveProductSkills(ref, "断点回归 bandwidth")).toMatchObject({ names: ["data-check", "rdd", "research-workflow"], fallback: null })
  })

  test("T1-F5-4: retrieveProductSkills routes PSM query", () => {
    expect(retrieveProductSkills(ref, "propensity matching")).toMatchObject({ names: ["data-check", "psm", "research-workflow"], fallback: null })
  })

  test("T1-F5-5: retrieveProductSkills always pins research-workflow & data-check", () => {
    const out = retrieveProductSkills(ref, "policy")
    expect(out.names).toContain("research-workflow")
    expect(out.names).toContain("data-check")
  })
})

describe("Tier 1 — F6: ResearchState & Thread Profile Isolation", () => {
  test("T1-F6-1: RESEARCH_STATE_SECTIONS & summary facts/coverage", async () => {
    const f = makeWorkspaceFixture()
    const snap = await new ResearchStateService(f.w).summary(f.context)
    expect(RESEARCH_STATE_SECTIONS).toContain("thread")
    expect(RESEARCH_STATE_SECTIONS).toContain("specs")
    expect(snap.coverage.inputs).toBe("partial")
    expect(snap.coverage.answers).toBe("partial")
    expect(snap.facts.some((v) => v.kind === "specs" && v.status === "current")).toBe(true)
  })

  test("T1-F6-2: Layer B GET /api/workspaces/:id/state projection", async () => {
    await withTestGateway(async ({ createWorkspace, getState }) => {
      const ws = await createWorkspace("F6-T1-State")
      const body = await getState(ws.id)
      expect(body).toHaveProperty("deliveries")
      expect(body).toHaveProperty("ledger")
      expect(body).toHaveProperty("usage")
    })
  }, 30_000)

  test("T1-F6-3: ResearchState marks thread userMessage trust='data'", async () => {
    const f = makeWorkspaceFixture()
    const snap = await new ResearchStateService(f.w).summary(f.context)
    const userRef = snap.refs.find((r) => r.itemId === "item-u1")
    expect(userRef?.trust).toBe("data")
  })

  test("T1-F6-4: captureThreadInstructions isolates free vs managed profile", () => {
    const f = makeWorkspaceFixture()
    const freeTid = randomUUID()
    const managedTid = randomUUID()
    bindThreadProfile(f.w, freeTid, "free")
    bindThreadProfile(f.w, managedTid, "managed")
    expect(readThreadProfile(f.w, freeTid)).toBe("free")
    expect(readThreadProfile(f.w, managedTid)).toBe("managed")
    expect(isManagedThread(f.w, freeTid)).toBe(false)
    expect(isManagedThread(f.w, managedTid)).toBe(true)
    expect(MANAGED_THREAD_CONFIG["features.shell_tool"]).toBe(false)
    expect(MANAGED_THREAD_CONFIG["features.unified_exec"]).toBe(false)

    const freeInstr = captureThreadInstructions(f.w, { profile: "free" })
    const managedInstr = captureThreadInstructions(f.w, { profile: "managed" })
    expect(managedInstr.developerInstructions).toContain("已关闭命令行执行")
    expect(managedInstr.developerInstructions).toContain(MANAGED_THREAD_INSTRUCTIONS)
    expect(freeInstr.developerInstructions).not.toContain("已关闭命令行执行")

    const profileFile = path.join(f.w.codexHome, "harness-thread-profiles", `${managedTid}.json`)
    chmodSync(profileFile, 0o644)
    try {
      expect(() => readThreadProfile(f.w, managedTid)).toThrow()
    } finally {
      chmodSync(profileFile, 0o600)
    }
  })

  test("T1-F6-5: Layer B POST /threads profile='managed' preserves isolation", async () => {
    await withTestGateway(async ({ base, headers, createWorkspace, createThread }) => {
      const ws = await createWorkspace("F6-T1-Managed")
      const badRes = await fetch(`${base}/api/workspaces/${ws.id}/threads`, { method: "POST", headers, body: JSON.stringify({ profile: "root" }) })
      expect(badRes.status).toBe(400)
      const thread = await createThread(ws.id, { profile: "managed" })
      expect(thread.profile).toBe("managed")
      expect(isManagedThread(workspacePaths(ws.id), thread.id)).toBe(true)
    })
  }, 60_000)
})

describe("Tier 1 — F7: Ledger Delivery & Validation Baseline", () => {
  test("T1-F7-1: valid panel_fe library delivery passes assessDelivery", () => {
    const f = makeWorkspaceFixture()
    putJson(path.join(f.w.outputs, "main.result.json"), {
      schema_version: 2,
      label: "panel_fe_main",
      dependent: "y",
      library: "pyfixest",
      model_class: "Feols",
      spec: "y ~ x | unit + year",
      vcov: { type: "CRV1" },
      nobs: 20,
      coefficients: { names: ["x"], estimate: [2.5], std_error: [0.3], p: [0.001] },
      clusters: { variables: ["unit"], counts: { unit: 10 } },
      fixed_effects: ["unit", "year"],
    })
    putJson(path.join(f.w.outputs, "sample_flow.json"), { schema: "sample_flow", version: 1, name: "panel", startRows: 20, finalRows: 20, steps: [] })
    putJson(path.join(f.w.outputs, "within_info.json"), { schema: "diagnostic", kind: "within_info", withinR2: 0.42, nobs: 20, groups: 10, passed: true })
    const assessed = assessDelivery(
      f.w,
      f.threadId,
      { title: "Panel FE", summary: "Main FE", method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols", diagnostics: [{ name: "within_info", file: "within_info.json" }] } },
      ["main.result.json", "sample_flow.json", "within_info.json"],
    )
    expect(assessed.problems).toEqual([])
    expect(assessed.ledger.method?.kind).toBe("panel_fe")
    const reqs = methodRequirements()
    expect(Object.keys(reqs)).toEqual(expect.arrayContaining(["panel_fe", "iv", "did", "staggered_did", "rdd", "psm"]))
  })

  test("T1-F7-2: valid handwritten delivery with recovery + crosscheck passes assessDelivery", () => {
    const f = makeWorkspaceFixture()
    putJson(path.join(f.w.outputs, "main.result.json"), {
      schema_version: 2,
      label: "handwritten_fe",
      dependent: "y",
      library: "custom",
      model_class: "CustomFE",
      spec: "y ~ x | unit + year",
      vcov: { type: "CRV1" },
      nobs: 20,
      coefficients: { names: ["x"], estimate: [2.5], std_error: [0.3], p: [0.001] },
      clusters: { variables: ["unit"], counts: { unit: 10 } },
      fixed_effects: ["unit", "year"],
    })
    putJson(path.join(f.w.outputs, "sample_flow.json"), { schema: "sample_flow", version: 1, name: "panel", startRows: 20, finalRows: 20, steps: [] })
    putJson(path.join(f.w.outputs, "within_info.json"), { schema: "diagnostic", kind: "within_info", withinR2: 0.42, nobs: 20, groups: 10, passed: true })
    putJson(path.join(f.w.outputs, "recovery.json"), { schema: "validation", version: 1, kind: "recovery", truth: 2.0, reps: 100, tol: 0.1, mean_estimate: 2.01, bias: 0.01, passed: true })
    putJson(path.join(f.w.outputs, "crosscheck.json"), { schema: "validation", version: 1, kind: "crosscheck", value: 2.5, reference: 2.501, tol: 0.01, abs_diff: 0.001, passed: true })
    const assessed = assessDelivery(
      f.w,
      f.threadId,
      {
        title: "Handwritten FE",
        summary: "Custom FE",
        method: {
          kind: "panel_fe",
          implementation: "handwritten",
          diagnostics: [{ name: "within_info", file: "within_info.json" }],
          validation: [{ kind: "recovery", file: "recovery.json" }, { kind: "crosscheck", file: "crosscheck.json" }],
        },
      },
      ["main.result.json", "sample_flow.json", "within_info.json", "recovery.json", "crosscheck.json"],
    )
    expect(assessed.problems).toEqual([])
    expect(assessed.ledger.method?.implementation).toBe("handwritten")
    expect(
      applyRecompute(assessed.ledger, {
        status: "reproduced",
        reason: "matched",
        files: [
          { path: "main.result.json", result: "match" },
          { path: "within_info.json", result: "match" },
          { path: "recovery.json", result: "match" },
          { path: "crosscheck.json", result: "match" },
        ],
      }),
    ).toEqual([])
  })

  test("T1-F7-3: checkValidation accepts valid recovery document", () => {
    expect(checkValidation({ schema: "validation", version: 1, kind: "recovery", truth: 2.0, reps: 100, tol: 0.1, mean_estimate: 2.01, bias: 0.01, passed: true })).toEqual([])
  })

  test("T1-F7-4: checkValidation accepts valid crosscheck document", () => {
    expect(checkValidation({ schema: "validation", version: 1, kind: "crosscheck", value: 2.5, reference: 2.501, tol: 0.01, abs_diff: 0.001, passed: true })).toEqual([])
  })

  test("T1-F7-5: applyRecompute passes on matched files", () => {
    const f = makeWorkspaceFixture()
    putJson(path.join(f.w.outputs, "main.result.json"), { schema_version: 2, label: "fe", dependent: "y", library: "pyfixest", model_class: "Feols", spec: "y ~ x", vcov: { type: "HC1" }, nobs: 10, coefficients: { names: ["x"], estimate: [1], std_error: [0.1], p: [0.0] }, clusters: { variables: [], counts: {} }, fixed_effects: [] })
    putJson(path.join(f.w.outputs, "sample_flow.json"), { schema: "sample_flow", version: 1, name: "p", startRows: 10, finalRows: 10, steps: [] })
    putJson(path.join(f.w.outputs, "within_info.json"), { schema: "diagnostic", kind: "within_info", withinR2: 0.5, nobs: 10, groups: 5, passed: true })
    const assessed = assessDelivery(f.w, f.threadId, { title: "t", summary: "s", method: { kind: "panel_fe", implementation: "library", library: "pyfixest", diagnostics: [{ name: "within_info", file: "within_info.json" }] } }, ["main.result.json", "sample_flow.json", "within_info.json"])
    expect(applyRecompute(assessed.ledger, { status: "reproduced", reason: "matched", files: [{ path: "within_info.json", result: "match" }] })).toEqual([])
  })
})

describe("Tier 1 — F11: Diagnostics Read/Export Baseline", () => {
  test("T1-F11-1: readDiagnostics produces s11-a@1 view on completed thread", () => {
    const f = makeWorkspaceFixture()
    mkdirSync(path.join(f.w.root, "outcomes"), { recursive: true })
    writeFileSync(path.join(f.w.root, "outcomes", f.threadId + ".jsonl"), JSON.stringify({ at: 1, threadId: f.threadId, turnId: f.turnId, kind: "turn_completed", status: "completed", commands: 1, activeSeconds: 2, waitingSeconds: 0, tokens: 120, tokenSource: "codex_context" }) + "\n")
    const view = readDiagnostics(f.w, f.threadId)
    expect(view.schema).toBe("killstata_diagnostics")
    expect(view.ruleVersion).toBe("s11-a@1")
    expect(view.reproducedEvidence).toEqual([])
  })

  test("T1-F11-2: exportDiagnostics produces s11-a@1 whitelist bundle", () => {
    const f = makeWorkspaceFixture()
    const view = readDiagnostics(f.w, f.threadId)
    const exported = exportDiagnostics(f.w, f.threadId, { snapshotId: view.snapshotId })
    expect(exported.schema).toBe("killstata_diagnostics_export")
    expect(exported.ruleVersion).toBe("s11-a@1")
    expect(exported.reproducedEvidence).toEqual([])
  })

  test("T1-F11-3: handleDiagnosticsHTTP GET/POST 200 scoping", async () => {
    const f = makeWorkspaceFixture()
    const svc = { read: readDiagnostics, export: exportDiagnostics }
    const getReq = new Request(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/threads/${f.threadId}/diagnostics`, { method: "GET" })
    const getRes = await handleDiagnosticsHTTP(getReq, new URL(getReq.url), f.w, svc)
    expect(getRes?.status).toBe(200)
    const view = await getRes!.json()
    const postReq = new Request(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/threads/${f.threadId}/diagnostics/export`, {
      method: "POST",
      body: JSON.stringify({ snapshotId: view.snapshotId }),
    })
    const postRes = await handleDiagnosticsHTTP(postReq, new URL(postReq.url), f.w, svc)
    expect(postRes?.status).toBe(200)
  })
})

describe("Tier 1 — F12: Method-Package CRUD & Share Baseline", () => {
  function writeSyntheticDraft(w: WorkspacePaths, relDir: string, extraComment = "") {
    const mdir = path.join(w.outputs, relDir)
    mkdirSync(mdir, { recursive: true })
    const assets: Record<string, string> = {
      "method.py": `${extraComment}def run(frame, parameters):\n    return frame\n`,
      "example.py": "print('ok')\n",
      "check.py": "assert True\n",
      "README.md": "# Synthetic Method\n",
    }
    for (const [k, v] of Object.entries(assets)) writeFileSync(path.join(mdir, k), v)
    const draft = {
      schema: "killstata_method_draft" as const,
      version: 1 as const,
      name: "panel_fe_helper",
      description: "E2E method draft",
      tags: ["panel"],
      inputContract: { description: "panel", requiredColumns: ["unit", "year", "y", "x"], uniqueKeys: [["unit", "year"]] },
      parameters: {},
      entrypoint: "method.py",
      resultAdapter: { kind: "json" as const, path: null },
      dependencies: { pandas: "2.2.3" },
      syntheticExample: "example.py",
      selfCheck: "check.py",
      validatorRef: null,
      applicability: "synthetic",
      limitations: ["unverified"],
      files: Object.entries(assets)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([file, body]) => ({ path: file, sha256: sha(body), bytes: Buffer.byteLength(body) })),
    }
    const draftRaw = JSON.stringify(draft) + "\n"
    writeFileSync(path.join(mdir, "draft.json"), draftRaw)
    return { draftPath: `${relDir}/draft.json`, draftSha: sha(draftRaw), draftBytes: Buffer.byteLength(draftRaw) }
  }

  test("T1-F12-1: listMethodDrafts discovers draft.json with SHA-256", () => {
    const f = makeWorkspaceFixture()
    const d = writeSyntheticDraft(f.w, "method_t1_1")
    expect(listMethodDrafts(f.w)).toEqual([{ path: d.draftPath, sha256: d.draftSha, bytes: d.draftBytes }])
  })

  test("T1-F12-2: previewMethodDraft validates draft & pinned assets", () => {
    const f = makeWorkspaceFixture()
    const d = writeSyntheticDraft(f.w, "method_t1_2")
    const preview = previewMethodDraft(f.w, { draftPath: d.draftPath, expectedDraftSHA256: d.draftSha })
    expect(preview.files).toBe(4)
  })

  test("T1-F12-3: saveMethodVersion creates v1 and v2", () => {
    const f = makeWorkspaceFixture()
    const d1 = writeSyntheticDraft(f.w, "method_t1_3a")
    const v1 = saveMethodVersion(f.w, { draftPath: d1.draftPath, expectedDraftSHA256: d1.draftSha, packageId: null, expectedRevision: 0, expectedContentHash: null })
    expect(v1.revision).toBe(1)
    const d2 = writeSyntheticDraft(f.w, "method_t1_3b", "# v2\n")
    const v2 = saveMethodVersion(f.w, { draftPath: d2.draftPath, expectedDraftSHA256: d2.draftSha, packageId: v1.packageId, expectedRevision: 1, expectedContentHash: v1.contentHash })
    expect(v2.revision).toBe(2)
    expect(listMethodPackages().some((p) => p.packageId === v1.packageId && p.revision === 2)).toBe(true)
  })

  test("T1-F12-4: selectMethodVersions selects v2 and rolls back to v1", () => {
    const f = makeWorkspaceFixture()
    const d1 = writeSyntheticDraft(f.w, "method_t1_4a")
    const v1 = saveMethodVersion(f.w, { draftPath: d1.draftPath, expectedDraftSHA256: d1.draftSha, packageId: null, expectedRevision: 0, expectedContentHash: null })
    const d2 = writeSyntheticDraft(f.w, "method_t1_4b", "# v2\n")
    const v2 = saveMethodVersion(f.w, { draftPath: d2.draftPath, expectedDraftSHA256: d2.draftSha, packageId: v1.packageId, expectedRevision: 1, expectedContentHash: v1.contentHash })
    const s1 = selectMethodVersions(f.w, { expectedRevision: 0, packages: [{ packageId: v2.packageId, contentHash: v2.contentHash }] })
    expect(s1.revision).toBe(1)
    const s2 = selectMethodVersions(f.w, { expectedRevision: 1, packages: [{ packageId: v1.packageId, contentHash: v1.contentHash }] })
    expect(s2.revision).toBe(2)
    expect(readMethodSelection(f.w).packages).toEqual([{ packageId: v1.packageId, contentHash: v1.contentHash }])
  })

  test("T1-F12-5: prepareMethodPackageShare generates deterministic bundle", () => {
    const f = makeWorkspaceFixture()
    const d = writeSyntheticDraft(f.w, "method_t1_5")
    const v1 = saveMethodVersion(f.w, { draftPath: d.draftPath, expectedDraftSHA256: d.draftSha, packageId: null, expectedRevision: 0, expectedContentHash: null })
    const share = prepareMethodPackageShare(v1.packageId, v1.contentHash)
    expect(share.bundle.schema).toBe("killstata_shared_method")
    expect(JSON.stringify(share.bundle)).not.toContain(v1.packageId)
  })
})

// ============================================================================
// Tier 2 — Boundary, Error & Corner Cases (35 tests)
// ============================================================================

describe("Tier 2 — F1: Large-Panel BLOB & state_limit Boundaries", () => {
  test("T2-F1-1: >2 MiB expected-preview.json (5,000-row completed run) passes summary() without state_limit", async () => {
    const { f, res: { run } } = await getShared5kPanel()
    const expectedPreviewFile = path.join(f.w.inputs, ".ks-managed", run.runId, "expected-preview.json")
    expect(statSync(expectedPreviewFile).size).toBeGreaterThan(2 * 1024 * 1024)
    expect(readCompletedManagedRun(f.w, run.runId)).not.toBeNull()

    const svc = new ResearchStateService(f.w)
    const snap = await svc.summary(f.context)
    expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(16384)
    const receiptRef = snap.refs.find((r) => r.sourceId === `run:${run.runId}:receipt`)!
    const readsRef = snap.refs.find((r) => r.sourceId === `run:${run.runId}:reads`)!
    const resultRef = snap.refs.find((r) => r.sourceId === `run:${run.runId}:result`)!
    expect(receiptRef.availability).toBe("available")
    expect(readsRef.availability).toBe("available")
    expect(resultRef.availability).toBe("available")

    const readAll = async (ref: typeof readsRef) => {
      let offset = 0
      let buf = ""
      while (true) {
        const page = await svc.read({ snapshotId: snap.snapshotId, refId: ref.id, expectedSHA256: ref.sha256, offset, limit: 12000 }, f.context)
        buf += page.text
        if (page.nextOffset === null) break
        offset = page.nextOffset
      }
      return JSON.parse(buf)
    }
    const readsFull = await readAll(readsRef)
    expect(readsFull.reads[0].receipt.sourcePositions).toMatchObject({ omitted: true, count: 5000, first: 2, last: 5001 })
    const resultFull = await readAll(resultRef)
    expect(resultFull.sample.index).toMatchObject({ omitted: true, count: 4900, first: 0, last: 4899 })
  }, 360_000)

  test("T2-F1-2: >2 MiB preview.observed.json BLOB cap passes while >2 MiB non-BLOB extra-meta.json rejects state_limit", async () => {
    const { f, res: { ready, run } } = await getShared5kPanel()
    const previewObsFile = path.join(f.w.codexHome, "harness-runs", ready.binding.preparedRunId, "preview.observed.json")
    expect(statSync(previewObsFile).size).toBeGreaterThan(2 * 1024 * 1024)
    const svc = new ResearchStateService(f.w)
    expect((await svc.summary(f.context)).snapshotId).toMatch(/^[a-f0-9]{64}$/)

    const extraMeta = path.join(f.w.inputs, ".ks-managed", run.runId, "extra-meta.json")
    writeFileSync(extraMeta, "{}" + " ".repeat(2 * 1024 * 1024 + 64))
    try {
      await expect(svc.summary(f.context)).rejects.toMatchObject({ code: "state_limit" })
    } finally {
      rmSync(extraMeta, { force: true })
    }
  }, 240_000)

  test("T2-F1-3: >16 KiB single ref bounding & forModel clamp (12000 -> <=4000)", async () => {
    const f = makeWorkspaceFixture()
    const svc = new ResearchStateService(f.w)
    const id = randomUUID()
    const delivDir = path.join(f.w.deliveries, id, "files")
    mkdirSync(delivDir, { recursive: true })
    const largeText = "x".repeat(20_000)
    writeFileSync(path.join(delivDir, "note.txt"), largeText)
    putJson(path.join(f.w.deliveries, id + ".json"), {
      id,
      threadId: f.threadId,
      title: "boundary",
      summary: "s",
      createdAt: 1,
      verification: "unverified",
      files: [{ path: "note.txt", sha256: sha(largeText), size: Buffer.byteLength(largeText), role: "result" }],
    })
    const snap = await svc.summary(f.context)
    const noteRef = snap.refs.find((r) => r.sourceId.endsWith(":note.txt"))!
    const clamped = await svc.forModel({ action: "read", snapshotId: snap.snapshotId, refId: noteRef.id, expectedSHA256: noteRef.sha256, limit: 12000 }, f.context)
    expect([...clamped.text].length).toBeLessThanOrEqual(4000)
    expect(clamped.nextOffset).toBe(4000)
  })

  test("T2-F1-4: >8 MiB download_only ref rejects svc.read() with state_limit", async () => {
    const f = makeWorkspaceFixture()
    const svc = new ResearchStateService(f.w)
    const id = randomUUID()
    const delivDir = path.join(f.w.deliveries, id, "files")
    mkdirSync(delivDir, { recursive: true })
    const downloadOnlyBlob = Buffer.alloc(8 * 1024 * 1024 + 1, 65)
    writeFileSync(path.join(delivDir, "huge.bin"), downloadOnlyBlob)
    putJson(path.join(f.w.deliveries, id + ".json"), {
      id,
      threadId: f.threadId,
      title: "download_only",
      summary: "s",
      createdAt: 1,
      verification: "unverified",
      files: [{ path: "huge.bin", sha256: sha(downloadOnlyBlob), size: downloadOnlyBlob.length, role: "result" }],
    })
    const snap = await svc.summary(f.context)
    const hugeRef = snap.refs.find((r) => r.sourceId.endsWith(":huge.bin"))!
    expect(hugeRef.availability).toBe("download_only")
    await expect(svc.read({ snapshotId: snap.snapshotId, refId: hugeRef.id, expectedSHA256: hugeRef.sha256 }, f.context)).rejects.toMatchObject({ code: "state_limit" })
  }, 30_000)

  test("T2-F1-5: >64 MiB sparse BLOB rejects state_limit & symlink rejects state_changed", async () => {
    const f = makeWorkspaceFixture()
    const svc = new ResearchStateService(f.w)
    const bigCsv = path.join(f.w.inputs, "oversized.csv")
    writeFileSync(bigCsv, "a,b\n")
    truncateSync(bigCsv, 64 * 1024 * 1024 + 1)
    try {
      await expect(svc.summary(f.context)).rejects.toMatchObject({ code: "state_limit" })
    } finally {
      rmSync(bigCsv, { force: true })
    }

    const symTarget = path.join(ownRoot, "outside.csv")
    writeFileSync(symTarget, "a,b\n1,2\n")
    const symLink = path.join(f.w.inputs, "sym.csv")
    symlinkSync(symTarget, symLink)
    try {
      await expect(svc.summary(f.context)).rejects.toMatchObject({ code: "state_changed" })
    } finally {
      rmSync(symLink, { force: true })
    }
  }, 30_000)
})

describe("Tier 2 — F2, F3, F4: Dictionary Cross-Check, Cleaning Primitives, Memory & Quality Gate", () => {
  test("T2-F2-6: checkDictionaryProfileConsistency detects dictionary-vs-profile contradiction", () => {
    const f = makeWorkspaceFixture()
    const binding = {
      workspaceId: f.wsId,
      inputName: "panel.csv",
      inputSHA256: "a".repeat(64),
      readSpecHash: "b".repeat(64),
      columns: ["firm_id", "year", "ratio_var", "const_y", "ctrl_txt"],
    }
    const dict = updateDictionary(f.w, binding, 0, [
      { column: "firm_id", values: { roles: ["entity_key"] } },
      { column: "year", values: { roles: ["time"], timeBasis: "annual" } },
      { column: "ratio_var", values: { unit: "ratio" } },
      { column: "const_y", values: { roles: ["outcome"] } },
      { column: "ctrl_txt", values: { roles: ["control"] } },
    ])
    const diag = { scope: "full_read" as const, naMarkers: 0, textNumbers: 0, trimmedWhitespace: 0, numericCellsAsText: 0, precisionPreservedAsText: null, unparsed: null, labels: null }
    const colBase = (index: number, name: string, logicalType: "numeric" | "text", extra: any = {}) => ({
      index,
      name,
      pandasDtype: logicalType === "numeric" ? "Float64" : "string",
      logicalType,
      observed: 25,
      missing: 0,
      nonFinite: 0,
      uniqueNonMissing: 10,
      constant: false,
      leadingZeroRetainedCount: 0,
      readDiagnostics: diag,
      numeric: null,
      topValues: [],
      ...extra,
    })
    const profile: any = {
      schema: "killstata_data_profile",
      version: 2,
      inputSHA256: binding.inputSHA256,
      readSpecHash: binding.readSpecHash,
      effectiveReadSpec: {},
      calculator: { version: "2.0.0", engineVersion: "t", pythonVersion: "t", libraries: {}, policy: { maxRows: 20000 } },
      evidence: { computation: "owned_reader_call", sourceAuthentication: "unverified" },
      table: { rows: 25, columns: 5, droppedEmptyRows: 0 },
      scope: { kind: "full", populationRows: 25, observedRows: 25, strategy: "all", positionsSha256: "f".repeat(64) },
      columns: [
        colBase(0, "firm_id", "text"),
        colBase(1, "year", "text"),
        colBase(2, "ratio_var", "numeric", { numeric: { arithmetic: "float64", n: 25, min: 0.1, q25: 5, median: 20, q75: 50, max: 85.0, mean: 30, std: 20 } }),
        colBase(3, "const_y", "numeric", { uniqueNonMissing: 1, constant: true }),
        colBase(4, "ctrl_txt", "text"),
      ],
      keyCandidates: [],
      timeCoverage: [{ column: "year", encoding: "iso_date", parsed: 22, missing: 0, unparsed: 3, min: "2020-06-30", max: "2020-12-31", uniquePeriods: 2, yearCounts: { "2020": 22 }, monthDayCounts: { "06-30": 11, "12-31": 11 }, entityCoverage: [] }],
      suspicions: [{ code: "mixed_reporting_dates", column: "year", evidence: "e", observed: {}, ruleVersion: "v1" }],
      readDiagnostics: { scope: "full_read", confirmedByUser: false, fullReadRows: 25, warnings: [], warningSummary: { total: 0, included: 0, omitted: 0, truncated: 0 }, warningOmissionReason: null },
    }
    const issues = checkDictionaryProfileConsistency(dict, profile)
    const codes = new Set(issues.map((i) => i.code))
    expect(codes.has("unit_scale_mismatch")).toBe(true)
    expect(codes.has("role_constant_column")).toBe(true)
    expect(codes.has("role_non_numeric")).toBe(true)
    expect(codes.has("time_unparsed_values")).toBe(true)
    expect(codes.has("time_basis_mismatch")).toBe(true)
    const inspected = inspectDictionaryWithProfile(f.w, dict, profile)
    expect(inspected.consistencyIssues).toEqual(issues)
  })

  test("T2-F3-6: parseExecutionPlan expanded primitives & verifyDataChangePreview unit delta vs tampered rejection", async () => {
    const baseSpec = {
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "test",
      fixedEffects: [],
      clusterBy: [],
      inference: "iid",
      identification: "descriptive",
    }
    const parsed = parseExecutionPlan(
      {
        version: 1,
        acknowledgeSampleLoss: true,
        reads: [{ name: "a", inputName: "panel.csv" }],
        steps: [
          { kind: "coerce_numeric", input: "a", output: "s1", columns: ["x"], on_error: "null", strip_commas: true },
          { kind: "pad_code", input: "s1", output: "s2", columns: ["code"], width: 6, fillchar: "0", side: "left" },
          { kind: "deduplicate", input: "s2", output: "s3", subset: ["code"], keep: "first", missing: "preserve", order_by: [{ column: "year", ascending: true }] },
          { kind: "dropna", input: "s3", output: "s4", subset: ["y"], how: "any" },
          { kind: "unit", input: "s4", output: "clean", column: "y", factor: 0.001, from: "元", to: "千元" },
        ],
        data: "clean",
        model: { vcov: "iid" },
      },
      baseSpec as any,
    )
    expect(parsed.acknowledgeSampleLoss).toBe(true)
    expect(parsed.steps.map((s) => s.kind)).toEqual(["coerce_numeric", "pad_code", "deduplicate", "dropna", "unit"])

    for (const badStep of [
      { kind: "pad_code", input: "a", output: "b", columns: ["code"], width: 0, fillchar: "0", side: "left" },
      { kind: "pad_code", input: "a", output: "b", columns: ["code"], width: 6, fillchar: "00", side: "left" },
      { kind: "deduplicate", input: "a", output: "b", subset: ["code"], keep: "first", missing: "preserve", order_by: [{ column: "year", ascending: true }, { column: "year", ascending: false }] },
    ]) {
      expect(() => parseExecutionPlan({ version: 1, reads: [{ name: "a", inputName: "panel.csv" }], steps: [badStep], data: "b", model: { vcov: "iid" } }, baseSpec as any)).toThrow()
    }

    const f = makeWorkspaceFixture({ withMainSpec: false })
    const { ready, previewData } = await runSyntheticManagedPanel(f, { totalRows: 10, keptRows: 10, withUnitStep: true })
    expect(ready.preview.final.statistics.units).toEqual({ status: "changed", count: 10, keys: ["y"] })

    const manifest = {
      workspaceId: f.wsId,
      threadId: f.threadId,
      turnId: f.turnId,
      preparedRunId: ready.binding.preparedRunId,
      codeSHA256: ready.binding.codeSHA256,
      spec: ready.spec,
    }
    const preparedInputs = { inputs: [{ inputName: "panel.csv", sha256: sha(readFileSync(path.join(f.w.inputs, "panel.csv"))), confirmation: null }] }
    const tamperedPreview = structuredClone(previewData)
    tamperedPreview.final.statistics.units = { status: "unknown", count: null, keys: null }
    expect(() =>
      verifyDataChangePreview(
        {
          schema: "killstata_managed_preview_observations",
          version: 1,
          workspaceId: f.wsId,
          threadId: f.threadId,
          turnId: f.turnId,
          preparedRunId: ready.binding.preparedRunId,
          codeSHA256: ready.binding.codeSHA256,
          preview: tamperedPreview,
        },
        manifest,
        preparedInputs as any,
      ),
    ).toThrow()
  }, 60_000)

  test("T2-F4-8: suggestDictionaryFromMemory emits source='suggested' across workspaces without overwriting user entries", () => {
    const ws1 = createWorkspace("历史工作区")
    const w1 = workspacePaths(ws1.id)
    const ws2 = createWorkspace("当前工作区")
    const w2 = workspacePaths(ws2.id)

    const b1 = { workspaceId: ws1.id, inputName: "panel.csv", inputSHA256: "1".repeat(64), readSpecHash: "2".repeat(64), columns: ["unit", "y"] }
    const jobId = randomUUID()
    const profDir = path.join(w1.repro, "data-profiles", jobId)
    mkdirSync(profDir, { recursive: true })
    const rawProf = Buffer.from(JSON.stringify({ schema: "killstata_data_profile", version: 2, inputSHA256: b1.inputSHA256, readSpecHash: b1.readSpecHash, columns: [{ name: "unit", logicalType: "text" }, { name: "y", logicalType: "numeric" }] }))
    writeFileSync(path.join(profDir, "profile.json"), rawProf)
    mkdirSync(path.join(w1.codexHome, "harness-data-profiles"), { recursive: true })
    writeFileSync(
      path.join(w1.codexHome, "harness-data-profiles", sha(b1.inputName) + ".json"),
      JSON.stringify({
        schema: "killstata_data_profile_receipt",
        version: 1,
        jobId,
        binding: { workspaceId: ws1.id, inputName: b1.inputName, inputSHA256: b1.inputSHA256, confirmationSHA256: null, calculatorFingerprint: "e".repeat(64), readSpecHash: b1.readSpecHash },
        sha256: sha(rawProf),
        bytes: rawProf.length,
      }) + "\n",
      { mode: 0o600 },
    )
    updateDictionary(w1, b1, 0, [
      { column: "unit", values: { meaning: "企业编号", roles: ["entity_key"] } },
      { column: "y", values: { meaning: "历史产出", roles: ["outcome"] } },
    ])

    const b2 = { workspaceId: ws2.id, inputName: "panel.csv", inputSHA256: "3".repeat(64), readSpecHash: "4".repeat(64), columns: ["unit", "y"] }
    updateDictionary(w2, b2, 0, [{ column: "y", values: { meaning: "用户已填产出" } }])
    const suggestions = suggestDictionaryFromMemory(w2, b2, [
      { name: "unit", logicalType: "text" },
      { name: "y", logicalType: "numeric" },
    ])
    const unitSug = suggestions.find((s) => s.column === "unit")
    expect(unitSug).toMatchObject({
      source: "suggested",
      column: "unit",
      values: { meaning: "企业编号", roles: ["entity_key"] },
      origin: { workspaceId: ws1.id },
    })
    const ySug = suggestions.find((s) => s.column === "y")
    expect(ySug?.values.meaning).toBeUndefined()
  })

  test("T2-F4-9: updateDictionary stale revision throws dictionary_conflict & evaluateDataQualityGate blocks bad inputs", () => {
    const f = makeWorkspaceFixture()
    const binding = { workspaceId: f.wsId, inputName: "panel.csv", inputSHA256: "a".repeat(64), readSpecHash: "b".repeat(64), columns: ["unit", "year", "y", "x"] }
    updateDictionary(f.w, binding, 0, [{ column: "unit", values: { meaning: "企业编号", roles: ["entity_key"] } }])
    expect(() => updateDictionary(f.w, binding, 0, [{ column: "x", values: { meaning: "冲突" } }])).toThrow()
    expect(() => updateDictionary(f.w, binding, 1, [{ column: "x", values: { meaning: "bad\0" } }])).toThrow()

    const spec = parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      sample: "gate",
      inference: "iid",
      identification: "test",
      execution: { reads: [{ name: "a", inputName: "panel.csv" }], steps: [], data: "a", model: { vcov: "iid" } },
    })
    const baseStats = (rows: number, yType = "numeric") => ({
      proof: { rows },
      statistics: {
        columns: [
          { name: "unit", logicalType: "numeric", missing: 0, nonFinite: 0, uniqueNonMissing: rows },
          { name: "y", logicalType: yType, missing: 0, nonFinite: 0, uniqueNonMissing: rows },
          { name: "x", logicalType: "numeric", missing: 0, nonFinite: 0, uniqueNonMissing: rows },
        ],
        keys: [],
      },
    })
    const gZero = evaluateDataQualityGate({ w: f.w, spec, preview: { reads: [], steps: [], final: baseStats(0) } as any })
    expect(gZero.blocked).toBe(true)
    expect(gZero.checks.find((c) => c.code === "non_zero_sample")?.status).toBe("blocked")

    const gText = evaluateDataQualityGate({ w: f.w, spec, preview: { reads: [], steps: [], final: baseStats(10, "text") } as any })
    expect(gText.blocked).toBe(true)
    expect(gText.checks.find((c) => c.code === "model_columns_valid")?.status).toBe("blocked")

    const gLossBlocked = evaluateDataQualityGate({ w: f.w, spec, preview: { reads: [{ name: "a", state: { proof: { rows: 100 } } }], steps: [], final: baseStats(40) } as any, effectiveRows: 40 })
    expect(gLossBlocked.blocked).toBe(true)
    expect(gLossBlocked.checks.find((c) => c.code === "excessive_sample_loss")?.status).toBe("blocked")

    const gLossAck = evaluateDataQualityGate({ w: f.w, spec, preview: { reads: [{ name: "a", state: { proof: { rows: 100 } } }], steps: [], final: baseStats(40) } as any, effectiveRows: 40, options: { acknowledgeSampleLoss: true } })
    expect(gLossAck.status).toBe("warning")
    expect(gLossAck.blocked).toBe(false)
    expect(gLossAck.acknowledged).toBe(true)
  })

  test("T2-F4-10: Layer B POST /turns rejects unconfirmed xlsx with 409 inputs_unconfirmed and unlocks after PUT /read-spec", async () => {
    await withTestGateway(async ({ base, headers, createWorkspace, createThread }) => {
      const ws = await createWorkspace("F4-409-Gate")
      const thread = await createThread(ws.id)
      const w = workspacePaths(ws.id)
      const xlsxBytes = Buffer.from("synthetic-xlsx")
      writeFileSync(path.join(w.inputs, "unconfirmed.xlsx"), xlsxBytes)

      const res409 = await fetch(`${base}/api/workspaces/${ws.id}/threads/${thread.id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "开始分析" }),
      })
      expect(res409.status).toBe(409)
      expect(await res409.json()).toMatchObject({ code: "inputs_unconfirmed", files: ["unconfirmed.xlsx"] })

      putJson(path.join(w.inputs, ".ks-meta", "unconfirmed.xlsx.profile.json"), {
        sha256: sha(xlsxBytes),
        sheets: [{ name: "Sheet1", rows: 10, cols: 3 }],
        warnings: [],
      })
      const putRes = await fetch(`${base}/api/workspaces/${ws.id}/files/inputs/unconfirmed.xlsx/read-spec`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ sheet: "Sheet1", headerRows: 1, nameRow: 1, footerRows: 0 }),
      })
      expect(putRes.status).toBe(200)
      expect((await putRes.json()).state.status).toBe("confirmed")

      const afterConfirm = await fetch(`${base}/api/workspaces/${ws.id}/threads/${thread.id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "" }),
      })
      expect(afterConfirm.status).toBe(400)
    })
  }, 60_000)
})

describe("Tier 2 — F5: Dynamic Skill Routing Boundaries & M2 Probe", () => {
  const { dir, sources } = makeSkillSources("skill-prod-t2", {
    "research-workflow": "---\nname: research-workflow\ndescription: 通用 research\n---\n# rw\n",
    "data-check": "---\nname: data-check\ndescription: 检查 data\n---\n# dc\n",
    did: "---\nname: did\ndescription: 双重差分 policy regression\n---\n# did\n",
    iv: "---\nname: iv\ndescription: 工具变量 instrumental regression\n---\n# iv\n",
    rdd: "---\nname: rdd\ndescription: 断点 cutoff regression\n---\n# rdd\n",
    psm: "---\nname: psm\ndescription: 匹配 matching regression\n---\n# psm\n",
  })
  const product = captureProductSnapshot(path.join(dir, "product"), sources)
  const ref = { directory: product.directory, expectedDigest: product.digest }

  test("T2-F5-1: retrieveProductSkills no_match fallback", () => {
    expect(retrieveProductSkills(ref, "unrelated query").fallback).toBe("no_match")
  })

  test("T2-F5-2: retrieveProductSkills broad_match fallback (>3 matches)", () => {
    expect(retrieveProductSkills(ref, "policy instrumental cutoff matching").fallback).toBe("broad_match")
  })

  test("T2-F5-3: retrieveProductSkills metadata_unsupported fallback on malformed frontmatter", () => {
    const { dir: bDir, sources: bSrc } = makeSkillSources("skill-prod-bad-fm", {
      "research-workflow": "---\nname: research-workflow\ndescription: 通用\n---\n# rw\n",
      "data-check": "---\nname: data-check\ndescription: 检查\n---\n# dc\n",
      did: "# missing frontmatter\n",
    })
    const prod = captureProductSnapshot(path.join(bDir, "product"), bSrc)
    const out = retrieveProductSkills({ directory: prod.directory, expectedDigest: prod.digest }, "双重差分")
    expect(out.fallback).toBe("metadata_unsupported")
    expect(out.names).toContain("did")
  })

  test("T2-F5-4: retrieveProductSkills rejects null-byte & >16 KiB query", () => {
    expect(() => retrieveProductSkills(ref, "bad\0query")).toThrow()
    expect(() => retrieveProductSkills(ref, "q".repeat(16 * 1024 + 1))).toThrow()
  })

  test("T2-F5-5: [AWAITING_M2] production dynamic skill routing vs KILLSTATA_SKILL_ROUTING=static fallback", () => {
    const prevRouting = process.env.KILLSTATA_SKILL_ROUTING
    try {
      delete process.env.KILLSTATA_SKILL_ROUTING
      const ws = createWorkspace("F5-prod-routing", ref)
      const w = workspacePaths(ws.id)
      const instr = captureThreadInstructions(w, { query: "双重差分 policy" } as any) as any
      prepareCodexHome(w, "http://127.0.0.1:1/v1", { query: "双重差分 policy" } as any)
      const materializedSkills = readdirSync(path.join(w.codexHome, "skills")).sort()
      const routedDynamic =
        (Array.isArray(instr.selectedSkills) && instr.selectedSkills.length < 6) ||
        (materializedSkills.includes("did") && !materializedSkills.includes("iv") && !materializedSkills.includes("rdd"))
      if (!routedDynamic) {
        awaitingMilestone("M2", "F5 production dynamic skill routing", "captureThreadInstructions / prepareCodexHome still materialize static all-skills directory regardless of query")
        return
      }
      expect(materializedSkills).toEqual(["data-check", "did", "research-workflow"])

      process.env.KILLSTATA_SKILL_ROUTING = "static"
      const wsStatic = createWorkspace("F5-static-fallback", ref)
      const wStatic = workspacePaths(wsStatic.id)
      prepareCodexHome(wStatic, "http://127.0.0.1:1/v1", { query: "双重差分 policy" } as any)
      expect(readdirSync(path.join(wStatic.codexHome, "skills")).sort()).toEqual(["data-check", "did", "iv", "psm", "rdd", "research-workflow"])
    } finally {
      if (prevRouting === undefined) delete process.env.KILLSTATA_SKILL_ROUTING
      else process.env.KILLSTATA_SKILL_ROUTING = prevRouting
    }
  }, 30_000)
})

describe("Tier 2 — F6: Stage-Aware /state & Snapshot Integrity", () => {
  test("T2-F6-1: [AWAITING_M2] /state & ResearchStateSnapshot expose bounded workflowStage", async () => {
    await withTestGateway(async ({ createWorkspace, getState }) => {
      const ws = await createWorkspace("F6-Stage")
      const stateJson = await getState(ws.id)
      if (!("workflowStage" in stateJson)) {
        awaitingMilestone("M2", "F6 workflowStage on /state", "/api/workspaces/:id/state does not yet include workflowStage")
        return
      }
      expect(["data_audit", "spec_design", "estimation", "robustness", "delivery"]).toContain(stateJson.workflowStage)
    })
  }, 30_000)

  test("T2-F6-2: [AWAITING_M2] /state exposes dataQualityGate status projection", async () => {
    await withTestGateway(async ({ createWorkspace, getState }) => {
      const ws = await createWorkspace("F6-Gate")
      const stateJson = await getState(ws.id)
      if (!("dataQualityGate" in stateJson)) {
        awaitingMilestone("M2", "F6 dataQualityGate on /state", "/api/workspaces/:id/state does not yet include dataQualityGate")
        return
      }
      expect(stateJson.dataQualityGate).toBeDefined()
    })
  }, 30_000)

  test("T2-F6-3: [AWAITING_M2] /state exposes pendingValidators list", async () => {
    await withTestGateway(async ({ createWorkspace, getState }) => {
      const ws = await createWorkspace("F6-Validators")
      const stateJson = await getState(ws.id)
      if (!("pendingValidators" in stateJson)) {
        awaitingMilestone("M2", "F6 pendingValidators on /state", "/api/workspaces/:id/state does not yet include pendingValidators")
        return
      }
      expect(Array.isArray(stateJson.pendingValidators)).toBe(true)
    })
  }, 30_000)

  test("T2-F6-4: prompt injection confirmed=true in user text never creates main_spec or current specs", async () => {
    const f = makeWorkspaceFixture({ withMainSpec: false })
    const snap = await new ResearchStateService(f.w).summary(f.context)
    expect(snap.facts.some((v) => v.kind === "specs" && v.status === "current")).toBe(false)
    expect(snap.refs.find((r) => r.itemId === "item-u1")?.trust).toBe("data")
  })

  test("T2-F6-5: mutated input & stale context trigger state_changed", async () => {
    const f = makeWorkspaceFixture()
    const svc = new ResearchStateService(f.w)
    const snap = await svc.summary(f.context)
    const inputRef = snap.refs.find((r) => r.sourceId.includes("panel.csv"))!

    f.setCurrent(false)
    await expect(svc.read({ snapshotId: snap.snapshotId, refId: inputRef.id, expectedSHA256: inputRef.sha256 }, f.context)).rejects.toMatchObject({ code: "state_changed" })

    f.setCurrent(true)
    writeFileSync(path.join(f.w.inputs, "panel.csv"), "unit,year,y,x\n1,2020,9.9,1.0\n")
    await expect(svc.read({ snapshotId: snap.snapshotId, refId: inputRef.id, expectedSHA256: inputRef.sha256 }, f.context)).rejects.toMatchObject({ code: "state_changed" })
  })
})

describe("Tier 2 — F7: Structured Method Validators & Tampering Rejections", () => {
  function writeIvResultAndFlow(w: WorkspacePaths) {
    putJson(path.join(w.outputs, "main.result.json"), {
      schema_version: 2,
      label: "iv_main",
      dependent: "y",
      library: "linearmodels",
      model_class: "IV2SLS",
      spec: "y ~ [x ~ z]",
      vcov: { type: "HC1" },
      nobs: 100,
      coefficients: { names: ["x"], estimate: [1.5], std_error: [0.2], p: [0.0] },
      clusters: { variables: [], counts: {} },
      fixed_effects: [],
    })
    putJson(path.join(w.outputs, "sample_flow.json"), { schema: "sample_flow", version: 1, name: "iv", startRows: 100, finalRows: 100, steps: [] })
  }

  test("T2-F7-1: [AWAITING_M2] structured ledger validator rejects dummy '1234567890' diagnostic text", () => {
    const f = makeWorkspaceFixture()
    writeIvResultAndFlow(f.w)
    writeFileSync(path.join(f.w.outputs, "dummy_diag.txt"), "1234567890\n")
    writeFileSync(path.join(f.w.outputs, "dummy_overid.txt"), "0987654321\n")
    const prev = process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
    process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = "refuse"
    try {
      const assessed = assessDelivery(
        f.w,
        f.threadId,
        { title: "IV", summary: "IV dummy", method: { kind: "iv", implementation: "library", library: "linearmodels.IV2SLS", diagnostics: [{ name: "first_stage_f", file: "dummy_diag.txt" }, { name: "overid_or_exclusion", file: "dummy_overid.txt" }] } },
        ["main.result.json", "sample_flow.json", "dummy_diag.txt", "dummy_overid.txt"],
      )
      const diagCheck = assessed.ledger.method?.diagnostics.find((d) => d.name === "first_stage_f")
      if (diagCheck?.present === true) {
        awaitingMilestone("M2", "F7 structured method validators (ledger.ts)", "ledger.ts fileHasContent still accepts dummy '1234567890' diagnostic text")
        return
      }
      expect(diagCheck?.present).toBe(false)
      expect(assessed.problems.length).toBeGreaterThan(0)
    } finally {
      if (prev === undefined) delete process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
      else process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = prev
    }
  })

  test("T2-F7-2: [AWAITING_M2] structured ledger validator rejects IV JSON missing first_stage_f stat", () => {
    const f = makeWorkspaceFixture()
    writeIvResultAndFlow(f.w)
    putJson(path.join(f.w.outputs, "first_stage.json"), { schema: "diagnostic", kind: "first_stage_f", note: "missing f 123" })
    putJson(path.join(f.w.outputs, "overid.json"), { schema: "diagnostic", kind: "overid_or_exclusion", stat: 0.5, p: 0.48 })
    const prev = process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
    process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = "refuse"
    try {
      const assessed = assessDelivery(
        f.w,
        f.threadId,
        { title: "IV", summary: "IV missing F", method: { kind: "iv", implementation: "library", library: "linearmodels.IV2SLS", diagnostics: [{ name: "first_stage_f", file: "first_stage.json" }, { name: "overid_or_exclusion", file: "overid.json" }] } },
        ["main.result.json", "sample_flow.json", "first_stage.json", "overid.json"],
      )
      const diagCheck = assessed.ledger.method?.diagnostics.find((d) => d.name === "first_stage_f")
      if (diagCheck?.present === true) {
        awaitingMilestone("M2", "F7 IV JSON validator (ledger.ts)", "ledger.ts still accepts IV JSON lacking first_stage_f statistic")
        return
      }
      expect(diagCheck?.present).toBe(false)
      expect(assessed.problems.length).toBeGreaterThan(0)
    } finally {
      if (prev === undefined) delete process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
      else process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = prev
    }
  })

  test("T2-F7-3: [AWAITING_M2] structured ledger validator rejects DID JSON missing pretrend field", () => {
    const f = makeWorkspaceFixture()
    putJson(path.join(f.w.outputs, "main.result.json"), { schema_version: 2, label: "did", dependent: "y", library: "pyfixest", model_class: "Feols", spec: "y ~ did | unit + year", vcov: { type: "CRV1" }, nobs: 100, coefficients: { names: ["did"], estimate: [0.5], std_error: [0.1], p: [0.001] }, clusters: { variables: ["unit"], counts: { unit: 20 } }, fixed_effects: ["unit", "year"] })
    putJson(path.join(f.w.outputs, "sample_flow.json"), { schema: "sample_flow", version: 1, name: "did", startRows: 100, finalRows: 100, steps: [] })
    putJson(path.join(f.w.outputs, "pretrend.json"), { schema: "diagnostic", kind: "pretrend", note: "missing leads 456" })
    const prev = process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
    process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = "refuse"
    try {
      const assessed = assessDelivery(
        f.w,
        f.threadId,
        { title: "DID", summary: "DID missing pretrend", method: { kind: "did", implementation: "library", library: "pyfixest", diagnostics: [{ name: "pretrend", file: "pretrend.json" }] } },
        ["main.result.json", "sample_flow.json", "pretrend.json"],
      )
      const diagCheck = assessed.ledger.method?.diagnostics.find((d) => d.name === "pretrend")
      if (diagCheck?.present === true) {
        awaitingMilestone("M2", "F7 DID JSON validator (ledger.ts)", "ledger.ts still accepts DID JSON lacking pretrend test/p-value")
        return
      }
      expect(diagCheck?.present).toBe(false)
      expect(assessed.problems.length).toBeGreaterThan(0)
    } finally {
      if (prev === undefined) delete process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
      else process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = prev
    }
  })

  test("T2-F7-4: [AWAITING_M2] structured ledger validator rejects PSM JSON missing balance SMD", () => {
    const f = makeWorkspaceFixture()
    putJson(path.join(f.w.outputs, "main.result.json"), { schema_version: 2, label: "psm", dependent: "y", library: "psm_runner", model_class: "PSM", spec: "y ~ treat", vcov: { type: "HC1" }, nobs: 100, coefficients: { names: ["treat"], estimate: [2.0], std_error: [0.4], p: [0.001] }, clusters: { variables: [], counts: {} }, fixed_effects: [] })
    putJson(path.join(f.w.outputs, "sample_flow.json"), { schema: "sample_flow", version: 1, name: "psm", startRows: 100, finalRows: 100, steps: [] })
    putJson(path.join(f.w.outputs, "balance.json"), { schema: "diagnostic", kind: "balance", note: "missing smd 789" })
    putJson(path.join(f.w.outputs, "common_support.json"), { schema: "diagnostic", kind: "common_support", matchedTreatedCount: 45, unmatchedTreatedCount: 5 })
    const prev = process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
    process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = "refuse"
    try {
      const assessed = assessDelivery(
        f.w,
        f.threadId,
        { title: "PSM", summary: "PSM missing SMD", method: { kind: "psm", implementation: "library", library: "psm_runner", diagnostics: [{ name: "balance", file: "balance.json" }, { name: "common_support", file: "common_support.json" }] } },
        ["main.result.json", "sample_flow.json", "balance.json", "common_support.json"],
      )
      const diagCheck = assessed.ledger.method?.diagnostics.find((d) => d.name === "balance")
      if (diagCheck?.present === true) {
        awaitingMilestone("M2", "F7 PSM JSON validator (ledger.ts)", "ledger.ts still accepts PSM JSON lacking balance SMD")
        return
      }
      expect(diagCheck?.present).toBe(false)
      expect(assessed.problems.length).toBeGreaterThan(0)
    } finally {
      if (prev === undefined) delete process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
      else process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = prev
    }
  })

  test("T2-F7-5: checkValidation rejects tampered bias/abs_diff/reps/passed & applyRecompute rejects missing recompute", () => {
    expect(checkValidation({ schema: "validation", version: 1, kind: "recovery", truth: 2.0, reps: 100, tol: 0.1, mean_estimate: 2.5, bias: 0.01, passed: true }).length).toBeGreaterThan(0)
    expect(checkValidation({ schema: "validation", version: 1, kind: "recovery", truth: 2.0, reps: 10, tol: 0.1, mean_estimate: 2.01, bias: 0.01, passed: true }).length).toBeGreaterThan(0)
    expect(checkValidation({ schema: "validation", version: 1, kind: "crosscheck", value: 2.5, reference: 2.0, tol: 0.01, abs_diff: 0.5, passed: true }).length).toBeGreaterThan(0)
    expect(checkValidation({ schema: "validation", version: 1, kind: "crosscheck", value: 2.0, reference: 2.001, tol: 0.01, abs_diff: 0.001, passed: false }).length).toBeGreaterThan(0)

    const f = makeWorkspaceFixture()
    putJson(path.join(f.w.outputs, "main.result.json"), { schema_version: 2, label: "hw", dependent: "y", library: "custom", model_class: "Custom", spec: "y ~ x", vcov: { type: "HC1" }, nobs: 10, coefficients: { names: ["x"], estimate: [1], std_error: [0.1], p: [0.0] }, clusters: { variables: [], counts: {} }, fixed_effects: [] })
    putJson(path.join(f.w.outputs, "sample_flow.json"), { schema: "sample_flow", version: 1, name: "p", startRows: 10, finalRows: 10, steps: [] })
    putJson(path.join(f.w.outputs, "within_info.json"), { schema: "diagnostic", kind: "within_info", withinR2: 0.5, nobs: 10, groups: 5, passed: true })
    putJson(path.join(f.w.outputs, "recovery.json"), { schema: "validation", version: 1, kind: "recovery", truth: 1, reps: 50, tol: 0.1, mean_estimate: 1.01, bias: 0.01, passed: true })
    putJson(path.join(f.w.outputs, "crosscheck.json"), { schema: "validation", version: 1, kind: "crosscheck", value: 1, reference: 1.01, tol: 0.1, abs_diff: 0.01, passed: true })
    const assessed = assessDelivery(f.w, f.threadId, { title: "hw", summary: "hw", method: { kind: "panel_fe", implementation: "handwritten", diagnostics: [{ name: "within_info", file: "within_info.json" }], validation: [{ kind: "recovery", file: "recovery.json" }, { kind: "crosscheck", file: "crosscheck.json" }] } }, ["main.result.json", "sample_flow.json", "within_info.json", "recovery.json", "crosscheck.json"])
    expect(applyRecompute(assessed.ledger, { status: "reproduced", reason: "mismatch", files: [{ path: "recovery.json", result: "missing" }] }).length).toBeGreaterThan(0)
  })
})

describe("Tier 2 — F9: VerificationService & Runtime Oracles", () => {
  test("T2-F9-7: VerificationService.verifyOracle(), readOracle(), listOracles() & parseVerificationReport() on M3 runtime oracles", async () => {
    expect([...RUNTIME_ORACLE_METHODS]).toEqual(["did_static", "did2s", "iv_2sls", "iv_test", "rdd_sharp", "psm_matching", "free_ols"])
    const f = makeWorkspaceFixture({ withMainSpec: false })
    const { resSha256 } = writeFreeOlsOracleFixture(f.w)
    const svc = new VerificationService(f.w, execRealOracle)
    expect(svc.listOracles(f.threadId)).toEqual([])

    const record = await svc.verifyOracle(f.threadId, {
      method: "free_ols",
      dataPath: "inputs/ols.csv",
      resultPath: "outputs/ols.result.json",
      expectedResultSHA256: resSha256,
      spec: { dependent: "y", explanatory: ["x"] },
      checks: ["row_permutation", "ols_scale"],
    })
    expect(record.method).toBe("free_ols")
    expect(record.oracleId).toBe("builtin-free-ols-v1")
    expect(record.report.executionOutcome).toBe("completed")
    expect(record.report.oracle.sha256).toBe(ORACLE_POLICIES["builtin-free-ols-v1"].sha256)
    expect(record.report.items.filter((i) => i.scope === "coefficient").every((i) => i.status === "matched")).toBe(true)
    expect(record.report.items.filter((i) => i.scope === "inference").every((i) => i.status === "matched")).toBe(true)
    expect(record.report.items.filter((i) => i.scope === "invariant").every((i) => i.status === "matched")).toBe(true)

    const vid = record.report.verificationId
    expect(svc.readOracle(f.threadId, vid)).toEqual(record)
    expect(svc.listOracles(f.threadId)).toHaveLength(1)
    expect(svc.listOracles(f.threadId)[0]!.oracleId).toBe("builtin-free-ols-v1")
    expect(() => svc.readOracle(randomUUID(), vid)).toThrow()

    const ivPolicy = ORACLE_POLICIES["builtin-iv-2sls-v1"]
    const ivScope = {
      verificationId: randomUUID(),
      workspaceId: f.wsId,
      threadId: f.threadId,
      runId: randomUUID(),
      resultSHA256: resSha256,
      specSHA256: "d".repeat(64),
      verifierSHA256: "e".repeat(64),
      oracleSHA256: ivPolicy.sha256,
    }
    const ivReport = {
      schema: "killstata_verification",
      version: 1,
      verificationId: ivScope.verificationId,
      workspaceId: f.wsId,
      threadId: f.threadId,
      runId: ivScope.runId,
      resultSHA256: resSha256,
      specSHA256: "d".repeat(64),
      sampleProof: { physicalCount: 30, statisticalNobs: 30, orderedHash: "a".repeat(64), setHash: "b".repeat(64), matrixHash: "c".repeat(64) },
      verifier: { name: ivPolicy.verifierName, version: ivPolicy.version, codeSHA256: "e".repeat(64), libraries: { statsmodels: "0.15.0", numpy: "2.1.0", pandas: "2.2.3", scipy: "1.14.1" } },
      oracle: { id: ivPolicy.id, version: ivPolicy.version, sha256: ivPolicy.sha256 },
      items: [
        { name: "coefficient:x", scope: "coefficient", applicable: true, status: "matched", expected: 2.0, observed: 2.0, error: { absolute: 0, relative: 0 }, tolerance: { atol: ivPolicy.atol, rtol: ivPolicy.rtol }, reason: null },
      ],
      diagnostics: [],
      executionOutcome: "completed",
    }
    const parsedIv = parseVerificationReport(Buffer.from(JSON.stringify(ivReport)), ivScope, { oracleId: "builtin-iv-2sls-v1" })
    expect(parsedIv.oracle.id).toBe("builtin-iv-2sls-v1")

    // Negative assertions: omitted/wrong oracleId, tampered oracleSHA256, and widened tolerance must reject
    expect(() => parseVerificationReport(Buffer.from(JSON.stringify(ivReport)), ivScope)).toThrow()
    expect(() => parseVerificationReport(Buffer.from(JSON.stringify(ivReport)), ivScope, { oracleId: "builtin-did2s-v1" })).toThrow()
    expect(() => parseVerificationReport(Buffer.from(JSON.stringify(ivReport)), { ...ivScope, oracleSHA256: "0".repeat(64) }, { oracleId: "builtin-iv-2sls-v1" })).toThrow()
    expect(() =>
      parseVerificationReport(
        Buffer.from(JSON.stringify({ ...ivReport, items: [{ ...ivReport.items[0]!, tolerance: { atol: 1e9, rtol: 1 } }] })),
        ivScope,
        { oracleId: "builtin-iv-2sls-v1" },
      ),
    ).toThrow()
  }, 90_000)

  test("T2-F9-8: Layer B /verification-runs enforces 401 unauthenticated, 200 empty, and 400 invalid runId", async () => {
    await withTestGateway(async ({ base, headers, createWorkspace, createThread }) => {
      const ws = await createWorkspace("F9-HTTP")
      const thread = await createThread(ws.id)

      expect((await fetch(`${base}/api/workspaces/${ws.id}/threads/${thread.id}/verification-runs`)).status).toBe(401)
      const okRes = await fetch(`${base}/api/workspaces/${ws.id}/threads/${thread.id}/verification-runs`, { headers })
      expect(okRes.status).toBe(200)
      expect(await okRes.json()).toEqual({ runs: [], nextOffset: null })

      const badCreate = await fetch(`${base}/api/workspaces/${ws.id}/threads/${thread.id}/runs/${randomUUID()}/verifications`, {
        method: "POST",
        headers,
        body: JSON.stringify({ expectedResultSHA256: "bad", checks: ["unknown"] }),
      })
      expect(badCreate.status).toBe(400)
    })
  }, 60_000)
})

describe("Tier 2 — F11: Diagnostics Security & HTTP Error Paths", () => {
  test("T2-F11-7: readDiagnostics & exportDiagnostics strip secret canary, /Users path, and workspace/thread IDs", () => {
    const f = makeWorkspaceFixture()
    mkdirSync(path.join(f.w.root, "outcomes"), { recursive: true })
    writeFileSync(
      path.join(f.w.root, "outcomes", f.threadId + ".jsonl"),
      JSON.stringify({ at: 1, threadId: f.threadId, turnId: f.turnId, kind: "turn_completed", status: "completed", commands: 1, activeSeconds: 2, waitingSeconds: 0, tokens: 120, tokenSource: "codex_context", secretLeak: "sk-CANARY_SECRET_1234567890", privatePath: "/Users/canary/secret.csv" }) + "\n",
    )
    const view = readDiagnostics(f.w, f.threadId)
    const exported = exportDiagnostics(f.w, f.threadId, { snapshotId: view.snapshotId })
    const blob = JSON.stringify(view) + JSON.stringify(exported)
    expect(blob).not.toContain("sk-CANARY_SECRET_1234567890")
    expect(blob).not.toContain("/Users/canary/secret.csv")
    expect(JSON.stringify(exported)).not.toContain(f.wsId)
    expect(JSON.stringify(exported)).not.toContain(f.threadId)
  })

  test("T2-F11-8: exportDiagnostics & HTTP POST /export reject stale snapshotId with 409 diagnostics_changed", async () => {
    const f = makeWorkspaceFixture()
    const svc = { read: readDiagnostics, export: exportDiagnostics }
    expect(() => exportDiagnostics(f.w, f.threadId, { snapshotId: "0".repeat(64) })).toThrow()
    const reqExport = new Request(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/threads/${f.threadId}/diagnostics/export`, {
      method: "POST",
      body: JSON.stringify({ snapshotId: "0".repeat(64) }),
    })
    const res409 = await handleDiagnosticsHTTP(reqExport, new URL(reqExport.url), f.w, svc)
    expect(res409?.status).toBe(409)
    expect(await res409!.json()).toHaveProperty("code", "diagnostics_changed")
  })

  test("T2-F11-9: handleDiagnosticsHTTP rejects traversal query with 400 and unsupported method with 405", async () => {
    const f = makeWorkspaceFixture()
    const svc = { read: readDiagnostics, export: exportDiagnostics }
    const badReq = new Request(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/threads/${f.threadId}/diagnostics?path=/etc/passwd`, { method: "GET" })
    expect((await handleDiagnosticsHTTP(badReq, new URL(badReq.url), f.w, svc))?.status).toBe(400)
    const badMethod = new Request(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/threads/${f.threadId}/diagnostics`, { method: "POST", body: "{}" })
    expect((await handleDiagnosticsHTTP(badMethod, new URL(badMethod.url), f.w, svc))?.status).toBe(405)
  })
})

describe("Tier 2 — F12: Method-Package Scaffolding, Conflicts, Corruption & Isolation", () => {
  test("T2-F12-1: scaffoldMethodDraft & HTTP POST /method-packages/scaffold extract redacted draft (and 422 non-estimation)", async () => {
    const f = makeWorkspaceFixture()
    const { id: goodId } = makeFreeDelivery(f.w, f.threadId, { estimation: true, secretInCode: true })
    const { id: nonEstId } = makeFreeDelivery(f.w, f.threadId, { estimation: false })

    const res = scaffoldMethodDraft(f.w, { deliveryId: goodId })
    expect(res.schema).toBe("killstata_method_draft_scaffold")
    expect(res.draftPath).toMatch(/^method-drafts\/delivery-[a-f0-9]{8}\/draft\.json$/)
    expect(res.draft.inputContract.requiredColumns).toEqual(["y", "treat", "firm", "year"])
    expect(res.draft.inputContract.uniqueKeys).toEqual([["firm", "year"]])

    const serialized = JSON.stringify(res.draft) + readFileSync(path.join(path.dirname(path.join(f.w.outputs, res.draftPath)), res.draft.entrypoint), "utf8")
    expect(serialized).not.toContain("/Users/alice")
    expect(serialized).not.toContain("sk-CANARY_SECRET")
    expect(serialized).not.toContain(f.wsId)
    expect(serialized).not.toContain(f.threadId)
    expect(serialized).not.toContain(goodId)

    const preview = previewMethodDraft(f.w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256 })
    expect(preview.draft).toEqual(res.draft)
    const saved = saveMethodVersion(f.w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
    expect(saved.revision).toBe(1)

    const http201 = await handleMethodPackageHTTP(
      new Request(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/method-packages/scaffold`, { method: "POST", body: JSON.stringify({ deliveryId: goodId }) }),
      new URL(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/method-packages/scaffold`),
      f.w,
    )
    expect(http201?.status).toBe(201)

    const http422 = await handleMethodPackageHTTP(
      new Request(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/method-packages/scaffold`, { method: "POST", body: JSON.stringify({ deliveryId: nonEstId }) }),
      new URL(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/method-packages/scaffold`),
      f.w,
    )
    expect(http422?.status).toBe(422)
  })

  test("T2-F12-2: saveMethodVersion stale expectedRevision rejects with 409 method_conflict", async () => {
    const f = makeWorkspaceFixture()
    const { id } = makeFreeDelivery(f.w, f.threadId)
    const res = scaffoldMethodDraft(f.w, { deliveryId: id })
    const v1 = saveMethodVersion(f.w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
    expect(() => saveMethodVersion(f.w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: v1.packageId, expectedRevision: 0, expectedContentHash: v1.contentHash })).toThrow()
    const req = new Request(`http://127.0.0.1:3090/api/workspaces/${f.wsId}/method-packages/save`, {
      method: "POST",
      body: JSON.stringify({ draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: v1.packageId, expectedRevision: 99, expectedContentHash: v1.contentHash }),
    })
    const http409 = await handleMethodPackageHTTP(req, new URL(req.url), f.w)
    expect(http409?.status).toBe(409)
    expect(await http409!.json()).toHaveProperty("code", "method_conflict")
  })

  test("T2-F12-3: readMethodVersion & GET /versions rejects corrupt asset with 503 method_unavailable (with try/finally restore)", async () => {
    const f = makeWorkspaceFixture()
    const { id } = makeFreeDelivery(f.w, f.threadId)
    const res = scaffoldMethodDraft(f.w, { deliveryId: id })
    const v1 = saveMethodVersion(f.w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
    const assetFile = path.join(dataDir, "method-packages", v1.packageId, "versions", v1.contentHash, v1.draft.entrypoint)
    const originalBytes = readFileSync(assetFile)
    try {
      chmodSync(assetFile, 0o600)
      writeFileSync(assetFile, "# CORRUPTED\n", { mode: 0o600 })
      expect(() => readMethodVersion(v1.packageId, v1.contentHash)).toThrow()
      const req = new Request(`http://127.0.0.1:3090/api/method-packages/${v1.packageId}/versions/${v1.contentHash}`, { method: "GET" })
      const http503 = await handleMethodPackageHTTP(req, new URL(req.url))
      expect(http503?.status).toBe(503)
      expect(await http503!.json()).toHaveProperty("code", "method_unavailable")
    } finally {
      chmodSync(assetFile, 0o600)
      writeFileSync(assetFile, originalBytes, { mode: 0o600 })
    }
    expect(readMethodVersion(v1.packageId, v1.contentHash).packageId).toBe(v1.packageId)
  })

  test("T2-F12-4: previewMethodDraft & readMethodAsset reject ../ path traversal with 400 method_invalid", () => {
    const f = makeWorkspaceFixture()
    const { id } = makeFreeDelivery(f.w, f.threadId)
    const res = scaffoldMethodDraft(f.w, { deliveryId: id })
    const v1 = saveMethodVersion(f.w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
    expect(() => previewMethodDraft(f.w, { draftPath: "../evil/draft.json", expectedDraftSHA256: "a".repeat(64) })).toThrow()
    expect(() => readMethodAsset(v1.packageId, v1.contentHash, "../etc/passwd")).toThrow()
  })

  test("T2-F12-5: MethodPackageService.forModel read & materialize preserve grantsExecution=false", async () => {
    const f = makeWorkspaceFixture()
    const { id } = makeFreeDelivery(f.w, f.threadId)
    const res = scaffoldMethodDraft(f.w, { deliveryId: id })
    const v1 = saveMethodVersion(f.w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
    const sel = selectMethodVersions(f.w, { expectedRevision: 0, packages: [{ packageId: v1.packageId, contentHash: v1.contentHash }] })
    const svc = new MethodPackageService(f.w)
    const ctx = { threadId: f.threadId, turnId: f.turnId, isCurrent: () => true }
    const readOut = (await svc.forModel({ action: "read", packageId: v1.packageId, contentHash: v1.contentHash, selectionRevision: sel.revision }, ctx)) as any
    expect(readOut.grantsExecution).toBe(false)
    const matOut = (await svc.forModel({ action: "materialize", packageId: v1.packageId, contentHash: v1.contentHash, selectionRevision: sel.revision }, ctx)) as any
    expect(matOut.grantsExecution).toBe(false)
    expect(existsSync(path.join(f.w.root, matOut.entrypoint))).toBe(true)
  })
})

// ============================================================================
// Tier 3 — Pairwise Cross-Feature Integrations (8 Gateway tests)
// ============================================================================

describe("Tier 3 — Pairwise Cross-Feature Integrations (Gateway)", () => {
  test("T3-01 (F1 x F3): >2 MiB wide-column panel (10-row x 82-extra-col 2-step pad_code + unit delta) passes summary() without state_limit", async () => {
    const f = makeWorkspaceFixture({ withMainSpec: false })
    const { ready, run } = await runSyntheticManagedPanel(f, {
      totalRows: 10,
      keptRows: 10,
      withPadStep: true,
      withUnitStep: true,
      extraWideCols: 82,
      colNamePad: 900,
      prettyPreview: true,
    })
    const expectedPreviewFile = path.join(f.w.inputs, ".ks-managed", run.runId, "expected-preview.json")
    expect(statSync(expectedPreviewFile).size).toBeGreaterThan(2 * 1024 * 1024)
    expect(ready.preview.final.statistics.units).toEqual({ status: "changed", count: 10, keys: ["y"] })
    const snap = await new ResearchStateService(f.w).summary(f.context)
    expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(16384)
    expect(snap.refs.find((r) => r.sourceId === `run:${run.runId}:receipt`)?.availability).toBe("available")
  }, 180_000)

  test("T3-04 (F1 x F6): >2 MiB panel ResearchStateSnapshot <= 16 KiB with qualityGate & [AWAITING_M2] workflowStage", async () => {
    const { f, res: { run } } = await getShared5kPanel()
    const expectedPreviewFile = path.join(f.w.inputs, ".ks-managed", run.runId, "expected-preview.json")
    expect(statSync(expectedPreviewFile).size).toBeGreaterThan(2 * 1024 * 1024)
    const snap = (await new ResearchStateService(f.w).summary(f.context)) as any
    expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(16384)
    expect(snap.qualityGate?.status).toBe("passed")
    if (!("workflowStage" in snap)) {
      awaitingMilestone("M2", "T3-04 (F1 x F6) ResearchStateSnapshot workflowStage", "ResearchStateService.summary() does not yet include workflowStage")
      return
    }
    expect(typeof snap.workflowStage).toBe("string")
  }, 240_000)

  test("T3-05 (F5 x F6): [AWAITING_M2] dynamic skill routing matches active workspace thread & stage-aware /state", async () => {
    const { dir, sources } = makeSkillSources("skill-t3-05", {
      "research-workflow": "---\nname: research-workflow\ndescription: 通用 research\n---\n# rw\n",
      "data-check": "---\nname: data-check\ndescription: 检查 data\n---\n# dc\n",
      did: "---\nname: did\ndescription: 双重差分 staggered\n---\n# did\n",
      iv: "---\nname: iv\ndescription: 工具变量 2sls\n---\n# iv\n",
    })
    const prod = captureProductSnapshot(path.join(dir, "product"), sources)
    const prevRouting = process.env.KILLSTATA_SKILL_ROUTING
    try {
      delete process.env.KILLSTATA_SKILL_ROUTING
      await withTestGateway(async ({ base, createWorkspace, getState }) => {
        const ws = await createWorkspace("T3-05")
        const stateJson = await getState(ws.id)
        const w = workspacePaths(ws.id)
        const instr = captureThreadInstructions(w, { query: "双重差分 staggered" } as any) as any
        prepareCodexHome(w, `${base}/v1`, { query: "双重差分 staggered" } as any)
        const materializedSkills = readdirSync(path.join(w.codexHome, "skills")).sort()
        expect(retrieveProductSkills({ directory: prod.directory, expectedDigest: prod.digest }, "双重差分").names).toContain("did")
        const routedDynamic =
          Array.isArray(instr.selectedSkills) &&
          instr.selectedSkills.includes("did") &&
          !instr.selectedSkills.includes("iv") &&
          instr.selectedSkills.length <= materializedSkills.length &&
          materializedSkills.includes("did") &&
          !materializedSkills.includes("iv") &&
          !materializedSkills.includes("rdd")
        if (!("workflowStage" in stateJson) || !("selectedSkills" in instr) || !routedDynamic) {
          awaitingMilestone("M2", "T3-05 (F5 x F6)", "stage-aware /state and production skill routing metadata (selectedSkills/materializedSkills) pending M2")
          return
        }
        expect(typeof stateJson.workflowStage).toBe("string")
        expect(materializedSkills).toContain("did")
        expect(materializedSkills).not.toContain("iv")
      })
    } finally {
      if (prevRouting === undefined) delete process.env.KILLSTATA_SKILL_ROUTING
      else process.env.KILLSTATA_SKILL_ROUTING = prevRouting
    }
  }, 60_000)

  test("T3-06 (F6 x F7): [AWAITING_M2] delivery stage triggers structured ledger validator & updates pendingValidators", async () => {
    const f = makeWorkspaceFixture()
    putJson(path.join(f.w.outputs, "main.result.json"), { schema_version: 2, label: "iv", dependent: "y", library: "linearmodels", model_class: "IV2SLS", spec: "y ~ [x ~ z]", vcov: { type: "HC1" }, nobs: 100, coefficients: { names: ["x"], estimate: [1.5], std_error: [0.2], p: [0.0] }, clusters: { variables: [], counts: {} }, fixed_effects: [] })
    putJson(path.join(f.w.outputs, "sample_flow.json"), { schema: "sample_flow", version: 1, name: "iv", startRows: 100, finalRows: 100, steps: [] })
    writeFileSync(path.join(f.w.outputs, "first_stage.txt"), "1234567890\n")
    const prev = process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
    process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = "refuse"
    try {
      const assessed = assessDelivery(f.w, f.threadId, { title: "IV", summary: "IV", method: { kind: "iv", implementation: "library", library: "linearmodels.IV2SLS", diagnostics: [{ name: "first_stage_f", file: "first_stage.txt" }] } }, ["main.result.json", "sample_flow.json", "first_stage.txt"])
      const snap = (await new ResearchStateService(f.w).summary(f.context)) as any
      if (assessed.ledger.method?.diagnostics.find((d) => d.name === "first_stage_f")?.present === true || !("pendingValidators" in snap)) {
        awaitingMilestone("M2", "T3-06 (F6 x F7)", "structured ledger validator & ResearchState pendingValidators pending M2")
        return
      }
      expect(assessed.problems.length).toBeGreaterThan(0)
      expect(Array.isArray(snap.pendingValidators)).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
      else process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = prev
    }
  })

  test("T3-07 (F7 x F9): runtime oracle VerificationService & VerificationReport pair with structured ledger diagnostic JSON", async () => {
    const f = makeWorkspaceFixture()
    putJson(path.join(f.w.outputs, "main.result.json"), { schema_version: 2, label: "iv", dependent: "y", library: "linearmodels", model_class: "IV2SLS", spec: "y ~ [x ~ z]", vcov: { type: "HC1" }, nobs: 100, coefficients: { names: ["x"], estimate: [1.5], std_error: [0.2], p: [0.0] }, clusters: { variables: [], counts: {} }, fixed_effects: [] })
    putJson(path.join(f.w.outputs, "sample_flow.json"), { schema: "sample_flow", version: 1, name: "iv", startRows: 100, finalRows: 100, steps: [] })
    putJson(path.join(f.w.outputs, "first_stage.json"), { schema: "diagnostic", kind: "first_stage_f", firstStageFStat: 17.55, passed: true })
    putJson(path.join(f.w.outputs, "overid.json"), { schema: "diagnostic", kind: "overid_or_exclusion", stat: 0.2, p: 0.65 })
    const assessed = assessDelivery(f.w, f.threadId, { title: "IV", summary: "IV", method: { kind: "iv", implementation: "library", library: "linearmodels.IV2SLS", diagnostics: [{ name: "first_stage_f", file: "first_stage.json" }, { name: "overid_or_exclusion", file: "overid.json" }] } }, ["main.result.json", "sample_flow.json", "first_stage.json", "overid.json"])
    expect(assessed.problems).toEqual([])
    expect(assessed.ledger.method?.diagnostics.find((d) => d.name === "first_stage_f")?.present).toBe(true)

    const ivRows = ["y,x,z"]
    for (let i = 0; i < 40; i++) {
      const zVal = (i % 5) - 2 + (i % 3 === 0 ? 0.4 : -0.2)
      const uVal = (i % 4) - 1.5
      const epsVal = ((i % 7) - 3) * 0.25 + (i % 2 === 0 ? 0.15 : -0.15)
      const xVal = 1.5 * zVal + 0.3 * uVal
      const yVal = 1.0 + 2.0 * xVal + 0.5 * uVal + epsVal
      ivRows.push(`${yVal.toFixed(6)},${xVal.toFixed(6)},${zVal.toFixed(6)}`)
    }
    const ivCsvPath = path.join(f.w.inputs, "iv.csv")
    writeFileSync(ivCsvPath, ivRows.join("\n") + "\n")
    const ivExecDir = path.join(f.w.outputs, "iv-exec")
    mkdirSync(ivExecDir, { recursive: true })
    const ivSpec = {
      dependentVar: "y",
      treatmentVar: "x",
      covariates: [],
      instrumentVars: ["z"],
      covariance: "robust",
      instrumentJustification: "synthetic e2e instrument",
    }
    const ivProc = spawnSync(
      paths.python,
      [
        "-P",
        "-c",
        `import json, sys; from killstata_econometrics_engine.protocol import handle_request; res = handle_request(json.loads(sys.argv[1])); assert res['ok'], res; print(json.dumps(res['result']['payload']))`,
        JSON.stringify({
          protocol_version: 1,
          request_id: "t3-07-iv",
          operation: "execute",
          payload: { method_id: "iv_2sls", data_path: ivCsvPath, output_dir: ivExecDir, arguments: ivSpec },
        }),
      ],
      {
        cwd: paths.engine,
        env: { ...process.env, PYTHONPATH: path.join(paths.engine, "src"), PYTHONDONTWRITEBYTECODE: "1" },
        encoding: "utf8",
        timeout: 60_000,
      },
    )
    expect(ivProc.status).toBe(0)
    const ivPayload = JSON.parse(ivProc.stdout)
    const ivResRel = path.relative(f.w.outputs, ivPayload.resultPath).split(path.sep).join("/")
    const ivResSha = sha(readFileSync(ivPayload.resultPath))
    const svc = new VerificationService(f.w, execRealOracle)
    const ivOracleRecord = await svc.verifyOracle(f.threadId, {
      method: "iv_2sls",
      dataPath: "inputs/iv.csv",
      resultPath: `outputs/${ivResRel}`,
      expectedResultSHA256: ivResSha,
      spec: ivSpec,
      checks: ["row_permutation", "ols_scale"],
    })
    expect(ivOracleRecord.oracleId).toBe("builtin-iv-2sls-v1")
    expect(ivOracleRecord.report.executionOutcome).toBe("completed")
    expect(ivOracleRecord.report.diagnostics.some((d) => d.name === "weak_instrument" && d.status === "matched")).toBe(true)
    expect(ivOracleRecord.report.items.filter((i) => i.scope === "coefficient").length).toBeGreaterThan(0)
    expect(ivOracleRecord.report.items.filter((i) => i.scope === "coefficient").every((i) => i.status === "matched")).toBe(true)
    expect(ivOracleRecord.report.items.filter((i) => i.scope === "inference").length).toBeGreaterThan(0)
    expect(ivOracleRecord.report.items.filter((i) => i.scope === "inference").every((i) => i.status === "matched")).toBe(true)
    expect(ivOracleRecord.report.items.filter((i) => i.scope === "invariant")).toHaveLength(2)
    expect(ivOracleRecord.report.items.filter((i) => i.scope === "invariant").every((i) => i.status === "matched")).toBe(true)

    const ivPolicy = ORACLE_POLICIES["builtin-iv-2sls-v1"]
    const parsed = parseVerificationReport(Buffer.from(JSON.stringify(ivOracleRecord.report)), {
      verificationId: ivOracleRecord.report.verificationId,
      workspaceId: f.wsId,
      threadId: f.threadId,
      runId: ivOracleRecord.report.runId,
      resultSHA256: ivResSha,
      specSHA256: ivOracleRecord.report.specSHA256,
      verifierSHA256: ivOracleRecord.report.verifier.codeSHA256,
      oracleSHA256: ivPolicy.sha256,
    }, { oracleId: "builtin-iv-2sls-v1" })
    expect(parsed.oracle.id).toBe("builtin-iv-2sls-v1")
    expect(() =>
      parseVerificationReport(Buffer.from(JSON.stringify(ivOracleRecord.report)), {
        verificationId: ivOracleRecord.report.verificationId,
        workspaceId: f.wsId,
        threadId: f.threadId,
        runId: ivOracleRecord.report.runId,
        resultSHA256: ivResSha,
        specSHA256: ivOracleRecord.report.specSHA256,
        verifierSHA256: ivOracleRecord.report.verifier.codeSHA256,
        oracleSHA256: "0".repeat(64),
      }, { oracleId: "builtin-iv-2sls-v1" }),
    ).toThrow()
  }, 180_000)

  test("T3-09 (F9 x F12): scaffolded method package + verifyMethodArtifactWithOracle runtime verification", async () => {
    const f = makeWorkspaceFixture({ withMainSpec: false })
    const { id: deliveryId } = makeFreeDelivery(f.w, f.threadId)
    const scaffolded = scaffoldMethodDraft(f.w, { deliveryId })
    const preview = previewMethodDraft(f.w, { draftPath: scaffolded.draftPath, expectedDraftSHA256: scaffolded.sha256 })
    expect(preview.draft.inputContract.requiredColumns).toEqual(["y", "treat", "firm", "year"])
    const saved = saveMethodVersion(f.w, { draftPath: scaffolded.draftPath, expectedDraftSHA256: scaffolded.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
    expect(saved.revision).toBe(1)

    const { resSha256 } = writeFreeOlsOracleFixture(f.w)
    expect(supportsRuntimeOracle({ id: "ols-free", version: "1" })).toBe(true)
    expect(supportsRuntimeOracle(preview.draft.validatorRef)).toBe(false)
    const svc = new VerificationService(f.w, execRealOracle)
    const oracleRecord = await verifyMethodArtifactWithOracle(
      svc,
      f.threadId,
      { id: "ols-free", version: "1" },
      {
        dataPath: "inputs/ols.csv",
        resultPath: "outputs/ols.result.json",
        expectedResultSHA256: resSha256,
        spec: { dependent: "y", explanatory: ["x"] },
        checks: ["row_permutation", "ols_scale"],
      },
    )
    expect(oracleRecord.method).toBe("free_ols")
    expect(oracleRecord.oracleId).toBe("builtin-free-ols-v1")
    expect(oracleRecord.report.executionOutcome).toBe("completed")
    expect(svc.readOracle(f.threadId, oracleRecord.report.verificationId)).toEqual(oracleRecord)
    expect(svc.listOracles(f.threadId)).toHaveLength(1)
    await expect(
      verifyMethodArtifactWithOracle(
        svc,
        f.threadId,
        { id: "unsupported-validator", version: "1" },
        {
          dataPath: "inputs/ols.csv",
          resultPath: "outputs/ols.result.json",
          expectedResultSHA256: resSha256,
          spec: { dependent: "y", explanatory: ["x"] },
          checks: ["row_permutation"],
        },
      ),
    ).rejects.toMatchObject({ code: "method_check_invalid" })
  }, 90_000)

  test("T3-11 (F4 x F11): quality-gate & unconfirmed xlsx 409 + turn outcomes flow into GET /diagnostics & export without private cell leak", async () => {
    let modelCalls = 0
    await withTestUpstream(
      () => {
        modelCalls++
        return Response.json({ error: "unexpected" }, { status: 500 })
      },
      async () => {
        await withTestGateway(async ({ base, headers, createWorkspace, createThread }) => {
          const ws = await createWorkspace("T3-11")
          const thread = await createThread(ws.id, { profile: "managed" })
          const w = workspacePaths(ws.id)

          // Real F4 execution: unconfirmed xlsx blocks POST /turns with 409 inputs_unconfirmed, unlocks via PUT /read-spec, plus evaluateDataQualityGate check
          const xlsxBytes = Buffer.from("synthetic-xlsx-t3-11")
          writeFileSync(path.join(w.inputs, "unconfirmed.xlsx"), xlsxBytes)
          const res409 = await fetch(`${base}/api/workspaces/${ws.id}/threads/${thread.id}/turns`, {
            method: "POST",
            headers,
            body: JSON.stringify({ text: "开始回归分析" }),
          })
          expect(res409.status).toBe(409)
          expect(await res409.json()).toMatchObject({ code: "inputs_unconfirmed", files: ["unconfirmed.xlsx"] })

          putJson(path.join(w.inputs, ".ks-meta", "unconfirmed.xlsx.profile.json"), {
            sha256: sha(xlsxBytes),
            sheets: [{ name: "Sheet1", rows: 20, cols: 3 }],
            warnings: [],
          })
          const putRes = await fetch(`${base}/api/workspaces/${ws.id}/files/inputs/unconfirmed.xlsx/read-spec`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ sheet: "Sheet1", headerRows: 1, nameRow: 1, footerRows: 0 }),
          })
          expect(putRes.status).toBe(200)
          expect((await putRes.json()).state.status).toBe("confirmed")

          const gateSpec = parseMainSpec({
            dependent: "y",
            explanatory: ["x"],
            sample: "t3-11",
            inference: "iid",
            identification: "test",
            execution: { reads: [{ name: "a", inputName: "unconfirmed.xlsx" }], steps: [], data: "a", model: { vcov: "iid" } },
          })
          const gateBlocked = evaluateDataQualityGate({
            w,
            spec: gateSpec,
            preview: {
              reads: [],
              steps: [],
              final: {
                proof: { rows: 0 },
                statistics: { columns: [{ name: "y", logicalType: "numeric", missing: 0, nonFinite: 0, uniqueNonMissing: 0 }], keys: [] },
              },
            } as any,
          })
          expect(gateBlocked.blocked).toBe(true)

          mkdirSync(path.join(w.root, "outcomes"), { recursive: true })
          writeFileSync(
            path.join(w.root, "outcomes", `${thread.id}.jsonl`),
            JSON.stringify({ at: 1, threadId: thread.id, turnId: null, kind: "delivery_refused", privateCell: "CELL_VALUE_SECRET_999", pathLeak: "/Users/alice/cell.csv" }) + "\n",
          )
          const diagRes = await fetch(`${base}/api/workspaces/${ws.id}/threads/${thread.id}/diagnostics`, { headers })
          expect(diagRes.status).toBe(200)
          const diagJson = await diagRes.json()
          const expRes = await fetch(`${base}/api/workspaces/${ws.id}/threads/${thread.id}/diagnostics/export`, {
            method: "POST",
            headers,
            body: JSON.stringify({ snapshotId: diagJson.snapshotId }),
          })
          expect(expRes.status).toBe(200)
          const expJson = await expRes.json()
          const serialized = JSON.stringify(expJson)
          expect(serialized).not.toContain("CELL_VALUE_SECRET_999")
          expect(serialized).not.toContain("/Users/alice/cell.csv")
          expect(serialized).not.toContain(ws.id)
          expect(modelCalls).toBe(0)
        })
      },
    )
  }, 60_000)

  test("T3-12 (F5 x F12): dynamic skill retrieval + materialized method package preserve grantsExecution=false", async () => {
    const { dir, sources } = makeSkillSources("skill-t3-12", {
      "research-workflow": "---\nname: research-workflow\ndescription: 通用 research\n---\n# rw\n",
      "data-check": "---\nname: data-check\ndescription: 检查 data\n---\n# dc\n",
      did: "---\nname: did\ndescription: 双重差分 policy\n---\n# did\n",
    })
    const prod = captureProductSnapshot(path.join(dir, "product"), sources)
    const skills = retrieveProductSkills({ directory: prod.directory, expectedDigest: prod.digest }, "双重差分")
    expect(skills.names).toContain("did")

    const f = makeWorkspaceFixture()
    const { id } = makeFreeDelivery(f.w, f.threadId)
    const draft = scaffoldMethodDraft(f.w, { deliveryId: id })
    const saved = saveMethodVersion(f.w, { draftPath: draft.draftPath, expectedDraftSHA256: draft.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
    const sel = selectMethodVersions(f.w, { expectedRevision: 0, packages: [{ packageId: saved.packageId, contentHash: saved.contentHash }] })
    const mat = (await new MethodPackageService(f.w).forModel(
      { action: "materialize", packageId: saved.packageId, contentHash: saved.contentHash, selectionRevision: sel.revision },
      { threadId: f.threadId, turnId: f.turnId, isCurrent: () => true },
    )) as any
    expect(mat.grantsExecution).toBe(false)
  })
})
