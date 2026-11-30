import { expect, test } from "bun:test"
import { handleDiagnosticsHTTP } from "../src/diagnostics-http"

const ws = "11111111-1111-4111-8111-111111111111", thread = "22222222-2222-4222-8222-222222222222", turn = "33333333-3333-4333-8333-333333333333", snapshotId = "a".repeat(64)
const base = `http://127.0.0.1:3090/api/workspaces/${ws}/threads/${thread}/diagnostics`
function fixture() {
  const calls: unknown[][] = [], workspace = { root: "/synthetic/" + ws } as any
  const service = { read(...args: any[]) { calls.push(["read", ...args]); return { safe: true } as any }, export(...args: any[]) { calls.push(["export", ...args]); return { safe: true } as any } }
  const send = (suffix = "", method = "GET", body?: unknown) => { const request = new Request(base + suffix, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return handleDiagnosticsHTTP(request, new URL(request.url), workspace, service) }
  return { calls, workspace, service, send }
}
test("诊断GET与导出闭scope；同turn沿query，读取不变成执行", async () => {
  const f = fixture(), read = await f.send("?turnId=" + turn)
  expect(read!.status).toBe(200); expect(await read!.json()).toEqual({ safe: true })
  const download = await f.send("/export?turnId=" + turn, "POST", { snapshotId })
  expect(download!.status).toBe(200); expect(download!.headers.get("content-disposition")).toContain("kausal-diagnostics.json")
  expect(f.calls).toEqual([["read", f.workspace, thread, turn], ["export", f.workspace, thread, { snapshotId }, turn]])
})
test("未知字段/目标/query/方法与坏JSON在service前真拒绝", async () => {
  const f = fixture()
  for (const suffix of ["?path=/private", "?turnId=" + turn + "&turnId=" + turn, "?turnId=bad"]) expect((await f.send(suffix))!.status).toBe(400)
  for (const body of [{ snapshotId, path: "/private" }, { snapshotId, workspaceId: ws }, { snapshotId: "bad" }, null, []]) expect((await f.send("/export", "POST", body))!.status).toBe(400)
  expect((await f.send("", "POST", {}))!.status).toBe(405); expect((await f.send("/export"))!.status).toBe(405)
  const bad = new Request(base + "/export", { method: "POST", body: "{" }); expect((await handleDiagnosticsHTTP(bad, new URL(bad.url), f.workspace, f.service))!.status).toBe(400)
  const other = new URL(base.replace(ws, turn)); expect((await handleDiagnosticsHTTP(new Request(other), other, f.workspace, f.service))!.status).toBe(400)
  expect(f.calls).toEqual([])
})
test("错误只返回固定代码和文案，不输出原错误或路径", async () => {
  const f = fixture()
  for (const [code, status] of [["diagnostics_changed", 409], ["diagnostics_invalid", 400], ["unexpected", 503]] as const) {
    f.service.read = () => { throw Object.assign(new Error("SYNTHETIC_PRIVATE_KEY /private/cell"), { code }) }
    const response = await f.send(); expect(response!.status).toBe(status); expect(await response!.text()).not.toContain("SYNTHETIC_PRIVATE_KEY")
  }
})
