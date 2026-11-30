import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { supportsArFQualification } from "../src/method-ar-f-oracle"
const w = "11111111-1111-4111-8111-111111111111", id = "22222222-2222-4222-8222-222222222222", hash = "a".repeat(64)
const url = `http://127.0.0.1:1/api/workspaces/${w}/method-packages/${id}/versions/${hash}/checks`
function helper() {
  class MethodPackageError extends Error { status: number; constructor(readonly code: string) { super("固定错误"); this.status = code === "method_changed" ? 409 : code === "method_limit" ? 413 : code === "method_unavailable" ? 503 : 400 } }
  class MethodCheckError extends Error { status = 503; constructor(readonly code: string) { super("检查不可用") } }
  const source = readFileSync(new URL("../src/method-package-http.ts", import.meta.url), "utf8").replace(/^import .*\n/gm, "").replaceAll("export ", "")
  const qualification = { candidate: true, selfCheck: "stale", independent: "unverified" }, calls: any[] = []
  const handle = vm.runInNewContext(new Bun.Transpiler({ loader: "ts" }).transformSync(source) + "\nhandleMethodPackageHTTP", { path, Buffer, TextDecoder, Response, MethodPackageError, MethodCheckError, methodQualification: () => qualification, supportsArFQualification, readMethodVersion: () => ({ draft: { validatorRef: null } }) })
  const checks: any = { list(packageId: string, contentHash: string) { calls.push(["list", packageId, contentHash]); return [] }, async create(packageId: string, contentHash: string, raw: unknown, context: any) { calls.push(["create", packageId, contentHash, raw, context.isCurrent()]); return { outcome: "failed", exitCode: 1 } } }
  const call = (request: Request, service = checks) => handle(request, new URL(request.url), { root: "/synthetic/" + w }, service)
  return { calls, call, checks, qualification }
}
test("方法自检GET只读当前资格，POST不把201和失败脚本补签通过", async () => {
  const f = helper(), list = await f.call(new Request(url))
  expect(list).not.toBeNull(); expect(await list.json()).toEqual({ schema: "killstata_method_checks_response", version: 1, workspaceId: w, packageId: id, contentHash: hash, records: [], qualification: f.qualification })
  const response = await f.call(new Request(url, { method: "POST", body: '{"kind":"self_check"}' }))
  expect(response.status).toBe(201); expect(await response.json()).toEqual({ outcome: "failed", exitCode: 1 })
  expect(f.calls).toEqual([["list", id, hash], ["create", id, hash, { kind: "self_check" }, true]])
})
test("检查路由拒绝query、重复key、过量流与错workspace；取消body后不发起检查", async () => {
  const f = helper()
  for (const [request, status] of [
    [new Request(url + "?approved=true"), 400], [new Request(url, { method: "DELETE" }), 405],
    [new Request(url, { method: "POST", body: '{"kind":"self_check","kind":"self_check"}' }), 400],
    [new Request(url, { method: "POST", body: " ".repeat(16385) }), 413],
    [new Request(url.replace(w, id)), 400],
  ] as const) { const response = await f.call(request); expect(response).not.toBeNull(); expect(response.status).toBe(status) }
  const controller = new AbortController(); let release!: () => void
  const stream = new ReadableStream<Uint8Array>({ start(c) { release = () => { c.enqueue(new TextEncoder().encode('{"kind":"self_check"}')); c.close() } } })
  const pending = f.call(new Request(url, { method: "POST", body: stream, signal: controller.signal, duplex: "half" } as RequestInit))
  controller.abort(); release(); expect((await pending).status).toBe(409); expect(f.calls).toEqual([])
})
test("检查错误固定映射，不回显宿主path或源码", async () => {
  const f = helper(); f.checks.create = () => { throw Error("/private/synthetic-secret-path") }
  const response = await f.call(new Request(url, { method: "POST", body: '{"kind":"self_check"}' }))
  expect(response).not.toBeNull(); expect(response.status).toBe(503); expect(await response.text()).not.toContain("synthetic-secret")
})
