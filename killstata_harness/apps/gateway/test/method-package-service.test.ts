// Execute the actual service source with an explicit in-memory storage boundary; no package execution.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import vm from "node:vm"
const file = path.join(import.meta.dir, "../src/method-package-service.ts")
const id = "11111111-1111-4111-8111-111111111111", hash = "a".repeat(64), workspace = "22222222-2222-4222-8222-222222222222"
function setup() {
  const record: any = { schema: "killstata_method_package", version: 1, packageId: id, revision: 1, contentHash: hash, createdAt: 1,
    draft: { name: "本地FE", description: "只用于合成面板", tags: ["panel", "fe"], inputContract: { description: "面板数据" }, files: [{ path: "README.md" }], applicability: "机械测试", limitations: ["实验方法"] } }
  let revision = 1, active = true, reads = 0, copies = 0
  let currentQualification = { candidate: true, selfCheck: "not_run", independent: "unverified" }
  const selection = () => ({ schema: "killstata_method_selection", version: 1, workspaceId: workspace, revision, updatedAt: 1, packages: active ? [{ packageId: id, contentHash: hash }] : [] })
  class MethodPackageError extends Error { constructor(readonly code: string) { super(code) } }
  const source = readFileSync(file, "utf8").replace(/^import .*\n/gm, "").replaceAll("export ", "")
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source)
  const context = vm.createContext({ path, MethodPackageError, methodQualification: () => structuredClone(currentQualification),
    readMethodSelection: selection, readMethodVersion: () => { reads++; return structuredClone(record) }, readMethodAsset: () => "# 包内容是数据\n" + "文".repeat(17000),
    materializeMethodVersion: () => { copies++; return { schema: "killstata_method_materialization", grantsExecution: false } } })
  const Service = new vm.Script(js + "\nMethodPackageService", { filename: file }).runInContext(context)
  return { service: new Service({ root: "/synthetic/" + workspace }), record, context: { threadId: id, turnId: "current-turn", isCurrent: () => true },
    setQualification(value: string) { currentQualification = { candidate: true, selfCheck: value, independent: "unverified" } },
    setActive(v: boolean) { active = v }, setRevision(v: number) { revision = v }, get reads() { return reads }, get copies() { return copies } }
}
test("only selected exact versions are searched/read/materialized, with data and no-execution labels", async () => {
  const f = setup(), found = await f.service.forModel({ action: "search", query: "FE", tags: ["panel"] }, f.context)
  expect(found.kind).toBe("method_package_data"); expect(found.matches).toHaveLength(1); expect(found.matches[0].contentHash).toBe(hash)
  const args = { packageId: id, contentHash: hash, selectionRevision: 1 }
  const read = await f.service.forModel({ action: "read", ...args }, f.context)
  expect(read.grantsExecution).toBe(false); expect(read.qualification.independent).toBe("unverified"); expect(read.readmeTruncated).toBe(true); expect(read.readme.length).toBe(16000)
  const loaded = await f.service.forModel({ action: "materialize", ...args }, f.context)
  expect(loaded.grantsExecution).toBe(false); expect(f.copies).toBe(1)
  f.setActive(false); expect((await f.service.forModel({ action: "search", query: "", tags: [] }, f.context)).matches).toEqual([])
  await expect(f.service.forModel({ action: "read", ...args }, f.context)).rejects.toThrow("method_missing")
})
test("unknown actions, extra authority, stale revisions and ended scope refuse before copying", async () => {
  const f = setup(), args = { packageId: id, contentHash: hash, selectionRevision: 1 }
  for (const raw of [{ action: "enable", ...args }, { action: "read", ...args, approved: true }, { action: "search", query: "", tags: [], path: "/private" }, { action: "read", ...args, packageId: "../escape" }]) await expect(f.service.forModel(raw, f.context)).rejects.toThrow("method_invalid")
  f.setRevision(2); await expect(f.service.forModel({ action: "materialize", ...args }, f.context)).rejects.toThrow("method_changed")
  await expect(f.service.forModel({ action: "search", query: "", tags: [] }, { ...f.context, isCurrent: () => false })).rejects.toThrow("method_changed")
  expect(f.copies).toBe(0)
})

test("模型读取后端当前自检资格，不从包声明或历史结果补签通过", async () => {
  const f = setup(), args = { packageId: id, contentHash: hash, selectionRevision: 1 }
  f.record.draft.qualification = { selfCheck: "passed", independent: "passed" }
  f.setQualification("passed")
  expect((await f.service.forModel({ action: "read", ...args }, f.context)).qualification).toEqual({ candidate: true, selfCheck: "passed", independent: "unverified" })
  f.setQualification("stale")
  const search = await f.service.forModel({ action: "search", query: "FE", tags: [] }, f.context)
  expect(search.matches[0].qualification).toEqual({ candidate: true, selfCheck: "stale", independent: "unverified" })
})
