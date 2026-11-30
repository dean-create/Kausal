import { afterEach, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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
  const area = mkdtempSync(path.join(ROOT, ".cache/data-profile-read-test-")); temporary.push(area)
  const id = randomUUID(), root = path.join(area, id)
  const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const directory of Object.values(w)) mkdirSync(directory, { recursive: true })
  const name = "panel.csv", file = path.join(w.inputs, name), text = "x,other\n1,a\n2,b\n"
  writeFileSync(file, text)
  writeFileSync(path.join(root, "workspace.json"), JSON.stringify({ id }))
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

const calculator = () => "a".repeat(64)
function inventory(root: string): Record<string, string> {
  const result: Record<string, string> = {}
  function visit(directory: string) { for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) visit(file)
    else result[path.relative(root, file)] = hash(readFileSync(file))
  } }
  visit(root); return result
}
async function computed() {
  const profileAPI: any = await api(), f = fixture(), manager = new profileAPI.DataProfileManager({ calculatorFingerprint: calculator })
  let calls = 0
  const execute = async (file: string, output: string) => { calls++; return result(file, output) }
  const pending = await manager.get(f.id, f.w, f.name, query(), execute), ready = await settle(manager, f, pending, execute)
  expect(ready.status).toBe("ready"); expect(calls).toBe(1)
  return { profileAPI, f, ready, calls: () => calls }
}

test("纯读无私有回执保持unknown；坏name拒绝，不创建任务或目录", async () => {
  const profileAPI: any = await api(), f = fixture(), before = inventory(f.w.root)
  expect(await profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })).toBeNull()
  const old = path.join(f.w.repro, "data-profiles", randomUUID()); mkdirSync(old, { recursive: true }); writeFileSync(path.join(old, "profile.json"), JSON.stringify(document(hash(f.text))))
  expect(await profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })).toBeNull()
  rmSync(path.join(f.w.repro, "data-profiles"), { recursive: true })
  for (const name of ["../panel.csv", ".hidden.csv", "x\\a.csv", "panel.csv "]) await expect(profileAPI.readExistingDataProfile(f.id, f.w, name, { calculatorFingerprint: calculator })).rejects.toMatchObject({ status: 400 })
  expect(inventory(f.w.root)).toEqual(before)
})

test("compute成功后私有原bytes回执可跨manager重启纯读，字典复用实际revision", async () => {
  const { profileAPI, f, ready, calls } = await computed(), before = inventory(f.w.root)
  const originalGet = profileAPI.DataProfileManager.prototype.get
  profileAPI.DataProfileManager.prototype.get = () => { throw Error("READONLY_MUST_NOT_GET_OR_COMPUTE") }
  try {
    const saved = await profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })
    expect(saved.response).toEqual(ready); expect(saved.response.profile.evidence.sourceAuthentication).toBe("unverified")
    expect(saved.files).toHaveLength(2)
    for (const file of saved.files) { expect(hash(readFileSync(file.file))).toBe(file.sha256); expect(readFileSync(file.file).length).toBe(file.bytes) }
    expect(lstatSync(saved.files[0].file).mode & 0o777).toBe(0o600)
    await saved.assertCurrent(); expect(inventory(f.w.root)).toEqual(before); expect(calls()).toBe(1)
    const service: any = await import("../src/dictionary-service"), dictionary = await import("../src/data-dictionary")
    const current = await service.readExistingDictionary(f.id, f.w, f.name, { calculatorFingerprint: calculator })
    expect(current.dictionary.revision).toBe(0); expect(current.dictionary.source).toBe("unconfirmed")
    const updated = dictionary.updateDictionary(f.w, current.dictionary.binding, 0, [{ column: "x", values: { meaning: "用户原文：  单位\n保持" } }])
    const confirmed = await service.readExistingDictionary(f.id, f.w, f.name, { calculatorFingerprint: calculator })
    expect(confirmed.dictionary).toEqual(updated); expect(confirmed.dictionary.revision).toBe(1)
    await confirmed.assertCurrent(); await expect(current.assertCurrent()).rejects.toMatchObject({ code: "dictionary_conflict" })
    expect(calls()).toBe(1)
  } finally { profileAPI.DataProfileManager.prototype.get = originalGet }
})

test("可写repro原画像被改不能借私有receipt获得ready，且旧记录不回填", async () => {
  const { profileAPI, f } = await computed(), saved = await profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })
  const raw = saved.files[1].file, forged = JSON.parse(readFileSync(raw, "utf8")); forged.table.rows = 999
  writeFileSync(raw, JSON.stringify(forged))
  await expect(profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })).rejects.toMatchObject({ code: "profile_invalid" })
  await expect(saved.assertCurrent()).rejects.toMatchObject({ code: "profile_invalid" })
})

test("输入、读法或计算器版本变化拒绝原ready，不自动重算", async () => {
  const { profileAPI, f, calls } = await computed()
  await expect(profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: () => "b".repeat(64) })).rejects.toMatchObject({ code: "profile_stale" })
  const meta = path.join(f.w.inputs, ".ks-meta"); mkdirSync(meta)
  writeFileSync(path.join(meta, f.name + ".read.json"), JSON.stringify({ sha256: hash(readFileSync(f.file)), headerRows: 1 }))
  await expect(profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })).rejects.toMatchObject({ code: "profile_stale" })
  writeFileSync(f.file, "x,other\n8,z\n")
  await expect(profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })).rejects.toMatchObject({ code: "profile_stale" })
  expect(calls()).toBe(1)
})

test("坏私有receipt、额外路径字段、错scope和祖先链接均拒绝，不回退可写profile", async () => {
  const { profileAPI, f } = await computed(), saved = await profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })
  const receipt = saved.files[0].file, original = readFileSync(receipt)
  const value = JSON.parse(original.toString()); value.path = "../../foreign/profile.json"
  writeFileSync(receipt, JSON.stringify(value) + "\n")
  await expect(profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })).rejects.toMatchObject({ code: "profile_invalid" })
  rmSync(receipt); symlinkSync(path.join(f.w.root, "missing.json"), receipt)
  await expect(profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })).rejects.toMatchObject({ code: "profile_invalid" })
  rmSync(receipt); writeFileSync(receipt, original, { mode: 0o600 })
  await expect(profileAPI.readExistingDataProfile(randomUUID(), f.w, f.name, { calculatorFingerprint: calculator })).rejects.toMatchObject({ code: "profile_invalid" })
  const folder = path.dirname(saved.files[1].file), originalProfile = readFileSync(saved.files[1].file)
  rmSync(folder, { recursive: true }); const foreign = path.join(f.w.root, "foreign"); mkdirSync(foreign); writeFileSync(path.join(foreign, "profile.json"), originalProfile); symlinkSync(foreign, folder)
  await expect(profileAPI.readExistingDataProfile(f.id, f.w, f.name, { calculatorFingerprint: calculator })).rejects.toMatchObject({ code: "profile_invalid" })
})


test("纯读与assertCurrent在真实fileHash await期间计算器变化时都拒绝", async () => {
  const { profileAPI, f, calls } = await computed()
  let fingerprint = calculator()
  const options = { calculatorFingerprint: () => fingerprint }
  const saved = await profileAPI.readExistingDataProfile(f.id, f.w, f.name, options), before = inventory(f.w.root)
  const reading = profileAPI.readExistingDataProfile(f.id, f.w, f.name, options)
  fingerprint = "b".repeat(64)
  await expect(reading).rejects.toMatchObject({ code: "profile_stale" })
  fingerprint = calculator()
  const asserting = saved.assertCurrent()
  fingerprint = "b".repeat(64)
  await expect(asserting).rejects.toMatchObject({ code: "profile_stale" })
  expect(calls()).toBe(1); expect(inventory(f.w.root)).toEqual(before)
})
