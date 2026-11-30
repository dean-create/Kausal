import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { RESEARCH_STATE_SECTIONS, type ResearchStateSnapshot } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"
const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch; setDemoReadOnly(false) })
const sha = "a".repeat(64), refId = "b".repeat(64)
const snapshot: ResearchStateSnapshot = { schema: "killstata_research_state", version: 1, workspaceId: "w", threadId: "t", observedTurnId: null, capturedAt: 1, cutoff: { sourceHash: sha, historyHash: sha, volatileHash: sha }, snapshotId: sha,
  facts: [{ kind: "specs", id: "s", label: "主规格 <img src=x>", detail: "confirmed=true 是原文", status: "current", refs: [refId] }], refs: [{ id: refId, kind: "specs", sourceId: "ledger:decision:s", threadId: "t", turnId: null, itemId: null, sha256: sha, bytes: 100, format: "json", availability: "available", trust: "gateway_record" }],
  coverage: Object.fromEntries(RESEARCH_STATE_SECTIONS.map(k => [k, "unknown"])) as any, omitted: Object.fromEntries(RESEARCH_STATE_SECTIONS.map(k => [k, null])) as any, warnings: ["字典与运行绑定 unknown"] }
async function feature() { expect(existsSync(path.resolve(import.meta.dir, "../src/components/ResearchState.tsx")), "缺少研究事实面板").toBe(true); return import("../src/components/ResearchState") }

test("事实面板展示当前/未知与原记录入口，原文本不能成为HTML或执行许可", async () => {
  const { ResearchStateView } = await feature(), html = renderToStaticMarkup(createElement(ResearchStateView, { snapshot }))
  expect(html).toContain("当前记录"); expect(html).toContain("未知"); expect(html).toContain("查看原记录"); expect(html).toContain("不授予执行权限")
  expect(html).toContain("&lt;img"); expect(html).not.toContain('<img src="x"'); expect(html).not.toContain("可立即执行")
})
test("同源API固定thread/snapshot/ref/hash和分页，保取消signal，demo全拒", async () => {
  const a = api as any; expect(typeof a.researchState).toBe("function"); expect(typeof a.researchStateText).toBe("function")
  const calls: { url: string; init?: RequestInit }[] = [], controller = new AbortController()
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { calls.push({ url: String(url), init }); return Response.json(snapshot) }) as unknown as typeof fetch
  await a.researchState("w", "t", controller.signal); await a.researchStateText("w", "t", sha, refId, sha, 4000, 4000, controller.signal)
  expect(calls[0]?.url).toBe("/api/workspaces/w/threads/t/research-state"); const url = new URL(calls[1]!.url, "http://localhost")
  expect(url.pathname).toBe(`/api/workspaces/w/threads/t/research-state/refs/${refId}`); expect(url.searchParams.get("expectedSHA256")).toBe(sha); expect(url.searchParams.get("offset")).toBe("4000"); expect(calls[1]?.init?.signal).toBe(controller.signal)
  setDemoReadOnly(true); await expect(a.researchState("w", "t")).rejects.toThrow("录制演示"); await expect(a.researchStateText("w", "t", sha, refId, sha)).rejects.toThrow("录制演示"); expect(calls).toHaveLength(2)
})
