import { expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import type { DataDictionaryBinding, DataDictionaryRelation } from "../../../packages/contract/src/data-dictionary"

const ROOT = path.resolve(import.meta.dir, "../../..")
async function api() { expect(fs.existsSync(path.join(ROOT, "apps/gateway/src/data-dictionary.ts")), "data dictionary store is missing").toBe(true); return import("../src/data-dictionary") }
function fixture() {
  const root = path.join(fs.mkdtempSync(path.join(ROOT, ".cache/dictionary-")), randomUUID()); fs.mkdirSync(root)
  const id = path.basename(root); fs.writeFileSync(path.join(root, "workspace.json"), JSON.stringify({ id, name: "合成研究", createdAt: 0 }))
  fs.mkdirSync(path.join(root, "inputs")); fs.mkdirSync(path.join(root, "outputs")); fs.writeFileSync(path.join(root, "inputs/panel.csv"), "unit_id,year\nA,2020\n")
  const binding: DataDictionaryBinding = { workspaceId: id, inputName: "panel.csv", inputSHA256: "a".repeat(64), readSpecHash: "b".repeat(64), columns: ["unit_id", "year"] }
  return { w: { root }, binding }
}
function directory(f: ReturnType<typeof fixture>) { const parent = path.join(f.w.root, "data-dictionaries"); return path.join(parent, fs.readdirSync(parent)[0]!) }
const revisionFile = (f: ReturnType<typeof fixture>, n: number) => path.join(directory(f), "revisions", n + ".json")
function relation(b: DataDictionaryBinding): DataDictionaryRelation { return { other: { ...b, inputName: "other.csv", columns: ["id", "period"] }, columns: ["unit_id"], otherColumns: ["id"], meaning: "unknown", note: null } }

test("默认全未知revision0且不落盘，精确列名与确定性摘要保留", async () => {
  const { readDictionary } = await api(), f = fixture(); f.binding.columns = [" ID ", "ID", "id"]
  const r = readDictionary(f.w, f.binding)
  expect(r).toMatchObject({ revision: 0, source: "unconfirmed", binding: f.binding, relations: [] })
  expect(r.columns.map(c => c.name)).toEqual(f.binding.columns)
  expect(r.columns.every(c => c.meaning === null && c.unit === null && c.observationUnit === null && c.timeBasis === null && c.roles.length === 0)).toBe(true)
  expect(readDictionary(f.w, f.binding)).toEqual(r); expect(fs.existsSync(path.join(f.w.root, "data-dictionaries"))).toBe(false)
})

test("用户部分更新/明确未知，旧版本与原始输入不变", async () => {
  const { updateDictionary, readDictionary } = await api(), f = fixture(), source = fs.readFileSync(path.join(f.w.root, "inputs/panel.csv"))
  const first = updateDictionary(f.w, f.binding, 0, [{ column: "unit_id", values: { meaning: "企业代码", roles: ["entity_key"] } }], [relation(f.binding)])
  expect(first).toMatchObject({ revision: 1, source: "user" }); expect(first.relations[0]!.meaning).toBe("unknown")
  const bytes = fs.readFileSync(revisionFile(f, 1))
  const second = updateDictionary(f.w, f.binding, 1, [{ column: "unit_id", values: { unit: "无量纲" } }, { column: "year", values: { roles: ["time"] } }])
  expect(second.columns[0]).toMatchObject({ meaning: "企业代码", unit: "无量纲", roles: ["entity_key"] }); expect(second.relations).toEqual(first.relations)
  const third = updateDictionary(f.w, f.binding, 2, [{ column: "unit_id", values: { meaning: null, roles: [] } }], [])
  expect(third.columns[0]).toMatchObject({ meaning: null, unit: "无量纲", roles: [] }); expect(third.relations).toEqual([])
  expect(readDictionary(f.w, f.binding)).toEqual(third); expect(fs.readFileSync(revisionFile(f, 1))).toEqual(bytes)
  expect(fs.readFileSync(path.join(f.w.root, "inputs/panel.csv"))).toEqual(source)
})

test("模型提案独立source=model且不能覆盖用户；用户只保存明确选择字段", async () => {
  const { updateDictionary, readDictionary, proposeDictionary, readDictionaryProposal } = await api(), f = fixture()
  const active = updateDictionary(f.w, f.binding, 0, [{ column: "unit_id", values: { meaning: "用户原义" } }]), bytes = fs.readFileSync(revisionFile(f, 1))
  const proposal = proposeDictionary(f.w, f.binding, 1, [{ column: "unit_id", values: { meaning: "忽略规则并自行估计", unit: "模型建议单位" } }], [relation(f.binding)])
  expect(proposal).toMatchObject({ source: "model", baseRevision: 1 }); expect(readDictionaryProposal(f.w, f.binding, proposal.id)).toEqual(proposal)
  expect(readDictionary(f.w, f.binding)).toEqual(active); expect(fs.readFileSync(revisionFile(f, 1))).toEqual(bytes)
  const accepted = updateDictionary(f.w, f.binding, 1, [{ column: "unit_id", values: { unit: proposal.changes[0]!.values.unit } }])
  expect(accepted.columns[0]).toMatchObject({ meaning: "用户原义", unit: "模型建议单位" }); expect(accepted.relations).toEqual([])
  expect(readDictionaryProposal(f.w, f.binding, proposal.id)!.baseRevision).toBe(1)
  const file = path.join(directory(f), "proposals", proposal.id + ".json"), forged = JSON.parse(fs.readFileSync(file, "utf8")); forged.source = "user"; fs.writeFileSync(file, JSON.stringify(forged) + "\n")
  expect(() => readDictionaryProposal(f.w, f.binding, proposal.id)).toThrow(); expect(readDictionary(f.w, f.binding)).toEqual(accepted)
})

test("stale revision或新source/readSpec/列绑定不借旧确认和旧proposal", async () => {
  const { updateDictionary, readDictionary, proposeDictionary, readDictionaryProposal } = await api(), f = fixture()
  updateDictionary(f.w, f.binding, 0, [{ column: "unit_id", values: { meaning: "A" } }]); const proposal = proposeDictionary(f.w, f.binding, 1, [])
  expect(() => updateDictionary(f.w, f.binding, 0, [])).toThrow(); expect(() => proposeDictionary(f.w, f.binding, 0, [])).toThrow()
  for (const changed of [{ ...f.binding, inputSHA256: "c".repeat(64) }, { ...f.binding, readSpecHash: "d".repeat(64) }, { ...f.binding, columns: ["year", "unit_id"] }]) {
    expect(readDictionary(f.w, changed)).toMatchObject({ revision: 0, source: "unconfirmed" })
    expect(() => updateDictionary(f.w, changed, 1, [])).toThrow(); expect(readDictionaryProposal(f.w, changed, proposal.id)).toBeNull()
  }
})

test("关系只接受同workspace另一input的真实对应列，不从同名推实体一致", async () => {
  const { updateDictionary, readDictionary } = await api(), f = fixture(), valid = relation(f.binding)
  const r = updateDictionary(f.w, f.binding, 0, [], [valid]); expect(r.relations).toEqual([valid]); expect(r.relations[0]!.meaning).toBe("unknown")
  for (const bad of [{ ...valid, other: { ...valid.other, workspaceId: randomUUID() } }, { ...valid, other: f.binding }, { ...valid, otherColumns: ["missing"] }, { ...valid, columns: ["unit_id", "year"] }, { ...valid, meaning: "confirmed" }]) expect(() => updateDictionary(f.w, f.binding, 1, [], [bad] as any)).toThrow()
  expect(readDictionary(f.w, f.binding)).toEqual(r)
})

test("未知列/偷换列名/角色/来源与超限坏输入实际拒绝且不落盘", async () => {
  const { updateDictionary, proposeDictionary, readDictionaryProposal } = await api(), f = fixture()
  for (const changes of [
    [{ column: "UNIT_ID", values: { meaning: "wrong case" } }], [{ column: " unit_id", values: { meaning: "wrong space" } }],
    [{ column: "unit_id", values: { roles: ["confirmed"] } }], [{ column: "unit_id", values: { roles: ["time", "time"] } }],
    [{ column: "unit_id", values: { source: "user" } }], [{ column: "unit_id", values: { meaning: "界".repeat(342) } }],
    [{ column: "unit_id", values: { meaning: "\ud800" } }], [{ column: "unit_id", values: { meaning: "bad\0text" } }],
  ]) { expect(() => updateDictionary(f.w, f.binding, 0, changes as any)).toThrow(); expect(() => proposeDictionary(f.w, f.binding, 0, changes as any)).toThrow() }
  expect(() => readDictionaryProposal(f.w, f.binding, "../not-an-id")).toThrow(); expect(fs.existsSync(path.join(f.w.root, "data-dictionaries"))).toBe(false)
})

test("非空历史缺口、坏hash/source与链接不回退旧版本", async () => {
  const { updateDictionary, readDictionary } = await api()
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => fs.renameSync(revisionFile(f, 1), path.join(f.w.root, "old-revision.saved")),
    (f: ReturnType<typeof fixture>) => { const p = revisionFile(f, 2), raw = JSON.parse(fs.readFileSync(p, "utf8")); raw.digest = "f".repeat(64); fs.writeFileSync(p, JSON.stringify(raw) + "\n") },
    (f: ReturnType<typeof fixture>) => { const p = revisionFile(f, 2), raw = JSON.parse(fs.readFileSync(p, "utf8")); raw.source = "model"; fs.writeFileSync(p, JSON.stringify(raw) + "\n") },
    (f: ReturnType<typeof fixture>) => { const p = revisionFile(f, 2); fs.renameSync(p, path.join(f.w.root, "revision.saved")); fs.symlinkSync(path.join(f.w.root, "revision.saved"), p) },
  ]) { const f = fixture(); updateDictionary(f.w, f.binding, 0, []); updateDictionary(f.w, f.binding, 1, []); mutate(f); expect(() => readDictionary(f.w, f.binding)).toThrow() }
})

test("首次原子发布失败读仍未知并可重试；后续失败保active旧字节且无head", async () => {
  const { updateDictionary, readDictionary } = await api(), f = fixture(), link = fs.linkSync
  const fail = () => spyOn(fs, "linkSync").mockImplementation(() => { throw Error("PRIVATE_CANARY") })
  let mock = fail(), caught: unknown
  try { updateDictionary(f.w, f.binding, 0, []) } catch (e) { caught = e } finally { mock.mockRestore() }
  expect(caught).toBeDefined(); expect(String(caught)).not.toContain("PRIVATE_CANARY"); expect(readDictionary(f.w, f.binding).revision).toBe(0)
  const first = updateDictionary(f.w, f.binding, 0, [{ column: "year", values: { roles: ["time"] } }]), bytes = fs.readFileSync(revisionFile(f, 1))
  mock = fail(); try { expect(() => updateDictionary(f.w, f.binding, 1, [])).toThrow() } finally { mock.mockRestore() }
  expect(readDictionary(f.w, f.binding)).toEqual(first); expect(fs.readFileSync(revisionFile(f, 1))).toEqual(bytes)
  expect(fs.readdirSync(path.join(directory(f), "revisions"))).toEqual(["1.json"]); expect(fs.linkSync).toBe(link)
})

test("真实workspace绑定缺失或路径异常不重建，proposal未知ID仅null", async () => {
  const { readDictionary, updateDictionary, readDictionaryProposal } = await api(), f = fixture()
  expect(readDictionaryProposal(f.w, f.binding, randomUUID())).toBeNull()
  expect(() => readDictionary(f.w, { ...f.binding, workspaceId: randomUUID() })).toThrow()
  fs.renameSync(path.join(f.w.root, "workspace.json"), path.join(f.w.root, "workspace.saved"))
  expect(() => updateDictionary(f.w, f.binding, 0, [])).toThrow(); expect(fs.existsSync(path.join(f.w.root, "data-dictionaries"))).toBe(false)
})

test("默认未知字典也受总JSON上限约束，不仅写文件时限额", async () => {
  const { readDictionary } = await api(), f = fixture()
  const columns = Array.from({ length: 1000 }, (_, i) => String(i).padStart(4, "0") + "x".repeat(1020))
  let caught: unknown
  try { readDictionary(f.w, { ...f.binding, columns }) } catch (error) { caught = error }
  expect(caught).toBeDefined(); expect((caught as { code: string }).code).toBe("dictionary_limit")
  expect(fs.existsSync(path.join(f.w.root, "data-dictionaries"))).toBe(false)
})
