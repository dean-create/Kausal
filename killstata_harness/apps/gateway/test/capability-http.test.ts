import { expect, test } from "bun:test"
import { handleCapabilityHTTP } from "../src/capability-http"

const base = "http://127.0.0.1:3090/api/settings/capabilities", id = "a".repeat(64), runId = "11111111-1111-4111-8111-111111111111"
function fixture() {
  const calls: string[] = [], service = { async read() { calls.push("read"); return { safe: true } as any }, async start() { calls.push("start"); return { safe: true } as any }, async cancel() { calls.push("cancel"); return { safe: true } as any } }
  const send = (suffix = "", method = "GET", body?: unknown, experiment = false) => { const req = new Request(base + suffix, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }); return handleCapabilityHTTP(req, new URL(req.url), service, experiment) }
  return { calls, send }
}
test("只读GET不启动，明确start/cancel各走自己的有限接口", async () => {
  const f = fixture(); expect((await f.send())!.status).toBe(200); expect(f.calls).toEqual(["read"])
  expect((await f.send("/check", "POST", { bindingId: id, expectedRevision: 0 }))!.status).toBe(202)
  expect((await f.send("/cancel", "POST", { bindingId: id, runId }))!.status).toBe(202)
  expect(f.calls).toEqual(["read", "start", "cancel"])
})
test("模型/状态/预算不能从body补权；错误method/query/experiment在controller前拒绝", async () => {
  const f = fixture()
  for (const body of [{ bindingId: id, expectedRevision: 0, model: "other" }, { bindingId: id, expectedRevision: 0, checks: {} }, { bindingId: id, expectedRevision: -1 }, { bindingId: "bad", expectedRevision: 0 }, null]) expect((await f.send("/check", "POST", body))!.status).toBe(400)
  expect((await f.send("/check", "POST", { bindingId: id, expectedRevision: 0 }, true))!.status).toBe(403)
  expect((await f.send("/check", "GET"))!.status).toBe(405)
  expect((await f.send("?model=other"))!.status).toBe(400)
  expect((await f.send("/cancel", "POST", { bindingId: id, runId, key: "forbidden" }))!.status).toBe(400)
  expect(f.calls).toEqual([])
})
