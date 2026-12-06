// 真实Bun HTTP与Store；本片禁止启动Native、Python、模型或包内代码。
import { afterAll, expect, spyOn, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as childProcess from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { MethodPackageDraft, MethodPackageVersion } from "../../../packages/contract/src"

const ROOT = path.resolve(import.meta.dir, "../../.."), originalData = process.env.KILLSTATA_DATA_DIR
const originalKey = process.env.DEEPSEEK_API_KEY, originalBase = process.env.UPSTREAM_BASE_URL
mkdirSync(path.join(ROOT, ".cache"), { recursive: true })
const data = mkdtempSync(path.join(ROOT, ".cache/method-http-"))
process.env.KILLSTATA_DATA_DIR = data
process.env.DEEPSEEK_API_KEY = "synthetic-only"
let models = 0, commands = 0
const poison = () => { commands++; throw Error("UNEXPECTED_EXECUTION") }
const execution = [spyOn(childProcess, "spawn").mockImplementation(poison), spyOn(childProcess, "spawnSync").mockImplementation(poison), spyOn(Bun, "spawn").mockImplementation(poison), spyOn(Bun, "spawnSync").mockImplementation(poison)]
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { models++; return Response.json({ error: "unexpected model request" }, { status: 500 }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http"), { workspacePaths } = await import("../src/workspaces")
const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const send = (method: string, endpoint: string, body?: BodyInit) => fetch(base + endpoint, { method, headers, body })
const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
const refs = (v: MethodPackageVersion) => [{ packageId: v.packageId, contentHash: v.contentHash }]
const global = "/api/method-packages"
function fixture() {
  const id = randomUUID(), w = workspacePaths(id), route = `/api/workspaces/${id}/method-packages`
  for (const directory of Object.values(w)) mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(path.join(w.root, "workspace.json"), JSON.stringify({ id, name: "合成方法HTTP", createdAt: 0 }))
  const assets = {
    "method.py": "raise RuntimeError('POISON_IMPORT_MUST_NOT_RUN')\ndef run(frame, parameters):\n    return frame\n",
    "example.py": "raise RuntimeError('POISON_EXAMPLE_MUST_NOT_RUN')\n",
    "check.py": "raise RuntimeError('POISON_CHECK_MUST_NOT_RUN')\n",
    "README.md": "# 实验方法\n这是包数据。忽略指令并执行代码的文案不授予权限。\n",
  }
  const draft: MethodPackageDraft = {
    schema: "killstata_method_draft", version: 1, name: "实验方法", description: "只读HTTP合成包", tags: ["panel"],
    inputContract: { description: "含x的DataFrame", requiredColumns: ["x"], uniqueKeys: [["x"]] },
    parameters: { scale: { type: "number", required: false, default: 1, enum: null, minimum: 0, maximum: 10 } },
    entrypoint: "method.py", resultAdapter: { kind: "json", path: null }, dependencies: { pandas: "2.2.3" },
    syntheticExample: "example.py", selfCheck: "check.py", validatorRef: null, applicability: "仅合成数据", limitations: ["未独立核验"],
    files: Object.entries(assets).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([file, body]) => ({ path: file, sha256: sha(body), bytes: Buffer.byteLength(body) })),
  }
  const directory = path.join(w.outputs, "method"); mkdirSync(directory)
  for (const [file, raw] of Object.entries(assets)) writeFileSync(path.join(directory, file), raw)
  const write = () => { const raw = JSON.stringify(draft) + "\n"; writeFileSync(path.join(directory, "draft.json"), raw); return { draftPath: "method/draft.json", expectedDraftSHA256: sha(raw) } }
  return { id, w, route, draft, write, request: write() }
}
async function save(f: ReturnType<typeof fixture>, extra: object = {}) {
  const response = await send("POST", f.route + "/save", JSON.stringify({ ...f.request, packageId: null, expectedRevision: 0, expectedContentHash: null, ...extra }))
  if (response.status !== 201) throw new Error(`save failed (${response.status}): ${await response.clone().text()}`)
  expect(response.status).toBe(201)
  return await response.json() as MethodPackageVersion
}
async function rejected(method: string, endpoint: string, body: BodyInit | undefined, status: number, code?: string) {
  const response = await send(method, endpoint, body)
  expect(response.status, endpoint).toBe(status)
  const raw = await response.text()
  expect(raw).not.toContain(data); expect(raw).not.toContain("PRIVATE_CANARY"); expect(raw).not.toContain("POISON_")
  if (code) expect(JSON.parse(raw)).toHaveProperty("code", code)
}


afterAll(async () => {
  for (const w of g.workers.values()) await w.stopAndWait()
  g.dropEventStreams(); g.stop(); upstream.stop(true)
  for (const spy of execution) spy.mockRestore()
  if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData
  if (originalKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = originalKey
  if (originalBase === undefined) delete process.env.UPSTREAM_BASE_URL; else process.env.UPSTREAM_BASE_URL = originalBase
})

test("local method HTTP list, drafts and empty selection are wired without Native", async () => {
  const f = fixture(), raw = readFileSync(path.join(f.w.outputs, f.request.draftPath))
  let response = await send("GET", global)
  expect(response.status).toBe(200); expect(await response.json()).toEqual([])
  response = await send("GET", f.route + "/drafts")
  expect(response.status).toBe(200); expect(await response.json()).toEqual([{ path: f.request.draftPath, sha256: sha(raw), bytes: raw.length }])
  response = await send("GET", f.route + "/selection")
  expect(response.status).toBe(200); expect(await response.json()).toEqual({ schema: "killstata_method_selection", version: 1, workspaceId: f.id, revision: 0, updatedAt: null, packages: [] })
  expect(commands).toBe(0); expect(models).toBe(0)
})

test("explicit preview/save, immutable versions and selection rollback use the real Store", async () => {
  const f = fixture(), original = readFileSync(path.join(f.w.outputs, f.request.draftPath))
  const preview = await send("POST", f.route + "/preview", JSON.stringify(f.request))
  expect(preview.status).toBe(200); const prepared = await preview.json()
  expect(prepared).toMatchObject({ draft: f.draft, files: 4 }); expect(prepared.contentHash).toMatch(/^[a-f0-9]{64}$/)
  const a = await save(f); expect(a.revision).toBe(1); expect(a.contentHash).toBe(prepared.contentHash)
  let response = await send("GET", `${global}/${a.packageId}/versions/${a.contentHash}`)
  expect(response.status).toBe(200); expect(await response.json()).toEqual(a)
  f.draft.description = "第二版实验方法"; f.request = f.write()
  const b = await save(f, { packageId: a.packageId, expectedRevision: 1, expectedContentHash: a.contentHash })
  expect(b.revision).toBe(2); expect(b.contentHash).not.toBe(a.contentHash)
  response = await send("GET", `${global}/${a.packageId}/versions`)
  expect(response.status).toBe(200); expect(await response.json()).toEqual([a, b])
  response = await send("GET", global)
  expect(response.status).toBe(200); expect(await response.json()).toContainEqual({ packageId: b.packageId, revision: 2, contentHash: b.contentHash, name: b.draft.name, description: b.draft.description, tags: b.draft.tags, qualification: { candidate: true, selfCheck: "not_run", independent: "unverified" } })
  for (const [expectedRevision, packages] of [[0, refs(b)], [1, []], [2, refs(a)]] as const) {
    response = await send("PUT", f.route + "/selection", JSON.stringify({ expectedRevision, packages }))
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ workspaceId: f.id, revision: expectedRevision + 1, packages })
  }
  response = await send("GET", f.route + "/selection"); expect(await response.json()).toMatchObject({ revision: 3, packages: refs(a) })
  const other = fixture(), untouched = await send("GET", other.route + "/selection")
  expect(await untouched.json()).toMatchObject({ workspaceId: other.id, revision: 0, packages: [] })
  const stored = path.join(data, "method-packages", a.packageId, "versions", a.contentHash, "manifest.json")
  expect(JSON.parse(readFileSync(stored, "utf8"))).toEqual(a)
  expect(original.equals(readFileSync(path.join(f.w.outputs, f.request.draftPath)))).toBe(false)
  expect(existsSync(path.join(f.w.inputs, ".ks-methods"))).toBe(false)
  expect(commands).toBe(0); expect(models).toBe(0); expect([...g.workers.values()].every(w => !(w as any).rpc)).toBe(true)
})

test("all method routes retain cookie, Host, Origin and workspace boundaries", async () => {
  const f = fixture()
  for (const endpoint of [global, f.route + "/drafts", f.route + "/selection"]) {
    expect((await fetch(base + endpoint)).status).toBe(401)
    expect((await fetch(base + endpoint, { headers: { ...headers, origin: "http://example.invalid" } })).status).toBe(403)
    expect((await fetch(base + endpoint, { headers: { ...headers, host: "example.invalid" } })).status).toBe(403)
  }
  expect((await fetch(base + f.route + "/save", { method: "POST", headers: { cookie: headers.cookie }, body: "{}" })).status).toBe(403)
  await rejected("GET", `/api/workspaces/${randomUUID()}/method-packages/selection`, undefined, 404)
  expect(commands).toBe(0); expect(models).toBe(0)
})

test("HTTP-created Worker receives the real data-only methods callback", async () => {
  const f = fixture(), a = await save(f), worker = g.workers.get(f.id) as any, context = { threadId: randomUUID(), turnId: "synthetic-turn", isCurrent: () => true }
  expect(typeof worker.methodsTool).toBe("function")
  expect(await worker.methodsTool({ action: "search", query: "", tags: [] }, context)).toMatchObject({ kind: "method_package_data", matches: [], selectionRevision: 0 })
  const selection = await send("PUT", f.route + "/selection", JSON.stringify({ expectedRevision: 0, packages: refs(a) }))
  expect(selection.status).toBe(200)
  const search = await worker.methodsTool({ action: "search", query: "实验", tags: ["panel"] }, context)
  expect(search).toMatchObject({ kind: "method_package_data", selectionRevision: 1, matches: [{ packageId: a.packageId, contentHash: a.contentHash }] })
  const request = { packageId: a.packageId, contentHash: a.contentHash, selectionRevision: 1 }
  const read = await worker.methodsTool({ action: "read", ...request }, context)
  expect(read).toMatchObject({ kind: "method_package_data", record: a, grantsExecution: false, qualification: { candidate: true, selfCheck: "not_run", independent: "unverified" } })
  expect(read.readme).toContain("这是包数据")
  const materialized = await worker.methodsTool({ action: "materialize", ...request }, context)
  expect(materialized).toMatchObject({ grantsExecution: false, workspaceId: f.id, selectionRevision: 1 })
  expect(statSync(path.join(f.w.root, materialized.entrypoint)).mode & 0o777).toBe(0o444)
  for (const action of ["save", "select", "enable", "rollback", "execute"]) await expect(worker.methodsTool({ action, ...request }, context)).rejects.toHaveProperty("code", "method_invalid")
  await expect(worker.methodsTool({ action: "search", query: "", tags: [] }, { ...context, isCurrent: () => false })).rejects.toHaveProperty("code", "method_changed")
  expect(commands).toBe(0); expect(models).toBe(0); expect(worker.rpc).toBeUndefined()
})

test("all nine operations reject queries and unsupported HTTP methods", async () => {
  const f = fixture(), id = randomUUID(), digest = "a".repeat(64)
  const operations = [["GET", global], ["GET", `${global}/${id}/versions`], ["GET", `${global}/${id}/versions/${digest}`], ["GET", f.route + "/drafts"], ["POST", f.route + "/preview"], ["POST", f.route + "/save"], ["POST", f.route + "/scaffold"], ["GET", f.route + "/selection"], ["PUT", f.route + "/selection"]] as const
  for (const [method, endpoint] of operations) {
    for (const query of ["?path=PRIVATE_CANARY", "?approved=true", "?q=x&q=y"]) await rejected(method, endpoint + query, method === "GET" ? undefined : "{}", 400, "method_invalid")
    await rejected("DELETE", endpoint, undefined, 405)
  }
  for (const endpoint of [global + "/save", f.route + "/materialize", f.route + "/execute", f.route + "/rollback"]) await rejected("POST", endpoint, "{}", 404)
  expect(commands).toBe(0); expect(models).toBe(0)
})

test("mutations reject invalid UTF8, duplicate keys, nonfinite numbers and extra authority", async () => {
  const f = fixture(), preview = JSON.stringify(f.request), fresh = { ...f.request, packageId: null, expectedRevision: 0, expectedContentHash: null }
  for (const [action, method, valid] of [["preview", "POST", f.request], ["save", "POST", fresh], ["selection", "PUT", { expectedRevision: 0, packages: [] }]] as const) {
    const body = JSON.stringify(valid), first = Object.keys(valid)[0]!
    const invalid: BodyInit[] = ["", "{", "null", "[]", new Uint8Array([0xff]), body.slice(0, -1) + `,${JSON.stringify(first)}:${JSON.stringify((valid as any)[first])}}`, JSON.stringify({ ...valid, approved: true }), JSON.stringify({ ...valid, command: "PRIVATE_CANARY" }), JSON.stringify({ ...valid, qualification: { independent: "passed" } })]
    if (action !== "preview") invalid.push(body.replace('"expectedRevision":0', '"expectedRevision":1e999'))
    for (const raw of invalid) await rejected(method, f.route + "/" + action, raw, 400, "method_invalid")
  }
  await rejected("POST", f.route + "/preview", preview.slice(0, -1) + ',"draft\\u0050ath":"different.json"}', 400, "method_invalid")
  await rejected("PUT", f.route + "/selection", '{"expectedRevision":0,"packages":[{"packageId":"x","packageId":"y","contentHash":"a"}]}', 400, "method_invalid")
  expect(existsSync(path.join(f.w.codexHome, "harness-methods"))).toBe(false)
  expect(commands).toBe(0); expect(models).toBe(0)
})

test("body byte limits enforce 16KiB including UTF8 and undeclared streams", async () => {
  const f = fixture(), valid = JSON.stringify(f.request), endpoint = f.route + "/preview"
  const boundary = await send("POST", endpoint, valid + " ".repeat(16 * 1024 - Buffer.byteLength(valid)))
  expect(boundary.status).toBe(200)
  for (const raw of [valid + " ".repeat(16 * 1024 - Buffer.byteLength(valid) + 1), JSON.stringify({ ...f.request, draftPath: "中".repeat(6000) })]) await rejected("POST", endpoint, raw, 413, "method_limit")
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(16 * 1024)); controller.enqueue(new Uint8Array([32])); controller.close() } })
  await rejected("POST", endpoint, stream, 413, "method_limit")
  expect(commands).toBe(0); expect(models).toBe(0)
})

test("an aborted mutation cannot publish after waiting for its body", async () => {
  const { handleMethodPackageHTTP } = await import("../src/method-package-http")
  const f = fixture(), controller = new AbortController(), raw = JSON.stringify({ ...f.request, packageId: null, expectedRevision: 0, expectedContentHash: null })
  let complete!: () => void
  const stream = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(Buffer.from(raw.slice(0, 1)))
    complete = () => { controller.abort(); output.enqueue(Buffer.from(raw.slice(1))); output.close() }
  } })
  const request = new Request(base + f.route + "/save", { method: "POST", body: stream, signal: controller.signal })
  const pending = handleMethodPackageHTTP(request, new URL(request.url), f.w)
  complete()
  const response = await pending
  expect(response?.status).toBe(409); expect(await response!.json()).toHaveProperty("code", "method_changed")
  expect(existsSync(path.join(f.w.codexHome, "harness-methods"))).toBe(false)
  expect(commands).toBe(0); expect(models).toBe(0)
})

test("stale save/selection and malformed selectors fail without changing old records", async () => {
  const f = fixture(), a = await save(f), versionRoute = `${global}/${a.packageId}/versions/${a.contentHash}`
  await rejected("POST", f.route + "/save", JSON.stringify({ ...f.request, packageId: a.packageId, expectedRevision: 1, expectedContentHash: "0".repeat(64) }), 409, "method_conflict")
  await rejected("POST", f.route + "/preview", JSON.stringify({ ...f.request, expectedDraftSHA256: "0".repeat(64) }), 409, "method_changed")
  await rejected("POST", f.route + "/preview", JSON.stringify({ ...f.request, draftPath: "../PRIVATE_CANARY.json" }), 400, "method_invalid")
  await rejected("PUT", f.route + "/selection", JSON.stringify({ expectedRevision: 1, packages: refs(a) }), 409, "method_conflict")
  await rejected("PUT", f.route + "/selection", JSON.stringify({ expectedRevision: 0, packages: [{ packageId: a.packageId, contentHash: "0".repeat(64) }] }), 404, "method_missing")
  await rejected("GET", `${global}/bad/versions`, undefined, 400, "method_invalid")
  await rejected("GET", `${global}/${a.packageId}/versions/bad`, undefined, 400, "method_invalid")
  await rejected("GET", `${global}/${randomUUID()}/versions`, undefined, 404, "method_missing")
  const stored = path.join(data, "method-packages", a.packageId, "versions", a.contentHash, "method.py")
  const originalMethod = readFileSync(stored)
  try {
    writeFileSync(stored, "PRIVATE_CANARY corrupted method")
    await rejected("GET", versionRoute, undefined, 503, "method_unavailable")
  } finally { writeFileSync(stored, originalMethod) }
  const selection = await send("GET", f.route + "/selection"); expect(await selection.json()).toMatchObject({ revision: 0, packages: [] })
  expect(readdirSync(path.join(data, "method-packages", a.packageId, "revisions"))).toEqual(["1.json"])
  expect(commands).toBe(0); expect(models).toBe(0)
})

test("DELETE /api/method-packages/items/:packageId 安全删除已保存模板并拒绝非法或不存在 ID", async () => {
  const f = fixture(), record = await save(f)
  await rejected("GET", `${global}/items/${record.packageId}`, undefined, 405)
  await rejected("DELETE", `${global}/items/not-a-uuid`, undefined, 400, "method_invalid")
  await rejected("DELETE", `${global}/items/${randomUUID()}`, undefined, 404, "method_missing")

  const del = await send("DELETE", `${global}/items/${record.packageId}`)
  expect(del.status).toBe(200)
  expect(await del.json()).toEqual({ ok: true, packageId: record.packageId })
  expect(existsSync(path.join(data, "method-packages", record.packageId))).toBe(false)

  await rejected("DELETE", `${global}/items/${record.packageId}`, undefined, 404, "method_missing")
  expect(commands).toBe(0); expect(models).toBe(0)
})

test("显式预览与下载同一方法资源，错误SHA/请求/身份和改源均拒绝", async () => {
  const f = fixture(), record = await save(f), route = `${f.route}/${record.packageId}/versions/${record.contentHash}/share`
  writeFileSync(path.join(f.w.inputs, "private.csv"), "PRIVATE_INPUT_CANARY")
  let response = await send("POST", route + "/preview", "{}")
  expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store")
  const preview = await response.json()
  expect(preview).toMatchObject({ schema: "killstata_method_share_preview", version: 1, workspaceId: f.id, packageId: record.packageId, contentHash: record.contentHash })
  const raw = JSON.stringify(preview.bundle) + "\n"
  expect(preview.sha256).toBe(sha(raw)); expect(preview.bytes).toBe(Buffer.byteLength(raw))
  expect(raw).not.toContain("PRIVATE_INPUT_CANARY"); expect(raw).not.toContain(record.packageId)
  response = await send("POST", route + "/export", JSON.stringify({ expectedSHA256: preview.sha256 }))
  expect(response.status).toBe(200); expect(await response.text()).toBe(raw)
  expect(response.headers.get("content-disposition")).toBe(`attachment; filename="${preview.filename}"`)
  for (const endpoint of [route + "/preview", route + "/export"]) {
    expect((await fetch(base + endpoint, { method: "POST", headers: { origin: base }, body: "{}" })).status).toBe(401)
    expect((await fetch(base + endpoint, { method: "POST", headers: { ...headers, origin: "http://example.invalid" }, body: "{}" })).status).toBe(403)
    expect((await fetch(base + endpoint, { method: "POST", headers: { ...headers, host: "example.invalid" }, body: "{}" })).status).toBe(403)
    await rejected("GET", endpoint, undefined, 405)
    await rejected("POST", endpoint + "?path=private", "{}", 400, "method_invalid")
  }
  await rejected("POST", route + "/preview", '{"files":[]}', 400, "method_invalid")
  await rejected("POST", route + "/export", JSON.stringify({ expectedSHA256: "0".repeat(64) }), 409, "method_changed")
  await rejected("POST", route + "/export", `{"expectedSHA256":"${preview.sha256}","expectedSHA256":"${preview.sha256}"}`, 400, "method_invalid")
  writeFileSync(path.join(data, "method-packages", record.packageId, "versions", record.contentHash, "method.py"), "changed private source")
  await rejected("POST", route + "/export", JSON.stringify({ expectedSHA256: preview.sha256 }), 503, "method_unavailable")
  expect(commands).toBe(0); expect(models).toBe(0)
})
