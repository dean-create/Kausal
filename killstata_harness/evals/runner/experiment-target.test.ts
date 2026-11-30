import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { BudgetOwner } from "./budget"
import { createExperimentFactory, createPlanExperimentFactory, type ExperimentPolicy } from "./experiment"
import { endpointId } from "../../packages/model-adapter/src/accounting"
import { startAdapter } from "../../packages/model-adapter/src/server"
import { bindingOf } from "../../apps/gateway/src/bindings"

const ROOT = path.resolve(import.meta.dir, "../.."), hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
const TARGETS = { deepseek: "deepseek-synthetic", zhipu: "GLM-5.3-Flash", qwen: "Qwen-synthetic", moonshot: "Kimi-synthetic", minimax: "MiniMax-synthetic" } as const
const experimentProviders = Object.keys(TARGETS) as (keyof typeof TARGETS)[]
function fixture(provider = "deepseek", baseURL = "http://127.0.0.1:12345/v1", extra: object = {}, limit: number | null = 1000) {
  const dir = mkdtempSync(path.join(ROOT, ".cache/experiment-target-")), sourceRoot = path.join(dir, "source"), controlDirectory = path.join(dir, "control")
  mkdirSync(path.join(sourceRoot, "cases/c1"), { recursive: true }); mkdirSync(controlDirectory)
  writeFileSync(path.join(sourceRoot, "main.ts"), "export const synthetic = true\n"); writeFileSync(path.join(sourceRoot, "score.py"), "print('synthetic')\n")
  const files = { "case.json": JSON.stringify({ id: "c1", data: [] }), "prompt.txt": "synthetic question" }
  for (const [file, value] of Object.entries(files)) writeFileSync(path.join(sourceRoot, "cases/c1", file), value)
  BudgetOwner.create(controlDirectory, { ownerId: "synthetic-target-owner", limit })
  mkdirSync(path.join(controlDirectory, "approvals"))
  const policy = { sourceRoot, controlDirectory, ownerId: "synthetic-target-owner", limit, sourcePaths: ["main.ts", "score.py"], allowedBaseURL: baseURL, ...extra } as ExperimentPolicy
  const factory = createExperimentFactory(policy), sourcePins = factory.sourcePins(), now = Date.now()
  const manifest: any = { schema: "killstata_experiment_manifest", version: 1, experimentId: "target-1", batchId: "target-1", provider, createdAt: now - 1000, expiresAt: now + 120000, sourcePins,
    scorer: { path: "score.py", sha256: sourcePins["score.py"], version: "synthetic" }, roles: ["primary"], model: TARGETS[provider as keyof typeof TARGETS] ?? "invalid-synthetic-model", baseURL,
    maxRequests: 1, maxInputBytes: 10000, maxOutputTokens: 32, reservationTokens: 80, estimatedTokens: 80, stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" },
    cases: [{ id: "c1", directory: "cases/c1", reps: 1, files: Object.fromEntries(Object.entries(files).map(([file, value]) => [file, hash(value)])), preset: { mainSpecCard: null, answers: [], readSpecs: {} } }] }
  const manifestPath = path.join(dir, "manifest.json"), approvalPath = path.join(controlDirectory, "approvals/a.json")
  function approve() { writeFileSync(manifestPath, JSON.stringify(manifest)); writeFileSync(approvalPath, JSON.stringify({ schema: "killstata_experiment_approval", version: 1, manifestSha256: hash(readFileSync(manifestPath)), approvalRef: "synthetic-target-reference", approvedAt: now, expiresAt: now + 100000 })) }
  approve()
  return { dir, sourceRoot, controlDirectory, policy, factory, manifest, manifestPath, approvalPath, approve, selection: { caseId: "c1", rep: 1, role: "primary" } }
}

test("默认DeepSeek start packet保旧字段与会计同ref", () => {
  const f = fixture(); f.factory.prepare(f.manifestPath, f.approvalPath)
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  try {
    const packet = run.start({ readKey: () => "synthetic-key", start: options => options })
    expect(Object.keys(packet)).toEqual(["accounting", "model", "baseURL", "apiKey"]); expect(packet.accounting).toBe(run.accounting)
  } finally { run.close() }
})

for (const provider of experimentProviders) test(`${provider} factory实际fake请求精确model/URL，会计同ref且批次数尽后0新增`, async () => {
  const requests: any[] = []
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { requests.push({ url: req.url, authorization: req.headers.get("authorization"), body: await req.json() }); return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "synthetic" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\ndata: [DONE]\n\n`) } })
  const baseURL = `http://127.0.0.1:${upstream.port}/v1`, f = fixture(provider, baseURL, { provider, modelPrefix: TARGETS[provider] })
  let keys = 0
  try {
    f.factory.prepare(f.manifestPath, f.approvalPath); const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
    let adapter: ReturnType<typeof startAdapter> | undefined
    try {
      const packet = run.start({ readKey() { keys++; return "synthetic-key" }, start: options => options })
      expect(packet.accounting).toBe(run.accounting)
      if (provider !== "deepseek") expect(packet).toHaveProperty("providerId", provider); else expect(packet).not.toHaveProperty("providerId")
      adapter = startAdapter({ accounting: packet.accounting, model: packet.model, upstreamBaseURL: packet.baseURL, apiKey: () => packet.apiKey })
      const send = () => fetch(`http://127.0.0.1:${adapter!.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: f.manifest.model, input: [] }) })
      const first = await send(); expect(first.status).toBe(200); expect(await first.text()).toContain("response.completed")
      const second = await send(); expect(second.status).toBe(409); await second.text()
      expect(requests).toHaveLength(1); expect(requests[0]).toMatchObject({ url: baseURL + "/chat/completions", authorization: "Bearer synthetic-key", body: { model: f.manifest.model, max_tokens: 32 } })
      expect(run.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 0, requestCount: 1 }); expect(keys).toBe(1)
    } finally { adapter?.stop(true); run.close() }
  } finally { upstream.stop(true) }
})

test("可信provider/prefix policy先拒坏值；错manifest provider/前缀/endpoint在0key/0start处拒绝", () => {
  const good = fixture()
  for (const provider of [null, "", "glm", "unregistered", 1]) expect(() => createExperimentFactory({ ...good.policy, provider } as any)).toThrow()
  for (const modelPrefix of [null, "", " ", "x".repeat(129), "\n", 1]) expect(() => createExperimentFactory({ ...good.policy, modelPrefix } as any)).toThrow()
  for (const mode of ["provider", "prefix", "endpoint"]) {
    const f = fixture("zhipu", undefined, { provider: "zhipu", modelPrefix: "GLM-" }); let keys = 0, starts = 0
    if (mode === "provider") f.manifest.provider = "deepseek"
    if (mode === "prefix") f.manifest.model = "glm-5.3-Flash"
    if (mode === "endpoint") f.manifest.baseURL = "http://127.0.0.1:1/v1"
    f.approve()
    expect(() => { f.factory.prepare(f.manifestPath, f.approvalPath); const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection); try { run.start({ readKey() { keys++; return "synthetic" }, start() { starts++ } }) } finally { run.close() } }).toThrow()
    expect({ keys, starts }).toEqual({ keys: 0, starts: 0 }); expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"), "utf8").trim().split("\n")).toHaveLength(1)
  }
})

for (const unknown of [false, true]) test(`换provider同owner${unknown ? "unknown仍停排" : "known累计不重置"}`, () => {
  const f = fixture(undefined, undefined, {}, null); f.factory.prepare(f.manifestPath, f.approvalPath); const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  const meta = { requestId: "r1", threadId: null, turnId: null, model: f.manifest.model, endpointId: endpointId(f.manifest.baseURL), inputBytes: 10, maxOutputTokens: 32, startedAt: Date.now() }
  try {
    run.start({ readKey: () => "synthetic", start: ({ accounting }) => { accounting.reserve(meta); if (unknown) expect(() => accounting.settle(meta, { outcome: "unknown", reason: "synthetic_missing_usage" })).toThrow(); else accounting.settle(meta, { outcome: "completed", rawUsage: { prompt_tokens: 10, completion_tokens: 4 } }) } })
  } finally { run.close() }
  f.manifest.provider = "zhipu"; f.manifest.model = "GLM-5.3-Flash"; f.manifest.experimentId = "target-2"; f.manifest.batchId = "target-2"; f.approve()
  const second = createExperimentFactory({ ...f.policy, provider: "zhipu", modelPrefix: "GLM-" } as any)
  if (unknown) { let code: unknown; try { second.prepare(f.manifestPath, f.approvalPath) } catch (error) { code = (error as any).code } expect(code).toBe("HALTED") }
  else {
    second.prepare(f.manifestPath, f.approvalPath); const next = second.openRun(f.manifestPath, f.approvalPath, f.selection)
    try { expect(next.snapshot()).toMatchObject({ knownSpent: 14, requestCount: 1 }) } finally { next.close() }
  }
  const owner = BudgetOwner.open(f.controlDirectory, { expectedOwnerId: f.policy.ownerId, expectedLimit: null })
  try { expect(owner.snapshot()).toMatchObject({ knownSpent: unknown ? 0 : 14, outstandingReservation: unknown ? 80 : 0, blocked: unknown }) } finally { owner.close() }
})

test("plan target固定官方DeepSeek/SCNet GLM；无owner也可verify，错误target/路由/prefix/provider真拒且0key/0fetch", () => {
  const f = fixture(), home = path.join(f.dir, "synthetic-home"); mkdirSync(home)
  const code = `import {mkdirSync,writeFileSync,readFileSync} from "node:fs";import path from "node:path";import {createHash} from "node:crypto";import {createPlanExperimentFactory,PLAN_CONTROL_DIR} from ${JSON.stringify(path.join(ROOT, "evals/runner/experiment.ts"))};let keys=0,fetches=0;process.env=new Proxy(process.env,{get(t,k){if(k==='SCNET_API_KEY'||k==='DEEPSEEK_API_KEY'){keys++;throw Error('KEY')}return t[k]}});globalThis.fetch=async()=>{fetches++;throw Error('FETCH')};const seed=JSON.parse(readFileSync(${JSON.stringify(f.manifestPath)},'utf8'));mkdirSync(path.join(PLAN_CONTROL_DIR,'approvals'),{recursive:true});let checks=[];for(const [target,provider,model,baseURL,ok] of [[undefined,'deepseek','synthetic','https://api.deepseek.com/v1',true],['deepseek','deepseek','synthetic','https://api.deepseek.com/v1',true],['scnet-glm','zhipu','GLM-5.3-Flash','https://api.scnet.cn/api/llm/v1',true],['scnet-glm','deepseek','GLM-5.3-Flash','https://api.scnet.cn/api/llm/v1',false],['scnet-glm','zhipu','glm-5.3-Flash','https://api.scnet.cn/api/llm/v1',false],['scnet-glm','zhipu','GLM-5.3-Flash','https://api.scnet.cn/v1',false],['unknown','zhipu','GLM-5.3-Flash','https://api.scnet.cn/api/llm/v1',false],[null,'zhipu','GLM-5.3-Flash','https://api.scnet.cn/api/llm/v1',false]]){let accepted=false;try{const factory=createPlanExperimentFactory(target);const sourcePins=factory.sourcePins();const m={...seed,provider,model,baseURL,sourcePins,scorer:{path:'evals/score.py',sha256:sourcePins['evals/score.py'],version:'synthetic'},cases:seed.cases.map(c=>({...c,directory:${JSON.stringify(path.relative(ROOT, path.join(f.sourceRoot, "cases/c1")))}}))};const file=${JSON.stringify(path.join(f.dir, "plan-manifest.json"))};writeFileSync(file,JSON.stringify(m));const ap=path.join(PLAN_CONTROL_DIR,'approvals/a.json');writeFileSync(ap,JSON.stringify({schema:'killstata_experiment_approval',version:1,manifestSha256:createHash('sha256').update(readFileSync(file)).digest('hex'),approvalRef:'synthetic-only',approvedAt:Date.now(),expiresAt:m.expiresAt}));factory.verify(file,ap);accepted=true}catch{}checks.push({target:target??null,accepted,ok})};console.log(JSON.stringify({checks,keys,fetches}))`
  const child = spawnSync(process.execPath, ["--no-env-file", "-e", code], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", timeout: 20000 })
  expect(child.status).toBe(0)
  const value = JSON.parse(child.stdout.trim()); expect(value.keys).toBe(0); expect(value.fetches).toBe(0); expect(value.checks.every((c: any) => c.accepted === c.ok)).toBe(true)
  expect(() => (createPlanExperimentFactory as any)("unknown")).toThrow()
  for (const target of ["scnet-qwen", "scnet-kimi", "scnet-minimax"]) expect(() => (createPlanExperimentFactory as any)(target)).toThrow()
})

for (const provider of experimentProviders) test(`${provider} factory→Gateway实际Codex线程/steer/无绑定fork均沿实验归属`, async () => {
  let requests = 0, unblock: () => void = () => {}
  const gate = new Promise<void>(resolve => { unblock = resolve })
  const bodies: any[] = []
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { requests++; bodies.push({ url: req.url, body: await req.json() }); await gate; return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "synthetic completed" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\ndata: [DONE]\n\n`) } })
  const baseURL = `http://127.0.0.1:${upstream.port}/v1`, f = fixture(provider, baseURL, { provider, modelPrefix: TARGETS[provider] })
  const originalData = process.env.KILLSTATA_DATA_DIR; process.env.KILLSTATA_DATA_DIR = path.join(f.dir, "data")
  f.manifest.maxInputBytes = 1000000; f.approve()
  f.factory.prepare(f.manifestPath, f.approvalPath); const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  const { startGateway } = await import("../../apps/gateway/src/http")
  const gateway = run.start({ readKey: () => "synthetic-key", start: ({ accounting, model, baseURL, apiKey, providerId }) => startGateway({ port: 0, experiment: { accounting, upstream: { model, baseURL, apiKey }, controlDir: f.controlDirectory, ...(providerId === undefined ? {} : { providerId }) } }) })
  const origin = `http://127.0.0.1:${gateway.server.port}`, headers = { origin, cookie: `ks_session=${gateway.session}`, "content-type": "application/json" }
  const request = (method: string, route: string, body?: unknown) => fetch(origin + route, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const until = async (check: () => boolean) => { const deadline = Date.now() + 15000; while (!check()) { if (Date.now() > deadline) throw Error("synthetic gateway deadline"); await Bun.sleep(20) } }
  try {
    const workspace = await (await request("POST", "/api/workspaces", { name: "synthetic target" })).json()
    const route = `/api/workspaces/${workspace.id}`, thread = await (await request("POST", route + "/threads")).json()
    expect(bindingOf(workspace.id, thread.id)).toEqual({ provider, model: f.manifest.model })
    const first = await request("POST", route + `/threads/${thread.id}/turns`, { text: "synthetic only" }); expect(first.status).toBe(202); const started = await first.json()
    await until(() => requests === 1)
    const steer = await request("POST", route + `/threads/${thread.id}/steer`, { text: "synthetic addendum", turnId: started.turnId }); expect(steer.status).toBe(202); await steer.text()
    unblock(); await until(() => !gateway.workers.get(workspace.id)!.hasActive() && run.snapshot().knownSpent === 14)
    expect(bodies).toHaveLength(1); expect(bodies[0]).toMatchObject({ url: baseURL + "/chat/completions", body: { model: f.manifest.model, max_tokens: 32 } })
    const bindingsFile = path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces", workspace.id, "thread-bindings.json")
    writeFileSync(bindingsFile, "{}")
    const forked = await request("POST", route + `/threads/${thread.id}/fork`, {}); expect(forked.status).toBe(201); const fork = await forked.json()
    expect(bindingOf(workspace.id, fork.id)).toEqual({ provider, model: f.manifest.model }); expect(run.snapshot().requestCount).toBe(1)
  } finally {
    unblock(); await Promise.all([...gateway.workers.values()].map(worker => worker.stopAndWait())); gateway.stop(); run.close(); upstream.stop(true)
    if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData
  }
}, 45000)

test("Gateway非法实验provider直接拒绝，不静默默认", async () => {
  const { startGateway } = await import("../../apps/gateway/src/http")
  const accounting = { maxOutputTokens: 32, reserve() {}, settle() {} }
  for (const providerId of [null, "", "glm", "unregistered", 1]) {
    let gateway: ReturnType<typeof startGateway> | undefined
    try { expect(() => { gateway = startGateway({ port: 0, experiment: { accounting, upstream: { model: "synthetic", baseURL: "http://127.0.0.1:1/v1", apiKey: "synthetic-key" }, controlDir: "/synthetic-control", providerId } as any }) }).toThrow() }
    finally { gateway?.stop() }
  }
})

for (const provider of experimentProviders) test(`${provider} 的错provider/model/URL均在0key/0start且原账未grant处拒绝`, () => {
  for (const mode of ["provider", "model", "url"]) {
    const f = fixture(provider, undefined, { provider, modelPrefix: TARGETS[provider] }); let keys = 0, starts = 0
    if (mode === "provider") f.manifest.provider = provider === "deepseek" ? "qwen" : "deepseek"
    if (mode === "model") f.manifest.model = "unapproved-" + f.manifest.model
    if (mode === "url") f.manifest.baseURL = "http://127.0.0.1:2/v1"
    f.approve()
    expect(() => {
      f.factory.prepare(f.manifestPath, f.approvalPath)
      const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
      try { run.start({ readKey() { keys++; return "synthetic" }, start() { starts++ } }) } finally { run.close() }
    }).toThrow()
    expect({ keys, starts }).toEqual({ keys: 0, starts: 0 })
    expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"), "utf8").trim().split("\n")).toHaveLength(1)
  }
})
