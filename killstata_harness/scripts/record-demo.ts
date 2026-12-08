// 本机假上游驱动真实 Gateway/Codex/引擎；不读取 .env，不请求真实 Provider。
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { GatewayEvent, MainSpec, QuestionCard } from "../packages/contract/src"
import type { DemoManifest, DemoRecording } from "../apps/web/src/demo-format"
import { validateDemoManifest, validateDemoRecording } from "../apps/web/src/demo-loader"

const ROOT = path.resolve(import.meta.dir, ".."), FIXTURES = path.join(ROOT, "engine/tests/fixtures"), KEY = "scripted-demo-only-key"
const INPUTS = [
  { path: "synthetic_panel_predictors.csv", sha256: "c77c54d25b2d93dcc5bccf316f5a85883517fbf8e474ca61a08f9f8ea132b36c", bytes: 989, rows: 48 },
  { path: "synthetic_panel_outcomes.csv", sha256: "47ea4a98eb6f1a8cb51ee695fdc352f0ff5f220c42c17f6fb98c2b6c71b24c92", bytes: 1115, rows: 50 },
] as const
const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n"

export function verifyPublicInputs(directory: string) {
  return INPUTS.map((input) => {
    const file = path.join(directory, input.path)
    if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error("公开输入必须是普通文件")
    const bytes = readFileSync(file)
    if (bytes.length !== input.bytes || hash(bytes) !== input.sha256) throw new Error(`公开输入 SHA 不符：${input.path}`)
    return { ...input, content: bytes }
  })
}

const ROLES = { dependent: "y", explanatory: ["x"], controls: [], fixedEffects: ["unit_id", "year"], clusterBy: ["unit_id"] }
function demoCoefficientName(result: any): string {
  const names = result?.coefficients?.names
  if (!Array.isArray(names) || names.length !== 1 || result.coefficients.estimate?.length !== 1) throw new Error("FE 系数列与公开规格不符")
  if (names[0] === "x" && result.schema_version !== 2) return "x"
  let roles: unknown, name: unknown
  try { roles = JSON.parse(result.spec); name = JSON.parse(names[0]) } catch { throw new Error("受管系数列来源或角色不符") }
  if (result.schema_version !== 2 || result.evidence?.["/coefficients/names"]?.source !== "managed_execution" || !isDeepStrictEqual(roles, ROLES)
    || result.dependent !== "y" || !isDeepStrictEqual(result.fixed_effects, ROLES.fixedEffects) || !isDeepStrictEqual(result.clusters?.variables, ROLES.clusterBy)
    || name !== "x" || names[0] !== JSON.stringify(name)) throw new Error("受管系数列来源或角色不符")
  return names[0]
}
export function readDemoFacts(result: any, inspection: any): DemoRecording["meta"]["facts"] {
  if (result?.library !== "pyfixest" || result.nobs !== 48 || result.clusters?.counts?.unit_id !== 8 ||
    inspection?.leftRows !== 48 || inspection.rightRows !== 50 || inspection.matchedRows !== 48 || inspection.entityCount !== 8 ||
    JSON.stringify(inspection.years) !== "[2015,2020]") throw new Error("样本事实与公开基线不符")
  demoCoefficientName(result)
  const coefficient = result.coefficients.estimate[0]
  if (!Number.isFinite(coefficient) || Math.abs(coefficient - 2.5) > 1e-10) throw new Error("FE 系数与公开 DGP 不符")
  return { leftRows: inspection.leftRows, rightRows: inspection.rightRows, matchedRows: inspection.matchedRows, entityCount: inspection.entityCount, years: inspection.years, feCoefficient: coefficient }
}

/** 只接受事前明确的整题；预览行也在完整卡内，不默认批准其它交互。 */
export function verifyDemoSpecQuestion(question: unknown, card: QuestionCard, confirmLabel: string) {
  const expected = { id: "spec", header: "确认主规格", question: "请确认这次要估计的主规格。确认后才能交付估计结果；不对的话选“需要修改”并写下要改什么。", isOther: true,
    options: [{ label: confirmLabel, description: "按这张卡估计和交付" }, { label: "需要修改", description: "在下面写明要改什么" }], card }
  if (!isDeepStrictEqual(question, expected)) throw new Error("完整主规格问题或实际预览与预设不符")
}

/** 只保留显示需要的 UI 投影，未知事件/条目不发布。 */
export function sanitizeEvents(events: { t: number; ev: any }[], roots: string[], secrets: string[], display?: { path: string; record: any }): DemoRecording["events"] {
  const picked: { t: number; ev: any }[] = []
  const simple = new Set(["turn.started", "turn.completed", "interaction.requested", "interaction.resolved", "delivery.created", "decision.recorded", "result.saved", "plan.updated", "notice"])
  for (const row of events) {
    const e = row.ev
    if (e.type === "result.saved" && display && e.result?.path === display.path) {
      if (display.record?.schema_version !== 2) throw new Error("公开标签投影只接受本次受管v2结果")
      const name = demoCoefficientName(display.record), terms = e.result.summary?.terms
      if (!Array.isArray(terms) || terms.length !== 1 || terms[0].name !== name || terms[0].estimate !== display.record.coefficients.estimate[0]) throw new Error("公开结果显示与固定产物不符")
      picked.push({ t: row.t, ev: { ...e, result: { ...e.result, summary: { ...e.result.summary, terms: [{ ...terms[0], name: "x" }] } } } })
    } else if (simple.has(e.type)) picked.push({ t: row.t, ev: e })
    else if (e.type === "item.started" || e.type === "item.completed") {
      const item = e.item
      const fields: Record<string, string[]> = { userMessage: ["content"], agentMessage: ["text", "phase"], commandExecution: ["command", "cwd", "aggregatedOutput", "exitCode", "status", "durationMs"], dynamicToolCall: ["tool", "success"] }
      if (!fields[item?.type]) continue
      const safe: any = { id: item.id, type: item.type }
      for (const key of fields[item.type]!) if (item[key] !== undefined) safe[key] = item[key]
      picked.push({ t: row.t, ev: { type: e.type, seq: e.seq, threadId: e.threadId, turnId: e.turnId, item: safe } })
    } else if (e.type === "item.delta" && (e.kind === "text" || e.kind === "output")) picked.push({ t: row.t, ev: e })
  }
  let serialized = JSON.stringify(picked)
  for (const root of [...roots].sort((a, b) => b.length - a.length)) if (root) serialized = serialized.replaceAll(root, "[local]")
  try { assertPublic(serialized, secrets) } catch {
    const fields: string[] = []
    const scan = (value: any, pointer: string) => { if (typeof value === "string") { try { assertPublic(value, secrets) } catch (error) { fields.push(`${pointer} (${(error as Error).message})`) } } else if (value && typeof value === "object") for (const [key, v] of Object.entries(value)) scan(v, `${pointer}.${key}`) }
    scan(JSON.parse(serialized), "events")
    throw new Error(`公开素材含敏感内容：${fields.join(", ")}`)
  }
  return JSON.parse(serialized)
}
function assertPublic(text: string, secrets = [KEY]) {
  if (secrets.some((s) => s && text.includes(s))) throw new Error("公开素材含敏感内容：secret")
  const match = /\/Users\/|\/private\/|\/home\/|\/tmp\/|Bearer\s|ks_session=|[?&]token=|"(?:system|developer)"\s*:/.exec(text)
  if (match) throw new Error(`公开素材含敏感内容：${match[0]}`)
}

const SPEC: MainSpec = { ...ROLES, sample: "两表 unit_id + year 一对一内连接的 48 行，8 个合成实体，2015–2020 年", inference: "实体层面 CRV1 聚类；8 个聚类不足以支持可靠渐近推断", identification: "仅演示条件相关；合成 DGP 数值核对不证明真实研究识别成立",
  execution: { version: 1, reads: [{ name: "predictors", inputName: INPUTS[0].path }, { name: "outcomes", inputName: INPUTS[1].path }],
    steps: [{ kind: "merge", left: "predictors", right: "outcomes", output: "matched", leftOn: ["unit_id", "year"], rightOn: ["unit_id", "year"], relationship: "one_to_one", how: "inner", suffixes: ["_x", "_y"] }], data: "matched",
    model: { engine: "pyfixest.feols@0.70.0", intercept: true, weights: null, vcov: "CRV1", ssc: { k_adj: true, k_fixef: "nonnested", G_adj: true, G_df: "min" }, fixef_rm: "singleton", collin_tol: 1e-10 } } }
const RESULTS = ["model.result.json", "model.result.csv", "run.observed.json", "data.preview.observed.json"]
function sourcePins() {
  const files = ["scripts/record-demo.ts", "codex.lock", "config/base-instructions.md", "config/method-requirements.json", "engine/tests/fixtures/generate_synthetic_panel.py"]
  const walk = (dir: string, extension: string) => { for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const file = `${dir}/${entry.name}`; if (entry.isDirectory() && entry.name !== "__pycache__") walk(file, extension); else if (entry.isFile() && entry.name.endsWith(extension)) files.push(file) } }
  walk("engine/src", ".py")
  for (const dir of ["apps/gateway/src", "packages/codex-client/src", "packages/contract/src", "packages/model-adapter/src"]) walk(dir, ".ts")
  return Object.fromEntries(files.sort().map((file) => [file, hash(readFileSync(path.join(ROOT, file)))]))
}

export async function recordDemo(outputDirectory: string, evidenceDirectory: string) {
  const inputs = verifyPublicInputs(FIXTURES), destination = path.resolve(outputDirectory), evidence = path.resolve(evidenceDirectory)
  if (existsSync(destination)) throw new Error("输出目录已存在，拒绝覆盖")
  mkdirSync(path.join(ROOT, ".cache"), { recursive: true })
  const run = mkdtempSync(path.join(ROOT, ".cache/demo-run-")), data = path.join(run, "data"); mkdirSync(data)
  mkdirSync(evidence, { recursive: true })
  process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = KEY; process.env.KILLSTATA_MODEL = "deepseek-chat"; process.env.KILLSTATA_REPRO_TIMEOUT_MS = "120000"
  const before = sourcePins()
  let phase = 0, requests = 0, confirmed = 0, runId = "", failure: Error | undefined
  const pythonExecutions: any[] = [], children: any[] = [], toolResults: any[] = []
  const chunk = (delta: any, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] })
  const sse = (...values: any[]) => values.map((v) => `data: ${v === "[DONE]" ? v : JSON.stringify(v)}\n\n`).join("")
  const tool = (name: string, args: object) => sse(chunk({ tool_calls: [{ index: 0, id: `demo-${requests}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, "tool_calls"), "[DONE]")
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    try {
      if (++requests > 4) throw new Error("假上游请求超过录制上限")
      const body = await req.json() as any, text = body.messages?.filter((m: any) => m.role === "tool").at(-1)?.content
      if (typeof text === "string") { toolResults.push({ phase, text }); writeFileSync(path.join(evidence, "tool-results.json"), json(toolResults)) }
      let response: string
      if (phase === 0) { phase++; response = tool("research_spec", SPEC) }
      else if (phase === 1) {
        const result = JSON.parse(text)
        if (result.confirmed !== true || !/^[a-f0-9]{16}$/.test(result.specId)) throw new Error("主规格尚未确认：" + text)
        phase++; response = tool("research_run", { specId: result.specId })
      } else if (phase === 2) {
        const result = JSON.parse(text)
        if (result.status !== "completed" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(result.runId) || result.physicalCount !== 48 || result.statisticalNobs !== 48) throw new Error("真实受管估计未成功：" + text)
        runId = result.runId; phase++
        response = tool("research_deliver", { title: "合成面板：双向固定效应", summary: "实际预览、一次完整预设规格确认和受管 FE。固定克隆只核四个标准产物，不证明研究识别有效，也不是完整可携带包。", files: RESULTS.map(file => `managed/${runId}/${file}`), method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" } })
      } else {
        const result = JSON.parse(text)
        if (result.reproduction?.status !== "reproduced" || result.reproduction.files?.length !== 4 || result.reproduction.files.some((f: any) => f.result !== "match")) throw new Error("四产物交付未成功复现：" + text)
        phase++; response = sse(chunk({ content: "已交付合成两表的受管固定效应四个标准产物，固定克隆逐字节一致。派生说明不属于重放范围；这是预设流程演示，未运行其他稳健性，不作因果解释。" }), chunk({}, "stop"), "[DONE]")
      }
      return new Response(response, { headers: { "content-type": "text/event-stream" } })
    } catch (error) { failure = error as Error; return new Response("scripted recording failed", { status: 500 }) }
  } })
  process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
  const { startGateway } = await import("../apps/gateway/src/http")
  const { pythonBin, pythonReadRoots, runtimeDir } = await import("../apps/gateway/src/env")
  const { specCard, CONFIRM_LABEL } = await import("../apps/gateway/src/ledger")
  const { dataChangeRows } = await import("../apps/gateway/src/data-change-card")
  const { readDataChangePreview } = await import("../apps/gateway/src/data-changes")
  const { readCompletedManagedRun } = await import("../apps/gateway/src/managed-run")
  const { buildManagedPortableBundle } = await import("../apps/gateway/src/portable-repro")
  const g = startGateway({ port: 0 }), ctrl = new AbortController(), base = `http://127.0.0.1:${g.server.port}`
  const headers = { origin: base, cookie: `ks_session=${g.session}` }
  const call = async (route: string, body: unknown) => { const res = await fetch(base + route, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }); if (!res.ok) throw new Error(`录制 HTTP ${res.status} ${route}`); return res.json() as Promise<any> }
  const captured: { t: number; ev: GatewayEvent }[] = [], started = Date.now()
  let streamTask: Promise<void> | undefined
  try {
    const ws = (await call("/api/workspaces", { name: "隔离合成演示" })).id
    const response = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
    streamTask = (async () => { let buffer = ""; const decoder = new TextDecoder(); try { for await (const bytes of response.body!) { buffer += decoder.decode(bytes, { stream: true }); let split; while ((split = buffer.indexOf("\n\n")) >= 0) { const block = buffer.slice(0, split); buffer = buffer.slice(split + 2); const line = block.split("\n").find((v) => v.startsWith("data:")); if (line) captured.push({ t: Date.now() - started, ev: JSON.parse(line.slice(5)) }) } } } catch (error) { if (!ctrl.signal.aborted) throw error } })()
    for (const input of inputs) { const res = await fetch(`${base}/api/workspaces/${ws}/files/inputs?name=${input.path}`, { method: "POST", headers, body: input.content }); if (res.status !== 201) throw new Error(`上传未成功：${input.path}`) }
    const thread = (await call(`/api/workspaces/${ws}/threads`, { profile: "managed" })).id
    let turn: any
    const worker = g.workers.get(ws)!, originalExec = (worker as any).exec
    const runtime = path.join(worker.paths.repro, "demo-runtime")
    const isolated = Object.fromEntries(["HOME", "TMPDIR", "MPLCONFIGDIR", "NUMBA_CACHE_DIR"].map(name => { const dir = path.join(runtime, name.toLowerCase()); mkdirSync(dir, { recursive: true }); return [name, dir] }))
    // 录制仪表只收紧本次进程环境；仍走原Native command/exec和repro权限档案。
    ;(worker as any).exec = async (command: string[], cwd: string, timeout: number, env: Record<string, string> = {}, rpc: any) => {
      const row: any = { command, cwd, env: { ...env, ...isolated }, startedAt: Date.now() }; pythonExecutions.push(row)
      try { const result = await originalExec(command, cwd, timeout, row.env, rpc); Object.assign(row, result); return result }
      finally { row.endedAt = Date.now(); writeFileSync(path.join(evidence, "python-executions.json"), json(pythonExecutions)) }
    }
    const child = (worker as any).rpc?.child
    if (child) { const row = { pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode }; children.push(row); child.once("exit", (exitCode: number | null, signalCode: string | null) => Object.assign(row, { exitCode, signalCode })) }
    turn = await call(`/api/workspaces/${ws}/threads/${thread}/turns`, { text: "这是隔离合成演示。按两表 unit_id/year 一对一内连接的完整 execution 预览并确认一次；y ~ x | unit_id + year、unit_id CRV1。确认后 research_run(specId)，仅交付四个标准产物并固定克隆重放。派生报告不是重放产物或完整可携带包；不作因果解释。" })
    let answered = false
    while (!captured.some(({ ev }) => ev.type === "turn.completed" && ev.turnId === turn.turnId)) {
      if (failure) throw failure
      if (Date.now() - started > 210000) throw new Error("录制等待真实工具超时")
      const pending = captured.filter(({ ev }) => ev.type === "interaction.requested")
      if (pending.length > 1) throw new Error("录制出现额外交互，拒绝自动确认")
      const request = pending[0]?.ev
      if (request?.type === "interaction.requested" && !answered) {
        const i = request.interaction
        if (i.kind !== "question" || i.questions.length !== 1 || i.questions[0]?.id !== "spec" || i.questions[0]?.card?.title !== "主规格卡") throw new Error("录制出现非预设交互，拒绝自动确认")
        const ready = readdirSync(path.join(worker.paths.codexHome, "harness-runs")).filter(id => existsSync(path.join(worker.paths.codexHome, "harness-runs", id, "preview.json")))
        if (ready.length !== 1) throw new Error("实际预览来源不唯一")
        const receipt = readDataChangePreview(worker.paths, ready[0]!)
        if (!receipt || receipt.threadId !== thread || receipt.turnId !== turn.turnId || !isDeepStrictEqual(receipt.spec, SPEC)) throw new Error("实际预览与本回合规格不符")
        const card = specCard(SPEC); card.rows.push(...dataChangeRows(receipt))
        verifyDemoSpecQuestion(i.questions[0], card, CONFIRM_LABEL)
        answered = true; confirmed++
        await call(`/api/workspaces/${ws}/interactions/${i.id}`, { kind: "answers", answers: { spec: [i.questions[0].options[0]!.label] } })
      }
      await Bun.sleep(50)
    }
    if (failure) throw failure
    const deliveryEvent = captured.find(({ ev }) => ev.type === "delivery.created")?.ev
    if (phase !== 4 || confirmed !== 1 || deliveryEvent?.type !== "delivery.created" || deliveryEvent.delivery.reproduction.status !== "reproduced") throw new Error("实际录制链未完成交付和复现")
    const delivery = deliveryEvent.delivery, outputs = path.join(data, "workspaces", ws, "outputs")
    const receipt = readCompletedManagedRun(worker.paths, runId)
    if (!receipt || receipt.version !== 2 || receipt.threadId !== thread || receipt.turnId !== turn.turnId || !isDeepStrictEqual(receipt.spec, SPEC)) throw new Error("受管完成来源与录制不符")
    const frozen = new Map<string, Buffer>()
    if (delivery.files.length !== 4) throw new Error("正式交付必须只有四个标准产物")
    for (const artifact of receipt.artifacts) {
      const bytes = readFileSync(path.join(outputs, artifact.path)), selected = delivery.files.find(file => file.path === artifact.path)
      if (!selected || bytes.length !== artifact.bytes || hash(bytes) !== artifact.sha256 || selected.size !== bytes.length || selected.sha256 !== hash(bytes)) throw new Error("冻结产物字节与私有完成/交付不符")
      frozen.set(artifact.path, bytes)
    }
    const resultPath = receipt.result.path, result = JSON.parse(frozen.get(resultPath)!.toString("utf8"))
    const preview = JSON.parse(frozen.get(`managed/${runId}/data.preview.observed.json`)!.toString("utf8"))
    const final = preview.final.statistics, column = (name: string) => final.columns.find((c: any) => c.name === name)
    const inspection = { leftRows: preview.reads[0].state.statistics.rows, rightRows: preview.reads[1].state.statistics.rows, matchedRows: final.rows,
      entityCount: column("unit_id").uniqueNonMissing, years: [column("year").numeric.min, column("year").numeric.max] }
    const facts = readDemoFacts(result, inspection)
    const after = sourcePins(); if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("录制过程中源代码发生变化")
    const enginePins = Object.fromEntries(Object.entries(before).filter(([file]) => file.startsWith("engine/src/")))
    const home = path.join(run, "version-home"); mkdirSync(home)
    const codexVersion = execFileSync(path.join(ROOT, ".cache/npm-codex/node_modules/.bin/codex"), ["--version"], { encoding: "utf8", env: { PATH: process.env.PATH, CODEX_HOME: home, HOME: home }, timeout: 10000 }).trim()
    const recording: DemoRecording = { schema: "killstata_demo_recording", version: 1, meta: { id: "synthetic-panel-v1", title: "公开合成两表：检查、确认、FE 与复现", source: "scripted-offline", thread, note: "合成数据、本机预设上游、真实程序执行；录制时预设回答不是观看者授权，不代表真实 DeepSeek 表现。", toolchain: { codexVersion, pythonVersion: result.environment.python, engineDigest: hash(json(enginePins)) }, facts }, events: sanitizeEvents(captured, [data, run, ROOT, runtimeDir(), ...pythonReadRoots(), base], [KEY, g.session], { path: resultPath, record: result }) }
    const stage = path.join(run, "public"); mkdirSync(path.join(stage, "inputs"), { recursive: true }); mkdirSync(path.join(stage, "outputs"))
    const manifest: DemoManifest = { schema: "killstata_demo_manifest", version: 1, id: "synthetic-panel-v1", recording: { path: "recording.json", sha256: "", bytes: 0 }, files: [] }
    const add = (file: string, bytes: string | Buffer, role: "input" | "output" | "code", rows?: number, skipTextCheck = false) => { if (!skipTextCheck) assertPublic(bytes.toString()); mkdirSync(path.dirname(path.join(stage, file)), { recursive: true }); writeFileSync(path.join(stage, file), bytes); manifest.files.push({ path: file, sha256: hash(bytes), bytes: Buffer.byteLength(bytes), role, ...(rows === undefined ? {} : { rows }) }) }
    // 生成并校验官方离线可携带复现包（脱敏公开演示的 workspaceRoot 宿主路径，再空目录重跑两次验证 100% 逐字节一致）
    const rawBundle = buildManagedPortableBundle(worker.paths, delivery.id)
    const rawBundleProbe = path.join(run, "package.raw.zip")
    const bundleProbe = path.join(run, "package.zip")
    writeFileSync(rawBundleProbe, rawBundle.raw)
    const expectedEntriesJson = execFileSync(pythonBin(), ["-c",
      "import hashlib, json, sys, zipfile\n"
      + "src, dst = sys.argv[1], sys.argv[2]\n"
      + "with zipfile.ZipFile(src, 'r') as zin:\n"
      + "    items = {n: zin.read(n) for n in zin.namelist()}\n"
      + "manifest = json.loads(items['manifest.json'].decode('utf-8'))\n"
      + "pub_root = '/kausal-demo/workspaces/' + manifest['workspaceId']\n"
      + "for meta_name in ('source/prepared.json', 'source/code-manifest.json'):\n"
      + "    doc = json.loads(items[meta_name].decode('utf-8'))\n"
      + "    doc['workspaceRoot'] = pub_root\n"
      + "    raw = (json.dumps(doc, ensure_ascii=False, separators=(',', ':')) + '\\n').encode('utf-8')\n"
      + "    items[meta_name] = raw\n"
      + "    for entry in manifest['files']:\n"
      + "        if entry['path'] == meta_name:\n"
      + "            entry['sha256'] = hashlib.sha256(raw).hexdigest()\n"
      + "            entry['bytes'] = len(raw)\n"
      + "items['manifest.json'] = (json.dumps(manifest, ensure_ascii=False, separators=(',', ':')) + '\\n').encode('utf-8')\n"
      + "with zipfile.ZipFile(dst, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zout:\n"
      + "    for n in sorted(items):\n"
      + "        zi = zipfile.ZipInfo(n, date_time=(1980, 1, 1, 0, 0, 0))\n"
      + "        zi.compress_type = zipfile.ZIP_DEFLATED\n"
      + "        zi.create_system = 3\n"
      + "        zi.external_attr = (0o100444 << 16)\n"
      + "        zout.writestr(zi, items[n], compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)\n"
      + "out = {'expected': {}, 'meta': {}}\n"
      + "for n, raw in items.items():\n"
      + "    if n.startswith('expected/'): out['expected'][n[9:]] = hashlib.sha256(raw).hexdigest()\n"
      + "    if not n.startswith('source/code/'): out['meta'][n] = raw.decode('utf-8')\n"
      + "print(json.dumps(out))\n",
      rawBundleProbe, bundleProbe,
    ], { encoding: "utf8", timeout: 30000 })
    const bundleRaw = readFileSync(bundleProbe)
    const bundle = { raw: bundleRaw, sha256: hash(bundleRaw), bytes: bundleRaw.length }
    const zipInfo = JSON.parse(expectedEntriesJson) as { expected: Record<string, string>; meta: Record<string, string> }
    for (const [entryName, entryText] of Object.entries(zipInfo.meta)) {
      try { assertPublic(entryText, [KEY, g.session]) }
      catch (err) { throw new Error(`复现包内含敏感内容 (${entryName}): ${(err as Error).message}`) }
    }
    const replayHashes: Record<string, string>[] = []
    for (const idx of [1, 2]) {
      const replayOut = path.join(run, `portable-replay-${idx}`)
      const replayStdout = execFileSync(pythonBin(), [bundleProbe, "--output", replayOut], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: isolated.HOME, TMPDIR: isolated.TMPDIR, MPLCONFIGDIR: isolated.MPLCONFIGDIR, NUMBA_CACHE_DIR: isolated.NUMBA_CACHE_DIR },
        timeout: 120000,
      })
      const summary = JSON.parse(replayStdout)
      if (summary.status !== "strict_bytes_match" || summary.exitCode !== 0) throw new Error(`复现包空目录第 ${idx} 次校验未通过：${replayStdout}`)
      const digestMap: Record<string, string> = {}
      for (const name of RESULTS) {
        const expectedSha = zipInfo.expected[name]
        const row = Array.isArray(summary.files) ? summary.files.find((f: any) => f.path === name) : null
        if (!expectedSha || !row || row.status !== "match" || row.expected?.sha256 !== expectedSha || row.actual?.sha256 !== expectedSha) {
          throw new Error(`复现包第 ${idx} 次输出与预期不一致：${name}`)
        }
        digestMap[name] = row.actual.sha256
      }
      replayHashes.push(digestMap)
    }
    if (!isDeepStrictEqual(replayHashes[0], replayHashes[1])) throw new Error("复现包两次空目录重跑结果哈希不一致")
    for (const input of inputs) add(`inputs/${input.path}`, input.content, "input", input.rows)
    for (const [file, bytes] of frozen) add(`outputs/${file}`, bytes, "output")
    add("outputs/package.zip", bundle.raw, "output", undefined, true)
    add("outputs/inspection.json", json({ ...inspection, source: `managed/${runId}/data.preview.observed.json`, scope: "冻结预览统计的只读派生；不是固定克隆重新生成的产物。" }), "output")
    add("outputs/report.md", `# 公开合成面板演示\n\n实际固定产物：${RESULTS.join("、")}。两CSV ${facts.leftRows}/${facts.rightRows}行，一对一内连接${facts.matchedRows}行、${facts.entityCount}实体、2015–2020；pyfixest ${result.library_version} 双FE/CRV1系数${facts.feCoefficient}。8个聚类不足以支持可靠渐近推断，不作因果解释。\n\n完整离线复现包位于 outputs/package.zip（已在两个空目录独立运行 \`python package.zip --output <空目录>\` 两次校验逐字节一致）。本说明与inspection.json仅从冻结四产物/读取回执确定性派生，不属于固定克隆的四文件重放范围。没有运行OLS或完整稳健性，也不替代网页实时计算。公开结果卡仅把受管JSON列名精确投影为x；标准JSON/CSV字节、系数和SHA保持原样；标签投影不是科研或来源认证。\n`, "output")
    add("outputs/reproduction.json", json({ status: delivery.reproduction.status, files: delivery.reproduction.files, portablePackage: { path: "outputs/package.zip", sha256: bundle.sha256, bytes: bundle.bytes, emptyDirReplays: 2, status: "reproduced" }, note: delivery.reproduction.note }), "output")
    add("outputs/source-pins.json", json({ seed: "not applicable: exact rational deterministic DGP", files: before, engineDigest: recording.meta.toolchain.engineDigest }), "code")
    add("README.md", `# 公开合成演示\n\nscripted-offline：本机预设上游驱动真实 Gateway / Codex / pyfixest ${result.library_version}。播放只读，不调用模型或执行程序。一次完整预设确认只用于隔离录制，不代表观看者授权；不是DeepSeek能力或科学识别验收。\n\n公开原CSV 989/1115 bytes，48/50行；one_to_one inner得到48行、8实体、2015–2020。实际受管双FE/CRV1系数与DGP 2.5核对；固定克隆重算四个标准JSON/CSV并逐字节比较。outputs/package.zip 为完整离线可携带复现包（已在空目录连续重跑两次校验逐字节一致），下载后可按包内 source/code/requirements.lock 准备环境并运行 \`python package.zip --output <新的绝对空目录>\` 独立复现（仅验证可带走与计算复现，不替代网页实时计算）。派生report.md/inspection.json未由克隆生成，不授reproduced标签。\n\n公开结果卡将已核受管JSON列名显示为x；canonical产物保留原字节与SHA。DGP无随机数，seed不适用。重新录制：bun --no-env-file scripts/record-demo.ts --output <不存在的新目录> --evidence <本机证据目录>。需受管Python和锁定Codex，不需模型密钥。代码SHA见outputs/source-pins.json；复现不证明研究结论。\n`, "output")
    validateDemoRecording(recording)
    const recorded = json(recording); assertPublic(recorded, [KEY, g.session]); writeFileSync(path.join(stage, "recording.json"), recorded)
    manifest.recording = { path: "recording.json", sha256: hash(recorded), bytes: Buffer.byteLength(recorded) }
    validateDemoManifest(manifest); writeFileSync(path.join(stage, "manifest.json"), json(manifest))
    mkdirSync(path.dirname(destination), { recursive: true }); if (existsSync(destination)) throw new Error("输出目录已存在，拒绝覆盖"); renameSync(stage, destination)
    const proof = { status: "passed", source: "scripted-offline", fakeRequests: requests, realProviderRequests: 0, confirmedSpecs: confirmed, reproduction: delivery.reproduction.status, facts, inputHashes: inputs.map(({ content, ...input }) => input), manifestSha256: hash(json(manifest)), recordingSha256: manifest.recording.sha256, sourcePins: before, toolchain: recording.meta.toolchain, workspaceRoot: worker.paths.root, runId, canonicalArtifacts: receipt.artifacts, pythonExecutions: pythonExecutions.length, fitExecutions: pythonExecutions.filter(row => row.command.includes("killstata_econometrics_engine.managed_execution")).length }
    writeFileSync(path.join(evidence, "run.json"), json(proof)); console.log(json({ output: path.relative(ROOT, destination), fakeRequests: requests, realProviderRequests: 0, reproduction: delivery.reproduction.status, facts }))
    return proof
  } catch (error) { writeFileSync(path.join(evidence, "failure.json"), json({ error: (error as Error).message.replaceAll(ROOT, "[project]"), phase, requests, confirmed })); throw error }
  finally {
    try { for (const worker of g.workers.values()) await worker.stopAndWait() }
    finally { g.dropEventStreams(); ctrl.abort(); await streamTask?.catch(() => {}); g.stop(); upstream.stop(true); writeFileSync(path.join(evidence, "cleanup.json"), json({ children, pythonExecutions: pythonExecutions.length, fitExecutions: pythonExecutions.filter(row => row.command.includes("killstata_econometrics_engine.managed_execution")).length, eventStreamsDropped: true, gatewayStopped: true })) }
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2), output = args[args.indexOf("--output") + 1], evidence = args[args.indexOf("--evidence") + 1]
  if (!args.includes("--output") || !output || !args.includes("--evidence") || !evidence) throw new Error("Usage: bun --no-env-file scripts/record-demo.ts --output <new-directory> --evidence <directory>")
  await recordDemo(output, evidence)
}
