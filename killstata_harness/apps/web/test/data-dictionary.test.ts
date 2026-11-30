import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { api, setDemoReadOnly } from "../src/api"
import type { DataDictionaryResponse } from "../../../packages/contract/src"

const originalFetch = globalThis.fetch
const binding = { workspaceId: "w", inputName: "表,一.csv", inputSHA256: "a".repeat(64), readSpecHash: "b".repeat(64), columns: ["id", "year"] }
const ready = (): Extract<DataDictionaryResponse, { status: "ready" }> => ({ schema: "killstata_data_dictionary_response", version: 1, workspaceId: "w", inputName: binding.inputName, jobId: "job-1", status: "ready", binding,
 dictionary: { schema: "killstata_data_dictionary", version: 1, binding, revision: 0, source: "unconfirmed", digest: "d".repeat(64), relations: [], columns: binding.columns.map(name => ({ name, meaning: null, unit: null, observationUnit: null, timeBasis: null, roles: [] })) } })
afterEach(() => { globalThis.fetch = originalFetch; setDemoReadOnly(false) })
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

test("字典API保202正文/AbortSignal，PUT只带显式字段并保409", async () => {
 expect(typeof (api as any).dataDictionary).toBe("function")
 const calls: { url: string; init?: RequestInit }[] = [], controller = new AbortController()
 globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { calls.push({ url: String(input), init }); return Response.json({ ...ready(), status: "pending", binding: undefined, dictionary: undefined }, { status: 202 }) }) as unknown as typeof fetch
 const r = await api.dataDictionary("w", binding.inputName, { jobId: "job-1", signal: controller.signal })
 expect(r.status).toBe("pending"); expect(calls[0]!.init?.signal).toBe(controller.signal)
 const url = new URL(calls[0]!.url, "http://local"); expect(url.searchParams.get("jobId")).toBe("job-1"); expect(decodeURIComponent(url.pathname)).toContain("表,一.csv/dictionary")
 await api.saveDataDictionary("w", binding.inputName, { expectedBinding: binding, expectedRevision: 0, changes: [{ column: "id", values: { meaning: null } }] }, controller.signal)
 const sent = JSON.parse(String(calls[1]!.init?.body)); expect(sent.changes).toEqual([{ column: "id", values: { meaning: null } }]); expect(Object.hasOwn(sent, "relations")).toBe(false); expect(calls[1]!.init?.method).toBe("PUT")
 globalThis.fetch = (async () => Response.json({ code: "dictionary_conflict", error: "changed" }, { status: 409 })) as unknown as typeof fetch
 await expect(api.saveDataDictionary("w", binding.inputName, { expectedBinding: binding, expectedRevision: 0, changes: [] })).rejects.toMatchObject({ status: 409, code: "dictionary_conflict" })
})

test("字典轮询保job/身份，取消后迟到A不可提交", async () => {
 expect(existsSync(new URL("../src/data-dictionary.ts", import.meta.url))).toBe(true)
 const { watchDataDictionary } = await import("../src/data-dictionary")
 let done!: (r: Response) => void; const seen: unknown[] = [], errors: unknown[] = []
 globalThis.fetch = (() => new Promise<Response>(r => done = r)) as unknown as typeof fetch
 const cancel = watchDataDictionary({ workspaceId: "w", inputName: binding.inputName, isCurrent: () => true, onResponse: r => seen.push(r), onError: e => errors.push(e) })
 cancel(); done(Response.json(ready())); await tick(); expect(seen).toEqual([]); expect(errors).toEqual([])
 for (const mutate of [(r: any) => r.workspaceId = "b", (r: any) => r.dictionary.binding = { ...r.dictionary.binding, readSpecHash: "c".repeat(64) }, (r: any) => r.dictionary.columns[0].roles = ["admin"]]) {
  const r = structuredClone(ready()); mutate(r)
  globalThis.fetch = (async () => Response.json(r)) as unknown as typeof fetch
  const stop = watchDataDictionary({ workspaceId: "w", inputName: binding.inputName, isCurrent: () => true, onResponse: r => seen.push(r), onError: e => errors.push(e) }); await tick(); stop()
 }
 expect(seen).toEqual([]); expect(errors.length).toBe(3)
})

test("语义事件独立失效，不刷新files；旧工作区A→B→A事件无效", async () => {
 const { spawnSync } = await import("node:child_process"), path = await import("node:path")
 const result = spawnSync(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "fixtures/dictionary-generation.ts")], { cwd: path.resolve(import.meta.dir, "../../.."), env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 10000 })
 expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" }); expect(JSON.parse(result.stdout)).toEqual({ passed: true })
})

test("字典pending按同job轮询；错误job实际拒绝，演示零请求", async () => {
 const { watchDataDictionary } = await import("../src/data-dictionary")
 const oldTimeout = globalThis.setTimeout, oldClear = globalThis.clearTimeout, queued: (() => void)[] = [], urls: URL[] = [], seen: string[] = [], errors: unknown[] = []
 try {
  globalThis.setTimeout = ((f: () => void) => { queued.push(f); return 1 }) as any; globalThis.clearTimeout = (() => {}) as any
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => { urls.push(new URL(String(input), "http://local")); return Response.json(urls.length === 1 ? { schema: "killstata_data_dictionary_response", version: 1, workspaceId: "w", inputName: binding.inputName, status: "pending", jobId: "job-1" } : { ...ready(), jobId: "old-job" }) }) as unknown as typeof fetch
  const cancel = watchDataDictionary({ workspaceId: "w", inputName: binding.inputName, isCurrent: () => true, onResponse: r => seen.push(r.status), onError: e => errors.push(e) })
  await new Promise<void>(resolve => oldTimeout(resolve, 0)); expect(queued.length).toBe(1); queued.shift()!(); await new Promise<void>(resolve => oldTimeout(resolve, 0))
  expect(urls[0]!.search).toBe(""); expect(urls[1]!.searchParams.get("jobId")).toBe("job-1"); expect(seen).toEqual(["pending"]); expect(errors.length).toBe(1); expect(queued.length).toBe(0); cancel()
 } finally { globalThis.setTimeout = oldTimeout; globalThis.clearTimeout = oldClear }
 let calls = 0; globalThis.fetch = (async () => { calls++; return Response.json(ready()) }) as unknown as typeof fetch
 setDemoReadOnly(true); await expect(api.dataDictionary("w", binding.inputName)).rejects.toThrow("录制演示只供查看"); expect(calls).toBe(0)
})


test("事件重同步gap实际作废字典，不刷新文件画像", async () => {
 const { spawnSync } = await import("node:child_process"), path = await import("node:path")
 const result = spawnSync(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "fixtures/dictionary-resync.ts")], { cwd: path.resolve(import.meta.dir, "../../.."), env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 10000 })
 expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" })
 const observed = JSON.parse(result.stdout); expect(observed.afterResync).toBe(false); expect(observed.fileCalls).toBe(1)
})

test("validDictionaryResponse严格校验consistencyIssues与suggestions", async () => {
 const { validDictionaryResponse, consistencyIssueCodes } = await import("../src/data-dictionary")
 const validBase = ready()
 expect(validDictionaryResponse({
  ...validBase,
  consistencyIssues: consistencyIssueCodes.map((code, i) => ({
   code,
   severity: i % 2 === 0 ? "error" : "warn",
   column: i % 2 === 0 ? "id" : "year",
   message: `一致性提示 ${code}`,
   evidence: `evidence:${code}`,
  })),
  suggestions: [{
   source: "suggested",
   column: "id",
   logicalType: "text",
   values: { meaning: "企业编号", observationUnit: "企业", roles: ["entity_key"] },
   origin: { workspaceId: "ws-prev", workspaceName: "历史研究A", inputName: "panel.csv", revision: 2, digest: "e".repeat(64) },
  }],
 }, "w", binding.inputName)).toBe(true)

 const badCases: ((r: any) => void)[] = [
  r => { r.consistencyIssues = "bad" },
  r => { r.consistencyIssues = [{ code: "unknown_code", severity: "warn", column: "id", message: "m", evidence: "e" }] },
  r => { r.consistencyIssues = [{ code: "unit_scale_mismatch", severity: "info", column: "id", message: "m", evidence: "e" }] },
  r => { r.consistencyIssues = [{ code: "unit_scale_mismatch", severity: "warn", column: "missing_col", message: "m", evidence: "e" }] },
  r => { r.consistencyIssues = [{ code: "unit_scale_mismatch", severity: "warn", column: "id", message: 123, evidence: "e" }] },
  r => { r.consistencyIssues = [{ code: "unit_scale_mismatch", severity: "warn", column: "id", message: "m", evidence: null }] },
  r => { r.suggestions = {} },
  r => { r.suggestions = [{ source: "model", column: "id", logicalType: "text", values: { meaning: "x" }, origin: { workspaceId: "w2", workspaceName: "A", inputName: "a.csv", revision: 1, digest: "e".repeat(64) } }] },
  r => { r.suggestions = [{ source: "suggested", column: "missing_col", logicalType: "text", values: { meaning: "x" }, origin: { workspaceId: "w2", workspaceName: "A", inputName: "a.csv", revision: 1, digest: "e".repeat(64) } }] },
  r => { r.suggestions = [{ source: "suggested", column: "id", logicalType: "float", values: { meaning: "x" }, origin: { workspaceId: "w2", workspaceName: "A", inputName: "a.csv", revision: 1, digest: "e".repeat(64) } }] },
  r => { r.suggestions = [{ source: "suggested", column: "id", logicalType: "text", values: { unknownField: "x" }, origin: { workspaceId: "w2", workspaceName: "A", inputName: "a.csv", revision: 1, digest: "e".repeat(64) } }] },
  r => { r.suggestions = [{ source: "suggested", column: "id", logicalType: "text", values: { roles: ["admin"] }, origin: { workspaceId: "w2", workspaceName: "A", inputName: "a.csv", revision: 1, digest: "e".repeat(64) } }] },
  r => { r.suggestions = [{ source: "suggested", column: "id", logicalType: "text", values: { roles: ["time", "time"] }, origin: { workspaceId: "w2", workspaceName: "A", inputName: "a.csv", revision: 1, digest: "e".repeat(64) } }] },
  r => { r.suggestions = [{ source: "suggested", column: "id", logicalType: "text", values: { meaning: "x" }, origin: { workspaceId: "w2", workspaceName: "A", inputName: "a.csv", revision: 1, digest: "short" } }] },
  r => { r.suggestions = [{ source: "suggested", column: "id", logicalType: "text", values: { meaning: "x" }, origin: { workspaceId: "", workspaceName: "A", inputName: "a.csv", revision: 1, digest: "e".repeat(64) } }] },
  r => { r.suggestions = [{ source: "suggested", column: "id", logicalType: "text", values: { meaning: "x" }, origin: { workspaceId: "w2", workspaceName: "A", inputName: "a.csv", revision: -1, digest: "e".repeat(64) } }] },
 ]
 for (const mutate of badCases) {
  const copy = structuredClone(validBase)
  mutate(copy)
  expect(validDictionaryResponse(copy, "w", binding.inputName)).toBe(false)
 }
})

test("applyMemorySuggestionsToDraft仅填空白不覆盖已有值与草稿", async () => {
 const { applyMemorySuggestionsToDraft, countActionableMemorySuggestions } = await import("../src/data-dictionary")
 const columns = [
  { name: "id", meaning: "已有含义", unit: null, observationUnit: "   ", timeBasis: null, roles: [] as any },
  { name: "year", meaning: null, unit: null, observationUnit: null, timeBasis: null, roles: ["time"] as any },
 ]
 const suggestions = [
  { source: "suggested" as const, column: "id", logicalType: "text" as const, values: { meaning: "建议含义", unit: "个", observationUnit: "企业", roles: ["entity_key"] as any }, origin: { workspaceId: "w2", workspaceName: "研究A", inputName: "a.csv", revision: 1, digest: "a".repeat(64) } },
  { source: "suggested" as const, column: "year", logicalType: "numeric" as const, values: { meaning: "年份", timeBasis: "公历年度", roles: ["control"] as any }, origin: { workspaceId: "w2", workspaceName: "研究A", inputName: "a.csv", revision: 1, digest: "a".repeat(64) } },
 ]
 const draft = { year: { meaning: "用户草稿年份" } }
 const snapshotDraft = structuredClone(draft)

 expect(countActionableMemorySuggestions(columns, draft, suggestions)).toBe(2)

 const single = applyMemorySuggestionsToDraft(columns, draft, suggestions, "id")
 expect(single.filledColumns).toBe(1)
 expect(single.filledFields).toBe(3)
 expect(single.nextDraft.id).toEqual({ unit: "个", observationUnit: "企业", roles: ["entity_key"] })
 expect(single.nextDraft.year).toEqual({ meaning: "用户草稿年份" })
 expect(draft).toEqual(snapshotDraft)

 const all = applyMemorySuggestionsToDraft(columns, draft, suggestions)
 expect(all.filledColumns).toBe(2)
 expect(all.filledFields).toBe(4)
 expect(all.nextDraft.id).toEqual({ unit: "个", observationUnit: "企业", roles: ["entity_key"] })
 expect(all.nextDraft.year).toEqual({ meaning: "用户草稿年份", timeBasis: "公历年度" })
 expect(all.nextDraft.year.roles).toBeUndefined()
 expect(countActionableMemorySuggestions(columns, all.nextDraft, suggestions)).toBe(0)
})

test("updateDictionaryDraft 改回原值后清除草稿与 dirty 状态", async () => {
 const { updateDictionaryDraft } = await import("../src/components/DataDictionary")
 const cols = [
  { name: "id", meaning: "企业编号", unit: null, observationUnit: null, timeBasis: null, roles: ["entity_key"] as any },
 ]
 const d1 = updateDictionaryDraft({}, cols, "id", "meaning", "新编号")
 expect(Object.keys(d1)).toEqual(["id"])
 const d2 = updateDictionaryDraft(d1, cols, "id", "meaning", "企业编号")
 expect(Object.keys(d2)).toEqual([])
 const d3 = updateDictionaryDraft({}, cols, "id", "unit", "元")
 expect(d3.id?.unit).toBe("元")
 const d4 = updateDictionaryDraft(d3, cols, "id", "unit", null)
 expect(Object.keys(d4)).toEqual([])
 const d5 = updateDictionaryDraft({}, cols, "id", "roles", ["entity_key", "cluster"])
 expect(Object.keys(d5)).toEqual(["id"])
 const d6 = updateDictionaryDraft(d5, cols, "id", "roles", ["entity_key"])
 expect(Object.keys(d6)).toEqual([])
})

test("DataDictionary 单行输入、下拉标注状态、单文件隐藏跨表区、粘性保存按钮并保留全部硬断言文案", async () => {
 const React = await import("react")
 const { renderToStaticMarkup } = await import("react-dom/server")
 const { spyOn } = await import("bun:test")
 const storeMod = await import("../src/store")
 const { DataDictionary } = await import("../src/components/DataDictionary")
 const { DataDictionaryProposals } = await import("../src/components/DataDictionaryProposals")

 const base = ready()
 base.consistencyIssues = [{ code: "role_key_invalid", severity: "error", column: "id", message: "存在重复键", evidence: "dup=2" }]
 base.suggestions = [{
  source: "suggested",
  column: "year",
  logicalType: "numeric",
  values: { meaning: "年份", timeBasis: "年度" },
  origin: { workspaceId: "ws-prev", workspaceName: "历史研究", inputName: "a.csv", revision: 1, digest: "e".repeat(64) },
 }]
 base.dictionary.columns[1]!.meaning = "已填年份"

 const mockState = (inputCount: number) => {
  const fullState: any = {
   filesGeneration: 1,
   dictionaryResources: {},
   dictionaryProposalGenerations: {},
   files: {
    inputs: Array.from({ length: inputCount }, (_, i) => ({ path: i === 0 ? binding.inputName : `other_${i}.csv`, size: 100, modifiedAt: 1 })),
    outputs: [],
   },
  }
  return spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(fullState))
 }

 let spy = mockState(1)
 try {
  const html = renderToStaticMarkup(React.createElement(DataDictionary, {
   workspaceId: "w",
   inputName: binding.inputName,
   active: true,
   initialResponse: base,
   defaultOpen: true,
  }))
  expect(html).toContain("所有语义仍未知")
  expect(html).not.toContain("跨表观测单位")
  expect(html).toContain('<textarea aria-label="变量含义"')
  expect(html).toContain('<input type="text" aria-label="计量单位"')
  expect(html).toContain('<input type="text" aria-label="观测单位"')
  expect(html).toContain('<input type="text" aria-label="时间口径"')
  expect(html).toContain("id（冲突）")
  expect(html).toContain("year（建议 · 已填）")
 } finally {
  spy.mockRestore()
 }

 const withRel = structuredClone(base)
 withRel.dictionary.relations = [{
  other: { ...binding, inputName: "other_1.csv", inputSHA256: "c".repeat(64), readSpecHash: "f".repeat(64) },
  columns: ["id"],
  otherColumns: ["id"],
  meaning: "same_observation_unit",
  note: null,
 }]
 spy = mockState(2)
 try {
  const html = renderToStaticMarkup(React.createElement(DataDictionary, {
   workspaceId: "w",
   inputName: binding.inputName,
   active: true,
   initialResponse: withRel,
   defaultOpen: true,
  }))
  expect(html).toContain("跨表观测单位")
  expect(html).toContain("记录时的文件版本")
 } finally {
  spy.mockRestore()
 }

  const srcDict = await Bun.file(new URL("../src/components/DataDictionary.tsx", import.meta.url)).text()
  expect(srcDict).toContain("文件、读法或说明版本已变化。")
  expect(srcDict).toContain("未保存编辑已保留，当前不能保存。")
  expect(srcDict).toContain("sticky bottom-0")
  expect(srcDict).toContain("bg-accent")
  expect(srcDict).toContain("tidyPaths(r.message)")
  expect(srcDict).toContain("tidyPaths(error)")
  expect(srcDict).toContain("tidyPaths(otherError)")

  const srcReadConfirm = await Bun.file(new URL("../src/components/ReadConfirm.tsx", import.meta.url)).text()
  expect(srcReadConfirm).toContain("tidyPaths(prof.error)")
  expect(srcReadConfirm).toContain("tidyPaths(err)")

  const srcProposals = await Bun.file(new URL("../src/components/DataDictionaryProposals.tsx", import.meta.url)).text()
 expect(srcProposals).toContain("这条建议基于旧的说明版本")
 expect(srcProposals).toContain("来源：模型建议")
 expect(srcProposals).toContain("当前：")
 expect(typeof DataDictionaryProposals).toBe("function")
})
