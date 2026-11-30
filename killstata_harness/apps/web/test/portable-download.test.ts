import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Delivery } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch; setDemoReadOnly(false) })
async function feature() {
  expect(existsSync(path.resolve(import.meta.dir, "../src/components/ReproductionDownload.tsx")), "缺少完整研究包下载界面").toBe(true)
  return import("../src/components/ReproductionDownload")
}

test("完整包API保留二进制、取消和结构化错误，拒绝伪ZIP的HTML回退", async () => {
  const method = (api as any).reproductionBundle
  expect(typeof method).toBe("function")
  const controller = new AbortController(), calls: { url: string; init?: RequestInit }[] = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { calls.push({ url: String(url), init }); return new Response(new Uint8Array([80, 75, 3, 4]), { headers: { "content-type": "application/zip" } }) }) as unknown as typeof fetch
  const blob: Blob = await method("w", "d", controller.signal)
  expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([80, 75, 3, 4])
  expect(calls[0]?.url).toBe("/api/workspaces/w/deliveries/d/reproduction-bundle"); expect(calls[0]?.init?.signal).toBe(controller.signal)
  globalThis.fetch = (async () => new Response("<html>SPA</html>", { headers: { "content-type": "text/html" } })) as unknown as typeof fetch
  await expect(method("w", "d")).rejects.toThrow("ZIP")
  globalThis.fetch = (async () => Response.json({ error: "缺少固定来源", code: "portable_unavailable" }, { status: 409 })) as unknown as typeof fetch
  try { await method("w", "d"); throw Error("accepted failed export") } catch (error: any) { expect(error.message).toBe("缺少固定来源"); expect(error.status).toBe(409); expect(error.code).toBe("portable_unavailable") }
})

test("完整包按钮说明含原始输入，非受管及录制演示不挂下载动作", async () => {
  const { ReproductionDownload } = await feature()
  const delivery = { id: "d", ledger: { managed: { runId: "r" } } } as Delivery
  const html = renderToStaticMarkup(createElement(ReproductionDownload, { workspaceId: "w", delivery }))
  expect(html).toContain("完整研究复现包（含原始输入）"); expect(html).toContain("下载本身不会运行分析")
  expect(renderToStaticMarkup(createElement(ReproductionDownload, { workspaceId: "w", delivery: { id: "d" } as Delivery }))).toBe("")
  setDemoReadOnly(true)
  expect(renderToStaticMarkup(createElement(ReproductionDownload, { workspaceId: "w", delivery }))).toBe("")
})

test("录制演示不能调用新的二进制下载API", async () => {
  const method = (api as any).reproductionBundle; expect(typeof method).toBe("function")
  let calls = 0; globalThis.fetch = (async () => { calls++; throw Error("readonly fetched") }) as unknown as typeof fetch
  setDemoReadOnly(true); await expect(method("w", "d")).rejects.toThrow("录制演示"); expect(calls).toBe(0)
})

test("报告链明确选择reportId并POST，旧主结果包仍按GET下载", async () => {
  const calls: { url: string; init?: RequestInit }[] = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { calls.push({ url: String(url), init }); return new Response(new Uint8Array([80, 75]), { headers: { "content-type": "application/zip" } }) }) as unknown as typeof fetch
  await (api as any).reproductionBundle("w", "d", undefined, "r")
  expect(calls[0]?.url).toBe("/api/workspaces/w/deliveries/d/report-reproduction-bundle")
  expect(calls[0]?.init?.method).toBe("POST"); expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ reportId: "r", recoverExactRenderer: true })
  const { ReproductionDownload } = await feature(), delivery = { id: "d", ledger: { managed: { runId: "run" } } } as Delivery
  expect(renderToStaticMarkup(createElement(ReproductionDownload, { workspaceId: "w", delivery, reportId: "r" } as any))).toContain("含此报告与原始输入")
})
