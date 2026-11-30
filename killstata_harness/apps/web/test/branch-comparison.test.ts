import { afterEach, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { api, setDemoReadOnly } from "../src/api"

const uid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`
const parent = { workspaceId: uid(1), threadId: uid(2), turnId: "parent", runId: uid(3), specId: "d".repeat(16), specRevision: 1 as const, resultSHA256: "a".repeat(64) }
const request = { expectedBasisSHA256: "b".repeat(64), runId: uid(4), expectedResultSHA256: "c".repeat(64) }
const expected = { branchId: uid(5), workspaceId: uid(6), threadId: uid(7), parent, request }
const response = () => ({ schema: "killstata_branch_comparison", version: 1, branchId: expected.branchId, basisSHA256: request.expectedBasisSHA256, parent: { ...parent }, childScope: { workspaceId: expected.workspaceId, threadId: expected.threadId }, selection: { runId: request.runId, expectedResultSHA256: request.expectedResultSHA256 }, status: "completed", child: { ...parent, workspaceId: expected.workspaceId, threadId: expected.threadId, runId: request.runId, resultSHA256: request.expectedResultSHA256 }, message: null,
  comparison: { changes: [{ field: "clusterBy", parent: '["firm"]', child: '["year"] <script>bad()</script>' }],
    sample: { status: "changed", parentPhysical: 48, childPhysical: 48, parentNobs: 48, childNobs: 48, intersection: 47, parentOnly: 1, childOnly: 1, sameOrder: false, reason: null },
    coefficients: [{ name: "x", parent: { estimate: 2.5, standardError: null, ciLow: null, ciHigh: null }, child: { estimate: 2.4, standardError: 0.2, ciLow: 2, ciHigh: 2.8 }, estimateDelta: -0.1 }], inference: { comparable: false, reasons: ["聚类口径变化"] } } })
const savedFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = savedFetch; setDemoReadOnly(false) })
test("comparison API sends exactly the selected version and cancellation; demo sends nothing", async () => {
  expect(typeof (api as any).branchComparison).toBe("function")
  const calls: { url: string; init?: RequestInit }[] = [], signal = new AbortController().signal
  globalThis.fetch = Object.assign(async (url: any, init?: RequestInit) => { calls.push({ url: String(url), init }); return Response.json({}) }, { preconnect: savedFetch.preconnect })
  await (api as any).branchComparison("w/a", "t/a", request, signal)
  const url = new URL(calls[0]!.url, "http://localhost")
  expect(url.pathname).toBe("/api/workspaces/w%2Fa/threads/t%2Fa/branch-comparison")
  expect(Object.fromEntries(url.searchParams)).toEqual(request); expect(calls[0]!.init?.signal).toBe(signal)
  setDemoReadOnly(true); await expect((api as any).branchComparison("w", "t", request)).rejects.toThrow("录制演示"); expect(calls).toHaveLength(1)
})
test("same N with changed rows is visible, missing SE stays unknown and user text is escaped", async () => {
  const { acceptBranchComparison, BranchComparisonView } = await import("../src/components/BranchComparison")
  const accepted = acceptBranchComparison(response() as any, expected)
  const html = renderToStaticMarkup(createElement(BranchComparisonView, { value: accepted }))
  for (const text of ["47", "各自独有", "聚类口径变化", "未知", "2.5", "&lt;script&gt;"]) expect(html).toContain(text)
  expect(html).not.toContain("<script>"); expect(html).not.toContain("独立核验通过")
  for (const change of [(r: any) => r.childScope.threadId = uid(9), (r: any) => r.selection.expectedResultSHA256 = "f".repeat(64), (r: any) => r.parent.resultSHA256 = "f".repeat(64), (r: any) => r.branchId = uid(9), (r: any) => r.comparison.coefficients[0].child.estimate = Infinity]) {
    const bad = response(); change(bad); expect(() => acceptBranchComparison(bad as any, expected)).toThrow()
  }
  const absent = response(); Object.assign(absent, { status: "incomplete", child: null, comparison: null, message: "没有成功完成回执" })
  expect(renderToStaticMarkup(createElement(BranchComparisonView, { value: acceptBranchComparison(absent as any, expected) }))).toContain("没有成功完成回执")
})
