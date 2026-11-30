import { afterEach, expect, test } from "bun:test"
import { api, setDemoReadOnly } from "../src/api"

const fetch = globalThis.fetch
afterEach(() => { globalThis.fetch = fetch; setDemoReadOnly(false) })
test("branch API binds exact scope/version, forwards cancellation and preserves the explicit action body", async () => {
  const a = api as any
  for (const name of ["branchRuns", "branchBasis", "branchHistory", "createResearchBranch", "branchOrigin"]) expect(typeof a[name]).toBe("function")
  const rows: { url: string; init?: RequestInit }[] = [], signal = new AbortController().signal
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { rows.push({ url: String(url), init }); return Response.json({}) }) as typeof fetch
  const sha = "a".repeat(64), body = { clientActionId: "explicit-action", expectedResultSHA256: sha, expectedBasisSHA256: "b".repeat(64), name: "branch" }
  await a.branchRuns("w/a", "t/a", 20, signal)
  await a.branchBasis("w/a", "t/a", "r/a", sha, signal)
  await a.branchHistory("w/a", "t/a", "r/a", 20, signal)
  await a.createResearchBranch("w/a", "t/a", "r/a", body, signal)
  await a.branchOrigin("w/a", signal)
  expect(rows.map(row => row.url)).toEqual([
    "/api/workspaces/w%2Fa/threads/t%2Fa/branch-runs?offset=20",
    "/api/workspaces/w%2Fa/threads/t%2Fa/runs/r%2Fa/branch-basis?expectedResultSHA256=" + sha,
    "/api/workspaces/w%2Fa/threads/t%2Fa/runs/r%2Fa/branches?offset=20",
    "/api/workspaces/w%2Fa/threads/t%2Fa/runs/r%2Fa/branches",
    "/api/workspaces/w%2Fa/branch-origin/details",
  ])
  expect(rows.every(row => row.init?.signal === signal)).toBe(true)
  expect(rows[3]?.init?.method).toBe("POST"); expect(JSON.parse(String(rows[3]?.init?.body))).toEqual(body)
  expect(rows.filter(row => row.init?.body)).toHaveLength(1)
})
test("read-only demo rejects every branch API before fetch", async () => {
  const a = api as any; let calls = 0
  globalThis.fetch = Object.assign(async () => { calls++; return Response.json({}) }, { preconnect: fetch.preconnect })
  setDemoReadOnly(true)
  for (const [name, args] of [["branchRuns", ["w", "t"]], ["branchBasis", ["w", "t", "r", "a".repeat(64)]], ["branchHistory", ["w", "t", "r"]], ["createResearchBranch", ["w", "t", "r", {}]], ["branchOrigin", ["w"]]] as const) {
    expect(typeof a[name]).toBe("function")
    await expect(a[name](...args)).rejects.toThrow("录制演示")
  }
  expect(calls).toBe(0)
})
