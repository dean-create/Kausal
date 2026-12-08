import { describe, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { fetchAndVerifyDemoFile, loadDemo } from "../apps/web/src/demo-loader"
import { collectDemoAssets } from "./release"
import { recordDemo, readDemoFacts, sanitizeEvents, verifyDemoSpecQuestion, verifyPublicInputs } from "./record-demo"

const root = path.resolve(import.meta.dir, "..")
const fixture = path.join(root, "engine/tests/fixtures")

describe("公开 demo 录制守卫", () => {
  test("仅接纳固定的公开原字节，篡改输入被拒绝", () => {
    expect(verifyPublicInputs(fixture).map((x) => x.bytes)).toEqual([989, 1115])
    const dir = mkdtempSync(path.join(root, ".cache/demo-bad-input-"))
    for (const name of ["predictors", "outcomes"]) writeFileSync(path.join(dir, `synthetic_panel_${name}.csv`), readFileSync(path.join(fixture, `synthetic_panel_${name}.csv`)))
    writeFileSync(path.join(dir, "synthetic_panel_predictors.csv"), "unit_id,year,x\nBAD,2015,0\n")
    expect(() => verifyPublicInputs(dir)).toThrow("公开输入 SHA")
  })

  test("facts 来自实际 save_result/merge 产物，错系数、错样本会拒绝", () => {
    const result = { library: "pyfixest", nobs: 48, coefficients: { names: ["x"], estimate: [2.5] }, clusters: { counts: { unit_id: 8 } } }
    const inspection = { leftRows: 48, rightRows: 50, matchedRows: 48, entityCount: 8, years: [2015, 2020] }
    expect(readDemoFacts(result, inspection).feCoefficient).toBe(2.5)
    expect(() => readDemoFacts({ ...result, coefficients: { names: ["x"], estimate: [-2.5] } }, inspection)).toThrow("FE 系数")
    expect(() => readDemoFacts(result, { ...inspection, matchedRows: 47 })).toThrow("样本事实")
  })

  test("受管固定入口的JSON列名只在明确来源和完整角色下解码", () => {
    const result = { schema_version: 2, library: "pyfixest", nobs: 48, dependent: "y", fixed_effects: ["unit_id", "year"], clusters: { variables: ["unit_id"], counts: { unit_id: 8 } },
      spec: JSON.stringify({ dependent: "y", explanatory: ["x"], controls: [], fixedEffects: ["unit_id", "year"], clusterBy: ["unit_id"] }),
      evidence: { "/coefficients/names": { source: "managed_execution" } }, coefficients: { names: ['"x"'], estimate: [2.5] } }
    const inspection = { leftRows: 48, rightRows: 50, matchedRows: 48, entityCount: 8, years: [2015, 2020] }
    expect(readDemoFacts(result, inspection).feCoefficient).toBe(2.5)
    for (const change of [(r: any) => r.evidence["/coefficients/names"].source = "caller_declared", (r: any) => r.spec = "y ~ x", (r: any) => r.coefficients.names = ['"other"'], (r: any) => r.coefficients.estimate = [-2.5]]) {
      const bad = structuredClone(result); change(bad); expect(() => readDemoFacts(bad, inspection)).toThrow()
    }
  })

  test("只接纳 UI 白名单并脱敏机器路径，密钥命中拒绝", () => {
    const source = [
      { t: 10, ev: { type: "item.completed", seq: 1, threadId: "t", turnId: "r", item: { id: "i", type: "commandExecution", command: "python analyze.py", cwd: "/machine/work/outputs", aggregatedOutput: "OK", secretExtra: "system prompt" } } },
      { t: 20, ev: { type: "raw.rpc", seq: 2, params: { system: "private prompt" } } },
      { t: 30, ev: { type: "item.completed", seq: 3, item: { id: "q", type: "reasoning", text: "private reasoning" } } },
    ]
    const out = sanitizeEvents(source, ["/machine/work"], ["demo-test-key"])
    expect(out).toHaveLength(1)
    expect(JSON.stringify(out)).not.toMatch(/machine|secretExtra|system prompt|private/)
    expect(() => sanitizeEvents([{ t: 0, ev: { type: "notice", seq: 1, level: "warning", message: "demo-test-key" } }], [], ["demo-test-key"])).toThrow("敏感内容")
  })
})

test("真实 Gateway/Codex/引擎录制、完整规格确认、受管交付与固定克隆", async () => {
  const reuse = process.env.KILLSTATA_DEMO_TEST_RECORDING
  const dir = reuse ?? mkdtempSync(path.join(root, ".cache/demo-record-test-"))
  if (!reuse) {
    const child = spawn(process.execPath, ["--no-env-file", path.join(import.meta.dir, "record-demo.ts"), "--output", path.join(dir, "public"), "--evidence", path.join(dir, "evidence")], { cwd: root,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, KILLSTATA_RUNTIME_DIR: process.env.KILLSTATA_RUNTIME_DIR, KILLSTATA_PYTHON: process.env.KILLSTATA_PYTHON }, stdio: ["ignore", "pipe", "pipe"] })
    let log = ""; child.stdout.on("data", (b) => log += b); child.stderr.on("data", (b) => log += b)
    const exit = await new Promise((resolve) => child.on("exit", resolve))
    expect({ exit, log }).toMatchObject({ exit: 0 })
  }
  const recording = JSON.parse(readFileSync(path.join(dir, "public/recording.json"), "utf8"))
  const proof = JSON.parse(readFileSync(path.join(dir, "evidence/run.json"), "utf8"))
  expect(recording.meta.source).toBe("scripted-offline")
  expect(recording.meta.facts).toEqual({ leftRows: 48, rightRows: 50, matchedRows: 48, entityCount: 8, years: [2015, 2020], feCoefficient: 2.5 })
  expect(proof).toMatchObject({ realProviderRequests: 0, confirmedSpecs: 1, reproduction: "reproduced" })
  expect(proof.fakeRequests).toBe(4)
  expect(proof).toMatchObject({ pythonExecutions: 5, fitExecutions: 2 })
  const delivered = recording.events.find((x: any) => x.ev.type === "delivery.created").ev.delivery
  expect(delivered.verification).toBe("verified")
  expect(delivered.inputs.map((x: any) => x.size).sort((a: number, b: number) => a - b)).toEqual([989, 1115])
  expect(delivered.reproduction.status).toBe("reproduced")
  expect(delivered.reproduction.files.every((x: any) => x.result === "match")).toBe(true)
  expect(delivered.files.map((f: any) => path.basename(f.path)).sort()).toEqual(["data.preview.observed.json", "model.result.csv", "model.result.json", "run.observed.json"])
  expect(delivered.reproduction.entrypoint).toBe("killstata_econometrics_engine.managed_execution")
  expect(existsSync(path.join(dir, "public/outputs/analyze.py"))).toBe(false)
  expect(existsSync(path.join(dir, "public/outputs/package.zip"))).toBe(true)
  const canonical = JSON.parse(readFileSync(path.join(dir, "public/outputs", proof.canonicalArtifacts[0].path), "utf8"))
  expect(canonical.library_version).toBe("0.70.0")
  expect(canonical.coefficients.names).toEqual(['"x"'])
  expect(readDemoFacts(canonical, proof.facts)).toEqual(proof.facts)
  const result = recording.events.find((x: any) => x.ev.type === "result.saved").ev.result
  expect(result.summary.terms).toMatchObject([{ name: "x", estimate: 2.5 }])
  expect(readFileSync(path.join(dir, "public/outputs/report.md"), "utf8")).toContain("不属于固定克隆的四文件重放范围")
  const cleanup = JSON.parse(readFileSync(path.join(dir, "evidence/cleanup.json"), "utf8"))
  expect(cleanup).toMatchObject({ eventStreamsDropped: true, gatewayStopped: true, pythonExecutions: 5, fitExecutions: 2 })
  expect(cleanup.children).toHaveLength(1)
  expect(cleanup.children[0]).toMatchObject({ exitCode: 0, signalCode: null })
  expect(JSON.stringify(recording)).not.toMatch(/\/Users\/|\/private\/|scripted-demo-only-key|Bearer|system prompt/)
  const manifest = JSON.parse(readFileSync(path.join(dir, "public/manifest.json"), "utf8"))
  for (const f of [manifest.recording, ...manifest.files]) {
    const bytes = readFileSync(path.join(dir, "public", f.path))
    expect({ bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }).toEqual({ bytes: f.bytes, sha256: f.sha256 })
  }
  const loadedUrls: string[] = []
  const fetcher = (async (url: string | URL | Request) => {
    const u = String(url); loadedUrls.push(u)
    return new Response(readFileSync(path.join(dir, "public", u.replace("/demos/synthetic-panel-v1/", ""))))
  }) as typeof fetch
  const loaded = await loadDemo(undefined, fetcher)
  expect(loaded.recording.meta.facts).toEqual(proof.facts)
  expect(loadedUrls).toEqual(["/demos/synthetic-panel-v1/manifest.json", "/demos/synthetic-panel-v1/recording.json"])
  const pkgBytes = await fetchAndVerifyDemoFile(loaded.manifest, "outputs/package.zip", undefined, fetcher)
  expect(pkgBytes.byteLength).toBeLessThan(800_000)
  const release = mkdtempSync(path.join(root, ".cache/demo-release-check-"))
  mkdirSync(path.join(release, "demos")); cpSync(path.join(dir, "public"), path.join(release, "demos/synthetic-panel-v1"), { recursive: true })
  expect(collectDemoAssets(release, fixture)).toHaveLength(manifest.files.length + 2)
}, 240000)

test("输入读取后发生变动也不能把未校字节公开：隔离读取探针", () => {
  const dir = mkdtempSync(path.join(root, ".cache/demo-binding-test-"))
  for (const name of ["predictors", "outcomes"]) cpSync(path.join(fixture, `synthetic_panel_${name}.csv`), path.join(dir, `synthetic_panel_${name}.csv`))
  const inputs = verifyPublicInputs(dir)
  const source = path.join(dir, inputs[0]!.path), bad = Buffer.from(inputs[0]!.content); bad[0] = 88; writeFileSync(source, bad)
  expect(() => verifyPublicInputs(dir)).toThrow("公开输入 SHA")
  // 公开复制继续使用已校验的同一Buffer；源之后变动不改变待发布字节。
  const published = path.join(dir, "published.csv"); writeFileSync(published, inputs[0]!.content)
  expect(createHash("sha256").update(readFileSync(published)).digest("hex")).toBe(inputs[0]!.sha256)
  expect(readFileSync(source).equals(readFileSync(published))).toBe(false)
})

test("完整确认题拒绝未知选项、正文、预览后缀或卡片参数改变", () => {
  const card = { title: "主规格卡", rows: [{ label: "样本范围", value: "48" }, { label: "预览完整性", value: "pinned" }] }
  const question = { id: "spec", header: "确认主规格", question: "请确认这次要估计的主规格。确认后才能交付估计结果；不对的话选“需要修改”并写下要改什么。", isOther: true,
    options: [{ label: "确认", description: "按这张卡估计和交付" }, { label: "需要修改", description: "在下面写明要改什么" }], card }
  expect(() => verifyDemoSpecQuestion(question, card, "确认")).not.toThrow()
  for (const change of [(q: any) => q.question += "附加授权", (q: any) => q.options.push({ label: "扩权", description: "允许网络" }), (q: any) => q.card.rows[1].value = "changed", (q: any) => q.card.rows.pop()]) {
    const bad = structuredClone(question); change(bad); expect(() => verifyDemoSpecQuestion(bad, card, "确认")).toThrow("完整主规格")
  }
})

test("公开标签投影绑定本次完整受管结果，原名、相似引用和假producer被拒", () => {
  const record = { schema_version: 2, library: "pyfixest", nobs: 48, dependent: "y", fixed_effects: ["unit_id", "year"], clusters: { variables: ["unit_id"], counts: { unit_id: 8 } },
    spec: JSON.stringify({ dependent: "y", explanatory: ["x"], controls: [], fixedEffects: ["unit_id", "year"], clusterBy: ["unit_id"] }),
    evidence: { "/coefficients/names": { source: "managed_execution" } }, coefficients: { names: ['"x"'], estimate: [2.5] } }
  const events = [{ t: 0, ev: { type: "result.saved", seq: 1, result: { path: "managed/id/model.result.json", summary: { terms: [{ name: '"x"', estimate: 2.5 }] } } } }]
  expect((sanitizeEvents(events, [], [], { path: events[0]!.ev.result.path, record })[0]!.ev as any).result.summary.terms[0].name).toBe("x")
  expect((sanitizeEvents(events, [], [])[0]!.ev as any).result.summary.terms[0].name).toBe('"x"')
  for (const name of ["x", '" x"', '"x" ', '"x\\u0000"']) {
    const bad = structuredClone(record); bad.coefficients.names[0] = name
    expect(() => sanitizeEvents(events, [], [], { path: events[0]!.ev.result.path, record: bad })).toThrow()
  }
  const legacy = { ...record, schema_version: 1, coefficients: { names: ["x"], estimate: [2.5] } }
  const legacyEvent = structuredClone(events); legacyEvent[0]!.ev.result.summary.terms[0]!.name = "x"
  expect(() => sanitizeEvents(legacyEvent, [], [], { path: events[0]!.ev.result.path, record: legacy })).toThrow()
  const bad = structuredClone(record); bad.evidence["/coefficients/names"].source = "caller_declared"
  expect(() => sanitizeEvents(events, [], [], { path: events[0]!.ev.result.path, record: bad })).toThrow()
  const changed = structuredClone(events); changed[0]!.ev.result.summary.terms[0]!.estimate = 3
  expect(() => sanitizeEvents(changed, [], [], { path: events[0]!.ev.result.path, record })).toThrow("固定产物")
})

test("已存在输出保持原字节，拒绝覆盖且不启动新研究", async () => {
  const dir = mkdtempSync(path.join(root, ".cache/demo-existing-output-")), marker = path.join(dir, "keep.txt")
  writeFileSync(marker, "original")
  await expect(recordDemo(dir, path.join(dir, "evidence"))).rejects.toThrow("输出目录已存在")
  expect(readFileSync(marker, "utf8")).toBe("original")
  expect(existsSync(path.join(dir, "evidence"))).toBe(false)
})
