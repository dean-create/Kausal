import { afterAll, afterEach, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")
const originalEnv = new Map<string, string | undefined>()
const ENV_KEYS = [
  "KAUSAL_DATA_DIR",
  "KILLSTATA_DATA_DIR",
  "KAUSAL_MODEL",
  "KILLSTATA_MODEL",
  "UPSTREAM_BASE_URL",
  "DEEPSEEK_API_KEY",
  "OLLAMA_API_KEY",
] as const
for (const k of ENV_KEYS) {
  originalEnv.set(k, process.env[k])
  delete process.env[k]
}

const dataDirPath = mkdtempSync(path.join(root, ".cache/stata-do-ollama-test-"))
process.env.KILLSTATA_DATA_DIR = dataDirPath

const seenRequests: Array<{ path: string; auth: string | null }> = []
const fakeOllama = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const u = new URL(req.url)
    seenRequests.push({ path: u.pathname, auth: req.headers.get("authorization") })
    if (u.pathname.endsWith("/models")) {
      return Response.json({
        data: [
          { id: "qwen2.5:7b", name: "Qwen 2.5 7B" },
          { id: "llama3.1:8b", name: "Llama 3.1 8B" },
        ],
      })
    }
    if (u.pathname.endsWith("/chat/completions")) {
      const body = (await req.json().catch(() => ({}))) as any
      const sse = [
        `data: ${JSON.stringify({ id: "cmpl-ollama", object: "chat.completion.chunk", model: body.model ?? "qwen2.5:7b", choices: [{ index: 0, delta: { role: "assistant", content: "Ollama 本地响应正常" }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: "cmpl-ollama", object: "chat.completion.chunk", model: body.model ?? "qwen2.5:7b", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join("")
      return new Response(sse, { headers: { "content-type": "text/event-stream" } })
    }
    return new Response("not found", { status: 404 })
  },
})

const httpMod = await import("../src/http")
const workspacesMod = await import("../src/workspaces")
const ledgerMod = await import("../src/ledger")
const envMod = await import("../src/env")

const gateway = httpMod.startGateway({ port: 0 })
const gwOrigin = `http://127.0.0.1:${gateway.server.port}`
const gwReq = (method: string, route: string, body?: unknown) =>
  fetch(gwOrigin + route, {
    method,
    headers: { origin: gwOrigin, cookie: `ks_session=${gateway.session}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

afterEach(() => {
  seenRequests.length = 0
})

afterAll(() => {
  gateway.stop()
  fakeOllama.stop(true)
  rmSync(dataDirPath, { recursive: true, force: true })
  for (const [k, v] of originalEnv) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

test("免密钥 Ollama 预设：settings/test/models/health/turns 无需密钥正常工作，畸形 URL 仍返回 400 且有密钥厂商不受影响", async () => {
  const settingsRes = await gwReq("GET", "/api/settings")
  expect(settingsRes.status).toBe(200)
  const settingsJson = await settingsRes.json()
  const ollamaBefore = settingsJson.providers.find((p: any) => p.id === "ollama")
  expect(ollamaBefore).toMatchObject({
    id: "ollama",
    requiresApiKey: false,
    configured: false,
    defaultModel: "qwen2.5:7b",
  })
  expect(ollamaBefore.regions[0].baseURL).toBe("http://127.0.0.1:11434/v1")

  // 有密钥厂商在未配密钥时仍拒绝测连/列表/回合
  const dsTest = await gwReq("POST", "/api/settings/test", { provider: "deepseek" })
  expect(dsTest.status).toBe(200)
  expect((await dsTest.json()).ok).toBe(false)

  // 畸形 URL（非 http(s)、含空白、空 authority、不可解析）在测连与保存时返回 400
  for (const badUrl of ["not-a-url", "ftp://127.0.0.1:11434/v1", "http://127.0.0.1:11434/v 1", "http:///v1", "https:///v1", "javascript:alert(1)"]) {
    expect((await gwReq("POST", "/api/settings/test", { provider: "ollama", baseURL: badUrl })).status).toBe(400)
    expect((await gwReq("PUT", "/api/settings", { provider: "ollama", model: "qwen2.5:7b", baseURL: badUrl })).status).toBe(400)
  }

  // 免密钥 Ollama 测试连接无需 Authorization 头即可拉取模型列表
  const ollamaBase = `http://127.0.0.1:${fakeOllama.port}/v1`
  const testRes = await gwReq("POST", "/api/settings/test", { provider: "ollama", baseURL: ollamaBase })
  expect(testRes.status).toBe(200)
  const testJson = await testRes.json()
  expect(testJson.ok).toBe(true)
  expect(testJson.models.map((m: any) => m.id)).toContain("qwen2.5:7b")
  expect(seenRequests.at(-1)).toEqual({ path: "/v1/models", auth: null })

  // 保存为当前活跃厂商后，publicSettings 标为 configured: true 且 /api/health 返回 modelConfigured: true
  const saveRes = await gwReq("PUT", "/api/settings", { provider: "ollama", model: "qwen2.5:7b", baseURL: ollamaBase })
  expect(saveRes.status).toBe(200)
  const saveJson = await saveRes.json()
  expect(saveJson.providers.find((p: any) => p.id === "ollama")?.configured).toBe(true)

  const healthRes = await gwReq("GET", "/api/health")
  expect(healthRes.status).toBe(200)
  const healthJson = await healthRes.json()
  expect(healthJson.version).toBe("0.2.0-beta.1")
  expect(healthJson.model).toBe("qwen2.5:7b")
  expect(healthJson.modelConfigured).toBe(true)

  const modelsRes = await gwReq("GET", "/api/settings/models?provider=ollama")
  expect(modelsRes.status).toBe(200)
  expect((await modelsRes.json()).ok).toBe(true)

  // 免密钥 Ollama 可以直接发起研究回合而不报 409 尚未配置模型密钥
  const ws = (await (await gwReq("POST", "/api/workspaces", { name: "Ollama Turn WS" })).json()) as { id: string }
  const tid = (await (await gwReq("POST", `/api/workspaces/${ws.id}/threads`, { profile: "free" })).json()).id
  const turnRes = await gwReq("POST", `/api/workspaces/${ws.id}/threads/${tid}/turns`, { text: "测试免密钥发起回合" })
  expect(turnRes.status).toBe(202)
  const turnJson = await turnRes.json()
  expect(typeof turnJson.turnId).toBe("string")
})

test("静态 Stata .do 参考脚本导出：正反边界、头部声明、多方法生成且零宿主机路径/密钥泄露", async () => {
  const ws = (await (await gwReq("POST", "/api/workspaces", { name: "Stata Do WS" })).json()) as { id: string }
  const tid = (await (await gwReq("POST", `/api/workspaces/${ws.id}/threads`, { profile: "free" })).json()).id

  // 1) 未确认主规格的线程必须返回 409
  expect((await gwReq("GET", `/api/workspaces/${ws.id}/threads/${tid}/stata-do`)).status).toBe(409)
  expect((await gwReq("GET", `/api/workspaces/${ws.id}/threads/${tid}/stata.do`)).status).toBe(409)

  // 2) 非法或不存在 ID 返回 400 / 404
  expect((await gwReq("GET", `/api/workspaces/${ws.id}/deliveries/not-a-uuid/stata-do`)).status).toBe(400)
  expect((await gwReq("GET", `/api/workspaces/${ws.id}/deliveries/${randomUUID()}/stata-do`)).status).toBe(404)
  expect((await gwReq("GET", `/api/workspaces/${randomUUID()}/deliveries/${randomUUID()}/stata-do`)).status).toBe(404)

  // 3) 写入交付记录：确认主规格前仍拒绝 (409)
  const deliveryId = randomUUID()
  const did2sDeliveryId = randomUUID()
  envMod.inGatewayDataDir(dataDirPath, () => {
    const w = workspacesMod.workspacePaths(ws.id)
    const excelBytes = Buffer.from("placeholder-xlsx")
    writeFileSync(path.join(w.inputs, "panel_data.xlsx"), excelBytes)
    mkdirSync(path.join(w.inputs, ".ks-meta"), { recursive: true })
    writeFileSync(path.join(w.inputs, ".ks-meta/panel_data.xlsx.read.json"), JSON.stringify({ sha256: createHash("sha256").update(excelBytes).digest("hex"), sheet: "Data_可读", headerRows: 1, confirmedBy: "user" }))

    const resultJson = JSON.stringify({ schema_version: 2, dependent: "y_out", coefficients: { names: ["treat"], estimate: [1.2] } })
    const resultSha = createHash("sha256").update(resultJson).digest("hex")
    const snapFiles = path.join(w.deliveries, deliveryId, "files")
    mkdirSync(snapFiles, { recursive: true })
    writeFileSync(path.join(snapFiles, "res.json"), resultJson)
    const deliveryDoc = {
      id: deliveryId,
      threadId: tid,
      title: "双向固定效应基准回归",
      summary: "测试导出",
      createdAt: Date.now(),
      files: [{ path: "res.json", size: Buffer.byteLength(resultJson), sha256: resultSha, role: "result" }],
      verification: "unverified",
      reproduction: { status: "not_requested", reason: "测试", files: [], note: "测试" },
      ledger: {
        estimation: true,
        mainResult: "res.json",
        method: { kind: "panel_fe", label: "面板固定效应", implementation: "library", diagnostics: [], strictness: "flag" },
        decisions: [],
        checks: [],
      },
      inputs: [{ path: "panel_data.xlsx", size: excelBytes.length, sha256: createHash("sha256").update(excelBytes).digest("hex") }],
      environment: {},
    }
    writeFileSync(path.join(w.deliveries, `${deliveryId}.json`), JSON.stringify(deliveryDoc))
    writeFileSync(path.join(w.deliveries, deliveryId, "manifest.json"), JSON.stringify(deliveryDoc))

    // 额外构造交错 DID 交付用于覆盖 did2s 命令生成
    const did2sResult = JSON.stringify({
      schema_version: 2,
      dependent: "lemp",
      treatmentVar: "did2s_treated",
      entityVar: "countyreal",
      timeVar: "year",
      relativeTimeVar: "event_time",
      clusterVar: "countyreal",
      referencePeriod: -1,
      covariates: ["lpop"],
      coefficients: { names: ["event_time::0"], estimate: [-0.04] },
    })
    const did2sFiles = path.join(w.deliveries, did2sDeliveryId, "files")
    mkdirSync(did2sFiles, { recursive: true })
    writeFileSync(path.join(did2sFiles, "did2s.json"), did2sResult)
    const csvSha = createHash("sha256").update("a,b\n1,2\n").digest("hex")
    const did2sDoc = {
      id: did2sDeliveryId,
      threadId: tid,
      title: "交错 DID 事件研究",
      summary: "did2s 导出",
      createdAt: Date.now() + 10,
      files: [{ path: "did2s.json", size: Buffer.byteLength(did2sResult), sha256: createHash("sha256").update(did2sResult).digest("hex"), role: "result" }],
      verification: "unverified",
      reproduction: { status: "not_requested", reason: "测试", files: [], note: "测试" },
      ledger: {
        estimation: true,
        mainResult: "did2s.json",
        method: { kind: "staggered_did", label: "交错 DID", implementation: "library", diagnostics: [], strictness: "flag" },
        decisions: [],
        checks: [],
      },
      inputs: [{ path: "mpdta.csv", size: 8, sha256: csvSha }],
      environment: {},
    }
    writeFileSync(path.join(w.deliveries, `${did2sDeliveryId}.json`), JSON.stringify(did2sDoc))
    writeFileSync(path.join(w.deliveries, did2sDeliveryId, "manifest.json"), JSON.stringify(did2sDoc))
  })

  // 未确认主规格前，即使交付存在也应返回 409（绝不编造）
  expect((await gwReq("GET", `/api/workspaces/${ws.id}/deliveries/${deliveryId}/stata-do`)).status).toBe(409)

  // 4) 确认主规格后，两个路由均返回 200 及正确内容与响应头
  envMod.inGatewayDataDir(dataDirPath, () => {
    const w = workspacesMod.workspacePaths(ws.id)
    ledgerMod.confirmMainSpec(
      w,
      tid,
      "turn-spec-1",
      ledgerMod.parseMainSpec({
        dependent: "y_out",
        explanatory: ["treat"],
        controls: ["size", "lev"],
        sample: "有效观测样本",
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["city_id"],
        inference: "按城市聚类稳健标准误",
        identification: "双向固定效应",
      }),
    )
  })

  for (const route of [
    `/api/workspaces/${ws.id}/deliveries/${deliveryId}/stata-do`,
    `/api/workspaces/${ws.id}/deliveries/${deliveryId}/stata.do`,
  ]) {
    const res = await gwReq("GET", route)
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="repro-${deliveryId.slice(0, 8)}.do"`)
    const body = await res.text()
    expect(body).toContain("* 随附参考脚本，未在 Stata 中运行")
    expect(body).toContain('import excel using "inputs/panel_data.xlsx", sheet("Data_可读") firstrow clear')
    expect(body).toContain("reghdfe y_out treat size lev, absorb(firm_id year) vce(cluster city_id)")
    expect(body).not.toContain("/Users/")
    expect(body).not.toContain(dataDirPath)
  }

  // 交错 DID did2s 导出验证
  const did2sRes = await gwReq("GET", `/api/workspaces/${ws.id}/deliveries/${did2sDeliveryId}/stata.do`)
  expect(did2sRes.status).toBe(200)
  const did2sBody = await did2sRes.text()
  expect(did2sBody).toContain('import delimited using "inputs/mpdta.csv", clear')
  expect(did2sBody).toContain("did2s y_out, first_stage(lpop i.countyreal i.year) second_stage(ib(-1).event_time) treatment(did2s_treated) cluster(countyreal)")
  expect(did2sBody.split("\n").find((l) => l.startsWith("did2s "))).not.toContain("|")
  expect(did2sBody).not.toContain(dataDirPath)

  // 线程级路由在确认主规格后返回 200
  const threadDoRes = await gwReq("GET", `/api/workspaces/${ws.id}/threads/${tid}/stata-do`)
  expect(threadDoRes.status).toBe(200)
  expect(await threadDoRes.text()).toContain("随附参考脚本，未在 Stata 中运行")
})

test("静态 Stata .do 导出回归：路径脱敏、sheet 宏过滤、子目录 readSpec、ivregress 因子语法与无协变量 did2s", async () => {
  const ws = (await (await gwReq("POST", "/api/workspaces", { name: "Stata Do Regression WS" })).json()) as { id: string }
  const tid = (await (await gwReq("POST", `/api/workspaces/${ws.id}/threads`, { profile: "free" })).json()).id

  const ivDeliveryId = randomUUID()
  const did2sNoCovId = randomUUID()
  envMod.inGatewayDataDir(dataDirPath, () => {
    const w = workspacesMod.workspacePaths(ws.id)
    const excelBytes = Buffer.from("nested-xlsx")
    mkdirSync(path.join(w.inputs, "nested"), { recursive: true })
    writeFileSync(path.join(w.inputs, "nested/sub_panel.xlsx"), excelBytes)
    mkdirSync(path.join(w.inputs, ".ks-meta/nested"), { recursive: true })
    writeFileSync(
      path.join(w.inputs, ".ks-meta/nested/sub_panel.xlsx.read.json"),
      JSON.stringify({
        sha256: createHash("sha256").update(excelBytes).digest("hex"),
        sheet: 'SubSheet" $global_var `local_var\'; \\ \n!rm',
        headerRows: 1,
        confirmedBy: "user",
      }),
    )

    ledgerMod.confirmMainSpec(
      w,
      tid,
      "turn-reg-1",
      ledgerMod.parseMainSpec({
        dependent: "/Users/secret/private_y",
        explanatory: ["/home/alice/x1", "/tmp/x2", "/var/folders/x3", "/private/var/x4", "C:\\Users\\secret\\col_x"],
        controls: ["$(rm -rf)", "`local_macro'", "$global_macro", 'c1"; !rm; "'],
        sample: "有效观测样本",
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        inference: "按企业聚类稳健标准误",
        identification: "工具变量两阶段",
      }),
    )

    const ivJson = JSON.stringify({
      schema_version: 2,
      treatmentVar: "treat",
      instruments: ["z_iv"],
      coefficients: { names: ["treat"], estimate: [0.5] },
    })
    const ivSnap = path.join(w.deliveries, ivDeliveryId, "files")
    mkdirSync(ivSnap, { recursive: true })
    writeFileSync(path.join(ivSnap, "iv.json"), ivJson)
    const ivDoc = {
      id: ivDeliveryId,
      threadId: tid,
      title: "IV 回归",
      summary: "iv",
      createdAt: Date.now(),
      files: [{ path: "iv.json", size: Buffer.byteLength(ivJson), sha256: createHash("sha256").update(ivJson).digest("hex"), role: "result" }],
      verification: "unverified",
      reproduction: { status: "not_requested", reason: "测试", files: [], note: "测试" },
      ledger: {
        estimation: true,
        mainResult: "iv.json",
        method: { kind: "iv", label: "工具变量", implementation: "library", diagnostics: [], strictness: "flag" },
        decisions: [],
        checks: [],
      },
      inputs: [{ path: "nested/sub_panel.xlsx", size: excelBytes.length, sha256: createHash("sha256").update(excelBytes).digest("hex") }],
      environment: {},
    }
    writeFileSync(path.join(w.deliveries, `${ivDeliveryId}.json`), JSON.stringify(ivDoc))
    writeFileSync(path.join(w.deliveries, ivDeliveryId, "manifest.json"), JSON.stringify(ivDoc))

    const did2sNoCovJson = JSON.stringify({
      schema_version: 2,
      treatmentVar: "treat",
      entityVar: "firm_id",
      timeVar: "year",
      relativeTimeVar: "rel_t",
      clusterVar: "firm_id",
      referencePeriod: -1,
      covariates: [],
      coefficients: { names: ["rel_t::0"], estimate: [0.2] },
    })
    const didSnap = path.join(w.deliveries, did2sNoCovId, "files")
    mkdirSync(didSnap, { recursive: true })
    writeFileSync(path.join(didSnap, "did.json"), did2sNoCovJson)
    const didDoc = {
      id: did2sNoCovId,
      threadId: tid,
      title: "无协变量 did2s",
      summary: "did2s",
      createdAt: Date.now() + 5,
      files: [{ path: "did.json", size: Buffer.byteLength(did2sNoCovJson), sha256: createHash("sha256").update(did2sNoCovJson).digest("hex"), role: "result" }],
      verification: "unverified",
      reproduction: { status: "not_requested", reason: "测试", files: [], note: "测试" },
      ledger: {
        estimation: true,
        mainResult: "did.json",
        method: { kind: "staggered_did", label: "交错 DID", implementation: "library", diagnostics: [], strictness: "flag" },
        decisions: [],
        checks: [],
      },
      inputs: [{ path: "nested/sub_panel.xlsx", size: excelBytes.length, sha256: createHash("sha256").update(excelBytes).digest("hex") }],
      environment: {},
    }
    writeFileSync(path.join(w.deliveries, `${did2sNoCovId}.json`), JSON.stringify(didDoc))
    writeFileSync(path.join(w.deliveries, did2sNoCovId, "manifest.json"), JSON.stringify(didDoc))
  })

  const ivRes = await gwReq("GET", `/api/workspaces/${ws.id}/deliveries/${ivDeliveryId}/stata.do`)
  expect(ivRes.status).toBe(200)
  const ivBody = await ivRes.text()
  // 1) 子目录 readSpec 命中 + 2) sheetName 清洗 $ ` ; \
  expect(ivBody).toContain('import excel using "inputs/sub_panel.xlsx", sheet("SubSheet global_var local_var\'  !rm") firstrow clear')
  // 3) cleanStataToken 剥离宿主路径，且不泄露敏感路径片段或宏展开
  for (const leaked of ["/Users/", "/home/", "/tmp/", "/var/", "/private/", "C:\\", "secret", "alice", "$", "`", ";"]) {
    expect(ivBody).not.toContain(leaked)
  }
  // 4) ivregress 2sls 使用 i.firm_id i.year 而非 i.(firm_id year)
  const ivCmd = ivBody.split("\n").find((l) => l.startsWith("ivregress 2sls ")) ?? ""
  expect(ivCmd).toContain("ivregress 2sls var_path ")
  expect(ivCmd).toContain("i.firm_id i.year (treat = z_iv), vce(cluster firm_id)")
  expect(ivCmd).not.toContain("i.(")

  // 5) 无协变量 did2s 仅输出 i.firm_id i.year 且无多余空格或 |
  const didRes = await gwReq("GET", `/api/workspaces/${ws.id}/deliveries/${did2sNoCovId}/stata.do`)
  expect(didRes.status).toBe(200)
  const didBody = await didRes.text()
  const didCmd = didBody.split("\n").find((l) => l.startsWith("did2s ")) ?? ""
  expect(didCmd).toBe("did2s var_path, first_stage(i.firm_id i.year) second_stage(ib(-1).rel_t) treatment(treat) cluster(firm_id)")
})
