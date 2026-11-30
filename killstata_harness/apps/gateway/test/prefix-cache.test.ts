import { expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import path from "node:path"

const candidate = path.resolve(import.meta.dir, "../src/prefix-cache.ts")
const cacheRoot = path.resolve(import.meta.dir, "../../../.cache")
mkdirSync(cacheRoot, { recursive: true })
const cache = mkdtempSync(path.join(cacheRoot, "s09-prefix-store-"))
const sha = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v !== null && typeof v === "object"
  ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
const doc = (v: any) => Buffer.from(JSON.stringify(v) + "\n")
const key = (prefix: string, code: string, python: string, environment: string) => sha("KillStata.materialized-prefix.v1\0" + JSON.stringify([prefix, code, python, environment]))
const api = async () => { expect(existsSync(candidate)).toBe(true); return import(candidate) }

function fixture() {
  const parent = mkdtempSync(path.join(cache, "case-")), root = path.join(parent, randomUUID())
  const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const directory of Object.values(w)) mkdirSync(directory, { recursive: true })
  const threadId = randomUUID(), codeSHA256 = sha("fixed code"), pythonSHA256 = sha("fixed python")
  const plan = { version: 1, reads: [{ name: "a", inputName: "panel.csv" }], steps: [
    { kind: "filter", input: "a", output: "f", predicates: [{ column: "x", op: "ge", value: 1 }], match: "all", missing: "exclude" },
    { kind: "unit", input: "f", output: "u", column: "x", factor: .001, from: "千", to: "一" },
  ], data: "u", model: { engine: "pyfixest.feols@0.60.0", intercept: true, weights: null, vcov: "iid", ssc: { k_adj: true, k_fixef: "nonnested", G_adj: true, G_df: "min" }, fixef_rm: "singleton", collin_tol: 1e-9 } }
  const receipts = new Map<string, any>(), readCalls: string[] = []
  // 明确的可信 reader fixture；不替代生产 readDataChangePreview 的任何验证。
  const readPreview = (id: string) => { readCalls.push(id); return receipts.get(id) ?? null }
  const environment = { pythonVersion: "3.12.0 fixture", pythonImplementation: "CPython", pythonSHA256, platform: { system: "Darwin", release: "fixture", machine: "arm64", byteorder: "little" }, pandasVersion: "2.3.3", numpyVersion: "2.1.0",
    variables: Object.fromEntries("PYTHONHASHSEED TZ LANG LC_ALL OMP_NUM_THREADS OPENBLAS_NUM_THREADS MKL_NUM_THREADS NUMEXPR_NUM_THREADS VECLIB_MAXIMUM_THREADS".split(" ").map(k => [k, k === "PYTHONHASHSEED" ? "0" : null])) }
  const environmentSHA256 = sha(canonical(environment))
  function run() {
    const runId = randomUUID(), snapshot = path.join(w.inputs, ".ks-managed", runId), privateRoot = path.join(w.codexHome, "harness-runs", runId)
    mkdirSync(snapshot, { recursive: true }); mkdirSync(privateRoot, { recursive: true })
    const prepared = { schema: "killstata_managed_inputs", version: 1, status: "prepared", workspaceId: path.basename(root), workspaceRoot: root, runId,
      reads: structuredClone(plan.reads), inputs: [{ inputName: "panel.csv", sha256: sha("x\n1\n"), bytes: 4, confirmation: null, effectiveReadSHA256: null }] }
    const options = { threadId, runId, codeSHA256, pythonSHA256, prepared, plan: structuredClone(plan), readPreview }
    const output = path.join(w.repro, "preview-" + runId)
    return { options, snapshot, privateRoot, output }
  }
  function preview(r: ReturnType<typeof run>) {
    return { schema: "killstata_data_change_preview", version: 1, status: "ready", algorithmVersion: 1, plan: structuredClone(r.options.plan), planHash: sha(canonical(r.options.plan)),
      implementation: { algorithm: "managed_data_preview", algorithmVersion: 1, pandas: "2.3.3", numpy: "2.1.0" }, reads: [{ name: "a", inputName: "panel.csv", receipt: { sha256: r.options.prepared.inputs[0]!.sha256 } }],
      steps: r.options.plan.steps.map((s, index) => ({ index, parameters: structuredClone(s), parametersHash: sha(canonical(s)), prefixHash: sha(canonical([r.options.prepared.inputs, r.options.plan.reads, r.options.plan.steps.slice(0, index + 1)])), directInputs: [], before: {},
        after: { proof: { schema: "killstata_frame_proof", version: 1, rows: 1, columns: [{ name: "x", dtype: "float64" }], contentHash: sha("frame " + index), lineage: {} }, mapping: [["row:fixture"]], statistics: {} }, changed: { rows: 1, cells: 1, columns: { x: 1 } }, identityDelta: {}, effective: { cutoffs: [] } })), final: {}, error: null }
  }
  function receipt(r: ReturnType<typeof run>, p = preview(r)) {
    const value = { schema: "killstata_data_change_preview_receipt", version: 1, status: "ready", workspaceId: path.basename(root), workspaceRoot: root, threadId: r.options.threadId, preparedRunId: r.options.runId,
      prepared: structuredClone(r.options.prepared), spec: { execution: structuredClone(r.options.plan) }, code: { digest: r.options.codeSHA256 }, python: { sha256: r.options.pythonSHA256 }, previewDigest: sha(canonical(p)), preview: structuredClone(p) }
    receipts.set(r.options.runId, value); return value
  }
  function result(r: ReturnType<typeof run>, p = preview(r), statuses: string[] = p.steps.map(() => "computed"), input?: any) {
    mkdirSync(path.join(r.output, "prefix-cache"), { recursive: true })
    const report = { schema: "killstata_prefix_cache_report", version: 2, workspaceId: path.basename(root), threadId: r.options.threadId, runId: r.options.runId, codeSHA256: r.options.codeSHA256, pythonSHA256: r.options.pythonSHA256,
      environment: structuredClone(environment), environmentSHA256, entries: p.steps.map((s: any, index: number) => {
        const k = key(s.prefixHash, r.options.codeSHA256, r.options.pythonSHA256, environmentSHA256), raw = doc({ schema: "killstata_materialized_frame", version: 1, rows: 1, proof: s.after.proof, components: [], columns: [{ name: "x", dtype: "float64", values: [["f", "0x1.0000000000000p+0"]] }] })
        const status = statuses[index], source = status === "reused" ? input.entries.find((e: any) => e.key === k)?.source : null, stepRaw = doc(s)
        if (status === "computed") {
          writeFileSync(path.join(r.output, "prefix-cache", k + ".frame.json"), raw, { flag: "wx" })
          writeFileSync(path.join(r.output, "prefix-cache", k + ".step.json"), stepRaw, { flag: "wx" })
        }
        return { index, status, key: k, prefixHash: s.prefixHash, packet: status === "computed" ? { path: `prefix-cache/${k}.frame.json`, sha256: sha(raw), bytes: raw.length } : null,
          step: status === "computed" ? { path: `prefix-cache/${k}.step.json`, sha256: sha(stepRaw), bytes: stepRaw.length } : null, reason: status === "uncached" ? "unsupported_frame" : null, source }
      }) }
    const reportFile = path.join(r.output, "prefix-cache.report.json")
    const save = () => { const raw = doc(report); writeFileSync(reportFile, raw); return JSON.stringify({ preparedRunId: r.options.runId, status: "ready", prefixCache: { path: "prefix-cache.report.json", sha256: sha(raw), bytes: raw.length } }) }
    return { report, reportFile, save, stdout: save(), p }
  }
  return { w, run, preview, receipt, result, receipts, readCalls, environment, environmentSHA256 }
}
type Fixture = ReturnType<typeof fixture>
type Run = ReturnType<Fixture["run"]>
const sidecar = (r: Run) => JSON.parse(readFileSync(path.join(r.snapshot, "prefix-cache.json"), "utf8"))
const groups = (f: Fixture) => { const root = path.join(f.w.codexHome, "harness-prefix-cache"); return existsSync(root) ? readdirSync(root) : [] }

test("AR-F严格model复用相同数据prefix，恢复守卫不降级", async()=>{
  const service=await api(),f=fixture(),first=f.run();(first.options.plan as any).model={engine:"killstata.ar_f@1",intercept:true,alpha:.05,instrument:"z",missing:"error"}
  const stage=service.preparePrefixCache(f.w,first.options),out=f.result(first);f.receipt(first,out.p);stage.finish(out.p,out.stdout,first.output)
  const next=f.run();(next.options.plan as any).model={engine:"killstata.ar_f@1",intercept:true,alpha:.05,instrument:"z",missing:"error"};const restored=service.preparePrefixCache(f.w,next.options),input=sidecar(next);expect(input.entries).toHaveLength(2)
  const result=f.result(next,f.preview(next),["reused","reused"],input);f.receipt(next,result.p);expect(restored.finish(result.p,result.stdout,next.output)).toMatchObject({reused:2,computed:0})
})
test("AR-F model未知字段/alpha/截距/缺失与instrument坏值在创建sidecar前拒绝",async()=>{
  const service=await api();for(const change of [{alpha:.1},{intercept:false},{missing:"drop"},{instrument:""},{instrument:"z\n"},{weights:null},{engine:"unknown"}]){const f=fixture(),r=f.run();(r.options.plan as any).model={engine:"killstata.ar_f@1",intercept:true,alpha:.05,instrument:"z",missing:"error",...change};expect(()=>service.preparePrefixCache(f.w,r.options)).toThrow();expect(existsSync(path.join(r.snapshot,"prefix-cache.json"))).toBe(false)}
})

test("首次只产生当前scope只读sidecar；旧engine缺report兼容零复用", async () => {
  const service = await api(), f = fixture(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options)
  expect(sidecar(r)).toEqual({ schema: "killstata_prefix_cache_input", version: 2, workspaceId: path.basename(f.w.root), threadId: r.options.threadId, runId: r.options.runId, codeSHA256: r.options.codeSHA256, pythonSHA256: r.options.pythonSHA256, entries: [] })
  expect(lstatSync(path.join(r.snapshot, "prefix-cache.json")).mode & 0o777).toBe(0o444)
  expect(stage.assertCurrent()).toBeUndefined()
  expect(stage.finish(f.preview(r), "legacy stdout", r.output)).toEqual({ reused: 0, computed: null, uncached: null, reason: "no_engine_receipt" })
  expect(groups(f)).toEqual([])
})

test("stdout绑定report后独占发布；同scope从私有group暂存与复用，public packet不作来源", async () => {
  const service = await api(), f = fixture(), first = f.run(), stage = service.preparePrefixCache(f.w, first.options), out = f.result(first)
  f.receipt(first, out.p)
  expect(stage.finish(out.p, out.stdout, first.output)).toMatchObject({ reused: 0, computed: 2, uncached: 0, reason: null })
  expect(groups(f)).toEqual([first.options.runId])
  const second = f.run(), next = service.preparePrefixCache(f.w, second.options), input = sidecar(second)
  expect(input.entries).toHaveLength(2)
  for (const e of input.entries) {
    expect(e.source).toEqual({ workspaceId: path.basename(f.w.root), threadId: first.options.threadId, preparedRunId: first.options.runId })
    expect(lstatSync(path.join(second.snapshot, e.packet.path)).mode & 0o777).toBe(0o444)
  }
  const result = f.result(second, f.preview(second), ["reused", "reused"], input); f.receipt(second, result.p)
  expect(next.finish(result.p, result.stdout, second.output)).toMatchObject({ reused: 2, computed: 0, uncached: 0, reason: null })
  expect(groups(f).sort()).toEqual([first.options.runId, second.options.runId].sort())
  expect(existsSync(path.join(second.privateRoot, "prefix-cache.report.json"))).toBe(true)
})

async function populated() {
  const service = await api(), f = fixture(), first = f.run(), stage = service.preparePrefixCache(f.w, first.options), out = f.result(first)
  f.receipt(first, out.p); stage.finish(out.p, out.stdout, first.output)
  return { service, f, first, out, group: path.join(f.w.codexHome, "harness-prefix-cache", first.options.runId) }
}

test("按最长相同有序处理前缀选一个group；变末步仅复用首步，模型变化不影响处理前缀", async () => {
  const { service, f, first } = await populated(), changed = f.run()
  ;(changed.options.plan.steps[1] as any).factor = .01
  let stage = service.preparePrefixCache(f.w, changed.options), input = sidecar(changed)
  expect(input.entries).toHaveLength(1); expect(input.entries[0].source.preparedRunId).toBe(first.options.runId)
  const out = f.result(changed, f.preview(changed), ["reused", "computed"], input); f.receipt(changed, out.p)
  expect(stage.finish(out.p, out.stdout, changed.output)).toMatchObject({ reused: 1, computed: 1 })
  const next = f.run(); next.options.plan.model.vcov = "HC1"
  stage = service.preparePrefixCache(f.w, next.options); input = sidecar(next)
  expect(input.entries).toHaveLength(2); expect(new Set(input.entries.map((e: any) => e.source.preparedRunId))).toEqual(new Set([first.options.runId]))
})

test("错workspace/thread/code/python/读取顺序或输入/确认字节均不命中；不调用foreign thread reader", async () => {
  for (const kind of ["thread", "code", "python", "read", "source", "confirmation", "workspace"] as const) {
    const { service, f, group } = await populated(), next = f.run()
    f.readCalls.length = 0
    if (kind === "thread") next.options.threadId = randomUUID()
    if (kind === "code") next.options.codeSHA256 = sha("changed code")
    if (kind === "python") next.options.pythonSHA256 = sha("changed python")
    if (kind === "read") { next.options.plan.reads[0]!.name = "other"; next.options.prepared.reads = structuredClone(next.options.plan.reads); (next.options.plan.steps[0] as any).input = "other" }
    if (kind === "source") next.options.prepared.inputs[0]!.sha256 = sha("new source bytes")
    if (kind === "confirmation") (next.options.prepared.inputs[0] as any).confirmation = { sha256: sha("new confirmation bytes"), bytes: 24 }
    if (kind === "workspace") { const index = JSON.parse(readFileSync(path.join(group, "index.json"), "utf8")); index.workspaceId = randomUUID(); writeFileSync(path.join(group, "index.json"), doc(index)) }
    service.preparePrefixCache(f.w, next.options)
    expect(sidecar(next).entries).toEqual([])
    if (kind === "thread") expect(f.readCalls).toEqual([])
  }
})

test("历史坏cache的索引/来源/key/packet/链接只miss，不把public outputs补成可信候选", async () => {
  for (const kind of ["index", "source", "key", "packet", "symlink", "hardlink", "directory", "authority"] as const) {
    const { service, f, first, group } = await populated(), file = path.join(group, "index.json"), index = JSON.parse(readFileSync(file, "utf8")), packet = path.join(group, index.entries[0].packet.path)
    if (kind === "index") writeFileSync(file, "not-json")
    if (kind === "source") f.receipts.delete(first.options.runId)
    if (kind === "key") { index.entries[0].key = sha("forged key"); writeFileSync(file, doc(index)) }
    if (kind === "packet") writeFileSync(packet, "changed bytes")
    if (kind === "symlink" || kind === "hardlink") {
      renameSync(packet, packet + ".saved")
      if (kind === "symlink") symlinkSync(packet + ".saved", packet); else linkSync(packet + ".saved", packet)
    }
    if (kind === "directory") { renameSync(group, group + ".saved"); symlinkSync(group + ".saved", group) }
    if (kind === "authority") { index.executionGranted = true; writeFileSync(file, doc(index)) }
    const next = f.run(); service.preparePrefixCache(f.w, next.options); expect(sidecar(next).entries).toEqual([])
  }
})

test("选中暂存后sidecar/packet/源group或任一祖先同bytes替换均拒本次", async () => {
  for (const kind of ["sidecar", "packet", "mode", "symlink", "hardlink", "snapshot", "inputs", "source-group"] as const) {
    const { service, f, group } = await populated(), next = f.run(), stage = service.preparePrefixCache(f.w, next.options), input = sidecar(next), file = path.join(next.snapshot, input.entries[0].packet.path)
    if (kind === "sidecar") { const p = path.join(next.snapshot, "prefix-cache.json"); chmodSync(p, 0o644); writeFileSync(p, "{}") }
    if (kind === "packet") { chmodSync(file, 0o644); writeFileSync(file, "changed") }
    if (kind === "mode") chmodSync(file, 0o644)
    if (kind === "symlink" || kind === "hardlink") { renameSync(file, file + ".saved"); if (kind === "symlink") symlinkSync(file + ".saved", file); else linkSync(file + ".saved", file) }
    if (kind === "snapshot" || kind === "inputs" || kind === "source-group") {
      const directory = kind === "snapshot" ? next.snapshot : kind === "inputs" ? f.w.inputs : group
      renameSync(directory, directory + ".saved"); cpSync(directory + ".saved", directory, { recursive: true })
    }
    expect(() => stage.assertCurrent()).toThrow()
    expect(() => stage.finish(f.preview(next), "legacy stdout", next.output)).toThrow()
    expect(groups(f).includes(next.options.runId)).toBe(false)
  }
})

test("stdout/report错绑定、身份、环境、key、semantic与额外权限字段真拒，不发布旁证group", async () => {
  const service = await api()
  for (const kind of ["stdout", "malformed", "reference", "workspace", "thread", "run", "code", "python", "environment", "environmentHash", "environmentAuthority", "key", "prefix", "index", "count", "packetPath", "packetHash", "packetBytes", "authority", "entryAuthority", "semantic", "failed", "duplicate"] as const) {
    const f = fixture(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options), out = f.result(r); f.receipt(r, out.p)
    let stdout = out.stdout
    if (kind === "stdout") { const ref = JSON.parse(stdout); ref.prefixCache.sha256 = sha("forged"); stdout = JSON.stringify(ref) }
    else if (kind === "malformed") stdout = '{"prefixCache":'
    else if (kind === "reference") { const ref = JSON.parse(stdout); ref.prefixCache.path = "../prefix-cache.report.json"; stdout = JSON.stringify(ref) }
    else if (kind === "semantic") out.p.steps[0]!.changed.rows++
    else if (kind === "failed") out.p.status = "failed"
    else if (kind === "duplicate") { const raw = doc(out.report).toString().replace('"version":2', '"version":2,"version":2'); writeFileSync(out.reportFile, raw); const ref = JSON.parse(stdout); ref.prefixCache.sha256 = sha(raw); ref.prefixCache.bytes = Buffer.byteLength(raw); stdout = JSON.stringify(ref) }
    else {
      const report: any = out.report, entry = report.entries[0]
      if (["workspace", "thread", "run"].includes(kind)) report[kind + "Id"] = randomUUID()
      if (kind === "code" || kind === "python") report[kind + "SHA256"] = sha("changed")
      if (kind === "environment") report.environment.pythonSHA256 = sha("changed")
      if (kind === "environmentHash") report.environmentSHA256 = sha("changed environment")
      if (kind === "environmentAuthority") report.environment.variables.API_KEY = "forged"
      if (kind === "key") entry.key = sha("forged key")
      if (kind === "prefix") entry.prefixHash = sha("forged prefix")
      if (kind === "index") entry.index = 1
      if (kind === "count") report.entries.pop()
      if (kind === "packetPath") entry.packet.path = "../foreign.frame.json"
      if (kind === "packetHash") entry.packet.sha256 = sha("forged packet")
      if (kind === "packetBytes") entry.packet.bytes++
      if (kind === "authority") report.executionGranted = true
      if (kind === "entryAuthority") entry.approved = true
      stdout = out.save()
    }
    expect(() => stage.finish(out.p, stdout, r.output)).toThrow()
    expect(groups(f)).toEqual([])
  }
})

test("report后的原始packet变动、links与输出祖先替换拒；不信可写outputs的新SHA", async () => {
  const service = await api()
  for (const kind of ["raw", "symlink", "hardlink", "ancestor", "public-sha"] as const) {
    const f = fixture(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options), out = f.result(r); f.receipt(r, out.p)
    const entry = out.report.entries[0]!, file = path.join(r.output, entry.packet!.path)
    if (kind === "raw" || kind === "public-sha") { writeFileSync(file, "changed raw packet"); if (kind === "public-sha") { entry.packet!.sha256 = sha("changed raw packet"); entry.packet!.bytes = 18; out.save() } }
    if (kind === "symlink" || kind === "hardlink") { renameSync(file, file + ".saved"); if (kind === "symlink") symlinkSync(file + ".saved", file); else linkSync(file + ".saved", file) }
    if (kind === "ancestor") { renameSync(r.output, r.output + ".saved"); symlinkSync(r.output + ".saved", r.output) }
    expect(() => stage.finish(out.p, out.stdout, r.output)).toThrow()
    expect(groups(f)).toEqual([])
  }
})

test("复用report必须精确对应暂存step/env/source；已有输入时缺engine report拒", async () => {
  for (const kind of ["missing", "source", "authority", "step", "environment", "computedSource"] as const) {
    const { service, f } = await populated(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options), input = sidecar(r), out = f.result(r, f.preview(r), ["reused", "reused"], input); f.receipt(r, out.p)
    let stdout = out.stdout
    if (kind === "missing") stdout = "legacy"
    else if (kind === "step") out.p.steps[0]!.effective.cutoffs.push({ forged: true } as never)
    else {
      const report: any = out.report
      if (kind === "source") report.entries[0].source.preparedRunId = randomUUID()
      if (kind === "authority") report.entries[0].source.approved = true
      if (kind === "computedSource") { report.entries[0].status = "computed"; report.entries[0].packet = input.entries[0].packet }
      if (kind === "environment") { report.environment.platform.release = "different"; report.environmentSHA256 = sha(canonical(report.environment)); for (const e of report.entries) e.key = key(e.prefixHash, report.codeSHA256, report.pythonSHA256, report.environmentSHA256) }
      stdout = out.save()
    }
    expect(() => stage.finish(out.p, stdout, r.output)).toThrow()
    expect(groups(f).includes(r.options.runId)).toBe(false)
  }
})

test("未发布ready preview不能注册group；actual publish=false仅写当前旁证，不造预览收据", async () => {
  const service = await api(), f = fixture(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options), out = f.result(r)
  expect(() => stage.finish(out.p, out.stdout, r.output)).toThrow()
  expect(groups(f)).toEqual([])
  const run = f.run(), actual = service.preparePrefixCache(f.w, run.options), result = f.result(run)
  expect(actual.finish(result.p, result.stdout, run.output, false)).toMatchObject({ reused: 0, computed: 2, uncached: 0 })
  expect(groups(f)).toEqual([]); expect(existsSync(path.join(run.privateRoot, "prefix-cache.report.json"))).toBe(true)
  expect(existsSync(path.join(run.privateRoot, "preview.json"))).toBe(false)
})

test("未知帧显式uncached仍可结束，不发布空group；size_limit原因只接受白名单", async () => {
  const service = await api(), f = fixture(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options), out = f.result(r, f.preview(r), ["uncached", "uncached"]); f.receipt(r, out.p)
  const evidence = stage.finish(out.p, out.stdout, r.output)
  expect(evidence).toMatchObject({ reused: 0, uncached: 2 })
  expect(evidence.computed).toBe(2)
  expect(groups(f)).toEqual([])
  const bad = f.run(), badStage = service.preparePrefixCache(f.w, bad.options), badResult = f.result(bad, f.preview(bad), ["uncached", "uncached"]); f.receipt(bad, badResult.p)
  ;(badResult.report.entries[0] as any).reason = "please_approve"
  expect(() => badStage.finish(badResult.p, badResult.save(), bad.output)).toThrow()
})

test("64group/512MiB限额只停止缓存，不覆盖或清理旧文件", async () => {
  const service = await api()
  for (const kind of ["groups", "bytes"] as const) {
    const f = fixture(), store = path.join(f.w.codexHome, "harness-prefix-cache")
    mkdirSync(store)
    if (kind === "groups") for (let i = 0; i < 64; i++) mkdirSync(path.join(store, randomUUID()))
    else { const group = path.join(store, randomUUID()); mkdirSync(group); const file = path.join(group, "oversized.frame.json"); writeFileSync(file, ""); truncateSync(file, 512 * 1024 * 1024 + 1) }
    const before = readdirSync(store), r = f.run(), stage = service.preparePrefixCache(f.w, r.options), out = f.result(r); f.receipt(r, out.p)
    expect(sidecar(r).entries).toEqual([])
    expect(stage.finish(out.p, out.stdout, r.output)).toMatchObject({ reused: 0, computed: 2, reason: "store_limit" })
    expect(readdirSync(store)).toEqual(before)
  }
})

test("候选暂存packet合计超过64MiB时miss，当前report超限则拒本次", async () => {
  const { service, f, group } = await populated(), file = path.join(group, "index.json"), index = JSON.parse(readFileSync(file, "utf8"))
  for (const e of index.entries) { e.packet.bytes = 33 * 1024 * 1024; truncateSync(path.join(group, e.packet.path), e.packet.bytes) }
  writeFileSync(file, doc(index))
  const r = f.run(), stage = service.preparePrefixCache(f.w, r.options)
  expect(sidecar(r).entries).toEqual([])
  const out = f.result(r); f.receipt(r, out.p)
  for (const e of out.report.entries) { e.packet!.bytes = 33 * 1024 * 1024; truncateSync(path.join(r.output, e.packet!.path), e.packet!.bytes) }
  expect(() => stage.finish(out.p, out.save(), r.output)).toThrow()
})

test("模型额外authority、非法scope/路径/entries数量与重入目标在任何发布前拒绝", async () => {
  const service = await api()
  for (const kind of ["authority", "preparedAuthority", "planAuthority", "stepAuthority", "predicateAuthority", "thread", "run", "code", "root", "plan31", "preparedRun", "existing"] as const) {
    const f = fixture(), r = f.run(), options: any = r.options
    if (kind === "authority") options.executionGranted = true
    if (kind === "preparedAuthority") options.prepared.approved = true
    if (kind === "planAuthority") options.plan.approved = true
    if (kind === "stepAuthority") options.plan.steps[0].approved = true
    if (kind === "predicateAuthority") options.plan.steps[0].predicates[0].approved = true
    if (kind === "thread") options.threadId = "../../foreign"
    if (kind === "run") options.runId = "../../foreign"
    if (kind === "code") options.codeSHA256 = "A".repeat(64)
    if (kind === "root") f.w.inputs = f.w.root + "/inputs/../inputs"
    if (kind === "plan31") while (options.plan.steps.length <= 30) options.plan.steps.push(structuredClone(options.plan.steps[1]))
    if (kind === "preparedRun") options.prepared.runId = randomUUID()
    if (kind === "existing") writeFileSync(path.join(r.snapshot, "prefix-cache.json"), "do not overwrite")
    expect(() => service.preparePrefixCache(f.w, options)).toThrow()
    expect(groups(f)).toEqual([])
  }
})

test("取消guard在prepare/assert/finish均拒，失败不写新旁证或group", async () => {
  const service = await api(), f = fixture(), never = f.run()
  expect(() => service.preparePrefixCache(f.w, { ...never.options, isCurrent: () => false })).toThrow()
  const r = f.run(); let current = true
  const stage = service.preparePrefixCache(f.w, { ...r.options, isCurrent: () => current }), out = f.result(r); f.receipt(r, out.p)
  current = false
  expect(() => stage.assertCurrent()).toThrow()
  expect(() => stage.finish(out.p, out.stdout, r.output)).toThrow()
  expect(existsSync(path.join(r.privateRoot, "prefix-cache.report.json"))).toBe(false)
  expect(groups(f)).toEqual([])
})

test("旁证路径已占用或最后发布前取消，不留下已注册group且不覆盖原旁证", async () => {
  const service = await api()
  for (const kind of ["existing-report", "existing-evidence", "late-cancel"] as const) {
    const f = fixture(), r = f.run(), report = path.join(r.privateRoot, "prefix-cache.report.json"), evidence = path.join(r.privateRoot, "prefix-cache.json")
    const stage = service.preparePrefixCache(f.w, { ...r.options, isCurrent: () => kind !== "late-cancel" || !existsSync(report) }), out = f.result(r); f.receipt(r, out.p)
    const existing = kind === "existing-report" ? report : evidence
    if (kind !== "late-cancel") writeFileSync(existing, "old immutable evidence", { mode: 0o600 })
    expect(() => stage.finish(out.p, out.stdout, r.output)).toThrow()
    const registered = groups(f).filter(id => existsSync(path.join(f.w.codexHome, "harness-prefix-cache", id, "index.json")))
    expect(registered).toEqual([])
    if (kind !== "late-cancel") expect(readFileSync(existing, "utf8")).toBe("old immutable evidence")
  }
})

test("stdout早先出现损坏prefixCache引用，末尾无引用不能降级成legacy", async () => {
  const service = await api(), f = fixture(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options)
  expect(() => stage.finish(f.preview(r), '{"prefixCache":null}\n{}', r.output)).toThrow()
  expect(groups(f)).toEqual([])
})

test("读取顺序变化不命中；实际环境变化全computed可以发布，不能冒充reused", async () => {
  const service = await api(), f = fixture(), first = f.run()
  const addRead = (r: Run) => {
    r.options.plan.reads.push({ name: "b", inputName: "other.csv" })
    r.options.prepared.reads = structuredClone(r.options.plan.reads)
    r.options.prepared.inputs.push({ inputName: "other.csv", sha256: sha("other bytes"), bytes: 11, confirmation: null, effectiveReadSHA256: null })
  }
  addRead(first)
  const stage = service.preparePrefixCache(f.w, first.options), out = f.result(first); f.receipt(first, out.p); stage.finish(out.p, out.stdout, first.output)
  const ordered = f.run(); addRead(ordered)
  ordered.options.plan.reads.reverse(); ordered.options.prepared.reads.reverse(); ordered.options.prepared.inputs.reverse()
  service.preparePrefixCache(f.w, ordered.options); expect(sidecar(ordered).entries).toEqual([])
  const next = f.run(); addRead(next)
  const nextStage = service.preparePrefixCache(f.w, next.options), input = sidecar(next)
  expect(input.entries).toHaveLength(2)
  const result = f.result(next); f.receipt(next, result.p)
  result.report.environment.platform.release = "new environment"
  result.report.environmentSHA256 = sha(canonical(result.report.environment))
  for (const e of result.report.entries) {
    const old = e.packet!.path, oldStep = e.step!.path
    e.key = key(e.prefixHash, next.options.codeSHA256, next.options.pythonSHA256, result.report.environmentSHA256)
    e.packet!.path = "prefix-cache/" + e.key + ".frame.json"; e.step!.path = "prefix-cache/" + e.key + ".step.json"
    renameSync(path.join(next.output, old), path.join(next.output, e.packet!.path))
    renameSync(path.join(next.output, oldStep), path.join(next.output, e.step!.path))
  }
  expect(nextStage.finish(result.p, result.save(), next.output)).toMatchObject({ reused: 0, computed: 2, uncached: 0 })
})

test("report环境库版本必须与原semantic preview一致", async () => {
  const service = await api(), f = fixture(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options), out = f.result(r); f.receipt(r, out.p)
  out.report.environment.pandasVersion = "different"
  out.report.environmentSHA256 = sha(canonical(out.report.environment))
  for (const e of out.report.entries) {
    const old = e.packet!.path, oldStep = e.step!.path
    e.key = key(e.prefixHash, r.options.codeSHA256, r.options.pythonSHA256, out.report.environmentSHA256)
    e.packet!.path = "prefix-cache/" + e.key + ".frame.json"; e.step!.path = "prefix-cache/" + e.key + ".step.json"
    renameSync(path.join(r.output, old), path.join(r.output, e.packet!.path))
    renameSync(path.join(r.output, oldStep), path.join(r.output, e.step!.path))
  }
  expect(() => stage.finish(out.p, out.save(), r.output)).toThrow()
  expect(groups(f)).toEqual([])
})

test("validate在ready receipt之前完整校验且零写入；坏stdout SHA拒绝后同样零写入", async () => {
  const service = await api(), f = fixture(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options), out = f.result(r)
  const tree = (directory: string): any[] => readdirSync(directory).sort().flatMap(name => {
    const file = path.join(directory, name), s = lstatSync(file), entry = [file, s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs, s.nlink]
    return s.isDirectory() ? [entry, ...tree(file)] : [[...entry, sha(readFileSync(file))]]
  })
  const before = tree(f.w.root)
  expect(typeof stage.validate).toBe("function")
  expect(stage.validate(out.p, out.stdout, r.output)).toBeUndefined()
  expect(tree(f.w.root)).toEqual(before)
  expect(f.readCalls).toEqual([])
  const bad = JSON.parse(out.stdout); bad.prefixCache.sha256 = sha("wrong stdout binding")
  expect(() => stage.validate(out.p, JSON.stringify(bad), r.output)).toThrow()
  expect(tree(f.w.root)).toEqual(before)
  expect(groups(f)).toEqual([])
  expect(existsSync(path.join(r.privateRoot, "preview.json"))).toBe(false)
  expect(existsSync(path.join(r.privateRoot, "prefix-cache.report.json"))).toBe(false)
})

test("v2原生step数字字面量保raw：10.0/20.0/-0.0/1e-07经group和两次暂存均逐字节保留", async () => {
  const service = await api(), f = fixture(), first = f.run(), stage = service.preparePrefixCache(f.w, first.options), p = f.preview(first)
  expect(stage.input.version).toBe(2)
  Object.assign(p.steps[0]!.after.statistics, { min: 10, max: 20, mean: 0, tiny: 1e-7 })
  const out = f.result(first, p), step = out.report.entries[0]!.step!, raw = Buffer.from(doc(p.steps[0]).toString().replace('"min":10', '"min":10.0').replace('"max":20', '"max":20.0').replace('"mean":0', '"mean":-0.0').replace('"tiny":1e-7', '"tiny":1e-07'))
  expect(JSON.stringify(JSON.parse(raw.toString()))).not.toContain('"min":10.0')
  expect(raw.toString()).toContain('"tiny":1e-07')
  writeFileSync(path.join(first.output, step.path), raw); step.sha256 = sha(raw); step.bytes = raw.length
  const stdout = out.save(); expect(stage.validate(p, stdout, first.output)).toBeUndefined(); f.receipt(first, p)
  expect(stage.finish(p, stdout, first.output)).toMatchObject({ computed: 2, reused: 0 })
  const group = path.join(f.w.codexHome, "harness-prefix-cache", first.options.runId), index = JSON.parse(readFileSync(path.join(group, "index.json"), "utf8"))
  expect(index.version).toBe(2); expect(readFileSync(path.join(group, index.entries[0].step.path))).toEqual(raw)
  for (const locator of [index.entries[0].packet, index.entries[0].step]) expect(lstatSync(path.join(group, locator.path)).mode & 0o777).toBe(0o600)
  const next = f.run(), nextStage = service.preparePrefixCache(f.w, next.options), input = sidecar(next), nextPreview = f.preview(next)
  Object.assign(nextPreview.steps[0]!.after.statistics, p.steps[0]!.after.statistics)
  expect(input.version).toBe(2); expect(input.entries).toHaveLength(2)
  expect(Object.keys(input.entries[0].step).sort()).toEqual(["bytes", "path", "sha256"])
  expect(input.entries[0].step).toEqual({ path: "prefix-cache/" + index.entries[0].step.path, sha256: sha(raw), bytes: raw.length })
  expect(readFileSync(path.join(next.snapshot, input.entries[0].step.path))).toEqual(raw)
  expect(lstatSync(path.join(next.snapshot, input.entries[0].step.path)).mode & 0o777).toBe(0o444)
  const reused = f.result(next, nextPreview, ["reused", "reused"], input); f.receipt(next, nextPreview)
  expect(reused.report.entries[0]!.step).toBeNull()
  expect(nextStage.finish(nextPreview, reused.stdout, next.output)).toMatchObject({ reused: 2, computed: 0 })
  const final = f.run(); service.preparePrefixCache(f.w, final.options)
  expect(readFileSync(path.join(final.snapshot, sidecar(final).entries[0].step.path))).toEqual(raw)
})

test("v2 computed的step locator/原字节/投影/重复字段/链接错配均拒绝，validate不发布", async () => {
  const service = await api()
  for (const kind of ["path", "sha", "bytes", "authority", "null", "projection", "duplicate", "nonfinite", "raw", "symlink", "hardlink"] as const) {
    const f = fixture(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options), out = f.result(r), step: any = out.report.entries[0]!.step, file = path.join(r.output, step.path)
    let stdout = out.stdout
    if (kind === "path") step.path = "../foreign.step.json"
    if (kind === "sha") step.sha256 = sha("wrong step")
    if (kind === "bytes") step.bytes++
    if (kind === "authority") step.approved = true
    if (kind === "null") out.report.entries[0]!.step = null
    if (["projection", "duplicate", "nonfinite", "raw"].includes(kind)) {
      let raw = readFileSync(file, "utf8")
      if (kind === "projection") { const value = JSON.parse(raw); value.after.proof.contentHash = sha("wrong proof"); raw = JSON.stringify(value) }
      if (kind === "duplicate") raw = raw.replace('"index":0', '"index":0,"index":0')
      if (kind === "nonfinite") raw = raw.replace('"index":0', '"index":1e999')
      if (kind === "raw") raw += "changed"
      writeFileSync(file, raw)
      if (kind !== "raw") { step.sha256 = sha(raw); step.bytes = Buffer.byteLength(raw) }
    }
    if (kind === "symlink" || kind === "hardlink") { renameSync(file, file + ".saved"); if (kind === "symlink") symlinkSync(file + ".saved", file); else linkSync(file + ".saved", file) }
    if (kind !== "raw") stdout = out.save()
    expect(() => stage.validate(out.p, stdout, r.output)).toThrow()
    expect(groups(f)).toEqual([])
    expect(existsSync(path.join(r.privateRoot, "prefix-cache.report.json"))).toBe(false)
  }
})

test("v2旧坏step候选miss；已选step的raw/mode/links或同bytes替换拒本次", async () => {
  for (const kind of ["old-raw", "old-version", "raw", "mode", "symlink", "hardlink", "same-bytes"] as const) {
    const { service, f, group } = await populated(), indexFile = path.join(group, "index.json"), index = JSON.parse(readFileSync(indexFile, "utf8"))
    expect(index.version).toBe(2)
    if (kind === "old-raw") writeFileSync(path.join(group, index.entries[0].step.path), "changed old step")
    if (kind === "old-version") { index.version = 1; writeFileSync(indexFile, doc(index)) }
    const r = f.run(), stage = service.preparePrefixCache(f.w, r.options), input = sidecar(r)
    if (kind.startsWith("old-")) { expect(input.entries).toEqual([]); continue }
    const file = path.join(r.snapshot, input.entries[0].step.path)
    if (kind === "raw") { chmodSync(file, 0o644); writeFileSync(file, "changed current step") }
    if (kind === "mode") chmodSync(file, 0o644)
    if (kind === "symlink" || kind === "hardlink" || kind === "same-bytes") {
      renameSync(file, file + ".saved")
      if (kind === "symlink") symlinkSync(file + ".saved", file)
      else if (kind === "hardlink") linkSync(file + ".saved", file)
      else cpSync(file + ".saved", file)
    }
    expect(() => stage.assertCurrent()).toThrow()
    expect(() => stage.validate(f.preview(r), "legacy", r.output)).toThrow()
    expect(groups(f).includes(r.options.runId)).toBe(false)
  }
})

test("v2 reused/uncached的step必须null，不能自报另一个step文件", async () => {
  const { service, f } = await populated(), r = f.run(), stage = service.preparePrefixCache(f.w, r.options), input = sidecar(r), out = f.result(r, f.preview(r), ["reused", "reused"], input)
  ;(out.report.entries[0] as any).step = input.entries[0].step
  expect(() => stage.validate(out.p, out.save(), r.output)).toThrow()
  const uncached = f.run(), cold = service.preparePrefixCache(f.w, uncached.options), result = f.result(uncached, f.preview(uncached), ["uncached", "uncached"])
  ;(result.report.entries[0] as any).step = input.entries[0].step
  expect(() => cold.validate(result.p, result.save(), uncached.output)).toThrow()
  expect(groups(f).includes(r.options.runId)).toBe(false)
})

test("v2 frame+step同计64MiB：旧超限候选miss，当前双文件超限明确拒绝", async () => {
  const { service, f, group } = await populated(), indexFile = path.join(group, "index.json"), index = JSON.parse(readFileSync(indexFile, "utf8"))
  for (const e of index.entries) for (const [kind, size] of [["packet", 32 * 1024 * 1024], ["step", 33 * 1024 * 1024]] as const) {
    e[kind].bytes = size; truncateSync(path.join(group, e[kind].path), size)
  }
  writeFileSync(indexFile, doc(index))
  const r = f.run(), stage = service.preparePrefixCache(f.w, r.options)
  expect(sidecar(r).entries).toEqual([])
  const out = f.result(r)
  for (const e of out.report.entries) for (const [asset, size] of [[e.packet!, 32 * 1024 * 1024], [e.step!, 33 * 1024 * 1024]] as const) { asset.bytes = size; truncateSync(path.join(r.output, asset.path), size) }
  expect(() => stage.validate(out.p, out.save(), r.output)).toThrow("物化前缀超过固定容量限制")
  expect(groups(f).includes(r.options.runId)).toBe(false)
})

test("v2完整30步保存61个group文件并有限复用，不沿用旧31文件上限", async () => {
  const service = await api(), f = fixture(), r = f.run()
  while (r.options.plan.steps.length < 30) {
    const index = r.options.plan.steps.length, previous: any = r.options.plan.steps[index - 1]
    r.options.plan.steps.push({ ...structuredClone(r.options.plan.steps[1]!), input: previous.output, output: "unit_" + index } as any)
  }
  r.options.plan.data = "unit_29"
  const stage = service.preparePrefixCache(f.w, r.options), out = f.result(r); f.receipt(r, out.p)
  expect(stage.finish(out.p, out.stdout, r.output)).toMatchObject({ computed: 30, reused: 0 })
  const group = path.join(f.w.codexHome, "harness-prefix-cache", r.options.runId)
  expect(readdirSync(group)).toHaveLength(61)
  const next = f.run(); next.options.plan = structuredClone(r.options.plan)
  service.preparePrefixCache(f.w, next.options); expect(sidecar(next).entries).toHaveLength(30)
})

async function inheritedFixture() {
  const parent = await populated(), child = fixture(), r = child.run()
  const directory = path.join(child.w.codexHome, "harness-branches", randomUUID(), "source", "codex-home", "harness-prefix-cache", parent.first.options.runId)
  mkdirSync(path.dirname(directory), { recursive: true }); cpSync(parent.group, directory, { recursive: true })
  const raw = readFileSync(path.join(directory, "index.json")), state = { current: true, calls: 0 }
  const inherited = { directory, source: { workspaceId: path.basename(parent.f.w.root), workspaceRoot: parent.f.w.root, threadId: parent.first.options.threadId, preparedRunId: parent.first.options.runId },
    preview: structuredClone(parent.f.receipts.get(parent.first.options.runId)), indexSHA256: sha(raw), indexBytes: raw.length,
    assertCurrent: () => { state.calls++; if (!state.current) throw new Error("fixed branch source changed") } }
  const options = { ...r.options, inherited }
  return { ...parent, child, r, inherited, options, state }
}

test("C2显式descriptor在child私有副本复用parent身份，parent live移走仍可完成child报告", async () => {
  const { service, f, first, child, r, inherited, options, state } = await inheritedFixture(), original = canonical(inherited.preview)
  renameSync(f.w.root, f.w.root + ".kept")
  const stage = service.preparePrefixCache(child.w, options), input = sidecar(r)
  expect(input).toMatchObject({ version: 2, workspaceId: path.basename(child.w.root), threadId: r.options.threadId, runId: r.options.runId })
  expect(input.entries).toHaveLength(2)
  for (const entry of input.entries) expect(entry.source).toEqual({ workspaceId: inherited.source.workspaceId, threadId: first.options.threadId, preparedRunId: first.options.runId })
  expect(child.readCalls).toEqual([]); expect(stage.assertCurrent()).toBeUndefined(); expect(state.calls).toBeGreaterThan(1)
  const result = child.result(r, child.preview(r), ["reused", "reused"], input)
  expect(stage.validate(result.p, result.stdout, r.output)).toBeUndefined()
  child.receipt(r, result.p)
  expect(stage.finish(result.p, result.stdout, r.output)).toMatchObject({ reused: 2, computed: 0 })
  const index = JSON.parse(readFileSync(path.join(child.w.codexHome, "harness-prefix-cache", r.options.runId, "index.json"), "utf8"))
  expect(index).toMatchObject({ workspaceId: path.basename(child.w.root), threadId: r.options.threadId, preparedRunId: r.options.runId })
  expect(child.readCalls.every(id => id === r.options.runId)).toBe(true)
  expect(canonical(inherited.preview)).toBe(original)
})

test("C2单组export只列原preview对应的完整index与pair，不扫描或复制整个store", async () => {
  const { service, f, first, group } = await populated(), receipt = f.receipts.get(first.options.runId)
  expect(typeof service.inspectPrefixCacheGroup).toBe("function")
  const unrelated = path.join(f.w.codexHome, "harness-prefix-cache", randomUUID()); mkdirSync(unrelated); writeFileSync(path.join(unrelated, "unrelated"), "do not copy")
  const before = readdirSync(group).sort(), value = service.inspectPrefixCacheGroup(f.w, receipt)
  expect(value?.files).toHaveLength(5)
  expect(value!.files.map((v: any) => path.basename(v.path)).sort()).toEqual(before)
  for (const file of value!.files) {
    expect(path.isAbsolute(file.path)).toBe(false); expect(file.path.startsWith("codex-home/harness-prefix-cache/" + first.options.runId + "/")).toBe(true)
    const raw = readFileSync(path.join(f.w.root, file.path)); expect(file).toEqual({ path: file.path, sha256: sha(raw), bytes: raw.length, mode: 0o600 })
  }
  expect(readdirSync(group).sort()).toEqual(before)
})

test("C2 descriptor的原scope/code/python/输入/读法/index绑定不合即miss，不查询parent live reader", async () => {
  for (const kind of ["source-workspace", "source-root", "source-thread", "source-run", "preview-workspace", "preview-root", "preview-thread", "preview-run", "prepared-workspace", "prepared-root", "prepared-run", "code", "python", "input", "confirmation", "read", "index-sha", "index-bytes", "step-prefix"] as const) {
    const { service, child, r, inherited, options } = await inheritedFixture()
    if (kind === "source-workspace") { inherited.source.workspaceId = randomUUID(); inherited.source.workspaceRoot = path.join(path.dirname(inherited.source.workspaceRoot), inherited.source.workspaceId) }
    if (kind === "source-root") inherited.source.workspaceRoot = path.join(path.dirname(inherited.source.workspaceRoot), "other", inherited.source.workspaceId)
    if (kind === "source-thread") inherited.source.threadId = randomUUID()
    if (kind === "source-run") { inherited.source.preparedRunId = randomUUID(); inherited.directory = path.join(path.dirname(inherited.directory), inherited.source.preparedRunId) }
    if (kind.startsWith("preview-")) { const field = kind.slice(8); inherited.preview[field === "root" ? "workspaceRoot" : field === "run" ? "preparedRunId" : field + "Id"] = field === "root" ? child.w.root : randomUUID() }
    if (kind.startsWith("prepared-")) { const field = kind.slice(9); inherited.preview.prepared[field === "root" ? "workspaceRoot" : field === "run" ? "runId" : field + "Id"] = field === "root" ? child.w.root : randomUUID() }
    if (kind === "code") options.codeSHA256 = sha("other code")
    if (kind === "python") options.pythonSHA256 = sha("other python")
    if (kind === "input") options.prepared.inputs[0]!.sha256 = sha("changed actual input")
    if (kind === "confirmation") (options.prepared.inputs[0] as any).confirmation = { sha256: sha("changed read confirmation"), bytes: 8 }
    if (kind === "read") { options.plan.reads[0]!.name = "changed"; options.prepared.reads = structuredClone(options.plan.reads) }
    if (kind === "index-sha") inherited.indexSHA256 = sha("wrong private index")
    if (kind === "index-bytes") inherited.indexBytes++
    if (kind === "step-prefix") (options.plan.steps[0] as any).predicates[0].value = 2
    service.preparePrefixCache(child.w, options)
    expect(sidecar(r).entries).toEqual([]); expect(child.readCalls).toEqual([])
  }
})

test("C2 descriptor只能指向本child的规范private source路径，links或旧坏group均不能命中", async () => {
  for (const kind of ["parent-live", "outside", "relative", "normalized", "foreign-child", "bad-branch", "source-root", "authority", "callback", "symlink", "hardlink", "old", "missing", "bad-step"] as const) {
    const { service, group, child, r, inherited, options } = await inheritedFixture()
    if (kind === "parent-live") inherited.directory = group
    if (kind === "outside") inherited.directory = path.join(child.w.root, "inputs", path.basename(group))
    if (kind === "relative") inherited.directory = path.relative(child.w.root, inherited.directory)
    if (kind === "normalized") inherited.directory += "/../" + path.basename(inherited.directory)
    if (kind === "foreign-child") inherited.directory = inherited.directory.replace(child.w.root, fixture().w.root)
    if (kind === "bad-branch") inherited.directory = inherited.directory.replace(/harness-branches\/[^/]+/, "harness-branches/not-a-uuid")
    if (kind === "source-root") inherited.source.workspaceRoot += "/."
    if (kind === "authority") (inherited as any).approved = true
    if (kind === "callback") (inherited as any).assertCurrent = "not a function"
    if (["parent-live", "outside", "relative", "normalized", "foreign-child", "bad-branch", "source-root", "authority", "callback"].includes(kind)) {
      expect(() => service.preparePrefixCache(child.w, options)).toThrow(); continue
    }
    const indexFile = path.join(inherited.directory, "index.json"), index = JSON.parse(readFileSync(indexFile, "utf8"))
    if (kind === "symlink") { const directory = path.dirname(inherited.directory); renameSync(directory, directory + ".kept"); symlinkSync(directory + ".kept", directory) }
    if (kind === "hardlink") { renameSync(indexFile, indexFile + ".kept"); linkSync(indexFile + ".kept", indexFile) }
    if (kind === "old") { index.version = 1; const raw = doc(index); writeFileSync(indexFile, raw); inherited.indexSHA256 = sha(raw); inherited.indexBytes = raw.length }
    if (kind === "missing") renameSync(indexFile, indexFile + ".kept")
    if (kind === "bad-step") writeFileSync(path.join(inherited.directory, index.entries.at(-1).step.path), "corrupt copied step")
    service.preparePrefixCache(child.w, options); expect(sidecar(r).entries).toEqual([])
  }
})

test("C2已选descriptor/callback/source/index/frame/step或ancestor变化均拒本次且不改签来源", async () => {
  for (const kind of ["descriptor", "callback", "source", "preview", "index-binding", "index", "packet", "step", "ancestor", "assert-source", "option-source"] as const) {
    const { service, child, r, inherited, options, state } = await inheritedFixture(), stage = service.preparePrefixCache(child.w, options), input = sidecar(r)
    expect(input.entries).toHaveLength(2)
    if (kind === "descriptor") inherited.directory = path.join(path.dirname(inherited.directory), randomUUID())
    if (kind === "callback") inherited.assertCurrent = () => {}
    if (kind === "source") inherited.source.threadId = randomUUID()
    if (kind === "preview") inherited.preview.preview.steps[0].after.statistics.changed = 1
    if (kind === "index-binding") inherited.indexSHA256 = sha("changed binding")
    if (kind === "option-source") options.inherited = { ...inherited, assertCurrent: () => {} }
    if (kind === "assert-source") state.current = false
    if (kind === "ancestor") { const directory = path.dirname(inherited.directory); renameSync(directory, directory + ".kept"); cpSync(directory + ".kept", directory, { recursive: true }) }
    if (["index", "packet", "step"].includes(kind)) {
      const file = kind === "index" ? path.join(inherited.directory, "index.json") : path.join(inherited.directory, path.basename(input.entries[0][kind].path))
      if (kind === "step") { renameSync(file, file + ".kept"); cpSync(file + ".kept", file) }
      else writeFileSync(file, "changed selected private source")
    }
    expect(() => stage.assertCurrent()).toThrow()
    expect(() => stage.validate(child.preview(r), "legacy", r.output)).toThrow()
    expect(groups(child)).toEqual([])
  }
})

test("C2父report或父ready receipt不能为child签发本次cache，复用仍核step/env/source", async () => {
  for (const kind of ["report-workspace", "report-thread", "report-run", "parent-receipt", "step", "environment", "entry-source"] as const) {
    const { service, child, r, inherited, options } = await inheritedFixture(), stage = service.preparePrefixCache(child.w, options), input = sidecar(r)
    expect(input.entries).toHaveLength(2)
    const out = child.result(r, child.preview(r), ["reused", "reused"], input)
    child.receipt(r, out.p)
    if (kind === "report-workspace") out.report.workspaceId = inherited.source.workspaceId
    if (kind === "report-thread") out.report.threadId = inherited.source.threadId
    if (kind === "report-run") out.report.runId = inherited.source.preparedRunId
    if (kind === "parent-receipt") child.receipts.set(r.options.runId, inherited.preview)
    if (kind === "step") out.p.steps[0]!.after.proof.contentHash = sha("changed actual proof")
    if (kind === "environment") { out.report.environment.platform.release = "changed actual environment"; out.report.environmentSHA256 = sha(canonical(out.report.environment)) }
    if (kind === "entry-source") out.report.entries[0]!.source.threadId = r.options.threadId
    expect(() => stage.finish(out.p, out.save(), r.output)).toThrow()
    expect(groups(child)).toEqual([])
  }
})

test("C2 export对缺失/旧/坏index及任一pair/source绑定只返回null，不阻断branch facts", async () => {
  for (const kind of ["missing", "old", "bad-index", "index-authority", "last-packet", "last-step", "step-projection", "step-mode", "source", "preview-digest", "preview-steps"] as const) {
    const { service, f, first, group } = await populated(), receipt = structuredClone(f.receipts.get(first.options.runId))
    expect(typeof service.inspectPrefixCacheGroup).toBe("function")
    const file = path.join(group, "index.json"), index = JSON.parse(readFileSync(file, "utf8")), last = index.entries.at(-1)
    if (kind === "missing") renameSync(group, group + ".kept")
    if (kind === "old") { index.version = 1; writeFileSync(file, doc(index)) }
    if (kind === "bad-index") writeFileSync(file, "bad index")
    if (kind === "index-authority") { index.approved = true; writeFileSync(file, doc(index)) }
    if (kind === "last-packet") writeFileSync(path.join(group, last.packet.path), "bad last packet")
    if (kind === "last-step") writeFileSync(path.join(group, last.step.path), "bad last step")
    if (kind === "step-projection") { const raw = doc({ ...receipt.preview.steps.at(-1), approved: true }); writeFileSync(path.join(group, last.step.path), raw); last.step.sha256 = sha(raw); last.step.bytes = raw.length; writeFileSync(file, doc(index)) }
    if (kind === "step-mode") chmodSync(path.join(group, last.step.path), 0o644)
    if (kind === "source") receipt.threadId = randomUUID()
    if (kind === "preview-digest") receipt.previewDigest = sha("forged preview digest")
    if (kind === "preview-steps") { receipt.preview.steps.pop(); receipt.previewDigest = sha(canonical(receipt.preview)); index.previewDigest = receipt.previewDigest; writeFileSync(file, doc(index)) }
    expect(service.inspectPrefixCacheGroup(f.w, receipt)).toBeNull()
  }
})

test("C2没有descriptor不发现嵌套父cache；显式继承只选一致前缀且模型变化仍可复用", async () => {
  const { service, child, r, inherited } = await inheritedFixture()
  service.preparePrefixCache(child.w, r.options); expect(sidecar(r).entries).toEqual([])
  const changed = child.run(); (changed.options.plan.steps[1] as any).factor = .01
  const changedStage = service.preparePrefixCache(child.w, { ...changed.options, inherited }), input = sidecar(changed)
  expect(input.entries).toHaveLength(1)
  const out = child.result(changed, child.preview(changed), ["reused", "computed"], input)
  expect(changedStage.validate(out.p, out.stdout, changed.output)).toBeUndefined()
  const model = child.run(); model.options.plan.model.vcov = "HC1"
  const modelStage = service.preparePrefixCache(child.w, { ...model.options, inherited }), modelInput = sidecar(model)
  expect(modelInput.entries).toHaveLength(2)
  const modelOut = child.result(model, child.preview(model), ["reused", "reused"], modelInput)
  expect(modelStage.validate(modelOut.p, modelOut.stdout, model.output)).toBeUndefined()
})

test("C2 source callback检查期间选中bytes改变也需当次拒绝", async () => {
  const { service, child, inherited, options } = await inheritedFixture()
  let mutate = false
  inherited.assertCurrent = () => { if (mutate) { mutate = false; writeFileSync(path.join(inherited.directory, "index.json"), "changed during origin check") } }
  const stage = service.preparePrefixCache(child.w, options)
  mutate = true
  expect(() => stage.assertCurrent()).toThrow()
})
