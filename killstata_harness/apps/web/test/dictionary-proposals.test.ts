import { afterEach, expect, test } from "bun:test"
import { api, setDemoReadOnly } from "../src/api"
import * as helper from "../src/data-dictionary"
import type { DataDictionaryProposal } from "../../../packages/contract/src"
const originalFetch = globalThis.fetch
const binding = { workspaceId: "w", inputName: "表一.csv", inputSHA256: "a".repeat(64), readSpecHash: "b".repeat(64), columns: ["id", "year"] }
const proposal = (): DataDictionaryProposal => ({ schema: "killstata_data_dictionary_proposal", version: 1, id: "12345678-1234-1234-1234-123456789abc", binding, source: "model", baseRevision: 0, digest: "d".repeat(64), changes: [{ column: "id", values: { meaning: "模型建议", unit: null, roles: [] } }, { column: "year", values: { timeBasis: "年" } }] })
afterEach(() => { globalThis.fetch = originalFetch; setDemoReadOnly(false) })

test("proposal GET只读/编码/Signal与409保留，演示零fetch", async () => {
 expect(typeof (api as any).dictionaryProposals).toBe("function")
 const calls: { url: string; init?: RequestInit }[] = [], controller = new AbortController()
 globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { calls.push({ url: String(input), init }); return Response.json(proposal()) }) as unknown as typeof fetch
 await api.dictionaryProposals("w", binding.inputName, controller.signal); await api.dictionaryProposal("w", binding.inputName, proposal().id, controller.signal)
 expect(decodeURIComponent(calls[0]!.url)).toBe("/api/workspaces/w/files/inputs/表一.csv/dictionary/proposals"); expect(calls[1]!.url).toEndWith("/proposals/" + proposal().id); expect(calls[1]!.init?.signal).toBe(controller.signal); expect(calls.every(c => !c.init?.body)).toBe(true)
 globalThis.fetch = (async () => Response.json({ code: "dictionary_not_ready", error: "pending" }, { status: 409 })) as unknown as typeof fetch
 await expect(api.dictionaryProposals("w", binding.inputName)).rejects.toMatchObject({ status: 409 })
 setDemoReadOnly(true); await expect(api.dictionaryProposal("w", binding.inputName, proposal().id)).rejects.toThrow("录制演示")
})

test("建议仅选中字段进入草稿，显式null/roles[]保留；source与binding错真正拒绝", () => {
 expect(typeof (helper as any).selectedDictionaryChanges).toBe("function")
 const p = proposal(), selected = helper.selectedDictionaryChanges(p.changes, ["0:unit", "0:roles"])
 expect(selected).toEqual([{ column: "id", values: { unit: null, roles: [] } }]); expect(helper.selectedDictionaryChanges(p.changes, [])).toEqual([])
 expect(helper.validDictionaryProposal(p, binding)).toBe(true)
 for (const mutate of [(p: any) => p.source = "user", (p: any) => p.binding = { ...binding, inputSHA256: "c".repeat(64) }, (p: any) => p.changes[0].values.permissions = "allow", (p: any) => p.changes[0].values.roles = ["admin"]]) { const bad = structuredClone(p); mutate(bad); expect(helper.validDictionaryProposal(bad, binding)).toBe(false) }
 expect(p.changes[0]!.values.meaning).toBe("模型建议")
})

test("提案事件不作废用户字典或重算画像，resync仅使缓存过期且旧A事件无效", async () => {
 const { spawnSync } = await import("node:child_process"), path = await import("node:path")
 const result = spawnSync(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "fixtures/dictionary-proposals-generation.ts")], { cwd: path.resolve(import.meta.dir, "../../.."), env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 10000 })
 expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" }); expect(JSON.parse(result.stdout)).toEqual({ passed: true })
})

test("摘要列表仅当前binding且最多20条，完整建议不接受越界关系", () => {
 const p = proposal(), list = { schema: "killstata_data_dictionary_proposals" as const, version: 1 as const, binding, revision: 1, dictionaryDigest: "c".repeat(64), proposals: [{ id: p.id, baseRevision: p.baseRevision, digest: p.digest, columns: ["id"], relationCount: 0 }], hasMore: false }
 expect(helper.validDictionaryProposals(list, binding)).toBe(true)
 expect(helper.validDictionaryProposals({ ...list, binding: { ...binding, readSpecHash: "d".repeat(64) } }, binding)).toBe(false)
 expect(helper.validDictionaryProposals({ ...list, proposals: Array.from({ length: 21 }, () => list.proposals[0]!) }, binding)).toBe(false)
 const bad = { ...p, relations: [{ other: { ...binding, inputName: "other.csv" }, columns: ["missing"], otherColumns: ["id"], meaning: "same_observation_unit" as const, note: null }] }
 expect(helper.validDictionaryProposal(bad, binding)).toBe(false)
})
