import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createWorkspace } from "../src/workspaces"
import { WorkspaceWorker, type DataChangePreviewToolHandler } from "../src/worker"
import { assertDataChangePreviewCurrent, prepareDataChangePreview } from "../src/data-changes"
import { CONFIRM_LABEL, parseMainSpec, readApprovedManagedSpec, readLedger } from "../src/ledger"
import { updateDictionary } from "../src/data-dictionary"
import { startGateway } from "../src/http"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
test("真实预览和HTTP保存、建议、忘记，语义变化及跨工作区拒绝", async () => {
  const previous = process.env.KILLSTATA_DATA_DIR
  const cache = path.resolve(import.meta.dir, "../../../.cache")
  mkdirSync(cache, { recursive: true })
  const data = mkdtempSync(path.join(cache, "decision-reference-"))
  process.env.KILLSTATA_DATA_DIR = data
  let g: ReturnType<typeof startGateway> | undefined
  let previews = 0, providerRequests = 0
  try {
    const workspaceId = createWorkspace("决定合成夹具").id, another = createWorkspace("隔离工作区").id
    const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], sample: "公开合成数据", inference: "iid", identification: "描述相关",
      execution: { reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { vcov: "iid" } } })
    let frozen: Awaited<ReturnType<typeof prepareDataChangePreview>> | undefined
    const dataChanges: DataChangePreviewToolHandler = {
      async prepare(s, scope) {
        frozen ??= await prepareDataChangePreview(worker.paths, s, scope, async (command, cwd, env, timeout) => {
          previews++
          expect(command.slice(1, 4)).toEqual(["-P", "-m", "killstata_econometrics_engine.managed_preview"])
          const runtime = path.join(data, "preview-runtime"); mkdirSync(runtime, { mode: 0o700 })
          const result = Bun.spawnSync(command, { cwd, env: { ...env, HOME: runtime, TMPDIR: runtime, MPLCONFIGDIR: runtime }, timeout })
          return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString(), timedOut: false }
        }); return frozen
      },
      current: (s, scope, id) => assertDataChangePreviewCurrent(worker.paths, s, scope, id),
    }
    const worker = new WorkspaceWorker(workspaceId, { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "offline", expectedCodexVersion: "0.166.0" }, { dataChanges })
    const threadId = randomUUID(), turnId = randomUUID(), replies: any[] = []
    ;(worker as any).rpc = { request: async (method: string) => method === "thread/start" ? { thread: { id: threadId } } : { turn: { id: turnId } }, respond: (_id: unknown, result: any) => replies.push(result) }
    expect(await worker.createThread({ profile: "managed" })).toBe(threadId)
    expect(await worker.startTurn(threadId, "合成规格测试")).toBe(turnId)
    const input = path.join(worker.paths.inputs, "data.csv"), raw = "x,y\n1,2\n2,5\n3,7\n4,9\n"
    writeFileSync(input, raw)
    const ask = (id: string) => (worker as any).onDynamicTool({ id, method: "item/tool/call", params: { tool: "research_spec", threadId, turnId, arguments: spec } })
    const answer = (choice = CONFIRM_LABEL) => {
      const pending = worker.pendingInteractions()[0]!
      worker.reply(pending.id, { kind: "answers", answers: { spec: [choice] } })
      return JSON.parse(replies.at(-1).contentItems[0].text)
    }
    await ask("first")
    const read = frozen!.receipt.preview.reads[0]
    const binding = { workspaceId, inputName: "data.csv", inputSHA256: frozen!.receipt.prepared.inputs[0]!.sha256, readSpecHash: read.receipt.rowIdentity.readSha256, columns: ["x", "y"] }
    updateDictionary(worker.paths, binding, 0, [{ column: "x", values: { unit: "公斤" } }])
    expect(answer().confirmed).toBe(false); expect(readLedger(worker.paths, threadId)).toEqual([])
    await ask("refuse"); expect(answer("需要修改").confirmed).toBe(false); expect(readLedger(worker.paths, threadId)).toEqual([])
    await ask("confirm"); const decisionId = answer().specId
    const ledger = readLedger(worker.paths, threadId)
    expect(ledger).toHaveLength(1); expect(ledger[0]!.decisionReferenceSHA256).toMatch(/^[0-9a-f]{64}$/)

    g = startGateway({ port: 0, experiment: { upstream: { baseURL: "http://127.0.0.1:1/v1", model: "offline", apiKey: "synthetic" }, controlDir: data,
      accounting: { reserve() { providerRequests++; throw Error("unexpected provider request") }, settle() { throw Error("unexpected usage") } } } })
    const base = `http://127.0.0.1:${g.server.port}`, launch = await fetch(g.launchUrl, { redirect: "manual" }), cookie = (launch.headers.get("set-cookie") ?? "").split(";")[0]!
    const headers = { cookie, origin: base, "content-type": "application/json" }
    const url = (id = workspaceId) => `${base}/api/workspaces/${id}/decision-references`
    const request = (body: any, id = workspaceId) => fetch(url(id), { method: "POST", headers, body: JSON.stringify(body) })
    const save = { action: "save", expectedRevision: 0, sourceThreadId: threadId, sourceDecisionId: decisionId }
    const get = () => fetch(url(), { headers }).then(response => response.json())
    expect(await get()).toEqual({ workspaceId, revision: 0, references: [] })
    expect((await fetch(url(), { headers: { origin: base } })).status).toBe(401)
    expect((await fetch(url(), { method: "POST", headers: { cookie, origin: "http://example.invalid" }, body: "{}" })).status).toBe(403)
    expect((await request({ ...save, approved: true })).status).toBe(400)
    expect((await request({ ...save, sourceDecisionId: "0".repeat(16) })).status).toBe(409)
    expect((await request(save, another)).status).toBe(409)
    updateDictionary(worker.paths, binding, 1, [{ column: "x", values: { unit: "元" } }])
    expect((await request(save)).status).toBe(409)
    expect(await get()).toEqual({ workspaceId, revision: 0, references: [] })
    updateDictionary(worker.paths, binding, 2, [{ column: "x", values: { unit: "公斤" } }])
    const saved = await request(save); expect(saved.status, await saved.clone().text()).toBe(200)
    const index = await saved.json(), ref = index.references[0]
    expect(index.revision).toBe(1); expect(ref.inputs).toEqual([{ inputName: "data.csv", inputSHA256: binding.inputSHA256, readSpecHash: binding.readSpecHash }])
    const suggest = { action: "suggest", expectedRevision: 1, id: ref.id }
    const result = await request(suggest); expect(result.status).toBe(200)
    const suggestion = await result.json()
    expect(suggestion).toEqual({ status: "suggestion", workspaceId, revision: 1, reference: ref, spec })
    expect(JSON.stringify(suggestion)).not.toContain("executionBinding"); expect(JSON.stringify(suggestion)).not.toContain(data)
    expect(() => readApprovedManagedSpec(worker.paths, randomUUID(), decisionId)).toThrow()
    expect((await request({ ...suggest, expectedRevision: 0 }, another)).status).toBe(404)
    expect((await request({ ...suggest, expectedRevision: 0 })).status).toBe(409)

    writeFileSync(input, raw.replace("4,9", "4,8"))
    expect((await request(suggest)).status).toBe(409)
    writeFileSync(input, raw)
    const readSpecFile = path.join(worker.paths.inputs, ".ks-meta", "data.csv.read.json")
    mkdirSync(path.dirname(readSpecFile), { recursive: true }); writeFileSync(readSpecFile, JSON.stringify({ headerRows: 0 }))
    expect((await request(suggest)).status).toBe(409)
    renameSync(readSpecFile, path.join(data, "read-spec-negative.json"))
    updateDictionary(worker.paths, binding, 3, [{ column: "x", values: { meaning: "价格" } }])
    expect((await request(suggest)).status).toBe(409)
    const originalLedger = readFileSync(path.join(worker.paths.root, "ledger", `${threadId}.json`))
    const forgotten = await request({ ...suggest, action: "forget" })
    expect(forgotten.status).toBe(200)
    expect(await forgotten.json()).toEqual({ workspaceId, revision: 2, references: [] })
    expect((await request({ ...suggest, expectedRevision: 2 })).status).toBe(404)
    expect((await request(suggest)).status).toBe(409)
    expect(readFileSync(path.join(worker.paths.root, "ledger", `${threadId}.json`))).toEqual(originalLedger)
    expect(readLedger(worker.paths, threadId)).toEqual(ledger)
    expect(g.workers.size).toBe(0); expect(previews).toBe(1); expect(providerRequests).toBe(0)
  } finally {
    g?.dropEventStreams(); g?.stop()
    if (previous === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = previous
  }
}, 30_000)
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
