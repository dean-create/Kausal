import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
const S = path.join(import.meta.dir, "source"), E = path.join(import.meta.dir, "native-evidence")
mkdirSync(E)
process.env.KILLSTATA_DATA_DIR = path.join(E, "data")
process.env.DEEPSEEK_API_KEY = "fake-dictionary-native"
const bodies: any[] = [], errors: string[] = []
const sse = (delta: any, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const text = (value: string) => sse({ content: value }) + sse({}, "stop") + "data: [DONE]\n\n"
const tool = (name: string, args: unknown) => sse({ tool_calls: [{ index: 0, id: "call" + bodies.length, type: "function", function: { name, arguments: JSON.stringify(args) } }] }) + sse({}, "tool_calls") + "data: [DONE]\n\n"
let projection: any, receipt: any
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
  if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "deepseek-flash" }] })
  const body = await req.json() as any; bodies.push(body)
  writeFileSync(path.join(E, "raw-bodies.json"), JSON.stringify(bodies, null, 2))
  try {
    if (bodies.length === 1) return new Response(tool("research_dictionary", { action: "read", inputName: "panel.csv", columns: ["unit_id", "year"] }), { headers: { "content-type": "text/event-stream" } })
    const results = body.messages.filter((m: any) => m.role === "tool").map((m: any) => typeof m.content === "string" ? m.content : JSON.stringify(m.content))
    const find = (schema: string) => { for (const value of [...results].reverse()) { try { const parsed = JSON.parse(value); if (parsed.schema === schema) return parsed } catch {} } throw Error("Missing expected structured tool result: " + schema) }
    if (bodies.length === 2) {
      projection = find("killstata_data_dictionary_projection")
      return new Response(tool("research_dictionary", { action: "propose", inputName: "panel.csv", expectedInputSHA256: projection.inputSHA256, expectedReadSpecHash: projection.readSpecHash, baseRevision: projection.revision, expectedDictionaryDigest: projection.dictionaryDigest,
        changes: [{ column: "unit_id", values: { meaning: "模型建议的主体标识", unit: "万元", roles: ["entity_key"] } }, { column: "year", values: { timeBasis: "年度" } }] }), { headers: { "content-type": "text/event-stream" } })
    }
    if (bodies.length === 3) { receipt = find("killstata_data_dictionary_proposal_receipt"); return new Response(text("建议已保存，等待用户核对。"), { headers: { "content-type": "text/event-stream" } }) }
    throw Error("Unexpected additional model request")
  } catch (error) { errors.push(String(error)); return new Response(text("本地协议断言失败。"), { headers: { "content-type": "text/event-stream" } }) }
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import(path.join(S, "apps/gateway/src/http.ts"))
const { createWorkspace, workspacePaths } = await import(path.join(S, "apps/gateway/src/workspaces.ts"))
const { readDictionary, readDictionaryProposal } = await import(path.join(S, "apps/gateway/src/data-dictionary.ts"))
const g = startGateway({ port: 0 }), events: any[] = []
let child: any, summary: any
try {
  const info = createWorkspace("原生字典闭环"), w = workspacePaths(info.id)
  writeFileSync(path.join(w.inputs, "panel.csv"), "unit_id,year,x\nA,2020,1\nB,2021,2\n", { mode: 0o444 })
  const headers = { cookie: `ks_session=${g.session}` }, base = `http://127.0.0.1:${g.server.port}`
  let ready: any
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const response = await fetch(`${base}/api/workspaces/${info.id}/files/inputs/panel.csv/dictionary`, { headers }); ready = await response.json()
    if (ready.status === "ready") break
    if (response.status !== 202) throw Error("Dictionary warmup failed: " + JSON.stringify(ready))
    await Bun.sleep(50)
  }
  if (ready.status !== "ready") throw Error("Dictionary warmup did not finish")
  const worker = g.workers.get(info.id)!, unsub = worker.subscribe(e => events.push(e))
  child = (worker as any).rpc.child
  const id = await worker.createThread(); await worker.startTurn(id, "请读取数据字典，提交建议供我选择，不要改用户说明。")
  while (worker.hasActive() && Date.now() < deadline) await Bun.sleep(20)
  unsub()
  const active = readDictionary(w, ready.binding), proposal = receipt && readDictionaryProposal(w, ready.binding, receipt.id)
  if (worker.hasActive() || errors.length || bodies.length !== 3 || receipt?.source !== "model" || projection?.source !== "unconfirmed" || active.revision !== 0 || !active.columns.every((c: any) => c.meaning === null && c.roles.length === 0) || proposal?.source !== "model" || !events.some(e => e.type === "dictionary.proposed") || events.some(e => e.type === "dictionary.changed")) throw Error("Native dictionary chain mismatch: " + JSON.stringify({ errors, requests: bodies.length, receipt, revision: active.revision, events: events.map(e => e.type) }))
  summary = { pass: true, modelRequestsToLocalFake: bodies.length, remoteProviderRequests: 0, projection, receipt, proposal, activeUserDictionary: active, events, childPid: child.pid }
} catch (error) { summary = { pass: false, error: String(error), errors, modelRequestsToLocalFake: bodies.length, events }; throw error }
finally {
  for (const worker of g.workers.values()) await worker.stopAndWait()
  g.stop(); upstream.stop(true)
  summary = { ...summary, childExitCode: child?.exitCode, cleanupCompleted: true }
  writeFileSync(path.join(E, "SUMMARY.json"), JSON.stringify(summary, null, 2))
}
