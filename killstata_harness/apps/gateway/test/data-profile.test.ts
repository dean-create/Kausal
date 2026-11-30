import { afterEach, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { DataProfile } from "../../../packages/contract/src"

const ROOT = path.resolve(import.meta.dir, "../../.."), temporary: string[] = []
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex")
const query = (text = "") => new URLSearchParams(text)
async function api() {
  expect(existsSync(path.join(ROOT, "apps/gateway/src/data-profile.ts"))).toBe(true)
  return import("../src/data-profile")
}
function fixture() {
  const root = mkdtempSync(path.join(ROOT, ".cache/data-profile-test-")); temporary.push(root)
  const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const directory of Object.values(w)) mkdirSync(directory, { recursive: true })
  const name = "panel.csv", file = path.join(w.inputs, name), text = "x,other\n1,a\n2,b\n"
  writeFileSync(file, text)
  const id = randomUUID(); writeFileSync(path.join(root, "workspace.json"), JSON.stringify({ id }))
  return { w, id, name, file, text }
}
function document(inputSHA256: string, confirmed = false): DataProfile {
  const summary = { total: 0, included: 0, omitted: 0, truncated: 0 }
  const diagnostic = { scope: "full_read" as const, naMarkers: 0, textNumbers: 0, trimmedWhitespace: 0, numericCellsAsText: 0, precisionPreservedAsText: null, unparsed: null, labels: null }
  return { schema: "killstata_data_profile", version: 2, inputSHA256, readSpecHash: "e".repeat(64), effectiveReadSpec: { format: "csv" },
    calculator: { version: "2.0.0", engineVersion: "test", pythonVersion: "test", libraries: { pandas: "test", numpy: "test" }, policy: { maxRows: 20000, sampling: "evenly_spaced_v1" } },
    evidence: { computation: "owned_reader_call", sourceAuthentication: "unverified" }, table: { rows: 2, columns: 2, droppedEmptyRows: 0 },
    scope: { kind: "full", populationRows: 2, observedRows: 2, strategy: "all", positionsSha256: "f".repeat(64) },
    columns: [{ index: 0, name: "x", pandasDtype: "Int64", logicalType: "numeric", observed: 2, missing: 0, nonFinite: 0, uniqueNonMissing: 2, constant: false, leadingZeroRetainedCount: 0,
      readDiagnostics: diagnostic, numeric: { arithmetic: "float64", n: 2, min: 1, q25: 1.25, median: 1.5, q75: 1.75, max: 2, mean: 1.5, std: Math.sqrt(.5) }, topValues: [1, 2].map(value => ({ type: "number" as const, value, truncated: false, count: 1 })) },
      { index: 1, name: "other", pandasDtype: "str", logicalType: "text", observed: 2, missing: 0, nonFinite: 0, uniqueNonMissing: 2, constant: false, leadingZeroRetainedCount: 0,
        readDiagnostics: diagnostic, numeric: null, topValues: ["a", "b"].map(value => ({ type: "text" as const, value, truncated: false, count: 1 })) }],
    keyCandidates: [], timeCoverage: [], suspicions: [], readDiagnostics: { scope: "full_read", confirmedByUser: confirmed, fullReadRows: 2, warnings: [], warningSummary: summary, warningOmissionReason: null } }
}
function result(file: string, output: string, profile = document(hash(readFileSync(file)))) {
  const bytes = Buffer.from(JSON.stringify(profile)); writeFileSync(output, bytes)
  return { exitCode: 0, stdout: JSON.stringify({ schema: "killstata_data_profile_file", version: 1, path: "profile.json", sha256: hash(bytes), bytes: bytes.length }), stderr: "", timedOut: false }
}
async function settle(manager: any, f: ReturnType<typeof fixture>, pending: any, execute: any, extra = "") {
  for (let n = 0; n < 100; n++) {
    const value = await manager.get(f.id, f.w, f.name, query("jobId=" + pending.jobId + extra), execute)
    if (value.status !== "pending") return value
    await Bun.sleep(5)
  }
  throw Error("profile did not settle")
}
afterEach(() => { for (const p of temporary.splice(0)) rmSync(p, { recursive: true, force: true }) })

test("CSV pending绑定源字节，合并在途请求，ready显式未知来源；重开不用旧ready", async () => {
  const { DataProfileManager } = await api(), f = fixture(), manager = new DataProfileManager({ calculatorFingerprint: () => "a".repeat(64) })
  let calls = 0, release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const execute = async (file: string, output: string) => { calls++; await wait; return result(file, output) }
  const [a, b] = await Promise.all([manager.get(f.id, f.w, f.name, query("refresh=1"), execute), manager.get(f.id, f.w, f.name, query("refresh=1"), execute)])
  expect(a.status).toBe("pending"); expect(a.jobId).toBe(b.jobId); expect(calls).toBe(1); expect(manager.hasPending(f.id)).toBe(true)
  expect(a.binding).toEqual({ workspaceId: f.id, inputName: f.name, inputSHA256: hash(f.text), confirmationSHA256: null, calculatorFingerprint: "a".repeat(64), readSpecHash: null })
  release(); const ready = await settle(manager, f, a, execute)
  expect(ready.status).toBe("ready"); expect(ready.binding.readSpecHash).toBe("e".repeat(64)); expect(ready.profile.evidence.sourceAuthentication).toBe("unverified")
  ready.profile.columns[0].name = "mutated"
  const again = await manager.get(f.id, f.w, f.name, query("jobId=" + a.jobId), execute)
  expect(again.status === "ready" && again.profile.columns?.[0]?.name).toBe("x")
  const fresh = await manager.get(f.id, f.w, f.name, query("refresh=1"), execute)
  expect(fresh.jobId).not.toBe(a.jobId); await settle(manager, f, fresh, execute); expect(calls).toBe(2)
  expect(readFileSync(f.file, "utf8")).toBe(f.text); expect(manager.hasPending(f.id)).toBe(false)
})

test("定点列与section按实际字段筛选且保scope，列子集省全局原始warning", async () => {
  const { DataProfileManager } = await api(), f = fixture(), manager = new DataProfileManager()
  const execute = async (file: string, output: string) => {
    const p = document(hash(readFileSync(file))); p.readDiagnostics.warnings = ["other column raw value"]
    p.readDiagnostics.warningSummary = { total: 1, included: 1, omitted: 0, truncated: 0 }
    return result(file, output, p)
  }
  const pending = await manager.get(f.id, f.w, f.name, query("column=x&section=columns"), execute)
  const ready = await settle(manager, f, pending, execute, "&column=x&section=columns")
  expect(ready.profile.columns.map((c: any) => c.name)).toEqual(["x"]); expect(ready.profile.scope.kind).toBe("full")
  expect(ready.profile).not.toHaveProperty("keyCandidates"); expect(ready.profile.readDiagnostics.warnings).toEqual([])
  expect(ready.profile.readDiagnostics.warningSummary.omitted).toBe(1); expect(ready.profile.readDiagnostics.warningOmissionReason).toBe("column_selection")
  await expect(manager.get(f.id, f.w, f.name, query("jobId=" + pending.jobId + "&column=missing"), execute)).rejects.toMatchObject({ status: 400 })
})

test("错误query和非规范文件名在计算与计算器读取之前真拒", async () => {
  const { DataProfileManager } = await api(), f = fixture(); let reads = 0, calls = 0
  const manager = new DataProfileManager({ calculatorFingerprint: () => { reads++; return "a".repeat(64) } })
  const execute = async () => { calls++; throw Error("must not execute") }
  for (const q of ["unknown=1", "refresh=0", "refresh=1&refresh=1", "jobId=bad", "jobId=" + randomUUID() + "&refresh=1", "column=", "column=x&column=x", Array.from({ length: 21 }, (_, i) => "column=x" + i).join("&"), "section=unknown", "section=columns&section=columns"]) {
    await expect(manager.get(f.id, f.w, f.name, query(q), execute)).rejects.toMatchObject({ status: 400 })
  }
  for (const name of ["../panel.csv", "folder\\panel.csv", "/panel.csv", ".hidden.csv", " panel.csv", "x\0.csv", "a".repeat(201)]) {
    await expect(manager.get(f.id, f.w, name, query(), execute)).rejects.toMatchObject({ status: 400 })
  }
  expect(calls).toBe(0); expect(reads).toBe(0)
})

test("输入不存在/目录/符号链接/不支持格式不启动计算", async () => {
  const { DataProfileManager } = await api(), f = fixture(), manager = new DataProfileManager(); let calls = 0
  const execute = async () => { calls++; throw Error("must not execute") }
  mkdirSync(path.join(f.w.inputs, "directory.csv")); symlinkSync(f.file, path.join(f.w.inputs, "link.csv")); writeFileSync(path.join(f.w.inputs, "table.json"), "{}")
  for (const name of ["missing.csv", "directory.csv", "link.csv"]) await expect(manager.get(f.id, f.w, name, query(), execute)).rejects.toMatchObject({ status: 404 })
  await expect(manager.get(f.id, f.w, "table.json", query(), execute)).rejects.toMatchObject({ status: 415 })
  expect(calls).toBe(0)
})

test("未确认Excel及同字节未确认别名不能借旧确认，源变动也不借旧profile", async () => {
  const { DataProfileManager } = await api(), f = fixture(), manager = new DataProfileManager(); let calls = 0
  const file = path.join(f.w.inputs, "book.xlsx"); writeFileSync(file, "synthetic workbook")
  const execute = async (file: string, output: string) => { calls++; return result(file, output, document(hash(readFileSync(file)), true)) }
  await expect(manager.get(f.id, f.w, "book.xlsx", query(), execute)).rejects.toMatchObject({ status: 409, code: "inputs_unconfirmed" })
  const meta = path.join(f.w.inputs, ".ks-meta"); mkdirSync(meta)
  const digest = hash(readFileSync(file)); writeFileSync(path.join(meta, "book.xlsx.profile.json"), JSON.stringify({ sha256: digest, sheets: [{ name: "Data", warnings: [] }], warnings: [] }))
  writeFileSync(path.join(meta, "book.xlsx.read.json"), JSON.stringify({ sha256: digest, sheet: "Data", headerRows: 1 }))
  const pending = await manager.get(f.id, f.w, "book.xlsx", query(), execute)
  const ready = await settle(manager, { ...f, name: "book.xlsx" }, pending, execute)
  expect(ready.status).toBe("ready"); expect(ready.profile.readDiagnostics.confirmedByUser).toBe(true)
  writeFileSync(path.join(f.w.inputs, "alias.xlsx"), readFileSync(file))
  await expect(manager.get(f.id, f.w, "alias.xlsx", query(), execute)).rejects.toMatchObject({ status: 409 })
  writeFileSync(file, "changed workbook")
  await expect(manager.get(f.id, f.w, "book.xlsx", query("refresh=1"), execute)).rejects.toMatchObject({ status: 409 })
  expect(calls).toBe(1)
})

test("源/读法/计算器变化后旧jobId拒绝，迟到完成不能替换新job", async () => {
  const { DataProfileManager } = await api(), f = fixture(); let calculator = "a".repeat(64), calls = 0
  const manager = new DataProfileManager({ calculatorFingerprint: () => calculator }), releases: (() => void)[] = []
  const execute = async (file: string, output: string) => {
    calls++; const profile = document(hash(readFileSync(file)))
    await new Promise<void>(resolve => releases.push(resolve)); return result(file, output, profile)
  }
  const old = await manager.get(f.id, f.w, f.name, query("refresh=1"), execute)
  writeFileSync(f.file, "x,other\n3,c\n4,d\n")
  await expect(manager.get(f.id, f.w, f.name, query("jobId=" + old.jobId), execute)).rejects.toMatchObject({ status: 409, code: "profile_stale" })
  const current = await manager.get(f.id, f.w, f.name, query("refresh=1"), execute)
  releases[0]!(); releases[1]!(); const ready = await settle(manager, f, current, execute)
  expect(ready.status).toBe("ready"); expect(ready.binding.inputSHA256).toBe(hash(readFileSync(f.file))); expect(calls).toBe(2)
  calculator = "b".repeat(64)
  await expect(manager.get(f.id, f.w, f.name, query("jobId=" + current.jobId), execute)).rejects.toMatchObject({ status: 409 })
})

test("同sheet改文本列读法也使旧jobId失效", async () => {
  const { DataProfileManager } = await api(), f = fixture(), manager = new DataProfileManager()
  const meta = path.join(f.w.inputs, ".ks-meta"); mkdirSync(meta)
  const spec = path.join(meta, f.name + ".read.json"); const saved = { sha256: hash(f.text), sheet: null, headerRows: 1, textColumnIndexes: [] as number[] }
  writeFileSync(spec, JSON.stringify(saved))
  const execute = async (file: string, output: string) => result(file, output, document(hash(readFileSync(file)), true))
  const pending = await manager.get(f.id, f.w, f.name, query(), execute); await settle(manager, f, pending, execute)
  writeFileSync(spec, JSON.stringify({ ...saved, textColumnIndexes: [0] }))
  await expect(manager.get(f.id, f.w, f.name, query("jobId=" + pending.jobId), execute)).rejects.toMatchObject({ status: 409 })
})

test("跨workspace、删除和主动失效的旧jobId不返回ready，pending仍阻止workspace删除", async () => {
  const { DataProfileManager } = await api(), f = fixture(), manager = new DataProfileManager(); let release!: () => void
  const execute = async (file: string, output: string) => { const p = document(hash(readFileSync(file))); await new Promise<void>(resolve => { release = resolve }); return result(file, output, p) }
  const pending = await manager.get(f.id, f.w, f.name, query(), execute)
  await expect(manager.get(randomUUID(), f.w, f.name, query("jobId=" + pending.jobId), execute)).rejects.toMatchObject({ status: 409 })
  manager.invalidate(f.id, f.name); expect(manager.hasPending(f.id)).toBe(true)
  release(); for (let i = 0; i < 200 && manager.hasPending(f.id); i++) await Bun.sleep(5)
  await expect(manager.get(f.id, f.w, f.name, query("jobId=" + pending.jobId), execute)).rejects.toMatchObject({ status: 409 })
  expect(manager.hasPending(f.id)).toBe(false)
})

test("超时/非零退出/坏manifest/坏文件/假认证/非有限/超限不能ready且不自动重试", async () => {
  const { DataProfileManager } = await api(), f = fixture()
  for (const mode of ["timeout", "exit", "stdout", "path", "hash", "size", "json", "nonfinite", "authentication", "sample", "symlink", "oversize", "unknown-fields"] as const) {
    const manager = new DataProfileManager(); let calls = 0
    const execute = async (file: string, output: string) => {
      calls++
      if (mode === "timeout") return { exitCode: null, stdout: "", stderr: "private path must not leak", timedOut: true }
      if (mode === "exit") return { exitCode: 1, stdout: "", stderr: "private-cell-secret", timedOut: false }
      const profile: any = document(hash(readFileSync(file)))
      if (mode === "authentication") profile.evidence.sourceAuthentication = "verified"
      if (mode === "sample") { profile.table.rows = 10; profile.readDiagnostics.fullReadRows = 10; profile.calculator.policy.maxRows = 2; profile.scope.populationRows = 10; profile.scope.kind = "sample"; profile.scope.strategy = "evenly_spaced_v1"; profile.keyCandidates = [{ columns: ["x"], origin: "name_candidate", nullKeyRows: 0, duplicateRows: 0, duplicateExcessRows: 0, distinctNonNullKeys: 2, observedUnique: true, fullTableUnique: true, examples: [] }] }
      if (mode === "unknown-fields") profile.unexpectedPrivateField = "private-cell-secret"
      let response = result(file, output, profile)
      if (mode === "stdout") response.stdout = "not-json"
      if (mode === "json" || mode === "nonfinite" || mode === "oversize") {
        const bytes = mode === "json" ? Buffer.from("broken") : mode === "nonfinite" ? Buffer.from(JSON.stringify(profile).replace('"mean":1.5', '"mean":1e999')) : Buffer.alloc(2 * 1024 * 1024 + 1, 32)
        writeFileSync(output, bytes); response.stdout = JSON.stringify({ schema: "killstata_data_profile_file", version: 1, path: "profile.json", sha256: hash(bytes), bytes: bytes.length })
      }
      if (mode === "path" || mode === "hash" || mode === "size") { const v = JSON.parse(response.stdout); v[mode === "path" ? "path" : mode === "hash" ? "sha256" : "bytes"] = mode === "path" ? "../../inputs/panel.csv" : mode === "hash" ? "0".repeat(64) : 1; response.stdout = JSON.stringify(v) }
      if (mode === "symlink") { rmSync(output); symlinkSync(f.file, output) }
      return response
    }
    const pending = await manager.get(f.id, f.w, f.name, query(), execute), failed = await settle(manager, f, pending, execute)
    expect(failed.status).toBe("failed"); expect(calls).toBe(1); expect(JSON.stringify(failed)).not.toContain("private-cell-secret")
    expect((await manager.get(f.id, f.w, f.name, query("jobId=" + pending.jobId), execute)).status).toBe("failed"); expect(calls).toBe(1)
  }
})

test("新job已失败或源已删，旧exec未返回时仍pending；旧jobId只返回stale", async () => {
  const { DataProfileManager } = await api(), f = fixture(), manager = new DataProfileManager(); let release!: () => void, calls = 0
  const execute = async (file: string, output: string) => {
    const p = document(hash(readFileSync(file))); calls++
    if (calls === 1) { await new Promise<void>(resolve => { release = resolve }); return result(file, output, p) }
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false }
  }
  const old = await manager.get(f.id, f.w, f.name, query(), execute)
  writeFileSync(f.file, "x,other\n3,c\n4,d\n")
  const next = await manager.get(f.id, f.w, f.name, query("refresh=1"), execute)
  expect((await settle(manager, f, next, execute)).status).toBe("failed")
  expect(manager.hasPending(f.id)).toBe(true)
  manager.invalidate(f.id, f.name); rmSync(f.file)
  await expect(manager.get(f.id, f.w, f.name, query("jobId=" + old.jobId), execute)).rejects.toMatchObject({ status: 409, code: "profile_stale" })
  release(); for (let i = 0; i < 200 && manager.hasPending(f.id); i++) await Bun.sleep(5)
  expect(manager.hasPending(f.id)).toBe(false)
})

test("repro符号链接不会把派生目录写进inputs", async () => {
  const { DataProfileManager } = await api(), f = fixture(), manager = new DataProfileManager(); let calls = 0
  rmSync(f.w.repro, { recursive: true }); symlinkSync(f.w.inputs, f.w.repro, "dir")
  await expect(manager.get(f.id, f.w, f.name, query(), async () => { calls++; throw Error("must not run") })).rejects.toMatchObject({ code: "profile_invalid" })
  expect(calls).toBe(0); expect(existsSync(path.join(f.w.inputs, "data-profiles"))).toBe(false)
})

for (const field of ["readSpecHash", "positionsSha256"] as const) test(`坏产物${field}数组不因RegExp转字符串而ready`, async () => {
  const { DataProfileManager } = await api(), f = fixture(), manager = new DataProfileManager()
  const execute = async (file: string, output: string) => {
    const profile: any = document(hash(readFileSync(file)))
    if (field === "readSpecHash") profile.readSpecHash = [profile.readSpecHash]
    else profile.scope.positionsSha256 = [profile.scope.positionsSha256]
    return result(file, output, profile)
  }
  const pending = await manager.get(f.id, f.w, f.name, query(), execute)
  const failed = await settle(manager, f, pending, execute)
  expect(failed.status).toBe("failed"); expect(failed.code).toBe("profile_invalid")
  expect(failed.binding.readSpecHash).toBeNull()
})


test("v2大整数观测与极值无损，裸unsafe值/畸形标签/旧schema实际拒绝", async () => {
  const { DataProfileManager } = await api(), f = fixture(), exact: any = document(hash(f.text))
  exact.version = 2; exact.calculator.version = "2.0.0"
  for (const c of exact.columns) { c.readDiagnostics.precisionPreservedAsText = null; if (c.numeric) c.numeric.arithmetic = "float64" }
  Object.assign(exact.columns[0].numeric, { min: "9007199254740992", max: "9007199254740993", q25: 9007199254740992, median: 9007199254740992, q75: 9007199254740992, mean: 9007199254740992 })
  exact.columns[0].topValues = ["9007199254740992", "9007199254740993"].map(value => ({ type: "integer", value, truncated: false, count: 1 }))
  const mutations = [null, (p: any) => p.version = 1, (p: any) => p.columns[0].numeric.min = 9007199254740992,
    (p: any) => delete p.columns[0].numeric.arithmetic,
    (p: any) => p.columns[0].topValues[0] = { type: "number", value: 9007199254740992, truncated: false, count: 1 },
    ...["+9007199254740992", "09007199254740992", "-0", "9e15", "9223372036854775808", "1"].map(value => (p: any) => p.columns[0].topValues[0].value = value),
    (p: any) => p.columns[0].topValues[0].truncated = true,
    (p: any) => p.columns[1].readDiagnostics.precisionPreservedAsText = { count: 1, reasons: ["made_up"] },
  ]
  for (const mutate of mutations) {
    const p = structuredClone(exact); mutate?.(p)
    const manager = new DataProfileManager(), execute = async (file: string, output: string) => result(file, output, p)
    const pending = await manager.get(f.id, f.w, f.name, query(), execute), value = await settle(manager, f, pending, execute)
    expect(value.status).toBe(mutate ? "failed" : "ready")
    if (!mutate) expect(value.profile.columns[0].topValues.map((v: any) => v.value)).toEqual(["9007199254740992", "9007199254740993"])
  }
})

test("6维确定性suspicions新规则码通过校验，伪造未知规则码被拒绝", async () => {
  const { DataProfileManager } = await api(), f = fixture()
  const codes = ["mixed_reporting_dates", "possible_mixed_scale", "numeric_sentinel_codes", "extreme_outliers", "panel_time_gap", "constant_or_near_constant", "entity_id_drift"] as const
  const valid = document(hash(f.text))
  valid.suspicions = codes.map(code => ({ code, column: "x", evidence: "test", observed: { ok: true }, ruleVersion: "test-v1" }))
  const manager = new DataProfileManager(), ready = await settle(manager, f, await manager.get(f.id, f.w, f.name, query("refresh=1"), async (file, out) => result(file, out, valid)), async (file, out) => result(file, out, valid))
  expect(ready.status).toBe("ready")
  expect(ready.profile.suspicions.map((s: any) => s.code)).toEqual([...codes])

  const invalid = document(hash(f.text)) as any
  invalid.suspicions = [{ code: "forged_suspicion", column: "x", evidence: "test", observed: {}, ruleVersion: "v1" }]
  const m2 = new DataProfileManager(), failed = await settle(m2, f, await m2.get(f.id, f.w, f.name, query("refresh=1"), async (file, out) => result(file, out, invalid)), async (file, out) => result(file, out, invalid))
  expect(failed.status).toBe("failed")
  expect(failed.code).toBe("profile_invalid")
})

test("Tier 5 硬化：UTF-16 码元截断边界（80 个 emoji 通过，81 个 emoji 拒绝）", async () => {
  const { DataProfileManager } = await api(), f = fixture()
  const okProfile = document(hash(f.text))
  okProfile.columns[1]!.topValues = [{ type: "text", value: "😀".repeat(80), truncated: true, count: 2 }]
  okProfile.columns[1]!.uniqueNonMissing = 1
  okProfile.columns[1]!.constant = true
  const m1 = new DataProfileManager()
  const ready = await settle(m1, f, await m1.get(f.id, f.w, f.name, query("refresh=1"), async (file, out) => result(file, out, okProfile)), async (file, out) => result(file, out, okProfile))
  expect(ready.status).toBe("ready")

  const tooLongProfile = document(hash(f.text))
  tooLongProfile.columns[1]!.topValues = [{ type: "text", value: "😀".repeat(81), truncated: true, count: 2 }]
  tooLongProfile.columns[1]!.uniqueNonMissing = 1
  tooLongProfile.columns[1]!.constant = true
  const m2 = new DataProfileManager()
  const failed = await settle(m2, f, await m2.get(f.id, f.w, f.name, query("refresh=1"), async (file, out) => result(file, out, tooLongProfile)), async (file, out) => result(file, out, tooLongProfile))
  expect(failed.status).toBe("failed")
  expect(failed.code).toBe("profile_invalid")
})

test("Tier 5 r18：float64 >= 2**63 (1e20) 作为数值通过校验，而 int64 边界外字符串与非安全整数仍被拒绝", async () => {
  const { DataProfileManager } = await api(), f = fixture()
  const floatLarge: any = document(hash(f.text))
  Object.assign(floatLarge.columns[0].numeric, { min: 2.5, q25: 2.5e19, median: 5e19, q75: 7.5e19, max: 1e20, mean: 5e19, std: 7.0710678118654755e19 })
  floatLarge.columns[0].topValues = [
    { type: "number", value: 2.5, truncated: false, count: 1 },
    { type: "number", value: 1e20, truncated: false, count: 1 },
  ]
  const m1 = new DataProfileManager()
  const ready = await settle(m1, f, await m1.get(f.id, f.w, f.name, query("refresh=1"), async (file, out) => result(file, out, floatLarge)), async (file, out) => result(file, out, floatLarge))
  expect(ready.status).toBe("ready")
  expect(ready.profile.columns[0].numeric.max).toBe(1e20)

  const bad21Digits: any = document(hash(f.text))
  bad21Digits.columns[0].numeric.max = "100000000000000000000"
  const m2 = new DataProfileManager()
  const failed = await settle(m2, f, await m2.get(f.id, f.w, f.name, query("refresh=1"), async (file, out) => result(file, out, bad21Digits)), async (file, out) => result(file, out, bad21Digits))
  expect(failed.status).toBe("failed")
  expect(failed.code).toBe("profile_invalid")
})
