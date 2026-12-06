// 真实Bun HTTP与method-packages草稿脚手架测试；脚手架阶段禁止启动子进程、自动保存或启用。
import { afterAll, expect, spyOn, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as childProcess from "node:child_process"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { Delivery, MethodPackageDraft } from "../../../packages/contract/src"

const ROOT = path.resolve(import.meta.dir, "../../..")
const originalData = process.env.KILLSTATA_DATA_DIR
mkdirSync(path.join(ROOT, ".cache"), { recursive: true })
const data = mkdtempSync(path.join(ROOT, ".cache/method-scaffold-"))
process.env.KILLSTATA_DATA_DIR = data

const realBunSpawnSync = Bun.spawnSync
let spawned = 0
const poison = () => { spawned++; throw Error("UNEXPECTED_CHILD_PROCESS") }
const spies = [
  spyOn(childProcess, "spawn").mockImplementation(poison),
  spyOn(childProcess, "spawnSync").mockImplementation(poison),
  spyOn(Bun, "spawn").mockImplementation(poison),
  spyOn(Bun, "spawnSync").mockImplementation(poison),
]

const { paths } = await import("../src/config")
const { startGateway } = await import("../src/http")
const { createWorkspace, workspacePaths } = await import("../src/workspaces")
const { hasSecretAssignment, listMethodDrafts, listMethodPackages, materializeMethodVersion, MethodPackageError, parseMethodDraft, prepareMethodPackageShare, previewMethodDraft, readMethodSelection, sanitizeDraftText, saveMethodVersion, scaffoldMethodDraft, selectMethodVersions } = await import("../src/method-packages")
const managedRunModule = await import("../src/managed-run")

const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")

afterAll(async () => {
  await g.closeMethodChecks()
  for (const w of g.workers.values()) await w.stopAndWait()
  g.dropEventStreams(); g.stop()
  for (const s of spies) s.mockRestore()
  if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData
})

function writeFreeDelivery(w: ReturnType<typeof workspacePaths>, opts: { estimation?: boolean; includeEntry?: boolean; secretInCode?: boolean } = {}) {
  const { estimation = true, includeEntry = true, secretInCode = false } = opts
  const id = randomUUID(), threadId = randomUUID()
  const filesDir = path.join(w.deliveries, id, "files")
  mkdirSync(filesDir, { recursive: true })

  const analysis = [
    secretInCode ? "# Source path: /Users/alice/private/secret.csv sk-TEST_SECRET_0123456789abcdef" : "# Clean estimation script",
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
  const files: Delivery["files"] = []
  if (includeEntry) {
    writeFileSync(path.join(filesDir, "analysis.py"), analysis)
    files.push({ path: "analysis.py", size: Buffer.byteLength(analysis), sha256: sha(analysis), role: "code" })
  }
  const resText = JSON.stringify(mainResult)
  writeFileSync(path.join(filesDir, "main_result.json"), resText)
  files.push({ path: "main_result.json", size: Buffer.byteLength(resText), sha256: sha(resText), role: "result" })

  const delivery: Delivery = {
    id,
    threadId,
    title: secretInCode ? "研究交付 /Users/alice/data.csv sk-TEST_SECRET_0123456789abcdef" : "DID 基准估计",
    summary: "双向固定效应主规格估计交付。",
    createdAt: 1000,
    files,
    verification: "unverified",
    entrypoint: includeEntry ? "analysis.py" : undefined,
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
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
  return { id, threadId, delivery }
}

test("自由 Python 交付脚手架提取契约/依赖/脱敏并通过 preview 与 save，不执行且不自动启用", () => {
  const ws = createWorkspace("自由脚手架"), w = workspacePaths(ws.id)
  const { id } = writeFreeDelivery(w, { secretInCode: true })
  const res = scaffoldMethodDraft(w, { deliveryId: id })

  expect(res.schema).toBe("killstata_method_draft_scaffold")
  expect(res.version).toBe(1)
  expect(res.workspaceId).toBe(ws.id)
  expect(res.deliveryId).toBe(id)
  expect(res.draftPath).toMatch(/^method-drafts\/delivery-[a-f0-9]{8}\/draft\.json$/)

  const draftRaw = readFileSync(path.join(w.outputs, res.draftPath))
  const parsed: MethodPackageDraft = parseMethodDraft(draftRaw)
  expect(parsed).toEqual(res.draft)
  expect(parsed.inputContract.requiredColumns).toEqual(["y", "treat", "firm", "year"])
  expect(parsed.inputContract.uniqueKeys).toEqual([["firm", "year"]])
  expect(parsed.dependencies).toEqual({ numpy: "2.1.0", pandas: "2.2.3", pyfixest: "0.27.0" })
  expect(parsed.resultAdapter).toEqual({ kind: "killstata_result_v2", path: null })
  expect(parsed.limitations.some(l => l.includes("包内自检未运行") && l.includes("尚未独立核验"))).toBe(true)

  const serialized = JSON.stringify(parsed)
  expect(serialized).not.toContain("/Users/alice")
  expect(serialized).not.toContain("sk-TEST_SECRET")
  expect(serialized).not.toContain(ws.id)

  // Every pinned file sha256/bytes matches disk
  const dir = path.dirname(path.join(w.outputs, res.draftPath))
  for (const f of parsed.files) {
    const content = readFileSync(path.join(dir, f.path))
    expect(content.length).toBe(f.bytes)
    expect(sha(content)).toBe(f.sha256)
  }

  // Discovered by listMethodDrafts & previewMethodDraft
  const drafts = listMethodDrafts(w)
  expect(drafts).toContainEqual({ path: res.draftPath, sha256: res.sha256, bytes: res.bytes })
  const preview = previewMethodDraft(w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256 })
  expect(preview.draft).toEqual(parsed)

  // Store & selection untouched before explicit save
  expect(listMethodPackages()).toEqual([])
  expect(readMethodSelection(w).revision).toBe(0)

  // Explicit save works cleanly (passes privateLiteral & schema checks)
  const saved = saveMethodVersion(w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
  expect(saved.revision).toBe(1)
  expect(readMethodSelection(w).revision).toBe(0)

  // Repeated scaffold never overwrites existing draft files
  const res2 = scaffoldMethodDraft(w, { deliveryId: id })
  expect(res2.draftPath).not.toBe(res.draftPath)
  expect(res2.draftPath).toMatch(/^method-drafts\/delivery-[a-f0-9]{8}-2\/draft\.json$/)
  expect(readFileSync(path.join(w.outputs, res.draftPath)).equals(draftRaw)).toBe(true)
  expect(spawned).toBe(0)
})

test("POST /scaffold HTTP 路由遵守认证/Origin/Host/查询校验、非估计拒绝与 abort 安全", async () => {
  const ws = createWorkspace("HTTP脚手架"), w = workspacePaths(ws.id)
  const good = writeFreeDelivery(w)
  const nonEst = writeFreeDelivery(w, { estimation: false })
  const noEntry = writeFreeDelivery(w, { includeEntry: false })
  const route = `${base}/api/workspaces/${ws.id}/method-packages/scaffold`

  // Auth / Origin / Host / Query / Method checks
  expect((await fetch(route, { method: "POST", body: JSON.stringify({ deliveryId: good.id }) })).status).toBe(403)
  expect((await fetch(route, { method: "POST", headers: { origin: base }, body: JSON.stringify({ deliveryId: good.id }) })).status).toBe(401)
  expect((await fetch(route, { method: "POST", headers: { ...headers, origin: "https://evil.invalid" }, body: JSON.stringify({ deliveryId: good.id }) })).status).toBe(403)
  expect((await fetch(route, { method: "POST", headers: { ...headers, host: "evil.invalid" }, body: JSON.stringify({ deliveryId: good.id }) })).status).toBe(403)
  expect((await fetch(route + "?x=1", { method: "POST", headers, body: JSON.stringify({ deliveryId: good.id }) })).status).toBe(400)
  expect((await fetch(route, { method: "GET", headers })).status).toBe(405)

  // Invalid / duplicate / oversize body rejected
  expect((await fetch(route, { method: "POST", headers, body: JSON.stringify({ deliveryId: "not-uuid" }) })).status).toBe(400)
  expect((await fetch(route, { method: "POST", headers, body: `{"deliveryId":"${good.id}","deliveryId":"${good.id}"}` })).status).toBe(400)
  expect((await fetch(route, { method: "POST", headers, body: JSON.stringify({ deliveryId: good.id, pad: "x".repeat(17 * 1024) }) })).status).toBe(413)

  // Missing & non-applicable deliveries rejected
  expect((await fetch(route, { method: "POST", headers, body: JSON.stringify({ deliveryId: randomUUID() }) })).status).toBe(404)
  expect((await fetch(route, { method: "POST", headers, body: JSON.stringify({ deliveryId: nonEst.id }) })).status).toBe(422)
  expect((await fetch(route, { method: "POST", headers, body: JSON.stringify({ deliveryId: noEntry.id }) })).status).toBe(422)

  // Valid scaffold HTTP 201
  const ok = await fetch(route, { method: "POST", headers, body: JSON.stringify({ deliveryId: good.id }) })
  expect(ok.status).toBe(201)
  const payload = await ok.json()
  expect(payload.schema).toBe("killstata_method_draft_scaffold")
  expect(existsSync(path.join(w.outputs, payload.draftPath))).toBe(true)

  // Symlink in outputs/method-drafts rejected
  const draftsDir = path.join(w.outputs, "method-drafts")
  const firstChild = readdirSync(draftsDir)[0]!
  symlinkSync(path.join(draftsDir, firstChild), path.join(draftsDir, `delivery-${good.id.slice(0, 8)}-999`), "dir")
  // Normal scaffold still doesn't traverse symlink; symlinked deliveries file rejected
  const linkDeliveryId = randomUUID()
  symlinkSync(path.join(w.deliveries, good.id + ".json"), path.join(w.deliveries, linkDeliveryId + ".json"))
  expect((await fetch(route, { method: "POST", headers, body: JSON.stringify({ deliveryId: linkDeliveryId }) })).status).toBe(400)

  // Aborted HTTP request rejects with 409 method_changed
  const { handleMethodPackageHTTP } = await import("../src/method-package-http")
  const controller = new AbortController()
  let complete!: () => void
  const reqBody = JSON.stringify({ deliveryId: good.id })
  const stream = new ReadableStream<Uint8Array>({
    start(output) {
      output.enqueue(Buffer.from(reqBody.slice(0, 1)))
      complete = () => { controller.abort(); output.enqueue(Buffer.from(reqBody.slice(1))); output.close() }
    },
  })
  const abortReq = new Request(`${base}/api/workspaces/${ws.id}/method-packages/scaffold`, { method: "POST", body: stream, signal: controller.signal })
  const pending = handleMethodPackageHTTP(abortReq, new URL(abortReq.url), w)
  complete()
  const abortedRes = await pending
  expect(abortedRes?.status).toBe(409)
  expect(await abortedRes!.json()).toHaveProperty("code", "method_changed")
  expect(spawned).toBe(0)
})

test("受管 AR-F 交付生成完整 4 角色参数与 validatorRef，零子进程执行", async () => {
  const { paths } = await import("../src/config")
  const { captureThreadInstructions } = await import("../src/codex-home")
  const { bindThreadInstructions } = await import("../src/instruction-snapshots")
  const { confirmMainSpec, parseMainSpec } = await import("../src/ledger")
  const { prepareDataChangePreview } = await import("../src/data-changes")
  const { runManagedExecution } = await import("../src/managed-run")
  const { createDelivery } = await import("../src/delivery")

  const oldEngine = paths.engine
  const fakeEngine = path.join(data, "fake-engine")
  mkdirSync(path.join(fakeEngine, "src/killstata_econometrics_engine"), { recursive: true })
  writeFileSync(path.join(fakeEngine, "pyproject.toml"), "[project]\nname='scaffold-arci-fixture'\n")
  writeFileSync(path.join(fakeEngine, "requirements.lock"), "# protocol fixture\n")
  writeFileSync(path.join(fakeEngine, "src/killstata_econometrics_engine/managed_execution.py"), "# never run\n")
  paths.engine = fakeEngine

  try {
    const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v !== null && typeof v === "object" ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
    const doc = (v: any) => Buffer.from(JSON.stringify(v) + "\n")
    const frame = (raw: Buffer) => { const len = Buffer.alloc(8); len.writeBigUInt64BE(BigInt(raw.length)); return Buffer.concat([len, raw]) }
    const fingerprint = (mapping: (string | null)[][], components: any[]) => {
      const missing = components.map(() => 0), rows = mapping.map(row => Buffer.concat(row.map((id, i) => id === null ? (missing[i]++, frame(Buffer.from("n"))) : frame(Buffer.concat([Buffer.from("s"), frame(Buffer.from(id))])))))
      const identity = { schema: "killstata_lineage_fingerprint", version: 1, components }, header = frame(Buffer.from(canonical({ ...identity, physical_count: rows.length })))
      const digest = (domain: string, values: Buffer[]) => sha(Buffer.concat([Buffer.from(domain + "\0"), header, ...values.map(frame)]))
      return { ...identity, physical_count: rows.length, missing_counts: missing, ordered_hash: digest("KillStata.lineage.ordered.v1", rows), set_hash: digest("KillStata.lineage.set.v1", [...rows].sort(Buffer.compare)), row_ids: rows.map(row => "lineage:v1:" + sha(Buffer.concat([Buffer.from("KillStata.lineage.row.v1\0"), frame(Buffer.from(canonical(identity))), frame(row)]))) }
    }
    const wVec = [-1, -1, -1, -1, 1, 1, 1, 1], zVec = [-1, -1, 1, 1, -1, -1, 1, 1], uVec = [-1, 1, -1, 1, -1, 1, -1, 1]
    const xVec = zVec.map((v, i) => 2 * v + uVec[i]!), yVec = xVec.map((v, i) => 0.5 * v + wVec[i]! * zVec[i]! + 0.25 * uVec[i]!)
    const values = { y: yVec, x: xVec, z: zVec, w: wVec }

    const ws = createWorkspace("受管AR-F脚手架"), w = workspacePaths(ws.id), threadId = randomUUID()
    bindThreadInstructions(w, threadId, captureThreadInstructions(w))
    writeFileSync(path.join(w.inputs, "data.csv"), "y,x,z,w\n" + values.y.map((_, i) => [values.y[i], values.x[i], values.z[i], values.w[i]].join(",")).join("\n") + "\n")
    const spec = parseMainSpec({
      dependent: "y", explanatory: ["x"], controls: ["w"], sample: "合成8行", fixedEffects: [], clusterBy: [],
      inference: "同方差经典AR-F完整95%集合", identification: "受管AR-F夹具",
      execution: { version: 1, reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { engine: "killstata.ar_f@1", intercept: true, alpha: 0.05, instrument: "z", missing: "error" } },
    })
    const scope = { threadId, turnId: randomUUID(), mode: "default" as const, modeDeveloperInstructionsSHA256: sha("default"), isCurrent: () => true }
    const preview = await prepareDataChangePreview(w, spec, scope, async (command) => {
      const manifest = command[command.indexOf("--manifest") + 1]!, output = command[command.indexOf("--output") + 1]!
      const run = JSON.parse(readFileSync(manifest, "utf8")), prepared = JSON.parse(readFileSync(path.join(path.dirname(manifest), "manifest.json"), "utf8"))
      const input = prepared.inputs[0], n = 8, versions = { pandas: "2.2.3", numpy: "2.1.0" }
      const effective = { schema: "killstata_effective_read_spec", version: 1, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "last", footerRows: 0, sourcePositionBase: 1, versions }
      const readSha256 = sha(Buffer.concat([Buffer.from("KillStata.read-spec.v1\0"), frame(Buffer.from(canonical(effective)))])), namespace = sha(Buffer.concat([Buffer.from("KillStata.read-namespace.v1\0"), Buffer.from(input.sha256, "hex"), Buffer.from(readSha256, "hex")]))
      const sourcePositions = Array.from({ length: n }, (_, i) => i + 2), column = "__ks_managed_row_a", components = [{ column, source_ref: "a", namespace }], mapping = sourcePositions.map(p => [`row:v2:${namespace}:${p}`]), lineage = fingerprint(mapping, components)
      const state = {
        proof: { schema: "killstata_frame_proof", version: 1, rows: n, columns: [...Object.keys(values).map(name => ({ name, dtype: "float64" })), { name: column, dtype: "string" }], contentHash: sha("matrix"), lineage },
        mapping,
        statistics: { scope: "full_frame", rows: n, columns: Object.entries(values).map(([name, col], index) => { const counts = new Map<number, number>(); for (const v of col) counts.set(v, (counts.get(v) ?? 0) + 1); return { index, name, pandasDtype: "float64", logicalType: "numeric", observed: n, missing: 0, nonFinite: 0, uniqueNonMissing: counts.size, constant: counts.size === 1, leadingZeroRetainedCount: 0, numeric: { n, arithmetic: "float64", min: Math.min(...col), q25: null, median: null, q75: null, max: Math.max(...col), mean: col.reduce((a, b) => a + b, 0) / n, std: null }, topValues: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([value, count]) => ({ type: "number", value, truncated: false, count })) } }), keys: [], duplicateRows: 0, duplicateExcessRows: 0, units: { status: "unknown", count: null, keys: null } },
      }
      const receipt = { source: "data.csv", sha256: input.sha256, confirmedByUser: false, fromCache: false, rows: n, cols: 4, sourcePositions, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "last", footerRows: 0, versions, effectiveReadSpec: effective, rowIdentity: { version: 2, column, namespace, readSha256, evidence: "declared" } }
      mkdirSync(output, { recursive: true })
      writeFileSync(path.join(output, "preview.observed.json"), doc({ schema: "killstata_managed_preview_observations", version: 1, workspaceId: run.workspaceId, threadId: run.threadId, turnId: run.turnId, preparedRunId: run.preparedRunId, codeSHA256: run.codeSHA256, preview: { schema: "killstata_data_change_preview", version: 1, status: "ready", algorithmVersion: 1, plan: run.spec.execution, planHash: sha(canonical(run.spec.execution)), implementation: { algorithm: "managed_data_preview", algorithmVersion: 1, ...versions }, reads: [{ name: "a", inputName: "data.csv", receipt, state }], steps: [], final: state, error: null } }))
      return { exitCode: 0, timedOut: false, stdout: "ok", stderr: "" }
    })
    const decision = confirmMainSpec(w, threadId, "approved", spec, preview.binding)
    const completed = await runManagedExecution(w, scope, decision.id, async (command) => {
      const manifest = command[command.indexOf("--manifest") + 1]!, output = command[command.indexOf("--output") + 1]!
      const run = JSON.parse(readFileSync(manifest, "utf8")), p = JSON.parse(readFileSync(path.join(path.dirname(manifest), "expected-preview.json"), "utf8")).preview, previewRaw = doc(p)
      const numeric = { schema: "killstata_ar_f_result", version: 1, nobs: 8, alpha: 0.05, dfn: 1, dfd: 5, confidenceSet: { intervals: [{ lower: -1, upper: 2, lowerClosed: true, upperClosed: true }] } }
      const roles = { dependent: "y", endogenous: "x", instrument: "z", control: "w" }, header = { roles, rows: 8, columns: Object.values(roles), dtype: "float64-le" }, bytes = Buffer.alloc(8 * 4 * 8)
      let offset = 0; for (let i = 0; i < 8; i++) for (const name of Object.values(roles)) { bytes.writeDoubleLE((values as any)[name][i], offset); offset += 8 }
      const fit = { schema: "killstata_managed_ar_f_observations", version: 1, entrypoint: "fit_managed_ar_f", roles, parameters: { alpha: 0.05, intercept: true, homoskedastic: true, missing: "error" }, input: structuredClone(p.final.proof.lineage), expected: structuredClone(p.final.proof.lineage), actual: structuredClone(p.final.proof.lineage), input_mapping: structuredClone(p.final.mapping), used_mapping: structuredClone(p.final.mapping), used_positions: Array.from({ length: 8 }, (_, i) => i), dropped_positions: [], physical_count: 8, matrix_sha256: sha(Buffer.concat([Buffer.from("KillStata.ar-f-matrix.v1\0"), frame(Buffer.from(canonical(header))), bytes])), result: numeric }
      const result = doc(numeric)
      const observed = { schema: "killstata_managed_execution_observations", version: 3, resultKind: "arci", workspaceId: run.workspaceId, threadId: run.threadId, turnId: run.turnId, runId: run.runId, specId: run.specId, specRevision: run.specRevision, codeSHA256: run.codeSHA256, reads: p.reads.map(({ state: _s, ...r }: any) => r), steps: [], fit, result: { path: "model.result.json", sha256: sha(result), bytes: result.length }, preview: { path: "data.preview.observed.json", sha256: sha(previewRaw), bytes: previewRaw.length }, environment: { python: "3.12.13", numpy: "2.1.0", pandas: "2.2.3", scipy: "1.14.1" } }
      mkdirSync(output, { recursive: true })
      writeFileSync(path.join(output, "model.result.json"), result)
      writeFileSync(path.join(output, "model.result.csv"), "lower,upper,lowerClosed,upperClosed\n-1.0,2.0,true,true\n")
      writeFileSync(path.join(output, "run.observed.json"), doc(observed))
      writeFileSync(path.join(output, "data.preview.observed.json"), previewRaw)
      return { exitCode: 0, timedOut: false, stdout: "ok", stderr: "" }
    })

    const delivery = await createDelivery(w, threadId, {
      title: "受管AR-F估计",
      summary: "弱工具变量检验",
      files: completed.artifacts.map(a => a.path),
      runId: completed.runId,
      mainResult: completed.result.path,
      method: { kind: "iv", implementation: "library", library: "killstata.ar_f" },
    })

    const res = scaffoldMethodDraft(w, { deliveryId: delivery.id })
    expect(res.draft.validatorRef).toEqual({ id: "ar-f-synthetic", version: "1" })
    expect(res.draft.resultAdapter).toEqual({ kind: "json", path: null })
    expect(res.draft.inputContract.requiredColumns).toEqual(["y", "x", "w", "z"])
    expect(Object.keys(res.draft.parameters).sort()).toEqual(["alpha", "control", "dependent", "endogenous", "homoskedastic", "instrument", "intercept", "missing"])
    expect(res.draft.dependencies).toEqual({ numpy: "2.1.0", pandas: "2.2.3", scipy: "1.14.1" })
    const saved = saveMethodVersion(w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
    expect(saved.revision).toBe(1)
    expect(spawned).toBe(0)
  } finally {
    paths.engine = oldEngine
  }
}, 60_000)

function runPythonDraft(draftDir: string, scriptName: string) {
  const proc = realBunSpawnSync({ cmd: [paths.python, scriptName], cwd: draftDir, stdout: "pipe", stderr: "pipe" })
  const stdout = Buffer.from(proc.stdout).toString("utf8")
  const stderr = Buffer.from(proc.stderr).toString("utf8")
  expect({ scriptName, exitCode: proc.exitCode, stderr }).toEqual({ scriptName, exitCode: 0, stderr: "" })
  return stdout
}

function assertPythonAstAll(items: Array<{ label: string; code: string; allowSyntaxWarning?: boolean }>) {
  if (items.length === 0) return
  const proc = realBunSpawnSync({
    cmd: [
      paths.python,
      "-c",
      [
        "import ast, json, sys, warnings",
        "items = json.loads(sys.stdin.buffer.read().decode('utf-8'))",
        "errors = []",
        "for item in items:",
        "    with warnings.catch_warnings():",
        "        warnings.simplefilter('ignore' if item.get('allowSyntaxWarning') else 'error', SyntaxWarning)",
        "        try:",
        "            ast.parse(item['code'])",
        "        except (SyntaxError, SyntaxWarning) as exc:",
        "            errors.append({'label': item['label'], 'msg': str(exc)})",
        "if errors:",
        "    sys.stderr.write(json.dumps(errors, ensure_ascii=False))",
        "    sys.exit(1)",
      ].join("\n"),
    ],
    stdin: Buffer.from(JSON.stringify(items), "utf8"),
    stdout: "pipe",
    stderr: "pipe",
  })
  expect({ exitCode: proc.exitCode, stderr: Buffer.from(proc.stderr).toString("utf8") }).toEqual({ exitCode: 0, stderr: "" })
}

function measureMinMs(run: () => void, trials = 3): number {
  let minMs = Infinity
  for (let i = 0; i < trials; i++) {
    const start = performance.now()
    run()
    minMs = Math.min(minMs, performance.now() - start)
  }
  return minMs
}

function assertLinearScaling(
  build: (n: number) => string,
  verify: (input: string) => void,
  opts: { max100Ms?: number; max400Ms?: number; max1600Ms?: number; maxRatio?: number; minBaseMs?: number; trials?: number } = {},
) {
  const max100Ms = opts.max100Ms ?? 1000
  const max400Ms = opts.max400Ms ?? 1500
  const max1600Ms = opts.max1600Ms ?? max400Ms * 4
  const maxRatio = opts.maxRatio ?? 10
  const minBaseMs = opts.minBaseMs ?? 5
  const trials = opts.trials ?? 3

  // Warm all code paths invoked by `verify` (both hasSecretAssignment & sanitizeDraftText) on this exact shape
  verify(build(2_000))

  const s25 = build(25_000)
  const s100 = build(100_000)
  let t25 = Infinity
  let t100 = Infinity
  for (let i = 0; i < trials; i++) {
    const t25Start = performance.now()
    verify(s25)
    t25 = Math.min(t25, performance.now() - t25Start)

    const t100Start = performance.now()
    verify(s100)
    t100 = Math.min(t100, performance.now() - t100Start)
  }
  expect(t100).toBeLessThan(max100Ms)
  expect(t100).toBeLessThan(Math.max(t25, minBaseMs) * maxRatio)

  // Prevent sub-5ms baselines from masking sparse O(n^2) blowups under the minBaseMs floor
  if (t25 < minBaseMs) {
    const s400 = build(400_000)
    const t400 = measureMinMs(() => verify(s400), trials)
    expect(t400).toBeLessThan(max400Ms)
    expect(t400).toBeLessThan(Math.max(t100, minBaseMs) * maxRatio)
    if (t100 < minBaseMs || t400 < minBaseMs * maxRatio) {
      const s1600 = build(1_600_000)
      const t1600 = measureMinMs(() => verify(s1600), trials)
      expect(t1600).toBeLessThan(max1600Ms)
      expect(t1600).toBeLessThan(Math.max(t400, minBaseMs) * maxRatio)
      if (t400 < minBaseMs) {
        const s6400 = build(6_400_000)
        const t6400 = measureMinMs(() => verify(s6400), trials)
        expect(t6400).toBeLessThan(max1600Ms * 4)
        expect(t6400).toBeLessThan(Math.max(t1600, minBaseMs) * maxRatio)
      }
    }
  }
}

test("AR-F 脚手架生成的 check.py 与 example.py 在有/无 controls 时均可直接被 Python 执行", async () => {
  const { captureThreadInstructions } = await import("../src/codex-home")
  const { bindThreadInstructions } = await import("../src/instruction-snapshots")
  const { confirmMainSpec, parseMainSpec } = await import("../src/ledger")
  const { prepareDataChangePreview } = await import("../src/data-changes")
  const { runManagedExecution } = managedRunModule
  const { createDelivery } = await import("../src/delivery")

  const oldEngine = paths.engine
  const fakeEngine = path.join(data, "fake-engine-arf-py")
  mkdirSync(path.join(fakeEngine, "src/killstata_econometrics_engine"), { recursive: true })
  writeFileSync(path.join(fakeEngine, "pyproject.toml"), "[project]\nname='scaffold-arf-py'\n")
  writeFileSync(path.join(fakeEngine, "requirements.lock"), "# protocol fixture\n")
  writeFileSync(path.join(fakeEngine, "src/killstata_econometrics_engine/managed_execution.py"), "# never run\n")
  paths.engine = fakeEngine

  try {
    const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v !== null && typeof v === "object" ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
    const doc = (v: any) => Buffer.from(JSON.stringify(v) + "\n")
    const frame = (raw: Buffer) => { const len = Buffer.alloc(8); len.writeBigUInt64BE(BigInt(raw.length)); return Buffer.concat([len, raw]) }
    const fingerprint = (mapping: (string | null)[][], components: any[]) => {
      const missing = components.map(() => 0), rows = mapping.map(row => Buffer.concat(row.map((id, i) => id === null ? (missing[i]++, frame(Buffer.from("n"))) : frame(Buffer.concat([Buffer.from("s"), frame(Buffer.from(id))])))))
      const identity = { schema: "killstata_lineage_fingerprint", version: 1, components }, header = frame(Buffer.from(canonical({ ...identity, physical_count: rows.length })))
      const digest = (domain: string, values: Buffer[]) => sha(Buffer.concat([Buffer.from(domain + "\0"), header, ...values.map(frame)]))
      return { ...identity, physical_count: rows.length, missing_counts: missing, ordered_hash: digest("KillStata.lineage.ordered.v1", rows), set_hash: digest("KillStata.lineage.set.v1", [...rows].sort(Buffer.compare)), row_ids: rows.map(row => "lineage:v1:" + sha(Buffer.concat([Buffer.from("KillStata.lineage.row.v1\0"), frame(Buffer.from(canonical(identity))), frame(row)]))) }
    }
    const wVec = [-1, -1, -1, -1, 1, 1, 1, 1], zVec = [-1, -1, 1, 1, -1, -1, 1, 1], uVec = [-1, 1, -1, 1, -1, 1, -1, 1]
    const xVec = zVec.map((v, i) => 2 * v + uVec[i]!), yVec = xVec.map((v, i) => 0.5 * v + wVec[i]! * zVec[i]! + 0.25 * uVec[i]!)
    const values = { y: yVec, x: xVec, z: zVec, w: wVec }

    const ws = createWorkspace("AR-F Python执行验证"), w = workspacePaths(ws.id), threadId = randomUUID()
    bindThreadInstructions(w, threadId, captureThreadInstructions(w))
    writeFileSync(path.join(w.inputs, "data.csv"), "y,x,z,w\n" + values.y.map((_, i) => [values.y[i], values.x[i], values.z[i], values.w[i]].join(",")).join("\n") + "\n")
    const spec = parseMainSpec({
      dependent: "y", explanatory: ["x"], controls: ["w"], sample: "合成8行", fixedEffects: [], clusterBy: [],
      inference: "同方差经典AR-F完整95%集合", identification: "受管AR-F执行验证",
      execution: { version: 1, reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { engine: "killstata.ar_f@1", intercept: true, alpha: 0.05, instrument: "z", missing: "error" } },
    })
    const scope = { threadId, turnId: randomUUID(), mode: "default" as const, modeDeveloperInstructionsSHA256: sha("default"), isCurrent: () => true }
    const preview = await prepareDataChangePreview(w, spec, scope, async (command) => {
      const manifest = command[command.indexOf("--manifest") + 1]!, output = command[command.indexOf("--output") + 1]!
      const run = JSON.parse(readFileSync(manifest, "utf8")), prepared = JSON.parse(readFileSync(path.join(path.dirname(manifest), "manifest.json"), "utf8"))
      const input = prepared.inputs[0], n = 8, versions = { pandas: "2.2.3", numpy: "2.1.0" }
      const effective = { schema: "killstata_effective_read_spec", version: 1, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "last", footerRows: 0, sourcePositionBase: 1, versions }
      const readSha256 = sha(Buffer.concat([Buffer.from("KillStata.read-spec.v1\0"), frame(Buffer.from(canonical(effective)))])), namespace = sha(Buffer.concat([Buffer.from("KillStata.read-namespace.v1\0"), Buffer.from(input.sha256, "hex"), Buffer.from(readSha256, "hex")]))
      const sourcePositions = Array.from({ length: n }, (_, i) => i + 2), column = "__ks_managed_row_a", components = [{ column, source_ref: "a", namespace }], mapping = sourcePositions.map(p => [`row:v2:${namespace}:${p}`]), lineage = fingerprint(mapping, components)
      const state = {
        proof: { schema: "killstata_frame_proof", version: 1, rows: n, columns: [...Object.keys(values).map(name => ({ name, dtype: "float64" })), { name: column, dtype: "string" }], contentHash: sha("matrix"), lineage },
        mapping,
        statistics: { scope: "full_frame", rows: n, columns: Object.entries(values).map(([name, col], index) => { const counts = new Map<number, number>(); for (const v of col) counts.set(v, (counts.get(v) ?? 0) + 1); return { index, name, pandasDtype: "float64", logicalType: "numeric", observed: n, missing: 0, nonFinite: 0, uniqueNonMissing: counts.size, constant: counts.size === 1, leadingZeroRetainedCount: 0, numeric: { n, arithmetic: "float64", min: Math.min(...col), q25: null, median: null, q75: null, max: Math.max(...col), mean: col.reduce((a, b) => a + b, 0) / n, std: null }, topValues: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([value, count]) => ({ type: "number", value, truncated: false, count })) } }), keys: [], duplicateRows: 0, duplicateExcessRows: 0, units: { status: "unknown", count: null, keys: null } },
      }
      const receipt = { source: "data.csv", sha256: input.sha256, confirmedByUser: false, fromCache: false, rows: n, cols: 4, sourcePositions, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "last", footerRows: 0, versions, effectiveReadSpec: effective, rowIdentity: { version: 2, column, namespace, readSha256, evidence: "declared" } }
      mkdirSync(output, { recursive: true })
      writeFileSync(path.join(output, "preview.observed.json"), doc({ schema: "killstata_managed_preview_observations", version: 1, workspaceId: run.workspaceId, threadId: run.threadId, turnId: run.turnId, preparedRunId: run.preparedRunId, codeSHA256: run.codeSHA256, preview: { schema: "killstata_data_change_preview", version: 1, status: "ready", algorithmVersion: 1, plan: run.spec.execution, planHash: sha(canonical(run.spec.execution)), implementation: { algorithm: "managed_data_preview", algorithmVersion: 1, ...versions }, reads: [{ name: "a", inputName: "data.csv", receipt, state }], steps: [], final: state, error: null } }))
      return { exitCode: 0, timedOut: false, stdout: "ok", stderr: "" }
    })
    const decision = confirmMainSpec(w, threadId, "approved", spec, preview.binding)
    const completed = await runManagedExecution(w, scope, decision.id, async (command) => {
      const manifest = command[command.indexOf("--manifest") + 1]!, output = command[command.indexOf("--output") + 1]!
      const run = JSON.parse(readFileSync(manifest, "utf8")), p = JSON.parse(readFileSync(path.join(path.dirname(manifest), "expected-preview.json"), "utf8")).preview, previewRaw = doc(p)
      const numeric = { schema: "killstata_ar_f_result", version: 1, nobs: 8, alpha: 0.05, dfn: 1, dfd: 5, confidenceSet: { intervals: [{ lower: -1, upper: 2, lowerClosed: true, upperClosed: true }] } }
      const roles = { dependent: "y", endogenous: "x", instrument: "z", control: "w" }, header = { roles, rows: 8, columns: Object.values(roles), dtype: "float64-le" }, bytes = Buffer.alloc(8 * 4 * 8)
      let offset = 0; for (let i = 0; i < 8; i++) for (const name of Object.values(roles)) { bytes.writeDoubleLE((values as any)[name][i], offset); offset += 8 }
      const fit = { schema: "killstata_managed_ar_f_observations", version: 1, entrypoint: "fit_managed_ar_f", roles, parameters: { alpha: 0.05, intercept: true, homoskedastic: true, missing: "error" }, input: structuredClone(p.final.proof.lineage), expected: structuredClone(p.final.proof.lineage), actual: structuredClone(p.final.proof.lineage), input_mapping: structuredClone(p.final.mapping), used_mapping: structuredClone(p.final.mapping), used_positions: Array.from({ length: 8 }, (_, i) => i), dropped_positions: [], physical_count: 8, matrix_sha256: sha(Buffer.concat([Buffer.from("KillStata.ar-f-matrix.v1\0"), frame(Buffer.from(canonical(header))), bytes])), result: numeric }
      const result = doc(numeric)
      const observed = { schema: "killstata_managed_execution_observations", version: 3, resultKind: "arci", workspaceId: run.workspaceId, threadId: run.threadId, turnId: run.turnId, runId: run.runId, specId: run.specId, specRevision: run.specRevision, codeSHA256: run.codeSHA256, reads: p.reads.map(({ state: _s, ...r }: any) => r), steps: [], fit, result: { path: "model.result.json", sha256: sha(result), bytes: result.length }, preview: { path: "data.preview.observed.json", sha256: sha(previewRaw), bytes: previewRaw.length }, environment: { python: "3.12.13", numpy: "2.1.0", pandas: "2.2.3", scipy: "1.14.1" } }
      mkdirSync(output, { recursive: true })
      writeFileSync(path.join(output, "model.result.json"), result)
      writeFileSync(path.join(output, "model.result.csv"), "lower,upper,lowerClosed,upperClosed\n-1.0,2.0,true,true\n")
      writeFileSync(path.join(output, "run.observed.json"), doc(observed))
      writeFileSync(path.join(output, "data.preview.observed.json"), previewRaw)
      return { exitCode: 0, timedOut: false, stdout: "ok", stderr: "" }
    })

    const delivery = await createDelivery(w, threadId, {
      title: "受管AR-F执行验证",
      summary: "带controls与无controls执行校验",
      files: completed.artifacts.map(a => a.path),
      runId: completed.runId,
      mainResult: completed.result.path,
      method: { kind: "iv", implementation: "library", library: "killstata.ar_f" },
    })

    // 1. With controls: check.py uses Python True (not true) and runs cleanly
    const withCtrl = scaffoldMethodDraft(w, { deliveryId: delivery.id })
    expect(spawned).toBe(0)
    const withDir = path.dirname(path.join(w.outputs, withCtrl.draftPath))
    const withCheckSrc = readFileSync(path.join(withDir, "check.py"), "utf8")
    expect(withCheckSrc).toContain("True")
    expect(withCheckSrc).not.toContain(": true")
    runPythonDraft(withDir, "check.py")
    expect(runPythonDraft(withDir, "example.py")).toContain("killstata_ar_f_result")

    // 2. Without controls: control.default is None, method.py guards parameters.get('control'), check.py + example.py execute cleanly
    const origReceipt = managedRunModule.readCompletedManagedRun(w, completed.runId)!
    const noCtrlSpy = spyOn(managedRunModule, "readCompletedManagedRun").mockImplementation(() => {
      const cloned = structuredClone(origReceipt)
      cloned.spec.controls = []
      return cloned
    })
    try {
      const noCtrl = scaffoldMethodDraft(w, { deliveryId: delivery.id })
      expect(spawned).toBe(0)
      expect(noCtrl.draft.parameters.control?.default).toBeNull()
      expect(noCtrl.draft.inputContract.requiredColumns).toEqual(["y", "x", "z"])
      const noDir = path.dirname(path.join(w.outputs, noCtrl.draftPath))
      const noCheckSrc = readFileSync(path.join(noDir, "check.py"), "utf8")
      expect(noCheckSrc).toContain('"control": None')
      expect(noCheckSrc).not.toContain(": null")
      expect(noCheckSrc).not.toContain(": true")
      runPythonDraft(noDir, "check.py")
      expect(runPythonDraft(noDir, "example.py")).toContain("killstata_ar_f_result")
    } finally {
      noCtrlSpy.mockRestore()
    }
  } finally {
    paths.engine = oldEngine
  }
}, 60_000)

test("受管 feols 交付保留 pyfixest 依赖并可执行生成的 check.py 与 example.py", async () => {
  const { captureThreadInstructions } = await import("../src/codex-home")
  const { bindThreadInstructions } = await import("../src/instruction-snapshots")
  const { confirmMainSpec, parseMainSpec } = await import("../src/ledger")
  const { prepareDataChangePreview } = await import("../src/data-changes")
  const { runManagedExecution } = managedRunModule
  const { createDelivery } = await import("../src/delivery")

  const oldEngine = paths.engine
  const fakeEngine = path.join(data, "fake-engine-feols")
  mkdirSync(path.join(fakeEngine, "src/killstata_econometrics_engine"), { recursive: true })
  writeFileSync(path.join(fakeEngine, "pyproject.toml"), "[project]\nname='scaffold-feols-fixture'\n")
  writeFileSync(path.join(fakeEngine, "requirements.lock"), "# protocol fixture\n")
  writeFileSync(path.join(fakeEngine, "src/killstata_econometrics_engine/managed_execution.py"), "# never run\n")
  paths.engine = fakeEngine

  try {
    const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v !== null && typeof v === "object" ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
    const doc = (v: any) => Buffer.from(JSON.stringify(v) + "\n")
    const frame = (raw: Buffer) => { const len = Buffer.alloc(8); len.writeBigUInt64BE(BigInt(raw.length)); return Buffer.concat([len, raw]) }
    const fingerprint = (mapping: (string | null)[][], components: any[]) => {
      const missing = components.map(() => 0), rows = mapping.map(row => Buffer.concat(row.map((id, i) => id === null ? (missing[i]++, frame(Buffer.from("n"))) : frame(Buffer.concat([Buffer.from("s"), frame(Buffer.from(id))])))))
      const identity = { schema: "killstata_lineage_fingerprint", version: 1, components }, header = frame(Buffer.from(canonical({ ...identity, physical_count: rows.length })))
      const digest = (domain: string, values: Buffer[]) => sha(Buffer.concat([Buffer.from(domain + "\0"), header, ...values.map(frame)]))
      return { ...identity, physical_count: rows.length, missing_counts: missing, ordered_hash: digest("KillStata.lineage.ordered.v1", rows), set_hash: digest("KillStata.lineage.set.v1", [...rows].sort(Buffer.compare)), row_ids: rows.map(row => "lineage:v1:" + sha(Buffer.concat([Buffer.from("KillStata.lineage.row.v1\0"), frame(Buffer.from(canonical(identity))), frame(row)]))) }
    }

    const ws = createWorkspace("受管feols脚手架"), w = workspacePaths(ws.id), threadId = randomUUID()
    bindThreadInstructions(w, threadId, captureThreadInstructions(w))
    const rowsData = Array.from({ length: 8 }, (_, i) => [i % 2, Math.floor(i / 4), i + 1, 2 * (i + 1)])
    writeFileSync(path.join(w.inputs, "panel.csv"), "firm,year,x,y\n" + rowsData.map(r => r.join(",")).join("\n") + "\n")
    const spec = parseMainSpec({
      dependent: "y", explanatory: ["x"], controls: [], sample: "合成8行", fixedEffects: ["firm"], clusterBy: ["firm"],
      inference: "聚类型CRV1", identification: "双向固定效应",
      execution: { version: 1, reads: [{ name: "a", inputName: "panel.csv" }], steps: [], data: "a", model: { engine: "pyfixest.feols@0.60.0", vcov: "CRV1" } },
    })
    const scope = { threadId, turnId: randomUUID(), mode: "default" as const, modeDeveloperInstructionsSHA256: sha("default"), isCurrent: () => true }
    const preview = await prepareDataChangePreview(w, spec, scope, async (command) => {
      const manifest = command[command.indexOf("--manifest") + 1]!, output = command[command.indexOf("--output") + 1]!
      const run = JSON.parse(readFileSync(manifest, "utf8")), prepared = JSON.parse(readFileSync(path.join(path.dirname(manifest), "manifest.json"), "utf8"))
      const input = prepared.inputs[0], n = 8, versions = { pandas: "2.2.3", numpy: "2.1.0" }
      const effective = { schema: "killstata_effective_read_spec", version: 1, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "last", footerRows: 0, sourcePositionBase: 1, versions }
      const readSha256 = sha(Buffer.concat([Buffer.from("KillStata.read-spec.v1\0"), frame(Buffer.from(canonical(effective)))])), namespace = sha(Buffer.concat([Buffer.from("KillStata.read-namespace.v1\0"), Buffer.from(input.sha256, "hex"), Buffer.from(readSha256, "hex")]))
      const sourcePositions = Array.from({ length: n }, (_, i) => i + 2), column = "__ks_managed_row_a", components = [{ column, source_ref: "a", namespace }], mapping = sourcePositions.map(p => [`row:v2:${namespace}:${p}`]), lineage = fingerprint(mapping, components)
      const cols = { firm: rowsData.map(r => r[0]!), year: rowsData.map(r => r[1]!), x: rowsData.map(r => r[2]!), y: rowsData.map(r => r[3]!) }
      const state = {
        proof: { schema: "killstata_frame_proof", version: 1, rows: n, columns: [...Object.keys(cols).map(name => ({ name, dtype: "float64" })), { name: column, dtype: "string" }], contentHash: sha("matrix"), lineage },
        mapping,
        statistics: { scope: "full_frame", rows: n, columns: Object.entries(cols).map(([name, col], index) => { const counts = new Map<number, number>(); for (const v of col) counts.set(v, (counts.get(v) ?? 0) + 1); return { index, name, pandasDtype: "float64", logicalType: "numeric", observed: n, missing: 0, nonFinite: 0, uniqueNonMissing: counts.size, constant: counts.size === 1, leadingZeroRetainedCount: 0, numeric: { n, arithmetic: "float64", min: Math.min(...col), q25: null, median: null, q75: null, max: Math.max(...col), mean: col.reduce((a, b) => a + b, 0) / n, std: null }, topValues: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([value, count]) => ({ type: "number", value, truncated: false, count })) } }), keys: [], duplicateRows: 0, duplicateExcessRows: 0, units: { status: "unknown", count: null, keys: null } },
      }
      const receipt = { source: "panel.csv", sha256: input.sha256, confirmedByUser: false, fromCache: false, rows: n, cols: 4, sourcePositions, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "last", footerRows: 0, versions, effectiveReadSpec: effective, rowIdentity: { version: 2, column, namespace, readSha256, evidence: "declared" } }
      mkdirSync(output, { recursive: true })
      writeFileSync(path.join(output, "preview.observed.json"), doc({ schema: "killstata_managed_preview_observations", version: 1, workspaceId: run.workspaceId, threadId: run.threadId, turnId: run.turnId, preparedRunId: run.preparedRunId, codeSHA256: run.codeSHA256, preview: { schema: "killstata_data_change_preview", version: 1, status: "ready", algorithmVersion: 1, plan: run.spec.execution, planHash: sha(canonical(run.spec.execution)), implementation: { algorithm: "managed_data_preview", algorithmVersion: 1, ...versions }, reads: [{ name: "a", inputName: "panel.csv", receipt, state }], steps: [], final: state, error: null } }))
      return { exitCode: 0, timedOut: false, stdout: "ok", stderr: "" }
    })
    const decision = confirmMainSpec(w, threadId, "approved", spec, preview.binding)
    const completed = await runManagedExecution(w, scope, decision.id, async (command) => {
      const manifest = command[command.indexOf("--manifest") + 1]!, output = command[command.indexOf("--output") + 1]!
      const run = JSON.parse(readFileSync(manifest, "utf8")), p = JSON.parse(readFileSync(path.join(path.dirname(manifest), "expected-preview.json"), "utf8")).preview, previewRaw = doc(p)
      const declared = p.final.proof.lineage.components
      const column_map = [{ original: "y", internal: "ksv0" }, { original: "x", internal: "ksv1" }, { original: "firm", internal: "ksv2" }, { original: declared[0].column, internal: "ksv3" }]
      const extracted = {
        library: "pyfixest", library_version: "0.60.0", model_class: "Feols", spec: "ksv0 ~ ksv1 | ksv2", dependent: "ksv0",
        coefficients: { names: ["ksv1"], estimate: [2.0], std_error: [0.1], t: [20.0], p: [0.001], ci_low: [1.7], ci_high: [2.3] },
        vcov: { names: ["ksv1"], matrix: [[0.01]], type: "CRV", detail: "CRV1" },
        nobs: 8, df: { t_dist: 1, k: 1 }, fixed_effects: ["ksv2"], r2: 0.99, r2_within: 0.95, clusters: { variables: ["ksv2"], counts: { ksv2: 2 }, note: null },
      }
      const modelSpec = run.spec.execution.model
      const rolesObj = { dependent: "y", explanatory: ["x"], controls: [], fixedEffects: ["firm"], clusterBy: ["firm"] }
      const inference = { distribution: "t", df: 1, ci_level: 0.95, small_sample: true, library_config: { method: "feols", is_iv: false, vcov_detail: "CRV1", ssc: modelSpec.ssc } }
      const lineage = structuredClone(p.final.proof.lineage), mapping = structuredClone(p.final.mapping)
      const fit = {
        schema: "killstata_managed_fit_observations", version: 1, library: "pyfixest", library_version: "0.60.0", entrypoint: "fit_managed_feols",
        input: lineage, expected: structuredClone(lineage), actual: structuredClone(lineage),
        input_mapping: mapping, used_mapping: structuredClone(mapping),
        expected_positions: Array.from({ length: 8 }, (_, i) => i), used_positions: Array.from({ length: 8 }, (_, i) => i), dropped_positions: [],
        physical_count: 8, statistical_nobs: 8, column_map, term_map: [{ term: "ksv1", column: "x" }], dropped_terms: [], has_intercept: false,
        parameters: { ...rolesObj, model: modelSpec },
        extracted, inference,
      }
      const resultObj = {
        schema_version: 2, library: "pyfixest", library_version: "0.60.0", model_class: "Feols",
        spec: JSON.stringify(rolesObj), dependent: "y", label: null,
        coefficients: { names: [JSON.stringify("x")], estimate: [2.0], std_error: [0.1], t: [20.0], p: [0.001], ci_low: [1.7], ci_high: [2.3] },
        vcov: { names: [JSON.stringify("x")], matrix: [[0.01]], type: "CRV", detail: "CRV1" },
        nobs: 8, df: { t_dist: 1, k: 1 }, fixed_effects: ["firm"],
        clusters: { variables: ["firm"], counts: { firm: 2 }, note: null },
        sample: { nobs: 8, used_rows: 8, mask: null, mask_note: "full", index: Array.from({ length: 8 }, (_, i) => i) },
        r2: 0.99, r2_within: 0.95,
        environment: { python: "3.12.13", numpy: "2.1.0", pandas: "2.2.3", scipy: "1.14.1" },
        identity: { run_id: run.runId, spec_id: run.specId, spec_revision: 1, inputs: [{ source_ref: "a", content_sha256: p.reads[0].receipt.sha256, read_sha256: p.reads[0].receipt.rowIdentity.readSha256 }], code_sha256: run.codeSHA256 },
        analysis_sample: { count: 8, identity_columns: declared.map((c: any) => c.column), ordered_hash: lineage.ordered_hash, set_hash: lineage.set_hash, source_refs: ["a"], derivation_refs: ["run.observed.json"], alignment: "unknown", reason: "ok" },
        inference, evidence: { "": { source: "library_extracted", reason: null } },
      }
      const result = doc(resultObj)
      const observed = { schema: "killstata_managed_execution_observations", version: 2, workspaceId: run.workspaceId, threadId: run.threadId, turnId: run.turnId, runId: run.runId, specId: run.specId, specRevision: run.specRevision, codeSHA256: run.codeSHA256, reads: p.reads.map(({ state: _s, ...r }: any) => r), steps: [], fit, result: { path: "model.result.json", sha256: sha(result), bytes: result.length }, preview: { path: "data.preview.observed.json", sha256: sha(previewRaw), bytes: previewRaw.length } }
      mkdirSync(output, { recursive: true })
      writeFileSync(path.join(output, "model.result.json"), result)
      writeFileSync(path.join(output, "model.result.csv"), "term,estimate\nx,2.0\n")
      writeFileSync(path.join(output, "run.observed.json"), doc(observed))
      writeFileSync(path.join(output, "data.preview.observed.json"), previewRaw)
      return { exitCode: 0, timedOut: false, stdout: "ok", stderr: "" }
    })

    const delivery = await createDelivery(w, threadId, {
      title: "受管feols交付",
      summary: "固定效应模型",
      files: completed.artifacts.map(a => a.path),
      runId: completed.runId,
      mainResult: completed.result.path,
      method: { kind: "panel_fe", implementation: "library", library: "pyfixest" },
    })

    const res = scaffoldMethodDraft(w, { deliveryId: delivery.id })
    expect(spawned).toBe(0)
    expect(res.draft.tags).toEqual(["managed", "feols", "panel_fe"])
    expect(res.draft.dependencies).toEqual({ numpy: "2.1.0", pandas: "2.2.3", pyfixest: "0.60.0", scipy: "1.14.1" })
    const saved = saveMethodVersion(w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
    expect(saved.revision).toBe(1)

    const draftDir = path.dirname(path.join(w.outputs, res.draftPath))
    runPythonDraft(draftDir, "check.py")
    expect(runPythonDraft(draftDir, "example.py")).toContain("estimate")

    // Symlinked w.deliveries/<id> directory with hardlinked manifest.json (nlink === 2) must be rejected
    const extId = randomUUID()
    const extDir = path.join(data, "ext-delivery-" + extId)
    mkdirSync(extDir, { recursive: true })
    const extDelivery = { ...delivery, id: extId }
    const extManifest = path.join(extDir, "manifest.json")
    writeFileSync(extManifest, JSON.stringify(extDelivery, null, 2))
    linkSync(extManifest, path.join(w.deliveries, extId + ".json"))
    symlinkSync(extDir, path.join(w.deliveries, extId), "dir")
    expect(() => scaffoldMethodDraft(w, { deliveryId: extId })).toThrow(MethodPackageError)
    try { scaffoldMethodDraft(w, { deliveryId: extId }) } catch (e) { expect((e as InstanceType<typeof MethodPackageError>).code).toBe("method_invalid") }

    // Foreign hardlink (nlink === 2) with missing deliveries/<id>/manifest.json maps to method_invalid (not 503 method_unavailable)
    const foreignId = randomUUID()
    const otherFile = path.join(data, "foreign-" + foreignId + ".json")
    writeFileSync(otherFile, JSON.stringify({ ...delivery, id: foreignId }))
    linkSync(otherFile, path.join(w.deliveries, foreignId + ".json"))
    try {
      scaffoldMethodDraft(w, { deliveryId: foreignId })
      expect.unreachable("should reject foreign hardlink without manifest")
    } catch (e) {
      expect(e).toBeInstanceOf(MethodPackageError)
      expect((e as InstanceType<typeof MethodPackageError>).code).toBe("method_invalid")
    }
  } finally {
    paths.engine = oldEngine
  }
}, 60_000)

test("脚手架脱敏 api_key/access_token/裸file://、处理空白kind与emoji截断，且校验失败不留孤儿目录", () => {
  const ws = createWorkspace("边界与脱敏回归"), w = workspacePaths(ws.id)

  // 1. Redact api_key / access_token / secret_key / bare file:// + whitespace kind + emoji truncation
  const id = randomUUID(), threadId = randomUUID()
  const filesDir = path.join(w.deliveries, id, "files")
  mkdirSync(filesDir, { recursive: true })
  const code = [
    'api_key = "supersecret123"',
    "access_token: 'mysecrettoken99'",
    'secret_key="anothersecret999"',
    "uri = 'file://'",
    "import pandas as pd",
  ].join("\n")
  writeFileSync(path.join(filesDir, "analysis.py"), code)
  const mainResult = { schema_version: 2, library: "statsmodels", model_class: "OLS", dependent: "y", coefficients: { names: ["Intercept", "x"], estimate: [1, 2] }, nobs: 10 }
  writeFileSync(path.join(filesDir, "main_result.json"), JSON.stringify(mainResult))
  const emojiTitle = "a".repeat(119) + "😀" + "tail"
  const delivery: Delivery = {
    id,
    threadId,
    title: `${emojiTitle}`,
    summary: `api_key = "supersecret123" access_token: 'mysecrettoken99' uri='file://'`,
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(code), sha256: sha(code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(JSON.stringify(mainResult)), sha256: sha(JSON.stringify(mainResult)), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: {
      estimation: true,
      decisions: [],
      mainResult: "main_result.json",
      method: { kind: "   ", implementation: "handwritten", diagnostics: [], strictness: "flag" },
      checks: [],
    },
    inputs: [],
    environment: { python: "3.12.13", pandas: "2.2.3" },
  }
  writeFileSync(path.join(w.deliveries, id + ".json"), JSON.stringify(delivery))

  const res = scaffoldMethodDraft(w, { deliveryId: id })
  expect(res.draft.tags).toEqual(["scaffold", "python", "custom_python"])
  expect(Buffer.from(res.draft.name, "utf8").toString("utf8")).toBe(res.draft.name)
  expect(res.draft.name).toContain("😀")
  expect(res.draft.description).not.toContain("supersecret123")
  expect(res.draft.description).not.toContain("mysecrettoken99")
  expect(res.draft.description).not.toContain("fil[REDACTED_WIN_PATH]")
  expect(res.draft.description).toContain("[REDACTED_URI]")
  const refSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, res.draftPath)), "reference_analysis.py"), "utf8")
  expect(refSrc).toContain('"[MASK]"')
  expect(refSrc).toContain("[REDACTED_URI]")
  expect(refSrc).not.toContain("supersecret123")
  expect(refSrc).not.toContain("mysecrettoken99")
  expect(refSrc).not.toContain("anothersecret999")
  expect(refSrc).not.toContain("fil[REDACTED_WIN_PATH]")
  const saved = saveMethodVersion(w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
  expect(saved.revision).toBe(1)

  // Emoji truncation at method.kind (32 code points)
  const idEmojiKind = randomUUID()
  const filesDir2 = path.join(w.deliveries, idEmojiKind, "files")
  mkdirSync(filesDir2, { recursive: true })
  writeFileSync(path.join(filesDir2, "analysis.py"), "x = 1\n")
  const d2: Delivery = {
    ...delivery,
    id: idEmojiKind,
    title: 'api_key = "supersecret123"',
    files: [{ path: "analysis.py", size: 6, sha256: sha("x = 1\n"), role: "code" }],
    ledger: { estimation: true, decisions: [], method: { kind: "k".repeat(31) + "😀extra", implementation: "handwritten", diagnostics: [], strictness: "flag" }, checks: [] },
  }
  writeFileSync(path.join(w.deliveries, idEmojiKind + ".json"), JSON.stringify(d2))
  const resEmoji = scaffoldMethodDraft(w, { deliveryId: idEmojiKind })
  expect(resEmoji.draft.tags[2]).toBe("k".repeat(31) + "😀")
  expect(Buffer.from(resEmoji.draft.tags[2]!, "utf8").toString("utf8")).toBe(resEmoji.draft.tags[2])

  // 2. Failure during parseMethodDraft (e.g. >1000 requiredColumns -> method_limit) must leave zero orphan directories
  const idFail = randomUUID()
  const filesDir3 = path.join(w.deliveries, idFail, "files")
  mkdirSync(filesDir3, { recursive: true })
  writeFileSync(path.join(filesDir3, "analysis.py"), "x = 1\n")
  const hugeMain = { dependent: "y", coefficients: { names: Array.from({ length: 1005 }, (_, i) => `c${i}`), estimate: Array.from({ length: 1005 }, () => 1) } }
  const hugeText = JSON.stringify(hugeMain)
  writeFileSync(path.join(filesDir3, "main_result.json"), hugeText)
  const dFail: Delivery = {
    ...delivery,
    id: idFail,
    files: [
      { path: "analysis.py", size: 6, sha256: sha("x = 1\n"), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(hugeText), sha256: sha(hugeText), role: "result" },
    ],
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
  }
  writeFileSync(path.join(w.deliveries, idFail + ".json"), JSON.stringify(dFail))
  const beforeDirs = new Set(readdirSync(path.join(w.outputs, "method-drafts")))
  expect(() => scaffoldMethodDraft(w, { deliveryId: idFail })).toThrow(MethodPackageError)
  const afterDirs = new Set(readdirSync(path.join(w.outputs, "method-drafts")))
  expect(afterDirs).toEqual(beforeDirs)
  expect(afterDirs.has(`delivery-${idFail.slice(0, 8)}`)).toBe(false)
})

test("Tier 5 硬化：单列自由运行可运行 Python、Bearer JWT/含空格密钥脱敏与 512KiB 边界前后一致性", () => {
  const ws = createWorkspace("Tier5脚手架"), w = workspacePaths(ws.id)

  // 1. Single-column free run (only dependent column, no regressor column) produces runnable check.py & example.py
  const idSingle = randomUUID()
  const filesSingle = path.join(w.deliveries, idSingle, "files")
  mkdirSync(filesSingle, { recursive: true })
  const singleCode = "import pandas as pd\ndf = pd.DataFrame({'y': [1.0, 2.0, 3.0]})\n"
  const singleRes = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept"], estimate: [2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 3,
  })
  writeFileSync(path.join(filesSingle, "analysis.py"), singleCode)
  writeFileSync(path.join(filesSingle, "main_result.json"), singleRes)
  const dSingle: Delivery = {
    id: idSingle,
    threadId: randomUUID(),
    title: "单列自由运行",
    summary: "仅含因变量均值估计",
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(singleCode), sha256: sha(singleCode), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(singleRes), sha256: sha(singleRes), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }
  writeFileSync(path.join(w.deliveries, idSingle + ".json"), JSON.stringify(dSingle))
  const resSingle = scaffoldMethodDraft(w, { deliveryId: idSingle })
  const singleDir = path.dirname(path.join(w.outputs, resSingle.draftPath))
  runPythonDraft(singleDir, "check.py")
  expect(runPythonDraft(singleDir, "example.py")).toContain("'nobs': 50")
  const savedSingle = saveMethodVersion(w, { draftPath: resSingle.draftPath, expectedDraftSHA256: resSingle.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
  expect(savedSingle.revision).toBe(1)

  // 2A. Bearer JWT and quoted secrets containing spaces are redacted & rejected by privateLiteral if unredacted
  const idSecret = randomUUID()
  const filesSecret = path.join(w.deliveries, idSecret, "files")
  mkdirSync(filesSecret, { recursive: true })
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig12345678"
  const secretCode = [
    `# Authorization: Bearer ${jwt}`,
    'api_key = "my secret token 12345"',
    "access_token: 'another space secret 99'",
    "x = 1",
    "",
  ].join("\n")
  writeFileSync(path.join(filesSecret, "analysis.py"), secretCode)
  writeFileSync(path.join(filesSecret, "main_result.json"), singleRes)
  const dSecret: Delivery = {
    ...dSingle,
    id: idSecret,
    title: `Bearer ${jwt}`,
    summary: 'api_key = "my secret token 12345"',
    files: [
      { path: "analysis.py", size: Buffer.byteLength(secretCode), sha256: sha(secretCode), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(singleRes), sha256: sha(singleRes), role: "result" },
    ],
  }
  writeFileSync(path.join(w.deliveries, idSecret + ".json"), JSON.stringify(dSecret))
  const resSecret = scaffoldMethodDraft(w, { deliveryId: idSecret })
  const refSecret = readFileSync(path.join(path.dirname(path.join(w.outputs, resSecret.draftPath)), "reference_analysis.py"), "utf8")
  expect(refSecret).not.toContain(jwt)
  expect(refSecret).not.toContain("my secret token 12345")
  expect(refSecret).not.toContain("another space secret 99")
  expect(resSecret.draft.name).not.toContain(jwt)
  expect(resSecret.draft.description).not.toContain("my secret token 12345")
  expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...resSecret.draft, description: `Bearer ${jwt}` })))).toThrow(MethodPackageError)
  expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...resSecret.draft, description: 'api_key = "my secret token 12345"' })))).toThrow(MethodPackageError)

  // 2B. Valid 524,283-byte analysis.py containing /Users/a does not crash with late 413 after redaction expansion
  const idNearLimit = randomUUID()
  const filesNear = path.join(w.deliveries, idNearLimit, "files")
  mkdirSync(filesNear, { recursive: true })
  const nearPrefix = "# /Users/a\n"
  const nearCode = nearPrefix + "a".repeat(524_283 - Buffer.byteLength(nearPrefix))
  expect(Buffer.byteLength(nearCode)).toBe(524_283)
  writeFileSync(path.join(filesNear, "analysis.py"), nearCode)
  writeFileSync(path.join(filesNear, "main_result.json"), singleRes)
  const dNear: Delivery = {
    ...dSingle,
    id: idNearLimit,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(nearCode), sha256: sha(nearCode), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(singleRes), sha256: sha(singleRes), role: "result" },
    ],
  }
  writeFileSync(path.join(w.deliveries, idNearLimit + ".json"), JSON.stringify(dNear))
  const resNear = scaffoldMethodDraft(w, { deliveryId: idNearLimit })
  const nearDir = path.dirname(path.join(w.outputs, resNear.draftPath))
  const nearRef = readFileSync(path.join(nearDir, "reference_analysis.py"))
  expect(nearRef.length).toBeLessThanOrEqual(524_288)
  expect(nearRef.toString("utf8")).not.toContain("/Users/a")
  expect(previewMethodDraft(w, { draftPath: resNear.draftPath, expectedDraftSHA256: resNear.sha256 }).draft.files.some(f => f.path === "reference_analysis.py")).toBe(true)

  // Input genuinely exceeding 524,288 bytes still rejects with 413 method_limit without leaving orphan dir
  const idOver = randomUUID()
  const filesOver = path.join(w.deliveries, idOver, "files")
  mkdirSync(filesOver, { recursive: true })
  const overCode = "a".repeat(524_289)
  writeFileSync(path.join(filesOver, "analysis.py"), overCode)
  const dOver: Delivery = { ...dSingle, id: idOver, files: [{ path: "analysis.py", size: 524_289, sha256: sha(overCode), role: "code" }], ledger: { estimation: true, decisions: [], checks: [] } }
  writeFileSync(path.join(w.deliveries, idOver + ".json"), JSON.stringify(dOver))
  const beforeOverDirs = new Set(readdirSync(path.join(w.outputs, "method-drafts")))
  expect(() => scaffoldMethodDraft(w, { deliveryId: idOver })).toThrow(MethodPackageError)
  expect(new Set(readdirSync(path.join(w.outputs, "method-drafts")))).toEqual(beforeOverDirs)
}, 30_000)

test("Tier 5 硬化：脚手架脱敏并拦截 JSON/字典键、方括号环境变量赋值及转义引号密钥", () => {
  const ws = createWorkspace("Tier5密钥绕过防护"), w = workspacePaths(ws.id)
  const id = randomUUID()
  const filesDir = path.join(w.deliveries, id, "files")
  mkdirSync(filesDir, { recursive: true })
  const code = [
    'import os',
    'tok3 = "api_key=\\"secret_value_12345\\""',
    "tok4 = 'access_token=\\'escaped_single_999\\''",
    'tok5 = \'{"api_key": "json_secret_123456"}\'',
    'tok5b = "{\\"OPENAI_API_KEY\\": \\"escaped_json_secret\\"}"',
    'tok6 = \'env["OPENAI_API_KEY"] = "my_openai_key_12345"\'',
    'tok7 = \'os.environ[ "MY_SECRET_KEY" ] = "bracket_space_secret_1"\'',
    'headers = {"Content-Type": "application/json"}',
    'env_ref = os.environ["OPENAI_API_KEY"]',
    "x = 1",
    "",
  ].join("\n")
  const mainResult = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(filesDir, "analysis.py"), code)
  writeFileSync(path.join(filesDir, "main_result.json"), mainResult)
  const delivery: Delivery = {
    id,
    threadId: randomUUID(),
    title: "密钥脱敏测试",
    summary: '{"api_key": "summary_json_secret_1"}',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(code), sha256: sha(code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(mainResult), sha256: sha(mainResult), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }
  writeFileSync(path.join(w.deliveries, id + ".json"), JSON.stringify(delivery))

  const res = scaffoldMethodDraft(w, { deliveryId: id })
  const refSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, res.draftPath)), "reference_analysis.py"), "utf8")
  for (const leaked of [
    "secret_value_12345",
    "escaped_single_999",
    "json_secret_123456",
    "escaped_json_secret",
    "my_openai_key_12345",
    "bracket_space_secret_1",
    "summary_json_secret_1",
  ]) {
    expect(refSrc).not.toContain(leaked)
    expect(res.draft.description).not.toContain(leaked)
  }
  expect(refSrc).toContain('{"Content-Type": "application/json"}')
  expect(refSrc).toContain('os.environ["OPENAI_API_KEY"]')

  const saved = saveMethodVersion(w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
  expect(saved.revision).toBe(1)

  for (const bypass of [
    '{"api_key": "1234567890"}',
    'api_key=\\"secret_value_12345\\"',
    'env["OPENAI_API_KEY"] = "my_openai_key_12345"',
    'os.environ[ "MY_SECRET_KEY" ] = "bracket_space_secret_1"',
  ]) {
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: bypass })))).toThrow(MethodPackageError)
  }
})

test("Tier 5 硬化：脚手架脱敏并拦截三引号、Python前缀及内部转义引号/换行的密钥且无 ReDoS", () => {
  const ws = createWorkspace("Tier5三引号与转义密钥防护"), w = workspacePaths(ws.id)
  const id = randomUUID()
  const filesDir = path.join(w.deliveries, id, "files")
  mkdirSync(filesDir, { recursive: true })
  const code = [
    "import os",
    'a1 = """ignored"""',
    'api_key = """triple_dq_secret_12345"""',
    "secret_key = '''triple_sq_secret_12345'''",
    'api_key = """line1_triple\nsecret_line2_12345"""',
    'tok_tq = "api_key = \\"\\"\\"esc_triple_dq_sec_1\\"\\"\\""',
    'api_key = f"fstr_secret_12345"',
    'access_token = r"rstr_secret_12345"',
    'secret_key = b"bstr_secret_12345"',
    'api_key = rf"rfstr_secret_12345"',
    'api_key = fr"""frtriple_secret_12345"""',
    'api_key = "abc\\"inner_dq_secret_123"',
    "api_key = 'abc\\'inner_sq_secret_123'",
    'os.environ["API_KEY"] = "abc\\"bracket_esc_sec_1"',
    'tok = "api_key=\\"abc\\ndef_esc_secret_123\\""',
    'tok_inner = "api_key=\\"abc\\\\\\"inner_json_esc_sec\\""',
    'headers = {"Content-Type": "application/json"}',
    'env_ref = os.environ["OPENAI_API_KEY"]',
    'lookup = os.environ.get("API_KEY")',
    "normal_none = None",
    "x = 1",
    "",
  ].join("\n")
  const mainResult = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(filesDir, "analysis.py"), code)
  writeFileSync(path.join(filesDir, "main_result.json"), mainResult)
  const delivery: Delivery = {
    id,
    threadId: randomUUID(),
    title: "三引号与转义密钥脱敏测试",
    summary: 'api_key = f"""summary_fr_triple_secret_1"""',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(code), sha256: sha(code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(mainResult), sha256: sha(mainResult), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }
  writeFileSync(path.join(w.deliveries, id + ".json"), JSON.stringify(delivery))

  const res = scaffoldMethodDraft(w, { deliveryId: id })
  const refSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, res.draftPath)), "reference_analysis.py"), "utf8")
  for (const leaked of [
    "triple_dq_secret_12345",
    "triple_sq_secret_12345",
    "line1_triple",
    "secret_line2_12345",
    "esc_triple_dq_sec_1",
    "fstr_secret_12345",
    "rstr_secret_12345",
    "bstr_secret_12345",
    "rfstr_secret_12345",
    "frtriple_secret_12345",
    "inner_dq_secret_123",
    "inner_sq_secret_123",
    "bracket_esc_sec_1",
    "def_esc_secret_123",
    "inner_json_esc_sec",
    "summary_fr_triple_secret_1",
  ]) {
    expect(refSrc).not.toContain(leaked)
    expect(res.draft.description).not.toContain(leaked)
  }
  expect(refSrc).toContain('{"Content-Type": "application/json"}')
  expect(refSrc).toContain('os.environ["OPENAI_API_KEY"]')
  expect(refSrc).toContain('os.environ.get("API_KEY")')
  expect(refSrc).toContain("normal_none = None")

  const saved = saveMethodVersion(w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
  expect(saved.revision).toBe(1)

  for (const bypass of [
    'api_key = """triple_dq_secret_12345"""',
    "secret_key = '''triple_sq_secret_12345'''",
    'api_key = """line1_triple\nsecret_line2_12345"""',
    'tok_tq = "api_key = \\"\\"\\"esc_triple_dq_sec_1\\"\\"\\""',
    'api_key = f"fstr_secret_12345"',
    'access_token = r"rstr_secret_12345"',
    'secret_key = b"bstr_secret_12345"',
    'api_key = rf"rfstr_secret_12345"',
    'api_key = fr"""frtriple_secret_12345"""',
    'api_key = "abc\\"inner_dq_secret_123"',
    "api_key = 'abc\\'inner_sq_secret_123'",
    'os.environ["API_KEY"] = "abc\\"bracket_esc_sec_1"',
    'tok = "api_key=\\"abc\\ndef_esc_secret_123\\""',
    'tok_inner = "api_key=\\"abc\\\\\\"inner_json_esc_sec\\""',
  ]) {
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: bypass })))).toThrow(MethodPackageError)
  }

  for (const benign of [
    'headers = {"Content-Type": "application/json"}',
    'env_ref = os.environ["OPENAI_API_KEY"]',
    'api_key = """[MASK]"""',
    'api_key = f"[MASK]"',
    "normal_none = None",
  ]) {
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: benign })))
    expect(parsed.description).toBe(benign)
  }

  // ReDoS checks: 50KB/75KB/100KB adversarial inputs complete in O(n) CPU time (< 500ms pure sanitize/parse), separate from full-FS scaffold (fsyncSync x6 + preview, < 2000ms)
  for (const wSample of ['api_key = """' + 'api_key = "\n'.repeat(16), 'api_key = f"{' + "a".repeat(128)]) {
    hasSecretAssignment(wSample)
    sanitizeDraftText(wSample)
  }
  for (const redosPayload of [
    'api_key = """' + " ".repeat(50_000),
    'api_key = """' + '"a'.repeat(25_000),
    'api_key = "' + "a\\\\".repeat(25_000), // 75KB ("a\\" is 3 chars x 25,000)
    'api_key = "' + "\\n".repeat(25_000),
    'tok = "api_key=\\"' + "\\\\n".repeat(25_000), // 75KB ("\\n" is 3 chars x 25,000)
    'api_key = """' + 'api_key = "\n'.repeat(8_000), // ~96KB mixed unclosed triple/single quotes
    'api_key = f"{' + "a".repeat(100_000), // 100KB unclosed f-string brace
  ]) {
    const tSanMs = measureMinMs(() => {
      const sanitized = sanitizeDraftText(redosPayload)
      expect(typeof sanitized).toBe("string")
      expect(hasSecretAssignment(sanitized)).toBe(false)
    })
    expect(tSanMs).toBeLessThan(500)

    const draftSliceJson = Buffer.from(JSON.stringify({ ...res.draft, description: redosPayload.slice(0, 15_000) }))
    const tParseMs = measureMinMs(() => {
      // Note: text maximum is 16000 for description, so test parseMethodDraft with 15KB slice & scaffold with full 50KB-100KB code
      const parsed = parseMethodDraft(draftSliceJson)
      expect(parsed.schema).toBe("killstata_method_draft")
    })
    expect(tParseMs).toBeLessThan(500)

    const idRedos = randomUUID()
    const filesRedos = path.join(w.deliveries, idRedos, "files")
    mkdirSync(filesRedos, { recursive: true })
    writeFileSync(path.join(filesRedos, "analysis.py"), redosPayload)
    writeFileSync(path.join(filesRedos, "main_result.json"), mainResult)
    const dRedos: Delivery = {
      ...delivery,
      id: idRedos,
      files: [
        { path: "analysis.py", size: Buffer.byteLength(redosPayload), sha256: sha(redosPayload), role: "code" },
        { path: "main_result.json", size: Buffer.byteLength(mainResult), sha256: sha(mainResult), role: "result" },
      ],
    }
    writeFileSync(path.join(w.deliveries, idRedos + ".json"), JSON.stringify(dRedos))
    const t1 = performance.now()
    const resRedos = scaffoldMethodDraft(w, { deliveryId: idRedos })
    expect(resRedos.schema).toBe("killstata_method_draft_scaffold")
    expect(performance.now() - t1).toBeLessThan(2000)
  }
}, 30_000)

test("Tier 5 对抗硬化：转义尾随反斜杠、异引号嵌套、JSON转义、续行、类型注解/海象/括号拼接、PEP701 f-string 与路径转义定界", () => {
  const ws = createWorkspace("Tier5-R23对抗扫描"), w = workspacePaths(ws.id)
  const id = randomUUID()
  const filesDir = path.join(w.deliveries, id, "files")
  mkdirSync(filesDir, { recursive: true })

  const advLines = [
    "import os",
    "from typing import Optional",
    "next_stmt = 'ok'",
    'd = {"k": "v"}',
    'tok_dq_sq = "api_key=\\"abc\\\\\\"\'def_adv_secret_123\\""',
    'tok_dq_nl = "api_key=\\"abc\\\\\\"\ndef_adv_secret_456\\""',
    "tok_sq_dq = 'api_key=\\'abc\\\\\\'\"def_adv_secret_789\\''",
    'tok_trail_bs = "api_key=\\"esc_trail_bs_2\\\\\\\\\\" + next_stmt"',
    'tok_unesc_dq = \'api_key = \\"abc"inner_unesc_dq_1\\"\'',
    'tok_unesc_sq = "api_key = \\\'abc\'inner_unesc_sq_1\\\'"',
    'tok_unesc_tq = \'api_key = \\"\\"\\"abc"inner_tunesc_1\\"\\"\\"\'',
    'tok_json_sq = \'{"api_key": "abc\\\\"def_secret_123"}\'',
    'api_key = "abc\\\ndef_linecont_secret_123"',
    'api_key = \\\n  "outer_linecont_secret_123"',
    'api_key: str = "typed_assign_sec_1"',
    'api_key: Optional[str] = ("typed_opt_sec_1")',
    'api_key := "walrus_sec_1"',
    'api_key = ("paren_wrapped_sec_1")',
    'api_key = (\n  "paren_multiline_sec_1"\n)',
    'api_key = ("part1_" "part2_sec")',
    'api_key = "part1_" + "part2_sec"',
    'api_key = f"sk_{d["k"]}_12345"',
    'tok_path_esc = "p = \\"/Users/alice/f\\""',
    'tok_win_esc = "p = \\"C:\\\\\\\\Users\\\\\\\\a\\\\\\\\f\\""',
    'tok_uri_esc = "u = \\"file:///Users/alice/f\\""',
    'win_ok = "C:\\\\Users\\\\alice\\\\file.csv"',
    'headers = {"Content-Type": "application/json"}',
    'env_ref = os.environ["OPENAI_API_KEY"]',
    'lookup_get = os.environ.get("API_KEY")',
    'lookup_env = os.getenv("API_KEY")',
    "normal_none = None",
    "api_key: Optional[str] = None",
    'description = """This is a benign docstring"""',
    'if api_key: foo = "benign_123"',
    "# Don't leak",
    "",
  ]
  const code = advLines.join("\n")
  const mainResult = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(filesDir, "analysis.py"), code)
  writeFileSync(path.join(filesDir, "main_result.json"), mainResult)

  const summaryAdv = [
    'tok = "api_key=\\"abc\\\\\\"\'def_adv_secret_123\\""',
    'api_key: str = "typed_assign_sec_1"',
    'api_key := "walrus_sec_1"',
    'api_key = f"sk_{d["k"]}_12345"',
  ].join(" ; ")

  const delivery: Delivery = {
    id,
    threadId: randomUUID(),
    title: "R23对抗扫描测试",
    summary: summaryAdv,
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(code), sha256: sha(code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(mainResult), sha256: sha(mainResult), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }
  writeFileSync(path.join(w.deliveries, id + ".json"), JSON.stringify(delivery))

  const res = scaffoldMethodDraft(w, { deliveryId: id })
  const refSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, res.draftPath)), "reference_analysis.py"), "utf8")

  const leakedSecrets = [
    "def_adv_secret_123",
    "def_adv_secret_456",
    "def_adv_secret_789",
    "esc_trail_bs_2",
    "inner_unesc_dq_1",
    "inner_unesc_sq_1",
    "inner_tunesc_1",
    "def_secret_123",
    "def_linecont_secret_123",
    "outer_linecont_secret_123",
    "typed_assign_sec_1",
    "typed_opt_sec_1",
    "walrus_sec_1",
    "paren_wrapped_sec_1",
    "paren_multiline_sec_1",
    "part2_sec",
    "_12345",
  ]
  for (const leaked of leakedSecrets) {
    expect(refSrc).not.toContain(leaked)
  }
  for (const leakedDesc of ["def_adv_secret_123", "typed_assign_sec_1", "walrus_sec_1", "_12345"]) {
    expect(res.draft.description).not.toContain(leakedDesc)
  }

  // Exact structural preservation: trailing tail after esc_trail_bs_2 & escaped closing quotes around paths
  expect(refSrc).toContain('tok_trail_bs = "api_key=\\"[MASK]\\" + next_stmt"')
  expect(refSrc).toContain('tok_path_esc = "p = \\"[REDACTED_PATH]\\""')
  expect(refSrc).toContain('tok_win_esc = "p = \\"[REDACTED_WIN_PATH]\\""')
  expect(refSrc).toContain('tok_uri_esc = "u = \\"[REDACTED_URI]\\""')
  expect(refSrc).toContain('win_ok = "[REDACTED_WIN_PATH]"')

  // Benign preservation
  for (const benignLine of [
    'headers = {"Content-Type": "application/json"}',
    'env_ref = os.environ["OPENAI_API_KEY"]',
    'lookup_get = os.environ.get("API_KEY")',
    'lookup_env = os.getenv("API_KEY")',
    "normal_none = None",
    "api_key: Optional[str] = None",
    'description = """This is a benign docstring"""',
    'if api_key: foo = "benign_123"',
    "# Don't leak",
  ]) {
    expect(refSrc).toContain(benignLine)
  }

  // Save + Share must succeed on sanitized draft and contain zero leaks
  const saved = saveMethodVersion(w, { draftPath: res.draftPath, expectedDraftSHA256: res.sha256, packageId: null, expectedRevision: 0, expectedContentHash: null })
  expect(saved.revision).toBe(1)
  const share = prepareMethodPackageShare(saved.packageId, saved.contentHash)
  const shareText = share.raw.toString("utf8")
  for (const leaked of leakedSecrets) {
    expect(shareText).not.toContain(leaked)
  }

  // Unredacted bypasses MUST all be rejected by parseMethodDraft
  const bypassVectors = [
    'tok = "api_key=\\"abc\\\\\\"\'def_adv_secret_123\\""',
    'tok = "api_key=\\"abc\\\\\\"\ndef_adv_secret_456\\""',
    "tok = 'api_key=\\'abc\\\\\\'\"def_adv_secret_789\\''",
    'tok = "api_key=\\"esc_trail_bs_2\\\\\\\\\\" + next_stmt"',
    'tok = \'api_key = \\"abc"inner_unesc_dq_1\\"\'',
    'tok = "api_key = \\\'abc\'inner_unesc_sq_1\\\'"',
    'tok = \'api_key = \\"\\"\\"abc"inner_tunesc_1\\"\\"\\"\'',
    'tok = \'{"api_key": "abc\\\\"def_secret_123"}\'',
    'api_key = "abc\\\ndef_linecont_secret_123"',
    'api_key = \\\n  "outer_linecont_secret_123"',
    'api_key: str = "typed_assign_sec_1"',
    'api_key: Optional[str] = ("typed_opt_sec_1")',
    'api_key := "walrus_sec_1"',
    'api_key = ("paren_wrapped_sec_1")',
    'api_key = (\n  "paren_multiline_sec_1"\n)',
    'api_key = ("part1_" "part2_sec")',
    'api_key = "part1_" + "part2_sec"',
    'api_key = f"sk_{d["k"]}_12345"',
  ]
  for (const bypass of bypassVectors) {
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: bypass })))).toThrow(MethodPackageError)
  }

  // Benign & [MASK] forms MUST all be accepted by parseMethodDraft
  for (const benign of [
    'headers = {"Content-Type": "application/json"}',
    'os.environ["OPENAI_API_KEY"]',
    'os.environ.get("API_KEY")',
    'os.getenv("API_KEY")',
    "normal_none = None",
    "api_key: Optional[str] = None",
    'description = """This is a benign docstring"""',
    'if api_key: foo = "benign_123"',
    "# Don't leak",
    'api_key = "[MASK]"',
    'api_key = """[MASK]"""',
    'api_key = f"[MASK]"',
    'tok = "api_key=\\"[MASK]\\""',
    "tok = 'api_key=\\'[MASK]\\''",
  ]) {
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: benign })))
    expect(parsed.description).toBe(benign)
  }

  // Idempotency & pure CPU O(n) < 1000ms check on 100KB adversarial ReDoS payloads
  expect(hasSecretAssignment(code)).toBe(true)
  const sanitizedOnce = sanitizeDraftText(code)
  expect(hasSecretAssignment(sanitizedOnce)).toBe(false)
  expect(sanitizeDraftText(sanitizedOnce)).toBe(sanitizedOnce)

  hasSecretAssignment('api_key = f"{1} '.repeat(32))
  sanitizeDraftText('api_key = f"{1} '.repeat(32))
  for (const stress100k of [
    'api_key = """' + 'api_key = "\n'.repeat(8_000),
    'api_key = \\"' + '\\\\\\"'.repeat(25_000),
    'api_key = \\"' + 'api_key = "\n'.repeat(8_000),
    'api_key = f"{' + "a".repeat(100_000),
  ]) {
    expect(measureMinMs(() => {
      expect(hasSecretAssignment(stress100k)).toBe(false)
      expect(sanitizeDraftText(stress100k)).toBe(stress100k)
    })).toBeLessThan(1000)
  }

  const fstrMixed100k = 'api_key = f"{' + 'api_key = f"{'.repeat(7_600)
  expect(measureMinMs(() => {
    const fstrSanitized = sanitizeDraftText(fstrMixed100k)
    expect(hasSecretAssignment(fstrSanitized)).toBe(false)
  })).toBeLessThan(1000)
}, 30_000)

test("Tier 5 硬化：重叠区间、注释/换行边界、PEP563注解、跨行冒号、f-string栈/单元与Python语法保持", () => {
  const ws = createWorkspace("Tier5-R24对抗硬化"), w = workspacePaths(ws.id)
  const id = randomUUID()
  const filesDir = path.join(w.deliveries, id, "files")
  mkdirSync(filesDir, { recursive: true })

  const advPythonLines = [
    "import os",
    'd = {"k": "v", "' + "a".repeat(260) + '": "v"}',
    'foo = "api_key = \\"part1_unclosed" ; x = \'\'\'api_key = "part2_long" + \\"part3_overlap_secret_123\\"\'\'\'',
    '# api_key = \\"',
    'x2 = \'\'\'api_key = "part1_long" + \\"part2_cmt_overlap_sec_123\\"\'\'\'',
    '# comment "hello \\',
    'tok_cmt_bs = \'{"api_key": "abc\\\\"cmt_bs_secret_123"}\'',
    '# api_key = "hello \\',
    'api_key = "cmt_bs2_secret_123"',
    '# example: api_key = """',
    'api_key = """tq_after_cmt_secret_123"""',
    '# api_key = "single_cmt_secret_123"',
    's_hash = "http://x#frag" ; api_key = "hash_line1\\\nhash_line2_secret_123"',
    'tok_raw_tq = r"""',
    '# tip: api_key = \\"',
    'api_key = \\"raw_tq_secret_123\\"',
    '"""',
    'api_key: "str" = "fwd_short_secret_123"',
    'api_key: "Optional[str]" = "fwd_long_secret_123"',
    'api_key: "MyLongTypeName" = "fwd_named_secret_123"',
    'api_key: "dict[str, str]" = "fwd_dict_secret_123"',
    'api_key: "str" | None = "fwd_union_secret_123"',
    "d_ml = {",
    '  "api_key":',
    '    "dict_ml_secret_123",',
    '  "access_token": # inline comment',
    '    "dict_cmt_ml_secret_123",',
    "}",
    'api_key = f"{d[\'' + "a".repeat(260) + '\']}_fstr260_secret_123"',
    'api_key = f"{\'sk_live_fstr_lit_12345\'}"',
    'api_key = f"sk_{\'live_fstr_mix_12345\'}"',
    'api_key = f"{\'abc\'}{\'defgh\'}"',
    'api_key = f"p_{f\'nested_fstr_sec_12345\'}"',
    'api_key = "part1_" + ("paren_rhs_secret_123")',
    'api_key = ("part1_") + "paren_lhs_secret_123"',
    'api_key = ("part1_") + \'paren_mixq_secret_123\'',
    'x_win_q = "C:\\""',
    'p_fstr_path = f"/Users/alice/{d[\'k\']}"',
    'p_fstr_uri = f"file:///Users/alice/{d[\'k\']}"',
    'p_fstr_win = f"C:\\\\Users\\\\alice\\\\{d[\'k\']}"',
    'benign_fwd: "MyLongTypeName" = None',
    'benign_dict = {"api_key": "value"}',
    "benign_lam = lambda api_key: \"default\"",
    'def benign_fn(api_key: str, other = "benign_param_12345"):',
    "    return other",
    "if api_key:",
    '    benign_if = "benign_if_12345"',
    '# "api_key":',
    '#     "benign_cmt_ml_12345"',
    'benign_fstr = f"{benign_if}"',
    'api_key = f"{benign_if}"',
    "",
  ]
  const advCode = advPythonLines.join("\n")
  const mainResult = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(filesDir, "analysis.py"), advCode)
  writeFileSync(path.join(filesDir, "main_result.json"), mainResult)

  const delivery: Delivery = {
    id,
    threadId: randomUUID(),
    title: "Tier5-R24对抗测试",
    summary: '{\n  "api_key":\n    "summary_ml_secret_123"\n}',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(advCode), sha256: sha(advCode), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(mainResult), sha256: sha(mainResult), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }
  writeFileSync(path.join(w.deliveries, id + ".json"), JSON.stringify(delivery))

  const res = scaffoldMethodDraft(w, { deliveryId: id })
  const refSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, res.draftPath)), "reference_analysis.py"), "utf8")

  const leakedSecrets = [
    "part3_overlap_secret_123",
    "part2_cmt_overlap_sec_123",
    "cmt_bs_secret_123",
    "cmt_bs2_secret_123",
    "tq_after_cmt_secret_123",
    "single_cmt_secret_123",
    "hash_line2_secret_123",
    "raw_tq_secret_123",
    "fwd_short_secret_123",
    "fwd_long_secret_123",
    "fwd_named_secret_123",
    "fwd_dict_secret_123",
    "fwd_union_secret_123",
    "dict_ml_secret_123",
    "dict_cmt_ml_secret_123",
    "fstr260_secret_123",
    "sk_live_fstr_lit_12345",
    "live_fstr_mix_12345",
    "defgh",
    "nested_fstr_sec_12345",
    "paren_rhs_secret_123",
    "paren_lhs_secret_123",
    "paren_mixq_secret_123",
    "summary_ml_secret_123",
  ]
  for (const leaked of leakedSecrets) {
    expect(refSrc).not.toContain(leaked)
    expect(res.draft.description).not.toContain(leaked)
  }

  // Benign preservation & syntax checks
  expect(refSrc).toContain('x_win_q = "C:\\""')
  expect(refSrc).toContain('p_fstr_path = f"[REDACTED_PATH]{d[\'k\']}"')
  expect(refSrc).toContain('p_fstr_uri = f"[REDACTED_URI]{d[\'k\']}"')
  expect(refSrc).toContain('p_fstr_win = f"[REDACTED_WIN_PATH]{d[\'k\']}"')
  expect(refSrc).toContain('api_key: "str" = "[MASK]"')
  expect(refSrc).toContain('api_key: "Optional[str]" = "[MASK]"')
  expect(refSrc).toContain('api_key: "MyLongTypeName" = "[MASK]"')
  expect(refSrc).toContain('benign_fwd: "MyLongTypeName" = None')
  expect(refSrc).toContain('benign_dict = {"api_key": "value"}')
  expect(refSrc).toContain('other = "benign_param_12345"')
  expect(refSrc).toContain('benign_if = "benign_if_12345"')
  expect(refSrc).toContain('#     "benign_cmt_ml_12345"')
  expect(refSrc).toContain('api_key = f"{benign_if}"')

  // Valid Python AST check on sanitized reference_analysis.py + standalone snippets (batched)
  const r24AstItems: Array<{ label: string; code: string }> = [{ label: "r24_refSrc", code: refSrc }]

  // Non-triple escaped quotes across lines, overlapping spans & unclosed outer f-string containing inner secret
  const unclosedOuterCases: Array<[string, string]> = [
    ['foo = \'api_key = \\"part1_unclosed\' ; x = \'\'\'api_key = "part2_long" + \\"part3_overlap_secret_123\\"\'\'\'', "part3_overlap_secret_123"],
    ['example 1: api_key = \\"a\nexample 2: api_key = \\"real_secret_12345\\"', "real_secret_12345"],
    ['example 1: "api_key = \\"a\nexample 2: api_key = \\"real_secret_12345\\""', "real_secret_12345"],
    ['api_key = f"unclosed { api_key = f"secret_12345" }"', "secret_12345"],
    ['api_key = f"unclosed { api_key = f"secret_12345" }\nother = 1', "secret_12345"],
    ['api_key = f"""unclosed { api_key = f"""secret_12345""" }', "secret_12345"],
    ['api_key = f"{ api_key = f"secret_12345"', "secret_12345"],
  ]
  for (const [raw, secret] of unclosedOuterCases) {
    expect(hasSecretAssignment(raw)).toBe(true)
    const clean = sanitizeDraftText(raw)
    expect(clean).not.toContain(secret)
    expect(hasSecretAssignment(clean)).toBe(false)
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: raw })))).toThrow(MethodPackageError)
  }

  // Unredacted R24 bypass vectors MUST be rejected by parseMethodDraft
  const r24BypassVectors = [
    'api_key: "str" = "fwd_short_secret_123"',
    'api_key: "Optional[str]" = "fwd_long_secret_123"',
    '{\n  "api_key":\n    "json_ml_secret_123"\n}',
    'api_key = f"{\'sk_live_fstr_lit_12345\'}"',
    'api_key = f"sk_{\'live_fstr_mix_12345\'}"',
    'd = {"' + "a".repeat(260) + '": "v"}\napi_key = f"sk_{d[\'' + "a".repeat(260) + '\']}_fstr260_secret_123"',
    '# api_key = "hello \\\napi_key = "cmt_bs2_secret_123"',
  ]
  for (const bypass of r24BypassVectors) {
    expect(hasSecretAssignment(bypass)).toBe(true)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: bypass })))).toThrow(MethodPackageError)
  }

  // Idempotency & syntax validity on standalone mixed-paren & f-string path snippets
  for (const [idx, snippet] of [
    'api_key = "part1_" + ("paren_rhs_secret_123")',
    'api_key = ("part1_") + "paren_lhs_secret_123"',
    'api_key = ("part1_") + \'paren_mixq_secret_123\'',
    'd = {"k": "v"}\np = f"/Users/alice/{d[\'k\']}"',
  ].entries()) {
    const clean = sanitizeDraftText(snippet)
    expect(hasSecretAssignment(clean)).toBe(false)
    expect(sanitizeDraftText(clean)).toBe(clean)
    r24AstItems.push({ label: `r24_snippet_${idx}`, code: clean })
  }
  assertPythonAstAll(r24AstItems)

  // Warmed 25KB -> 100KB O(n) linear scaling check
  const scaleBuilders: Array<(n: number) => string> = [
    n => 'api_key = \\"' + '\\\\\\"'.repeat(Math.floor(n / 4)),
    n => 'api_key = f"{'.repeat(Math.floor(n / 13)),
    n => 'api_key = f"' + '{1} '.repeat(Math.floor(Math.max(0, n - 12) / 4)),
  ]
  for (const build of scaleBuilders) {
    assertLinearScaling(build, s => {
      expect(hasSecretAssignment(s)).toBe(false)
      expect(sanitizeDraftText(s)).toBe(s)
    })
  }

  assertLinearScaling(
    n => 'api_key = f"{1} '.repeat(Math.floor(n / 15)),
    s => {
      const fcSan = sanitizeDraftText(s)
      expect(hasSecretAssignment(fcSan)).toBe(false)
    },
  )
}, 30_000)

test("Tier 5 R25 对抗硬化：前缀密钥、三引号#状态、PEP701同引号/跨行/格式填充/反斜杠花括号、显式续行/字典跨行拼接与D:\\\\\\n", () => {
  const ws = createWorkspace("Tier5-R25对抗硬化"), w = workspacePaths(ws.id)
  const id = randomUUID()
  const filesDir = path.join(w.deliveries, id, "files")
  mkdirSync(filesDir, { recursive: true })

  const r25Lines = [
    "import os",
    'd = {"k": "v"}',
    "x = 42",
    "w = 10",
    // F1: Prefixed secret keys after unclosed \" across \\\n (valid Python)
    'b4 = "api_key = \\"unclosed\\\nopenai_api_key = \\"real_lc_secret_123\\""',
    'b5 = "api_key = \\"unclosed\\\nmy_secret_key = \\"real_lc_secret_456\\""',
    'b6 = "api_key = \\"unclosed\\\nfoo_access_token = \\"real_lc_token_789\\""',
    // F2: Triple-quoted strings containing # (same-line and raw-triple line continuation)
    "doc_sq = '''# comment '''",
    'api_key = "abc" \'\'\'\nsecret_sq_tq_12345\'\'\'',
    'doc_dq = """# comment """',
    'api_key = "abc" """secret_dq_tq_12345"""',
    'url_tq = """https://example.com#frag"""',
    'api_key = "abc" """secret_url_hash_123"""',
    'doc_h1 = """#""" ; api_key = (\n  "triple_hash_bypass_12345"\n)',
    'doc_h2 = """#""" ; api_key = \\\n  "triple_hash_linecont_12345"',
    'doc_h3 = """#"""\napi_key = """part1_""" """part2_triple_hash_12345"""',
    "doc_h4 = '''#'''\napi_key = '''part1_''' '''part2_triple_sq_sec_123'''",
    'doc_h5 = """#"""\ns_h5 = "x#y" ; api_key = (\n    "paren_after_hash_sec_123"\n)',
    'doc_raw_lc = r"""\n# comment \\\n"""\napi_key = """part1_""" """part2_raw_lc_sec_123"""',
    // F3: PEP 701 same-quote nested f-string with #
    's_p701_1 = f"hello { "a#b" }" ; api_key = (\n    "sameq_hash_sec_123"\n)',
    's_p701_2 = f"hello { "a#b" }" ; api_key = "l1\\\nl2_sameq_sec_123"',
    "s_p701_3 = f'hello { 'a#b' }' ; api_key = (\n    'sameq_sq_hash_sec_123'\n)",
    // F4: PEP 701 multiline & #-commented {...} in single-quoted f-strings
    'api_key = f"sk_{\n    d[\'k\']\n}_pep701_nl_sec_123"',
    'api_key = f"sk_{\n    # comment with " quote\n    d[\'k\']\n}_pep701_cmt_sec_123"',
    // F5: PEP 701 format-specifier quote & # fill chars + nested {w}
    'api_key = f"sk_{x:\'<10}_fmt_sq_sec_123"',
    'api_key = f\'sk_{x:">10}_fmt_dq_sec_123\'',
    'api_key = f"sk_{x:#<10}_fmt_hash_sec_123"',
    'api_key = f"sk_{x:\'<{w}}_fmt_dyn_sec_123"',
    // F6: Literal backslash before { / } in f-strings
    'api_key = f"\\{d["k"]}_bs_brace_sec_123"',
    'api_key = f"\\{{lit\\}}_bs_escbrace_sec_{d[\'k\']}_123"',
    // F7: Explicit \\\n implicit concat, multiline dict implicit concat & D:\\\n
    'api_key = "a" \\\n  "bcdefghij_lc_sec_123"',
    "d_ml2 = {\n  \"api_key\": \"part1_\"\n             \"part2_dict_ml_sec_123\"\n}",
    "d_ml3 = {\n  \"api_key\": \"part1_\"\n  # dict mid comment\n  \"part2_dict_cmt_sec_123\"\n}",
    'x_win_lc = "D:\\\nfoo"',
    // Benign contrasts
    'benign_fmt = f"{x:\'<10}"',
    'benign_dict_adj = {\n  "api_key": "short"\n}',
    "",
  ]
  const r25Code = r25Lines.join("\n")
  const mainResult = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(filesDir, "analysis.py"), r25Code)
  writeFileSync(path.join(filesDir, "main_result.json"), mainResult)

  const delivery: Delivery = {
    id,
    threadId: randomUUID(),
    title: "Tier5-R25对抗测试",
    summary: '{\n  "api_key": "part1_"\n             "summary_dict_ml_sec_123"\n}',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(r25Code), sha256: sha(r25Code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(mainResult), sha256: sha(mainResult), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }
  writeFileSync(path.join(w.deliveries, id + ".json"), JSON.stringify(delivery))

  const res = scaffoldMethodDraft(w, { deliveryId: id })
  const refSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, res.draftPath)), "reference_analysis.py"), "utf8")

  const leakedSecrets = [
    "real_lc_secret_123",
    "real_lc_secret_456",
    "real_lc_token_789",
    "secret_sq_tq_12345",
    "secret_dq_tq_12345",
    "secret_url_hash_123",
    "triple_hash_bypass_12345",
    "triple_hash_linecont_12345",
    "part2_triple_hash_12345",
    "part2_triple_sq_sec_123",
    "paren_after_hash_sec_123",
    "part2_raw_lc_sec_123",
    "sameq_hash_sec_123",
    "l2_sameq_sec_123",
    "sameq_sq_hash_sec_123",
    "pep701_nl_sec_123",
    "pep701_cmt_sec_123",
    "fmt_sq_sec_123",
    "fmt_dq_sec_123",
    "fmt_hash_sec_123",
    "fmt_dyn_sec_123",
    "bs_brace_sec_123",
    "bs_escbrace_sec_",
    "bcdefghij_lc_sec_123",
    "part2_dict_ml_sec_123",
    "part2_dict_cmt_sec_123",
    "summary_dict_ml_sec_123",
  ]
  for (const leaked of leakedSecrets) {
    expect(refSrc).not.toContain(leaked)
    expect(res.draft.description).not.toContain(leaked)
  }

  // Benign preservation & D:\\\n preservation
  expect(refSrc).toContain('x_win_lc = "D:\\\nfoo"')
  expect(refSrc).toContain('benign_fmt = f"{x:\'<10}"')
  expect(refSrc).toContain('"api_key": "short"')

  // Valid Python 3.12 AST check on sanitized reference_analysis.py + standalone vectors (batched)
  const r25AstItems: Array<{ label: string; code: string }> = [{ label: "r25_refSrc", code: refSrc }]

  // Non-Python-syntax cross-newline unclosed \" vectors with prefixed secret keys
  const nonPyPrefixedCases: Array<[string, string]> = [
    ['b = "api_key = \\"unclosed\nopenai_api_key = \\"real_secret_12345\\""', "real_secret_12345"],
    ['b = "api_key = \\"unclosed\nmy_secret_key = \\"real_secret_67890\\""', "real_secret_67890"],
    ['b = "api_key = \\"unclosed\nfoo_access_token = \\"real_token_12345\\""', "real_token_12345"],
    ['b = "api_key = \\"unclosed\nmy_api_key = \\"real_my_secret_123\\""', "real_my_secret_123"],
  ]
  for (const [raw, secret] of nonPyPrefixedCases) {
    expect(hasSecretAssignment(raw)).toBe(true)
    const clean = sanitizeDraftText(raw)
    expect(clean).not.toContain(secret)
    expect(hasSecretAssignment(clean)).toBe(false)
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: raw })))).toThrow(MethodPackageError)
  }

  // Standalone valid-Python vector checks: hasSecretAssignment, sanitizeDraftText, idempotency, parseMethodDraft rejection, raw+clean ast.parse
  const standaloneBypassVectors: Array<[string, string]> = [
    ['b = "api_key = \\"unclosed\\\nopenai_api_key = \\"real_lc_secret_123\\""', "real_lc_secret_123"],
    ["doc = '''# comment '''\napi_key = \"abc\" '''\nsecret_12345678'''", "secret_12345678"],
    ['doc = """# comment """\napi_key = "abc" """secret_12345678"""', "secret_12345678"],
    ['url = """https://example.com#frag"""\napi_key = "abc" """secret_12345678"""', "secret_12345678"],
    ['doc = """#""" ; api_key = (\n  "triple_hash_bypass_12345"\n)', "triple_hash_bypass_12345"],
    ['doc = """#""" ; api_key = \\\n  "triple_hash_linecont_12345"', "triple_hash_linecont_12345"],
    ['doc = """#"""\napi_key = """part1_""" """part2_triple_hash_12345"""', "part2_triple_hash_12345"],
    ['s = f"hello { "a#b" }" ; api_key = (\n    "sameq_hash_sec_123"\n)', "sameq_hash_sec_123"],
    ['s = f"hello { "a#b" }" ; api_key = "l1\\\nl2_sameq_sec_123"', "l2_sameq_sec_123"],
    ['d = {"k": "v"}\napi_key = f"sk_{\n    d[\'k\']\n}_pep701_nl_sec_123"', "pep701_nl_sec_123"],
    ['d = {"k": "v"}\napi_key = f"sk_{\n    # comment with " quote\n    d[\'k\']\n}_pep701_cmt_sec_123"', "pep701_cmt_sec_123"],
    ['x = 42\napi_key = f"sk_{x:\'<10}_fmt_sq_sec_123"', "fmt_sq_sec_123"],
    ['x = 42\napi_key = f\'sk_{x:">10}_fmt_dq_sec_123\'', "fmt_dq_sec_123"],
    ['d = {"k": "v"}\napi_key = f"\\{d["k"]}_bs_brace_sec_123"', "bs_brace_sec_123"],
    ['api_key = "a" \\\n  "bcdefghij"', "bcdefghij"],
    ['api_key = "a" \\\r\n  "bcdefghij"', "bcdefghij"],
    ['d = {\n  "api_key": "part1_"\n             "part2_dict_ml_sec_123"\n}', "part2_dict_ml_sec_123"],
  ]
  for (const [idx, [raw, secret]] of standaloneBypassVectors.entries()) {
    expect(hasSecretAssignment(raw)).toBe(true)
    const clean = sanitizeDraftText(raw)
    expect(clean).not.toContain(secret)
    expect(hasSecretAssignment(clean)).toBe(false)
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: raw })))).toThrow(MethodPackageError)
    r25AstItems.push({ label: `r25_vec_${idx}`, code: clean })
  }
  assertPythonAstAll(r25AstItems)

  // Dict key boundary & benign checks
  const dictKeyBoundary = 'd = {\n  "api_key": "short"\n  "secret_key": "real_dict_sec_123"\n}'
  expect(hasSecretAssignment(dictKeyBoundary)).toBe(true)
  const cleanBoundary = sanitizeDraftText(dictKeyBoundary)
  expect(cleanBoundary).not.toContain("real_dict_sec_123")
  expect(cleanBoundary).toContain('"api_key": "short"')

  for (const benign of [
    'v = f"{x:\'<10}"',
    'x = "D:\\\nfoo"',
    'd = {\n  "api_key": "short"\n  "other_key": "other_val_keep"\n}',
  ]) {
    expect(hasSecretAssignment(benign)).toBe(false)
    expect(sanitizeDraftText(benign)).toBe(benign)
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: benign })))
    expect(parsed.description).toBe(benign)
  }

  // Critical O(n) scaling checks for PEP 701 multiline f-string expressions (25KB -> 100KB)
  const r25ScaleBuilders: Array<(n: number) => string> = [
    n => 'api_key = f"{\n'.repeat(Math.floor(n / 14)),
    n => 'api_key = f"{\n' + 'api_key = f"{1} '.repeat(Math.floor(Math.max(0, n - 14) / 16)),
    n => 'api_key = f"{\n' + 'api_key = f"{1}" '.repeat(Math.floor(Math.max(0, n - 14) / 17)),
  ]
  for (const build of r25ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
  }
}, 30_000)

test("Tier 5 R26 对抗硬化：三引号#、PEP701 :=/::/嵌套格式说明符、关键字紧邻引号、多括号/换行字典与海象、Annotated表达式及O(n)线性缩放", () => {
  const ws = createWorkspace("Tier5-R26对抗硬化"), w = workspacePaths(ws.id)
  const id = randomUUID()
  const filesDir = path.join(w.deliveries, id, "files")
  mkdirSync(filesDir, { recursive: true })

  const r26Lines = [
    "import os",
    "from typing import Annotated",
    "def Field(**kwargs): return kwargs",
    "x = 42",
    "y = 1",
    "z = 2",
    "a = 1",
    "b = 2",
    // Area 1: triple-quoted strings containing # (depth 0 & depth 1)
    'doc_tq_ml = """# note: api_key = (\n  "tq_hash_ml_sec_123"\n)\n"""',
    "doc_sq_tq_ml = '''# note: api_key = (\n  'sq_tq_hash_ml_sec_123'\n)\n'''",
    'doc_ftq_nobrace = f"""# note: api_key = (\n  "ftq_hash_nobrace_sec_123"\n)\n"""',
    's_ftq_1 = f"""# { "x" }""" ; api_key = (\n"f_tq_hash_leak_123"\n)',
    'doc_ftq_2 = f"""# {x}""" ; api_key = (\n  "f_tq_hash_expr_bypass_123"\n)',
    'doc_ftq_3 = f"""# {x}""" ; api_key = \\\n  "f_tq_hash_expr_lc_123"',
    "doc_ftq_sq = f'''# {x}''' ; api_key = (\n  'f_sq_tq_hash_expr_bypass_123'\n)",
    'doc_ftq_in = f"""# { (api_key := (\n  "inside_f_tq_hash_sameline_123"\n)) }"""',
    'doc_ftq_fmt = f"""# {x:#<10}""" ; api_key = (\n  "f_tq_hash_fmt_123"\n)',
    'doc_ftq_nest = f"""# {f"{x}"}""" ; api_key = (\n  "f_tq_hash_nested_123"\n)',
    'outer_tq_hash = "doc = \'\'\'# note: api_key = (\\n  \\"outer_tq_hash_sec_123\\"\\n)\\n\'\'\'"',
    // Area 2: PEP 701 := / :: / debug = / conversion ! format specs
    'api_key = f"sk_{42:=#10x}_fmt_eq_hash_sec_123"',
    'api_key = f"sk_{42:=<#10x}_eq_lt_hash_sec_123"',
    'api_key = f"sk_{42::^#10x}_colon_alt_sec_123"',
    'api_key = f"sk_{42::=#10x}_fmt_coleq_hash_sec_123"',
    'api_key = f"sk_{x=:=#10x}_dbg_eqeq_sec_123"',
    'api_key = f"sk_{x=!r:>#10}_dbg_conv_sec_123"',
    'api_key = f"sk_{x = !s : <10}_dbg_sp_conv_sec_123"',
    'api_key = f"sk_{x!s:=#10}_conv_s_eq_sec_123"',
    // Area 3: nested format-spec replacement fields & format_spec escapes
    'api_key = f"sk_{x:{y:\'<1}}_nested_fmt_sec_123"',
    'api_key = f"sk_{x:{y:=#10x}}_nested_fmt_alt_sec_123"',
    'api_key = f"sk_{x:{y:{z:#<10}}}_nested_3lvl_sec_123"',
    'api_key = f"sk_{x:{a:\'<2}{b:#>3}}_nested_multi_sec_123"',
    'api_key = rf"sk_{x:\\{y:\'<1}}_rf_nested_bs_sec_123"',
    'api_key = f"sk_{x!r:{y:\'<1}}_conv_nest_sec_123"',
    's_feq = f"{x:\\"<10}" ; s_feq2 = "a#b" ; api_key = (\n  "adv_fmt_esc_dq_sec_123"\n)',
    // Area 4: keyword-adjacent unprefixed strings
    'api_key = f"{0 or"a}b"}_kw_or_brace_sec_123"',
    'api_key = f"{0 or"a#b"}_kw_or_hash_sec_123"',
    'if"a#b": api_key = (\n  "kw_if_hash_sec_123"\n)',
    'api_key = f"{1or"a#b"}_kw_num_or_sec_123"',
    // Area 5 & 6: multi-paren + dict \n + / newline before : or :=
    'd_r26_1 = {\n  "api_key": ("part1_")\n  + "part2_dict_paren_plus_nl_sec_123"\n}',
    'd_r26_2 = {\n  "api_key": (("part1_"))\n  + "part2_dict_dbl_paren_sec_123"\n}',
    'api_key = (("part1_")) + "part2_assign_dbl_paren_sec_123"',
    'd_r26_3 = {\n  "api_key"\n  : "dict_nl_colon_sec_123"\n}',
    'd_r26_4 = {\n  "api_key" # cmt\n  : "dict_cmt_colon_sec_123"\n}',
    'if (\n  api_key\n  := "walrus_nl_sec_123"\n): pass',
    // Area 7: complex Annotated[...] type annotations
    'api_key: Annotated[str, {"k": "v"}] = "ann_dict_sec_123"',
    'api_key: Annotated[str, Field(default="x")] = "ann_field_eq_sec_123"',
    'api_key: Annotated[str, lambda v: v] = "ann_lam_sec_123"',
    'api_key: Annotated[str, 1 + 2] = "ann_arith_sec_123"',
    'api_key: Annotated[str, ("a"\n + "b")] = "ann_plus_sec_123"',
    // Benign preservation inside script
    'x_win_lc = "D:\\\nfoo"',
    'benign_1 = f"{x:=#10x}"',
    'benign_2 = f"{x:{y:{z:#<10}}}"',
    'benign_3 = f"{x = !r : >#10}"',
    'benign_4 = f"{(y := 1):=}"',
    'benign_dict = {\n  "api_key": ("short"),\n  "other_key": "other_val_keep"\n}',
    'doc_benign_tq = """# comment """\nother_keep = "benign_val_keep_123"',
    "# Don't leak",
    "",
  ]
  const r26Code = r26Lines.join("\n")
  const mainResult = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(filesDir, "analysis.py"), r26Code)
  writeFileSync(path.join(filesDir, "main_result.json"), mainResult)

  const delivery: Delivery = {
    id,
    threadId: randomUUID(),
    title: "Tier5-R26对抗测试",
    summary: '{\n  "api_key"\n  : "summary_nl_colon_sec_123"\n}',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(r26Code), sha256: sha(r26Code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(mainResult), sha256: sha(mainResult), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }
  writeFileSync(path.join(w.deliveries, id + ".json"), JSON.stringify(delivery))

  const res = scaffoldMethodDraft(w, { deliveryId: id })
  const refSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, res.draftPath)), "reference_analysis.py"), "utf8")

  const leakedSecrets = [
    "tq_hash_ml_sec_123",
    "sq_tq_hash_ml_sec_123",
    "ftq_hash_nobrace_sec_123",
    "f_tq_hash_leak_123",
    "f_tq_hash_expr_bypass_123",
    "f_tq_hash_expr_lc_123",
    "f_sq_tq_hash_expr_bypass_123",
    "inside_f_tq_hash_sameline_123",
    "f_tq_hash_fmt_123",
    "f_tq_hash_nested_123",
    "outer_tq_hash_sec_123",
    "fmt_eq_hash_sec_123",
    "eq_lt_hash_sec_123",
    "colon_alt_sec_123",
    "fmt_coleq_hash_sec_123",
    "dbg_eqeq_sec_123",
    "dbg_conv_sec_123",
    "dbg_sp_conv_sec_123",
    "conv_s_eq_sec_123",
    "nested_fmt_sec_123",
    "nested_fmt_alt_sec_123",
    "nested_3lvl_sec_123",
    "nested_multi_sec_123",
    "rf_nested_bs_sec_123",
    "conv_nest_sec_123",
    "adv_fmt_esc_dq_sec_123",
    "kw_or_brace_sec_123",
    "kw_or_hash_sec_123",
    "kw_if_hash_sec_123",
    "kw_num_or_sec_123",
    "part2_dict_paren_plus_nl_sec_123",
    "part2_dict_dbl_paren_sec_123",
    "part2_assign_dbl_paren_sec_123",
    "dict_nl_colon_sec_123",
    "dict_cmt_colon_sec_123",
    "walrus_nl_sec_123",
    "ann_dict_sec_123",
    "ann_field_eq_sec_123",
    "ann_lam_sec_123",
    "ann_arith_sec_123",
    "ann_plus_sec_123",
    "summary_nl_colon_sec_123",
  ]
  for (const leaked of leakedSecrets) {
    expect(refSrc).not.toContain(leaked)
    expect(res.draft.description).not.toContain(leaked)
  }

  expect(refSrc).toContain('x_win_lc = "D:\\\nfoo"')
  expect(refSrc).toContain('benign_1 = f"{x:=#10x}"')
  expect(refSrc).toContain('benign_2 = f"{x:{y:{z:#<10}}}"')
  expect(refSrc).toContain('benign_3 = f"{x = !r : >#10}"')
  expect(refSrc).toContain('benign_4 = f"{(y := 1):=}"')
  expect(refSrc).toContain('"other_key": "other_val_keep"')
  expect(refSrc).toContain('other_keep = "benign_val_keep_123"')
  expect(refSrc).toContain("# Don't leak")

  const r26AstItems: Array<{ label: string; code: string }> = [{ label: "r26_refSrc", code: refSrc }]

  // Comprehensive standalone R26 bypass vectors + idempotency + parseMethodDraft rejection + Python 3.12 ast.parse
  const r26BypassVectors: Array<[string, string]> = [
    // Area 1
    ['doc = """# note: api_key = (\n  "tq_hash_ml_sec_123"\n)\n"""', "tq_hash_ml_sec_123"],
    ["doc = '''# note: api_key = (\n  'sq_tq_hash_ml_sec_123'\n)\n'''", "sq_tq_hash_ml_sec_123"],
    ['doc = f"""# note: api_key = (\n  "ftq_hash_nobrace_sec_123"\n)\n"""', "ftq_hash_nobrace_sec_123"],
    ['s = f"""# { "x" }""" ; api_key = (\n"f_tq_hash_leak_123"\n)', "f_tq_hash_leak_123"],
    ['x=1\ndoc = f"""# {x}""" ; api_key = (\n  "f_tq_hash_expr_bypass_123"\n)', "f_tq_hash_expr_bypass_123"],
    ['x=1\ndoc = f"""# {x}""" ; api_key = \\\n  "f_tq_hash_expr_lc_123"', "f_tq_hash_expr_lc_123"],
    ['doc = f"""# { "a" }""" ; api_key = (\n  "f_tq_hash_str_bypass_123"\n)', "f_tq_hash_str_bypass_123"],
    ["x=1\ndoc = f'''# {x}''' ; api_key = (\n  'f_sq_tq_hash_expr_bypass_123'\n)", "f_sq_tq_hash_expr_bypass_123"],
    ['doc = f"""# { (api_key := (\n  "inside_f_tq_hash_sameline_123"\n)) }"""', "inside_f_tq_hash_sameline_123"],
    ['x=1\ndoc = f"""# {x:#<10}""" ; api_key = (\n  "f_tq_hash_fmt_123"\n)', "f_tq_hash_fmt_123"],
    ['x=1\ndoc = f"""# {f"{x}"}""" ; api_key = (\n  "f_tq_hash_nested_123"\n)', "f_tq_hash_nested_123"],
    ['s = f"""# { "a" }\n"""\ns2 = "x#y" ; api_key = (\n"f_tq_hash_ml_tq_leak_123"\n)', "f_tq_hash_ml_tq_leak_123"],
    ['outer = "doc = \'\'\'# note: api_key = (\\n  \\"outer_tq_hash_sec_123\\"\\n)\\n\'\'\'"', "outer_tq_hash_sec_123"],
    // Area 2
    ['x=42\napi_key = f"sk_{x:=#10x}_fmt_eq_hash_sec_123"', "fmt_eq_hash_sec_123"],
    ['x=42\napi_key = f"sk_{x:=<#10x}_eq_lt_hash_sec_123"', "eq_lt_hash_sec_123"],
    ['x=42\napi_key = f"sk_{x::^#10x}_colon_alt_sec_123"', "colon_alt_sec_123"],
    ['x=42\napi_key = f"sk_{x::=#10x}_fmt_coleq_hash_sec_123"', "fmt_coleq_hash_sec_123"],
    ['x=42\ns_eq = f"sk_{x:=#10x}" ; api_key = (\n  "adv_eq_alt_sec_123"\n)', "adv_eq_alt_sec_123"],
    ['x=42\ns_col = f"sk_{x::^#10x}" ; api_key = (\n  "adv_col_alt_sec_123"\n)', "adv_col_alt_sec_123"],
    ['x=42\napi_key = f"sk_{x=:=#10x}_dbg_eqeq_sec_123"', "dbg_eqeq_sec_123"],
    ['x=42\napi_key = f"sk_{x=!r:>#10}_dbg_conv_sec_123"', "dbg_conv_sec_123"],
    ['x=42\napi_key = f"sk_{x = !s : <10}_dbg_sp_conv_sec_123"', "dbg_sp_conv_sec_123"],
    ['x=42\napi_key = f"sk_{x!s:=#10}_conv_s_eq_sec_123"', "conv_s_eq_sec_123"],
    ['x=42\ns_dbg = f"sk_{x=:=#10x}" ; api_key = (\n  "adv_dbg_eqeq_sec_123"\n)', "adv_dbg_eqeq_sec_123"],
    // Area 3
    ['x=42\ny=1\napi_key = f"sk_{x:{y:\'<1}}_nested_fmt_sec_123"', "nested_fmt_sec_123"],
    ['x=42\ny=1\napi_key = f"sk_{x:{y:=#10x}}_nested_fmt_alt_sec_123"', "nested_fmt_alt_sec_123"],
    ['x=42\ny=1\nz=2\napi_key = f"sk_{x:{y:{z:#<10}}}_nested_3lvl_sec_123"', "nested_3lvl_sec_123"],
    ['x=42\na=1\nb=2\napi_key = f"sk_{x:{a:\'<2}{b:#>3}}_nested_multi_sec_123"', "nested_multi_sec_123"],
    ['x=42\ny=1\napi_key = f"sk_{x:\\{y:\'<1}}_nested_bs_sec_123"', "nested_bs_sec_123"],
    ['x=42\ny=1\napi_key = rf"sk_{x:\\{y:\'<1}}_rf_nested_bs_sec_123"', "rf_nested_bs_sec_123"],
    ['x=42\ny=1\ns_nf = f"sk_{x:{y:\'<1}}" ; s_nf2 = "a#b" ; api_key = (\n  "adv_nested_same_line_sec_123"\n)', "adv_nested_same_line_sec_123"],
    ['x=42\ny=1\nz=2\ns_nf3 = f"sk_{x:{y:{z:#<10}}}" ; api_key = (\n  "adv_nested_3lvl_sl_sec_123"\n)', "adv_nested_3lvl_sl_sec_123"],
    ['x=42\ns_feq = f"{x:\\"<10}" ; s_feq2 = "a#b" ; api_key = (\n  "adv_fmt_esc_dq_sec_123"\n)', "adv_fmt_esc_dq_sec_123"],
    // Area 4
    ['x=0\napi_key = f"{x or"a}b"}_kw_or_brace_sec_123"', "kw_or_brace_sec_123"],
    ['x=0\napi_key = f"{x or"a#b"}_kw_or_hash_sec_123"', "kw_or_hash_sec_123"],
    ['if"a#b": api_key = (\n  "kw_if_hash_sec_123"\n)', "kw_if_hash_sec_123"],
    ['while"a#b": api_key = (\n  "kw_while_same_sec_123"\n)', "kw_while_same_sec_123"],
    ['if False: pass\nelif"a#b": api_key = (\n  "kw_elif_same_sec_123"\n)', "kw_elif_same_sec_123"],
    ['def fn():\n  return"a#b" ; api_key = (\n    "kw_ret_sec_123"\n  )', "kw_ret_sec_123"],
    ['api_key = f"{0 and"a}b"}_kw_and_sec_123"', "kw_and_sec_123"],
    ['api_key = f"{not"a#b"}_kw_not_sec_123"', "kw_not_sec_123"],
    ['api_key = f"{"a"in"a#b"}_kw_in_sec_123"', "kw_in_sec_123"],
    ['api_key = f"{"a"is"a#b"}_kw_is_sec_123"', "kw_is_sec_123"],
    ['api_key = f"{1 if True else"a#b"}_kw_else_sec_123"', "kw_else_sec_123"],
    ['match"a#b":\n  case"a#b": api_key = (\n    "kw_case_sec_123"\n  )', "kw_case_sec_123"],
    ['api_key = f"{1or"a#b"}_kw_num_or_sec_123"', "kw_num_or_sec_123"],
    ['api_key = f"{0and"a#b"}_kw_num_and_sec_123"', "kw_num_and_sec_123"],
    ['x = 1 if True else"a#b" ; api_key = (\n  "kw_else_same_line_sec_123"\n)', "kw_else_same_line_sec_123"],
    ['assert"a#b" ; api_key = (\n  "kw_assert_same_line_sec_123"\n)', "kw_assert_same_line_sec_123"],
    ['raise ValueError("x") if False else"a#b" ; api_key = (\n  "kw_raise_same_sec_123"\n)', "kw_raise_same_sec_123"],
    ['s = not"a#b" ; api_key = (\n  "kw_not_same_line_sec_123"\n)', "kw_not_same_line_sec_123"],
    ['async def fn():\n  await"a#b" ; api_key = (\n  "kw_await_same_sec_123"\n)', "kw_await_same_sec_123"],
    ['def fn():\n  yield"a#b" ; api_key = (\n  "kw_yield_same_sec_123"\n)', "kw_yield_same_sec_123"],
    ['def f():\n  return"api_\\\nkey = \\"ret_lc_outer_sec_123\\""', "ret_lc_outer_sec_123"],
    // Area 5
    ['d = {\n  "api_key": ("part1_")\n  + "part2_dict_paren_plus_nl_sec_123"\n}', "part2_dict_paren_plus_nl_sec_123"],
    ['d = {\n  "api_key": ("part1_") # cmt\n  + "part2_dict_paren_cmt_sec_123"\n}', "part2_dict_paren_cmt_sec_123"],
    ['d = {\n  "api_key": ("part1_")\n  + ("part2_dict_paren_both_sec_123")\n}', "part2_dict_paren_both_sec_123"],
    ['d = {\n  "api_key": (("part1_"))\n  + "part2_dict_dbl_paren_sec_123"\n}', "part2_dict_dbl_paren_sec_123"],
    ['api_key = (("part1_")) + "part2_assign_dbl_paren_sec_123"', "part2_assign_dbl_paren_sec_123"],
    ['api_key = (\n  ("part1_")\n) + "part2_dbl_paren_nl_sec_123"', "part2_dbl_paren_nl_sec_123"],
    ['api_key = (("a") + ("b")) + "c_nested2_paren_sec_123"', "c_nested2_paren_sec_123"],
    ['d = {\n  "api_key": (\n    "part1_"\n  )\n  + "part2_dict_ml_paren_sec_123"\n}', "part2_dict_ml_paren_sec_123"],
    ['x = 1\nd = {\n  "api_key": (f"part1_{x}_")\n  + f"part2_{x}_dict_fstr_sec_123"\n}', "dict_fstr_sec_123"],
    // Area 6
    ['d = {\n  "api_key"\n  : "dict_nl_colon_sec_123"\n}', "dict_nl_colon_sec_123"],
    ['d = {\n  "api_key" # cmt\n  : "dict_cmt_colon_sec_123"\n}', "dict_cmt_colon_sec_123"],
    ['if (\n  api_key\n  := "walrus_nl_sec_123"\n): pass', "walrus_nl_sec_123"],
    ['if (\n  api_key # cmt\n  := "walrus_cmt_sec_123"\n): pass', "walrus_cmt_sec_123"],
    // Area 7
    ['from typing import Annotated\napi_key: Annotated[str, {"k": "v"}] = "ann_dict_sec_123"', "ann_dict_sec_123"],
    ['api_key: Annotated[str, Field(default="x")] = "ann_field_eq_sec_123"', "ann_field_eq_sec_123"],
    ['api_key: Annotated[str, lambda v: v] = "ann_lam_sec_123"', "ann_lam_sec_123"],
    ['api_key: Annotated[str, 1 + 2] = "ann_arith_sec_123"', "ann_arith_sec_123"],
    ['api_key: Annotated[str, ("a"\n + "b")] = "ann_plus_sec_123"', "ann_plus_sec_123"],
    ['api_key: Annotated[str, """doc\nline"""] = "ann_tq_sec_123"', "ann_tq_sec_123"],
  ]
  for (const [idx, [raw, secret]] of r26BypassVectors.entries()) {
    expect(hasSecretAssignment(raw)).toBe(true)
    const clean = sanitizeDraftText(raw)
    expect(clean).not.toContain(secret)
    expect(hasSecretAssignment(clean)).toBe(false)
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: raw })))).toThrow(MethodPackageError)
    r26AstItems.push({ label: `r26_vec_${idx}`, code: clean })
  }
  assertPythonAstAll(r26AstItems)

  // Benign preservation & invalid/non-prefix contrasts
  const benignPreserved = [
    'x = "D:\\\nfoo"',
    'foo_r"a#b" ; api_key = (\n  "not_a_secret_123"\n)',
    'orf"a#b" ; api_key = (\n  "not_a_secret_123"\n)',
    'x1or"a#b" ; api_key = (\n  "not_a_secret_123"\n)',
    'foo_r"not_a_prefix"',
    'orf"not_a_prefix"',
    'x1or"not_a_keyword"',
    "# Don't leak",
    'benign_1 = f"{x:=#10x}"',
    'benign_2 = f"{x:{y:{z:#<10}}}"',
    'benign_3 = f"{x = !r : >#10}"',
    'benign_4 = f"{(y := 1):=}"',
    'note = f"{x:\n# api_key = (\n  "not_a_secret_123"\n)',
    'd = {\n  "api_key": ("short"),\n  "other_key": "other_val_keep"\n}',
    'v = "abc"\nd = {\n  "api_key": ("short")\n  + v\n}',
    'd = {\n  "api_key"\n  : "short"\n}',
    'if (\n  api_key\n  := "short"\n): pass',
    'api_key: Annotated[str, {"k": "v"}] = None',
    'api_key: Annotated[str, Field(default="x")] = "short"',
    'doc = """# comment """\nother = "benign_val_keep_123"',
  ]
  for (const benign of benignPreserved) {
    expect(hasSecretAssignment(benign)).toBe(false)
    expect(sanitizeDraftText(benign)).toBe(benign)
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...res.draft, description: benign })))
    expect(parsed.description).toBe(benign)
  }
  const rawTqAfter = 'doc = r"""\n# example: api_key = \\"\\"\\"\n"""\napi_key = "after_raw_tq_sec_123"'
  expect(hasSecretAssignment(rawTqAfter)).toBe(true)
  expect(sanitizeDraftText(rawTqAfter)).not.toContain("after_raw_tq_sec_123")
  const rawTqTip = 'tok_raw_tq = r"""\n# tip: api_key = \\"\napi_key = \\"raw_tq_secret_123\\"\n"""'
  expect(hasSecretAssignment(rawTqTip)).toBe(true)
  const cleanRawTqTip = sanitizeDraftText(rawTqTip)
  expect(cleanRawTqTip).not.toContain("raw_tq_secret_123")
  expect(cleanRawTqTip).toContain('# tip: api_key = \\"')

  // Warmed 25KB -> 100KB O(n) linear scaling checks for R26 attack surfaces
  const r26ScaleBuilders: Array<(n: number) => string> = [
    n => 'doc = """# """\n'.repeat(Math.floor(n / 14)),
    n => 'doc = f"""# {x}"""\n'.repeat(Math.floor(n / 19)),
    n => "api_key = " + "(".repeat(Math.floor(Math.max(0, n - 14) / 2)) + '"a"' + ")".repeat(Math.floor(Math.max(0, n - 14) / 2)),
    n => 'd = {"api_key": ("a")\n' + ' + "b"'.repeat(Math.floor(Math.max(0, n - 24) / 6)) + "}",
    n => 'api_key = f"{x:'.repeat(Math.floor(n / 15)),
    n => 'api_key = f"""{x:'.repeat(Math.floor(n / 17)),
    n => 'api_key = f"{x:{'.repeat(Math.floor(n / 16)),
    n => 'api_key = f"{x:{y:'.repeat(Math.floor(n / 18)),
    n => 'api_key = 1\n' + 'f"{x:{y:'.repeat(Math.floor(Math.max(0, n - 12) / 8)),
    n => 'api_key = f"{0 or"a}b"} '.repeat(Math.floor(n / 23)),
    n => "1".repeat(Math.max(0, n - 10)) + 'or"a#b"',
  ]
  for (const build of r26ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
  }
}, 30_000)

test("Tier 5 R27 对抗硬化：f\"\"\"{f\" 线性缩放、Windows路径与格式说明符隔离、from/1jand、Annotated PEP701/>256、海象/kwarg/三引号键/括号与缺逗号换行字典", () => {
  const ws = createWorkspace("Tier5-R27对抗硬化"), w = workspacePaths(ws.id)
  const id = randomUUID()
  const filesDir = path.join(w.deliveries, id, "files")
  mkdirSync(filesDir, { recursive: true })

  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret vectors across Explorers 1, 2, 3 (must be detected, sanitized, idempotent, rejected by parseMethodDraft, and valid Python AST where applicable)
  const r27SecretVectors: Array<{ label: string; raw: string; secret: string; checkAst?: boolean; rawAllowSyntaxWarning?: boolean; checkWinPathRedacted?: boolean }> = [
    // Explorer 1: nested f"""{f" and colonPoisoned contrast
    { label: "e1_ftq_f_direct", raw: 'api_key = f"""{f"secret_123"}"""', secret: "secret_123", checkAst: true },
    { label: "e1_ftq_f_then", raw: 'api_key = f"""{f"x"}""" ; api_key = "secret_123"', secret: "secret_123", checkAst: true },
    { label: "e1_ftq_colon_poison_1", raw: 'api_key = f"""{f"api_key = f"""{1}""" ; api_key = "secret_12345"', secret: "secret_12345" },
    { label: "e1_ftq_colon_poison_2", raw: 'x=1\napi_key = f"""{f"api_key = f"""{x:#}""" ; api_key = "secret_12345"', secret: "secret_12345" },
    { label: "e1_f_colon_poison_3", raw: 'x=1\ny=2\napi_key = f"{x:{f"{y:#}"}}" ; api_key = "secret_12345"', secret: "secret_12345", checkAst: true },
    { label: "e1_ftq_unclosed_a", raw: 'api_key = f"""{f"unclosed_a" ; api_key = f"""{f"secret_inner_123"}"""', secret: "secret_inner_123" },
    { label: "e1_ftq_mid", raw: 'api_key = f"""{f"a" ; api_key = "secret_mid_123" ; api_key = f"""{f"', secret: "secret_mid_123" },
    { label: "e1_ftq_repeat50", raw: 'api_key = f"""{f"'.repeat(50) + ' ; api_key = "secret_after_repeat_123"', secret: "secret_after_repeat_123" },
    { label: "e1_ftq_close50", raw: 'api_key = f"""{f"'.repeat(50) + '}""" ; api_key = "secret_after_close_123"', secret: "secret_after_close_123" },

    // Explorer 2 Focus 1: Windows-path & f-string format-specifier collision
    { label: "e2_win_bsbsq_direct", raw: 'x=1\napi_key = f"sk_{x:\\\\\\"<10}_bsbsq_sec_123"', secret: "bsbsq_sec_123", checkAst: true },
    { label: "e2_win_bsbsq_sl", raw: 'x=1\ns = f"{x:\\\\\\"<10}" ; api_key = (\n  "fstr_fmt_bs_bs_q_sec_123"\n)', secret: "fstr_fmt_bs_bs_q_sec_123", checkAst: true },
    { label: "e2_win_sq_bsbsq", raw: "x=1\ns = f'{x:\\\\\\'<10}' ; api_key = (\n  'fstr_fmt_sq_bs_bs_q_sec_123'\n)", secret: "fstr_fmt_sq_bs_bs_q_sec_123", checkAst: true },
    { label: "e2_win_tq_bsbsq", raw: 'x=1\ns = f"""{x:\\\\\\"\\"\\"<10}""" ; api_key = (\n  "fstr_fmt_tq_bs_bs_q_sec_123"\n)', secret: "fstr_fmt_tq_bs_bs_q_sec_123", checkAst: true },
    { label: "e2_win_slash_fmt", raw: 'x=1\ns = f"{x:/<10}" ; api_key = (\n  "fstr_fmt_slash_sec_123"\n)', secret: "fstr_fmt_slash_sec_123", checkAst: true },
    { label: "e2_win_conv_r_fmt", raw: 'x=1\ns = f"{x!r:\\\\\\"<10}" ; api_key = (\n  "fstr_conv_r_fmt_sec_123"\n)', secret: "fstr_conv_r_fmt_sec_123", checkAst: true },
    { label: "e2_win_nested_tq", raw: 'x=1\ndoc = """api_key = f"sk_{x:\\\\\\"<10}_nested_bsbsq_sec_123" """', secret: "nested_bsbsq_sec_123", checkAst: true },
    { label: "e2_win_smuggle_data", raw: 'x=1\ns = f"{x:/C:/data/secret}" ; api_key = (\n  "win_smuggle_sec_123"\n)', secret: "win_smuggle_sec_123", checkAst: true, checkWinPathRedacted: true },

    // Explorer 2 Focus 2: "from" & 1jand
    { label: "e2_kw_yield_from", raw: 'def g():\n  yield from"a#b" ; api_key = (\n  "kw_yield_from_sec_123"\n)', secret: "kw_yield_from_sec_123", checkAst: true },
    { label: "e2_kw_raise_from", raw: 'def h():\n  raise ValueError() from"a#b" ; api_key = (\n  "kw_raise_from_sec_123"\n)', secret: "kw_raise_from_sec_123", checkAst: true },
    { label: "e2_kw_raise_from_tight", raw: 'def h():\n  raise ValueError()from"a#b" ; api_key = (\n  "kw_raise_from_tight_sec_123"\n)', secret: "kw_raise_from_tight_sec_123", checkAst: true },
    { label: "e2_kw_1j_and", raw: 'api_key = f"{1jand"a#b"}_kw_1j_and_sec_123"', secret: "kw_1j_and_sec_123", checkAst: true, rawAllowSyntaxWarning: true },
    { label: "e2_kw_0j_and", raw: 'api_key = f"{0jand"a#b"}_kw_0j_and_sec_123"', secret: "kw_0j_and_sec_123", checkAst: true, rawAllowSyntaxWarning: true },
    { label: "e2_kw_1e2j_or", raw: 'api_key = f"{1e2jor"a#b"}_kw_1e2j_or_sec_123"', secret: "kw_1e2j_or_sec_123", checkAst: true, rawAllowSyntaxWarning: true },
    { label: "e2_kw_dot5j_in", raw: 'api_key = f"{.5jin"a#b"}_kw_dot5j_in_sec_123"', secret: "kw_dot5j_in_sec_123", checkAst: true, rawAllowSyntaxWarning: true },

    // Explorer 2 Focus 3: Annotated[...] PEP 701 & >256 / >2000
    { label: "e2_ann_pep701_bracket", raw: 'from typing import Annotated\napi_key: Annotated[str, f"{"]"}"] = "ann_pep701_sec_123"', secret: "ann_pep701_sec_123", checkAst: true },
    { label: "e2_ann_pep701_brace", raw: 'from typing import Annotated\napi_key: Annotated[str, f"{"}"}"] = "ann_pep701_brace_sec_123"', secret: "ann_pep701_brace_sec_123", checkAst: true },
    { label: "e2_ann_rf_pep701", raw: 'from typing import Annotated\napi_key: Annotated[str, rf"{"]"}"] = "ann_rf_pep701_sec_123"', secret: "ann_rf_pep701_sec_123", checkAst: true },
    { label: "e2_ann_pep701_hash", raw: 'from typing import Annotated\nd = {"a#b": 1}\napi_key: Annotated[str, f"x_{d["a#b"]}"] = "ann_pep701_hash_sec_123"', secret: "ann_pep701_hash_sec_123", checkAst: true },
    { label: "e2_ann_ftq_pep701", raw: 'from typing import Annotated\napi_key: Annotated[str, f"""{f"{"]"}"}"""] = "ann_ftq_pep701_sec_123"', secret: "ann_ftq_pep701_sec_123", checkAst: true },
    { label: "e2_ann_over256", raw: `from typing import Annotated\napi_key: Annotated[str, "${"a".repeat(260)}"] = "ann_over256_sec_123"`, secret: "ann_over256_sec_123", checkAst: true },
    { label: "e2_ann_over2000", raw: `from typing import Annotated\napi_key: Annotated[str, "${"a".repeat(2000)}"] = "ann_over2000_sec_123"`, secret: "ann_over2000_sec_123", checkAst: true },

    // Explorer 3: Walrus := RHS continuations
    { label: "e3_walrus_rhs_nl", raw: 'if (\n  api_key :=\n  "walrus_rhs_nl_sec_123"\n): pass', secret: "walrus_rhs_nl_sec_123", checkAst: true },
    { label: "e3_walrus_rhs_cmt", raw: 'if (\n  api_key := # cmt\n  "walrus_rhs_cmt_sec_123"\n): pass', secret: "walrus_rhs_cmt_sec_123", checkAst: true },
    { label: "e3_walrus_rhs_plus_nl", raw: 'if (\n  api_key := "part1_"\n  + "part2_walrus_plus_sec_123"\n): pass', secret: "part2_walrus_plus_sec_123", checkAst: true },
    { label: "e3_walrus_rhs_impl_nl", raw: 'if (\n  api_key := "part1_"\n  "part2_walrus_impl_sec_123"\n): pass', secret: "part2_walrus_impl_sec_123", checkAst: true },
    { label: "e3_walrus_rhs_paren_nl", raw: 'if (\n  api_key := ("part1_")\n  + "part2_walrus_paren_sec_123"\n): pass', secret: "part2_walrus_paren_sec_123", checkAst: true },
    { label: "e3_walrus_comp_nl", raw: '[api_key :=\n "comp_walrus_sec_123" for _ in [1]]', secret: "comp_walrus_sec_123", checkAst: true },
    { label: "e3_list_walrus_plus", raw: '[api_key := ("part1_")\n  + "part2_list_walrus_sec_123" for _ in [1]]', secret: "part2_list_walrus_sec_123", checkAst: true },
    { label: "e3_walrus_fstr_nested", raw: 'x=1\ns = f"{ (api_key :=\n \'fstr_walrus_sec_123\') }"', secret: "fstr_walrus_sec_123", checkAst: true },
    { label: "e3_walrus_call_arg", raw: 'def f(v): return v\nf(api_key :=\n "call_walrus_sec_123")', secret: "call_walrus_sec_123", checkAst: true },
    { label: "e3_esc_walrus_in_tq", raw: 'code = """if (\n  api_key :=\n  \\"esc_walrus_sec_123\\"\n): pass"""', secret: "esc_walrus_sec_123", checkAst: true },

    // Explorer 3: Kwarg & def annotated params
    { label: "e3_kwarg_rhs_nl", raw: 'def f(**kw): pass\nf(\n  api_key =\n  "kwarg_rhs_nl_sec_123"\n)', secret: "kwarg_rhs_nl_sec_123", checkAst: true },
    { label: "e3_kwarg_rhs_cmt", raw: 'def f(**kw): pass\nf(\n  api_key = # cmt\n  "kwarg_rhs_cmt_sec_123"\n)', secret: "kwarg_rhs_cmt_sec_123", checkAst: true },
    { label: "e3_kwarg_lhs_nl", raw: 'def f(**kw): pass\nf(\n  api_key\n  = "kwarg_lhs_nl_sec_123"\n)', secret: "kwarg_lhs_nl_sec_123", checkAst: true },
    { label: "e3_kwarg_plus_nl", raw: 'def f(**kw): pass\nf(\n  api_key = "part1_"\n  + "part2_kwarg_plus_sec_123"\n)', secret: "part2_kwarg_plus_sec_123", checkAst: true },
    { label: "e3_kwarg_impl_nl", raw: 'def f(**kw): pass\nf(\n  api_key = "part1_"\n  "part2_kwarg_impl_sec_123"\n)', secret: "part2_kwarg_impl_sec_123", checkAst: true },
    { label: "e3_kwarg_paren_nl", raw: 'def f(**kw): pass\nf(api_key=("part1_")\n  + "part2_kwarg_paren_sec_123")', secret: "part2_kwarg_paren_sec_123", checkAst: true },
    { label: "e3_def_ann_nl", raw: 'def f(\n  api_key: str =\n  "def_ann_nl_sec_123"\n): pass', secret: "def_ann_nl_sec_123", checkAst: true },
    { label: "e3_def_ann_lhs_nl", raw: 'def f(\n  api_key: str\n  = "def_ann_lhs_nl_sec_123"\n): pass', secret: "def_ann_lhs_nl_sec_123", checkAst: true },
    { label: "e3_def_ann_plus", raw: 'def f(\n  api_key: str = "part1_"\n  + "part2_def_ann_plus_sec_123"\n): pass', secret: "part2_def_ann_plus_sec_123", checkAst: true },
    { label: "e3_fstr_nested_kwarg", raw: 'def f(**kw): return kw\ns = f"{f(\n  api_key =\n  \'fstr_kwarg_nl_sec_123\'\n)}"', secret: "fstr_kwarg_nl_sec_123", checkAst: true },
    { label: "e3_esc_kwarg_in_tq", raw: 'code = """f(\n  api_key =\n  \\"esc_kwarg_sec_123\\"\n)"""', secret: "esc_kwarg_sec_123", checkAst: true },

    // Explorer 3: Triple-quoted keys, subscript comment, parenthesized dict key, missing-comma dict \n:
    { label: "e3_triple_dict_dq", raw: 'd = {"""api_key""": "triple_dict_dq_sec_123"}', secret: "triple_dict_dq_sec_123", checkAst: true },
    { label: "e3_triple_dict_sq", raw: "d = {'''api_key''': 'triple_dict_sq_sec_123'}", secret: "triple_dict_sq_sec_123", checkAst: true },
    { label: "e3_triple_dict_raw", raw: 'd = {r"""api_key""": "triple_dict_raw_sec_123"}', secret: "triple_dict_raw_sec_123", checkAst: true },
    { label: "e3_triple_dict_nl", raw: 'd = {\n  """api_key"""\n  :\n  "triple_dict_nl_sec_123"\n}', secret: "triple_dict_nl_sec_123", checkAst: true },
    { label: "e3_sub_tq_bracket", raw: 'cfg = {}\ncfg["""api_key"""] = "sub_tq_sec_123"', secret: "sub_tq_sec_123", checkAst: true },
    { label: "e3_esc_tq_dict", raw: 'code = """d = {\\"\\"\\"api_key\\"\\"\\": \\"esc_tq_dict_sec_123\\"}"""', secret: "esc_tq_dict_sec_123", checkAst: true },
    { label: "e3_sub_cmt_bracket", raw: 'cfg = {}\ncfg["api_key" # cmt\n] = "sub_cmt_sec_123"', secret: "sub_cmt_sec_123", checkAst: true },
    { label: "e3_dict_paren_key", raw: 'd = {("api_key"): "dict_paren_key_sec_123"}', secret: "dict_paren_key_sec_123", checkAst: true },
    { label: "e3_dict_paren_nl", raw: 'd = {\n  ("api_key"\n  ) # cmt\n  : "dict_paren_nl_sec_123"\n}', secret: "dict_paren_nl_sec_123", checkAst: true },
    { label: "e3_missing_comma_dict_nl", raw: 'd = {\n  "api_key": "short"\n  "secret_key"\n  : "missing_comma_nl_sec_123"\n}', secret: "missing_comma_nl_sec_123" },
  ]

  const r27AstItems: Array<{ label: string; code: string; allowSyntaxWarning?: boolean }> = []
  for (const vec of r27SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    if (vec.checkWinPathRedacted) {
      expect(clean).toContain("[REDACTED_WIN_PATH]")
      expect(clean).toContain("x:/")
    }
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r27AstItems.push({ label: `${vec.label}_raw`, code: vec.raw, allowSyntaxWarning: vec.rawAllowSyntaxWarning })
      r27AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign preservation & non-keyword contrast vectors
  const r27BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "e1_benign_ftq_ok", raw: 's = f"""{f"ok"}"""', checkAst: true },
    { label: "e1_benign_nested_hash", raw: 'x=1\ny=2\ns = f"{x:{f"{y:#}"}}"', checkAst: true },
    { label: "e1_benign_mask", raw: 'api_key = f"""{f"[MASK]"}"""', checkAst: true },

    { label: "e2_benign_fstr_bsbsq", raw: 'x = 1\ns = f"{x:\\\\\\"<10}"', checkAst: true },
    { label: "e2_benign_fstr_sq_bsbsq", raw: "x = 1\ns = f'{x:\\\\\\'<10}'", checkAst: true },
    { label: "e2_benign_fstr_tq_bsbsq", raw: 'x = 1\ns = f"""{x:\\\\\\"\\"\\"<10}"""', checkAst: true },
    { label: "e2_benign_fstr_slash", raw: 'x = 42\ns = f"{x:/<10}"', checkAst: true },
    { label: "e2_benign_fstr_conv_r", raw: 'x = 1\ns = f"{x!r:\\\\\\"<10}"', checkAst: true },
    { label: "e2_benign_fstr_4bs", raw: 'x = 1\ns = f"{x:\\\\\\\\<10}"', checkAst: true },
    { label: "e2_benign_foo_from", raw: 'foo_from"a#b" ; api_key = (\n  "not_a_secret_123"\n)' },
    { label: "e2_benign_from_r", raw: 'from_r"a#b" ; api_key = (\n  "not_a_secret_123"\n)' },
    { label: "e2_benign_1from", raw: '1from"a#b" ; api_key = (\n  "not_a_secret_123"\n)' },
    { label: "e2_benign_0x1jand", raw: '0x1jand"a#b" ; api_key = (\n  "not_a_secret_123"\n)' },
    { label: "e2_benign_foo_jand", raw: 'foo_jand"a#b" ; api_key = (\n  "not_a_secret_123"\n)' },
    { label: "e2_benign_ann_short", raw: 'from typing import Annotated\napi_key: Annotated[str, f"{"]"}"] = "short"', checkAst: true },
    { label: "e2_benign_ann_over256_short", raw: `from typing import Annotated\napi_key: Annotated[str, "${"a".repeat(260)}"] = "short"`, checkAst: true },

    { label: "e3_benign_walrus_short_nl", raw: 'if (api_key := "short"\n): pass', checkAst: true },
    { label: "e3_benign_walrus_comp_short", raw: '[api_key := "short"\n for _ in [1]]', checkAst: true },
    { label: "e3_benign_walrus_and_cond", raw: 'other_cond = True\nif ((api_key := "short")\nand other_cond): pass', checkAst: true },
    { label: "e3_benign_kwarg_short_comma", raw: 'def f(**kw): pass\nf(api_key="short"\n, other="x")', checkAst: true },
    { label: "e3_benign_kwarg_short_nl", raw: 'def f(**kw): pass\nf(\n  api_key="short"\n)', checkAst: true },
    { label: "e3_benign_top_assign_next", raw: 'api_key = "short"\nother = "val_should_keep_123"', checkAst: true },
    { label: "e3_benign_top_assign_doc", raw: 'api_key = "short"\n"standalone_docstring_123"', checkAst: true },
    { label: "e3_benign_missing_comma_dict", raw: 'd = {\n  "api_key": "short"\n  "other_key"\n  : "other_val_keep"\n}' },
    { label: "e3_benign_triple_dict_short", raw: 'd = {"""api_key""": "short"}', checkAst: true },
    { label: "e3_benign_def_ann_short", raw: 'def f(\n  api_key: str = "short"\n): pass', checkAst: true },
    { label: "e3_benign_def_ann_no_eq", raw: 'def f(\n  api_key: str\n): pass', checkAst: true },
    { label: "e3_benign_if_paren_body", raw: 'if ("api_key"): "body_should_keep_123"', checkAst: true },
    { label: "e3_benign_if_sub_sl", raw: 'cfg = {"api_key": True}\nif cfg["api_key"]: "body_should_keep_123"', checkAst: true },
    { label: "e3_benign_if_sub_ml", raw: 'cfg = {"api_key": True}\nif cfg[\n  "api_key"\n]: "body_should_keep_123"', checkAst: true },
    { label: "e3_benign_tq_doc_in_call", raw: 'def f(x): return x\nf("""api_key = "short"\n"next_paragraph_keep_123" """)', checkAst: true },
  ]
  for (const b of r27BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r27AstItems.push({ label: b.label, code: b.raw })
  }

  // Real Windows path redaction contrast inside unclosed f-string prose
  expect(sanitizeDraftText('note = f"{x\nC:\\\\Users\\\\alice')).toBe('note = f"{x\n[REDACTED_WIN_PATH]')
  expect(sanitizeDraftText('s = f"{x:/C:/Users/alice/secret}"')).toBe('s = f"{x:/C:[REDACTED_PATH]}"')
  expect(sanitizeDraftText('s = f"{x:/C:/data/secret}"')).toBe('s = f"{x:/[REDACTED_WIN_PATH]}"')

  assertPythonAstAll(r27AstItems)

  // 3. O(n) scaling checks across all R27 stress builders (25KB -> 100KB)
  const r27ScaleExpectFalse: Array<(n: number) => string> = [
    // Explorer 1
    n => 'api_key = f"""{f"'.repeat(Math.floor(n / 16)),
    n => "api_key = f'''{f'".repeat(Math.floor(n / 16)),
    n => 'api_key = f"""{#'.repeat(Math.floor(n / 16)),
    n => 'api_key = f"{x:{f"'.repeat(Math.floor(n / 17)),
    n => 'api_key = f"""{x:#{f"'.repeat(Math.floor(n / 19)),
    n => 'x = f"{f"' + 'api_key = f"""{f"'.repeat(Math.floor(Math.max(0, n - 9) / 16)),
    n => 'api_key = f"{f"api_key = f"""{f"'.repeat(Math.floor(n / 30)),
    n => 'api_key = f"""{ {"k": f"'.repeat(Math.floor(n / 22)),
    // Explorer 2
    n => 'api_key: ['.repeat(Math.floor(n / 10)),
    n => { const k = Math.floor(n / 20); return 'api_key: ['.repeat(k) + "a".repeat(k * 8) + "]".repeat(k) },
    n => 'api_key: ['.repeat(Math.floor(n / 40)) + 'api_key: str | '.repeat(Math.floor(n / 20)),
    n => 'api_key: Annotated[str, f"{'.repeat(Math.floor(n / 27)),
    n => 'api_key: Annotated[str, "unclosed\n'.repeat(Math.floor(n / 34)),
    n => 's = f"{x:\\\\\\"<10}"\n'.repeat(Math.floor(n / 19)),
    // Explorer 3
    n => 'if (\n  api_key := ("a")\n' + '  + "b"\n'.repeat(Math.floor(n / 8)) + '): pass',
    n => 'f(\n  api_key = ("a")\n' + '  + "b"\n'.repeat(Math.floor(n / 8)) + ")",
    n => "(".repeat(Math.floor(n / 2)) + ")".repeat(Math.floor(n / 2)),
    n => "(\n  api_key\n" + "  # api_key\n".repeat(Math.floor(n / 12)) + ")",
    n => "d = {\n" + '  """api_key""": "a",\n'.repeat(Math.floor(n / 22)) + "}",
    n => "d = {\n" + '  "api_key": "short"\n  "other_key"\n  : "x"\n'.repeat(Math.floor(n / 42)) + "}",
  ]
  for (const build of r27ScaleExpectFalse) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
  }

  // scanlayer_tq_f_tail: verify secret_tail_123 is redacted at both 25KB and 100KB in O(n)
  const buildTail = (n: number) => 'x = f"""{f"'.repeat(Math.floor(Math.max(0, n - 25) / 13)) + '\napi_key = "secret_tail_123"'
  assertLinearScaling(buildTail, s => {
    expect(hasSecretAssignment(s)).toBe(true)
    const cleanTail = sanitizeDraftText(s)
    expect(cleanTail).not.toContain("secret_tail_123")
  })
}, 30_000)

test("Tier 5 R28 对抗硬化：括号下标键、参数注解换行冒号、外层转义字符串状态、链式赋值、带注释下标注解、深层f-string字典与控制流/lambda防误杀", () => {
  const ws = createWorkspace("Tier5-R28对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret vectors across Explorer 2 (29) + Explorer 3 D1/D2/D3 (16) = 45 cases
  const r28SecretVectors: Array<{ label: string; raw: string; secret: string; checkAst?: boolean }> = [
    // Explorer 2: Parenthesized subscript keys, multiline/commented param annotations, escaped outer LineStrFrame (29 cases)
    { label: "e2_cfg_paren_eq", raw: 'cfg = {}\ncfg[("api_key")] = "cfg_paren_sec_123"', secret: "cfg_paren_sec_123", checkAst: true },
    { label: "e2_cfg_nested_paren_eq", raw: 'cfg = {}\ncfg[(("api_key"))] = "cfg_nested_paren_sec_123"', secret: "cfg_nested_paren_sec_123", checkAst: true },
    { label: "e2_cfg_nested_paren_ml", raw: 'cfg = {}\ncfg[(("api_key"))] = (\n  "cfg_nested_paren_ml_sec_123"\n)', secret: "cfg_nested_paren_ml_sec_123", checkAst: true },
    { label: "e2_cfg_ml_paren_eq", raw: 'cfg = {}\ncfg[\n  ("api_key")\n] = (\n  "cfg_ml_paren_sec_123"\n)', secret: "cfg_ml_paren_sec_123", checkAst: true },
    { label: "e2_cfg_paren_cmt", raw: 'cfg = {}\ncfg[("api_key" # cmt\n)] = "cfg_paren_cmt_sec_123"', secret: "cfg_paren_cmt_sec_123", checkAst: true },
    { label: "e2_cfg_paren_cmt2", raw: 'cfg = {}\ncfg[("api_key") # cmt\n] = "cfg_paren_cmt2_sec_123"', secret: "cfg_paren_cmt2_sec_123", checkAst: true },
    { label: "e2_cfg_paren_tq", raw: 'cfg = {}\ncfg[("""api_key""")] = "cfg_paren_tq_sec_123"', secret: "cfg_paren_tq_sec_123", checkAst: true },
    { label: "e2_cfg_paren_rtq", raw: 'cfg = {}\ncfg[(r"""api_key""")] = "cfg_paren_rtq_sec_123"', secret: "cfg_paren_rtq_sec_123", checkAst: true },
    { label: "e2_cfg_paren_plus", raw: 'cfg = {}\ncfg[("api_key")] = ("part1_"\n  + "part2_cfg_paren_plus_sec_123")', secret: "part2_cfg_paren_plus_sec_123", checkAst: true },
    { label: "e2_cfg_paren_rplus", raw: 'cfg = {}\ncfg[("api_key")] = ("part1_") + "part2_cfg_paren_rplus_sec_123"', secret: "part2_cfg_paren_rplus_sec_123", checkAst: true },
    { label: "e2_cfg_paren_lc", raw: 'cfg = {}\ncfg[("api_key")] = \\\n  "cfg_paren_lc_sec_123"', secret: "cfg_paren_lc_sec_123", checkAst: true },
    { label: "e2_cfg_paren_ann", raw: 'cfg = {}\ncfg[("api_key")]: str = "cfg_paren_ann_sec_123"', secret: "cfg_paren_ann_sec_123", checkAst: true },
    { label: "e2_dict_paren_eq", raw: 'd = {("api_key"): "dict_paren_sec_123"}', secret: "dict_paren_sec_123", checkAst: true },
    { label: "e2_dict_dbl_paren_eq", raw: 'd = {(("api_key")): "dict_dbl_paren_sec_123"}', secret: "dict_dbl_paren_sec_123", checkAst: true },
    { label: "e2_esc_tq_sub", raw: 'code = """cfg[("api_key")] = \\"cfg_esc_tq_sec_123\\""""', secret: "cfg_esc_tq_sec_123", checkAst: true },
    { label: "e2_esc_dq_sub", raw: 'code = "cfg[(\\"api_key\\")] = \\"cfg_esc_dq_sec_123\\""', secret: "cfg_esc_dq_sec_123", checkAst: true },
    { label: "e2_raw_tq_esc_sub", raw: 'code = r"""cfg[(\\"api_key\\")] = \\"cfg_raw_esc_sec_123\\""""', secret: "cfg_raw_esc_sec_123", checkAst: true },
    { label: "e2_raw_str_then_sub", raw: 'code = r"""s = \\"hello\\"; cfg[(\\"api_key\\")] = \\"raw_str_sub_sec_123\\""""', secret: "raw_str_sub_sec_123", checkAst: true },
    { label: "e2_raw_str_then_dict", raw: 'code = r"""s = \\"hello\\"; d = {(\\"api_key\\"): \\"raw_str_dict_sec_123\\"}"""', secret: "raw_str_dict_sec_123", checkAst: true },
    { label: "e2_tq_dbl_esc_sub", raw: 'code = """cfg[(\\\\"api_key\\\\")] = \\\\"tq_dbl_esc_sec_123\\\\" """', secret: "tq_dbl_esc_sec_123", checkAst: true },
    { label: "e2_def_nl_colon", raw: 'def f(\n  api_key\n  : str =\n  "def_nl_colon_sec_123"\n): pass', secret: "def_nl_colon_sec_123", checkAst: true },
    { label: "e2_def_nl_ann", raw: 'from typing import Annotated\ndef f(\n  api_key\n  : Annotated[str, "x"] =\n  "def_nl_ann_sec_123"\n): pass', secret: "def_nl_ann_sec_123", checkAst: true },
    { label: "e2_def_cmt_colon", raw: 'def f(\n  api_key # cmt\n  : str = "def_cmt_colon_sec_123"\n): pass', secret: "def_cmt_colon_sec_123", checkAst: true },
    { label: "e2_def_cmt_all", raw: 'def f(\n  api_key # c1\n  : # c2\n  str # c3\n  = # c4\n  "def_cmt_all_sec_123"\n): pass', secret: "def_cmt_all_sec_123", checkAst: true },
    { label: "e2_def_union", raw: 'def f(\n  api_key\n  : str | None = "def_union_sec_123"\n): pass', secret: "def_union_sec_123", checkAst: true },
    { label: "e2_def_fwd", raw: 'def f(\n  api_key\n  : "Annotated[str, 1]" = "def_fwd_sec_123"\n): pass', secret: "def_fwd_sec_123", checkAst: true },
    { label: "e2_def_plus", raw: 'def f(\n  api_key\n  : str = "part1_"\n  + "part2_def_plus_sec_123"\n): pass', secret: "part2_def_plus_sec_123", checkAst: true },
    { label: "e2_raw_str_then_def_nl", raw: 'code = r"""s = \\"hello\\"; def f(\n  api_key\n  : str = \\"raw_str_def_sec_123\\"\n): pass"""', secret: "raw_str_def_sec_123", checkAst: true },
    { label: "e2_raw_str_then_kwarg_nl", raw: 'code = r"""s = \\"hello\\"; f(\n  api_key =\n  \\"raw_str_kwarg_nl_sec_123\\"\n)"""', secret: "raw_str_kwarg_nl_sec_123", checkAst: true },

    // Explorer 3: D1 chained assignments (9), D2a commented subscript ann (3), D2b depth-3 f-string paren dict (1), D3 secret contrasts (3) = 16 cases
    { label: "e3_d1_chained_lhs", raw: 'api_key = y = "chained_lhs_sec_123"', secret: "chained_lhs_sec_123", checkAst: true },
    { label: "e3_d1_chained_3", raw: 'api_key = y = z = "chained_3_sec_123"', secret: "chained_3_sec_123", checkAst: true },
    { label: "e3_d1_chained_sub", raw: 'cfg = {}\napi_key = cfg["k"] = "chained_sub_sec_123"', secret: "chained_sub_sec_123", checkAst: true },
    { label: "e3_d1_chained_cfg_y", raw: 'cfg = {}\ncfg["api_key"] = y = "chained_cfg_y_sec_123"', secret: "chained_cfg_y_sec_123", checkAst: true },
    { label: "e3_d1_chained_cfg_cfg", raw: 'cfg = {}\ncfg["api_key"] = cfg["b"] = "chained_cfg_cfg_sec_123"', secret: "chained_cfg_cfg_sec_123", checkAst: true },
    { label: "e3_d1_chained_attr", raw: 'class O: pass\no = O()\napi_key = o.attr = "chained_attr_sec_123"', secret: "chained_attr_sec_123", checkAst: true },
    { label: "e3_d1_chained_paren_nl", raw: 'api_key = y = (\n  "chained_paren_sec_123"\n)', secret: "chained_paren_sec_123", checkAst: true },
    { label: "e3_d1_chained_fstr", raw: 'x = 1\napi_key = y = f"sk_{x}_chained_fstr_sec_123"', secret: "chained_fstr_sec_123", checkAst: true },
    { label: "e3_d1_chained_plus", raw: 'api_key = y = ("part1_" + "part2_chained_sec_123")', secret: "part2_chained_sec_123", checkAst: true },
    { label: "e3_d2a_sub_cmt_ann", raw: 'cfg = {}\ncfg["api_key" # cmt\n]: str = "sub_cmt_ann_sec_123"', secret: "sub_cmt_ann_sec_123", checkAst: true },
    { label: "e3_d2a_sub_tq_cmt_ann", raw: 'cfg = {}\ncfg["""api_key""" # cmt\n]: str = "sub_tq_cmt_ann_sec_123"', secret: "sub_tq_cmt_ann_sec_123", checkAst: true },
    { label: "e3_d2a_sub_raw_cmt_ann", raw: 'cfg = {}\ncfg[r"api_key" # cmt\n]: str = "sub_raw_cmt_ann_sec_123"', secret: "sub_raw_cmt_ann_sec_123", checkAst: true },
    { label: "e3_d2b_depth3_fstr_paren_dict", raw: 'a = """b = \'\'\'c = "s = f\'{ {(\\\\\'api_key\\\\\'): \\\\\'deep3_fstr_paren_sec_123\\\\\'} }\'"\'\'\'"""', secret: "deep3_fstr_paren_sec_123", checkAst: true },
    { label: "e3_ret_dict_secret", raw: 'def fn(api_key):\n  return {api_key: "ret_dict_sec_123"}', secret: "ret_dict_sec_123", checkAst: true },
    { label: "e3_ret_quoted_dict_secret", raw: 'def fn():\n  return {"api_key": "ret_quoted_dict_sec_123"}', secret: "ret_quoted_dict_sec_123", checkAst: true },
    { label: "e3_if_inline_dict", raw: 'if {"api_key": "if_inline_dict_sec_123"}: pass', secret: "if_inline_dict_sec_123", checkAst: true },
  ]

  const r28AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r28SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r28AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r28AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign preservation & negative contrast vectors: Explorer 2 (14) + Explorer 3 (13) = 27 cases
  const r28BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Explorer 2 (14 cases)
    { label: "e2_benign_if_paren_sub", raw: 'cfg = {"api_key": True}\nif cfg[\n  ("api_key")\n]: "benign_body_123456"', checkAst: true },
    { label: "e2_benign_if_paren_cmt", raw: 'cfg = {"api_key": True}\nif cfg[(("api_key") # cmt\n)]: "benign_body2_123456"', checkAst: true },
    { label: "e2_benign_if_paren_cmp", raw: 'cfg = {"api_key": "x"}\nif cfg[("api_key")] == "benign_cmp_123456": pass', checkAst: true },
    { label: "e2_benign_if_nested_cmp", raw: 'cfg = {"api_key": "x"}\nif cfg[(("api_key"))] == "benign_nested_cmp_123456": pass', checkAst: true },
    { label: "e2_benign_sub_next_stmt", raw: 'cfg = {}\ncfg[("api_key")] = "short"\n"standalone_next_123456"', checkAst: true },
    { label: "e2_benign_slice_2", raw: 'df = {}\napi_key = 0\nx = df[\n  api_key\n  : "benign_slice_123456"\n]', checkAst: true },
    { label: "e2_benign_slice_3", raw: 'df = {}\napi_key = 0\nx = df[\n  api_key\n  : "benign_stop_123456"\n  : 2\n]', checkAst: true },
    { label: "e2_benign_def_no_eq", raw: 'def f(\n  api_key\n  : str\n): pass', checkAst: true },
    { label: "e2_benign_def_short", raw: 'def f(\n  api_key\n  : str = "short"\n): pass', checkAst: true },
    { label: "e2_benign_def_fwd_no_eq", raw: 'def f(\n  api_key\n  : "ForwardRefType123456"\n): pass', checkAst: true },
    { label: "e2_benign_lambda_nl", raw: 'fn = (\n  lambda api_key\n  : "benign_lambda_123456"\n)', checkAst: true },
    { label: "e2_benign_raw_if_esc", raw: 'code = r"""s = \\"hello\\"; if cfg[(\\"api_key\\")]: \\"benign_raw_123456\\""""', checkAst: true },
    { label: "e2_benign_sub_mask", raw: 'cfg = {}\ncfg[("api_key")] = "[MASK]"', checkAst: true },
    { label: "e2_benign_raw_def_no_eq", raw: 'code = r"""s = \\"hello\\"; def f(api_key: str): pass"""', checkAst: true },

    // Explorer 3 (13 cases)
    { label: "e3_d3_if_oneline", raw: 'api_key = True\nif api_key: "benign_if_body_12345"', checkAst: true },
    { label: "e3_d3_elif_oneline", raw: 'api_key = True\nif False: pass\nelif api_key: "benign_elif_body_12345"', checkAst: true },
    { label: "e3_d3_while_oneline", raw: 'api_key = False\nwhile api_key: "benign_while_body_12345"', checkAst: true },
    { label: "e3_d3_lambda_assign", raw: 'benign_lam = lambda api_key: "benign_lambda_12345"', checkAst: true },
    { label: "e3_d3_lambda_multi", raw: 'benign_lam = lambda x, api_key: "benign_lambda_multi_12345"', checkAst: true },
    { label: "e3_d3_if_and", raw: 'x = True\napi_key = True\nif x and api_key: "benign_and_if_12345"', checkAst: true },
    { label: "e3_d3_if_not", raw: 'api_key = False\nif not api_key: "benign_not_if_12345"', checkAst: true },
    { label: "e3_neg_chained_eq", raw: 'y = "x"\napi_key = y == "benign_eq_cmp_12345"', checkAst: true },
    { label: "e3_neg_call_kwarg", raw: 'def fn(**kw): return kw\napi_key = fn(other="benign_kwarg_12345")', checkAst: true },
    { label: "e3_neg_if_sub_cmt", raw: 'cfg = {"api_key": True}\nif cfg["api_key" # cmt\n]: "benign_sub_cmt_12345"', checkAst: true },
    { label: "e3_neg_dict_sub_cmt", raw: 'cfg = {"api_key": "k"}\nd = {cfg["api_key" # cmt\n]: "benign_dict_sub_12345"}', checkAst: true },
    { label: "e3_neg_dict_lambda", raw: 'd = {"fn": lambda api_key: "benign_dict_lam_12345"}', checkAst: true },
    { label: "e3_neg_if_walrus_and", raw: 'api_key = True\nif (d := {"a": 1}) and api_key: "benign_walrus_and_12345"', checkAst: true },
  ]
  for (const b of r28BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r28AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r28AstItems)

  // 3. O(n) scaling checks across Explorer 2 (6+1) + Explorer 3 (10) = 17 builders via assertLinearScaling
  const r28ScaleExpectFalse: Array<(n: number) => string> = [
    // Explorer 2
    n => 'cfg = {}\n' + 'cfg[(("api_key"))] = "short"\n'.repeat(Math.floor(n / 28)),
    n => 'cfg[(("api_key" '.repeat(Math.floor(n / 16)),
    n => {
      const k = Math.floor(Math.max(0, n - 20) / 2)
      return "cfg[" + "(".repeat(k) + '"api_key"' + ")".repeat(k) + '] = "short"'
    },
    n => 'def f(\n' + '  api_key\n  : str,\n'.repeat(Math.floor(n / 19)) + '): pass',
    n => '(\n  api_key\n  : ' + 'str | '.repeat(Math.floor(Math.max(0, n - 20) / 6)) + 'None\n)',
    n => '(\n  api_key\n  : Annotated['.repeat(Math.floor(n / 25)),
    n => 'code = r"""\n' + 's = \\"hello\\"; cfg[("api_key")] = "short"\n'.repeat(Math.floor(n / 41)) + '"""',
    // Explorer 3
    n => 'api_key = y = '.repeat(Math.floor(n / 14)) + 'None',
    n => 'api_key = cfg["k"] = '.repeat(Math.floor(n / 21)) + 'None',
    n => 'api_key = cfg["k" '.repeat(Math.floor(n / 19)),
    n => 'api_key = cfg['.repeat(Math.floor(n / 14)),
    n => 'api_key = cfg['.repeat(Math.floor(n / 14)) + '"k"' + ']'.repeat(Math.floor(n / 14)),
    n => 'api_key = o.attr == "short"\n'.repeat(Math.floor(n / 28)),
    n => 'api_key = cfg["k"] == "short"\n'.repeat(Math.floor(n / 28)),
    n => 'if api_key: "benign_if_12345"\n'.repeat(Math.floor(n / 29)),
    n => 'f = lambda api_key: "benign_lam_12345"\n'.repeat(Math.floor(n / 37)),
    n => 'if cfg["api_key" # cmt\n]: "benign_12345"\n'.repeat(Math.floor(n / 39)),
  ]
  for (const build of r28ScaleExpectFalse) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
  }
}, 30_000)

test("Tier 5 R29 对抗硬化：括号目标LHS与链式赋值、转义前向引用注解、lambda默认字典与字符串内lambda、闭合下标换行边界、match/case字典守卫与深层切片栈", () => {
  const ws = createWorkspace("Tier5-R29对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret vectors across Challenge 1, 2, 3, and 4b contrast
  const r29SecretVectors: Array<{ label: string; raw: string; secret: string; checkAst?: boolean }> = [
    // Challenge 1: Parenthesized LHS & chained targets (incl. reviewer_r28_2 hypC)
    { label: "r29_paren_lhs", raw: '(api_key) = "paren_lhs_sec_123"', secret: "paren_lhs_sec_123", checkAst: true },
    { label: "r29_dbl_paren_lhs", raw: '((api_key)) = "dbl_paren_lhs_sec_123"', secret: "dbl_paren_lhs_sec_123", checkAst: true },
    { label: "r29_paren_lhs_nl", raw: '(\n  api_key\n) = "paren_lhs_nl_sec_123"', secret: "paren_lhs_nl_sec_123", checkAst: true },
    { label: "r29_paren_ann_eq", raw: '(api_key): str = "paren_ann_eq_sec_123"', secret: "paren_ann_eq_sec_123", checkAst: true },
    { label: "r29_paren_sub_lhs", raw: 'cfg = {}\n(cfg["api_key"]) = "paren_sub_lhs_sec_123"', secret: "paren_sub_lhs_sec_123", checkAst: true },
    { label: "r29_paren_sub_paren_lhs", raw: 'cfg = {}\n(cfg[("api_key")]) = "paren_sub_paren_sec_123"', secret: "paren_sub_paren_sec_123", checkAst: true },
    { label: "r29_dbl_paren_sub_dbl_paren", raw: 'cfg = {}\n((cfg[(("api_key"))])) = "dbl_paren_sub_dbl_sec_123"', secret: "dbl_paren_sub_dbl_sec_123", checkAst: true },
    { label: "r29_paren_sub_ann_eq", raw: 'cfg = {}\n(cfg[("api_key")]): str = "paren_sub_ann_sec_123"', secret: "paren_sub_ann_sec_123", checkAst: true },
    { label: "r29_chain_paren_mid", raw: 'api_key = (y) = "chain_paren_mid_sec_123"', secret: "chain_paren_mid_sec_123", checkAst: true },
    { label: "r29_chain_dbl_paren_mid", raw: 'api_key = ((y)) = "chain_dbl_paren_mid_sec_123"', secret: "chain_dbl_paren_mid_sec_123", checkAst: true },
    { label: "r29_chain_paren_sub", raw: 'cfg = {}\napi_key = (cfg["k"]) = "chain_paren_sub_sec_123"', secret: "chain_paren_sub_sec_123", checkAst: true },
    { label: "r29_chain_paren_attr", raw: 'class O: pass\no = O()\napi_key = (o.attr) = "chain_paren_attr_sec_123"', secret: "chain_paren_attr_sec_123", checkAst: true },
    { label: "r29_chain_paren_dot_attr", raw: 'class O: pass\no = O()\napi_key = (o).attr = "chain_paren_dot_attr_sec_123"', secret: "chain_paren_dot_attr_sec_123", checkAst: true },
    { label: "r29_chain_paren_t2", raw: 'x = (api_key) = "chain_paren_t2_sec_123"', secret: "chain_paren_t2_sec_123", checkAst: true },
    { label: "r29_chain_both_paren", raw: '(x) = (api_key) = (y) = "chain_both_paren_sec_123"', secret: "chain_both_paren_sec_123", checkAst: true },
    { label: "r29_paren_dict_key", raw: 'd = {(api_key): "paren_dict_key_sec_123"}', secret: "paren_dict_key_sec_123", checkAst: true },

    // Challenge 2: Escaped forward-reference type annotations
    { label: "r29_raw_ann_esc_fwd", raw: 'code = r"""api_key: \\"str\\" = \\"raw_ann_esc_sec_123\\""""', secret: "raw_ann_esc_sec_123", checkAst: true },
    { label: "r29_raw_ann_esc_prefixed", raw: 'code = r"""api_key: r\\"str\\" = \\"raw_ann_r_esc_sec_123\\""""', secret: "raw_ann_r_esc_sec_123", checkAst: true },
    { label: "r29_raw_def_esc_fwd", raw: 'code = r"""def f(\n  api_key\n  : \\"Annotated[str, 1]\\" = \\"raw_def_esc_sec_123\\"\n): pass"""', secret: "raw_def_esc_sec_123", checkAst: true },
    { label: "r29_tq_ann_esc_fwd", raw: 'code = """api_key: \\"str\\" = \\"tq_ann_esc_sec_123\\""""', secret: "tq_ann_esc_sec_123", checkAst: true },
    { label: "r29_esc_ann_fwd", raw: 'api_key: \\"str\\" = \\"esc_ann_sec_123\\"', secret: "esc_ann_sec_123" },

    // Challenge 3: Dict literals in lambda defaults & "lambda" in string literals (incl. reviewer_r28_2 hypA)
    { label: "r29_lambda_default_dict", raw: 'api_key = "k"\nfn = lambda x={api_key: "lambda_def_dict_sec_123"}: x', secret: "lambda_def_dict_sec_123", checkAst: true },
    { label: "r29_lambda_default_list_dict", raw: 'api_key = "k"\nfn = lambda x=[{api_key: "lambda_list_dict_sec_123"}]: x', secret: "lambda_list_dict_sec_123", checkAst: true },
    { label: "r29_lambda_str_and_dict", raw: 'def f(a, b): return b\napi_key = "k"\nf("lambda", {api_key: "lambda_in_str_sec_123"})', secret: "lambda_in_str_sec_123", checkAst: true },
    { label: "r29_dict_lambda_str_key", raw: 'api_key = "k"\nd = {"s": "lambda", api_key: "dict_lambda_str_sec_123"}', secret: "dict_lambda_str_sec_123", checkAst: true },
    { label: "r29_fstr_lambda_default_dict", raw: 'api_key = "k"\ns = f"{(lambda x={api_key: \'fstr_lam_dict_sec_123\'}: x)(1)}"', secret: "fstr_lam_dict_sec_123", checkAst: true },
    { label: "r29_fstr_nested_list_dict", raw: 'api_key = "k"\ns = f"{[{api_key: \'fstr_list_dict_sec_123\'}]}"', secret: "fstr_list_dict_sec_123", checkAst: true },

    // Challenge 4b contrast: ternary if inside dict literal must still redact
    { label: "r29_ret_dict_if_expr", raw: 'def fn(api_key, cond):\n  return {api_key: "ret_if_secret_123" if cond else "other"}', secret: "ret_if_secret_123", checkAst: true },
  ]

  const r29AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r29SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r29AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r29AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign preservation & negative contrast vectors across Challenges 1–4 + hypJ
  const r29BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Challenge 1 benign contrasts
    { label: "r29_benign_if_paren_eq", raw: 'api_key = "x"\nif (api_key) == "benign_eq_12345": pass', checkAst: true },
    { label: "r29_benign_if_paren_body", raw: 'api_key = True\nif (api_key): "benign_paren_body_12345"', checkAst: true },
    { label: "r29_benign_if_paren_nl_body", raw: 'api_key = True\nif (\n  api_key\n): "benign_paren_nl_12345"', checkAst: true },
    { label: "r29_benign_invalid_paren_walrus", raw: '(api_key) := "benign_walrus_invalid_12345"' },
    { label: "r29_benign_df_paren_slice", raw: 'df = {}\napi_key = 0\nx = df[(api_key): "benign_paren_slice_12345"]', checkAst: true },
    { label: "r29_benign_chain_paren_cmp", raw: 'y = "x"\napi_key = (y) == "benign_chain_cmp_12345"', checkAst: true },

    // Challenge 2 benign contrasts
    { label: "r29_benign_raw_esc_fwd_no_eq", raw: 'code = r"""api_key: \\"str\\""""', checkAst: true },
    { label: "r29_benign_raw_def_esc_fwd_no_eq", raw: 'code = r"""def f(\n  api_key\n  : \\"ForwardRefType12345\\"\n): pass"""', checkAst: true },

    // Challenge 3 benign contrasts
    { label: "r29_benign_lambda_dict_arg_after", raw: 'fn = lambda x={"a": 1}, api_key=1: "benign_lam_after_12345"', checkAst: true },
    { label: "r29_benign_lambda_dict_arg_colon", raw: 'fn = lambda x={}, *, api_key: "benign_lam_colon_12345"', checkAst: true },
    { label: "r29_benign_ml_lambda", raw: 'fn = (\n  lambda\n  api_key\n  : "ml_lambda_benign_12345"\n)', checkAst: true },
    { label: "r29_benign_lambda_slice", raw: 'df = {}\napi_key = 0\nfn = lambda x=df[api_key: "benign_lam_slice_12345"]: x', checkAst: true },

    // Challenge 4a, 4b, 4c (hypJ) benign preservation
    { label: "r29_benign_if_lc_cfg_paren", raw: 'cfg = {"api_key": True}\nif True and \\\n  cfg[("api_key")]:\n    other_var = "benign_body_12345"', checkAst: true },
    { label: "r29_benign_if_lc_cfg_cmt", raw: 'cfg = {"api_key": True}\nif True and \\\n  cfg["api_key" # cmt\n]:\n    other_var = "benign_body2_12345"', checkAst: true },
    { label: "r29_benign_if_lc_paren_cfg_paren", raw: 'cfg = {"api_key": True}\nif (True and \\\n  cfg[("api_key")]):\n    other_var = "benign_body3_12345"', checkAst: true },
    { label: "r29_benign_match_case_dict_guard", raw: 'x = {"a": 1}\napi_key = True\nmatch x:\n  case {"a": 1} if api_key: "benign_guard_12345"', checkAst: true },
    { label: "r29_benign_match_case_dict_paren_guard", raw: 'x = {"a": 1}\napi_key = True\nmatch x:\n  case {"a": 1} if (api_key): "benign_paren_guard_12345"', checkAst: true },
    { label: "r29_benign_hypJ_depth3_slice_in_dict", raw: 'a = """b = \'\'\'c = "s = f\'{ {1: df[(\\\\\'api_key\\\\\'): \\\\\'benign_slice_12345\\\\\']} }\'"\'\'\'"""', checkAst: true },
  ]
  for (const b of r29BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r29AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r29AstItems)

  // 3. O(n) scaling checks across all new R29 branches (25KB -> 100KB -> 400KB -> 1.6MB via assertLinearScaling)
  const r29ScaleExpectFalse: Array<(n: number) => string> = [
    n => '(api_key) = "short"\n'.repeat(Math.floor(n / 20)),
    n => {
      const k = Math.floor(Math.max(0, n - 18) / 2)
      return "(".repeat(k) + "api_key" + ")".repeat(k) + ' = "short"'
    },
    n => 'api_key = (y) = '.repeat(Math.floor(n / 16)) + "None",
    n => "api_key = (y ".repeat(Math.floor(n / 13)),
    n => 'code = r"""\n' + 'api_key: \\"str\\" = \\"s\\"\n'.repeat(Math.floor(n / 24)) + '"""',
    n => 'fn = lambda x={api_key: "short"}: x\n'.repeat(Math.floor(n / 34)),
    n => "match x:\n" + '  case {"a": 1} if api_key: "benign_12345"\n'.repeat(Math.floor(n / 41)),
    n => 'a = """b = \'\'\'c = "s = f\'{ {1: df[(\\\\\'api_key\\\\\'): \\\\\'short\\\\\']} }\'"\'\'\'"""\n'.repeat(Math.floor(n / 80)),
  ]
  for (const build of r29ScaleExpectFalse) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
  }
}, 45_000)

test("Tier 5 R30 对抗硬化：参数默认三元表达式、链式括号海象、ExprFrame/brace无引号括号键、lambda反斜线续行、带字符串case守卫、单行切片与f-string内lambda", () => {
  const ws = createWorkspace("Tier5-R30对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret vectors across Challenges 2, 3, 4, and 5b/5c contrasts
  const r30SecretVectors: Array<{ label: string; raw: string; secret: string; checkAst?: boolean }> = [
    // Challenge 2: Inline if...else ternary in def parameter defaults
    { label: "r30_def_ternary_ann", raw: 'def f(x=1 if True else 2, api_key: str = "one_line_ternary_sec_123"): pass', secret: "one_line_ternary_sec_123", checkAst: true },
    { label: "r30_def_typed_ternary_ann", raw: 'def f(x: int = 1 if True else 2, api_key: str = "typed_ternary_sec_123"): pass', secret: "typed_ternary_sec_123", checkAst: true },
    { label: "r30_raw_def_ternary_ann", raw: 'code = r"""def f(x=1 if c else 2, api_key: \\"str\\" = \\"raw_ternary_sec_123\\"): pass"""', secret: "raw_ternary_sec_123", checkAst: true },
    { label: "r30_def_nl_ternary_ann", raw: 'def f(\n  x=1 if c else 2, api_key: str = "def_nl_ternary_sec_123"\n): pass', secret: "def_nl_ternary_sec_123", checkAst: true },
    { label: "r30_def_nl_break_ternary_ann", raw: 'def f(\n  x=1\n  if c else 2, api_key: str = "def_nl_break_ternary_sec_123"\n): pass', secret: "def_nl_break_ternary_sec_123", checkAst: true },
    { label: "r30_def_str_ternary_ann", raw: 'def f(x="a" if c else "b", api_key: str = "def_str_ternary_sec_123"): pass', secret: "def_str_ternary_sec_123", checkAst: true },

    // Challenge 3: Chained assignment with parenthesized walrus target
    { label: "r30_chain_walrus_rhs", raw: 'api_key = (y := "chain_walrus_sec_123")', secret: "chain_walrus_sec_123", checkAst: true },
    { label: "r30_chain_paren_walrus", raw: 'api_key = (y) = (z := "chain_paren_walrus_sec_123")', secret: "chain_paren_walrus_sec_123", checkAst: true },
    { label: "r30_chain_3_walrus", raw: 'a = api_key = (z := "chain3_walrus_sec_123")', secret: "chain3_walrus_sec_123", checkAst: true },
    { label: "r30_chain_dbl_paren_walrus", raw: 'api_key = ((y := "chain_dbl_paren_walrus_sec_123"))', secret: "chain_dbl_paren_walrus_sec_123", checkAst: true },
    { label: "r30_chain_nested_walrus", raw: 'api_key = (y := (z := "chain_nested_walrus_sec_123"))', secret: "chain_nested_walrus_sec_123", checkAst: true },
    { label: "r30_chain_walrus_nl", raw: 'api_key = (\n  y := "chain_walrus_nl_sec_123"\n)', secret: "chain_walrus_nl_sec_123", checkAst: true },
    { label: "r30_chain_walrus_plus", raw: 'api_key = (y := "part1_") + "part2_walrus_plus_sec_123"', secret: "part2_walrus_plus_sec_123", checkAst: true },
    { label: "r30_chain_walrus_impl_nl", raw: 'api_key = (y := "part1_"\n  "part2_walrus_impl_sec_123")', secret: "part2_walrus_impl_sec_123", checkAst: true },

    // Challenge 4 + reviewer_r29_2 Minor 2: Unquoted (api_key) dict key in insideBrace & ExprFrame
    { label: "r30_raw_fstr_paren_dict", raw: 'code = r"""s = f"{ {(api_key): \\"raw_fstr_paren_sec_123\\"} }" """', secret: "raw_fstr_paren_sec_123", checkAst: true },
    { label: "r30_depth3_fstr_paren_dict", raw: 'a = """b = \'\'\'c = "s = f\'{ {(api_key): \\\\\\\'depth3_fstr_paren_sec_123\\\\\\\'} }\'"\'\'\'"""', secret: "depth3_fstr_paren_sec_123", checkAst: true },
    { label: "r30_lambda_paren_dict_key", raw: 'api_key = "k"\nfn = lambda x={(api_key): "lambda_paren_dict_sec_123"}: x', secret: "lambda_paren_dict_sec_123", checkAst: true },
    { label: "r30_if_paren_dict_key", raw: 'api_key = "k"\nif {(api_key): "if_paren_dict_sec_123"}: pass', secret: "if_paren_dict_sec_123", checkAst: true },
    { label: "r30_fstr_dbl_paren_dict", raw: 'api_key = "k"\ns = f"{ {((api_key)): \'fstr_dbl_paren_dict_sec_123\'} }"', secret: "fstr_dbl_paren_dict_sec_123", checkAst: true },
    { label: "r30_fstr_lambda_dict_contrast", raw: 'api_key = "k"\ns = f"{(lambda x={(api_key): \'fstr_lam_paren_dict_sec_123\'}: x)(1)}"', secret: "fstr_lam_paren_dict_sec_123", checkAst: true },

    // Challenge 5b/5c positive contrasts (must remain redacted)
    { label: "r30_ret_dict_if_str", raw: 'def fn(api_key, cond):\n  return {api_key: "ret_dict_if_str_sec_123" if "a" in cond else "other"}', secret: "ret_dict_if_str_sec_123", checkAst: true },
    { label: "r30_cfg_quoted_slice_contrast", raw: 'cfg = {}\ncfg["api_key": "cfg_quoted_slice_sec_123"]', secret: "cfg_quoted_slice_sec_123", checkAst: true },
    { label: "r30_dict_unquoted_contrast", raw: 'api_key = "k"\nx = {api_key: "dict_unquoted_sec_123"}', secret: "dict_unquoted_sec_123", checkAst: true },
  ]

  const r30AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r30SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r30AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r30AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign preservation & negative contrast vectors across Challenges 3 & 5a/5b/5c
  const r30BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Challenge 3 invalid walrus contrasts
    { label: "r30_benign_invalid_attr_walrus", raw: 'class O: pass\no = O()\napi_key = (o.a := "invalid_attr_walrus_123")' },
    { label: "r30_benign_invalid_sub_walrus", raw: 'cfg = {}\napi_key = (cfg["k"] := "invalid_sub_walrus_123")' },
    { label: "r30_benign_invalid_dbl_paren_walrus", raw: 'api_key = ((y) := "invalid_dbl_paren_walrus_123")' },

    // Challenge 5a: lambda backslash line continuation
    { label: "r30_benign_lambda_lc", raw: 'fn = lambda \\\n  api_key: "benign_lam_lc_12345"', checkAst: true },
    { label: "r30_benign_lambda_multi_lc", raw: 'fn = lambda x, \\\n  api_key: "benign_lam_multi_lc_12345"', checkAst: true },
    { label: "r30_benign_lambda_crlf_lc", raw: 'fn = lambda \\\r\n  api_key: "benign_lam_crlf_lc_12345"', checkAst: true },
    { label: "r30_benign_lambda_default_lc", raw: 'fn = lambda x=1 \\\n  , *, api_key: "benign_lam_def_lc_12345"', checkAst: true },

    // Challenge 5b: match/case if-guard with string literals
    { label: "r30_benign_match_guard_in_str", raw: 'x = {"a": 1}\napi_key = "x"\nmatch x:\n  case {"a": 1} if "x" in api_key: "benign_guard_in_12345"', checkAst: true },
    { label: "r30_benign_match_guard_call_str", raw: 'x = {"a": 1}\napi_key = 1\ndef f(v): return 1\nmatch x:\n  case {"a": 1} if f("a") == api_key: "benign_guard_call_12345"', checkAst: true },
    { label: "r30_benign_match_guard_colon_in_str", raw: 'x = {"a": "b:c"}\napi_key = "x"\nmatch x:\n  case {"a": "b:c"} if "x" in api_key: "benign_guard_colon_12345"', checkAst: true },
    { label: "r30_benign_match_guard_lc", raw: 'x = {"a": 1}\napi_key = "x"\nmatch x:\n  case {"a": 1} if \\\n    "x" in api_key: "benign_guard_lc_12345"', checkAst: true },
    { label: "r30_benign_match_guard_ternary", raw: 'x = {"a": 1}\napi_key = "x"\nmatch x:\n  case {"a": 1} if ("x" if True else "y") in api_key: "benign_guard_tern_12345"', checkAst: true },

    // Challenge 5c: reviewer_r29_1 Note 2 (single-line slice) & reviewer_r29_2 Note 1 (f-string ExprFrame lambda)
    { label: "r30_benign_sl_slice", raw: 'df = {}\napi_key = 0\nx = df[api_key: "benign_sl_slice_12345"]', checkAst: true },
    { label: "r30_benign_sl_slice_dict", raw: 'df = {}\napi_key = 0\nd = {1: df[api_key: "benign_sl_slice_dict_12345"]}', checkAst: true },
    { label: "r30_benign_sl_slice_fstr", raw: 'df = {}\napi_key = 0\ns = f"{df[api_key: \'benign_sl_slice_fstr_12345\']}"', checkAst: true },
    { label: "r30_benign_fstr_lambda_param", raw: 's = f"{(lambda api_key: \'benign_fstr_lam_12345\')(1)}"', checkAst: true },
    { label: "r30_benign_fstr_lambda_dict_arg", raw: 's = f"{(lambda x={\'a\': 1}, api_key=\'1\': \'benign_fstr_lam_dict_12345\')(1)}"', checkAst: true },
    { label: "r30_benign_fstr_lambda_dict_colon", raw: 's = f"{(lambda x={\'a\': 1}, *, api_key: \'benign_fstr_lam_colon_12345\')(1, api_key=2)}"', checkAst: true },
  ]
  for (const b of r30BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r30AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r30AstItems)

  // 3. O(n) scaling checks across all new R30 branches (25KB -> 100KB -> 400KB -> 1.6MB via assertLinearScaling)
  const r30ScaleExpectFalse: Array<(n: number) => string> = [
    n => 'def f(x=1 if c else 2, api_key: str = "s"): pass\n'.repeat(Math.floor(n / 49)),
    n => 'def f(x=' + '1 if c else '.repeat(Math.floor(Math.max(0, n - 35) / 12)) + '2, api_key: str = "s"): pass',
    n => 'api_key = (y := "s")\n'.repeat(Math.floor(n / 20)),
    n => 'api_key = ' + '('.repeat(Math.floor(Math.max(0, n - 18) / 2)) + 'y := "s"' + ')'.repeat(Math.floor(Math.max(0, n - 18) / 2)),
    n => 'code = r"""s = f"{ {(api_key): \\"s\\"} }" """\n'.repeat(Math.floor(n / 42)),
    n => 'f"{' + '(api_key '.repeat(Math.floor(Math.max(0, n - 5) / 9)),
    n => 'fn = lambda \\\n  api_key: "benign_12345"\n'.repeat(Math.floor(n / 39)),
    n => 'match x:\n  case {"a": 1} if "x" in api_key: "benign_12345"\n'.repeat(Math.floor(n / 55)),
    n => 'x = df[api_key: "benign_12345"]\n'.repeat(Math.floor(n / 31)),
    n => 's = f"{(lambda api_key: \'benign_12345\')(1)}"\n'.repeat(Math.floor(n / 41)),
    n => 'case {"a": "b:c"} if ' + '"x" + '.repeat(Math.floor(Math.max(0, n - 45) / 6)) + 'api_key: "benign_12345"',
  ]
  for (const build of r30ScaleExpectFalse) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
  }
}, 45_000)

test("Tier 5 R31 对抗硬化：注释冒号O(n)、hasUnquotedIfOrElif坐标空间、括号内冒号保留if/match前缀、非等号括号海象RHS及加号海象链", () => {
  const ws = createWorkspace("Tier5-R31对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. R31 Secret vectors: :=, : <type> =, def : str =, dict :, multi-walrus +, compound if/slice/walrus, secret comment colons
  const r31SecretVectors: Array<{ label: string; raw: string; secret: string; checkAst?: boolean }> = [
    // Defect 4: Parenthesized walrus RHS on non-= forms (:=, : <type> =, def : str =, dict :)
    { label: "r31_walrus_walrus", raw: 'if (api_key := (y := "walrus_chain_walrus_sec_123")): pass', secret: "walrus_chain_walrus_sec_123", checkAst: true },
    { label: "r31_comp_walrus_walrus", raw: '[api_key := (y := "comp_walrus_walrus_sec_123") for _ in [1]]', secret: "comp_walrus_walrus_sec_123", checkAst: true },
    { label: "r31_fstr_walrus_walrus", raw: 's = f"{(api_key := (y := \'fstr_walrus_walrus_sec_123\'))}"', secret: "fstr_walrus_walrus_sec_123", checkAst: true },
    { label: "r31_ann_walrus", raw: 'api_key: str = (y := "ann_walrus_sec_123")', secret: "ann_walrus_sec_123", checkAst: true },
    { label: "r31_def_ann_walrus", raw: 'def f(api_key: str = (y := "def_ann_walrus_sec_123")): pass', secret: "def_ann_walrus_sec_123", checkAst: true },
    { label: "r31_dict_walrus", raw: 'd = {"api_key": (y := "dict_walrus_sec_123")}', secret: "dict_walrus_sec_123", checkAst: true },
    { label: "r31_unq_dict_walrus", raw: 'api_key = "k"\nd = {api_key: (y := "unq_dict_walrus_sec_123")}', secret: "unq_dict_walrus_sec_123", checkAst: true },
    { label: "r31_mid_walrus_walrus", raw: 'a = (api_key := (y := "mid_walrus_sec_123"))', secret: "mid_walrus_sec_123", checkAst: true },
    { label: "r31_ann_paren_type_walrus", raw: 'api_key: (str) = (y := "ann_paren_walrus_sec_123")', secret: "ann_paren_walrus_sec_123", checkAst: true },
    { label: "r31_ann_union_walrus", raw: 'api_key: int | str = (y := "union_walrus_sec_123")', secret: "union_walrus_sec_123", checkAst: true },
    { label: "r31_dict_in_fstr_walrus", raw: 's = f"{ {\'api_key\': (y := \'fstr_dict_walrus_sec_123\')} }"', secret: "fstr_dict_walrus_sec_123", checkAst: true },
    { label: "r31_sub_ann_walrus", raw: 'cfg = {}\ncfg["api_key"]: str = (y := "sub_ann_walrus_sec_123")', secret: "sub_ann_walrus_sec_123", checkAst: true },
    { label: "r31_paren_lhs_ann_walrus", raw: '(api_key): str = (y := "paren_ann_walrus_sec_123")', secret: "paren_ann_walrus_sec_123", checkAst: true },
    { label: "r31_ann_walrus_nested_plus", raw: 'api_key: str = (y := (z := "part1_")) + "part2_ann_walrus_sec_123"', secret: "part2_ann_walrus_sec_123", checkAst: true },
    { label: "r31_dict_walrus_nl", raw: 'd = {"api_key": (\n  y := "dict_walrus_nl_sec_123"\n)}', secret: "dict_walrus_nl_sec_123", checkAst: true },
    { label: "r31_raw_fstr_dict_walrus", raw: 'code = r"""s = f"{ {\'api_key\': (y := \\"raw_fstr_dict_walrus_sec_123\\")} }" """', secret: "raw_fstr_dict_walrus_sec_123", checkAst: true },
    // Multi-walrus + concatenation chains
    { label: "r31_dict_multi_walrus_plus", raw: 'd = {"api_key": (y := "a_") + (z := "b_dict_multi_walrus_sec_123")}', secret: "b_dict_multi_walrus_sec_123", checkAst: true },
    { label: "r31_assign_plus_walrus", raw: 'api_key = "a_" + (z := "b_assign_plus_walrus_sec_123")', secret: "b_assign_plus_walrus_sec_123", checkAst: true },
    { label: "r31_assign_multi_walrus_plus", raw: 'api_key = (y := "a_") + (z := "b_assign_multi_walrus_sec_123")', secret: "b_assign_multi_walrus_sec_123", checkAst: true },
    { label: "r31_ann_multi_walrus_plus", raw: 'api_key: str = (y := "a_") + (z := "b_ann_multi_walrus_sec_123")', secret: "b_ann_multi_walrus_sec_123", checkAst: true },
    // Compound Defect 3 + 4 & Defect 1 secret comment colons
    { label: "r31_cmp_if_slice_walrus_body", raw: 'arr = [1, 2, 3]\nif f(arr[1:2]) == [2]: (api_key := (y := "if_slice_walrus_sec_123"))', secret: "if_slice_walrus_sec_123", checkAst: true },
    { label: "r31_cmp_if_slice_api_key_body", raw: 'arr = [1, 2, 3]\napi_key = [2]\ndef f(v): return v\nif f(arr[1:2]) == api_key: (api_key := (y := "if_slice_ak_walrus_sec_123"))', secret: "if_slice_ak_walrus_sec_123", checkAst: true },
    { label: "r31_cmp_match_slice_dict_walrus", raw: 'x = {"a": 1}\narr = [1, 2, 3]\ndef f(v): return v\nmatch x:\n  case {"a": 1} if f(arr[1:2]) == [2]: d = {"api_key": (y := "match_slice_dict_walrus_sec_123")}', secret: "match_slice_dict_walrus_sec_123", checkAst: true },
    { label: "r31_cmp_def_slice_ann_walrus", raw: 'arr = [1, 2, 3]\ndef f(x=arr[1:2], api_key: str = (y := "def_slice_walrus_sec_123")): pass', secret: "def_slice_walrus_sec_123", checkAst: true },
    { label: "r31_cmp_cmt_colon_secret", raw: 'x = 1 + 2 # note: api_key: "cmt_prefix_colon_sec_123"', secret: "cmt_prefix_colon_sec_123", checkAst: true },
    { label: "r31_cmp_expr_cmt_colon_secret", raw: 'x = 1\ns = f"""{\nx + 1 # note: api_key: "expr_cmt_colon_sec_123"\n}"""', secret: "expr_cmt_colon_sec_123", checkAst: true },
  ]

  const r31AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r31SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r31AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r31AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // Hybrid comment-inside-if-header cases: comment secret is redacted, outer if-branch benign literal is preserved
  const r31HybridCondCmt = 'if (cond # api_key: "secret_12345"\n): pass'
  expect(hasSecretAssignment(r31HybridCondCmt)).toBe(true)
  const cleanHybridCondCmt = sanitizeDraftText(r31HybridCondCmt)
  expect(cleanHybridCondCmt).not.toContain("secret_12345")
  expect(cleanHybridCondCmt).toBe('if (cond # api_key: "[MASK]"\n): pass')
  expect(hasSecretAssignment(cleanHybridCondCmt)).toBe(false)
  r31AstItems.push({ label: "r31_hybrid_cond_cmt_raw", code: r31HybridCondCmt }, { label: "r31_hybrid_cond_cmt_clean", code: cleanHybridCondCmt })

  const r31HybridOuterBenign = 'if (cond # api_key: "secret_12345"\n) == api_key: "benign_after_cmt_12345"'
  expect(hasSecretAssignment(r31HybridOuterBenign)).toBe(true)
  const cleanHybridOuterBenign = sanitizeDraftText(r31HybridOuterBenign)
  expect(cleanHybridOuterBenign).not.toContain("secret_12345")
  expect(cleanHybridOuterBenign).toContain('== api_key: "benign_after_cmt_12345"')
  expect(hasSecretAssignment(cleanHybridOuterBenign)).toBe(false)
  r31AstItems.push({ label: "r31_hybrid_outer_benign_raw", code: r31HybridOuterBenign }, { label: "r31_hybrid_outer_benign_clean", code: cleanHybridOuterBenign })

  // 2. R31 Benign & negative contrast vectors
  const r31BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Defect 3: bracketed colons inside if / elif / while / match-case conditions
    { label: "r31_benign_match_slice", raw: 'x = {"a": 1}\narr = [1, 2, 3]\napi_key = [2]\ndef f(v): return v\nmatch x:\n  case {"a": 1} if f(arr[1:2]) == api_key: "benign_match_slice_12345"', checkAst: true },
    { label: "r31_benign_if_call_slice", raw: 'arr = [1, 2, 3]\napi_key = [2]\ndef f(v): return v\nif f(arr[1:2]) == api_key: "benign_if_slice_12345"', checkAst: true },
    { label: "r31_benign_if_dict_eq", raw: 'api_key = {"a": 1}\nif {"a": 1} == api_key: "benign_if_dict_12345"', checkAst: true },
    { label: "r31_benign_elif_lam_eq", raw: 'api_key = 1\nif False: pass\nelif (lambda z: z)(1) == api_key: "benign_elif_lam_12345"', checkAst: true },
    { label: "r31_benign_while_dict_in", raw: 'api_key = [{"a": 1}]\nwhile {"a": 1} in api_key: "benign_while_dict_12345"; break', checkAst: true },
    { label: "r31_benign_match_dict_eq", raw: 'x = {"a": 1}\napi_key = {"a": 1}\ndef f(v): return v\nmatch x:\n  case {"a": 1} if f({"a": 1}) == api_key: "benign_match_dict_12345"', checkAst: true },
    { label: "r31_benign_if_slice_paren_hdr", raw: 'arr = [1, 2, 3]\napi_key = [2]\ndef f(v): return v\nif (f(arr[1:2]) == api_key): "benign_if_slice_paren_12345"', checkAst: true },
    { label: "r31_benign_if_slice_ml", raw: 'arr = [1, 2, 3]\napi_key = [2]\nif (\n  arr[1:2]\n) == api_key: "benign_if_slice_ml_12345"', checkAst: true },
    { label: "r31_benign_case_dict_ml", raw: 'x = {"a": 1}\narr = [1, 2, 3]\napi_key = [2]\ndef f(v): return v\nmatch x:\n  case {\n    "a": 1\n  } if f(arr[1:2]) == api_key: "benign_case_dict_ml_12345"', checkAst: true },
    { label: "r31_benign_if_slice_walrus_other", raw: 'arr = [1, 2, 3]\napi_key = [2]\ndef f(v): return v\nif f(arr[1:2]) == api_key: (y := "benign_other_walrus_12345")', checkAst: true },
    // Defect 2: unclosedMemo coordinate collision & compound match/case f-string + slice
    { label: "r31_benign_exact_memo_8sp", raw: 'api_key=f"{unclosed\nmatch obj:\n  case {k:        f"{1}"} if api_key: "benign_exact_memo_123"' },
    { label: "r31_benign_exact_memo_expr_comment", raw: 'api_key=f"{unclosed_a#comment_with_long_text\nmatch obj:\n  case {k: f"{1#x\n}" + f"{2}"} if api_key: "benign_memo_expr_cmt_123"' },
    { label: "r31_benign_comment_offset_collision", raw: '# f"{1}"\nmatch obj:\n  case {k: f"{1}"} if api_key: "benign_cmt_offset_123"' },
    { label: "r31_benign_match_fstr_slice_guard", raw: 'obj = {"k": "v"}\narr = [1, 2, 3]\napi_key = [2]\ndef f(v): return v\nmatch obj:\n  case {"k": "v"} if f"{len(arr[1:2])}" and f(arr[1:2]) == api_key: "benign_match_fstr_slice_12345"', checkAst: true },
    // Defect 4: invalid walrus & benign contrasts
    { label: "r31_benign_invalid_ann_attr_walrus", raw: 'class O: pass\no = O()\napi_key: str = (o.a := "invalid_ann_attr_walrus_123")' },
    { label: "r31_benign_invalid_dict_sub_walrus", raw: 'cfg = {}\nd = {"api_key": (cfg["k"] := "invalid_dict_sub_walrus_123")}' },
    { label: "r31_benign_invalid_walrus_dbl_paren", raw: 'if (api_key := ((y) := "invalid_walrus_dbl_paren_123")): pass' },
    { label: "r31_benign_invalid_dict_eq_rhs", raw: 'd = {"api_key": y = "invalid_dict_eq_123"}' },
    { label: "r31_benign_cmp_walrus", raw: 'api_key = "x"\nx = (api_key == (y := "benign_cmp_walrus_12345"))', checkAst: true },
    { label: "r31_benign_slice_walrus", raw: 'df = {}\napi_key = 0\nx = df[api_key: (y := "benign_slice_walrus_12345")]', checkAst: true },
    { label: "r31_benign_if_walrus_body", raw: 'api_key = True\nif api_key: (y := "benign_if_walrus_12345")', checkAst: true },
  ]
  for (const b of r31BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r31AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r31AstItems)

  // 3. O(n) scaling checks across all R31 attack surfaces (25KB -> 100KB -> 400KB -> 1.6MB via assertLinearScaling)
  const buildAdvCommentPrefixColons = (n: number) => 'x = ' + '1+'.repeat(Math.floor(n / 8)) + '# ' + 'api_key: '.repeat(Math.floor(n / 18))
  const buildUnclosedFstrMatchCase = (n: number) => 'api_key=f"{unclosed\n'.repeat(Math.floor(Math.max(0, n - 80) / 20)) + 'match obj:\n  case {k:        f"{1}"} if api_key: "benign_exact_memo_123"'

  const r31ScaleExpectFalse: Array<(n: number) => string> = [
    buildAdvCommentPrefixColons,
    n => '# ' + 'api_key: '.repeat(Math.floor(Math.max(0, n - 2) / 9)),
    n => '"' + 'a'.repeat(Math.floor(n / 4)) + '" # ' + 'api_key: '.repeat(Math.floor(n / 18)),
    n => 'f"""{\nx = ' + '1+'.repeat(Math.floor(n / 8)) + '# ' + 'api_key: '.repeat(Math.floor(n / 18)) + '\n}"""',
    n => 'x = \\\n' + '1 + \\\n'.repeat(Math.floor(n / 16)) + '1 # ' + 'api_key: '.repeat(Math.floor(n / 18)),
    n => 'x = (\n  1 # ' + 'api_key: '.repeat(Math.floor(Math.max(0, n - 14) / 9)) + '\n)',
    buildUnclosedFstrMatchCase,
    n => 'match obj:\n  case {k: f"{' + '1+'.repeat(Math.floor(Math.max(0, n - 64) / 4)) + '1}"} if api_key: "benign_12345"',
    n => 'def f(' + 'api_key_1: str, '.repeat(Math.floor(Math.max(0, n - 10) / 14)) + '): pass',
    n => 'if f(' + 'arr[1:2], '.repeat(Math.floor(Math.max(0, n - 36) / 10)) + '1) == api_key: "benign_12345"',
    n => 'f"""{\'' + 'api_key: '.repeat(Math.floor(Math.max(0, n - 12) / 9)) + '\'}"""',
    n => 'f(' + 'api_key: "s", '.repeat(Math.floor(Math.max(0, n - 4) / 14)) + ')',
    n => '[' + 'df[api_key: "s"], '.repeat(Math.floor(Math.max(0, n - 4) / 17)) + ']',
    n => 'd = {' + 'api_key: "s", '.repeat(Math.floor(Math.max(0, n - 6) / 14)) + '}',
    n => 'api_key: str = (y := "s")\n'.repeat(Math.floor(n / 25)),
    n => 'api_key: str = ' + '('.repeat(Math.floor(Math.max(0, n - 25) / 2)) + 'y := "s"' + ')'.repeat(Math.floor(Math.max(0, n - 25) / 2)),
    n => {
      const k = Math.max(1, Math.min(500, Math.floor(n / 100)))
      const m = Math.max(1, Math.floor(n - k * 14))
      return '('.repeat(k) + 'x'.repeat(m) + ', api_key: 1)'.repeat(k)
    },
  ]
  for (const build of r31ScaleExpectFalse) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
  }

  // Explicit 400KB -> 1.6MB timing verification for adv_comment_prefix_colons and unclosed_fstr_match_case
  for (const buildExplicit of [buildAdvCommentPrefixColons, buildUnclosedFstrMatchCase]) {
    const s400 = buildExplicit(400_000)
    const s1600 = buildExplicit(1_600_000)
    const t400 = measureMinMs(() => {
      const clean = sanitizeDraftText(s400)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const t1600 = measureMinMs(() => {
      const clean = sanitizeDraftText(s1600)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    expect(t400).toBeLessThan(1500)
    expect(t1600).toBeLessThan(6000)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
  }
}, 45_000)

test("Tier 5 R32 对抗硬化：f-string注释O(n)、字符串/docstring括号冒号、单行PEP484前向引用注解及三元else与if-lambda", () => {
  const ws = createWorkspace("Tier5-R32对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret vectors across Findings 1, 2, 3, and 4 (must redact, pass clean check, be idempotent, reject parseMethodDraft, and pass Python 3.12 ast.parse)
  const r32SecretVectors: Array<{ label: string; raw: string; secret: string; alsoNotContain?: string; checkAst?: boolean }> = [
    // Finding 1 contrast: secret in multiline commented f-string expression
    { label: "r32_fstr_expr_cmt_secret", raw: 's = f"""{\n1\n# x\n# api_key: "fstr_cmt_sec_123"\n}"""', secret: "fstr_cmt_sec_123", checkAst: true },
    // Finding 2 contrast: real secrets inside docstrings/strings
    { label: "r32_doc_secret_assign", raw: 'DOC = """\napi_key = "doc_secret_12345"\n"""', secret: "doc_secret_12345", checkAst: true },
    { label: "r32_doc_if_walrus_secret", raw: 'DOC = """\nif f(arr[1:2]) == api_key: (api_key := (y := "doc_if_walrus_sec_123"))\n"""', secret: "doc_if_walrus_sec_123", checkAst: true },
    // Finding 3 contrast: forward-ref annotation WITH secret default & dict literal
    { label: "r32_def_fwd_default_secret", raw: 'def f(api_key: "ForwardRef" = "def_fwd_default_sec_123"): pass', secret: "def_fwd_default_sec_123", checkAst: true },
    { label: "r32_dict_str_secret", raw: 'd = {"api_key": "dict_str_sec_123"}', secret: "dict_str_sec_123", checkAst: true },
    // Finding 4: ternary else secret bypasses (string & non-string true branch, walrus & plain, nested, dict)
    { label: "r32_tern_else_walrus", raw: 'api_key = "x" if False else (y := "ternary_else_walrus_sec_123")', secret: "ternary_else_walrus_sec_123", checkAst: true },
    { label: "r32_tern_else_plain", raw: 'api_key = "x" if False else "ternary_else_sec_123"', secret: "ternary_else_sec_123", checkAst: true },
    { label: "r32_tern_none_else", raw: 'cond = False\napi_key = None if cond else "tern_none_else_sec_123"', secret: "tern_none_else_sec_123", checkAst: true },
    { label: "r32_tern_var_else_walrus", raw: 'cond = False\nval = "x"\napi_key = val if cond else (y := "tern_var_else_walrus_sec_123")', secret: "tern_var_else_walrus_sec_123", checkAst: true },
    { label: "r32_tern_both_branches", raw: 'cond = False\napi_key = "tern_true_sec_123" if cond else "tern_false_sec_123"', secret: "tern_false_sec_123", alsoNotContain: "tern_true_sec_123", checkAst: true },
    { label: "r32_tern_dict_none_else", raw: 'cond = False\nd = {"api_key": None if cond else "dict_tern_none_else_sec_123"}', secret: "dict_tern_none_else_sec_123", checkAst: true },
    { label: "r32_tern_nested_else", raw: 'c1 = False\nc2 = False\napi_key = "x" if c1 else "y" if c2 else "tern_nested_else_sec_123"', secret: "tern_nested_else_sec_123", checkAst: true },
  ]

  const r32AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r32SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    if (vec.alsoNotContain) expect(clean).not.toContain(vec.alsoNotContain)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r32AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r32AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign preservation vectors across Findings 2, 3, and 4
  const r32BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Finding 2: 7 docstring/string bracketed-: benign FPs + quoted colon inside docstring
    { label: "fb_doc_if_slice", raw: 'DOC = """\nif f(arr[1:2]) == api_key: "benign_in_doc_12345"\n"""', checkAst: true },
    { label: "fb_doc_if_dict", raw: 'DOC = """\nif {"a": 1} == api_key: "benign_in_doc_dict_12345"\n"""', checkAst: true },
    { label: "fb_doc_elif_lam", raw: 'DOC = """\nif False: pass\nelif (lambda z: z)(1) == api_key: "benign_in_doc_lam_12345"\n"""', checkAst: true },
    { label: "fb_doc_while_dict", raw: 'DOC = """\nwhile {"a": 1} in api_key: "benign_in_doc_while_12345"; break\n"""', checkAst: true },
    { label: "fb_doc_match_slice", raw: 'DOC = """\nmatch x:\n  case {"a": 1} if f(arr[1:2]) == api_key: "benign_in_doc_case_12345"\n"""', checkAst: true },
    { label: "fb_sl_str_if_slice", raw: 'code = "if f(arr[1:2]) == api_key: \'benign_in_str_12345\'"', checkAst: true },
    { label: "fb_fdoc_if_slice", raw: 'DOC = f"""{1}\nif f(arr[1:2]) == api_key: "benign_in_fdoc_12345"\n"""', checkAst: true },
    { label: "r32_doc_quoted_colon", raw: 'DOC = """\nif d["a:b"] == api_key: "benign_in_doc_qcolon_12345"\n"""', checkAst: true },
    // Finding 3: 3 single-line PEP 484 string forward-reference annotation FPs
    { label: "fb_def_sl_fwd_ref", raw: 'def f(api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "fb_def_sl_kwonly_fwd_ref", raw: 'arr = [1, 2, 3]\ndef f(x=arr[1:2], *, api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "fb_def_sl_str_union_fwd", raw: 'def f(api_key: "str | None"): pass', checkAst: true },
    // Finding 4: unparenthesized lambda in if header + benign ternary & comprehension contrasts
    { label: "fb_if_lambda_unparen", raw: 'api_key = True\nif lambda: api_key: "benign_if_lam_12345"', checkAst: true },
    { label: "r32_benign_tern_short", raw: 'cond = True\napi_key = "x" if cond else "short"', checkAst: true },
    { label: "r32_benign_comp_if", raw: 'cond = True\nitems = [1, 2]\napi_key = [x for x in items if cond]', checkAst: true },
  ]
  for (const b of r32BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r32AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r32AstItems)

  // 3. O(n) scaling checks across Findings 1, 2, and 4 (25KB -> 100KB -> 400KB -> 1.6MB via assertLinearScaling + explicit 1.6MB checks)
  const buildFstrExprCmtColons = (n: number) => 's = f"""{\n' + '# api_key: 1\n'.repeat(Math.floor(Math.max(0, n - 14) / 13)) + '}"""'
  const buildFstrHashAkOnce = (n: number) => 's = f"""{\n' + '# xxxxxxxx\n'.repeat(Math.floor(Math.max(0, n - 30) / 11)) + '# api_key: 1\n}"""'
  const buildFstrSqExprCmt = (n: number) => "s = f'''{\n" + '# api_key: 1\n'.repeat(Math.floor(Math.max(0, n - 14) / 13)) + "}'''"
  const buildFstrExprCmtCrOnly = (n: number) => 's = f"""{\r' + '# api_key: 1\r'.repeat(Math.floor(Math.max(0, n - 14) / 13)) + '}"""'
  const buildDocUnclosedParenColons = (n: number) => 'DOC = """\nprose (unclosed\n' + 'api_key: 1, '.repeat(Math.floor(Math.max(0, n - 30) / 12)) + '\n"""'
  const buildAdvTernaryNoElseColons = (n: number) => 'f(\n' + '  api_key = 1 if cond,\n'.repeat(Math.floor(Math.max(0, n - 10) / 23)) + ')'
  const buildAdvTernaryNestedNoElse = (n: number) => {
    const k = Math.floor(Math.max(0, n - 10) / 17)
    return 'x = (' + 'api_key := 1 if ('.repeat(k) + '1' + ')'.repeat(k) + ')'
  }

  const r32ScaleBuilders: Array<(n: number) => string> = [
    buildFstrExprCmtColons,
    buildFstrHashAkOnce,
    buildFstrSqExprCmt,
    buildFstrExprCmtCrOnly,
    buildDocUnclosedParenColons,
    buildAdvTernaryNoElseColons,
    buildAdvTernaryNestedNoElse,
  ]
  for (const build of r32ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
  }

  for (const buildExplicit of [buildFstrExprCmtColons, buildFstrHashAkOnce, buildFstrSqExprCmt, buildFstrExprCmtCrOnly, buildDocUnclosedParenColons, buildAdvTernaryNoElseColons]) {
    const s400 = buildExplicit(400_000)
    const s1600 = buildExplicit(1_600_000)
    const t400 = measureMinMs(() => {
      const clean = sanitizeDraftText(s400)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const t1600 = measureMinMs(() => {
      const clean = sanitizeDraftText(s1600)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    expect(t400).toBeLessThan(1500)
    expect(t1600).toBeLessThan(6000)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
  }
}, 60_000)

test("Tier 5 R33 对抗硬化：三元else后缀/元组绕过、散文未闭合左括号、f-string字典外层括号泄漏与LineStrFrame内引号/转义花括号", () => {
  const ws = createWorkspace("Tier5-R33对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret vectors across all 4 classes (14 vectors)
  const r33SecretVectors: Array<{ label: string; raw: string; secret: string; alsoNotContain?: string; checkAst?: boolean }> = [
    // Issue 1: Ternary else secret bypasses (string + tail & tuple true branch)
    { label: "r33_tern_str_mul_else", raw: 'api_key = "x" * 3 if cond else "r33_tern_mul_sec_123"', secret: "r33_tern_mul_sec_123", checkAst: true },
    { label: "r33_tern_str_add_else", raw: 'api_key = "x" + suffix if cond else "r33_tern_add_sec_123"', secret: "r33_tern_add_sec_123", checkAst: true },
    { label: "r33_tern_str_meth_else", raw: 'api_key = "x".strip() if cond else "r33_tern_meth_sec_123"', secret: "r33_tern_meth_sec_123", checkAst: true },
    { label: "r33_tern_str_or_else", raw: 'api_key = ("x" or fallback) if cond else "r33_tern_or_sec_123"', secret: "r33_tern_or_sec_123", checkAst: true },
    { label: "r33_tern_tuple_num_else", raw: 'api_key = (1, 2) if cond else "r33_tern_tup_num_sec_123"', secret: "r33_tern_tup_num_sec_123", checkAst: true },
    { label: "r33_tern_tuple_str_else", raw: 'api_key = ("x", "y") if cond else "r33_tern_tup_str_sec_123"', secret: "r33_tern_tup_str_sec_123", checkAst: true },
    { label: "r33_tern_nested_tail_else", raw: 'api_key = "x" if cond else "x" + suffix if cond2 else "r33_tern_nested_tail_sec_123"', secret: "r33_tern_nested_tail_sec_123", checkAst: true },
    { label: "r33_tern_tuple_walrus_else", raw: 'api_key = ("x", "y") if cond else (y := "r33_tern_tup_walrus_sec_123")', secret: "r33_tern_tup_walrus_sec_123", checkAst: true },
    // Issue 2: Unclosed '(' in docstring / markdown prose / call / def body
    { label: "r33_doc_prose_paren", raw: 'DOC = """\nNote: see section (a\napi_key: "r33_doc_prose_paren_sec_123"\n"""', secret: "r33_doc_prose_paren_sec_123", checkAst: true },
    { label: "r33_md_prose_paren", raw: 'Note: see section (a\napi_key: "r33_md_prose_paren_sec_123"', secret: "r33_md_prose_paren_sec_123" },
    { label: "r33_call_paren_colon", raw: 'f(api_key: "r33_call_paren_sec_123")', secret: "r33_call_paren_sec_123" },
    { label: "r33_def_default_unclosed_paren", raw: 'def f(x=(1,\n  api_key: "r33_def_paren_sec_123"\n)): pass', secret: "r33_def_paren_sec_123" },
    // Issue 3: F-string dict/list secrets including depth-3 nested
    { label: "r33_fstr_dict_body_secret", raw: 's = f"{ {\'doc\': \'api_key: \\"r33_fstr_dict_body_sec_123\\"\'} }"', secret: "r33_fstr_dict_body_sec_123", checkAst: true },
    { label: "r33_depth3_fstr_list_secret", raw: 'a = """b = \'\'\'c = "s = f\'{ [\'api_key: \\\\\\"r33_depth3_fstr_list_sec_123\\\\\\"\'] }\'"\'\'\'"""', secret: "r33_depth3_fstr_list_sec_123", checkAst: true },
  ]

  const r33AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r33SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    if (vec.alsoNotContain) expect(clean).not.toContain(vec.alsoNotContain)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r33AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r33AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // End-to-end scaffoldMethodDraft check for ternary string+tail secrets
  const idTern = randomUUID()
  const ternFilesDir = path.join(w.deliveries, idTern, "files")
  mkdirSync(ternFilesDir, { recursive: true })
  const ternCode = [
    "cond = False",
    "suffix = 'y'",
    'api_key = "x" * 3 if cond else "LEAKED_TERN_MUL_123"',
    'secret_key = "x" + suffix if cond else "LEAKED_TERN_ADD_123"',
    "",
  ].join("\n")
  const ternResult = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(ternFilesDir, "analysis.py"), ternCode)
  writeFileSync(path.join(ternFilesDir, "main_result.json"), ternResult)
  writeFileSync(path.join(w.deliveries, idTern + ".json"), JSON.stringify({
    id: idTern,
    threadId: randomUUID(),
    title: "Tier5-R33三元脱敏测试",
    summary: "验证三元表达式脱敏",
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(ternCode), sha256: sha(ternCode), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(ternResult), sha256: sha(ternResult), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }))
  const ternScaffold = scaffoldMethodDraft(w, { deliveryId: idTern })
  const ternRefSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, ternScaffold.draftPath)), "reference_analysis.py"), "utf8")
  expect(ternRefSrc).not.toContain("LEAKED_TERN_MUL_123")
  expect(ternRefSrc).not.toContain("LEAKED_TERN_ADD_123")
  expect(hasSecretAssignment(ternRefSrc)).toBe(false)
  r33AstItems.push({ label: "r33_scaffold_refSrc", code: ternRefSrc })

  // 2. Benign preservation vectors across all 4 classes (19 vectors)
  const r33BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Issue 1: Ternary benign contrasts
    { label: "r33_benign_tern_mul_short", raw: 'api_key = "x" * 3 if cond else "short"', checkAst: true },
    { label: "r33_benign_tern_tuple_short", raw: 'api_key = (1, 2) if cond else "short"', checkAst: true },
    // Issue 2: PEP 484 def/async def contrasts
    { label: "r33_benign_async_def_fwd", raw: 'async def f(api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "r33_benign_def_tuple_default_fwd", raw: 'def f(x=(1, 2), *, api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "r33_benign_doc_def_fwd", raw: 'DOC = """\ndef f(api_key: "ForwardRefType123456"): pass\n"""', checkAst: true },
    // Issue 3: F-string dict benign vectors (6 vectors)
    { label: "r33_benign_fstr_dict_def_fwd", raw: 's = f"{ {\'doc\': \'def f(api_key: \\"ForwardRefType12345\\"): pass\'} }"', checkAst: true },
    { label: "r33_benign_ftq_dict_def_fwd", raw: 's = f"""{ {\'doc\': \'\'\'def f(api_key: "ForwardRefType12345"): pass\'\'\'} }"""', checkAst: true },
    { label: "r33_benign_fstr_dict_if", raw: 's = f"{ {\'doc\': \'if api_key: \\"benign_fstr_dict_12345\\"\'} }"', checkAst: true },
    { label: "r33_benign_fstr_dict_if_slice", raw: 's = f"{ {\'doc\': \'if f(arr[1:2]) == api_key: \\"benign_fstr_dict_slice_12345\\"\'} }"', checkAst: true },
    { label: "r33_benign_fstr_dict_match", raw: 's = f"""{ {\'doc\': \'\'\'match x:\n  case {"a": 1} if f(arr[1:2]) == api_key: "benign_fstr_dict_match_12345"\'\'\'} }"""', checkAst: true },
    { label: "r33_benign_fstr_dict_if_lam", raw: 's = f"{ {\'doc\': \'if lambda: api_key: \\"benign_fstr_dict_lam_12345\\"\'} }"', checkAst: true },
    // Issue 4: LineStrFrame inner quotes & {{...}} (8 vectors)
    { label: "r33_benign_doc_dq_colon", raw: 'DOC = """\nif "a:b" == api_key: "benign_doc_dq_colon_12345"\n"""', checkAst: true },
    { label: "r33_benign_doc_sq_colon", raw: 'DOC = """\nif \'a:b\' == api_key: "benign_doc_sq_colon_12345"\n"""', checkAst: true },
    { label: "r33_benign_fdoc_dq_colon", raw: 'DOC = f"""{1}\nif "a:b" == api_key: "benign_fdoc_dq_colon_12345"\n"""', checkAst: true },
    { label: "r33_benign_sl_sq_colon", raw: 'code = "if \'a:b\' == api_key: \'benign_sl_sq_colon_12345\'"', checkAst: true },
    { label: "r33_benign_fdoc_elif_dict", raw: 'DOC = f"""{1}\nif False: pass\nelif {{"a": 1}} == api_key: "benign_fdoc_dict_123"\n"""', checkAst: true },
    { label: "r33_benign_sl_fstr_dict", raw: 'code = f"{1} if {{\'a\': 1}} == api_key: \'benign_sl_fstr_dict_123\'"', checkAst: true },
    { label: "r33_benign_doc_apostrophe", raw: 'DOC = """\nNote: it\'s fine\nif api_key: "benign_doc_apos_12345"\n"""', checkAst: true },
    { label: "r33_benign_fdoc_quoted_dblbrace", raw: 'DOC = f"""{1}\nif "{{" == api_key: "benign_fdoc_dblbrace_123"\n"""', checkAst: true },
  ]
  for (const b of r33BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r33AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r33AstItems)

  // 3. O(n) scaling checks across all R33 surfaces (25KB -> 100KB -> 400KB -> 1.6MB)
  const buildR33CallTail = (n: number) => 'f(\n' + '  api_key = "x" + a,\n'.repeat(Math.floor(Math.max(0, n - 10) / 21)) + ')'
  const buildR33TupleUnclosed = (n: number) => 'api_key = ("x", ('.repeat(Math.floor(Math.max(0, n - 10) / 17))
  const buildR33DocProseParen = (n: number) => 'DOC = """\nNote: see section (a\n' + 'api_key: 1, '.repeat(Math.floor(Math.max(0, n - 40) / 12)) + '\n"""'
  const buildR33DefSpaces = (n: number) => 'def f' + ' '.repeat(Math.max(1, n - 30)) + '(api_key: "s"): pass'
  const buildR33FstrDictDef = (n: number) => 's = f"{ {\'doc\': \'def f(' + 'api_key: "ForwardRef", '.repeat(Math.floor(Math.max(0, n - 40) / 23)) + '): pass\'} }"'
  const buildR33DocInnerQuotes = (n: number) => 'DOC = """\n' + 'if "a:b" == api_key: "s"\n'.repeat(Math.floor(Math.max(0, n - 20) / 25)) + '"""'
  const buildR33FdocElifDict = (n: number) => 'DOC = f"""{1}\n' + 'elif {{"a": 1}} == api_key: "s"\n'.repeat(Math.floor(Math.max(0, n - 25) / 31)) + '"""'

  const r33ScaleBuilders: Array<(n: number) => string> = [
    buildR33CallTail,
    buildR33TupleUnclosed,
    buildR33DocProseParen,
    buildR33DefSpaces,
    buildR33FstrDictDef,
    buildR33DocInnerQuotes,
    buildR33FdocElifDict,
  ]
  for (const build of r33ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
  }

  for (const buildExplicit of [buildR33CallTail, buildR33DocProseParen, buildR33FstrDictDef, buildR33FdocElifDict]) {
    const s400 = buildExplicit(400_000)
    const s1600 = buildExplicit(1_600_000)
    const t400 = measureMinMs(() => {
      const clean = sanitizeDraftText(s400)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const t1600 = measureMinMs(() => {
      const clean = sanitizeDraftText(s1600)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    expect(t400).toBeLessThan(1500)
    expect(t1600).toBeLessThan(6000)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
  }
}, 60_000)

test("Tier 5 R34 对抗硬化：三元lambda/生成器/+括号绕过、LineStrFrame边界防语法破坏、散文def、PEP695泛型与docstring转义引号", () => {
  const ws = createWorkspace("Tier5-R34对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret vectors across Defects 1, 2, and 3
  const r34SecretVectors: Array<{
    label: string
    raw: string
    secret: string
    alsoNotContain?: string
    expectedClean?: string
    checkAst?: boolean
  }> = [
    // Defect 1: Ternary (lambda: ...) / (x for x in ...) & "x" + (y if cond else "secret")
    { label: "r34_tern_lambda_paren_if", raw: 'api_key = (lambda: "x") if cond else "adv_tern_lam_sec_123"', secret: "adv_tern_lam_sec_123", checkAst: true },
    { label: "r34_tern_else_lambda_paren_if", raw: 'api_key = "x" if cond else (lambda: "y") if cond2 else "adv_tern_else_lam_sec_123"', secret: "adv_tern_else_lam_sec_123", checkAst: true },
    { label: "r34_tern_genexpr_if", raw: 'api_key = (x for x in [1]) if cond else "adv_tern_gen_sec_123"', secret: "adv_tern_gen_sec_123", checkAst: true },
    { label: "r34_tern_str_plus_paren_var", raw: 'api_key = "x" + (y if cond else "adv_tern_plus_var_sec_123")', secret: "adv_tern_plus_var_sec_123", checkAst: true },
    {
      label: "r34_tern_long_plus_paren_var",
      raw: 'api_key = "long_prefix_" + (y if cond else "adv_tern_lplus_var_sec_123")',
      secret: "adv_tern_lplus_var_sec_123",
      alsoNotContain: "long_prefix_",
      checkAst: true,
    },
    {
      label: "r34_tern_both_paren_plus",
      raw: 'api_key = (a if c1 else "x") + (y if c2 else "r34_both_paren_tern_sec_123")',
      secret: "r34_both_paren_tern_sec_123",
      checkAst: true,
    },
    // Defect 2: LineStrFrame / implicit-concatenation boundary overrun (must NOT corrupt adjacent strings/delimiters)
    {
      label: "r34_fstr_2lvl_dict_secret",
      raw: 's = f"{ {\'a\': f\'{ {\'b\': \'api_key: "adv_fstr_2lvl_sec_123"\'} }\'} }"',
      secret: "adv_fstr_2lvl_sec_123",
      expectedClean: 's = f"{ {\'a\': f\'{ {\'b\': \'api_key: "[MASK]"\'} }\'} }"',
      checkAst: true,
    },
    {
      label: "r34_list_secret_keep",
      raw: 'items = [\'api_key: "secret_12345"\', \'public_data_keep\']',
      secret: "secret_12345",
      expectedClean: 'items = [\'api_key: "[MASK]"\', \'public_data_keep\']',
      checkAst: true,
    },
    {
      label: "r34_dict_secret_keep",
      raw: 'd = {\'a\': \'api_key: "secret_12345"\', \'b\': \'other\'}',
      secret: "secret_12345",
      expectedClean: 'd = {\'a\': \'api_key: "[MASK]"\', \'b\': \'other\'}',
      checkAst: true,
    },
    {
      label: "r34_fstr_list_secret_keep",
      raw: 's = f"{ [\'api_key: "secret_12345"\', \'other\'] }"',
      secret: "secret_12345",
      expectedClean: 's = f"{ [\'api_key: "[MASK]"\', \'other\'] }"',
      checkAst: true,
    },
    {
      label: "r34_doc_list_secret_keep",
      raw: 'DOC = """\nitems = [\'api_key: "secret_12345"\', \'public_data_keep\']\n"""',
      secret: "secret_12345",
      expectedClean: 'DOC = """\nitems = [\'api_key: "[MASK]"\', \'public_data_keep\']\n"""',
      checkAst: true,
    },
    {
      label: "r34_implicit_concat_in_str_still_works",
      raw: 's = "api_key = \'part1_\' \'part2_sec_123\'"',
      secret: "part2_sec_123",
      alsoNotContain: "part1_",
      checkAst: true,
    },
    // Defect 3: Prose See def foo(x & invalid def brackets
    {
      label: "r34_doc_unclosed_def_prose",
      raw: 'DOC = """\nSee def foo(x\napi_key: "adv_doc_def_prose_sec_123"\n"""',
      secret: "adv_doc_def_prose_sec_123",
      checkAst: true,
    },
    {
      label: "r34_doc_def_prose_bracket",
      raw: 'DOC = """\ndef [note] (\napi_key: "adv_doc_def_bracket_sec_123"\n"""',
      secret: "adv_doc_def_bracket_sec_123",
      checkAst: true,
    },
    {
      label: "r34_doc_def_ml_bracket",
      raw: 'DOC = """\ndef foo [\nmulti line\n] (\napi_key: "adv_doc_def_ml_bracket_sec_123"\n"""',
      secret: "adv_doc_def_ml_bracket_sec_123",
      checkAst: true,
    },
  ]

  const r34AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r34SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    if (vec.alsoNotContain) expect(clean).not.toContain(vec.alsoNotContain)
    if (vec.expectedClean !== undefined) expect({ label: vec.label, clean }).toEqual({ label: vec.label, clean: vec.expectedClean })
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r34AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r34AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. End-to-end scaffoldMethodDraft repro for all adversarial vectors + syntax preservation
  const idAdv = randomUUID()
  const advFilesDir = path.join(w.deliveries, idAdv, "files")
  mkdirSync(advFilesDir, { recursive: true })
  const advCode = [
    "cond = False",
    "cond2 = False",
    'y = "ok"',
    'api_key = (lambda: "x") if cond else "LEAK_LAMBDA_TERN_123"',
    'secret_key = (x for x in [1]) if cond else "LEAK_GENEXPR_TERN_123"',
    'access_token = "x" + (y if cond else "LEAK_PLUS_PAREN_VAR_123")',
    'DOC = """',
    "See def foo(x",
    'api_key: "LEAK_DOC_DEF_PROSE_123"',
    '"""',
    'items = [\'api_key: "MASK_ME_12345"\', \'KEEP_PUBLIC_VALUE\']',
    "",
  ].join("\n")
  const advResult = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(advFilesDir, "analysis.py"), advCode)
  writeFileSync(path.join(advFilesDir, "main_result.json"), advResult)
  writeFileSync(path.join(w.deliveries, idAdv + ".json"), JSON.stringify({
    id: idAdv,
    threadId: randomUUID(),
    title: "Tier5-R34对抗脱敏测试",
    summary: 'api_key = "x" + (y if cond else "LEAK_SUMMARY_123")',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(advCode), sha256: sha(advCode), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(advResult), sha256: sha(advResult), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }))
  const advScaffold = scaffoldMethodDraft(w, { deliveryId: idAdv })
  expect(advScaffold.draft.description).not.toContain("LEAK_SUMMARY_123")
  const advRefSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, advScaffold.draftPath)), "reference_analysis.py"), "utf8")
  for (const leak of ["LEAK_LAMBDA_TERN_123", "LEAK_GENEXPR_TERN_123", "LEAK_PLUS_PAREN_VAR_123", "LEAK_DOC_DEF_PROSE_123", "MASK_ME_12345"]) {
    expect(advRefSrc).not.toContain(leak)
  }
  expect(advRefSrc).toContain("'KEEP_PUBLIC_VALUE'")
  expect(advRefSrc).toContain("items = ['api_key: \"[MASK]\"', 'KEEP_PUBLIC_VALUE']")
  expect(hasSecretAssignment(advRefSrc)).toBe(false)
  r34AstItems.push({ label: "r34_scaffold_refSrc", code: advRefSrc })

  // 3. Benign preservation vectors across Defects 1 and 4
  const r34BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Defect 1 benign contrasts
    { label: "r34_benign_tern_lam_short", raw: 'api_key = (lambda: "short") if cond else "ok"', checkAst: true },
    { label: "r34_benign_lam_tern_unparen", raw: 'api_key = lambda: "a" if cond else "b"', checkAst: true },
    { label: "r34_benign_lam_tern_paren", raw: 'api_key = (lambda: "a" if cond else "b")', checkAst: true },
    { label: "r34_benign_plus_tern_short", raw: 'api_key = "x" + (y if cond else "ok")', checkAst: true },
    // Defect 4a: PEP 695 generic def & valid def contrasts
    { label: "r34_benign_pep695_def", raw: 'def f[T](api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "r34_benign_pep695_async_def", raw: 'async def f[T, U](api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "r34_benign_pep695_method", raw: 'class C:\n  def m[T](self, api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "r34_benign_pep695_doc", raw: 'DOC = """\ndef f[T](api_key: "ForwardRefType123456"): pass\n"""', checkAst: true },
    // Defect 4b: Docstring escaped quote parity preservation
    { label: "r34_benign_doc_escdq_if", raw: 'DOC = """\ns = "a\\"b" ; if "c:d" == api_key: "benign_escdq_12345"\n"""', checkAst: true },
    { label: "r34_benign_doc_escsq_if", raw: "DOC = '''\ns = 'a\\'b' ; if 'c:d' == api_key: 'benign_escsq_12345'\n'''", checkAst: true },
  ]
  for (const b of r34BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r34AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r34AstItems)

  // 4. O(n) scaling benchmarks across all R34 surfaces (25KB -> 100KB -> 400KB -> 1.6MB)
  const buildR34TernLamNested = (n: number) => {
    const k = Math.max(1, Math.floor(Math.max(0, n - 20) / 2))
    return "api_key = " + "(".repeat(k) + "lambda: 1" + ")".repeat(k)
  }
  const buildR34TernPlusNested = (n: number) => {
    const k = Math.max(1, Math.floor(Math.max(0, n - 20) / 2))
    return 'api_key = "x" + ' + "(".repeat(k) + "y" + ")".repeat(k)
  }
  const buildR34UnclosedLam = (n: number) => "api_key = (lambda: \n".repeat(Math.floor(n / 19))
  const buildR34ListItems = (n: number) => "items = [" + '\'api_key: "s"\', '.repeat(Math.floor(Math.max(0, n - 20) / 16)) + "'keep']"
  const buildR34Pep695 = (n: number) => "def f[" + "T,".repeat(Math.floor(Math.max(0, n - 40) / 2)) + 'U](api_key: "ForwardRef"): pass'
  const buildR34DocProseDef = (n: number) => 'DOC = """\nSee def foo(x\n' + "api_key: 1, ".repeat(Math.floor(Math.max(0, n - 30) / 12)) + '\n"""'
  const buildR34DocEscDq = (n: number) => 'DOC = """\n' + 's = "a\\"b" ; if "c:d" == api_key: "s"\n'.repeat(Math.floor(Math.max(0, n - 20) / 38)) + '"""'

  const r34ScaleBuilders: Array<(n: number) => string> = [
    buildR34TernLamNested,
    buildR34TernPlusNested,
    buildR34UnclosedLam,
    buildR34ListItems,
    buildR34Pep695,
    buildR34DocProseDef,
    buildR34DocEscDq,
  ]
  for (const build of r34ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
  }

  for (const buildExplicit of [buildR34TernLamNested, buildR34UnclosedLam, buildR34ListItems, buildR34Pep695, buildR34DocEscDq]) {
    const s400 = buildExplicit(400_000)
    const s1600 = buildExplicit(1_600_000)
    const t400 = measureMinMs(() => {
      const clean = sanitizeDraftText(s400)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const t1600 = measureMinMs(() => {
      const clean = sanitizeDraftText(s1600)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    expect(t400).toBeLessThan(1500)
    expect(t1600).toBeLessThan(6000)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
  }
}, 60_000)

test("Tier 5 R35 对抗硬化：pendingRhs有界线性化、嵌套子表达式三元、散文冒号分号def与PEP695字符串方括号", () => {
  const ws = createWorkspace("Tier5-R35对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret vectors across Findings 2, 3, and PEP 695 default contrast
  const r35SecretVectors: Array<{
    label: string
    raw: string
    secret: string
    alsoNotContain?: string
    checkAst?: boolean
  }> = [
    // Finding 2: Nested sub-expression ternaries inside + (...), (...), [...][idx]
    {
      label: "r35_plus_or_nested_tern",
      raw: 'api_key = "x" + (a or (y if cond else "adv_plus_or_tern_sec_123"))',
      secret: "adv_plus_or_tern_sec_123",
      checkAst: true,
    },
    {
      label: "r35_paren_or_nested_tern",
      raw: 'api_key = (a or (y if cond else "adv_paren_or_tern_sec_123"))',
      secret: "adv_paren_or_tern_sec_123",
      checkAst: true,
    },
    {
      label: "r35_plus_sum_nested_tern",
      raw: 'api_key = "x" + (a + (y if cond else "adv_plus_sum_tern_sec_123"))',
      secret: "adv_plus_sum_tern_sec_123",
      checkAst: true,
    },
    {
      label: "r35_plus_list_idx_tern",
      raw: 'api_key = "x" + [y if cond else "adv_list_idx_tern_sec_123"][0]',
      secret: "adv_list_idx_tern_sec_123",
      checkAst: true,
    },
    {
      label: "r35_direct_list_idx_tern",
      raw: 'api_key = [y if cond else "r35_direct_list_idx_tern_sec_123"][0]',
      secret: "r35_direct_list_idx_tern_sec_123",
      checkAst: true,
    },
    {
      label: "r35_plus_str_or_tern",
      raw: 'api_key = "x" + ("a" or (y if cond else "r35_plus_str_or_tern_sec_123"))',
      secret: "r35_plus_str_or_tern_sec_123",
      checkAst: true,
    },
    {
      label: "r35_lplus_or_tern",
      raw: 'api_key = "long_prefix_" + (a or (y if cond else "r35_lplus_or_tern_sec_123"))',
      secret: "r35_lplus_or_tern_sec_123",
      alsoNotContain: "long_prefix_",
      checkAst: true,
    },
    {
      label: "r35_list_slice_comma_tern",
      raw: 'api_key = "x" + [arr[1:2], (y if cond else "r35_list_slice_comma_tern_sec_123")][1]',
      secret: "r35_list_slice_comma_tern_sec_123",
      checkAst: true,
    },
    {
      label: "r35_list_idx_chain_tern",
      raw: 'api_key = "x" + [y if cond else "r35_list_idx_chain_sec1"][0] + (z if cond2 else "r35_list_idx_chain_sec2")',
      secret: "r35_list_idx_chain_sec2",
      alsoNotContain: "r35_list_idx_chain_sec1",
      checkAst: true,
    },
    {
      label: "r35_wrapped_plus_tern_chain",
      raw: 'api_key = ("x") + (y if cond else "r35_wrapped_plus_tern_sec_123") + (z if cond2 else "r35_wrapped_plus_tern_sec_456")',
      secret: "r35_wrapped_plus_tern_sec_456",
      alsoNotContain: "r35_wrapped_plus_tern_sec_123",
      checkAst: true,
    },
    {
      label: "r35_plus_nested_else_tern",
      raw: 'api_key = "x" + (y if c1 else (z if c2 else "r35_plus_nested_else_tern_sec_123"))',
      secret: "r35_plus_nested_else_tern_sec_123",
      checkAst: true,
    },
    // Finding 3: Prose note: def / See: def / Example: async def / foo; def inside docstrings
    {
      label: "r35_doc_note_colon_def",
      raw: 'DOC = """\nnote: def bar(x\napi_key: "perm_note_def_sec_123"\n"""',
      secret: "perm_note_def_sec_123",
      checkAst: true,
    },
    {
      label: "r35_doc_see_colon_def",
      raw: 'DOC = """\nSee: def foo(x\napi_key: "adv_see_colon_def_sec_123"\n"""',
      secret: "adv_see_colon_def_sec_123",
      checkAst: true,
    },
    {
      label: "r35_doc_example_colon_async_def",
      raw: 'DOC = """\nExample: async def foo(x\napi_key: "adv_colon_async_sec_123"\n"""',
      secret: "adv_colon_async_sec_123",
      checkAst: true,
    },
    {
      label: "r35_doc_semi_def",
      raw: 'DOC = """\nfoo; def bar(x\napi_key: "adv_semi_def_doc_sec_123"\n"""',
      secret: "adv_semi_def_doc_sec_123",
      checkAst: true,
    },
    // Finding 4 contrast: PEP 695 with secret default must still redact
    {
      label: "r35_pep695_default_secret",
      raw: 'def f[T: "a[b"](api_key = "r35_pep695_default_sec_123"): pass',
      secret: "r35_pep695_default_sec_123",
      checkAst: true,
    },
  ]

  const r35AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r35SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    if (vec.alsoNotContain) expect(clean).not.toContain(vec.alsoNotContain)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r35AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r35AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign preservation vectors (PEP 695 string bounds containing [ or ], plus call/subscript contrasts)
  const r35BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "r35_pep695_str_lbracket", raw: 'def f[T: "a[b"](api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "r35_pep695_str_rbracket", raw: 'def f[T: "a]b"](api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "r35_pep695_async_multi_bounds", raw: 'async def f[T: "a[b", U: "c]d"](api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "r35_pep695_sq_mixed_quotes", raw: 'def f[T: \'a[b"c\'](api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "r35_pep695_in_doc", raw: 'DOC = """\ndef f[T: "a[b"](api_key: "ForwardRefType123456"): pass\n"""', checkAst: true },
    { label: "r35_pep695_in_fstr_dict", raw: 's = f"{ {\'doc\': \'def f[T: \\"a[b\\"](api_key: \\"ForwardRefType12345\\"): pass\'} }"', checkAst: true },
    { label: "r35_benign_getenv_ternary", raw: 'api_key = os.getenv("PROD_API_KEY" if is_prod else "DEV_API_KEY")', checkAst: true },
    { label: "r35_benign_environ_ternary", raw: 'api_key = os.environ["PROD_API_KEY" if is_prod else "DEV_API_KEY"]', checkAst: true },
  ]
  for (const b of r35BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r35AstItems.push({ label: b.label, code: b.raw })
  }

  // 3. End-to-end scaffoldMethodDraft check
  const idR35 = randomUUID()
  const r35FilesDir = path.join(w.deliveries, idR35, "files")
  mkdirSync(r35FilesDir, { recursive: true })
  const r35Code = [
    "a = None",
    "cond = False",
    "y = 'ok'",
    'api_key = "x" + (a or (y if cond else "R35_E2E_OR_TERN_123"))',
    'secret_key = "x" + [y if cond else "R35_E2E_LIST_TERN_123"][0]',
    'DOC = """',
    "note: def bar(x",
    'api_key: "R35_E2E_NOTE_DEF_123"',
    '"""',
    'def f[T: "a[b"](api_key: "ForwardRefType123456"): pass',
    "",
  ].join("\n")
  const r35Result = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(r35FilesDir, "analysis.py"), r35Code)
  writeFileSync(path.join(r35FilesDir, "main_result.json"), r35Result)
  writeFileSync(path.join(w.deliveries, idR35 + ".json"), JSON.stringify({
    id: idR35,
    threadId: randomUUID(),
    title: "Tier5-R35对抗脱敏测试",
    summary: 'api_key = "x" + (a or (y if cond else "R35_E2E_SUM_123"))',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(r35Code), sha256: sha(r35Code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(r35Result), sha256: sha(r35Result), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }))
  const r35Scaffold = scaffoldMethodDraft(w, { deliveryId: idR35 })
  expect(r35Scaffold.draft.description).not.toContain("R35_E2E_SUM_123")
  const r35RefSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, r35Scaffold.draftPath)), "reference_analysis.py"), "utf8")
  for (const leak of ["R35_E2E_OR_TERN_123", "R35_E2E_LIST_TERN_123", "R35_E2E_NOTE_DEF_123"]) {
    expect(r35RefSrc).not.toContain(leak)
  }
  expect(r35RefSrc).toContain('def f[T: "a[b"](api_key: "ForwardRefType123456"): pass')
  expect(hasSecretAssignment(r35RefSrc)).toBe(false)
  r35AstItems.push({ label: "r35_scaffold_refSrc", code: r35RefSrc })

  assertPythonAstAll(r35AstItems)

  // 4. Mandatory O(n) scaling benchmarks across R35 surfaces (25KB -> 100KB -> 400KB -> 1.6MB, <= 6x per 4x growth)
  const buildR35PlusTernChain = (n: number) => 'api_key = "x" ' + '+ (y if c else "a") '.repeat(Math.max(1, Math.floor(Math.max(0, n - 14) / 20)))
  const buildR35NestedOrChain = (n: number) => {
    const k = Math.max(1, Math.floor(Math.max(0, n - 30) / 7))
    return "api_key = " + "(a or ".repeat(k) + '(y if c else "a")' + ")".repeat(k)
  }
  const buildR35ListIdxChain = (n: number) => 'api_key = "x" ' + '+ [y if c else "a"][0] '.repeat(Math.max(1, Math.floor(Math.max(0, n - 14) / 23)))
  const buildR35ManySubCallsLine = (n: number) =>
    "x = " + "a[0](1) + ".repeat(Math.max(1, Math.floor(Math.max(0, n - 60) / 10))) + 'def f[T: "a[b"](api_key: "ForwardRefType123456"): pass'
  const buildR35NoteDefProse = (n: number) => 'DOC = """\nnote: def bar(x\n' + "api_key: 1, ".repeat(Math.max(1, Math.floor(Math.max(0, n - 30) / 12))) + '\n"""'

  const r35ScaleBuilders: Array<{ label: string; build: (n: number) => string }> = [
    { label: "plus_tern_chain", build: buildR35PlusTernChain },
    { label: "nested_or_chain", build: buildR35NestedOrChain },
    { label: "list_idx_chain", build: buildR35ListIdxChain },
    { label: "many_sub_calls_line", build: buildR35ManySubCallsLine },
    { label: "note_def_prose", build: buildR35NoteDefProse },
  ]
  for (const { label, build } of r35ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, ratio100_25: t100 / Math.max(t25, 5) }).toEqual({ label, ratio100_25: expect.any(Number) })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 60_000)




test("Tier 5 R36 对抗硬化：非字符串前缀/逻辑/列表元组直接字面量、字典字面量下标值、多行PEP695与f-string未闭合双花括号", () => {
  const ws = createWorkspace("Tier5-R36对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret vectors across Class A (13), Class B (4), and extra contractions/contrasts
  const r36SecretVectors: Array<{
    label: string
    raw: string
    secret: string
    alsoNotContain?: string
    checkAst?: boolean
  }> = [
    // Class A: 13 direct string literals after non-string prefix / or / and / list-tuple
    { label: "p_var_plus_secret", raw: 'api_key = prefix_var + "perm_var_plus_secret_123"', secret: "perm_var_plus_secret_123", checkAst: true },
    { label: "p_tern_plus_str", raw: 'api_key = (a if c else b) + "perm_tern_plus_str_sec_123"', secret: "perm_tern_plus_str_sec_123", checkAst: true },
    { label: "p_str_tern_var_plus_str", raw: 'api_key = ("x" if c else b) + "perm_str_tern_var_plus_sec_123"', secret: "perm_str_tern_var_plus_sec_123", checkAst: true },
    { label: "p_plus_str_tern_var_plus_str", raw: 'api_key = "x" + ("y" if c else b) + "perm_plus_str_tern_var_sec_123"', secret: "perm_plus_str_tern_var_sec_123", checkAst: true },
    { label: "p_chain_tern_var_plus_str", raw: 'api_key = "x" + (y if c else "a") + var + "perm_chain_var_plus_sec_123"', secret: "perm_chain_var_plus_sec_123", checkAst: true },
    { label: "p_or_direct_str", raw: 'api_key = fallback or "perm_or_direct_sec_123"', secret: "perm_or_direct_sec_123", checkAst: true },
    { label: "p_paren_or_direct_str", raw: 'api_key = (fallback or "perm_paren_or_direct_sec_123")', secret: "perm_paren_or_direct_sec_123", checkAst: true },
    { label: "p_plus_or_direct_str", raw: 'api_key = "x" + (fallback or "perm_plus_or_direct_sec_123")', secret: "perm_plus_or_direct_sec_123", checkAst: true },
    { label: "p_plus_and_direct_str", raw: 'api_key = "x" + (cond and "perm_plus_and_direct_sec_123")', secret: "perm_plus_and_direct_sec_123", checkAst: true },
    { label: "p_list_direct_elem", raw: 'api_key = ["x", "perm_list_direct_elem_123"][1]', secret: "perm_list_direct_elem_123", checkAst: true },
    { label: "p_tuple_direct_elem", raw: 'api_key = ("x", "perm_tuple_direct_elem_123")[1]', secret: "perm_tuple_direct_elem_123", checkAst: true },
    { label: "p_plus_list_direct_elem", raw: 'api_key = "x" + ["a", "perm_plus_list_elem_sec_123"][1]', secret: "perm_plus_list_elem_sec_123", checkAst: true },
    { label: "p_plus_tuple_direct_elem", raw: 'api_key = "x" + ("a", "perm_plus_tuple_elem_sec_123")[1]', secret: "perm_plus_tuple_elem_sec_123", checkAst: true },
    // Class B: 4 dict literal subscript values & dict-nested ternaries
    { label: "p_dict_direct_elem", raw: 'api_key = {"k": "perm_dict_direct_elem_sec_123"}["k"]', secret: "perm_dict_direct_elem_sec_123", checkAst: true },
    { label: "p_plus_dict_direct_elem", raw: 'api_key = "x" + {"k": "perm_plus_dict_elem_sec_123"}["k"]', secret: "perm_plus_dict_elem_sec_123", checkAst: true },
    { label: "p_dict_val_tern", raw: 'api_key = {0: (y if c else "perm_dict_val_tern_sec_123")}[0]', secret: "perm_dict_val_tern_sec_123", checkAst: true },
    { label: "p_plus_dict_val_tern", raw: 'api_key = "x" + {0: (y if c else "perm_plus_dict_val_sec_123")}[0]', secret: "perm_plus_dict_val_sec_123", checkAst: true },
    // Additional secret contrasts (f-string after var+, split str after var+, chained dict + tern, multiline prose bracket, PEP695 default secret)
    { label: "r36_var_plus_fstr_secret", raw: 'x = 1\napi_key = prefix_var + f"sk_{x}_r36_var_fstr_sec_123"', secret: "r36_var_fstr_sec_123", checkAst: true },
    { label: "r36_var_plus_split_secret", raw: 'api_key = prefix_var + "abcd" + "efgh_r36_split_sec_123"', secret: "efgh_r36_split_sec_123", alsoNotContain: "abcd", checkAst: true },
    { label: "r36_dict_chain_tern", raw: 'api_key = "x" + {"k": "a"}["k"] + (y if c else "r36_dict_chain_sec_123")', secret: "r36_dict_chain_sec_123", checkAst: true },
    { label: "r34_doc_def_ml_bracket", raw: 'DOC = """\ndef foo [\nmulti line\n] (\napi_key: "adv_doc_def_ml_bracket_sec_123"\n"""', secret: "adv_doc_def_ml_bracket_sec_123", checkAst: true },
    { label: "r36_pep695_ml_default_secret", raw: 'def f[\n  T: "a[b"\n](api_key: "ForwardRefType123456" = "r36_pep695_ml_def_sec_123"): pass', secret: "r36_pep695_ml_def_sec_123", checkAst: true },
  ]

  const r36AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r36SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    if (vec.alsoNotContain) expect(clean).not.toContain(vec.alsoNotContain)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r36AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r36AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign preservation vectors across Class C (4) + contrasts
  const r36BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "b_pep695_multiline_str", raw: 'def f[\n  T: "a[b"\n](api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "b_pep695_multiline_int", raw: 'def f[\n  T: int\n](api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "b_pep695_multiline_tuple", raw: 'def f[T: (\n  int,\n  str\n)](api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "b_fstr_double_brace_if", raw: 's = f"""{{\nif api_key: "benign_fstr_if_12345"\n"""', checkAst: true },
    { label: "r33_benign_fdoc_elif_dict", raw: 'DOC = f"""{1}\nif False: pass\nelif {{"a": 1}} == api_key: "benign_fdoc_dict_123"\n"""', checkAst: true },
    { label: "r33_benign_fdoc_quoted_dblbrace", raw: 'DOC = f"""{1}\nif "{{" == api_key: "benign_fdoc_dblbrace_123"\n"""', checkAst: true },
    { label: "r36_benign_getenv_default", raw: 'api_key = os.getenv("PROD_KEY", "benign_getenv_fallback_123")', checkAst: true },
    { label: "r36_benign_getenv_ternary", raw: 'api_key = os.getenv("PROD_KEY" if c else "DEV_KEY")', checkAst: true },
    { label: "r36_benign_environ_key", raw: 'api_key = os.environ["PROD_API_KEY" if c else "DEV_API_KEY"]', checkAst: true },
    { label: "r36_benign_eq_cmp", raw: 'api_key = y == "benign_eq_cmp_12345"', checkAst: true },
  ]
  for (const b of r36BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r36AstItems.push({ label: b.label, code: b.raw })
  }

  // 3. End-to-end scaffoldMethodDraft check across Class A, B, and C
  const idR36 = randomUUID()
  const r36FilesDir = path.join(w.deliveries, idR36, "files")
  mkdirSync(r36FilesDir, { recursive: true })
  const r36Code = [
    "import os",
    'prefix_var = "sk-"',
    'fallback = ""',
    "c = False",
    'y = "ok"',
    'api_key = prefix_var + "R36_E2E_VAR_PLUS_123"',
    'secret_key = fallback or "R36_E2E_OR_DIRECT_123"',
    'access_token = {"k": "R36_E2E_DICT_DIRECT_123"}["k"]',
    'api_key_2 = "x" + {0: (y if c else "R36_E2E_DICT_TERN_123")}[0]',
    'env_key = os.getenv("PROD_KEY", "R36_KEEP_GETENV_DEFAULT")',
    'def f[\n  T: "a[b"\n](api_key: "ForwardRefType123456"): pass',
    'doc_f = f"""{{\nif api_key: "benign_fstr_if_12345"\n"""',
    "",
  ].join("\n")
  const r36Result = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(r36FilesDir, "analysis.py"), r36Code)
  writeFileSync(path.join(r36FilesDir, "main_result.json"), r36Result)
  writeFileSync(path.join(w.deliveries, idR36 + ".json"), JSON.stringify({
    id: idR36,
    threadId: randomUUID(),
    title: "Tier5-R36对抗脱敏测试",
    summary: 'api_key = {"k": "R36_E2E_SUM_DICT_123"}["k"]',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(r36Code), sha256: sha(r36Code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(r36Result), sha256: sha(r36Result), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }))
  const r36Scaffold = scaffoldMethodDraft(w, { deliveryId: idR36 })
  expect(r36Scaffold.draft.description).not.toContain("R36_E2E_SUM_DICT_123")
  const r36RefSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, r36Scaffold.draftPath)), "reference_analysis.py"), "utf8")
  for (const leak of ["R36_E2E_VAR_PLUS_123", "R36_E2E_OR_DIRECT_123", "R36_E2E_DICT_DIRECT_123", "R36_E2E_DICT_TERN_123"]) {
    expect(r36RefSrc).not.toContain(leak)
  }
  expect(r36RefSrc).toContain('os.getenv("PROD_KEY", "R36_KEEP_GETENV_DEFAULT")')
  expect(r36RefSrc).toContain('def f[\n  T: "a[b"\n](api_key: "ForwardRefType123456"): pass')
  expect(r36RefSrc).toContain('doc_f = f"""{{\nif api_key: "benign_fstr_if_12345"\n"""')
  expect(hasSecretAssignment(r36RefSrc)).toBe(false)
  r36AstItems.push({ label: "r36_scaffold_refSrc", code: r36RefSrc })

  assertPythonAstAll(r36AstItems)

  // 4. Mandatory O(n) scaling benchmarks across new R36 surfaces (25KB -> 100KB -> 400KB -> 1.6MB, <= 6x per 4x & < 6000ms)
  const buildR36VarPlusStrChain = (n: number) => 'api_key = v ' + '+ "a" '.repeat(Math.max(1, Math.floor(Math.max(0, n - 12) / 6)))
  const buildR36DictSubChain = (n: number) => 'api_key = "x" ' + '+ {"k": "a"}["k"] '.repeat(Math.max(1, Math.floor(Math.max(0, n - 14) / 17)))
  const buildR36ListTupleElemChain = (n: number) => 'api_key = ["a", ' + '"b", '.repeat(Math.max(1, Math.floor(Math.max(0, n - 24) / 5))) + '"c"][0]'
  const buildR36DeepNestedDictChain = (n: number) => {
    const k = Math.max(1, Math.floor(Math.max(0, n - 14) / 8))
    return "api_key = " + "{0: ".repeat(k) + '"a"' + "}[0]".repeat(k)
  }
  const buildR36Pep695MlChain = (n: number) =>
    'def f[\n  T: "a[b"\n](api_key: "ForwardRef"): pass\n'.repeat(Math.max(1, Math.floor(n / 49)))
  const buildR36Pep695MlUnclosed = (n: number) => "def f[T: (\n".repeat(Math.max(1, Math.floor(n / 11)))
  const buildR36FstrDblBraceChain = (n: number) =>
    's = f"""{{\nif api_key: "benign_12345"\n"""\n'.repeat(Math.max(1, Math.floor(n / 42)))

  const r36ScaleBuilders: Array<{ label: string; build: (n: number) => string }> = [
    { label: "var_plus_str_chain", build: buildR36VarPlusStrChain },
    { label: "dict_sub_chain", build: buildR36DictSubChain },
    { label: "list_tuple_elem_chain", build: buildR36ListTupleElemChain },
    { label: "deep_nested_dict_chain", build: buildR36DeepNestedDictChain },
    { label: "pep695_ml_chain", build: buildR36Pep695MlChain },
    { label: "pep695_ml_unclosed", build: buildR36Pep695MlUnclosed },
    { label: "fstr_dbl_brace_chain", build: buildR36FstrDblBraceChain },
  ]
  for (const { label, build } of r36ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 60_000)




test("Tier 5 R37 对抗硬化：列表元组未加括号海象表达式、字典集合解包与集合字面量、比较运算符右值括号防误杀与反斜杠续行PEP695", () => {
  const ws = createWorkspace("Tier5-R37对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret vectors across Class A (6 walrus), Class B (7 dict/set unpack + set literal), and §3 caveats
  const r37SecretVectors: Array<{
    label: string
    raw: string
    secret: string
    alsoKeep?: string
    alsoNotContain?: string
    checkAst?: boolean
  }> = [
    // Class A: 6 unparenthesized walrus `:=` in list/tuple elements
    { label: "u_list_walrus", raw: 'api_key = [y := prefix_var + "perm_list_walrus_123"][0]', secret: "perm_list_walrus_123", checkAst: true },
    { label: "e_list_walrus_direct", raw: 'api_key = [y := "perm_list_walrus_direct_123"][0]', secret: "perm_list_walrus_direct_123", checkAst: true },
    { label: "e_tuple_walrus_direct", raw: 'api_key = (a, y := "perm_tuple_walrus_direct_123")[1]', secret: "perm_tuple_walrus_direct_123", checkAst: true },
    { label: "e_tuple_walrus_var", raw: 'api_key = (a, y := prefix_var + "perm_tuple_walrus_var_123")[1]', secret: "perm_tuple_walrus_var_123", checkAst: true },
    { label: "e_plus_list_walrus", raw: 'api_key = "x" + [y := "perm_plus_list_walrus_123"][0]', secret: "perm_plus_list_walrus_123", checkAst: true },
    { label: "e_dict_list_walrus", raw: 'api_key = {"k": [y := "perm_dict_list_walrus_123"][0]}["k"]', secret: "perm_dict_list_walrus_123", checkAst: true },
    // Class B: 7 dict/set unpacking & set literals
    { label: "u_dict_unpack_nested", raw: 'api_key = {**{"k": "perm_dict_unpack_sec_123"}}["k"]', secret: "perm_dict_unpack_sec_123", checkAst: true },
    { label: "u_dict_unpack_double", raw: 'api_key = {**other, **{"k": "perm_dict_unpack3_sec_123"}}["k"]', secret: "perm_dict_unpack3_sec_123", checkAst: true },
    { label: "u_plus_dict_unpack", raw: 'api_key = "x" + {**{"k": "perm_plus_dict_unpack_123"}}["k"]', secret: "perm_plus_dict_unpack_123", checkAst: true },
    { label: "u_nested_dict_unpack", raw: 'api_key = {"a": {**{"b": "perm_nested_unpack_123"}}}["a"]["b"]', secret: "perm_nested_unpack_123", checkAst: true },
    { label: "u_set_unpack_list", raw: 'api_key = list({*["perm_set_unpack_sec_123"]})[0]', secret: "perm_set_unpack_sec_123", checkAst: true },
    { label: "e_set_unpack_tuple", raw: 'api_key = list({*("perm_set_unpack_tuple_123",)})[0]', secret: "perm_set_unpack_tuple_123", checkAst: true },
    { label: "u_set_direct_list", raw: 'api_key = list({"perm_set_direct_sec_123"})[0]', secret: "perm_set_direct_sec_123", checkAst: true },
    // Caveats from challenger_m5_3_r4_1 §3 (preserve benign comparison operand while masking secret branches)
    {
      label: "r37_caveat_cmp_or_secret",
      raw: 'api_key = (y == "benign_cmp_or_123") or "perm_after_cmp_or_sec_123"',
      secret: "perm_after_cmp_or_sec_123",
      alsoKeep: "benign_cmp_or_123",
      checkAst: true,
    },
    {
      label: "r37_caveat_tern_cmp_cond",
      raw: 'api_key = ("a" + "secret_123") if (y == ("b" + "benign_123")) else "other_secret_123"',
      secret: "secret_123",
      alsoNotContain: "other_secret_123",
      alsoKeep: "benign_123",
      checkAst: true,
    },
    {
      label: "r37_non_str_tern_cmp_cond",
      raw: 'api_key = (prefix_var + "secret_123") if (y == ("b" + "benign_123")) else "other_secret_123"',
      secret: "secret_123",
      alsoNotContain: "other_secret_123",
      alsoKeep: "benign_123",
      checkAst: true,
    },
  ]

  const r37AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r37SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    if (vec.alsoNotContain) expect(clean).not.toContain(vec.alsoNotContain)
    if (vec.alsoKeep) expect(clean).toContain(vec.alsoKeep)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r37AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r37AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign preservation vectors across Class C (9 comparison RHS), Class D (2 `\` continuations), and §3 caveats
  const r37BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Class C: 9 comparison operators with bracketed/dict RHS
    { label: "ub_eq_plus", raw: 'api_key = y == ("a" + "benign_eq_plus_123")', checkAst: true },
    { label: "ub_neq_plus", raw: 'api_key = y != ("a" + "benign_neq_plus_123")', checkAst: true },
    { label: "ub_in_dict", raw: 'api_key = y in {"k": "benign_in_dict_123"}', checkAst: true },
    { label: "ub_notin_list", raw: 'api_key = y not in ["a", "benign_notin_list_123"]', checkAst: true },
    { label: "ub_eq_dict", raw: 'api_key = y == {"k": "benign_eq_dict_123"}["k"]', checkAst: true },
    { label: "ub_is_tern", raw: 'api_key = y is ("a" if c else "benign_is_tern_123")', checkAst: true },
    { label: "ub_lt_plus", raw: 'api_key = y < ("a" + "benign_lt_plus_123")', checkAst: true },
    { label: "ub_ge_plus", raw: 'api_key = y >= ("a" + "benign_ge_plus_123")', checkAst: true },
    { label: "ub_eq_tern", raw: 'api_key = y == ("benign_eq_tern_123" if c else "benign_eq_tern_456")', checkAst: true },
    // Class D: 2 explicit `\` line continuations in `def` / PEP 695 headers
    { label: "ub_pep695_line_cont", raw: 'def f[T: int] \\\n(api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "ub_def_line_cont", raw: 'def f \\\n(api_key: "ForwardRefType123456"): pass', checkAst: true },
    // Additional caveats & boundary checks
    { label: "r37_caveat_in_dict_short", raw: 'api_key = y in {"k": "benign"}', checkAst: true },
    { label: "r37_benign_eq_unparen_plus", raw: 'api_key = y == "a" + "benign_eq_unparen_123"', checkAst: true },
    { label: "r37_benign_pep695_double_cont", raw: 'def f \\\n[T: int] \\\n(api_key: "ForwardRefType123456"): pass', checkAst: true },
    { label: "r37_benign_eq_list_set", raw: 'api_key = y == list({"benign_eq_set_123"})[0]', checkAst: true },
  ]
  for (const b of r37BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r37AstItems.push({ label: b.label, code: b.raw })
  }

  // 3. End-to-end scaffoldMethodDraft check across Class A, B, C, and D
  const idR37 = randomUUID()
  const r37FilesDir = path.join(w.deliveries, idR37, "files")
  mkdirSync(r37FilesDir, { recursive: true })
  const r37Code = [
    'prefix_var = "sk-"',
    'other = {"k": "ok"}',
    "c = False",
    'a = "x"',
    'y = "ok"',
    'api_key = [w := prefix_var + "R37_E2E_LIST_WALRUS_123"][0]',
    'secret_key = {**other, **{"k": "R37_E2E_DICT_UNPACK_123"}}["k"]',
    'access_token = list({*["R37_E2E_SET_UNPACK_123"]})[0]',
    'cmp_flag = y == ("a" + "R37_KEEP_EQ_PLUS_123")',
    'api_key_cmp = y in {"k": "R37_KEEP_IN_DICT_123"}',
    'def f[T: int] \\\n(api_key: "ForwardRefType123456"): pass',
    "",
  ].join("\n")
  const r37Result = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(r37FilesDir, "analysis.py"), r37Code)
  writeFileSync(path.join(r37FilesDir, "main_result.json"), r37Result)
  writeFileSync(path.join(w.deliveries, idR37 + ".json"), JSON.stringify({
    id: idR37,
    threadId: randomUUID(),
    title: "Tier5-R37对抗脱敏测试",
    summary: 'api_key = [w := "R37_E2E_SUM_WALRUS_123"][0]',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(r37Code), sha256: sha(r37Code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(r37Result), sha256: sha(r37Result), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }))
  const r37Scaffold = scaffoldMethodDraft(w, { deliveryId: idR37 })
  expect(r37Scaffold.draft.description).not.toContain("R37_E2E_SUM_WALRUS_123")
  const r37RefSrc = readFileSync(path.join(path.dirname(path.join(w.outputs, r37Scaffold.draftPath)), "reference_analysis.py"), "utf8")
  for (const leak of ["R37_E2E_LIST_WALRUS_123", "R37_E2E_DICT_UNPACK_123", "R37_E2E_SET_UNPACK_123"]) {
    expect(r37RefSrc).not.toContain(leak)
  }
  expect(r37RefSrc).toContain('y == ("a" + "R37_KEEP_EQ_PLUS_123")')
  expect(r37RefSrc).toContain('api_key_cmp = y in {"k": "R37_KEEP_IN_DICT_123"}')
  expect(r37RefSrc).toContain('def f[T: int] \\\n(api_key: "ForwardRefType123456"): pass')
  expect(hasSecretAssignment(r37RefSrc)).toBe(false)
  r37AstItems.push({ label: "r37_scaffold_refSrc", code: r37RefSrc })

  assertPythonAstAll(r37AstItems)

  // 4. Mandatory O(n) scaling benchmarks across new R37 shapes (25KB -> 100KB -> 400KB -> 1.6MB, <= 6x per 4x & < 6000ms)
  const buildR37WalrusListChain = (n: number) =>
    'api_key = [y := "a", ' + 'y := "b", '.repeat(Math.max(1, Math.floor(Math.max(0, n - 25) / 10))) + 'y := "c"][0]'
  const buildR37DictUnpackChain = (n: number) =>
    'api_key = "x" ' + '+ {**{"k": "a"}}["k"] '.repeat(Math.max(1, Math.floor(Math.max(0, n - 14) / 21)))
  const buildR37CmpBracketChain = (n: number) =>
    'api_key = y == ("a" ' + '+ "b" '.repeat(Math.max(1, Math.floor(Math.max(0, n - 19) / 6))) + ")"
  const buildR37LineContPep695Chain = (n: number) =>
    'def f[T: int] \\\n(api_key: "ForwardRef"): pass\n'.repeat(Math.max(1, Math.floor(n / 44)))

  const r37ScaleBuilders: Array<{ label: string; build: (n: number) => string }> = [
    { label: "walrus_list_chain", build: buildR37WalrusListChain },
    { label: "dict_unpack_chain", build: buildR37DictUnpackChain },
    { label: "cmp_bracket_chain", build: buildR37CmpBracketChain },
    { label: "line_cont_pep695_chain", build: buildR37LineContPep695Chain },
  ]
  for (const { label, build } of r37ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 60_000)




test("Tier 5 R38 对抗硬化：dict关键字参数构造、推导式与生成器iterable、字面量与括号左值比较及O(n)线性扩展", () => {
  const ws = createWorkspace("Tier5-R38对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret & mixed vectors across Class A (12 dict kwargs), Class B (6 comp/genexpr iterables), Class C mixed (2), and §3 caveats/contrasts
  const r38SecretVectors: Array<{
    label: string
    raw: string
    secret: string
    alsoNotContain?: string
    alsoKeep?: string
    checkAst?: boolean
  }> = [
    // Class A: 12 dict(k=...) keyword-argument & mixed-argument dict constructors
    { label: "un_dict_ctor_kwarg", raw: 'api_key = dict(a="perm_dict_ctor_kwarg_123")["a"]', secret: "perm_dict_ctor_kwarg_123", checkAst: true },
    { label: "un_dict_ctor_kwarg_var", raw: 'api_key = dict(a=prefix_var + "perm_dict_ctor_kwarg_var_123")["a"]', secret: "perm_dict_ctor_kwarg_var_123", checkAst: true },
    { label: "un_dict_ctor_kwarg_list", raw: 'api_key = dict(a=["perm_dict_ctor_kwarg_list_123"])["a"][0]', secret: "perm_dict_ctor_kwarg_list_123", checkAst: true },
    { label: "un_dict_kwarg_walrus", raw: 'api_key = dict(k=(y := "perm_dict_ctor_kwarg_walrus_123"))["k"]', secret: "perm_dict_ctor_kwarg_walrus_123", checkAst: true },
    { label: "dict_kwarg_multi", raw: 'api_key = dict(a="ok", b="perm_dict_kw_multi_123")["b"]', secret: "perm_dict_kw_multi_123", checkAst: true },
    { label: "dict_kwarg_then_splat", raw: 'api_key = dict(a=1, **{"b": "perm_dict_kw_splat_123"})["b"]', secret: "perm_dict_kw_splat_123", checkAst: true },
    { label: "dict_pos_then_kwarg", raw: 'api_key = dict([("a", "ok")], b="perm_dict_pos_kw_123")["b"]', secret: "perm_dict_pos_kw_123", checkAst: true },
    { label: "dict_kwarg_plus", raw: 'api_key = dict(a="x" + "perm_dict_kw_plus_123")["a"]', secret: "perm_dict_kw_plus_123", checkAst: true },
    { label: "dict_kwarg_tern", raw: 'api_key = dict(a=("x" if c else "perm_dict_kw_tern_123"))["a"]', secret: "perm_dict_kw_tern_123", checkAst: true },
    { label: "dict_kwarg_after_complex_kwarg", raw: 'api_key = dict(x=dict(y=1), a="perm_dict_kw_after_complex_123")["a"]', secret: "perm_dict_kw_after_complex_123", checkAst: true },
    { label: "dict_kwarg_nested_dict_kwarg", raw: 'api_key = dict(a=dict(b="perm_dict_kw_nested_123"))["a"]["b"]', secret: "perm_dict_kw_nested_123", checkAst: true },
    { label: "dict_kwarg_secret_in_list_val", raw: 'api_key = dict(cfg=[y := "perm_dict_kw_list_walrus_123"])["cfg"][0]', secret: "perm_dict_kw_list_walrus_123", checkAst: true },
    // Class B: 6 comprehensions & generator expressions (for ... in [...])
    { label: "list_comp_iter", raw: 'api_key = [x for x in ["perm_list_comp_iter_123"]][0]', secret: "perm_list_comp_iter_123", checkAst: true },
    { label: "list_comp_prefix", raw: 'api_key = [prefix_var + x for x in ["perm_list_comp_pfx_123"]][0]', secret: "perm_list_comp_pfx_123", checkAst: true },
    { label: "set_comp_iter", raw: 'api_key = {x for x in ["perm_set_comp_iter_123"]}', secret: "perm_set_comp_iter_123", checkAst: true },
    { label: "dict_comp_iter", raw: 'api_key = {k: v for k, v in [("k", "perm_dict_comp_iter_123")]}["k"]', secret: "perm_dict_comp_iter_123", checkAst: true },
    { label: "list_gen_iter", raw: 'api_key = list(x for x in ["perm_list_gen_iter_123"])[0]', secret: "perm_list_gen_iter_123", checkAst: true },
    { label: "tuple_gen_iter", raw: 'api_key = tuple(x for x in ["perm_tuple_gen_iter_123"])[0]', secret: "perm_tuple_gen_iter_123", checkAst: true },
    // Class C mixed: keep benign comparison LHS, mask real secret after `or`
    { label: "cmp_lhs_or_secret", raw: 'api_key = ("benign_lhs_123" == y) or "perm_after_lhs_cmp_123"', secret: "perm_after_lhs_cmp_123", alsoKeep: "benign_lhs_123", checkAst: true },
    { label: "cmp_lhs_str_or_secret", raw: 'api_key = "benign_lhs_str_123" == y or "perm_after_lhs_str_123"', secret: "perm_after_lhs_str_123", alsoKeep: "benign_lhs_str_123", checkAst: true },
    // §3 caveats & extra contrasts
    { label: "r38_cav_cmp_lhs_or", raw: 'api_key = ("benign_lhs_caveat_123" == y) or "secret_caveat_123"', secret: "secret_caveat_123", alsoKeep: "benign_lhs_caveat_123", checkAst: true },
    { label: "r38_cav_cmp_lhs_str_or", raw: 'api_key = "benign_lhs_caveat_str_123" == y or "secret_caveat_str_123"', secret: "secret_caveat_str_123", alsoKeep: "benign_lhs_caveat_str_123", checkAst: true },
    { label: "r38_multi_for_comp", raw: 'api_key = [x + y for x in ["sec_comp_m1_123"] for y in ["sec_comp_m2_123"]][0]', secret: "sec_comp_m1_123", alsoNotContain: "sec_comp_m2_123", checkAst: true },
    { label: "r38_comp_iter_with_if_in", raw: 'api_key = [x for x in ["sec_comp_flt_123"] if x in ["benign_comp_flt_in_123"]][0]', secret: "sec_comp_flt_123", alsoKeep: "benign_comp_flt_in_123", checkAst: true },
    { label: "r38_dict_gen_pairs", raw: 'api_key = dict((k, v) for k, v in [("k", "sec_dict_gen_123")])["k"]', secret: "sec_dict_gen_123", checkAst: true },
    { label: "r38_dict_kwarg_mixed_cmp", raw: 'api_key = dict(a="sec_dict_123", b=y == "benign_dict_arg_123")["a"]', secret: "sec_dict_123", alsoKeep: "benign_dict_arg_123", checkAst: true },
    { label: "r38_tuple_elem_and_cmp", raw: 'api_key = ("secret_t_e1_123", "benign_t_e2_123" == y)[0]', secret: "secret_t_e1_123", alsoKeep: "benign_t_e2_123", checkAst: true },
    { label: "r38_tern_else_cmp", raw: 'api_key = ("secret_tern_lhs_123" if c else "benign_tern_rhs_123" == y)', secret: "secret_tern_lhs_123", alsoKeep: "benign_tern_rhs_123", checkAst: true },
  ]

  const r38AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r38SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    if (vec.alsoNotContain) expect(clean).not.toContain(vec.alsoNotContain)
    if (vec.alsoKeep) expect(clean).toContain(vec.alsoKeep)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r38AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r38AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign preservation vectors: Class C (8 pure comparison-LHS FPs) + §3 caveats/contrasts
  const r38BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "ub_cmp_paren_lhs", raw: 'api_key = ("a" + "benign_cmp_lhs_123") == y', checkAst: true },
    { label: "ub_cmp_list_lhs", raw: 'api_key = ["a", "benign_list_lhs_123"] == y', checkAst: true },
    { label: "cmp_lhs_str", raw: 'api_key = "benign_cmp_lhs_str_123" == y', checkAst: true },
    { label: "cmp_lhs_dict", raw: 'api_key = {"k": "benign_cmp_lhs_dict_123"} == y', checkAst: true },
    { label: "cmp_lhs_in_str", raw: 'api_key = "benign_cmp_lhs_in_123" in d', checkAst: true },
    { label: "cmp_lhs_in_paren", raw: 'api_key = ("a" + "benign_cmp_lhs_in_p_123") in d', checkAst: true },
    { label: "cmp_lhs_neq_paren", raw: 'api_key = ("a" + "benign_cmp_lhs_neq_123") != y', checkAst: true },
    { label: "cmp_lhs_var_plus_eq", raw: 'api_key = prefix_var + "benign_lhs_vp_123" == y', checkAst: true },
    // §3 caveats & contrasts
    { label: "r38_cav_eq_dict_kwarg", raw: 'api_key = y == dict(a="benign_123")["a"]', checkAst: true },
    { label: "r38_cav_my_fn_kwarg", raw: 'api_key = my_fn(a="benign_123")', checkAst: true },
    { label: "r38_cav_comp_if_neq", raw: 'api_key = [x for x in items if x != "benign_123"]', checkAst: true },
    { label: "r38_benign_comp_if_and_notin", raw: 'api_key = [x for x in items if x != "benign_flt_123" and x not in ["benign_notin_123"]]', checkAst: true },
    { label: "r38_benign_dict_lhs_eq", raw: 'api_key = dict(a="benign_dict_lhs_123")["a"] == y', checkAst: true },
    { label: "r38_benign_comp_lhs_eq", raw: 'api_key = [x for x in ["benign_comp_lhs_123"]] == y', checkAst: true },
    { label: "r38_benign_notin_lhs", raw: 'api_key = ("benign_notin_lhs_123") not in d', checkAst: true },
    { label: "r38_benign_isnot_lhs", raw: 'api_key = "benign_isnot_lhs_123" is not None', checkAst: true },
    { label: "r38_benign_paren_tern_lhs_eq", raw: 'api_key = ("benign_tern_a_123" if c else "benign_tern_b_123") == y', checkAst: true },
  ]
  for (const b of r38BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r38AstItems.push({ label: b.label, code: b.raw })
  }

  // 3. End-to-end draft -> save -> select -> materialize across Class A, B, and C
  const idR38 = randomUUID()
  const r38FilesDir = path.join(w.deliveries, idR38, "files")
  mkdirSync(r38FilesDir, { recursive: true })
  const r38Code = [
    "def my_fn(a=None): return a",
    'prefix_var = "sk-"',
    'items = ["ok"]',
    "c = False",
    'y = "ok"',
    'd = {"ok": True}',
    'api_key = dict(a="ok", b="R38_E2E_DICT_KWARG_123")["b"]',
    'secret_key = [x for x in ["R38_E2E_LIST_COMP_123"]][0]',
    'access_token = tuple(x for x in ["R38_E2E_TUPLE_GEN_123"])[0]',
    'api_key_fn = my_fn(a="R38_KEEP_MYFN_123")',
    'api_key_eq_dict = y == dict(a="R38_KEEP_EQ_DICT_123")["a"]',
    'api_key_comp_flt = [x for x in items if x != "R38_KEEP_COMP_FLT_123"]',
    'api_key_lhs_cmp = ("a" + "R38_KEEP_LHS_CMP_123") == y',
    'api_key_or_sec = ("R38_KEEP_LHS_OR_123" == y) or "R38_E2E_OR_SEC_123"',
    "",
  ].join("\n")
  const r38Result = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(r38FilesDir, "analysis.py"), r38Code)
  writeFileSync(path.join(r38FilesDir, "main_result.json"), r38Result)
  writeFileSync(path.join(w.deliveries, idR38 + ".json"), JSON.stringify({
    id: idR38,
    threadId: randomUUID(),
    title: "Tier5-R38对抗脱敏测试",
    summary: 'api_key = dict(a="R38_E2E_SUM_DICT_123")["a"]',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(r38Code), sha256: sha(r38Code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(r38Result), sha256: sha(r38Result), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }))
  const r38Scaffold = scaffoldMethodDraft(w, { deliveryId: idR38 })
  expect(r38Scaffold.draft.description).not.toContain("R38_E2E_SUM_DICT_123")
  const savedR38 = saveMethodVersion(w, {
    draftPath: r38Scaffold.draftPath,
    expectedDraftSHA256: r38Scaffold.sha256,
    packageId: null,
    expectedRevision: 0,
    expectedContentHash: null,
  })
  const selectedR38 = selectMethodVersions(w, {
    expectedRevision: 0,
    packages: [{ packageId: savedR38.packageId, contentHash: savedR38.contentHash }],
  })
  const materializedR38 = materializeMethodVersion(w, {
    packageId: savedR38.packageId,
    contentHash: savedR38.contentHash,
    selectionRevision: selectedR38.revision,
  })
  expect(materializedR38.grantsExecution).toBe(false)
  const r38MatRefSrc = readFileSync(path.join(w.root, materializedR38.directory, "reference_analysis.py"), "utf8")
  for (const leak of ["R38_E2E_DICT_KWARG_123", "R38_E2E_LIST_COMP_123", "R38_E2E_TUPLE_GEN_123", "R38_E2E_OR_SEC_123"]) {
    expect(r38MatRefSrc).not.toContain(leak)
  }
  expect(r38MatRefSrc).toContain('api_key_fn = my_fn(a="R38_KEEP_MYFN_123")')
  expect(r38MatRefSrc).toContain('api_key_eq_dict = y == dict(a="R38_KEEP_EQ_DICT_123")["a"]')
  expect(r38MatRefSrc).toContain('api_key_comp_flt = [x for x in items if x != "R38_KEEP_COMP_FLT_123"]')
  expect(r38MatRefSrc).toContain('api_key_lhs_cmp = ("a" + "R38_KEEP_LHS_CMP_123") == y')
  expect(r38MatRefSrc).toContain('api_key_or_sec = ("R38_KEEP_LHS_OR_123" == y) or "[MASK]"')
  expect(hasSecretAssignment(r38MatRefSrc)).toBe(false)
  r38AstItems.push({ label: "r38_mat_refSrc", code: r38MatRefSrc })

  assertPythonAstAll(r38AstItems)

  // 4. Mandatory O(n) scaling benchmarks across new R38 shapes (25KB -> 100KB -> 400KB -> 1.6MB, <= 6x per 4x & < 6000ms)
  const buildR38DictKwargChain = (n: number) =>
    'api_key = dict(' + 'a="ok", '.repeat(Math.max(1, Math.floor(Math.max(0, n - 24) / 8))) + 'b="ok")["b"]'
  const buildR38CompIterChain = (n: number) =>
    'api_key = [x for x in [' + '"a", '.repeat(Math.max(1, Math.floor(Math.max(0, n - 28) / 5))) + '"b"]][0]'
  const buildR38CmpParenLhsChain = (n: number) =>
    'api_key = ("a" ' + '+ "b" '.repeat(Math.max(1, Math.floor(Math.max(0, n - 20) / 6))) + ") == y"
  const buildR38CmpOrChain = (n: number) =>
    'api_key = ' + '"a" == y or '.repeat(Math.max(1, Math.floor(Math.max(0, n - 15) / 12))) + '"b" == y'

  const r38ScaleBuilders: Array<{ label: string; build: (n: number) => string }> = [
    { label: "dict_kwarg_chain", build: buildR38DictKwargChain },
    { label: "comp_iter_chain", build: buildR38CompIterChain },
    { label: "cmp_paren_lhs_chain", build: buildR38CmpParenLhsChain },
    { label: "cmp_or_chain", build: buildR38CmpOrChain },
  ]
  for (const { label, build } of r38ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 60_000)




test("Tier 5 R39 对抗硬化：+ (...) 跨深度合并与operandStartIdx空洞隔离、[MASK]幂等、O(n)嵌套括号及intervening括号保护", () => {
  const ws = createWorkspace("Tier5-R39对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. Secret & mixed vectors (7 reviewer_m5_3_r6_2 repros + sibling variants + intervening brackets + unclosed paren)
  const r39SecretVectors: Array<{
    label: string
    raw: string
    secret: string
    alsoNotContain?: string
    alsoKeep?: string
    mustContain?: string
    checkAst?: boolean
  }> = [
    // 7 reviewer_m5_3_r6_2 repros
    { label: "plus_paren_eq_or", raw: 'api_key = "secret_prefix_123" + ("benign_123" == y or "other_str_123")', secret: "secret_prefix_123", alsoNotContain: "other_str_123", alsoKeep: "benign_123", checkAst: true },
    { label: "paren_plus_paren_eq_or", raw: 'api_key = ("secret_prefix_123" + ("benign_123" == y or "other_str_123"))', secret: "secret_prefix_123", alsoNotContain: "other_str_123", alsoKeep: "benign_123", checkAst: true },
    { label: "plus_paren_in_or", raw: 'api_key = "secret_prefix_123" + ("benign_123" in d or "other_str_123")', secret: "secret_prefix_123", alsoNotContain: "other_str_123", alsoKeep: "benign_123", checkAst: true },
    { label: "plus_paren_isnot_or", raw: 'api_key = "secret_prefix_123" + ("benign_123" is not None or "other_str_123")', secret: "secret_prefix_123", alsoNotContain: "other_str_123", alsoKeep: "benign_123", checkAst: true },
    { label: "plus_paren_eq_or_only_secret_rhs", raw: 'api_key = "secret_prefix_123" + ("benign_123" == y or "ok")', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: true },
    { label: "tup_elem0_plus_paren_eq_or", raw: 'api_key = ("secret_prefix_123" + ("benign_123" == y or "ok"), "tail")[0]', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: true },
    { label: "dict_kwarg_plus_paren_eq_or", raw: 'api_key = dict(a="secret_prefix_123" + ("benign_123" == y or "ok"))["a"]', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: true },
    // Sibling variants from explorer_m5_3_r7_1 & explorer_m5_3_r7_2
    { label: "short_sk_plus_paren_eq_or_secret_tail", raw: 'api_key = "sk-" + ("benign" == y or "secret_tail")', secret: "secret_tail", alsoKeep: "benign", checkAst: true },
    { label: "short_abcd_plus_efgh_plus_cmp_or", raw: 'api_key = "abcd" + ("efgh" + ("benign" == y or "1234"))', secret: "abcd", alsoNotContain: "efgh", alsoKeep: "benign", checkAst: true },
    { label: "secret_prefix_double_nested_paren_eq_or", raw: 'api_key = "secret_prefix_123" + (("benign" == y) or "ok")', secret: "secret_prefix_123", alsoKeep: "benign", checkAst: true },
    { label: "secret_prefix_plus_paren_eq_only", raw: 'api_key = "secret_prefix_123" + ("benign_123" == y)', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: true },
    { label: "short_7_plus_1_plus_1_must_mask", raw: 'api_key = "1234567" + ("8" + "9")', secret: "1234567", alsoNotContain: '"8"', checkAst: true },
    { label: "nested_short_plus_secret_must_mask", raw: 'api_key = ("a" + ("b" + "secret_123"))', secret: "secret_123", checkAst: true },
    { label: "tern_outer_secret_else_short_plus_paren_cmp", raw: 'api_key = ("outer_secret_123" if c else "a" + ("benign_123" == y or "ok"))', secret: "outer_secret_123", alsoKeep: "benign_123", checkAst: true },
    { label: "closed_paren_secret_plus_paren_cmp", raw: 'api_key = ("secret_prefix_123") + ("benign_123" == y or "ok")', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: true },
    { label: "secret_prefix_plus_walrus_cmp_or", raw: 'api_key = "secret_prefix_123" + (w := "benign_123" == y or "ok")', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: true },
    { label: "secret_prefix_plus_list_sub_plus_suffix", raw: 'api_key = "secret_prefix_123" + ["benign_123" == y or "ok"][0] + "secret_suf_123"', secret: "secret_prefix_123", alsoNotContain: "secret_suf_123", alsoKeep: "benign_123", mustContain: '["benign_123" == y or "ok"][0]', checkAst: true },
    { label: "secret_val_plus_dict_sub_plus_suffix", raw: 'api_key = "secret_val_123" + {"k": "benign_123" == y or "ok"}["k"] + "tail_sec_123"', secret: "secret_val_123", alsoNotContain: "tail_sec_123", alsoKeep: "benign_123", mustContain: '{"k": "benign_123" == y or "ok"}["k"]', checkAst: true },
    { label: "short_reopen_concat_then_cmp_or", raw: 'api_key = "sec_" + ("1234") + ("benign_123" == y or "ok")', secret: "sec_", alsoNotContain: "1234", alsoKeep: "benign_123", checkAst: true },
    { label: "secret_prefix_plus_paren_neq_or", raw: 'api_key = "secret_prefix_123" + ("benign_123" != y or "ok")', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: true },
    { label: "secret_prefix_plus_paren_notin_or", raw: 'api_key = "secret_prefix_123" + ("benign_123" not in d or "ok")', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: true },
    { label: "list_comp_plus_paren_eq_or", raw: 'api_key = [x for x in ["secret_prefix_123" + ("benign_123" == y or "ok")]][0]', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: true },
    { label: "dict_lit_plus_paren_eq_or", raw: 'api_key = {"k": "secret_prefix_123" + ("benign_123" == y or "ok")}["k"]', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: true },
    { label: "unclosed_paren_plus_cmp_or", raw: 'api_key = "secret_prefix_123" + ("benign_123" == y or "ok"', secret: "secret_prefix_123", alsoKeep: "benign_123", checkAst: false },
  ]

  const r39AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r39SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    if (vec.alsoNotContain) expect(clean).not.toContain(vec.alsoNotContain)
    if (vec.alsoKeep) expect(clean).toContain(vec.alsoKeep)
    if (vec.mustContain) expect(clean).toContain(vec.mustContain)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r39AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r39AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign preservation & [MASK] idempotency vectors
  const r39BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "mask_idemp_plus_paren_eq_or", raw: 'api_key = "[MASK]" + ("benign_123" == y or "ok")', checkAst: true },
    { label: "mask_idemp_plus_paren_or", raw: 'api_key = "[MASK]" + ("ok" or "no")', checkAst: true },
    { label: "benign_nested_plus_eq", raw: 'api_key = ("a" + ("b" + "benign_123")) == y', checkAst: true },
    { label: "benign_paren_plus_paren_cmp_outer_eq", raw: 'api_key = ("secret_prefix_123" + ("benign_123" == y or "ok")) == z', checkAst: true },
    { label: "benign_plus_paren_cmp_outer_eq", raw: 'api_key = "secret_prefix_123" + ("benign_123" == y or "ok") == z', checkAst: true },
    { label: "benign_nested_short_plus_paren_cmp", raw: 'api_key = ("a" + ("b" + ("benign_123" == y or "ok")))', checkAst: true },
  ]
  for (const b of r39BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r39AstItems.push({ label: b.label, code: b.raw })
  }

  // 3. End-to-end draft -> save -> select -> materialize across R39 vectors
  const idR39 = randomUUID()
  const r39FilesDir = path.join(w.deliveries, idR39, "files")
  mkdirSync(r39FilesDir, { recursive: true })
  const r39Code = [
    "c = False",
    'y = "ok"',
    'z = "ok"',
    'd = {"ok": True}',
    'api_key = "R39_E2E_SEC_PFX_123" + ("R39_KEEP_CMP_123" == y or "ok")',
    'secret_key = dict(a="R39_E2E_DICT_SEC_123" + ("R39_KEEP_DICT_CMP_123" == y or "ok"))["a"]',
    'access_token = "R39_E2E_BRK_PFX_123" + ["R39_KEEP_BRK_CMP_123" == y or "ok"][0] + "R39_E2E_BRK_SUF_123"',
    'benign_cmp = ("R39_KEEP_OUTER_LHS_123" + ("R39_KEEP_INNER_CMP_123" == y or "ok")) == z',
    "",
  ].join("\n")
  const r39Result = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(r39FilesDir, "analysis.py"), r39Code)
  writeFileSync(path.join(r39FilesDir, "main_result.json"), r39Result)
  writeFileSync(path.join(w.deliveries, idR39 + ".json"), JSON.stringify({
    id: idR39,
    threadId: randomUUID(),
    title: "Tier5-R39对抗脱敏测试",
    summary: 'api_key = "R39_E2E_SUM_PFX_123" + ("R39_KEEP_SUM_CMP_123" == y or "ok")',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(r39Code), sha256: sha(r39Code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(r39Result), sha256: sha(r39Result), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }))
  const r39Scaffold = scaffoldMethodDraft(w, { deliveryId: idR39 })
  expect(r39Scaffold.draft.description).not.toContain("R39_E2E_SUM_PFX_123")
  expect(r39Scaffold.draft.description).toContain("R39_KEEP_SUM_CMP_123")
  const savedR39 = saveMethodVersion(w, {
    draftPath: r39Scaffold.draftPath,
    expectedDraftSHA256: r39Scaffold.sha256,
    packageId: null,
    expectedRevision: 0,
    expectedContentHash: null,
  })
  const selectedR39 = selectMethodVersions(w, {
    expectedRevision: 0,
    packages: [{ packageId: savedR39.packageId, contentHash: savedR39.contentHash }],
  })
  const materializedR39 = materializeMethodVersion(w, {
    packageId: savedR39.packageId,
    contentHash: savedR39.contentHash,
    selectionRevision: selectedR39.revision,
  })
  expect(materializedR39.grantsExecution).toBe(false)
  const r39MatRefSrc = readFileSync(path.join(w.root, materializedR39.directory, "reference_analysis.py"), "utf8")
  for (const leak of ["R39_E2E_SEC_PFX_123", "R39_E2E_DICT_SEC_123", "R39_E2E_BRK_PFX_123", "R39_E2E_BRK_SUF_123"]) {
    expect(r39MatRefSrc).not.toContain(leak)
  }
  for (const keep of ["R39_KEEP_CMP_123", "R39_KEEP_DICT_CMP_123", "R39_KEEP_BRK_CMP_123", "R39_KEEP_OUTER_LHS_123", "R39_KEEP_INNER_CMP_123"]) {
    expect(r39MatRefSrc).toContain(keep)
  }
  expect(r39MatRefSrc).toContain('["R39_KEEP_BRK_CMP_123" == y or "ok"][0]')
  expect(hasSecretAssignment(r39MatRefSrc)).toBe(false)
  r39AstItems.push({ label: "r39_mat_refSrc", code: r39MatRefSrc })

  assertPythonAstAll(r39AstItems)

  // 4. Mandatory O(n) scaling benchmarks across new R39 shapes (25KB -> 100KB -> 400KB -> 1.6MB, <= 6x per 4x & < 6000ms)
  const buildR39PlusParenCmpOrChain = (n: number) =>
    'api_key = ("secret_prefix_123" ' + '+ ("benign_123" == y or "ok") '.repeat(Math.max(1, Math.floor(Math.max(0, n - 38) / 30))) + ") == z"
  const buildR39ShortPlusReopenCmp = (n: number) =>
    'api_key = "sec_" + ("1234") ' + '+ ("benign_123" == y or "ok") '.repeat(Math.max(1, Math.floor(Math.max(0, n - 28) / 30)))
  const buildR39DeepPlusParenCmp = (n: number) => {
    const k = Math.max(1, Math.floor(Math.max(0, n - 38) / 10))
    return "api_key = " + '"a123" + ('.repeat(k) + '("benign_123" == y or "ok")' + ")".repeat(k)
  }

  const r39ScaleBuilders: Array<{ label: string; build: (n: number) => string }> = [
    { label: "plus_paren_cmp_or_chain", build: buildR39PlusParenCmpOrChain },
    { label: "short_plus_reopen_cmp", build: buildR39ShortPlusReopenCmp },
    { label: "deep_plus_paren_cmp", build: buildR39DeepPlusParenCmp },
  ]
  for (const { label, build } of r39ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 60_000)




test("Tier 5 R40 对抗硬化：or/and/非字符串前缀后 <8字符 + (...)/[...]/dict(...) 串联拼接、外层比较防误杀、[MASK]幂等及O(n)扩展", () => {
  const ws = createWorkspace("Tier5-R40对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. All 16 challenger_m5_3_r7_1 AST-valid secret bypasses + nested/multiline/dict variants
  const r40SecretVectors: Array<{
    label: string
    raw: string
    secret: string
    alsoNotContain?: string
    alsoKeep?: string
    checkAst?: boolean
  }> = [
    { label: "r40_01_paren_eq_or_short_plus_paren", raw: 'api_key = (x == y or "abcd" + ("efgh"))', secret: "abcd", alsoNotContain: "efgh", checkAst: true },
    { label: "r40_02_eq_or_short_plus_paren", raw: 'api_key = x == y or "abcd" + ("efgh")', secret: "abcd", alsoNotContain: "efgh", checkAst: true },
    { label: "r40_03_str_eq_or_short_plus_paren", raw: 'api_key = "benign_123" == y or "abcd" + ("efgh")', secret: "abcd", alsoNotContain: "efgh", alsoKeep: "benign_123", checkAst: true },
    { label: "r40_04_paren_str_eq_or_short_plus_paren", raw: 'api_key = ("benign_123" == y or "abcd" + ("efgh"))', secret: "abcd", alsoNotContain: "efgh", alsoKeep: "benign_123", checkAst: true },
    { label: "r40_05_paren_and_short_plus_paren", raw: 'api_key = (c and "1234" + ("5678"))', secret: "1234", alsoNotContain: "5678", checkAst: true },
    { label: "r40_06_paren_or_nested_plus_cmp_or", raw: 'api_key = (x == y or "abcd" + ("efgh" + ("benign_456" == z or "ok")))', secret: "abcd", alsoNotContain: "efgh", alsoKeep: "benign_456", checkAst: true },
    { label: "r40_07_prefix_var_plus_short_plus_paren", raw: 'api_key = prefix_var + "abcd" + ("efgh")', secret: "abcd", alsoNotContain: "efgh", checkAst: true },
    { label: "r40_08_tern_prefix_plus_short_plus_paren", raw: 'api_key = (a if c else b) + "1234" + ("5678")', secret: "1234", alsoNotContain: "5678", checkAst: true },
    { label: "r40_09_paren_or_paren_short_plus_str", raw: 'api_key = (x == y or ("abcd") + "efgh")', secret: "abcd", alsoNotContain: "efgh", checkAst: true },
    { label: "r40_10_prefix_var_plus_paren_short_plus_str", raw: 'api_key = prefix_var + ("abcd") + "efgh"', secret: "abcd", alsoNotContain: "efgh", checkAst: true },
    { label: "r40_11_paren_or_short_plus_list_sub", raw: 'api_key = (x == y or "1234" + ["5678"][0])', secret: "1234", alsoNotContain: "5678", checkAst: true },
    { label: "r40_12_paren_or_short_plus_dict_sub", raw: 'api_key = (x == y or "1234" + {"k": "5678"}["k"])', secret: "1234", alsoNotContain: "5678", checkAst: true },
    { label: "r40_13_paren_or_short_plus_tern", raw: 'api_key = (x == y or "1234" + ("5678" if c else "9012"))', secret: "1234", alsoNotContain: "5678", checkAst: true },
    { label: "r40_14_paren_or_short_plus_walrus", raw: 'api_key = (x == y or "1234" + (w := "5678"))', secret: "1234", alsoNotContain: "5678", checkAst: true },
    { label: "r40_15_prefix_var_7_plus_1_plus_1", raw: 'api_key = prefix_var + "1234567" + ("8" + "9")', secret: "1234567", alsoNotContain: '"8"', checkAst: true },
    { label: "r40_16_paren_or_7_plus_1_plus_1", raw: 'api_key = (x == y or "1234567" + ("8" + "9"))', secret: "1234567", alsoNotContain: '"8"', checkAst: true },
    // Nested & structural equivalents
    { label: "r40_n1_dict_ctor_or_short_plus_paren", raw: 'api_key = dict(a=(x == y or "abcd" + ("efgh")))["a"]', secret: "abcd", alsoNotContain: "efgh", checkAst: true },
    { label: "r40_n2_dict_lit_or_short_plus_paren", raw: 'api_key = {"k": (x == y or "abcd" + ("efgh"))}["k"]', secret: "abcd", alsoNotContain: "efgh", checkAst: true },
    { label: "r40_n3_list_comp_or_short_plus_paren", raw: 'api_key = [v for v in [(x == y or "abcd" + ("efgh"))]][0]', secret: "abcd", alsoNotContain: "efgh", checkAst: true },
    { label: "r40_n4_prefix_var_nested_cmp_or", raw: 'api_key = prefix_var + "abcd" + ("efgh" + ("benign_123" == y or "ok"))', secret: "abcd", alsoNotContain: "efgh", alsoKeep: "benign_123", checkAst: true },
    { label: "r40_n5_direct_short_plus_list_sub", raw: 'api_key = "1234" + ["5678"][0]', secret: "1234", alsoNotContain: "5678", checkAst: true },
    { label: "r40_n6_direct_short_plus_dict_sub", raw: 'api_key = "1234" + {"k": "5678"}["k"]', secret: "1234", alsoNotContain: "5678", checkAst: true },
    { label: "r40_n7_paren_or_multiline_plus_paren", raw: 'api_key = (x == y or "abcd"\n + ("efgh"))', secret: "abcd", alsoNotContain: "efgh", checkAst: true },
    { label: "r40_n8_x_plus_or_short_plus_paren", raw: 'api_key = "x" + (x == y or "abcd" + ("efgh"))', secret: "abcd", alsoNotContain: "efgh", checkAst: true },
    { label: "r40_n9_paren_or_short_plus_dict_ctor", raw: 'api_key = (x == y or "1234" + dict(k="5678")["k"])', secret: "1234", alsoNotContain: "5678", checkAst: true },
  ]

  const r40AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r40SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    expect(clean).not.toContain(vec.secret)
    if (vec.alsoNotContain) expect(clean).not.toContain(vec.alsoNotContain)
    if (vec.alsoKeep) expect(clean).toContain(vec.alsoKeep)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r40AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r40AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Critical benign preservation, outer comparison contrasts & [MASK] idempotency
  const r40BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "r40_b1_outer_eq_after_or_plus_paren", raw: 'api_key = ("benign_123" == y or "abcd" + ("efgh")) == z', checkAst: true },
    { label: "r40_b2_inner_eq_after_plus_inside_or", raw: 'api_key = (x == y or "benign_123" + ("abcd") == z)', checkAst: true },
    { label: "r40_b3_prefix_var_plus_benign_eq", raw: 'api_key = prefix_var + "benign_123" == y', checkAst: true },
    { label: "r40_b4_or_short_plus_list_cmp_ok", raw: 'api_key = (x == y or "1234" + ["benign_123" == z or "ok"][0])', checkAst: true },
    { label: "r40_b5_short_plus_list_outer_eq", raw: 'api_key = "1234" + ["5678"][0] == z', checkAst: true },
    { label: "r40_b6_mask_idemp_or_plus_paren_ok", raw: 'api_key = x == y or "[MASK]" + ("ok")', checkAst: true },
    { label: "r40_b7_mask_idemp_prefix_var_plus_paren_ok", raw: 'api_key = prefix_var + "[MASK]" + ("ok")', checkAst: true },
    { label: "r40_b8_mask_idemp_plus_list", raw: 'api_key = "[MASK]" + ["5678"][0]', checkAst: true },
  ]
  for (const b of r40BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r40AstItems.push({ label: b.label, code: b.raw })
  }

  // 3. End-to-end scaffoldMethodDraft -> saveMethodVersion -> selectMethodVersions -> materializeMethodVersion
  const idR40 = randomUUID()
  const r40FilesDir = path.join(w.deliveries, idR40, "files")
  mkdirSync(r40FilesDir, { recursive: true })
  const r40Code = [
    'prefix_var = "sk-"',
    "c = False",
    'a = "x"',
    'b = "y"',
    'x = "1"',
    'y = "ok"',
    'z = "ok"',
    'api_key = (x == y or "R40_S1_" + ("E2E_A"))',
    'secret_key = prefix_var + "R40_S2_" + ("E2E_B")',
    'access_token = (x == y or ("R40_S3_") + "E2E_C")',
    'api_key_list = (x == y or "R40_S4" + ["_E2E_D"][0])',
    'secret_key_dict = (x == y or "R40_S5" + {"k": "_E2E_E"}["k"])',
    'benign_outer = ("R40_KEEP_OUTER_123" == y or "R40_KEEP_A" + ("R40_KEEP_B")) == z',
    'benign_inner = (x == y or "R40_KEEP_INNER_123" + ("R40_KEEP_C") == z)',
    "",
  ].join("\n")
  const r40Result = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(r40FilesDir, "analysis.py"), r40Code)
  writeFileSync(path.join(r40FilesDir, "main_result.json"), r40Result)
  writeFileSync(path.join(w.deliveries, idR40 + ".json"), JSON.stringify({
    id: idR40,
    threadId: randomUUID(),
    title: "Tier5-R40对抗脱敏测试",
    summary: 'api_key = (x == y or "R40_SUM" + ("_1234"))',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(r40Code), sha256: sha(r40Code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(r40Result), sha256: sha(r40Result), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }))
  const r40Scaffold = scaffoldMethodDraft(w, { deliveryId: idR40 })
  expect(r40Scaffold.draft.description).not.toContain("R40_SUM")
  expect(r40Scaffold.draft.description).not.toContain("_1234")
  const savedR40 = saveMethodVersion(w, {
    draftPath: r40Scaffold.draftPath,
    expectedDraftSHA256: r40Scaffold.sha256,
    packageId: null,
    expectedRevision: 0,
    expectedContentHash: null,
  })
  const selectedR40 = selectMethodVersions(w, {
    expectedRevision: 0,
    packages: [{ packageId: savedR40.packageId, contentHash: savedR40.contentHash }],
  })
  const materializedR40 = materializeMethodVersion(w, {
    packageId: savedR40.packageId,
    contentHash: savedR40.contentHash,
    selectionRevision: selectedR40.revision,
  })
  expect(materializedR40.grantsExecution).toBe(false)
  const r40MatRefSrc = readFileSync(path.join(w.root, materializedR40.directory, "reference_analysis.py"), "utf8")
  for (const leak of ["R40_S1_", "E2E_A", "R40_S2_", "E2E_B", "R40_S3_", "E2E_C", "R40_S4", "_E2E_D", "R40_S5", "_E2E_E"]) {
    expect(r40MatRefSrc).not.toContain(leak)
  }
  for (const keep of ["R40_KEEP_OUTER_123", "R40_KEEP_A", "R40_KEEP_B", "R40_KEEP_INNER_123", "R40_KEEP_C"]) {
    expect(r40MatRefSrc).toContain(keep)
  }
  expect(hasSecretAssignment(r40MatRefSrc)).toBe(false)
  r40AstItems.push({ label: "r40_mat_refSrc", code: r40MatRefSrc })

  assertPythonAstAll(r40AstItems)

  // 4. Mandatory O(n) scaling benchmarks across new R40 shapes (25KB -> 100KB -> 400KB -> 1.6MB, <= 6x per 4x & < 6000ms)
  const buildR40OrShortPlusParenChain = (n: number) =>
    "api_key = x == y " + 'or "abcd" + ("efgh") '.repeat(Math.max(1, Math.floor(Math.max(0, n - 17) / 20)))
  const buildR40PrefixVarPlusShortParenChain = (n: number) =>
    "api_key = prefix_var " + '+ "abcd" + ("efgh") '.repeat(Math.max(1, Math.floor(Math.max(0, n - 21) / 19)))
  const buildR40DeepNestedOrPlusParen = (n: number) => {
    const k = Math.max(1, Math.floor(Math.max(0, n - 30) / 10))
    return "api_key = (x == y or " + '"abcd" + ('.repeat(k) + '"efgh"' + ")".repeat(k + 1)
  }

  const r40ScaleBuilders: Array<{ label: string; build: (n: number) => string }> = [
    { label: "r40_or_short_plus_paren_chain", build: buildR40OrShortPlusParenChain },
    { label: "r40_prefix_var_plus_short_paren_chain", build: buildR40PrefixVarPlusShortParenChain },
    { label: "r40_deep_nested_or_plus_paren", build: buildR40DeepNestedOrPlusParen },
  ]
  for (const { label, build } of r40ScaleBuilders) {
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 60_000)



test("Tier 5 R41 对抗硬化：统一组合式O(n) RHS表达式/优先级解析器（全量R8绕过、尾部漏脱敏、组合边界、AST校验与1.6MB最坏基准）", () => {
  const ws = createWorkspace("Tier5-R41对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  // 1. All 27 challenger_m5_3_r8_1 A1-A16 & B12-B22 + 3 Class 3 trailing leaks + 7 unique reviewer_m5_3_r8_2 + 6 compositional + 1 MASK short-short
  const r41SecretVectors: Array<{
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    expectedClean?: string
    checkAst?: boolean
  }> = [
    // Class 1 (A1-A16)
    { label: "A1_list_sub_plus_str", raw: 'api_key = ["1234"][0] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "A2_dict_sub_plus_str", raw: 'api_key = {"k": "1234"}["k"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "A3_dict_ctor_sub_plus_str", raw: 'api_key = dict(k="1234")["k"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "A4_or_list_sub_plus_str", raw: 'api_key = (x == y or ["1234"][0] + "5678")', notContain: ["1234", "5678"], checkAst: true },
    { label: "A5_or_dict_sub_plus_str", raw: 'api_key = (x == y or {"k": "1234"}["k"] + "5678")', notContain: ["1234", "5678"], checkAst: true },
    { label: "A6_or_dict_ctor_plus_str", raw: 'api_key = (x == y or dict(k="1234")["k"] + "5678")', notContain: ["1234", "5678"], checkAst: true },
    { label: "A7_pfx_plus_list_sub_plus_str", raw: 'api_key = prefix_var + ["1234"][0] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "A8_pfx_plus_dict_sub_plus_str", raw: 'api_key = prefix_var + {"k": "1234"}["k"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "A9_pfx_plus_dict_ctor_plus_str", raw: 'api_key = prefix_var + dict(k="1234")["k"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "A10_paren_slice_plus_str", raw: 'api_key = ("1234")[0:] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "A11_or_paren_slice_plus_str", raw: 'api_key = (x == y or ("1234")[0:] + "5678")', notContain: ["1234", "5678"], checkAst: true },
    { label: "A12_paren_concat_slice_plus_str", raw: 'api_key = ("1234" + "5")[0:] + "678"', notContain: ["1234", '"5"', "678"], checkAst: true },
    { label: "A13_dict_sub_slice_plus_paren", raw: 'api_key = {"k": "1234"}["k"][0:] + ("5678")', notContain: ["1234", "5678"], checkAst: true },
    { label: "A14_list_sub_plus_list_sub", raw: 'api_key = ["1234"][0] + ["5678"][0]', notContain: ["1234", "5678"], checkAst: true },
    { label: "A15_dict_sub_plus_dict_sub", raw: 'api_key = {"k": "1234"}["k"] + {"m": "5678"}["m"]', notContain: ["1234", "5678"], checkAst: true },
    { label: "A16_dict_ctor_plus_dict_ctor", raw: 'api_key = dict(k="1234")["k"] + dict(m="5678")["m"]', notContain: ["1234", "5678"], checkAst: true },
    // Class 2 (B12-B22)
    { label: "B12_paren_eq_or_plus_str", raw: 'api_key = (x == y or "abcd") + "efgh"', notContain: ["abcd", "efgh"], checkAst: true },
    { label: "B13_paren_benign_eq_or_plus_paren", raw: 'api_key = ("benign_123" == y or "abcd") + ("efgh")', notContain: ["abcd", "efgh"], alsoKeep: ["benign_123"], checkAst: true },
    { label: "B14_paren_and_or_plus_str", raw: 'api_key = (c and "abcd" or "1234") + "efgh"', notContain: ["abcd", "1234", "efgh"], checkAst: true },
    { label: "B15_paren_or_plus_str", raw: 'api_key = (x or "abcd") + "efgh"', notContain: ["abcd", "efgh"], checkAst: true },
    { label: "B16_paren_eq_or_plus_paren", raw: 'api_key = (x == y or "abcd") + ("efgh")', notContain: ["abcd", "efgh"], checkAst: true },
    { label: "B17_paren_eq_or_plus_list", raw: 'api_key = (x == y or "abcd") + ["efgh"][0]', notContain: ["abcd", "efgh"], checkAst: true },
    { label: "B18_paren_eq_or_plus_dict", raw: 'api_key = (x == y or "abcd") + {"k": "efgh"}["k"]', notContain: ["abcd", "efgh"], checkAst: true },
    { label: "B19_paren_eq_or_plus_dict_ctor", raw: 'api_key = (x == y or "abcd") + dict(k="efgh")["k"]', notContain: ["abcd", "efgh"], checkAst: true },
    { label: "B20_paren_and_plus_str", raw: 'api_key = (c and "abcd") + "efgh"', notContain: ["abcd", "efgh"], checkAst: true },
    { label: "B21_nested_or_plus_str", raw: 'api_key = (z == w or (x == y or "abcd") + "efgh")', notContain: ["abcd", "efgh"], checkAst: true },
    { label: "B22_pfx_plus_paren_eq_or_plus_str", raw: 'api_key = prefix_var + (x == y or "abcd") + "efgh"', notContain: ["abcd", "efgh"], checkAst: true },
    // Class 3 (3 trailing-paren / post-8 leaks)
    { label: "C_D52_pfx_interleaved_paren", raw: 'api_key = pfx + "1234" + ("5678") + "1234" + ("5678") + "1234" + ("5678")', notContain: ["1234", "5678"], checkAst: true },
    { label: "C_trail7_paren", raw: 'api_key = "12345678" + ("9012345")', notContain: ["12345678", "9012345"], checkAst: true },
    { label: "C_list_trail4", raw: 'api_key = ["12345678"][0] + "9012"', notContain: ["12345678", "9012"], checkAst: true },
    // reviewer_m5_3_r8_2 Findings 2-4
    { label: "R_F2_8_multi_list_sub", raw: 'api_key = "12" + ["34"][0] + ["5678"][0]', notContain: ["12", "34", "5678"], checkAst: true },
    { label: "R_F2_9_multi_dict_sub", raw: 'api_key = "12" + {"a": "34"}["a"] + {"b": "5678"}["b"]', notContain: ['"12"', "34", "5678"], checkAst: true },
    { label: "R_F2_10_multi_dict_ctor_sub", raw: 'api_key = "12" + dict(a="34")["a"] + dict(b="5678")["b"]', notContain: ['"12"', "34", "5678"], checkAst: true },
    { label: "R_F2_11_or_multi_list_sub", raw: 'api_key = (x == y or "12" + ["34"][0] + ["5678"][0])', notContain: ['"12"', "34", "5678"], checkAst: true },
    { label: "R_F3_12_cmp_cancel_plus_group", raw: 'api_key = "1234" + ["5678"][0] + ("9012" == z or "ok")', notContain: ["1234", "5678"], alsoKeep: ["9012"], checkAst: true },
    { label: "R_F4_13_tuple_sub", raw: 'api_key = "12" + ("34",)[0] + "5678"', notContain: ['"12"', "34", "5678"], checkAst: true },
    { label: "R_F4_14_or_tuple_sub", raw: 'api_key = (x == y or "12" + ("34",)[0] + "5678")', notContain: ['"12"', "34", "5678"], checkAst: true },
    // Newly probed compositional vectors
    { label: "E_tern_plus", raw: 'api_key = ("1234" if c else "ok") + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "E_benign_ge8", raw: 'api_key = ("benign_12" == y or "1234") + "5678"', notContain: ["1234", "5678"], alsoKeep: ["benign_12"], checkAst: true },
    { label: "E_nested_dict_idx", raw: 'api_key = dict(a=["12"][0] + ("34"))["a"] + "5678"', notContain: ['"12"', "34", "5678"], checkAst: true },
    { label: "E_list_plus_tern", raw: 'api_key = ["1234"][0] + ("5678" if c else "9012")', notContain: ["1234", "5678", "9012"], checkAst: true },
    { label: "E_slice_plus", raw: 'api_key = ("12" + "34")[0:] + "5678"', notContain: ['"12"', "34", "5678"], checkAst: true },
    { label: "E_tern_both_nested_ge8", raw: 'api_key = ("1234" if c else ["5678"][0]) + ("9012" if c2 else {"k": "3456"}["k"])', notContain: ["1234", "5678", "9012", "3456"], checkAst: true },
    // [MASK] + <8 + <8 -> merges to [MASK]
    { label: "E_mask_short_short", raw: 'api_key = "[MASK]" + "1234" + "5678"', notContain: ["1234", "5678"], expectedClean: 'api_key = "[MASK]"', checkAst: true },
  ]

  const r41AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r41SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    if (vec.expectedClean !== undefined) expect(clean).toBe(vec.expectedClean)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r41AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r41AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // 2. Benign outer comparisons, < 8 contrasts & [MASK] idempotency
  const r41BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "E_benign_lt8", raw: 'api_key = ("benign_12" == y or "ok") + "1234"', checkAst: true },
    { label: "E_tern_both_nested_lt8", raw: 'api_key = ("1234" if c else ["56"][0]) + ("78" if c2 else {"k": "90"}["k"])', checkAst: true },
    { label: "E_outer_cmp_list", raw: 'api_key = (["1234"][0] + "5678") == z', checkAst: true },
    { label: "E_outer_cmp_or", raw: 'api_key = (x == y or ("abcd") + "efgh") == z', checkAst: true },
    { label: "E_outer_cmp_2", raw: 'api_key = "12" + ["34"][0] + ["5678"][0] == z', checkAst: true },
    { label: "E_outer_cmp_tern", raw: 'api_key = (("1234" if c else "ok") + "5678") == z', checkAst: true },
    { label: "E_mask_list", raw: 'api_key = "[MASK]" + ["5678"][0]', checkAst: true },
  ]
  for (const b of r41BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r41AstItems.push({ label: b.label, code: b.raw })
  }

  // 3. E2E scaffoldMethodDraft -> saveMethodVersion -> selectMethodVersions -> materializeMethodVersion
  const idR41 = randomUUID()
  const r41FilesDir = path.join(w.deliveries, idR41, "files")
  mkdirSync(r41FilesDir, { recursive: true })
  const r41Code = [
    'pfx = "p"',
    'prefix_var = "v"',
    "c = False",
    "c2 = False",
    'x = "1"',
    'y = "ok"',
    'z = "ok"',
    'api_key = ["R41_A1_12"][0] + "R41_A1_34"',
    'secret_key = (x == y or "R41_B12_") + "E2E_SEC"',
    'access_token = ("R41_TERN_A" if c else ["R41_TERN_B"][0]) + ("R41_TERN_C" if c2 else {"k": "R41_TERN_D"}["k"])',
    'api_key_trail = "12345678" + ("9012345")',
    'api_key_multi = "12" + ["34"][0] + ["5678"][0]',
    'api_key_tup = "12" + ("34",)[0] + "5678"',
    'benign_lt8 = ("R41_KEEP_CMP_12" == y or "ok") + "1234"',
    'benign_outer_cmp = (["R41_KEEP_LIST_12"][0] + "R41_KEEP_STR_34") == z',
    "",
  ].join("\n")
  const r41Result = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 2.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 10,
  })
  writeFileSync(path.join(r41FilesDir, "analysis.py"), r41Code)
  writeFileSync(path.join(r41FilesDir, "main_result.json"), r41Result)
  writeFileSync(path.join(w.deliveries, idR41 + ".json"), JSON.stringify({
    id: idR41,
    threadId: randomUUID(),
    title: "Tier5-R41统一组合式解析器测试",
    summary: 'api_key = (x == y or "R41_SUM_A") + ["R41_SUM_B"][0]',
    createdAt: 1000,
    files: [
      { path: "analysis.py", size: Buffer.byteLength(r41Code), sha256: sha(r41Code), role: "code" },
      { path: "main_result.json", size: Buffer.byteLength(r41Result), sha256: sha(r41Result), role: "result" },
    ],
    verification: "unverified",
    entrypoint: "analysis.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: { estimation: true, decisions: [], mainResult: "main_result.json", checks: [] },
    inputs: [],
    environment: { python: "3.12.13" },
  }))
  const r41Scaffold = scaffoldMethodDraft(w, { deliveryId: idR41 })
  expect(r41Scaffold.draft.description).not.toContain("R41_SUM_A")
  expect(r41Scaffold.draft.description).not.toContain("R41_SUM_B")
  const savedR41 = saveMethodVersion(w, {
    draftPath: r41Scaffold.draftPath,
    expectedDraftSHA256: r41Scaffold.sha256,
    packageId: null,
    expectedRevision: 0,
    expectedContentHash: null,
  })
  const selectedR41 = selectMethodVersions(w, {
    expectedRevision: 0,
    packages: [{ packageId: savedR41.packageId, contentHash: savedR41.contentHash }],
  })
  const materializedR41 = materializeMethodVersion(w, {
    packageId: savedR41.packageId,
    contentHash: savedR41.contentHash,
    selectionRevision: selectedR41.revision,
  })
  expect(materializedR41.grantsExecution).toBe(false)
  const r41MatRefSrc = readFileSync(path.join(w.root, materializedR41.directory, "reference_analysis.py"), "utf8")
  for (const leak of [
    "R41_A1_12",
    "R41_A1_34",
    "R41_B12_",
    "E2E_SEC",
    "R41_TERN_A",
    "R41_TERN_B",
    "R41_TERN_C",
    "R41_TERN_D",
    "9012345",
    '"5678"',
  ]) {
    expect(r41MatRefSrc).not.toContain(leak)
  }
  for (const keep of ["R41_KEEP_CMP_12", "R41_KEEP_LIST_12", "R41_KEEP_STR_34"]) {
    expect(r41MatRefSrc).toContain(keep)
  }
  expect(hasSecretAssignment(r41MatRefSrc)).toBe(false)
  r41AstItems.push({ label: "r41_mat_refSrc", code: r41MatRefSrc })

  assertPythonAstAll(r41AstItems)

  // 4. All 10 worst-case O(n) benchmarks (25KB -> 100KB -> 400KB -> 1.6MB, <= 6x per 4x & < 6000ms)
  const r41ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectMasked?: string }> = [
    {
      label: "r41_deep_nested_parens_1_6mb",
      build: (n: number) => {
        const k = Math.max(1, Math.floor(Math.max(0, n - 16) / 2))
        return "api_key = " + "(".repeat(k) + '"1234"' + ")".repeat(k)
      },
    },
    {
      label: "r41_deep_nested_dict_ctor_1_6mb",
      build: (n: number) => {
        const k = Math.max(1, Math.floor(Math.max(0, n - 14) / 13))
        return "api_key = " + "dict(a=".repeat(k) + '"ok"' + ')["a"]'.repeat(k)
      },
    },
    {
      label: "r41_chained_plus_list_sub_1_6mb",
      build: (n: number) => 'api_key = ["12"][0] ' + '+ ["34"][0] '.repeat(Math.max(1, Math.floor(Math.max(0, n - 20) / 12))),
      expectMasked: "34",
    },
    {
      label: "r41_chained_or_cmp_plus_paren_1_6mb",
      build: (n: number) => 'api_key = ' + '(x == y or "abcd") + '.repeat(Math.max(1, Math.floor(Math.max(0, n - 17) / 21))) + '"efgh"',
      expectMasked: "abcd",
    },
    {
      label: "r41_chained_or_branches_50k",
      build: (n: number) => 'api_key = ' + '"ok" or '.repeat(Math.max(1, Math.floor(Math.max(0, n - 14) / 8))) + '"ok"',
    },
    {
      label: "r41_repeated_outer_cmp_eq_z_1_6mb",
      build: (n: number) => 'api_key = (' + '(["1234"][0] + "5678") == z or '.repeat(Math.max(1, Math.floor(Math.max(0, n - 17) / 31))) + "False)",
    },
    {
      label: "r41_unclosed_parens_plus_chain_1_6mb",
      build: (n: number) => "api_key = " + '(["12"][0] + ["34"][0] + '.repeat(Math.max(1, Math.floor(Math.max(0, n - 10) / 24))),
    },
    {
      label: "r41_unclosed_nested_secret_keys_1_6mb",
      build: (n: number) => "api_key = (\n" + '  "api_key": ["12"][0] + "34",\n'.repeat(Math.max(1, Math.floor(Math.max(0, n - 12) / 30))),
    },
    {
      label: "r41_mask_heavy_plus_chain_1_6mb",
      build: (n: number) => "api_key = " + '"[MASK]" + ["[MASK]"][0] + '.repeat(Math.max(1, Math.floor(Math.max(0, n - 18) / 24))) + '"[MASK]"',
    },
    {
      label: "r41_deep_nested_ternary_else_1_6mb",
      build: (n: number) => {
        const k = Math.max(1, Math.floor(Math.max(0, n - 13) / 16))
        return "api_key = " + '("a" if c else '.repeat(k) + '"b"' + ")".repeat(k)
      },
    },
  ]

  for (const { label, build, expectMasked } of r41ScaleBuilders) {
    if (expectMasked) {
      const sample = sanitizeDraftText(build(25_000))
      expect(sample).not.toContain(expectMasked)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 60_000)



test("Tier 5 R42 对抗硬化：混合长度拼接/复合or-and与condSafe/abortedGroups/afterDictUnpack/selfHitNode/.attr/str()/一元+折叠与1.6MB扩展", () => {
  const ws = createWorkspace("Tier5-R42对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type SecretVec = {
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    expectedClean?: string
    checkAst?: boolean
  }

  const r42SecretVectors: SecretVec[] = [
    // Explorer 1: Gap 1 mixed <8 / >=8 cases (11)
    { label: "G1_1_str_plus_tern", raw: 'api_key = "1234" + ("5678" if c else "90123456")', notContain: ["1234", "5678", "90123456"], checkAst: true },
    { label: "G1_2_tern_plus_str", raw: 'api_key = ("5678" if c else "90123456") + "1234"', notContain: ["5678", "90123456", "1234"], checkAst: true },
    { label: "G1_3_str_plus_or", raw: 'api_key = "1234" + ("5678" or "90123456")', notContain: ["1234", "5678", "90123456"], checkAst: true },
    { label: "G1_4_str_plus_list", raw: 'api_key = "1234" + ["5678", "90123456"][i]', notContain: ["1234", "5678", "90123456"], checkAst: true },
    { label: "G1_5_str_plus_dict", raw: 'api_key = "1234" + {"a": "5678", "b": "90123456"}[k]', notContain: ["1234", "5678", "90123456"], checkAst: true },
    { label: "G1_6_str_plus_dict_ctor", raw: 'api_key = "1234" + dict(a="5678", b="90123456")[k]', notContain: ["1234", "5678", "90123456"], checkAst: true },
    { label: "G1_7_list_plus_str", raw: 'api_key = ["5678", "90123456"][i] + "1234"', notContain: ["5678", "90123456", "1234"], checkAst: true },
    { label: "G1_8_dict_plus_str", raw: 'api_key = {"a": "5678", "b": "90123456"}[k] + "1234"', notContain: ["5678", "90123456", "1234"], checkAst: true },
    { label: "G1_9_tern_chain_3", raw: 'api_key = ("12" if c1 else "12345678") + ("34" if c2 else "90123456") + ("5678" if c3 else "abcdef12")', notContain: ['"12"', "12345678", '"34"', "90123456", "5678", "abcdef12"], checkAst: true },
    { label: "G1_10_str_tern_tern", raw: 'api_key = "12" + ("34" if c1 else "56") + ("7890" if c2 else "abcdef12")', notContain: ['"12"', '"34"', '"56"', "7890", "abcdef12"], checkAst: true },
    { label: "G1_11_str_plus_tern_plus_str", raw: 'api_key = ("1234" + ("5678" if c else "90123456")) + "90"', notContain: ["1234", "5678", "90123456", '"90"'], checkAst: true },

    // Explorer 1: Gap 3 / Finding 3 compound or/and/if-else + '+' cases (9)
    { label: "G3_1_or_or_plus", raw: 'api_key = (x == y or "1234" or "5678") + "9012"', notContain: ["1234", "5678", "9012"], checkAst: true },
    { label: "G3_2_and_or_cmp_plus", raw: 'api_key = (c and "1234" or (x == y or "5678")) + "9012"', notContain: ["1234", "5678", "9012"], checkAst: true },
    { label: "G3_3_tern_cmp_or_plus", raw: 'api_key = ("1234" if c else (x == y or "5678")) + "9012"', notContain: ["1234", "5678", "9012"], checkAst: true },
    { label: "G3_4_plus_cmp_or_plus", raw: 'api_key = "1234" + ("5678" == y or "9012") + "abcd"', notContain: ["1234", "9012", "abcd"], alsoKeep: ["5678"], checkAst: true },
    { label: "G3_5_nested_or_or_plus", raw: 'api_key = (x == y or (z == w or "1234") or "5678") + "9012"', notContain: ["1234", "5678", "9012"], checkAst: true },
    { label: "G3_6_benign_or_or_plus", raw: 'api_key = ("benign_12" == y or "1234" or "5678") + "9012"', notContain: ["1234", "5678", "9012"], alsoKeep: ["benign_12"], checkAst: true },
    { label: "G3_7_tern_ge8_else_cmp_plus", raw: 'api_key = ("12345678" if c else (x == y or "5678")) + "9012"', notContain: ["12345678", "5678", "9012"], checkAst: true },
    { label: "G3_8_tern_plus_cmp_or", raw: 'api_key = ("12345678" if c else "1234") + ("5678" == y or "9012")', notContain: ["12345678", "1234", "9012"], alsoKeep: ["5678"], checkAst: true },
    { label: "G3_9_plus_cmp_or_plus_secret", raw: 'api_key = "1234" + ("5678" == y or "9012") + "secret_suf_123"', notContain: ["1234", "9012", "secret_suf_123"], alsoKeep: ["5678"], checkAst: true },

    // Explorer 2: unclosedMemo.parsedGroups cache-poisoning L1-L4 & C1-C6 (10)
    { label: "L1_lam_dict_default", raw: 'api_key = lambda x={"secret_key": ["1234"][0] + "5678"}: x', notContain: ["1234", "5678"], checkAst: true },
    { label: "L2_lam_list_default", raw: 'api_key = lambda x=[{"secret_key": ("1234" + "5678")}]: x', notContain: ["1234", "5678"], checkAst: true },
    { label: "L3_lam_multi_default_dict_ctor", raw: 'api_key = lambda a=(1, 2), b=dict(secret_key=("1234" + "5678")): (a, b)', notContain: ["1234", "5678"], checkAst: true },
    { label: "L4_lam_nested_lam_default", raw: 'api_key = lambda x=(lambda y={"secret_key": ("1234" + "5678")}: y): x', notContain: ["1234", "5678"], checkAst: true },
    { label: "C1_aborted_eq_walrus", raw: 'api_key = (other = 1, secret_key := ("1234" + "5678"))', notContain: ["1234", "5678"], checkAst: false },
    { label: "C2_aborted_group_nested_walrus", raw: 'api_key = (other = 1, (secret_key := ["1234"][0] + "5678"))', notContain: ["1234", "5678"], checkAst: false },
    { label: "C3_lam_walrus", raw: 'api_key = (lambda x=(secret_key := ("1234" + "5678")): x)', notContain: ["1234", "5678"], checkAst: true },
    { label: "C4_lam_walrus_list", raw: 'api_key = (lambda x=(secret_key := ["1234"][0] + "5678"): x)', notContain: ["1234", "5678"], checkAst: true },
    { label: "C5_comp_target_walrus", raw: 'api_key = [x for (secret_key := ("1234" + "5678")) in [1]]', notContain: ["1234", "5678"], checkAst: false },
    { label: "C6_aborted_lam_default_walrus", raw: 'api_key = (lambda x=(other = 1, secret_key := ("1234" + "5678")): x)', notContain: ["1234", "5678"], checkAst: false },

    // Explorer 2: afterDictUnpack **expr after k: v (8)
    { label: "D1_dict_unpack", raw: 'api_key = {"a": "1", **{"b": "23456789"}}', notContain: ["23456789"], checkAst: true },
    { label: "D2_dict_unpack_sub", raw: 'api_key = {"a": "1", **{"b": "23456789"}}["b"]', notContain: ["23456789"], checkAst: true },
    { label: "D3_dict_unpack_ctor", raw: 'api_key = {"a": "1", **dict(b="23456789")}', notContain: ["23456789"], checkAst: true },
    { label: "D4_dict_unpack_tern", raw: 'api_key = {"a": "1", **(x if c else {"b": "23456789"})}', notContain: ["23456789"], checkAst: true },
    { label: "D5_dict_unpack_plus", raw: 'api_key = {"a": "1234", **{"b": "5678"}}["b"] + "9012"', notContain: ["1234", "5678", "9012"], checkAst: true },
    { label: "D6_dict_unpack_nested", raw: 'api_key = {"a": "1", **{"b": "2", **{"c": "34567890"}}}', notContain: ["34567890"], checkAst: true },
    { label: "D7_dict_unpack_middle", raw: 'api_key = {"a": "1", **{"b": "23456789"}, "c": "3"}', notContain: ["23456789"], checkAst: true },
    { label: "D8_dict_unpack_unclosed", raw: 'api_key = {"a": "1", **{"b": "23456789"}', notContain: ["23456789"], checkAst: false },

    // Explorer 2: selfHitNode ternary_cond, compPhase === "filter", non-plain dict key ':' (11)
    { label: "S1_comp_filter_walrus", raw: 'api_key = [x for x in ["ok"] if (w := "1234" + "5678")]', notContain: ["1234", "5678"], checkAst: true },
    { label: "S2_comp_filter_str", raw: 'api_key = [x for x in ["ok"] if ("1234" + "5678")]', notContain: ["1234", "5678"], checkAst: true },
    { label: "S3_comp_filter_chained_if", raw: 'api_key = [x for x in ["ok"] if ("1234" + "5678") if c2]', notContain: ["1234", "5678"], checkAst: true },
    { label: "S4_comp_filter_if_for", raw: 'api_key = [x for x in ["ok"] if ("1234" + "5678") for y in ["ok"]]', notContain: ["1234", "5678"], checkAst: true },
    { label: "S5_tern_cond_walrus", raw: 'api_key = ("ok" if (w := "1234" + "5678") else "no")', notContain: ["1234", "5678"], checkAst: true },
    { label: "S6_tern_cond_walrus_plus", raw: 'api_key = ("1234" if (w := "abcd" + "efgh") else "ok") + "5678"', notContain: ["1234", "abcd", "efgh", "5678"], checkAst: true },
    { label: "S7_dict_key_paren_plus", raw: 'api_key = {("1234" + "5678"): "ok"}', notContain: ["1234", "5678"], checkAst: true },
    { label: "S8_dict_key_plus", raw: 'api_key = {"1234" + "5678": "ok"}', notContain: ["1234", "5678"], checkAst: true },
    { label: "S9_dict_key_walrus", raw: 'api_key = {(w := "1234" + "5678"): "ok"}', notContain: ["1234", "5678"], checkAst: true },
    { label: "S10_dict_comp_key_plus", raw: 'api_key = {("1234" + "5678"): v for v in ["ok"]}', notContain: ["1234", "5678"], checkAst: true },
    { label: "S11_dict_comp_key_and_filter", raw: 'api_key = {("1234" + "5678"): v for v in ["ok"] if (w := "abcd" + "efgh")}', notContain: ["1234", "5678", "abcd", "efgh"], checkAst: true },

    // Explorer 3: .attr string methods (7)
    { label: "M1_dot_strip_ge8", raw: 'api_key = "secret_12345".strip()', notContain: ["secret_12345"], checkAst: true },
    { label: "M2_dot_strip_exact8", raw: 'api_key = "12345678".strip()', notContain: ["12345678"], checkAst: true },
    { label: "M3_paren_plus_dot_lower", raw: 'api_key = ("1234" + "5678").lower()', notContain: ["1234", "5678"], checkAst: true },
    { label: "M4_paren_plus_dot_strip", raw: 'api_key = ("1234" + "5678").strip()', notContain: ["1234", "5678"], checkAst: true },
    { label: "M5_dot_encode", raw: 'api_key = "secret_12345".encode()', notContain: ["secret_12345"], checkAst: true },
    { label: "M6_dot_strip_plus", raw: 'api_key = "1234".strip() + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "M7_dot_split_sub", raw: 'api_key = "secret_12345".split(",")[0]', notContain: ["secret_12345"], checkAst: true },

    // Explorer 3: str(...) (3)
    { label: "STR1_str_ge8", raw: 'api_key = str("12345678")', notContain: ["12345678"], checkAst: true },
    { label: "STR2_str_plus", raw: 'api_key = str("1234") + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "STR3_str_bytes_encoding", raw: 'api_key = str(b"secret_12345", "utf-8")', notContain: ["secret_12345"], alsoKeep: ['"utf-8"'], checkAst: true },

    // Explorer 3: unary + / constant-fold * / >=8 * n (3)
    { label: "MUL1_unary_plus", raw: 'api_key = "1234" * +2', notContain: ["1234"], checkAst: true },
    { label: "MUL2_const_fold", raw: 'api_key = "1234" * (1 + 1)', notContain: ["1234"], checkAst: true },
    { label: "MUL3_var_ge8", raw: 'api_key = "12345678" * n', notContain: ["12345678"], checkAst: true },

    // Explorer 3: f"{'[MASK]'}" + "12"
    { label: "F1_mask_plus_short", raw: 'api_key = f"{\'[MASK]\'}" + "12"', notContain: ['"12"'], expectedClean: 'api_key = f"[MASK]"', checkAst: true },
  ]

  const r42AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r42SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    if (vec.expectedClean !== undefined) expect(clean).toBe(vec.expectedClean)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r42AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r42AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  const r42BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Explorer 1: benign / outer-cmp / <8 / [MASK] contrasts (7+)
    { label: "B1_tern_chain_lt8", raw: 'api_key = ("12" if c1 else "34") + ("56" if c2 else "7")', checkAst: true },
    { label: "B2_benign_or_or_lt8", raw: 'api_key = ("benign_12" == y or "ok" or "no") + "1234"', checkAst: true },
    { label: "B3_and_or_cmp_lt8", raw: 'api_key = (c and "12" or ("benign_12" == y or "34")) + "56"', checkAst: true },
    { label: "B4_tern_cmp_lt8", raw: 'api_key = ("12" if c else ("benign_12" == y or "34")) + "56"', checkAst: true },
    { label: "B5_outer_cmp_plus_or", raw: 'api_key = ("1234" + ("5678" == y or "9012") + "abcd") == z', checkAst: true },
    { label: "B6_outer_cmp_plus_tern", raw: 'api_key = ("1234" + ("5678" if c else "90123456")) == z', checkAst: true },
    { label: "B7_mask_tern_idemp", raw: 'api_key = "[MASK]" + ("5678" if c else "[MASK]")', checkAst: true },
    { label: "B7b_mask_or_idemp", raw: 'api_key = ("benign_12" == y or "[MASK]" or "[MASK]") + "[MASK]"', checkAst: true },

    // Explorer 2: dangling dict keys / plain dict keys / comparisons (10)
    { label: "B8_dict_plain_key", raw: 'api_key = {"a": "1", "dangling_key_12345678": "ok"}', checkAst: true },
    { label: "B9_dict_unclosed_dangling_key", raw: 'api_key = {"a": "1", "dangling_key_12345678"', checkAst: false },
    { label: "B10_dict_unpack_then_dangling_key", raw: 'api_key = {"a": "1", **{"b": "2"}, "dangling_key_12345678"', checkAst: false },
    { label: "B11_comp_filter_cmp", raw: 'api_key = [x for x in items if x == "12345678"]', checkAst: true },
    { label: "B12_tern_cond_walrus_cmp", raw: 'api_key = ("ok" if (w := a == "12345678") else "no")', checkAst: true },
    { label: "B13_tern_cond_walrus_cmp_lt8", raw: 'api_key = ("1234" if (w := a == "12345678") else "ok")', checkAst: true },
    { label: "B14_dict_benign_plain_key", raw: 'api_key = {"benign_key_12345678": "ok"}', checkAst: true },
    { label: "B15_dict_comp_benign_plain_key", raw: 'api_key = {"benign_key_12345678": v for v in ["ok"]}', checkAst: true },
    { label: "B16_dict_secret_key_short_val", raw: 'api_key = {"secret_key": "short"}', checkAst: true },
    { label: "B17_outer_cmp_tern_cond_walrus", raw: 'api_key = ("ok" if (w := "1234" + "5678") else "no") == z', checkAst: true },

    // Explorer 3: str(...) / mul / predicate / format / join / f"{'[MASK]'}" contrasts
    { label: "B18_str_errors_arg", raw: 'api_key = str(raw, "utf-8", "surrogateescape")', checkAst: true },
    { label: "B19_str_var", raw: 'api_key = str(x)', checkAst: true },
    { label: "B20_str_int", raw: 'api_key = str(12345678)', checkAst: true },
    { label: "B21_mul_zero", raw: 'api_key = "1234" * 0', checkAst: true },
    { label: "B22_mul_neg1", raw: 'api_key = "1234" * -1', checkAst: true },
    { label: "B23_mul_var_lt8", raw: 'api_key = "1234" * n', checkAst: true },
    { label: "B24_mul_var_outer_cmp", raw: 'api_key = ("12345678" * n) == z', checkAst: true },
    { label: "B25_dot_startswith", raw: 'api_key = "secret_12345".startswith("sec")', checkAst: true },
    { label: "B26_dot_isdigit", raw: 'api_key = "12345678".isdigit()', checkAst: true },
    { label: "B27_dot_zfill_zero", raw: 'api_key = "0".zfill(8)', checkAst: true },
    { label: "B28_dot_format", raw: 'api_key = "{}{}".format("1234", "5678")', checkAst: true },
    { label: "B29_dot_join", raw: 'api_key = "".join(["1234", "5678"])', checkAst: true },
    { label: "B30_fstr_mask_only", raw: 'api_key = f"{\'[MASK]\'}"', checkAst: true },
  ]

  for (const b of r42BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r42AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r42AstItems)

  // 1.6MB O(n) scaling benchmarks across Explorers 1, 2, 3
  const r42ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    // Explorer 1 (2)
    {
      label: "new_mixed_tern_plus_chain_1_6mb",
      build: (n: number) => 'api_key = ' + '("12" if c else "12345678") + '.repeat(Math.max(1, Math.floor(Math.max(0, n - 17) / 28))) + '"5678"',
      expectHas: true,
      expectNotContain: "5678",
    },
    {
      label: "new_compound_or_cmp_plus_chain_1_6mb",
      build: (n: number) => 'api_key = ' + '(x == y or "12" or "34") + '.repeat(Math.max(1, Math.floor(Math.max(0, n - 17) / 27))) + '"5678"',
      expectHas: true,
      expectNotContain: "5678",
    },
    // Explorer 2 (4)
    {
      label: "r42_aborted_nested_secret_parens_1_6mb",
      build: (n: number) => "api_key = (other = 1, " + "secret_key = (".repeat(Math.max(1, Math.floor(Math.max(0, n - 21) / 14))),
    },
    {
      label: "r42_lambda_param_unclosed_groups_1_6mb",
      build: (n: number) => "api_key = lambda x=(" + "secret_key = (".repeat(Math.max(1, Math.floor(Math.max(0, n - 24) / 14))) + "): 1",
    },
    {
      label: "r42_dict_unpack_chain_1_6mb",
      build: (n: number) => 'api_key = {"a": "1"' + ', **{"b": "2"}'.repeat(Math.max(1, Math.floor(Math.max(0, n - 20) / 14))) + "}",
    },
    {
      label: "r42_comp_filter_chain_1_6mb",
      build: (n: number) => 'api_key = [x for x in ["ok"] ' + 'if ("12" == y) '.repeat(Math.max(1, Math.floor(Math.max(0, n - 28) / 15))) + "]",
    },
    // Explorer 3 (4 depth-2/3 multi-layer escaped)
    {
      label: "r42_depth3_escaped_fstr_list_ge8_1_6mb",
      build: (n: number) => {
        const k = Math.max(1, Math.floor(Math.max(0, n - 96) / 28))
        return `s0 = """\ns1 = '''\n${'p = f"ok_{v}"\n'.repeat(k)}s2 = f"api_key = ['12345678'][0]"\n'''\n"""`
      },
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r42_depth2_escaped_fstr_assign_1_6mb",
      build: (n: number) => {
        const k = Math.max(1, Math.floor(Math.max(0, n - 64) / 28))
        return `s0 = """\n${'p = f"ok_{v}"\n'.repeat(k)}s1 = f'api_key = "12345678"'\n"""`
      },
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r42_depth3_escaped_4layer_decode_1_6mb",
      build: (n: number) => {
        const k = Math.max(1, Math.floor(Math.max(0, n - 90) / 20))
        return `s0 = """\ns1 = '''\n${'x = "ok"\n'.repeat(k)}s2 = "api_key = '12345678'"\n'''\n"""`
      },
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r42_depth2_unclosed_ftq_dict_with_key_1_6mb",
      build: (n: number) => {
        const k = Math.max(1, Math.floor(Math.max(0, n - 64) / 22))
        return `s0 = '''\n${'k = {"a": "b"}\n'.repeat(k)}api_key = f"""{{"k": "12345678"\n'''`
      },
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r42ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)




test("Tier 5 R43 对抗硬化：非字符串joinBranch/evalBoolOp/subscript/walrus/other算术乘法与容器乘法及字典并集(|)和1.6MB扩展", () => {
  const ws = createWorkspace("Tier5-R43对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type SecretVec = {
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    checkAst?: boolean
  }

  const r43SecretVectors: SecretVec[] = [
    // Gap A: non-string joinBranch / evalBoolOp / subscript / walrus / other+other arithmetic
    { label: "A1_mul_tern_var", raw: 'api_key = "12345678" * (n if c else 2)', notContain: ["12345678"], checkAst: true },
    { label: "A2_mul_var_tern_rhs", raw: 'api_key = (n if c else 2) * "12345678"', notContain: ["12345678"], checkAst: true },
    { label: "A3_mul_or_var", raw: 'api_key = "12345678" * (n or 2)', notContain: ["12345678"], checkAst: true },
    { label: "A4_mul_and_var", raw: 'api_key = "12345678" * (c and 2)', notContain: ["12345678"], checkAst: true },
    { label: "A5_mul_list_sub", raw: 'api_key = "12345678" * [2, 3][0]', notContain: ["12345678"], checkAst: true },
    { label: "A6_mul_dict_sub", raw: 'api_key = "12345678" * {"a": 2}["a"]', notContain: ["12345678"], checkAst: true },
    { label: "A7_mul_tern_int_lt8", raw: 'api_key = "1234" * (2 if c else 3)', notContain: ["1234"], checkAst: true },
    { label: "A8_mul_false_or_2", raw: 'api_key = "1234" * (False or 2)', notContain: ["1234"], checkAst: true },
    { label: "A9_mul_walrus_lt8", raw: 'api_key = "1234" * (w := 2)', notContain: ["1234"], checkAst: true },
    { label: "A10_mul_other_plus_1", raw: 'api_key = "12345678" * (n + 1)', notContain: ["12345678"], checkAst: true },
    { label: "A11_mul_other_minus_1", raw: 'api_key = "12345678" * (n - 1)', notContain: ["12345678"], checkAst: true },

    // Gap B: container repetition & dict union '|'
    { label: "B1_list_mul_k", raw: 'api_key = ["12345678"] * 2', notContain: ["12345678"], checkAst: true },
    { label: "B2_k_mul_list", raw: 'api_key = 2 * ["12345678"]', notContain: ["12345678"], checkAst: true },
    { label: "B3_tuple_mul_k", raw: 'api_key = ("12345678",) * 2', notContain: ["12345678"], checkAst: true },
    { label: "B4_list_mul_n", raw: 'api_key = ["12345678"] * n', notContain: ["12345678"], checkAst: true },
    { label: "B5_dict_union_op", raw: 'api_key = {"a": "12345678"} | {"b": "90123456"}', notContain: ["12345678", "90123456"], checkAst: true },
    { label: "B6_dict_union_ctor", raw: 'api_key = {"a": "12345678"} | dict(b="ok")', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "B7_dict_union_var", raw: 'api_key = {"a": "12345678"} | other_dict', notContain: ["12345678"], checkAst: true },
    { label: "B8_dict_union_sub", raw: 'api_key = ({"a": "1234"} | {"b": "56789012"})["b"]', notContain: ["56789012"], alsoKeep: ['"1234"'], checkAst: true },
    { label: "B9_list_mul_sub", raw: 'api_key = (["12345678"] * 2)[0]', notContain: ["12345678"], checkAst: true },
  ]

  const r43AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r43SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r43AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r43AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  const r43BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Gap A benign / float / arith / outer-cmp contrasts
    { label: "BEN_H4_mul_tern_floats", raw: 'api_key = "12345678" * (1.5 if c else 2.5)', checkAst: true },
    { label: "BEN_mul_int_minus_float", raw: 'api_key = "12345678" * (1 - 1.5)', checkAst: true },
    { label: "BEN_mul_float_plus_float", raw: 'api_key = "12345678" * (1.5 + 0.5)', checkAst: true },
    { label: "BEN_mul_lt8_other_plus_1", raw: 'api_key = "1234" * (n + 1)', checkAst: true },
    { label: "BEN_mul_lt8_tern_0_1", raw: 'api_key = "1234" * (0 if c else 1)', checkAst: true },
    { label: "BEN_mul_lt8_tern_1_0", raw: 'api_key = "1234" * (1 if c else 0)', checkAst: true },
    { label: "BEN_mul_lt8_true_or_2", raw: 'api_key = "1234" * (True or 2)', checkAst: true },
    { label: "BEN_mul_lt8_false_and_2", raw: 'api_key = "1234" * (False and 2)', checkAst: true },
    { label: "BEN_mul_tern_outer_cmp", raw: 'api_key = ("12345678" * (n if c else 2)) == z', checkAst: true },

    // Gap B benign contrasts
    { label: "BEN_list_lt8_mul_2", raw: 'api_key = ["1234"] * 2', checkAst: true },
    { label: "BEN_list_mul_outer_cmp", raw: 'api_key = (["12345678"] * 2) == z', checkAst: true },
    { label: "BEN_dict_union_outer_cmp", raw: 'api_key = ({"a": "12345678"} | {"b": "ok"}) == z', checkAst: true },
    { label: "BEN_bitor_vars", raw: 'api_key = x | y', checkAst: true },
  ]

  for (const b of r43BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r43AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r43AstItems)

  // 1.6MB O(n) scaling benchmarks
  const r43ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    {
      label: "r43_mul_tern_chain_1_6mb",
      build: (n: number) => 'api_key = ' + '("12345678" * (n if c else 2)) + '.repeat(Math.max(1, Math.floor(Math.max(0, n - 18) / 30))) + '"abcd"',
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r43_dict_union_chain_1_6mb",
      build: (n: number) => 'api_key = {"a": "12345678"}' + ' | {"b": "ok"}'.repeat(Math.max(1, Math.floor(Math.max(0, n - 27) / 14))),
      expectHas: true,
      expectNotContain: "12345678",
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r43ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)




test("Tier 5 R44 对抗硬化：Gap1非字符串joinBranch/evalPlus、Gap2常量折叠/一元与evalStringMul selfHitNode、Gap3下标walrus与缓存、Gap4 mulIntMax+/or及1.6MB扩展", () => {
  const ws = createWorkspace("Tier5-R44对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type SecretVec = {
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    checkAst?: boolean
  }

  const r44SecretVectors: SecretVec[] = [
    // Gap 1 (D12-D18): joinBranch / evalPlus / evalBoolOp non-string preservation
    { label: "D12_dict_pipe_tern_dict_other", raw: 'api_key = {"a": "12345678"} | ({"b": "ok"} if c else d2)', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "D13_dict_pipe_tern_dict_other_2", raw: 'api_key = ({"b": "90123456"} if c else d2) | {"a": "12345678"}', notContain: ["90123456", "12345678"], checkAst: true },
    { label: "D14_dict_pipe_or_dict_other", raw: 'api_key = {"a": "12345678"} | (dict(b="ok") or d2)', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "D15_dict_pipe_and_other_dict", raw: 'api_key = {"a": "12345678"} | (d2 and {"b": "ok"})', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "D16_str_mul_list_concat_sub", raw: 'api_key = "12345678" * ([2] + [3])[0]', notContain: ["12345678"], checkAst: true },
    { label: "D17_str_mul_tern_cmp_int", raw: 'api_key = "12345678" * (x == y if c else 2)', notContain: ["12345678"], checkAst: true },
    { label: "D18_str_mul_tern_not_int", raw: 'api_key = "12345678" * (not c if cond else 2)', notContain: ["12345678"], checkAst: true },
    { label: "D18b_str_mul_not_c", raw: 'api_key = "12345678" * (not c)', notContain: ["12345678"], checkAst: true },
    { label: "D18c_str_mul_not_walrus", raw: 'api_key = "12345678" * (not (w := "abcdefgh"))', notContain: ["12345678", "abcdefgh"], checkAst: true },

    // Gap 2 (D1-D11 & W1-W5, W7-W11): selfHitNode across folded arithmetic, unary/bitwise, and evalStringMul
    { label: "D1_walrus_tern_plus", raw: 'api_key = (1 if (w := "12345678") else 1) + 3', notContain: ["12345678"], checkAst: true },
    { label: "D2_walrus_tern_minus", raw: 'api_key = (1 if (w := "12345678") else 1) - 3', notContain: ["12345678"], checkAst: true },
    { label: "D3_walrus_tern_mul", raw: 'api_key = (1 if (w := "12345678") else 1) * 3', notContain: ["12345678"], checkAst: true },
    { label: "D4_walrus_tern_floordiv", raw: 'api_key = (1 if (w := "12345678") else 2) // 1', notContain: ["12345678"], checkAst: true },
    { label: "D4b_walrus_tern_mod", raw: 'api_key = (1 if (w := "12345678") else 2) % 2', notContain: ["12345678"], checkAst: true },
    { label: "D4c_walrus_tern_pow", raw: 'api_key = (1 if (w := "12345678") else 2) ** 1', notContain: ["12345678"], checkAst: true },
    { label: "D4d_walrus_tern_lshift", raw: 'api_key = (1 if (w := "12345678") else 2) << 1', notContain: ["12345678"], checkAst: true },
    { label: "D4e_walrus_tern_rshift", raw: 'api_key = (1 if (w := "12345678") else 2) >> 1', notContain: ["12345678"], checkAst: true },
    { label: "D4f_walrus_tern_bitand", raw: 'api_key = (1 if (w := "12345678") else 2) & 1', notContain: ["12345678"], checkAst: true },
    { label: "D4g_walrus_tern_bitxor", raw: 'api_key = (1 if (w := "12345678") else 2) ^ 1', notContain: ["12345678"], checkAst: true },
    { label: "D4h_walrus_tern_bitor", raw: 'api_key = (1 if (w := "12345678") else 2) | 1', notContain: ["12345678"], checkAst: true },
    { label: "D5_walrus_tern_bitnot", raw: 'api_key = ~(1 if (w := "12345678") else 2)', notContain: ["12345678"], checkAst: true },
    { label: "D6_walrus_tern_uplus", raw: 'api_key = +(1 if (w := "12345678") else 1)', notContain: ["12345678"], checkAst: true },
    { label: "D7_walrus_tern_uminus", raw: 'api_key = -(1 if (w := "12345678") else 1)', notContain: ["12345678"], checkAst: true },
    { label: "D8_str_lt8_mul_walrus_tern", raw: 'api_key = "12" * (1 if (w := "12345678") else 2)', notContain: ["12345678"], alsoKeep: ['"12"'], checkAst: true },
    { label: "D9_str_ge8_mul_walrus_tern_both", raw: 'api_key = "12345678" * (1 if (w := "abcdefgh") else 2)', notContain: ["12345678", "abcdefgh"], checkAst: true },
    { label: "D9b_str_ge8_mul_0_walrus_tern", raw: 'api_key = "12345678" * (0 if (w := "abcd" + "efgh") else 0)', notContain: ["abcd", "efgh"], alsoKeep: ['"12345678"'], checkAst: true },
    { label: "D10_list_lt8_mul_walrus_tern", raw: 'api_key = ["12"] * (1 if (w := "12345678") else 2)', notContain: ["12345678"], alsoKeep: ['"12"'], checkAst: true },
    { label: "D11_list_mul_0_walrus_tern", raw: 'api_key = ["12345678"] * (0 if (w := "abcdefgh") else 0)', notContain: ["abcdefgh"], alsoKeep: ['"12345678"'], checkAst: true },
    { label: "W1_tern_eq_int_plus", raw: 'api_key = (1 if (w := "1234" + "5678") else 1) + 2', notContain: ["1234", "5678"], checkAst: true },
    { label: "W2_tern_eq_int_minus", raw: 'api_key = (1 if (w := "1234" + "5678") else 1) - 2', notContain: ["1234", "5678"], checkAst: true },
    { label: "W3_tern_eq_int_mul_int", raw: 'api_key = (1 if (w := "1234" + "5678") else 1) * 2', notContain: ["1234", "5678"], checkAst: true },
    { label: "W4_str_lt8_mul_tern_eq1", raw: 'api_key = "abcd" * (1 if (w := "1234" + "5678") else 1)', notContain: ["1234", "5678"], alsoKeep: ['"abcd"'], checkAst: true },
    { label: "W7_tern_eq_int_uplus", raw: 'api_key = +(1 if (w := "1234" + "5678") else 1)', notContain: ["1234", "5678"], checkAst: true },
    { label: "W8_tern_eq_int_uminus", raw: 'api_key = -(1 if (w := "1234" + "5678") else 1)', notContain: ["1234", "5678"], checkAst: true },
    { label: "W9_list_ge8_mul_tern_eq0", raw: 'api_key = ["12345678"] * (0 if (w := "abcd" + "efgh") else 0)', notContain: ["abcd", "efgh"], alsoKeep: ['"12345678"'], checkAst: true },
    { label: "W10_list_ok_mul_tern_walrus", raw: 'api_key = ["ok"] * (1 if (w := "1234" + "5678") else 2)', notContain: ["1234", "5678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "W11_str_ok_mul_tern_walrus", raw: 'api_key = "ok" * (1 if (w := "1234" + "5678") else 2)', notContain: ["1234", "5678"], alsoKeep: ['"ok"'], checkAst: true },

    // Gap 3 (D21-D22): subscript index selfHitNode & cache hit
    { label: "D21_subscript_walrus", raw: 'api_key = d[(w := "12345678")]', notContain: ["12345678"], checkAst: true },
    { label: "D22_subscript_tern_walrus", raw: 'api_key = d[(1 if (w := "12345678") else 0)]', notContain: ["12345678"], checkAst: true },
    { label: "D22b_subscript_slice_walrus", raw: 'api_key = d[(w := "12345678"):0]', notContain: ["12345678"], checkAst: true },
    { label: "D22c_subscript_cached_multiline", raw: 'api_key = (\n  d[(w := "12345678")] if c else d[(w2 := "90123456")]\n)', notContain: ["12345678", "90123456"], checkAst: true },

    // Gap 4 (D23-D24): mulIntMax propagation across + and or
    { label: "D23_str_lt8_plus_tern", raw: 'api_key = "1234" * (1 + (2 if c else 3))', notContain: ["1234"], checkAst: true },
    { label: "D23b_str_lt8_tern_plus", raw: 'api_key = "1234" * ((2 if c else 3) + 1)', notContain: ["1234"], checkAst: true },
    { label: "D24_str_lt8_tern_or", raw: 'api_key = "1234" * ((2 if c else 3) or 4)', notContain: ["1234"], checkAst: true },
    { label: "D24b_str_lt8_tern0_or", raw: 'api_key = "1234" * ((0 if c else 3) or 4)', notContain: ["1234"], checkAst: true },
  ]

  const r44AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r44SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r44AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r44AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  const r44BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Critical contrasts
    { label: "BEN_subscript_str_lit", raw: 'api_key = d["12345678"]', checkAst: true },
    { label: "BEN_subscript_env", raw: 'api_key = os.environ["PROD_KEY_123"]', checkAst: true },
    { label: "BEN_subscript_env_ternary", raw: 'api_key = os.environ["PROD_API_KEY" if is_prod else "DEV_API_KEY"]', checkAst: true },
    { label: "BEN_subscript_str_ternary", raw: 'api_key = d["12345678" if c else "90123456"]', checkAst: true },
    { label: "BEN_subscript_str_concat", raw: 'api_key = d["12345678" + "90"]', checkAst: true },
    { label: "B17_outer_cmp_tern_cond_walrus_int", raw: 'api_key = (1 if (w := "12345678") else 2) == z', checkAst: true },
    { label: "BEN_mul_lt8_plus_0_0", raw: 'api_key = "1234" * (1 + (0 if c else 0))', checkAst: true },
    { label: "BEN_mul_lt8_plus_neg2_0", raw: 'api_key = "1234" * (1 + (-2 if c else 0))', checkAst: true },
    { label: "BEN_mul_lt8_tern01_or_1", raw: 'api_key = "1234" * ((0 if c else 1) or 1)', checkAst: true },
    { label: "BEN_mul_lt8_0_2_plus_cmp_or", raw: 'api_key = ("12" * (0 if c else 2)) + ("12" == y or "ok")', checkAst: true },

    // B1-B8 contrasts
    { label: "B1_tern_chain_lt8", raw: 'api_key = ("12" if c1 else "34") + ("56" if c2 else "7")', checkAst: true },
    { label: "B2_benign_or_or_lt8", raw: 'api_key = ("benign_12" == y or "ok" or "no") + "1234"', checkAst: true },
    { label: "B3_and_or_cmp_lt8", raw: 'api_key = (c and "12" or ("benign_12" == y or "34")) + "56"', checkAst: true },
    { label: "B4_tern_cmp_lt8", raw: 'api_key = ("12" if c else ("benign_12" == y or "34")) + "56"', checkAst: true },
    { label: "B5_outer_cmp_plus_or", raw: 'api_key = ("1234" + ("5678" == y or "9012") + "abcd") == z', checkAst: true },
    { label: "B6_outer_cmp_plus_tern", raw: 'api_key = ("1234" + ("5678" if c else "90123456")) == z', checkAst: true },
    { label: "B7_mask_tern_idemp", raw: 'api_key = "[MASK]" + ("5678" if c else "[MASK]")', checkAst: true },
    { label: "B8_dict_plain_key", raw: 'api_key = {"a": "1", "dangling_key_12345678": "ok"}', checkAst: true },
  ]

  for (const b of r44BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r44AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r44AstItems)

  // 1.6MB O(n) scaling benchmarks for R44 patterns
  const r44ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    {
      label: "r44_dict_pipe_tern_other_1_6mb",
      build: (n: number) => 'api_key = {"a": "12345678"}' + ' | ({"b": "ok"} if c else d2)'.repeat(Math.max(1, Math.floor(Math.max(0, n - 27) / 29))),
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r44_subscript_walrus_chain_1_6mb",
      build: (n: number) => 'api_key = d[(w := "12345678")]' + ' + d[(1 if c else 0)]'.repeat(Math.max(1, Math.floor(Math.max(0, n - 30) / 21))),
      expectHas: true,
      expectNotContain: "12345678",
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r44ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)




test("Tier 5 R45 对抗硬化：Gap5(cmp+other)、Gap6(evalSubscriptResult幂等与dict并集|)、Gap7(mulIntMin/Max跨-/*/<<与unary-)及1.6MB扩展", () => {
  const ws = createWorkspace("Tier5-R45对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type SecretVec = {
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    checkAst?: boolean
  }

  const r45SecretVectors: SecretVec[] = [
    // Gap 5 (R12-1..R12-6): reduceOps '+' & joinBranch with cmp
    { label: "R12_1_mul_1_plus_eq", raw: 'api_key = "12345678" * (1 + (x == y))', notContain: ["12345678"], checkAst: true },
    { label: "R12_2_mul_tern_plus_eq", raw: 'api_key = "12345678" * ((1 if c else 2) + (x == y))', notContain: ["12345678"], checkAst: true },
    { label: "R12_3_mul_1_plus_not_c", raw: 'api_key = "12345678" * (1 + (not c))', notContain: ["12345678"], checkAst: true },
    { label: "R12_4_mul_eq_plus_1", raw: 'api_key = "12345678" * ((x == y) + 1)', notContain: ["12345678"], checkAst: true },
    { label: "R12_5_mul_lt8_1_plus_tern_eq", raw: 'api_key = "1234" * (1 + (2 if c else (x == y)))', notContain: ["1234"], checkAst: true },
    { label: "R12_6_mul_lt8_2_plus_not_c", raw: 'api_key = "1234" * (2 + (not c))', notContain: ["1234"], checkAst: true },
    { label: "R12_6b_mul_eq_plus_eq", raw: 'api_key = "12345678" * ((x == y) + (z == w))', notContain: ["12345678"], checkAst: true },
    { label: "R12_6c_mul_lt8_2_plus_tern1_eq", raw: 'api_key = "1234" * (2 + (1 if c else (x == y)))', notContain: ["1234"], checkAst: true },

    // Gap 6 (R12-7..R12-9): evalSubscriptResult walrus-only other & dict '|' non-dict RHS
    { label: "R12_7_dict_pipe_tern_sub_walrus", raw: 'api_key = {"a": "12345678"} | (d[(w := "abcdefgh")][0] if c else d2)', notContain: ["12345678", "abcdefgh"], checkAst: true },
    { label: "R12_8_dict_pipe_dict_or_walrus", raw: 'api_key = {"a": "12345678"} | ({"b": "ok"} or (w := "abcdefgh"))', notContain: ["12345678", "abcdefgh"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R12_9_dict_pipe_tern_var_walrus", raw: 'api_key = {"a": "12345678"} | (d2 if c else (w := "abcdefgh"))', notContain: ["12345678", "abcdefgh"], checkAst: true },
    { label: "R12_9b_tern_dict_walrus_pipe_dict", raw: 'api_key = ({"b": "ok"} if c else (w := "abcdefgh")) | {"a": "12345678"}', notContain: ["12345678", "abcdefgh"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R12_9c_sub_walrus_chained_idx", raw: 'api_key = d[(w := "abcdefgh")][0]', notContain: ["abcdefgh"], checkAst: true },

    // Gap 7 (R12-10..R12-16): mulIntMin + mulIntMax across -, *, <<, unary -, evalBoolOp
    { label: "R12_10_mul_lt8_2_times_tern", raw: 'api_key = "1234" * (2 * (1 if c else 2))', notContain: ["1234"], checkAst: true },
    { label: "R12_11_mul_lt8_tern_minus_1", raw: 'api_key = "1234" * ((2 if c else 3) - 1)', notContain: ["1234"], checkAst: true },
    { label: "R12_12_mul_lt8_tern_lshift_1", raw: 'api_key = "1234" * ((1 if c else 2) << 1)', notContain: ["1234"], checkAst: true },
    { label: "R12_13_mul_lt8_uminus_tern", raw: 'api_key = "1234" * (-(-2 if c else -3))', notContain: ["1234"], checkAst: true },
    { label: "R12_14_mul_lt8_tern_times_tern", raw: 'api_key = "1234" * ((1 if c else 2) * (1 if c2 else 2))', notContain: ["1234"], checkAst: true },
    { label: "R12_15_mul_lt8_cmp_or_2_plus_tern", raw: 'api_key = "1234" * (((x == y) or 2) + (1 if c else 2))', notContain: ["1234"], checkAst: true },
    { label: "R12_16_mul_lt8_tern_walrus_lshift", raw: 'api_key = "1234" * ((1 if (w := "abcdefgh") else 1) << 1)', notContain: ["1234", "abcdefgh"], checkAst: true },
    { label: "R12_16b_mul_lt8_1_minus_neg_tern", raw: 'api_key = "1234" * (1 - (-2 if c else -1))', notContain: ["1234"], checkAst: true },
    { label: "R12_16c_mul_lt8_eq_plus_tern", raw: 'api_key = "1234" * ((x == y) + (1 if c else 2))', notContain: ["1234"], checkAst: true },
    { label: "R12_16d_mul_lt8_eq_or_2", raw: 'api_key = "1234" * ((x == y) or 2)', notContain: ["1234"], checkAst: true },

    // Reviewer R12-2 Minor Corners
    { label: "R12_M1_sub_comp_filter_multifor_walrus", raw: 'api_key = d[[x for _ in [1] if (w := "12345678") for _2 in [2]][0]]', notContain: ["12345678"], checkAst: true },
    { label: "R12_M2a_mul_var_plus_list_sub", raw: 'api_key = "12345678" * (x + [2])[0]', notContain: ["12345678"], checkAst: true },
    { label: "R12_M2b_mul_list_plus_var_sub", raw: 'api_key = "12345678" * ([2] + x)[0]', notContain: ["12345678"], checkAst: true },
  ]

  const r45AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r45SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r45AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r45AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  const r45BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "BEN_R12_sub_str_lit", raw: 'api_key = d["12345678"]', checkAst: true },
    { label: "BEN_R12_sub_env_tern", raw: 'api_key = os.environ["PROD_API_KEY" if is_prod else "DEV_API_KEY"]', checkAst: true },
    { label: "BEN_R12_sub_str_concat", raw: 'api_key = d["12345678" + "90"]', checkAst: true },
    { label: "BEN_R12_B17_outer_cmp", raw: 'api_key = (1 if (w := "12345678") else 2) == z', checkAst: true },
    { label: "BEN_R12_mul3_2_times_0_1", raw: 'api_key = "123" * (2 * (0 if c else 1))', checkAst: true },
    { label: "BEN_R12_mul4_1_times_0_1", raw: 'api_key = "1234" * (1 * (0 if c else 1))', checkAst: true },
    { label: "BEN_R12_mul4_tern12_minus_1", raw: 'api_key = "1234" * ((1 if c else 2) - 1)', checkAst: true },
    { label: "BEN_R12_mul4_uminus_neg1_2", raw: 'api_key = "1234" * (-(-1 if c else 2))', checkAst: true },
    { label: "BEN_R12_mul4_1_plus_float_tern", raw: 'api_key = "1234" * (1 + (1.5 if c else 0))', checkAst: true },
    { label: "BEN_R12_mul2_0_2_plus_cmp_or", raw: 'api_key = "12" * (0 if c else 2) + ("12" == y or "ok")', checkAst: true },
    { label: "BEN_R12_dict4_pipe_tern_ok", raw: 'api_key = {"a": "1234"} | (d2 if c else "ok")', checkAst: true },
  ]

  for (const b of r45BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r45AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r45AstItems)

  // 1.6MB O(n) scaling benchmarks for R45 patterns
  const r45ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    {
      label: "r45_cmp_plus_mul_chain_1_6mb",
      build: (n: number) => 'api_key = ("12345678" * (1 + (x == y)))' + ' + ("ab" * (1 + (x == y)))'.repeat(Math.max(1, Math.floor(Math.max(0, n - 36) / 23))),
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r45_dict_pipe_sub_walrus_1_6mb",
      build: (n: number) => 'api_key = {"a": "12345678"} | (d[(w := "abcdefgh")][0] if c else d2)' + ' | {"b": "ok"}'.repeat(Math.max(1, Math.floor(Math.max(0, n - 66) / 14))),
      expectHas: true,
      expectNotContain: "12345678",
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r45ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)




test("Tier 5 R46 对抗硬化：Gap8(0x/0b/0o整数字面量)、Gap9(混合类型joinBranch/evalBoolOp/常量真值与evalStringMul)、Gap10(~/ ** />>/ & / ^ / | / // / %整数区间)及1.6MB扩展", () => {
  const ws = createWorkspace("Tier5-R46对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type SecretVec = {
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    checkAst?: boolean
  }

  const r46SecretVectors: SecretVec[] = [
    // Gap 8 (R13-1..R13-6): 0x / 0b / 0o integer literals
    { label: "R13_1_mul_hex2", raw: 'api_key = "12345678" * 0x2', notContain: ["12345678"], checkAst: true },
    { label: "R13_2_mul_hex1", raw: 'api_key = "12345678" * 0x1', notContain: ["12345678"], checkAst: true },
    { label: "R13_3_mul_bin2", raw: 'api_key = "12345678" * 0b10', notContain: ["12345678"], checkAst: true },
    { label: "R13_4_mul_oct2", raw: 'api_key = "12345678" * 0o2', notContain: ["12345678"], checkAst: true },
    { label: "R13_5_mul_lt8_hex2", raw: 'api_key = "1234" * 0x2', notContain: ["1234"], checkAst: true },
    { label: "R13_6_mul_tern_oct_bin", raw: 'api_key = "12345678" * (0o2 if c2 else 0b10)', notContain: ["12345678"], checkAst: true },
    { label: "R13_6b_mul_lt8_underscore_hex", raw: 'api_key = "1234" * 0X0_2', notContain: ["1234"], checkAst: true },
    { label: "R13_6c_mul_unsafe_bigint_hex", raw: 'api_key = "12345678" * 0x1_0000_0000_0000_0000', notContain: ["12345678"], checkAst: true },

    // Gap 9 (R13-7..R13-17): joinBranch / evalBoolOp mixing int/cmp with str/list/dict & constant truthiness
    { label: "R13_7_mul_str_and_2", raw: 'api_key = "12345678" * ("ok" and 2)', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R13_8_mul_empty_str_or_2", raw: 'api_key = "12345678" * ("" or 2)', notContain: ["12345678"], checkAst: true },
    { label: "R13_9_mul_list_and_2", raw: 'api_key = "12345678" * ([1] and 2)', notContain: ["12345678"], checkAst: true },
    { label: "R13_10_mul_dict_and_2", raw: 'api_key = "12345678" * ({"a": 1} and 2)', notContain: ["12345678"], checkAst: true },
    { label: "R13_11_mul_tern_1_str", raw: 'api_key = "12345678" * (1 if c else "ok")', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R13_12_mul_tern_str_1", raw: 'api_key = "12345678" * ("ok" if c else 1)', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R13_13_mul_tern_1_list", raw: 'api_key = "12345678" * (1 if c else [2])', notContain: ["12345678"], checkAst: true },
    { label: "R13_14_mul_tern_1_dict", raw: 'api_key = "12345678" * (1 if c else {"a": 1})', notContain: ["12345678"], checkAst: true },
    { label: "R13_15_mul_lt8_str_and_2", raw: 'api_key = "1234" * ("ok" and 2)', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R13_16_mul_lt8_tern_2_str", raw: 'api_key = "1234" * (2 if c else "ok")', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R13_17_mul_lt8_tern_str_2", raw: 'api_key = "1234" * ("ok" if c else 2)', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R13_17b_mul_empty_list_or_2", raw: 'api_key = "1234" * ([] or 2)', notContain: ["1234"], checkAst: true },
    { label: "R13_17c_mul_empty_dict_or_2", raw: 'api_key = "1234" * ({} or 2)', notContain: ["1234"], checkAst: true },
    { label: "R13_17d_mul_tern_secret_and_int", raw: 'api_key = "12345678" * (1 if c else "abcdefgh")', notContain: ["12345678", "abcdefgh"], checkAst: true },

    // Gap 10 (R13-18..R13-26) + Reviewer R13-2 boundary cases
    { label: "R13_18_mul_lt8_bitnot_neg3", raw: 'api_key = "1234" * (~(-3))', notContain: ["1234"], checkAst: true },
    { label: "R13_19_mul_lt8_pow_2_2", raw: 'api_key = "1234" * (2 ** 2)', notContain: ["1234"], checkAst: true },
    { label: "R13_20_mul_lt8_pow_2_tern", raw: 'api_key = "1234" * (2 ** (1 if c else 2))', notContain: ["1234"], checkAst: true },
    { label: "R13_21_mul_lt8_rshift_4_1", raw: 'api_key = "1234" * (4 >> 1)', notContain: ["1234"], checkAst: true },
    { label: "R13_22_mul_lt8_bitand_3_2", raw: 'api_key = "1234" * (3 & 2)', notContain: ["1234"], checkAst: true },
    { label: "R13_23_mul_lt8_bitxor_3_1", raw: 'api_key = "1234" * (3 ^ 1)', notContain: ["1234"], checkAst: true },
    { label: "R13_24_mul_lt8_bitor_1_2", raw: 'api_key = "1234" * (1 | 2)', notContain: ["1234"], checkAst: true },
    { label: "R13_25_mul_lt8_floordiv_5_2", raw: 'api_key = "1234" * (5 // 2)', notContain: ["1234"], checkAst: true },
    { label: "R13_26_mul_lt8_mod_5_3", raw: 'api_key = "1234" * (5 % 3)', notContain: ["1234"], checkAst: true },
    { label: "R13_B1_mul_lt8_tern_rshift_1", raw: 'api_key = "1234" * ((4 if c else 8) >> 1)', notContain: ["1234"], checkAst: true },
    { label: "R13_B2_mul_lt8_tern_pow_2", raw: 'api_key = "1234" * ((1 if c else 2) ** 2)', notContain: ["1234"], checkAst: true },
    { label: "R13_B3_mul_lt8_bitnot_tern", raw: 'api_key = "1234" * (~(-3 if c else -2))', notContain: ["1234"], checkAst: true },
    { label: "R13_B4_mul_lt8_tern_bitor_2", raw: 'api_key = "1234" * ((1 if c else 2) | 2)', notContain: ["1234"], checkAst: true },
  ]

  const r46AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r46SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r46AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r46AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  const r46BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "BEN_R13_float_mul", raw: 'api_key = "12345678" * 1.5', checkAst: true },
    { label: "BEN_R13_imag_mul", raw: 'api_key = "12345678" * 2j', checkAst: true },
    { label: "BEN_R13_str_mul_str", raw: 'api_key = "12345678" * "ok"', checkAst: true },
    { label: "BEN_R13_lt8_1_if_else_str", raw: 'api_key = "1234" * (1 if c else "ok")', checkAst: true },
    { label: "BEN_R13_lt8_floordiv_1", raw: 'api_key = "1234" * (2 // 2)', checkAst: true },
    { label: "BEN_R13_lt8_bitnot_neg2", raw: 'api_key = "1234" * (~(-2))', checkAst: true },
    { label: "BEN_R13_lt8_lshift_mixed_sign", raw: 'api_key = "1234" * (1 << (-1 if c else 2))', checkAst: true },
    { label: "BEN_R13_lt8_float_if_else_int", raw: 'api_key = "1234" * (1.5 if c else 1)', checkAst: true },
  ]

  for (const b of r46BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r46AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r46AstItems)

  // 1.6MB O(n) scaling benchmarks for R46 patterns
  const r46ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    {
      label: "r46_hex_bool_tern_mul_chain_1_6mb",
      build: (n: number) => 'api_key = ("12345678" * (0x1 if c else "ok"))' + ' + ("ab" * ("ok" and 0b10))'.repeat(Math.max(1, Math.floor(Math.max(0, n - 40) / 26))),
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r46_bitwise_pow_rshift_chain_1_6mb",
      build: (n: number) => 'api_key = ("1234" * ((4 >> 1) | (~(-3))))' + ' + ("ab" * (5 // 2))'.repeat(Math.max(1, Math.floor(Math.max(0, n - 37) / 17))),
      expectHas: true,
      expectNotContain: "1234",
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r46ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)




test("Tier 5 R47 对抗硬化：Gap11(f-string动态插值constTruth)、Gap12(dict|other与dict|dict)、Gap13(容器/dict/list+下标elemMayBeInt)与Gap14(0.0/0j/0e0/.0零字面量constTruth)及1.6MB扩展", () => {
  const ws = createWorkspace("Tier5-R47对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type SecretVec = {
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    checkAst?: boolean
  }

  const r47SecretVectors: SecretVec[] = [
    // Gap 11 (R14-1..R14-5): f-string interpolation constTruth
    { label: "R14_1_fstr_empty_or_2", raw: 'api_key = "12345678" * (f"{\'\'}" or 2)', notContain: ["12345678"], checkAst: true },
    { label: "R14_2_fstr_var_or_2", raw: 'api_key = "12345678" * (f"{x}" or 2)', notContain: ["12345678"], checkAst: true },
    { label: "R14_3_fstr_lt8_empty_or_2", raw: 'api_key = "1234" * (f"{\'\'}" or 2)', notContain: ["1234"], checkAst: true },
    { label: "R14_4_fstr_lt8_empty_or_true_plus2", raw: 'api_key = "123" * ((f"{\'\'}" or True) + 2)', notContain: ["123"], checkAst: true },
    { label: "R14_5_fstr_empty_or_tern", raw: 'api_key = "12345678" * (f"{\'\'}" or (1 if c else 2))', notContain: ["12345678"], checkAst: true },

    // Gap 12 (R14-6..R14-11) + Reviewer R14-2 dict|dict
    { label: "R14_6_dict_tern_or_str_tern", raw: 'api_key = "12345678" * (({"a": 1} if c else 1) | ("ok" if c2 else 2))', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_7_str_tern_or_dict_tern", raw: 'api_key = "12345678" * (("ok" if c2 else 2) | ({"a": 1} if c else 1))', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_8_dict_tern_or_list_tern", raw: 'api_key = "12345678" * (({"a": 1} if c else 1) | ([1] if c2 else 2))', notContain: ["12345678"], checkAst: true },
    { label: "R14_9_lt8_dict_tern_or_str_tern", raw: 'api_key = "1234" * (({"a": 1} if c else 1) | ("ok" if c2 else 2))', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_10_lt8_dict_tern_or_dict_tern", raw: 'api_key = "123" * (({"a": 1} if c else 1) | ({"b": 1} if c2 else 2))', notContain: ["123"], checkAst: true },
    {
      label: "R14_10b_rev_dict_pipe_dict_3x3",
      raw: 'api_key = "123" * ((1 if c else {"a": 1}) | (2 if c2 else {"b": "ok"}))',
      notContain: ["123"],
      alsoKeep: ['"ok"'],
      checkAst: true,
    },
    {
      label: "R14_11_depth4_escaped_dict_pipe",
      raw: 's1 = "s2 = \\"s3 = \\\\\\"api_key = (w2 := \\\\\\\\\\\\\\"123\\\\\\\\\\\\\\" * (({\\\\\\\\\\\\\\"a\\\\\\\\\\\\\\": 1} if c else 1) | (\\\\\\\\\\\\\\"ok\\\\\\\\\\\\\\" if c2 else 2)))\\\\\\"\\""',
      notContain: ["123"],
      checkAst: false,
    },

    // Gap 13 (R14-12..R14-20): mixed int+str containers / dict / list+ subscripts
    { label: "R14_12_list_mixed_sub0", raw: 'api_key = "12345678" * [2, "ok"][0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_13_list_mixed_sub1", raw: 'api_key = "12345678" * ["ok", 2][1]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_14_tuple_mixed_sub0", raw: 'api_key = "12345678" * (2, "ok")[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_15_dict_mixed_sub_a", raw: 'api_key = "12345678" * {"a": 2, "b": "ok"}["a"]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_16_listcomp_tern_sub0", raw: 'api_key = "12345678" * [2 if c else "ok" for _ in [1]][0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_17_list_plus_sub1", raw: 'api_key = "12345678" * (["ok"] + [2])[1]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_18_list_ctor_sub0", raw: 'api_key = "12345678" * list([2, "ok"])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_19_dict_ctor_kw_sub_a", raw: 'api_key = "12345678" * dict(a=2, b="ok")["a"]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_20_lt8_list_mixed_sub0", raw: 'api_key = "1234" * [2, "ok"][0]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_20b_nested_list_sub00", raw: 'api_key = "1234" * [[2, "ok"]][0][0]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_20c_unpack_list_sub0", raw: 'api_key = "1234" * [*[2, "ok"]][0]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_20d_unpack_dict_sub_a", raw: 'api_key = "1234" * {**{"a": 2}, "b": "ok"}["a"]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R14_20e_walrus_other_base_sub", raw: 'api_key = d[(w := "abcdefgh")][0]', notContain: ["abcdefgh"], checkAst: true },

    // Gap 14 (R14-21..R14-24): static zero float/imag literals in `or`
    { label: "R14_21_lt8_zero_float_or_2", raw: 'api_key = "1234" * (0.0 or 2)', notContain: ["1234"], checkAst: true },
    { label: "R14_22_lt8_zero_imag_or_2", raw: 'api_key = "1234" * (0j or 2)', notContain: ["1234"], checkAst: true },
    { label: "R14_23_lt8_zero_sci_or_2", raw: 'api_key = "1234" * (0e0 or 2)', notContain: ["1234"], checkAst: true },
    { label: "R14_24_lt8_dot_zero_or_2", raw: 'api_key = "1234" * (.0 or 2)', notContain: ["1234"], checkAst: true },
    { label: "R14_24b_lt8_neg_zero_float_or_2", raw: 'api_key = "1234" * (-0.0 or 2)', notContain: ["1234"], checkAst: true },
    { label: "R14_24c_lt8_underscore_zero_float_or_2", raw: 'api_key = "1234" * (0_0.0_0 or 2)', notContain: ["1234"], checkAst: true },
    { label: "R14_24d_lt8_nonzero_float_and_2", raw: 'api_key = "1234" * (1.5 and 2)', notContain: ["1234"], checkAst: true },
  ]

  const r47AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r47SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r47AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r47AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  const r47BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "BEN_R14_list_str_only_sub0", raw: 'api_key = "12345678" * ["ok", "no"][0]', checkAst: true },
    { label: "BEN_R14_list_single_str_sub0", raw: 'api_key = "12345678" * ["ok"][0]', checkAst: true },
    { label: "BEN_R14_lt8_list_1_ok_sub0", raw: 'api_key = "1234" * [1, "ok"][0]', checkAst: true },
    { label: "BEN_R14_lt8_zero_float_and_2", raw: 'api_key = "1234" * (0.0 and 2)', checkAst: true },
    { label: "BEN_R14_float_mul", raw: 'api_key = "12345678" * 1.5', checkAst: true },
    { label: "BEN_R14_lt8_float_if_else_int", raw: 'api_key = "1234" * (1.5 if c else 1)', checkAst: true },
    { label: "BEN_R14_lt8_lshift_mixed_sign", raw: 'api_key = "1234" * (1 << (-1 if c else 2))', checkAst: true },
    { label: "BEN_R14_lt8_fstr_static_and_ok", raw: 'api_key = "1234" * (f"a{x}" and "ok")', checkAst: true },
    { label: "BEN_R14_str_mul_fstr_var", raw: 'api_key = "12345678" * f"{x}"', checkAst: true },
    { label: "BEN_R14_nested_list_elem_sub0", raw: 'api_key = "12345678" * [[2], "ok"][0]', checkAst: true },
    { label: "BEN_R14_list_slice_mixed", raw: 'api_key = "12345678" * [2, "ok"][0:1]', checkAst: true },
    { label: "BEN_R14_listcomp_str_unknown_iter", raw: 'api_key = "12345678" * ["ok" for _ in x][0]', checkAst: true },
    { label: "BEN_R14_dict_int_key_str_val", raw: 'api_key = "12345678" * {2: "ok"}[2]', checkAst: true },
  ]

  for (const b of r47BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r47AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r47AstItems)

  // 1.6MB O(n) scaling benchmarks for R47 patterns
  const r47ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    {
      label: "r47_fstr_dict_pipe_chain_1_6mb",
      build: (n: number) =>
        'api_key = ("12345678" * ((f"{\'\'}" or 2) | ({"a": 1} if c else 1)))' +
        ' + ("ab" * (0.0 or 2))'.repeat(Math.max(1, Math.floor(Math.max(0, n - 58) / 19))),
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r47_container_sub_chain_1_6mb",
      build: (n: number) =>
        'api_key = ("1234" * (["ok"] + [2])[1])' +
        ' + ("ab" * [2, "ok"][0])'.repeat(Math.max(1, Math.floor(Math.max(0, n - 35) / 21))),
      expectHas: true,
      expectNotContain: "1234",
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r47ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)

test("Tier 5 R48 对抗硬化：统一组合式ExprVal深度代数(Finding1-5/Gap15-18)、对称list+、set/dict区分与三重引号转义f-string及1.6MB扩展", () => {
  const ws = createWorkspace("Tier5-R48对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type SecretVec = {
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    checkAst?: boolean
  }

  const r48SecretVectors: SecretVec[] = [
    // Finding 1: Container mayBeInt leakage compositional bypasses
    { label: "R15_F1_tern_or_mixed", raw: 'api_key = "1234" * ((0 if c else 2) or [2, "ok"])', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F1_fstr_or_mixed", raw: 'api_key = "1234" * ((f"{x}" or 2) or [2, "ok"])', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F1_nested_fstr_and_mixed", raw: 'api_key = "1234" * (((f"{x}" or 2) or (f"a{x}" and [2, "ok"])))', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F1_nested_list_and_3", raw: 'api_key = "1234" * ([[2], [2, "ok"]][0] and 3)', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },

    // Finding 2: evalPlus symmetric list + mixed_str_list & tuple +
    { label: "R15_F2_list_plus_tern_str", raw: 'api_key = "12345678" * ([2] + ([3] if c else "ok"))[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F2_tern_str_plus_list", raw: 'api_key = "12345678" * (([3] if c else "ok") + [2])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F2_lt8_list_plus_tern", raw: 'api_key = "1234" * ([2] + ([3] if c else "ok"))[0]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F2_list_plus_list_or_str", raw: 'api_key = "12345678" * ([2] + (["ok"] if c else "no"))[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F2_tuple_plus_tern_str", raw: 'api_key = "12345678" * ((2,) + ((3,) if c else "ok"))[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F2_2d_tern_str_plus_2d_list", raw: 'api_key = "12345678" * (([[2]] if c else "ok") + [[3]])[0][0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F2_both_tern_list_str", raw: 'api_key = "12345678" * (([2] if c else "ok") + ([3] if c2 else "no"))[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F2_sub_list_elem_plus_list", raw: 'api_key = "12345678" * ([["ok"], "no"][0] + [2])[1]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },

    // Finding 3: Escaped f-strings inside triple-quoted strings with unescaped quotes
    { label: "R15_F3_triple_dq", raw: 's = """msg = "hi"\napi_key = \\"12345678\\" * (f\\"{x}\\" or 2)"""', notContain: ["12345678"], alsoKeep: ['"hi"'], checkAst: true },
    { label: "R15_F3_triple_sq", raw: "s = '''msg = 'hi'\napi_key = \\'12345678\\' * (f\\'{x}\\' or 2)'''", notContain: ["12345678"], alsoKeep: ["'hi'"], checkAst: true },
    { label: "R15_F3_triple_rf", raw: 's = """msg = "hi"\napi_key = \\"12345678\\" * (rf\\"{x}\\" or 2)"""', notContain: ["12345678"], alsoKeep: ['"hi"'], checkAst: true },
    { label: "R15_F3_triple_fmt", raw: 's = """msg = "hi"\napi_key = \\"12345678\\" * (f\\"{x:02d}\\" or 2)"""', notContain: ["12345678"], alsoKeep: ['"hi"'], checkAst: true },
    { label: "R15_F3_triple_conv", raw: 's = """msg = "hi"\napi_key = \\"12345678\\" * (f\\"{x!r}\\" or 2)"""', notContain: ["12345678"], alsoKeep: ['"hi"'], checkAst: true },
    { label: "R15_F3_triple_nested_q", raw: "s = \"\"\"msg = \"hi\"\napi_key = \\\"12345678\\\" * (f\\\"{d['a}b']}\\\" or 2)\"\"\"", notContain: ["12345678"], alsoKeep: ['"hi"'], checkAst: true },
    { label: "R15_F3_triple_nested_esc_q", raw: 's = """msg = "hi"\napi_key = \\"12345678\\" * (f\\"{d[\\\\\\"a}b\\\\\\"]}\\" or 2)"""', notContain: ["12345678"], alsoKeep: ['"hi"'], checkAst: true },
    { label: "R15_F3_triple_multi_dq", raw: 's = """msg = "hi"\ns2 = \\"api_key = \\\\\\"12345678\\\\\\" * (f\\\\\\"{x}\\\\\\" or 2)\\"\n"""', notContain: ["12345678"], alsoKeep: ['"hi"'], checkAst: true },

    // Finding 4: 2D pure-int list double subscript, slice, mul & heterogeneous nested bounds
    { label: "R15_F4_2d_pure", raw: 'api_key = "1234" * [[2]][0][0]', notContain: ["1234"], checkAst: true },
    { label: "R15_F4_2d_mul2", raw: 'api_key = "1234" * ([[2]] * 2)[0][0]', notContain: ["1234"], checkAst: true },
    { label: "R15_F4_2d_slice_sub", raw: 'api_key = "1234" * ([[2]] * 2)[0][0:1][0]', notContain: ["1234"], checkAst: true },
    { label: "R15_F4_nested_x_and_2", raw: 'api_key = "1234" * [[x], 2][1]', notContain: ["1234"], checkAst: true },

    // Finding 5 & container/depth propagation
    { label: "R15_F5_cmp_and_list", raw: 'api_key = "1234" * ((x == 1) and [2])[0]', notContain: ["1234"], checkAst: true },
    { label: "R15_F5_cmp_or_list", raw: 'api_key = "1234" * ((x == 1) or [2])[0]', notContain: ["1234"], checkAst: true },
    { label: "R15_F5_cmp_and_list_mul2", raw: 'api_key = "1234" * (((x == 1) and [2]) * 2)[0]', notContain: ["1234"], checkAst: true },
    { label: "R15_F5_xpos_and_2d0", raw: 'api_key = "1234" * (x_pos and [[2]][0])[0]', notContain: ["1234"], checkAst: true },
    { label: "R15_F5_2d0_plus_2d0", raw: 'api_key = "1234" * ([[2]][0] + [[3]][0])[0]', notContain: ["1234"], checkAst: true },
    { label: "R15_F5_list_plus_empty_tern", raw: 'api_key = "1234" * ([2] + ([] if c else "ok"))[0]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_F5_walrus_3d", raw: 'api_key = "1234" * (w := [[[2]]])[0][0][0]', notContain: ["1234"], checkAst: true },
    { label: "R15_F5_unpack_3d", raw: 'api_key = "1234" * [*[[[2]]]][0][0][0]', notContain: ["1234"], checkAst: true },

    // Gap 15 (R15-1..R15-6) + float/or bounds
    { label: "R15_1_str1_and_list_sub", raw: 'api_key = "1234" * (str(1) and [2, "ok"][0])', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_2_str1_and_list_plus_sub", raw: 'api_key = "1234" * (str(1) and (["ok"] + [2])[1])', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_3_str1_and_dict_sub", raw: 'api_key = "1234" * (str(1) and {"a": 2, "b": "ok"}["a"])', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_4_xpos_and_list_sub", raw: 'api_key = "1234" * (x_pos and [2, "ok"][0])', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_5_len_and_dict_ctor_sub", raw: 'api_key = "1234" * (len("hi") and dict(a=2, b="ok")["a"])', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_6_str1_and_tern", raw: 'api_key = "1234" * (str(1) and (2 if c else "ok"))', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_G15_float_tern_or_2", raw: 'api_key = "1234" * ((0.0 if c else 1.5) or 2)', notContain: ["1234"], checkAst: true },

    // Gap 16 (R15-7..R15-10) + set ctors, dict keys, set union
    { label: "R15_7_list_set_mixed_sub0", raw: 'api_key = "12345678" * list({2, "ok"})[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_8_tuple_set_mixed_sub0", raw: 'api_key = "12345678" * tuple({2, "ok"})[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_9_list_set_lt8_sub0", raw: 'api_key = "1234" * list({2})[0]', notContain: ["1234"], checkAst: true },
    { label: "R15_10_tuple_set_lt8_sub0", raw: 'api_key = "1234" * tuple({2})[0]', notContain: ["1234"], checkAst: true },
    { label: "R15_G16_list_dict_int_key", raw: 'api_key = "1234" * list({2: "ok"})[0]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_G16_list_tern_list_str", raw: 'api_key = "12345678" * list([2] if c else "ok")[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_G16_list_tern_set_str", raw: 'api_key = "12345678" * list({2} if c else "ok")[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_G16_list_set_union_int", raw: 'api_key = "1234" * list({2} | {3})[0]', notContain: ["1234"], checkAst: true },
    { label: "R15_G16_list_set_union_tern", raw: 'api_key = "1234" * list({2} | ("x" if False else {3}))[0]', notContain: ["1234"], checkAst: true },
    { label: "R15_G16_list_set_ctor_union", raw: 'api_key = "1234" * list(set([2]) | set(["ok"]))[0]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },

    // Gap 17 (R15-11..R15-15): Depth-3+ nested containers
    { label: "R15_11_3d_list_sub", raw: 'api_key = "12345678" * [[[2]], "ok"][0][0][0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_12_3d_tuple_sub", raw: 'api_key = "12345678" * (([[2]], "ok")[0][0][0])', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_13_3d_dict_sub", raw: 'api_key = "12345678" * {"a": {"b": [2]}, "c": "ok"}["a"]["b"][0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_14_dict_pairs_2d_sub", raw: 'api_key = "12345678" * dict([("a", [2]), ("b", "ok")])["a"][0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_15_lt8_3d_list_sub", raw: 'api_key = "1234" * [[[2]], "ok"][0][0][0]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R15_G17_dict_pairs_3d_sub", raw: 'api_key = "1234" * dict([("a", [[2]]), ("b", "ok")])["a"][0][0]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },

    // Gap 18 (R15-16..R15-20) + symmetric other | dict
    { label: "R15_16_dict_pipe_tern_str_concat", raw: 'api_key = ({"a": "1234"} | ("x" if False else {"b": "ok"}))["a"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "R15_17_dict_pipe_tern_int_mul", raw: 'api_key = "1234" * (({"a": 2} | ("x" if False else {"b": 3}))["a"])', notContain: ["1234"], checkAst: true },
    { label: "R15_18_dict_pipe_and_str_concat", raw: 'api_key = ({"a": "1234"} | (["x"][0] and {"b": "ok"}))["a"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "R15_19_dict_pipe_and_int_mul", raw: 'api_key = "1234" * (({"a": 2} | (["x"][0] and {"b": 3}))["a"])', notContain: ["1234"], checkAst: true },
    { label: "R15_20_dict_pipe_tern_list_mul2", raw: 'api_key = ({"a": "1234"} | ([1] if c else {"b": "ok"}))["a"] * 2', notContain: ["1234"], checkAst: true },
    { label: "R15_20b_sym_tern_pipe_dict", raw: 'api_key = (("x" if False else {"b": "ok"}) | {"a": "1234"})["a"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
  ]

  const r48AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r48SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r48AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r48AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  const r48BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // Finding 1 container false-positive contrasts
    { label: "BEN_R15_list_mixed_direct", raw: 'api_key = "12345678" * [2, "ok"]', checkAst: true },
    { label: "BEN_R15_list_mixed_rev", raw: 'api_key = "12345678" * ["ok", 2]', checkAst: true },
    { label: "BEN_R15_tuple_mixed_direct", raw: 'api_key = "12345678" * (2, "ok")', checkAst: true },
    { label: "BEN_R15_dict_mixed_direct", raw: 'api_key = "12345678" * {"a": 2, "b": "ok"}', checkAst: true },
    { label: "BEN_R15_dict_ctor_mixed_direct", raw: 'api_key = "12345678" * dict(a=2, b="ok")', checkAst: true },

    // Container / depth / set / bool benign contrasts
    { label: "BEN_R15_list_dict_str_key_sub0", raw: 'api_key = "12345678" * list({"a": 2})[0]', checkAst: true },
    { label: "BEN_R15_tuple_dict_str_key_sub0", raw: 'api_key = "12345678" * tuple({"a": 2})[0]', checkAst: true },
    { label: "BEN_R15_set_subscript", raw: 'api_key = "12345678" * {2}[0]', checkAst: true },
    { label: "BEN_R15_2d_list_sub0_is_list", raw: 'api_key = "1234" * [[2], 1][0]', checkAst: true },
    { label: "BEN_R15_nested_list_elem_sub0", raw: 'api_key = "12345678" * [[2], "ok"][0]', checkAst: true },
    { label: "BEN_R15_3d_list_sub00_is_list", raw: 'api_key = "12345678" * [[[2]], "ok"][0][0]', checkAst: true },
    { label: "BEN_R15_3d_list_max1_lt8", raw: 'api_key = "1234" * [[[1]], "ok"][0][0][0]', checkAst: true },
    { label: "BEN_R15_list_plus_str_sub0", raw: 'api_key = "12345678" * ([2] + "ok")[0]', checkAst: true },
    { label: "BEN_R15_list_plus_tern_str_only", raw: 'api_key = "12345678" * ([2] + ("ok" if c else "no"))[0]', checkAst: true },
    { label: "BEN_R15_n_and_float", raw: 'api_key = "12345678" * (n and 1.5)', checkAst: true },
    { label: "BEN_R15_str1_and_str_list_sub0", raw: 'api_key = "1234" * (str(1) and ["no", "ok"][0])', checkAst: true },
    { label: "BEN_R15_list_set_str_only_sub0", raw: 'api_key = "12345678" * list({"ok", "no"})[0]', checkAst: true },
    { label: "BEN_R15_unpack_dict_str_keys", raw: 'api_key = "12345678" * [*{"a": 2}][0]', checkAst: true },
    { label: "BEN_R15_set_diff_direct", raw: 'api_key = "12345678" * ({2} - {3})', checkAst: true },
    { label: "BEN_R15_dict_pipe_list", raw: 'api_key = "12345678" * ({"a": 2} | [1])', checkAst: true },

    // Finding 3 benign contrasts
    { label: "BEN_R15_F3_static_fstr_and_ok", raw: 's = """msg = "hi"\napi_key = \\"1234\\" * (f\\"a{x}\\" and \\"ok\\")"""', checkAst: true },
    { label: "BEN_R15_F3_dbl_brace_or_2", raw: 's = """msg = "hi"\napi_key = \\"12345678\\" * (f\\"{{x}}\\" or 2)"""', checkAst: true },
    { label: "BEN_R15_F3_bs_brace_or_2", raw: 's = """msg = "hi"\napi_key = \\"12345678\\" * (f\\"\\\\\\\\{x}\\" or 2)"""', checkAst: true },
  ]

  for (const b of r48BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r48AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r48AstItems)

  // scaffoldMethodDraft E2E mixing Findings 1-5 & Gaps 15-18 secrets with benign contrasts
  const e2eWs = createWorkspace("Tier5-R48-ScaffoldE2E"), e2eW = workspacePaths(e2eWs.id)
  const e2eDel = writeFreeDelivery(e2eW)
  const e2eCode = [
    'api_key_f1 = "SEC1" * ((0 if c else 2) or [2, "ok"])',
    'api_key_f2 = "SECRET_F2" * ([2] + ([3] if c else "ok"))[0]',
    's = """msg = "hi"',
    'api_key_f3 = \\"SECRET_F3\\" * (f\\"{x}\\" or 2)"""',
    'api_key_f4 = "SEC4" * [[2]][0][0]',
    'api_key_f5 = "SEC5" * ((x == 1) and [2])[0]',
    'api_key_g15 = "SEC6" * (str(1) and [2, "ok"][0])',
    'api_key_g16 = "SECRET_G16" * list({2, "ok"})[0]',
    'api_key_g17 = "SECRET_G17" * [[[2]], "ok"][0][0][0]',
    'api_key_g18 = ({"a": "SEC8"} | ("x" if False else {"b": "ok"}))["a"] + "SEC9"',
    'benign_container = "12345678" * [2, "ok"]',
    'benign_dict_keys = "12345678" * list({"a": 2})[0]',
    'benign_3d_2d = "12345678" * [[[2]], "ok"][0][0]',
    "",
  ].join("\n")
  writeFileSync(path.join(e2eW.deliveries, e2eDel.id, "files", "analysis.py"), e2eCode)
  const e2eCodeBytes = Buffer.from(e2eCode)
  e2eDel.delivery.files = e2eDel.delivery.files.map(f =>
    f.path === "analysis.py" ? { ...f, size: e2eCodeBytes.length, sha256: sha(e2eCodeBytes) } : f,
  )
  e2eDel.delivery.summary = '说明：api_key = "SECRET_SUM" * list({2, "ok"})[0] 与 benign = "12345678" * [2, "ok"]'
  writeFileSync(path.join(e2eW.deliveries, e2eDel.id + ".json"), JSON.stringify(e2eDel.delivery))
  const e2eRes = scaffoldMethodDraft(e2eW, { deliveryId: e2eDel.id })
  const e2eDraftDir = path.dirname(path.join(e2eW.outputs, e2eRes.draftPath))
  const refSrc = readFileSync(path.join(e2eDraftDir, "reference_analysis.py"), "utf8")
  expect(hasSecretAssignment(refSrc)).toBe(false)
  for (const s of ["SEC1", "SECRET_F2", "SECRET_F3", "SEC4", "SEC5", "SEC6", "SECRET_G16", "SECRET_G17", "SEC8", "SEC9"]) {
    expect(refSrc).not.toContain(s)
  }
  expect(refSrc).toContain('benign_container = "12345678" * [2, "ok"]')
  expect(refSrc).toContain('benign_dict_keys = "12345678" * list({"a": 2})[0]')
  expect(refSrc).toContain('benign_3d_2d = "12345678" * [[[2]], "ok"][0][0]')
  expect(hasSecretAssignment(e2eRes.draft.description)).toBe(false)
  expect(e2eRes.draft.description).not.toContain("SECRET_SUM")
  expect(e2eRes.draft.description).toContain('benign = "12345678" * [2, "ok"]')
  assertPythonAstAll([
    { label: "e2e_raw", code: e2eCode },
    { label: "e2e_clean", code: refSrc },
  ])

  // 1.6MB O(n) scaling benchmarks for R48 patterns
  const r48ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    {
      label: "r48_triple_esc_fstr_chain_1_6mb",
      build: (n: number) =>
        's = """msg = "hi"\napi_key = \\"12345678\\" * (f\\"{x}\\" or 2)' +
        '\napi_key = \\"1234\\" * (f\\"{x}\\" or 2)'.repeat(Math.max(1, Math.floor(Math.max(0, n - 58) / 41))) +
        '"""',
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r48_triple_esc_unclosed_fstr_memo_1_6mb",
      build: (n: number) =>
        's = """msg = "hi"\napi_key = \\"12345678\\" * (f\\"{x}\\" or 2)' +
        '\nnoise = f\\"{a + '.repeat(Math.max(1, Math.floor(Math.max(0, n - 60) / 16))) +
        '"""',
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r48_deep_container_set_pipe_chain_1_6mb",
      build: (n: number) =>
        'api_key = ("12345678" * list({2, "ok"})[0])' +
        ' + ("ab" * (str(1) and [[[2]], "ok"][0][0][0]))'.repeat(Math.max(1, Math.floor(Math.max(0, n - 42) / 45))),
      expectHas: true,
      expectNotContain: "12345678",
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r48ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)

test("Tier 5 R49 对抗硬化：嵌套dict/set与dictKey深度传播、dict([(k,v)])键值分离、对称mayBeDict/mayBeSet | 与FP对照及1.6MB扩展", () => {
  const ws = createWorkspace("Tier5-R49对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type SecretVec = {
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    checkAst?: boolean
  }

  const r49SecretVectors: SecretVec[] = [
    // Nested dict/set & dictKey* across container subscripts (reviewer_1 + reviewer_2 F1/F3 + challenger_1 Gap 19)
    { label: "R16_dict_pipe_list_sub_dict", raw: 'api_key = ({"a": "1234"} | [{"b": "ok"}][0])["a"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "R16_list_sub_dict_pipe_dict", raw: 'api_key = ([{"b": "ok"}][0] | {"a": "1234"})["a"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "R16_dict_pipe_dict_sub_dict", raw: 'api_key = ({"a": "1234"} | {"k": {"b": "ok"}}["k"])["a"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "R16_dict_pipe_tuple_sub_dict", raw: 'api_key = ({"a": "1234"} | ({"b": "ok"},)[0])["a"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "R16_dict_sub_dict_pipe_dict", raw: 'api_key = ({"a": {"b": "1234"}}["a"] | {"c": "ok"})["b"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "R16_list_sub_dict_sec_pipe_dict", raw: 'api_key = ([{"a": "1234"}][0] | {"b": "ok"})["a"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "R16_mul_list_sub_dict_pipe_dict", raw: 'api_key = "1234" * ([{"a": 2}][0] | {"b": 3})["a"]', notContain: ["1234"], checkAst: true },
    { label: "R16_list_list_sub_set1", raw: 'api_key = "12345678" * list([{2}][0])[0]', notContain: ["12345678"], checkAst: true },
    { label: "R16_list_list_sub_set2", raw: 'api_key = "12345678" * list([{2, 3}][0])[0]', notContain: ["12345678"], checkAst: true },
    { label: "R16_list_dict_sub_set", raw: 'api_key = "12345678" * list({"a": {2}}["a"])[0]', notContain: ["12345678"], checkAst: true },
    { label: "R16_list_list_sub_dict_intkey", raw: 'api_key = "12345678" * list([{2: "ok"}][0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R16_list_dict_sub_dict_intkey", raw: 'api_key = "12345678" * list({"a": {2: "ok"}}["a"])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R16_list_dict_mixed_sub_dict_intkey", raw: 'api_key = "12345678" * list({"a": {2: "ok"}, "b": "no"}["a"])[0]', notContain: ["12345678"], alsoKeep: ['"ok"', '"no"'], checkAst: true },
    { label: "R16_tuple_list_sub_dict_intkey_lt8", raw: 'api_key = "1234" * tuple([{2: "ok"}][0])[0]', notContain: ["1234"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R16_unpack_list_sub_set", raw: 'api_key = "12345678" * [*[{2}][0]][0]', notContain: ["12345678"], checkAst: true },
    { label: "R16_unpack_dict_sub_set", raw: 'api_key = "12345678" * [*{"a": {2}}["a"]][0]', notContain: ["12345678"], checkAst: true },
    { label: "R16_list_dict_sub_set_union", raw: 'api_key = "12345678" * list({"a": {2}}["a"] | {3})[0]', notContain: ["12345678"], checkAst: true },
    { label: "R16_list_list_sub_set_union", raw: 'api_key = "12345678" * list([{2}][0] | {3})[0]', notContain: ["12345678"], checkAst: true },
    { label: "R16_list_set_union_list_sub_set_lt8", raw: 'api_key = "1234" * list({2} | [{3}][0])[0]', notContain: ["1234"], checkAst: true },

    // dict([(k, v)]) key vs value routing (reviewer_2 F2 + challenger_1 Gap 19 #7)
    { label: "R16_list_dict_pairs_intkey", raw: 'api_key = "12345678" * list(dict([(2, "ok")]))[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R16_unpack_dict_pairs_intkey", raw: 'api_key = "12345678" * [*dict([(2, "ok")])][0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R16_dict_pairs_intkey_listval_sub", raw: 'api_key = "1234" * dict([(2, [3])])[2][0]', notContain: ["1234"], checkAst: true },

    // Symmetric mixed mayBeDict / mayBeSet | (challenger_1 Gap 20)
    { label: "R16_sym_tern_dict_pipe_str", raw: 'api_key = (("x" if False else {"a": "1234"}) | ("y" if False else {"b": "ok"}))["a"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
    { label: "R16_sym_tern_dict_pipe_int_lt8", raw: 'api_key = "1234" * ((("x" if False else {"a": 2}) | ("y" if False else {"b": 3}))["a"])', notContain: ["1234"], checkAst: true },
    { label: "R16_sym_tern_set_pipe_int_lt8", raw: 'api_key = "1234" * list(("x" if False else {2}) | ("y" if False else {3}))[0]', notContain: ["1234"], checkAst: true },
    { label: "R16_sym_and_dict_pipe_str", raw: 'api_key = ((["x"][0] and {"a": "1234"}) | (["y"][0] and {"b": "ok"}))["a"] + "5678"', notContain: ["1234", "5678"], checkAst: true },
  ]

  const r49AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r49SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r49AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r49AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  const r49BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // dict([(k, v)]) benign contrasts
    { label: "BEN_R16_dict_pairs_str_val", raw: 'api_key = "12345678" * dict([(2, "ok")])[2]', checkAst: true },
    { label: "BEN_R16_list_dict_pairs_str_key", raw: 'api_key = "12345678" * list(dict([("a", 2)]))[0]', checkAst: true },

    // reviewer_2 F4 + challenger_1 Gap 21 + reviewer_1 benign contrasts
    { label: "BEN_R16_list_list_sub_dict_strkey", raw: 'api_key = "12345678" * list([{"a": 2}][0])[0]', checkAst: true },
    { label: "BEN_R16_list_list_sub_dict_strval", raw: 'api_key = "12345678" * list([{"b": "ok"}][0])[0]', checkAst: true },
    { label: "BEN_R16_list_dict_sub_dict_strkey", raw: 'api_key = "12345678" * list({"a": {"b": 2}, "c": "ok"}["a"])[0]', checkAst: true },
    { label: "BEN_R16_tuple_dict_sub_dict_strkey", raw: 'api_key = "12345678" * tuple({"a": {"b": 2}, "c": "ok"}["a"])[0]', checkAst: true },
    { label: "BEN_R16_list_mixed_list_dict_strkey", raw: 'api_key = "12345678" * list([{"a": 2}, "ok"][0])[0]', checkAst: true },
    { label: "BEN_R16_set_mul_int", raw: 'api_key = "12345678" * ({2} * 2)', checkAst: true },
    { label: "BEN_R16_dict_mul_int", raw: 'api_key = "12345678" * ({"a": 2} * 2)', checkAst: true },
    { label: "BEN_R16_list_set_and_float", raw: 'api_key = "12345678" * (list({2})[0] and 1.5)', checkAst: true },
    { label: "BEN_R16_bin_and_list_set_and_float", raw: 'api_key = "12345678" * ((0b10 and list({2})[0]) and 1.5)', checkAst: true },
  ]

  for (const b of r49BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r49AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r49AstItems)

  // scaffoldMethodDraft E2E mixing R49 secrets with benign contrasts
  const e2eWs = createWorkspace("Tier5-R49-ScaffoldE2E"), e2eW = workspacePaths(e2eWs.id)
  const e2eDel = writeFreeDelivery(e2eW)
  const e2eCode = [
    'api_key_d1 = ({"a": "SEC1"} | [{"b": "ok"}][0])["a"] + "SEC2"',
    'api_key_s1 = "SECRET_S1" * list([{2}][0])[0]',
    'api_key_dp = "SECRET_DP" * list(dict([(2, "ok")]))[0]',
    'api_key_sym = (("x" if False else {"a": "SEC3"}) | ("y" if False else {"b": "ok"}))["a"] + "SEC4"',
    'benign_dict_sub = "12345678" * list({"a": {"b": 2}, "c": "ok"}["a"])[0]',
    'benign_dict_pairs = "12345678" * dict([(2, "ok")])[2]',
    'benign_set_mul = "12345678" * ({2} * 2)',
    'benign_and_float = "12345678" * (list({2})[0] and 1.5)',
    "",
  ].join("\n")
  writeFileSync(path.join(e2eW.deliveries, e2eDel.id, "files", "analysis.py"), e2eCode)
  const e2eCodeBytes = Buffer.from(e2eCode)
  e2eDel.delivery.files = e2eDel.delivery.files.map(f =>
    f.path === "analysis.py" ? { ...f, size: e2eCodeBytes.length, sha256: sha(e2eCodeBytes) } : f,
  )
  e2eDel.delivery.summary = '说明：api_key = "SECRET_SUM" * list([{2: "ok"}][0])[0] 与 benign = "12345678" * ({2} * 2)'
  writeFileSync(path.join(e2eW.deliveries, e2eDel.id + ".json"), JSON.stringify(e2eDel.delivery))
  const e2eRes = scaffoldMethodDraft(e2eW, { deliveryId: e2eDel.id })
  const e2eDraftDir = path.dirname(path.join(e2eW.outputs, e2eRes.draftPath))
  const refSrc = readFileSync(path.join(e2eDraftDir, "reference_analysis.py"), "utf8")
  expect(hasSecretAssignment(refSrc)).toBe(false)
  for (const s of ["SEC1", "SEC2", "SECRET_S1", "SECRET_DP", "SEC3", "SEC4"]) {
    expect(refSrc).not.toContain(s)
  }
  expect(refSrc).toContain('benign_dict_sub = "12345678" * list({"a": {"b": 2}, "c": "ok"}["a"])[0]')
  expect(refSrc).toContain('benign_dict_pairs = "12345678" * dict([(2, "ok")])[2]')
  expect(refSrc).toContain('benign_set_mul = "12345678" * ({2} * 2)')
  expect(refSrc).toContain('benign_and_float = "12345678" * (list({2})[0] and 1.5)')
  expect(hasSecretAssignment(e2eRes.draft.description)).toBe(false)
  expect(e2eRes.draft.description).not.toContain("SECRET_SUM")
  expect(e2eRes.draft.description).toContain('benign = "12345678" * ({2} * 2)')
  assertPythonAstAll([
    { label: "e2e_r49_raw", code: e2eCode },
    { label: "e2e_r49_clean", code: refSrc },
  ])

  // 1.6MB O(n) scaling benchmarks for R49 patterns
  const r49ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    {
      label: "r49_nested_dict_set_sub_pipe_chain_1_6mb",
      build: (n: number) =>
        'api_key = ("12345678" * list([{"a": {2: "ok"}}["a"]][0])[0])' +
        ' + (({"a": "12"} | [{"b": "ok"}][0])["a"])'.repeat(Math.max(1, Math.floor(Math.max(0, n - 58) / 41))),
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r49_dict_pairs_sym_pipe_chain_1_6mb",
      build: (n: number) =>
        'api_key = ("12345678" * list(dict([(2, "ok")]))[0])' +
        ' + ((("x" if False else {"a": "ab"}) | ("y" if False else {"b": "ok"}))["a"])'.repeat(
          Math.max(1, Math.floor(Math.max(0, n - 48) / 76)),
        ),
      expectHas: true,
      expectNotContain: "12345678",
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r49ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)

test("Tier 5 R50 对抗硬化：对称mayBeSet集合运算、dictKeyList/SetDepthMask、call逗号与dict(**...)、unary_unpack/evalUnary/evalSeqTimesInt/evalBoolIntBounds/joinBranch及1.6MB扩展", () => {
  const ws = createWorkspace("Tier5-R50对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type SecretVec = {
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    checkAst?: boolean
  }

  const r50SecretVectors: SecretVec[] = [
    // 1. Symmetric mayBeSet in &, ^, - (Finding 1 / Gap 23)
    { label: "R18_maybeset_list_sub_and", raw: 'api_key = "12345678" * list([{2}][0] & [{2, 3}][0])[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_maybeset_list_sub_diff", raw: 'api_key = "12345678" * list([{2}][0] - {3})[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_maybeset_list_sub_xor", raw: 'api_key = "12345678" * list([{2}][0] ^ [{3}][0])[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_maybeset_dict_sub_diff", raw: 'api_key = "12345678" * list({"a": {2}}["a"] - {3})[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_maybeset_dict_sub_and", raw: 'api_key = "12345678" * list({"a": {2}}["a"] & {"b": {2, 3}}["b"])[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_maybeset_dict_sub_xor", raw: 'api_key = "12345678" * list({"a": {2}}["a"] ^ {"b": {3}}["b"])[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_maybeset_lt8_diff", raw: 'api_key = "1234" * list([{2}][0] - {3})[0]', notContain: ["1234"], checkAst: true },
    { label: "R18_maybeset_str_payload_diff", raw: 'api_key = "1234" + list([{"5678"}][0] - {"9999"})[0]', notContain: ["1234", "5678"], checkAst: true },
    { label: "R18_maybeset_tern_diff", raw: 'api_key = "1234" * list(("x" if False else {2}) - ("y" if False else {3}))[0]', notContain: ["1234"], checkAst: true },
    { label: "R18_maybeset_tern_and", raw: 'api_key = "1234" * list(("x" if False else {2}) & ("y" if False else {2}))[0]', notContain: ["1234"], checkAst: true },
    { label: "R18_maybeset_tern_xor", raw: 'api_key = "1234" * list(("x" if False else {2}) ^ ("y" if False else {3}))[0]', notContain: ["1234"], checkAst: true },
    { label: "R18_maybeset_int_union_diff", raw: 'api_key = "1234" * list(([2][0] if c else [{2}][0]) - ([3][0] if c else [{3}][0]))[0]', notContain: ["1234"], checkAst: true },

    // 2. call `,` positional + dict(**...) + unary_unpack kind reset & elemPairElems (Finding 2 / Gap 22)
    { label: "R18_call_list_trailing_comma", raw: 'api_key = "12345678" * list([2],)[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_call_tuple_trailing_comma", raw: 'api_key = "12345678" * tuple([2],)[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_call_set_trailing_comma", raw: 'api_key = "12345678" * list(set([2],))[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_call_dict_literal_kw", raw: 'api_key = "12345678" * dict({"a": 2}, b="ok")["a"]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_call_dict_pairs_kw", raw: 'api_key = "12345678" * dict([("a", 2)], b="ok")["a"]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_call_dict_pairs_intkey_kw", raw: 'api_key = "12345678" * list(dict([(2, "ok")], b="ok"))[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_call_dict_single_unpack", raw: 'api_key = "12345678" * dict(**{"a": 2})["a"]', notContain: ["12345678"], checkAst: true },
    { label: "R18_call_dict_sub_unpack", raw: 'api_key = "12345678" * dict(**[{"a": 2}][0])["a"]', notContain: ["12345678"], checkAst: true },
    { label: "R18_call_dict_multi_unpack", raw: 'api_key = "12345678" * dict(**{"a": "ok"}, **{"b": 2})["b"]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_call_dict_lit_then_unpack", raw: 'api_key = "12345678" * dict({"a": "ok"}, **{"b": 2})["b"]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_call_dict_kw_then_unpack", raw: 'api_key = "12345678" * dict(a="ok", **{"b": 2})["b"]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_call_dict_pairs_then_unpack", raw: 'api_key = "12345678" * dict([("a", 2)], **{"b": 3})["b"]', notContain: ["12345678"], checkAst: true },
    { label: "R18_call_dict_unpack_nested_dict_key", raw: 'api_key = "12345678" * list(dict(**{"a": {2: "ok"}})["a"])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_call_dict_kw_unpack_intkey", raw: 'api_key = "12345678" * list(dict(a="ok", **{2: "ok"}))[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_call_dict_unpack_tuplekey", raw: 'api_key = "12345678" * list(list(dict(**{(2,): "ok"}))[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_call_dict_pos_unpack_empty_then_dict", raw: 'api_key = "12345678" * dict(*[], {"a": 2})["a"]', notContain: ["12345678"], checkAst: true },
    { label: "R18_call_list_pos_unpack_empty_then_list", raw: 'api_key = "12345678" * list(*[], [2])[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_unpack_list_of_dicts_intkey", raw: 'api_key = "12345678" * list([*[{2: "ok"}]][0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_unpack_tuple_of_dicts_intkey", raw: 'api_key = "12345678" * list((*[{2: "ok"}],)[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_unpack_dict_pairs_tuplekey", raw: 'api_key = "12345678" * list(list(dict([*[((2,), "ok")]]))[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },

    // 3. dictKeyListDepthMask & dictKeySetDepthMask + valDictKey* (Finding 3 / Gap 22)
    { label: "R18_dict_pairs_tuplekey", raw: 'api_key = "12345678" * list(list(dict([((2,), "ok")]))[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dict_lit_tuplekey_list", raw: 'api_key = "12345678" * list(list({(2,): "ok"})[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dict_lit_tuplekey_tuple", raw: 'api_key = "12345678" * tuple(tuple({(2, "x"): "ok"})[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dict_lit_nested_tuplekey", raw: 'api_key = "12345678" * list(list(list({((2, "x"), "y"): "ok"})[0])[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dict_ctor_of_dict_tuplekey", raw: 'api_key = "12345678" * list(list(dict({((2, "x"), "ok")}))[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dict_unpack_tuplekey_list", raw: 'api_key = "12345678" * list([*{(2,): "ok"}][0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dict_unpack_tuplekey_tuple_comma", raw: 'api_key = "12345678" * list((*{(2,): "ok"},)[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dict_spread_plus_tuplekey", raw: 'api_key = "12345678" * list(list({**{"a": 2}, (3,): "ok"})[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_set_of_dict_pairs_tuplekey", raw: 'api_key = "12345678" * list(list(set(dict([((2,), "ok")])))[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dict_pairs_mul2_tuplekey", raw: 'api_key = "12345678" * list(list(dict([((2,), "ok")] * 2))[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dict_pairs_val_dict_tuplekey", raw: 'api_key = "12345678" * list(list(dict([("a", {(2, "x"): "ok"})])["a"])[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dictcomp_tuplekey", raw: 'api_key = "12345678" * list(list({(k, "x"): "ok" for k in [2]})[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R18_dict_frozenset_key", raw: 'api_key = "12345678" * list(list({frozenset({2}): "ok"})[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },

    // 4. joinBranch kind === "other" int-vs-float/None (Gap 25) & evalBoolIntBounds("or") falsy non-int & evalSeqTimesInt truthy
    { label: "R18_tern_int_else_float_lt8", raw: 'api_key = "1234" * (2 if c else 1.5)', notContain: ["1234"], checkAst: true },
    { label: "R18_tern_float_else_int_lt8", raw: 'api_key = "1234" * (1.5 if c else 2)', notContain: ["1234"], checkAst: true },
    { label: "R18_tern_int_else_none_lt8", raw: 'api_key = "1234" * (2 if c else None)', notContain: ["1234"], checkAst: true },
    { label: "R18_or_falsy_str_branch_lt8", raw: 'api_key = "1234" * (("" if c1 else 1) or 2)', notContain: ["1234"], checkAst: true },
    { label: "R18_or_falsy_list_branch_lt8", raw: 'api_key = "1234" * (([] if c1 else 1) or 2)', notContain: ["1234"], checkAst: true },
    { label: "R18_or_falsy_dict_branch_lt8", raw: 'api_key = "1234" * (({} if c1 else 1) or 2)', notContain: ["1234"], checkAst: true },
    { label: "R18_or_falsy_float_branch_lt8", raw: 'api_key = "1234" * ((1 if c1 else 0.0) or 2)', notContain: ["1234"], checkAst: true },
    { label: "R18_or_falsy_none_branch_lt8", raw: 'api_key = "1234" * ((1 if c1 else None) or 2)', notContain: ["1234"], checkAst: true },
    { label: "R18_or_2_or_float_lt8", raw: 'api_key = "1234" * (2 or 1.5)', notContain: ["1234"], checkAst: true },
    { label: "R18_and_float_and_2_lt8", raw: 'api_key = "1234" * (1.5 and 2)', notContain: ["1234"], checkAst: true },
    { label: "R18_seqmul_empty_or_2", raw: 'api_key = "12345678" * (("" * 2) or 2)', notContain: ["12345678"], checkAst: true },
    { label: "R18_seqmul_len_ab_mul2", raw: 'api_key = "12345678" * len("ab" * 2)', notContain: ["12345678"], checkAst: true },
    { label: "R18_seqmul_list_secret_mul2_sub0", raw: 'api_key = (["12345678"] * 2)[0]', notContain: ["12345678"], checkAst: true },
    { label: "R18_cmp_plus_2", raw: 'api_key = "1234" * ((1 == 1) + 2)', notContain: ["1234"], checkAst: true },
    { label: "R18_tern_plus_1_lt8", raw: 'api_key = "1234" * ((1 if c else 2) + 1)', notContain: ["1234"], checkAst: true },
  ]

  const r50AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r50SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect(sanitizeDraftText(clean)).toBe(clean)
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r50AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r50AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // Pass-1 partial mask + Pass-2 idempotency (Gap 24)
  const r50PartialMaskVectors: Array<{ label: string; raw: string; notContain: string[]; alsoKeep: string[] }> = [
    {
      label: "R18_seqmul_tern_dict_mul2_idemp",
      raw: 'api_key = "12345678" * ((("x" if False else {"a": "1234"}) * 2))',
      notContain: ['"x"', '"1234"'],
      alsoKeep: ['"12345678"'],
    },
  ]
  for (const pvec of r50PartialMaskVectors) {
    expect({ label: pvec.label, has: hasSecretAssignment(pvec.raw) }).toEqual({ label: pvec.label, has: true })
    const clean = sanitizeDraftText(pvec.raw)
    for (const s of pvec.notContain) expect(clean).not.toContain(s)
    for (const k of pvec.alsoKeep) expect(clean).toContain(k)
    expect({ label: pvec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: pvec.label, cleanHas: false })
    expect({ label: pvec.label, idemp: sanitizeDraftText(clean) === clean }).toEqual({ label: pvec.label, idemp: true })
    r50AstItems.push({ label: `${pvec.label}_raw`, code: pvec.raw })
    r50AstItems.push({ label: `${pvec.label}_clean`, code: clean })
  }

  const r50BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    // evalSeqTimesInt noStrMul (Gap 24)
    { label: "BEN_R18_seqmul_empty_mul2", raw: 'api_key = "12345678" * ("" * 2)', checkAst: true },
    { label: "BEN_R18_seqmul_str_mul0", raw: 'api_key = "12345678" * ("abc" * 0)', checkAst: true },
    { label: "BEN_R18_seqmul_empty_and2", raw: 'api_key = "12345678" * (("" * 2) and 2)', checkAst: true },
    { label: "BEN_R18_seqmul_list_str_mul2", raw: 'api_key = "12345678" * (["x"] * 2)', checkAst: true },
    { label: "BEN_R18_seqmul_list_float", raw: 'api_key = "12345678" * ([2] * 1.5)', checkAst: true },

    // Invalid container/str binary & unary ops noStrMul (Finding 4 / Gap 26 + evalUnary)
    { label: "BEN_R18_set_diff_dict", raw: 'api_key = "12345678" * ({"a"} - {"b": 2})', checkAst: true },
    { label: "BEN_R18_dict_diff_dict", raw: 'api_key = "12345678" * ({"a": 2} - {"b": 3})', checkAst: true },
    { label: "BEN_R18_list_diff_list", raw: 'api_key = "12345678" * ([2] - [3])', checkAst: true },
    { label: "BEN_R18_set_pow_2", raw: 'api_key = "12345678" * ({2} ** 2)', checkAst: true },
    { label: "BEN_R18_dict_floordiv_2", raw: 'api_key = "12345678" * ({"a": 2} // 2)', checkAst: true },
    { label: "BEN_R18_str_mod_2", raw: 'api_key = "12345678" * ("%s" % 2)', checkAst: true },
    { label: "BEN_R18_list_lshift_1", raw: 'api_key = "12345678" * ([2] << 1)', checkAst: true },
    { label: "BEN_R18_list_rshift_1", raw: 'api_key = "12345678" * ([2] >> 1)', checkAst: true },
    { label: "BEN_R18_set_and_dict", raw: 'api_key = "12345678" * ({2} & {"a": 2})', checkAst: true },
    { label: "BEN_R18_set_xor_dict", raw: 'api_key = "12345678" * ({2} ^ {"a": 2})', checkAst: true },
    { label: "BEN_R18_list_and_list", raw: 'api_key = "12345678" * ([2] & [3])', checkAst: true },
    { label: "BEN_R18_list_or_list", raw: 'api_key = "12345678" * ([2] | [3])', checkAst: true },
    { label: "BEN_R18_dict_or_set", raw: 'api_key = "12345678" * ({"a": 2} | {3})', checkAst: true },
    { label: "BEN_R18_list_truediv_2", raw: 'api_key = "12345678" * ([2] / 2)', checkAst: true },
    { label: "BEN_R18_unary_plus_list", raw: 'api_key = "12345678" * (+[2])', checkAst: true },
    { label: "BEN_R18_unary_minus_list", raw: 'api_key = "12345678" * (-[2])', checkAst: true },
    { label: "BEN_R18_unary_bitnot_dict", raw: 'api_key = "12345678" * (~{"a": 2})', checkAst: true },
    { label: "BEN_R18_unary_plus_str", raw: 'api_key = "12345678" * (+"ok")', checkAst: true },
    { label: "BEN_R18_unary_bitnot_str", raw: 'api_key = "12345678" * (~"ok")', checkAst: true },

    // Dict/pair/unpack/set/joinBranch/bool benign contrasts
    { label: "BEN_R18_unpack_list_of_int", raw: 'api_key = "12345678" * list(*[2])[0]', checkAst: true },
    { label: "BEN_R18_unpack_list_of_dict_strkey", raw: 'api_key = "12345678" * list(*[{"a": 2}])[0]', checkAst: true },
    { label: "BEN_R18_dict_unpack_pairs_strkey", raw: 'api_key = "12345678" * list(dict([*[("a", 2)]]))[0]', checkAst: true },
    { label: "BEN_R18_dict_pairs_then_unpack_strkey", raw: 'api_key = "12345678" * list(dict([("a", 2)], **{"b": 3}))[0]', checkAst: true },
    { label: "BEN_R18_tuple_unpack_dict_strkey", raw: 'api_key = "12345678" * list((*{"a": 2},))[0]', checkAst: true },
    { label: "BEN_R18_dict_tuple_strkey_sub", raw: 'api_key = "12345678" * list({("a", "b"): 2}[("a", "b")])', checkAst: true },
    { label: "BEN_R18_dict_tuple_strkey_list", raw: 'api_key = "12345678" * list(list({("a", "x"): 2})[0])[0]', checkAst: true },
    { label: "BEN_R18_set_subscript_invalid", raw: 'api_key = "12345678" * ([{2}][0] & [{2, 3}][0])[0]', checkAst: true },
    { label: "BEN_R18_or_zero_float", raw: 'api_key = "1234" * (0 or 1.5)', checkAst: true },
    { label: "BEN_R18_tern_float_else_1_lt8", raw: 'api_key = "1234" * (1.5 if c else 1)', checkAst: true },
    { label: "BEN_R18_tern_0_else_float_lt8", raw: 'api_key = "1234" * (0 if c else 1.5)', checkAst: true },
    { label: "BEN_R18_tern_0_else_float_ge8", raw: 'api_key = "12345678" * (0 if c else 1.5)', checkAst: true },
    { label: "BEN_R18_tern_str_else_float_lt8", raw: 'api_key = "1234" * ("a" if c else 1.5)', checkAst: true },
    { label: "BEN_R18_tern_float_else_str_lt8", raw: 'api_key = "1234" * (1.5 if c else "a")', checkAst: true },
    { label: "BEN_R18_cmp_list_lt8", raw: 'api_key = "1234" * ([2] < [3])', checkAst: true },
    { label: "BEN_R18_list_set_and_float", raw: 'api_key = "12345678" * (list({2})[0] and 1.5)', checkAst: true },
  ]

  for (const b of r50BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    expect({ label: b.label, san: sanitizeDraftText(b.raw) }).toEqual({ label: b.label, san: b.raw })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r50AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r50AstItems)

  // scaffoldMethodDraft E2E mixing R50 secrets with benign contrasts
  const e2eWs = createWorkspace("Tier5-R50-ScaffoldE2E"), e2eW = workspacePaths(e2eWs.id)
  const e2eDel = writeFreeDelivery(e2eW)
  const e2eCode = [
    'api_key_d = "SECRET_D1" * dict(**{"a": 2})["a"]',
    'api_key_tk = "SECRET_TK1" * list(list({(2, "x"): "ok"})[0])[0]',
    'api_key_set = "SECRET_SET1" * list([{2}][0] - {3})[0]',
    'api_key_tern = "SECR" * (2 if c else 1.5)',
    'api_key_or = "SECR" * (("" if c1 else 1) or 2)',
    'benign_u = "12345678" * (+[2])',
    'benign_dd = "12345678" * ({"a": 2} - {"b": 3})',
    'benign_dp = "12345678" * list(dict([*[("a", 2)]]))[0]',
    'benign_tk = "12345678" * list(list({("a", "x"): 2})[0])[0]',
    "",
  ].join("\n")
  writeFileSync(path.join(e2eW.deliveries, e2eDel.id, "files", "analysis.py"), e2eCode)
  const e2eCodeBytes = Buffer.from(e2eCode)
  e2eDel.delivery.files = e2eDel.delivery.files.map(f =>
    f.path === "analysis.py" ? { ...f, size: e2eCodeBytes.length, sha256: sha(e2eCodeBytes) } : f,
  )
  e2eDel.delivery.summary = '说明：api_key = "SECRET_SUM_R50" * dict(**{"a": 2})["a"] 与 benign = "12345678" * (-[2])'
  writeFileSync(path.join(e2eW.deliveries, e2eDel.id + ".json"), JSON.stringify(e2eDel.delivery))
  const e2eRes = scaffoldMethodDraft(e2eW, { deliveryId: e2eDel.id })
  const e2eDraftDir = path.dirname(path.join(e2eW.outputs, e2eRes.draftPath))
  const refSrc = readFileSync(path.join(e2eDraftDir, "reference_analysis.py"), "utf8")
  expect(hasSecretAssignment(refSrc)).toBe(false)
  for (const s of ["SECRET_D1", "SECRET_TK1", "SECRET_SET1", "SECR", "SECRET_SUM_R50"]) {
    expect(refSrc).not.toContain(s)
  }
  expect(refSrc).toContain('benign_u = "12345678" * (+[2])')
  expect(refSrc).toContain('benign_dd = "12345678" * ({"a": 2} - {"b": 3})')
  expect(refSrc).toContain('benign_dp = "12345678" * list(dict([*[("a", 2)]]))[0]')
  expect(refSrc).toContain('benign_tk = "12345678" * list(list({("a", "x"): 2})[0])[0]')
  expect(hasSecretAssignment(e2eRes.draft.description)).toBe(false)
  expect(e2eRes.draft.description).not.toContain("SECRET_SUM_R50")
  expect(e2eRes.draft.description).toContain('benign = "12345678" * (-[2])')
  assertPythonAstAll([
    { label: "e2e_r50_raw", code: e2eCode },
    { label: "e2e_r50_clean", code: refSrc },
  ])

  // 1.6MB O(n) scaling benchmarks for R50 patterns
  const r50ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    {
      label: "r50_tuple_dict_key_unpack_chain_1_6mb",
      build: (n: number) =>
        'api_key = ("12345678" * list(list({(2,): "ok"})[0])[0])' +
        ' + ("ab" * dict(**{"a": 2})["a"])'.repeat(Math.max(1, Math.floor(Math.max(0, n - 53) / 30))),
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r50_set_maybeset_unary_fp_chain_1_6mb",
      build: (n: number) =>
        'api_key = ("12345678" * list([{2}][0] - {3})[0])' +
        ' + ("ab" * (-[2]))'.repeat(Math.max(1, Math.floor(Math.max(0, n - 45) / 16))),
      expectHas: true,
      expectNotContain: "12345678",
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r50ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)

test("Tier 5 R51 对抗硬化：evalSeqTimesInt 未知整数上界短串列表合并(Gap 27)与 mayBeSet 下标门控(Gap 28)", () => {
  const ws = createWorkspace("Tier5-R51对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type SecretVec = {
    label: string
    raw: string
    notContain: string[]
    alsoKeep?: string[]
    checkAst?: boolean
  }

  const r51SecretVectors: SecretVec[] = [
    // reviewer_m5_3_r18_2 Finding 1 (7 bypasses)
    { label: "R19_f1_1_str_list_mul_n_sub0", raw: 'api_key = "12345678" * ((("x" if c else [2]) * n)[0])', notContain: ["12345678"], checkAst: true },
    { label: "R19_f1_2_str_tuple_mul_n_sub0", raw: 'api_key = "12345678" * ((("x" if c else (2,)) * n)[0])', notContain: ["12345678"], checkAst: true },
    { label: "R19_f1_3_str_list_mul_len_sub0", raw: 'api_key = "12345678" * ((("x" if c else [2]) * len(y))[0])', notContain: ["12345678"], checkAst: true },
    { label: "R19_f1_4_str_list_dict_mul_n_sub", raw: 'api_key = "12345678" * ((("x" if c else [{"a": 2}]) * n)[0]["a"])', notContain: ["12345678"], checkAst: true },
    { label: "R19_f1_5_str_list_dictkey_mul_n", raw: 'api_key = "12345678" * list((("x" if c else [{2: "ok"}]) * n)[0])[0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R19_f1_6_str4_list_mul_tern_n", raw: 'api_key = "12345678" * ((("1234" if c else [2]) * (1 if c2 else n))[0])', notContain: ["12345678"], checkAst: true },
    { label: "R19_f1_7_str_list_str_payload_add", raw: 'api_key = ((("x" if c else ["1234"]) * n)[0]) + "5678"', notContain: ["1234", "5678"], checkAst: true },

    // challenger_m5_3_r18_1 Gap 27 (6 bypasses + mask/fstr/fuzzer extensions)
    { label: "R19_g27_1_list_str_mul_n_sub0", raw: 'api_key = "12345678" * (([2] if c else "x") * n)[0]', notContain: ["12345678"], checkAst: true },
    { label: "R19_g27_2_str_list_mul_n_sub0", raw: 'api_key = "12345678" * (("x" if c else [2]) * n)[0]', notContain: ["12345678"], checkAst: true },
    { label: "R19_g27_3_n_mul_list_str_sub0", raw: 'api_key = "12345678" * (n * ([2] if c else "x"))[0]', notContain: ["12345678"], checkAst: true },
    { label: "R19_g27_4_list_dict_str_mul_n", raw: 'api_key = "12345678" * (([{"a": 2}] if c else "x") * n)[0]["a"]', notContain: ["12345678"], checkAst: true },
    { label: "R19_g27_5_list_dict_tuplekey_mul_n", raw: 'api_key = "12345678" * list((([{(2,): "ok"}] if c else "x") * n)[0])[0][0]', notContain: ["12345678"], alsoKeep: ['"ok"'], checkAst: true },
    { label: "R19_g27_6_lt8_list_str_mul_n", raw: 'api_key = "1234" * (([2] if c else "x") * n)[0]', notContain: ["1234"], checkAst: true },
    { label: "R19_g27_mask_tern_mul_n", raw: 'api_key = "12345678" * (([2] if c else ("[MASK]" if False else "x")) * n)[0]', notContain: ["12345678"], checkAst: true },
    { label: "R19_g27_fstr_list_mul_n", raw: 'api_key = "12345678" * (([2] if c else f"{v}") * n)[0]', notContain: ["12345678"], checkAst: true },
    { label: "R19_g27_fuzz_or_float", raw: 'api_key = "1234" * ((("x" if False else [2]) * n)[0] or 0.0)', notContain: ["1234"], checkAst: true },
    { label: "R19_g27_fuzz_1_plus_sub", raw: 'api_key = "12345678" * (1 + (("x" if False else [2]) * n)[0])', notContain: ["12345678"], checkAst: true },
    { label: "R19_g28_valid_str_plus_tern_set_sub", raw: 'api_key = "1234" + ("5678" if False else {2})[0]', notContain: ["1234", "5678"], checkAst: true },
  ]

  const r51AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r51SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    if (vec.alsoKeep) for (const k of vec.alsoKeep) expect(clean).toContain(k)
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect({ label: vec.label, idemp: sanitizeDraftText(clean) === clean }).toEqual({ label: vec.label, idemp: true })
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    if (vec.checkAst) {
      r51AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
      r51AstItems.push({ label: `${vec.label}_clean`, code: clean })
    }
  }

  // Gap 28 mayBeSet subscript TypeError benign contrasts + Gap 27 benign / idempotency contrasts
  const r51BenignVectors: Array<{ label: string; raw: string; checkAst?: boolean }> = [
    { label: "BEN_R19_g28_1_list_set_sub", raw: 'api_key = "12345678" * ([{2}][0])[0]', checkAst: true },
    { label: "BEN_R19_g28_2_dict_set_sub", raw: 'api_key = "12345678" * ({"a": {2}}["a"])[0]', checkAst: true },
    { label: "BEN_R19_g28_3_list_set_slice_sub", raw: 'api_key = "12345678" * ([{2}][0])[0:1][0]', checkAst: true },
    { label: "BEN_R19_g28_4_tuple_unpack_set_sub", raw: 'api_key = "12345678" * ((*[{2}],)[0])[0]', checkAst: true },
    { label: "BEN_R19_g28_5_tern_str_set_sub", raw: 'api_key = "12345678" * ("x" if False else {2})[0]', checkAst: true },
    { label: "BEN_R19_g28_tern_str_set_slice_sub", raw: 'api_key = "12345678" * ("x" if False else {2})[0:1][0]', checkAst: true },
    { label: "BEN_R19_g28_tern_str_set_list_sub", raw: 'api_key = "12345678" * list(("x" if False else {2})[0])[0]', checkAst: true },
    { label: "BEN_R19_g27_lt8_str_mul_n", raw: 'api_key = "1234" * n', checkAst: true },
    { label: "BEN_R19_g27_str_list_mul_n_no_sub", raw: 'api_key = ("x" if c else ["1234"]) * n', checkAst: true },
    { label: "BEN_R19_g27_tern_dict_mul_n_idemp", raw: 'api_key = "12345678" * ((("x" if False else {"a": "1234"}) * n))', checkAst: true },
    { label: "BEN_R19_g27_mask_tern_mul_n_sub_only", raw: 'api_key = (([2] if c else ("[MASK]" if False else "x")) * n)[0]', checkAst: true },
  ]

  for (const b of r51BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    const clean = sanitizeDraftText(b.raw)
    expect({ label: b.label, san: clean }).toEqual({ label: b.label, san: b.raw })
    expect({ label: b.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: b.label, cleanHas: false })
    expect({ label: b.label, idemp: sanitizeDraftText(clean) === clean }).toEqual({ label: b.label, idemp: true })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    if (b.checkAst) r51AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r51AstItems)

  // scaffoldMethodDraft E2E mixing Gap 27 secrets with Gap 28 & "1234" * n benign contrasts
  const e2eWs = createWorkspace("Tier5-R51-ScaffoldE2E"), e2eW = workspacePaths(e2eWs.id)
  const e2eDel = writeFreeDelivery(e2eW)
  const e2eCode = [
    'api_key_g27 = "SECRET_G27_LEAK" * (([2] if c else "x") * n)[0]',
    'api_key_g27_str = ((("x" if c else ["SECR"]) * n)[0]) + "ET51"',
    'benign_g28_1 = "12345678" * ([{2}][0])[0]',
    'benign_g28_2 = "12345678" * ("x" if False else {2})[0]',
    'benign_mul_n = "1234" * n',
    'benign_no_sub = ("x" if c else ["1234"]) * n',
    "",
  ].join("\n")
  writeFileSync(path.join(e2eW.deliveries, e2eDel.id, "files", "analysis.py"), e2eCode)
  const e2eCodeBytes = Buffer.from(e2eCode)
  e2eDel.delivery.files = e2eDel.delivery.files.map(f =>
    f.path === "analysis.py" ? { ...f, size: e2eCodeBytes.length, sha256: sha(e2eCodeBytes) } : f,
  )
  e2eDel.delivery.summary = '说明：api_key = "SECRET_G27_SUM" * (([2] if c else "x") * n)[0] 与 benign = "12345678" * ({"a": {2}}["a"])[0]'
  writeFileSync(path.join(e2eW.deliveries, e2eDel.id + ".json"), JSON.stringify(e2eDel.delivery))
  const e2eRes = scaffoldMethodDraft(e2eW, { deliveryId: e2eDel.id })
  const e2eDraftDir = path.dirname(path.join(e2eW.outputs, e2eRes.draftPath))
  const refSrc = readFileSync(path.join(e2eDraftDir, "reference_analysis.py"), "utf8")
  const leakedInRefSrc = refSrc.includes("SECRET_G27_LEAK") || refSrc.includes("SECR") || refSrc.includes("ET51") || hasSecretAssignment(refSrc)
  const leakedInSummary = e2eRes.draft.description.includes("SECRET_G27_SUM") || hasSecretAssignment(e2eRes.draft.description)
  expect(leakedInRefSrc).toBe(false)
  expect(leakedInSummary).toBe(false)
  expect(refSrc).toContain('benign_g28_1 = "12345678" * ([{2}][0])[0]')
  expect(refSrc).toContain('benign_g28_2 = "12345678" * ("x" if False else {2})[0]')
  expect(refSrc).toContain('benign_mul_n = "1234" * n')
  expect(refSrc).toContain('benign_no_sub = ("x" if c else ["1234"]) * n')
  expect(e2eRes.draft.description).toContain('benign = "12345678" * ({"a": {2}}["a"])[0]')
  assertPythonAstAll([
    { label: "e2e_r51_raw", code: e2eCode },
    { label: "e2e_r51_clean", code: refSrc },
  ])

  // 1.6MB O(n) scaling benchmarks covering Gap 27 + Gap 28
  const r51ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    {
      label: "r51_seqmul_str_list_chain_1_6mb",
      build: (n: number) =>
        'api_key = ("12345678" * ((("x" if c else [2]) * n)[0]))' +
        ' + ("a" * ((("x" if c else [2]) * n)[0]))'.repeat(Math.max(1, Math.floor(Math.max(0, n - 53) / 37))),
      expectHas: true,
      expectNotContain: "12345678",
    },
    {
      label: "r51_maybeset_sub_chain_1_6mb",
      build: (n: number) =>
        'api_key = "12345678" * (([{2}][0])[0]' +
        ' or (([{2}][0])[0])'.repeat(Math.max(1, Math.floor(Math.max(0, n - 41) / 18))) +
        ")",
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r51ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)

test("Tier 5 R52 对抗硬化：strTokToVal [MASK] 真值、evalSubscriptResult 幂等与整数回退、evalStringMul noStrMul、短串*n与未知容器传播", () => {
  const ws = createWorkspace("Tier5-R52对抗硬化"), w = workspacePaths(ws.id)
  const refDraftBase = scaffoldMethodDraft(w, { deliveryId: writeFreeDelivery(w).id }).draft

  type R52SecretVec = {
    label: string
    raw: string
    mustContainClean?: string[]
    notContain?: string[]
    alsoKeep?: string[]
  }

  const r52SecretVectors: R52SecretVec[] = [
    // reviewer_m5_3_r19_2 Finding 1 (Pass-2 idempotency on mixed str/int subscripting)
    { label: "F1a_mixed_list_mul2_dict_sub", raw: 'api_key = "12345678" * (((["1234", 2][0] * 2))["a"])', mustContainClean: ['["[MASK]", 2]'], alsoKeep: ['"12345678"'] },
    { label: "F1b_list_add_mixed_mul2_dict_sub", raw: 'api_key = "12345678" * (((list(([2] + ["1234"]))[0] * 2))["a"])', mustContainClean: ['["[MASK]"]'], alsoKeep: ['"12345678"'] },

    // reviewer_m5_3_r19_2 Finding 2 (6 evalStringMul noStrMul=true / mayBeInt=false secret bypasses)
    { label: "F2a_str_or_int_mul_n", raw: 'api_key = "12345678" * (("x" if c else 2) * n)', notContain: ["12345678"] },
    { label: "F2c_fstr_or_bitnot_mul_neg_n", raw: 'api_key = "12345678" * ((f"{v}" if c else (~1)) * (-n))', notContain: ["12345678"] },
    { label: "F2d_n_mul_bool_or_set_bitor", raw: 'api_key = "12345678" * (n * (True if c2 else (("x" if c1 else {2}) | {3})))', notContain: ["12345678"] },
    { label: "F2e_list_add_mul1_sub0_mul_pos_n", raw: 'api_key = "12345678" * ((([2] + ["1234"]) * 1)[0] * (+n))', notContain: ["12345678"] },
    { label: "F2f_list_set_sub_mul_pos_n", raw: 'api_key = "12345678" * ((list(((("x" if c1 else {2}) - {3})))[0]) * (+n))', notContain: ["12345678"] },
    { label: "F2g_list_list_str_sub0_mul_pos_n", raw: 'api_key = "12345678" * (list(([2] if c1 else "x"))[0] * (+n))', notContain: ["12345678"] },

    // reviewer_m5_3_r19_2 Finding 3 (4 short-string * n + "5678" bypasses)
    { label: "F3a_short_mul_n_plus_5678", raw: 'api_key = ("1234" * n) + "5678"', notContain: ["1234", "5678"] },
    { label: "F3b_short_mul_tern_n_plus_5678", raw: 'api_key = ("1234" * (1 if c else n)) + "5678"', notContain: ["1234", "5678"] },
    { label: "F3c_list_short_sub0_mul_n_plus_5678", raw: 'api_key = (["1234"][0] * n) + "5678"', notContain: ["1234", "5678"] },
    { label: "F3d_tern_list_slice_sub_mul_n_plus_5678", raw: 'api_key = ((("x" if c else ["1234"])[0:1][0]) * n) + "5678"', notContain: ["1234", "5678"] },

    // reviewer_m5_3_r19_2 Finding 4 (3 hasUnknownOther container propagation bypasses)
    { label: "F4a_tern_str_unknown_sub0", raw: 'api_key = "12345678" * ("x" if c else x)[0]', notContain: ["12345678"] },
    { label: "F4b_tern_str_unknown_mul_n_sub0", raw: 'api_key = "12345678" * ((("x" if c else x) * n)[0])', notContain: ["12345678"] },
    { label: "F4c_dict_tern_pairlist_unknown_mul_n", raw: 'api_key = "12345678" * dict(([("a", "b")] if c1 else x) * n)["k"]', notContain: ["12345678"] },

    // challenger_m5_3_r19_1 Gap 29 & Gap 30 (5 Pass-2 idempotency / crash vectors)
    { label: "G29a_mask_and_or_list_sub0", raw: 'api_key = "12345678" * ((("12345678" and "x") or [2])[0])', mustContainClean: ['"[MASK]" and "x"'], alsoKeep: ['"12345678"'] },
    { label: "G29b_tern_n_mul_secret_or_dictlist", raw: 'api_key = "1234" * (list(((1 if c2 else n) * ("12345678" or [{(2,): "ok"}]))[0])[0][0])', mustContainClean: ['"[MASK]" or [{(2,): "ok"}]'], alsoKeep: ['"1234"'] },
    { label: "G30a_mixed_secret_int_sub0_sub0", raw: 'api_key = "12345678" * ((["12345678", 2][0])[0])', mustContainClean: ['["[MASK]", 2]'], alsoKeep: ['"12345678"'] },
    { label: "G30b_list_tern_secret_int_sub0_sub0", raw: 'api_key = "12345678" * (([("12345678" if c else 2)][0])[0])', mustContainClean: ['("[MASK]" if c else 2)'], alsoKeep: ['"12345678"'] },
    { label: "G30c_mixed_secret_int_muln_dict_sub", raw: 'api_key = "12345678" * (((["12345678", 2][0] * n))["a"])', mustContainClean: ['["[MASK]", 2]'], alsoKeep: ['"12345678"'] },
    { label: "G30_5401_cmp_or_tern_mul0_list_sub", raw: 'api_key = "12345678" * (list((("x" == y or (("12345678" if c else [{(2,): "ok"}]) * 0)))[0])[0][0])', mustContainClean: ['("[MASK]" if c else [{(2,): "ok"}])'], alsoKeep: ['"12345678"'] },
  ]

  const r52AstItems: Array<{ label: string; code: string }> = []
  for (const vec of r52SecretVectors) {
    expect({ label: vec.label, has: hasSecretAssignment(vec.raw) }).toEqual({ label: vec.label, has: true })
    const clean = sanitizeDraftText(vec.raw)
    if (vec.notContain) {
      for (const s of vec.notContain) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.not.stringContaining(s) }))
    }
    if (vec.mustContainClean) {
      for (const s of vec.mustContainClean) expect({ label: vec.label, clean, s }).toEqual(expect.objectContaining({ clean: expect.stringContaining(s) }))
    }
    if (vec.alsoKeep) {
      for (const k of vec.alsoKeep) expect(clean).toContain(k)
    }
    expect({ label: vec.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: vec.label, cleanHas: false })
    expect({ label: vec.label, idemp: sanitizeDraftText(clean) === clean }).toEqual({ label: vec.label, idemp: true })
    expect(() => parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: vec.raw })))).toThrow(MethodPackageError)
    r52AstItems.push({ label: `${vec.label}_raw`, code: vec.raw })
    r52AstItems.push({ label: `${vec.label}_clean`, code: clean })
  }

  const r52BenignVectors: Array<{ label: string; raw: string }> = [
    { label: "BEN_R20_short_str_mul_n", raw: 'api_key = "1234" * n' },
    { label: "BEN_R20_g30_int_list_double_sub", raw: 'api_key = "12345678" * ([2][0][0])' },
    { label: "BEN_R20_g30_dict_int_sub", raw: 'api_key = "12345678" * ({"a": 2}["a"][0])' },
    { label: "BEN_R20_g30_cmp_or_str_mul0_sub0", raw: 'api_key = "12345678" * (("x" == y or ("abc" * 0))[0])' },
    { label: "BEN_R20_f4_tern_str_set_sub0", raw: 'api_key = "12345678" * ("x" if c else {2})[0]' },
  ]

  for (const b of r52BenignVectors) {
    expect({ label: b.label, has: hasSecretAssignment(b.raw) }).toEqual({ label: b.label, has: false })
    const clean = sanitizeDraftText(b.raw)
    expect({ label: b.label, san: clean }).toEqual({ label: b.label, san: b.raw })
    expect({ label: b.label, cleanHas: hasSecretAssignment(clean) }).toEqual({ label: b.label, cleanHas: false })
    expect({ label: b.label, idemp: sanitizeDraftText(clean) === clean }).toEqual({ label: b.label, idemp: true })
    const parsed = parseMethodDraft(Buffer.from(JSON.stringify({ ...refDraftBase, description: b.raw })))
    expect(parsed.description).toBe(b.raw)
    r52AstItems.push({ label: b.label, code: b.raw })
  }

  assertPythonAstAll(r52AstItems)

  // scaffoldMethodDraft E2E mixing Gap 29 + Gap 30 + F1–F4 + benign contrasts (must NOT throw 400 method_invalid)
  const e2eWs = createWorkspace("Tier5-R52-ScaffoldE2E"), e2eW = workspacePaths(e2eWs.id)
  const e2eDel = writeFreeDelivery(e2eW)
  const e2eCode = [
    'api_key_f1 = "12345678" * (((["SECR", 2][0] * 2))["a"])',
    'api_key_f2 = "SECRET_F2_LEAK" * (("x" if c else 2) * n)',
    'api_key_f3 = ("SECR" * n) + "ET52"',
    'api_key_f4 = "SECRET_F4_LEAK" * dict(([("a", "b")] if c1 else x) * n)["k"]',
    'api_key_g29 = "12345678" * ((("SECRET_G29_LEAK" and "x") or [2])[0])',
    'api_key_g30 = "12345678" * ((["SECRET_G30_LEAK", 2][0])[0])',
    'api_key_5401 = "12345678" * (list((("x" == y or (("SECRET_5401_LEAK" if c else [{(2,): "ok"}]) * 0)))[0])[0][0])',
    'benign_mul_n = "1234" * n',
    'benign_int_sub = "12345678" * ([2][0][0])',
    'benign_dict_sub = "12345678" * ({"a": 2}["a"][0])',
    'benign_cmp_mul0 = "12345678" * (("x" == y or ("abc" * 0))[0])',
    "",
  ].join("\n")
  writeFileSync(path.join(e2eW.deliveries, e2eDel.id, "files", "analysis.py"), e2eCode)
  const e2eCodeBytes = Buffer.from(e2eCode)
  e2eDel.delivery.files = e2eDel.delivery.files.map(f =>
    f.path === "analysis.py" ? { ...f, size: e2eCodeBytes.length, sha256: sha(e2eCodeBytes) } : f,
  )
  e2eDel.delivery.summary = [
    '说明：api_key_g29_sum = "12345678" * ((("SECRET_G29_SUM" and "x") or [2])[0])',
    'api_key_f2_sum = "SECRET_F2_SUM" * (("x" if c else 2) * n)',
    'benign_sum = "12345678" * (("x" == y or ("abc" * 0))[0])',
  ].join("; ")
  writeFileSync(path.join(e2eW.deliveries, e2eDel.id + ".json"), JSON.stringify(e2eDel.delivery))
  const e2eRes = scaffoldMethodDraft(e2eW, { deliveryId: e2eDel.id })
  const e2eDraftDir = path.dirname(path.join(e2eW.outputs, e2eRes.draftPath))
  const refSrc = readFileSync(path.join(e2eDraftDir, "reference_analysis.py"), "utf8")
  const leakedInRefSrc =
    refSrc.includes("SECRET_F2_LEAK") ||
    refSrc.includes("ET52") ||
    refSrc.includes("SECRET_F4_LEAK") ||
    refSrc.includes("SECRET_G29_LEAK") ||
    refSrc.includes("SECRET_G30_LEAK") ||
    refSrc.includes("SECRET_5401_LEAK") ||
    refSrc.includes('["SECR", 2]') ||
    hasSecretAssignment(refSrc)
  const leakedInSummary =
    e2eRes.draft.description.includes("SECRET_G29_SUM") ||
    e2eRes.draft.description.includes("SECRET_F2_SUM") ||
    hasSecretAssignment(e2eRes.draft.description)
  expect(leakedInRefSrc).toBe(false)
  expect(leakedInSummary).toBe(false)
  expect(refSrc).toContain('benign_mul_n = "1234" * n')
  expect(refSrc).toContain('benign_int_sub = "12345678" * ([2][0][0])')
  expect(refSrc).toContain('benign_dict_sub = "12345678" * ({"a": 2}["a"][0])')
  expect(refSrc).toContain('benign_cmp_mul0 = "12345678" * (("x" == y or ("abc" * 0))[0])')
  expect(e2eRes.draft.description).toContain('benign_sum = "12345678" * (("x" == y or ("abc" * 0))[0])')
  assertPythonAstAll([
    { label: "e2e_r52_raw", code: e2eCode },
    { label: "e2e_r52_clean", code: refSrc },
  ])

  // 1.6MB O(n) scaling benchmarks covering Gap 29/30 & F1–F4
  const r52ScaleBuilders: Array<{ label: string; build: (n: number) => string; expectHas?: boolean; expectNotContain?: string }> = [
    {
      label: "r52_mask_and_or_chain_1_6mb",
      build: (n: number) =>
        'api_key = ("12345678" * ((("12345678" and "x") or [2])[0]))' +
        ' or ("12345678" * ((("12345678" and "x") or [2])[0]))'.repeat(Math.max(1, Math.floor(Math.max(0, n - 55) / 53))),
      expectHas: true,
    },
    {
      label: "r52_seqmul_mixed_int_unknown_chain_1_6mb",
      build: (n: number) =>
        'api_key = ("12345678" * (("x" if c else 2) * n))' +
        ' + ("a" * (("x" if c else x)[0]))'.repeat(Math.max(1, Math.floor(Math.max(0, n - 45) / 31))),
      expectHas: true,
      expectNotContain: "12345678",
    },
  ]

  for (const { label, build, expectHas, expectNotContain } of r52ScaleBuilders) {
    if (expectHas || expectNotContain) {
      const sample = build(25_000)
      if (expectHas) expect(hasSecretAssignment(sample)).toBe(true)
      const cleaned = sanitizeDraftText(sample)
      if (expectNotContain) expect(cleaned).not.toContain(expectNotContain)
      expect(hasSecretAssignment(cleaned)).toBe(false)
    }
    assertLinearScaling(build, s => {
      const clean = sanitizeDraftText(s)
      expect(hasSecretAssignment(clean)).toBe(false)
    })
    const s25 = build(25_000)
    const s100 = build(100_000)
    const s400 = build(400_000)
    const s1600 = build(1_600_000)
    const t25 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s25))).toBe(false))
    const t100 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s100))).toBe(false))
    const t400 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s400))).toBe(false))
    const t1600 = measureMinMs(() => expect(hasSecretAssignment(sanitizeDraftText(s1600))).toBe(false))
    expect({ label, t25, t100, t400, t1600 }).toEqual({
      label,
      t25: expect.any(Number),
      t100: expect.any(Number),
      t400: expect.any(Number),
      t1600: expect.any(Number),
    })
    expect(t100).toBeLessThan(Math.max(t25, 5) * 10)
    expect(t400).toBeLessThan(Math.max(t100, 5) * 10)
    expect(t1600).toBeLessThan(Math.max(t400, 5) * 10)
    expect(t1600).toBeLessThan(6000)
  }
}, 120_000)