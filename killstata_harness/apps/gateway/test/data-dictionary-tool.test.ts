import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import type { DictionaryToolRequest } from "../src/data-dictionary-tool"
import type { DataDictionarySnapshot } from "../../../packages/contract/src/data-dictionary"
async function api() { expect(existsSync(path.resolve(import.meta.dir, "../src/data-dictionary-tool.ts")), "dictionary tool module is missing").toBe(true); return import("../src/data-dictionary-tool") }
function snapshot(n = 25): DataDictionarySnapshot {
  const names = Array.from({ length: n }, (_, i) => `col_${i}`)
  return { schema: "killstata_data_dictionary", version: 1, binding: { workspaceId: "00000000-0000-4000-8000-000000000000", inputName: "panel.csv", inputSHA256: "a".repeat(64), readSpecHash: "b".repeat(64), columns: names }, revision: 3, source: "user", digest: "c".repeat(64),
    columns: names.map(name => ({ name, meaning: "说明".repeat(100), unit: null, observationUnit: null, timeBasis: null, roles: [] })), relations: [] }
}
const propose = (): Extract<DictionaryToolRequest, { action: "propose" }> => ({ action: "propose", inputName: "panel.csv", expectedInputSHA256: "a".repeat(64), expectedReadSpecHash: "b".repeat(64), baseRevision: 3, expectedDictionaryDigest: "c".repeat(64), changes: [{ column: " ID ", values: { meaning: null, roles: ["entity_key"] } }] })
test("静态工具只声明数据read/propose；parser保精确名字并拒错actor/source/字段/限额", async () => {
  const m = await api(); expect(m.dictionaryToolSpec.name).toBe("research_dictionary")
  expect(m.parseDictionaryToolRequest({ action: "read", inputName: "panel.csv", columns: [" ID "] })).toEqual({ action: "read", inputName: "panel.csv", columns: [" ID "] })
  expect(m.parseDictionaryToolRequest(propose())).toEqual(propose())
  for (const raw of [{ action: "read", inputName: "panel.csv", source: "user" }, { action: "read", inputName: "panel.csv", workspaceId: "x" }, { action: "read", inputName: "panel.csv", columns: Array.from({ length: 21 }, (_, i) => String(i)) }, { ...propose(), baseRevision: -1 }, { ...propose(), expectedDictionaryDigest: "bad" }, { ...propose(), changes: [{ column: "x", values: { source: "user" } }] }]) expect(() => m.parseDictionaryToolRequest(raw)).toThrow()
})
test("compact关系只传版本预期与列映射，未知保持未知", async () => {
  const m = await api(), raw: Extract<DictionaryToolRequest, { action: "propose" }> = { ...propose(), relations: [{ otherInputName: "other.csv", expectedInputSHA256: "d".repeat(64), expectedReadSpecHash: "e".repeat(64), columns: [" ID "], otherColumns: ["id"], meaning: "unknown", note: null }] }
  expect(m.parseDictionaryToolRequest(raw)).toEqual(raw)
  expect(() => m.parseDictionaryToolRequest({ ...raw, relations: [{ ...raw.relations![0], otherColumns: ["a", "b"] }] })).toThrow()
})
test("默认前10与定点读保版本/未知，文字实际截断且不改原snapshot", async () => {
  const m = await api(), s = snapshot(), original = JSON.stringify(s), r = m.projectDictionaryForModel(s)
  expect(r.columns.length).toBe(10); expect(r.coverage.columns).toMatchObject({ total: 25, requested: 10, included: 10, omitted: 15 })
  expect(r.columns[0]!.meaning!.length).toBe(160); expect(r.truncatedFields.length).toBe(10); expect(r.dictionaryDigest).toBe(s.digest); expect(r.source).toBe("user")
  const one = m.projectDictionaryForModel(s, ["col_20"]); expect(one.columns.map(c => c.name)).toEqual(["col_20"]); expect(one.columns[0]!.roles).toEqual([])
  expect(() => m.projectDictionaryForModel(s, ["COL_20"])).toThrow(); expect(JSON.stringify(s)).toBe(original)
})
test("合法长身份保持完整，关系仅历史ref且不泄漏他表完整列名", async () => {
  const m = await api(), s = snapshot(1), long = "列".repeat(200); s.binding.inputName = "f".repeat(180) + ".csv"; s.binding.columns = [long]; s.columns[0]!.name = long
  s.relations = [{ other: { ...s.binding, inputName: "other.csv", columns: ["id", "UNRELATED_COLUMN_MUST_NOT_LEAK"] }, columns: [long], otherColumns: ["id"], meaning: "unknown", note: "注".repeat(200) }]
  const r = m.projectDictionaryForModel(s, [long]); expect(r.columns[0]!.name).toBe(long); expect(r.inputName).toBe(s.binding.inputName)
  expect(r.relations[0]!.currentness).toBe("historical_reference"); expect(JSON.stringify(r)).not.toContain("UNRELATED_COLUMN_MUST_NOT_LEAK"); expect(r.relations[0]!.meaning).toBe("unknown")
})
test("总JSON<=32KiB真实省略超预算行并报告，单合法长列仍可读", async () => {
  const m = await api(), s = snapshot(20)
  s.columns.forEach((c, i) => { c.name = String(i).padStart(4, "0") + "x".repeat(1020); c.meaning = "语".repeat(300); c.unit = "单".repeat(300); c.observationUnit = "位".repeat(300); c.timeBasis = "年".repeat(300) }); s.binding.columns = s.columns.map(c => c.name)
  const r = m.projectDictionaryForModel(s, s.binding.columns)
  expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(32768); expect(r.coverage.columns.included).toBeLessThan(20); expect(r.coverage.columns.requestedOmitted).toBeGreaterThan(0)
  expect(m.projectDictionaryForModel(s, [s.columns[19]!.name]).columns[0]!.name).toBe(s.columns[19]!.name)
})

test("projectDictionaryForModel 附加已选列的一致性问题和source=suggested记忆建议，并守住32KiB预算", async () => {
  const m = await api(), s = snapshot(2)
  s.columns[0]!.roles = ["outcome"]; s.columns[1]!.roles = ["control"]
  const diag = { scope: "full_read" as const, naMarkers: 0, textNumbers: 0, trimmedWhitespace: 0, numericCellsAsText: 0, precisionPreservedAsText: null, unparsed: null, labels: null }
  const profile: any = {
    schema: "killstata_data_profile", version: 2, inputSHA256: s.binding.inputSHA256, readSpecHash: s.binding.readSpecHash,
    effectiveReadSpec: {}, calculator: { version: "2.0.0", engineVersion: "t", pythonVersion: "t", libraries: {}, policy: { maxRows: 20000 } },
    evidence: { computation: "owned_reader_call", sourceAuthentication: "unverified" },
    table: { rows: 10, columns: 2, droppedEmptyRows: 0 },
    scope: { kind: "full", populationRows: 10, observedRows: 10, strategy: "all", positionsSha256: "f".repeat(64) },
    columns: [
      { index: 0, name: "col_0", pandasDtype: "Float64", logicalType: "numeric", observed: 10, missing: 0, nonFinite: 0, uniqueNonMissing: 1, constant: true, leadingZeroRetainedCount: 0, readDiagnostics: diag, numeric: null, topValues: [] },
      { index: 1, name: "col_1", pandasDtype: "string", logicalType: "text", observed: 10, missing: 0, nonFinite: 0, uniqueNonMissing: 5, constant: false, leadingZeroRetainedCount: 0, readDiagnostics: diag, numeric: null, topValues: [] },
    ],
    keyCandidates: [], timeCoverage: [], suspicions: [],
    readDiagnostics: { scope: "full_read", confirmedByUser: false, fullReadRows: 10, warnings: [], warningSummary: { total: 0, included: 0, omitted: 0, truncated: 0 }, warningOmissionReason: null },
  }
  const suggestions = [
    { source: "suggested" as const, column: "col_0", logicalType: "numeric" as const, values: { unit: "万元" }, origin: { workspaceId: "00000000-0000-4000-8000-000000000001", workspaceName: "old", inputName: "old.csv", revision: 1, digest: "d".repeat(64) } },
    { source: "suggested" as const, column: "col_1", logicalType: "text" as const, values: { meaning: "分组" }, origin: { workspaceId: "00000000-0000-4000-8000-000000000001", workspaceName: "old", inputName: "old.csv", revision: 1, digest: "d".repeat(64) } },
  ]
  const projected = m.projectDictionaryForModel(s, ["col_0"], { profile, suggestions })
  expect(projected.consistencyIssues?.map(i => `${i.column}:${i.code}`)).toEqual(["col_0:role_constant_column"])
  expect(projected.suggestions?.map(v => `${v.column}:${v.source}`)).toEqual(["col_0:suggested"])
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(32768)
})
