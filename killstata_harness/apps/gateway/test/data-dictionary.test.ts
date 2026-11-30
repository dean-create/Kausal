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

test("提案摘要按UUID确定顺序/最多20且无正文，不把坏proposal升格", async () => {
  const m = await api(), f = fixture(); expect(typeof (m as any).listDictionaryProposals).toBe("function")
  expect(m.listDictionaryProposals(f.w, f.binding)).toEqual({ proposals: [], hasMore: false })
  const created = Array.from({ length: 23 }, () => m.proposeDictionary(f.w, f.binding, 0, [{ column: "unit_id", values: { meaning: "PRIVATE_BODY_NOT_IN_SUMMARY" } }]))
  const r = m.listDictionaryProposals(f.w, f.binding)
  expect(r.proposals.map(p => p.id)).toEqual(created.map(p => p.id).sort().slice(0, 20)); expect(r.hasMore).toBe(true)
  expect(r.proposals[0]!.columns).toEqual(["unit_id"]); expect(JSON.stringify(r)).not.toContain("PRIVATE_BODY_NOT_IN_SUMMARY")
  expect(() => m.listDictionaryProposals(f.w, f.binding, 21)).toThrow(); expect(m.readDictionary(f.w, f.binding).source).toBe("unconfirmed")
  const file = path.join(directory(f), "proposals", created[0]!.id + ".json"); const bad = JSON.parse(fs.readFileSync(file, "utf8")); bad.source = "user"; fs.writeFileSync(file, JSON.stringify(bad) + "\n")
  expect(() => m.listDictionaryProposals(f.w, f.binding)).toThrow()
})

test("只读来源描述复用原binding目录与真实revision，不创建或猜版本", async () => {
  const store: any = await api(), f = fixture()
  expect(typeof store.readDictionaryWithSource).toBe("function")
  const empty = store.readDictionaryWithSource(f.w, f.binding)
  expect(empty.dictionary).toEqual(store.readDictionary(f.w, f.binding)); expect(fs.existsSync(empty.revisionsDirectory)).toBe(false)
  const value = store.updateDictionary(f.w, f.binding, 0, [{ column: "year", values: { meaning: "用户原时间" } }])
  const before = fs.readFileSync(revisionFile(f, 1)), source = store.readDictionaryWithSource(f.w, f.binding)
  expect(source.dictionary).toEqual(value); expect(source.revisionsDirectory).toBe(path.dirname(revisionFile(f, 1)))
  expect(fs.readFileSync(path.join(source.revisionsDirectory, "1.json"))).toEqual(before)
  expect(() => store.readDictionaryWithSource(f.w, { ...f.binding, workspaceId: randomUUID() })).toThrow()
})

test("checkDictionaryProfileConsistency 检测单位/角色/时间口径冲突且不改原字典", async () => {
  const { updateDictionary, checkDictionaryProfileConsistency } = await api(), f = fixture()
  f.binding.columns = ["firm_id", "year", "ratio_var", "pct_var", "const_y", "ctrl_txt"]
  const dict = updateDictionary(f.w, f.binding, 0, [
    { column: "firm_id", values: { roles: ["entity_key"] } },
    { column: "year", values: { roles: ["time"], timeBasis: "年度" } },
    { column: "ratio_var", values: { unit: "比例" } },
    { column: "pct_var", values: { unit: "%" } },
    { column: "const_y", values: { roles: ["outcome"] } },
    { column: "ctrl_txt", values: { roles: ["control"] } },
  ])
  const before = JSON.stringify(dict)
  const diag = { scope: "full_read" as const, naMarkers: 0, textNumbers: 0, trimmedWhitespace: 0, numericCellsAsText: 0, precisionPreservedAsText: null, unparsed: null, labels: null }
  const colBase = (index: number, name: string, logicalType: "numeric" | "text", extra: any = {}) => ({
    index, name, pandasDtype: logicalType === "numeric" ? "Float64" : "string", logicalType,
    observed: 20, missing: 0, nonFinite: 0, uniqueNonMissing: 10, constant: false, leadingZeroRetainedCount: 0,
    readDiagnostics: diag, numeric: null, topValues: [], ...extra,
  })
  const profile: any = {
    schema: "killstata_data_profile", version: 2, inputSHA256: f.binding.inputSHA256, readSpecHash: f.binding.readSpecHash,
    effectiveReadSpec: {}, calculator: { version: "2.0.0", engineVersion: "t", pythonVersion: "t", libraries: {}, policy: { maxRows: 20000 } },
    evidence: { computation: "owned_reader_call", sourceAuthentication: "unverified" },
    table: { rows: 20, columns: 6, droppedEmptyRows: 0 },
    scope: { kind: "full", populationRows: 20, observedRows: 20, strategy: "all", positionsSha256: "f".repeat(64) },
    columns: [
      colBase(0, "firm_id", "text", { missing: 12 }),
      colBase(1, "year", "text"),
      colBase(2, "ratio_var", "numeric", { numeric: { arithmetic: "float64", n: 20, min: 0.1, q25: 1, median: 10, q75: 30, max: 65, mean: 20, std: 10 } }),
      colBase(3, "pct_var", "numeric", { numeric: { arithmetic: "float64", n: 20, min: 0.01, q25: 0.1, median: 0.3, q75: 0.5, max: 0.9, mean: 0.35, std: 0.2 } }),
      colBase(4, "const_y", "numeric", { uniqueNonMissing: 1, constant: true }),
      colBase(5, "ctrl_txt", "text"),
    ],
    keyCandidates: [{ columns: ["firm_id"], origin: "name_candidate", nullKeyRows: 12, duplicateRows: 2, duplicateExcessRows: 1, distinctNonNullKeys: 6, observedUnique: false, fullTableUnique: false, examples: [] }],
    timeCoverage: [{ column: "year", encoding: "iso_date", parsed: 18, missing: 0, unparsed: 2, min: "2020-03-31", max: "2020-12-31", uniquePeriods: 2, yearCounts: { "2020": 18 }, monthDayCounts: { "03-31": 9, "12-31": 9 }, entityCoverage: [] }],
    suspicions: [
      { code: "possible_mixed_scale", column: "ratio_var", evidence: "e", observed: {}, ruleVersion: "v1" },
      { code: "mixed_reporting_dates", column: "year", evidence: "e", observed: {}, ruleVersion: "v1" },
    ],
    readDiagnostics: { scope: "full_read", confirmedByUser: false, fullReadRows: 20, warnings: [], warningSummary: { total: 0, included: 0, omitted: 0, truncated: 0 }, warningOmissionReason: null },
  }
  const issues = checkDictionaryProfileConsistency(dict, profile)
  expect(JSON.stringify(dict)).toBe(before)
  const codes = new Set(issues.map(i => `${i.column}:${i.code}:${i.severity}`))
  expect(codes.has("ratio_var:unit_possible_mixed_scale:warn")).toBe(true)
  expect(codes.has("ratio_var:unit_scale_mismatch:warn")).toBe(true)
  expect(codes.has("pct_var:unit_scale_mismatch:warn")).toBe(true)
  expect(codes.has("const_y:role_constant_column:error")).toBe(true)
  expect(codes.has("ctrl_txt:role_non_numeric:warn")).toBe(true)
  expect(codes.has("firm_id:role_high_missingness:warn")).toBe(true)
  expect(codes.has("firm_id:role_key_invalid:warn")).toBe(true)
  expect(codes.has("year:time_unparsed_values:warn")).toBe(true)
  expect(codes.has("year:time_mixed_reporting_dates:warn")).toBe(true)
  expect(codes.has("year:time_basis_mismatch:warn")).toBe(true)

  const cleanDict = updateDictionary(f.w, f.binding, 1, [
    { column: "ratio_var", values: { unit: "万元" } },
    { column: "pct_var", values: { unit: "万元" } },
    { column: "const_y", values: { roles: [] } },
    { column: "ctrl_txt", values: { roles: [] } },
    { column: "firm_id", values: { roles: [] } },
    { column: "year", values: { roles: [], timeBasis: null } },
  ])
  expect(checkDictionaryProfileConsistency(cleanDict, { ...profile, suspicions: [] })).toEqual([])
})

test("suggestDictionaryFromMemory 跨工作区按(列名,逻辑类型)只读推荐，绝不标user或写revisions", async () => {
  const { createHash } = await import("node:crypto")
  const { updateDictionary, readDictionary, suggestDictionaryFromMemory } = await api()
  const baseDir = fs.mkdtempSync(path.join(ROOT, ".cache/dict-memory-"))
  const workspacesDir = path.join(baseDir, "workspaces")
  const makeWs = (name: string, createdAt: number) => {
    const id = randomUUID(), root = path.join(workspacesDir, id)
    for (const sub of ["inputs", "outputs", "repro/data-profiles", "codex-home/harness-data-profiles"]) fs.mkdirSync(path.join(root, sub), { recursive: true })
    fs.writeFileSync(path.join(root, "workspace.json"), JSON.stringify({ id, name, createdAt }))
    return { id, root }
  }
  const writeProfileReceipt = (ws: { id: string; root: string }, b: DataDictionaryBinding, cols: { name: string; logicalType: string }[]) => {
    const jobId = randomUUID(), profDir = path.join(ws.root, "repro", "data-profiles", jobId)
    fs.mkdirSync(profDir, { recursive: true })
    const rawProfile = Buffer.from(JSON.stringify({ schema: "killstata_data_profile", version: 2, inputSHA256: b.inputSHA256, readSpecHash: b.readSpecHash, columns: cols }))
    fs.writeFileSync(path.join(profDir, "profile.json"), rawProfile)
    const receipt = { schema: "killstata_data_profile_receipt", version: 1, jobId, binding: { workspaceId: ws.id, inputName: b.inputName, inputSHA256: b.inputSHA256, confirmationSHA256: null, calculatorFingerprint: "e".repeat(64), readSpecHash: b.readSpecHash }, sha256: createHash("sha256").update(rawProfile).digest("hex"), bytes: rawProfile.length }
    const receiptFile = path.join(ws.root, "codex-home", "harness-data-profiles", createHash("sha256").update(b.inputName).digest("hex") + ".json")
    fs.writeFileSync(receiptFile, JSON.stringify(receipt) + "\n", { mode: 0o600 })
  }

  const prevWs = makeWs("历史工作区", 100)
  const badWs = makeWs("损坏工作区", 200)
  const currWs = makeWs("当前工作区", 300)

  const prevBinding: DataDictionaryBinding = { workspaceId: prevWs.id, inputName: "panel.csv", inputSHA256: "1".repeat(64), readSpecHash: "2".repeat(64), columns: ["firm_id", "revenue"] }
  writeProfileReceipt(prevWs, prevBinding, [{ name: "firm_id", logicalType: "text" }, { name: "revenue", logicalType: "numeric" }])
  updateDictionary({ root: prevWs.root }, prevBinding, 0, [
    { column: "firm_id", values: { meaning: "企业统一编码", roles: ["entity_key"] } },
    { column: "revenue", values: { meaning: "营业收入", unit: "万元", roles: ["outcome"] } },
  ])

  // Corrupt historical workspace with symlinked dict dir must be skipped safely
  const badDictDir = path.join(badWs.root, "data-dictionaries", "deadbeef")
  fs.mkdirSync(path.dirname(badDictDir), { recursive: true })
  fs.symlinkSync(prevWs.root, badDictDir)

  const currBinding: DataDictionaryBinding = { workspaceId: currWs.id, inputName: "panel.csv", inputSHA256: "3".repeat(64), readSpecHash: "4".repeat(64), columns: ["firm_id", "revenue"] }
  // firm_id matches (text), revenue mismatches (text vs numeric) -> only firm_id suggested
  const suggestions = suggestDictionaryFromMemory({ root: currWs.root }, currBinding, [
    { name: "firm_id", logicalType: "text" },
    { name: "revenue", logicalType: "text" },
  ])
  expect(suggestions).toHaveLength(1)
  expect(suggestions[0]).toMatchObject({
    source: "suggested",
    column: "firm_id",
    logicalType: "text",
    values: { meaning: "企业统一编码", roles: ["entity_key"] },
    origin: { workspaceId: prevWs.id, workspaceName: "历史工作区", inputName: "panel.csv", revision: 1 },
  })
  expect(JSON.stringify(suggestions)).not.toContain('"source":"user"')
  expect(fs.existsSync(path.join(currWs.root, "data-dictionaries"))).toBe(false)
  expect(readDictionary({ root: currWs.root }, currBinding).source).toBe("unconfirmed")
})

test("suggestDictionaryFromMemory 跳过 data-dictionaries 为符号链接或普通文件的兄弟工作区，不阻断健康工作区", async () => {
  const { createHash } = await import("node:crypto")
  const { updateDictionary, suggestDictionaryFromMemory } = await api()
  const baseDir = fs.mkdtempSync(path.join(ROOT, ".cache/dict-memory-symlink-"))
  const workspacesDir = path.join(baseDir, "workspaces")
  const makeWs = (name: string, createdAt: number) => {
    const id = randomUUID(), root = path.join(workspacesDir, id)
    for (const sub of ["inputs", "outputs", "repro/data-profiles", "codex-home/harness-data-profiles"]) fs.mkdirSync(path.join(root, sub), { recursive: true })
    fs.writeFileSync(path.join(root, "workspace.json"), JSON.stringify({ id, name, createdAt }))
    return { id, root }
  }

  const healthyWs = makeWs("健康历史工作区", 100)
  const symlinkParentWs = makeWs("符号链接字典父目录", 200)
  const fileParentWs = makeWs("普通文件字典父目录", 300)
  const currWs = makeWs("当前健康工作区", 400)

  const prevBinding: DataDictionaryBinding = { workspaceId: healthyWs.id, inputName: "panel.csv", inputSHA256: "1".repeat(64), readSpecHash: "2".repeat(64), columns: ["firm_id"] }
  const jobId = randomUUID(), profDir = path.join(healthyWs.root, "repro", "data-profiles", jobId)
  fs.mkdirSync(profDir, { recursive: true })
  const rawProfile = Buffer.from(JSON.stringify({ schema: "killstata_data_profile", version: 2, inputSHA256: prevBinding.inputSHA256, readSpecHash: prevBinding.readSpecHash, columns: [{ name: "firm_id", logicalType: "text" }] }))
  fs.writeFileSync(path.join(profDir, "profile.json"), rawProfile)
  fs.writeFileSync(
    path.join(healthyWs.root, "codex-home", "harness-data-profiles", createHash("sha256").update(prevBinding.inputName).digest("hex") + ".json"),
    JSON.stringify({ schema: "killstata_data_profile_receipt", version: 1, jobId, binding: { workspaceId: healthyWs.id, inputName: prevBinding.inputName, inputSHA256: prevBinding.inputSHA256, confirmationSHA256: null, calculatorFingerprint: "e".repeat(64), readSpecHash: prevBinding.readSpecHash }, sha256: createHash("sha256").update(rawProfile).digest("hex"), bytes: rawProfile.length }) + "\n",
    { mode: 0o600 },
  )
  updateDictionary({ root: healthyWs.root }, prevBinding, 0, [
    { column: "firm_id", values: { meaning: "企业统一编码", roles: ["entity_key"] } },
  ])

  const evilTarget = path.join(baseDir, "evil_dict")
  fs.mkdirSync(evilTarget, { recursive: true })
  fs.symlinkSync(evilTarget, path.join(symlinkParentWs.root, "data-dictionaries"))
  fs.writeFileSync(path.join(fileParentWs.root, "data-dictionaries"), "not-a-directory")

  const currBinding: DataDictionaryBinding = { workspaceId: currWs.id, inputName: "panel.csv", inputSHA256: "3".repeat(64), readSpecHash: "4".repeat(64), columns: ["firm_id"] }
  const suggestions = suggestDictionaryFromMemory({ root: currWs.root }, currBinding, [{ name: "firm_id", logicalType: "text" }])
  expect(suggestions).toHaveLength(1)
  expect(suggestions[0]?.origin.workspaceId).toBe(healthyWs.id)
})
