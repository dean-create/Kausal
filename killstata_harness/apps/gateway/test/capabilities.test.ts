import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { CapabilityCheck, CapabilityName } from "../../../packages/contract/src"
import { CapabilityStore } from "../src/capabilities"

const fixture = () => {
  const root = path.resolve(import.meta.dir, "../../..", ".cache"); mkdirSync(root, { recursive: true })
  return mkdtempSync(path.join(root, "capability-store-test-"))
}
const A = "a".repeat(64), B = "b".repeat(64)
const names: CapabilityName[] = ["text_reply", "tool_readback", "tool_chain", "turn_cancel"]
const file = (root: string, binding = A) => path.join(root, "capabilities", `${binding}.json`)
const unchecked: CapabilityCheck = { status: "unknown", reasonCode: "not_checked", checkedAt: null, evidence: { modelRequests: 0, toolReceipts: 0 } }
const passed = (name: CapabilityName): CapabilityCheck => ({ status: "verified", reasonCode: "probe_passed", checkedAt: 1000, evidence: { modelRequests: name === "tool_readback" || name === "tool_chain" ? 2 : 1, toolReceipts: name === "tool_chain" ? 2 : name === "text_reply" ? 0 : 1 } })
function started() {
  const root = fixture(); let now = 1000
  const store = new CapabilityStore(root, () => now)
  expect(store.begin(A, "run1", 0)).toBe(true)
  return { root, store, advance: (n: number) => now = n }
}
function corrupt(change: (value: any) => unknown) {
  const { root } = started(), f = file(root), value = change(JSON.parse(readFileSync(f, "utf8")))
  const bytes = typeof value === "string" ? value : JSON.stringify(value)
  writeFileSync(f, bytes)
  const store = new CapabilityStore(root)
  expect(store.read(A).availability).toBe("unavailable")
  expect(store.begin(A, "next", 0)).toBe(false)
  expect(store.record(A, "run1", "text_reply", passed("text_reply"))).toBe(false)
  expect(readFileSync(f, "utf8")).toBe(bytes)
}

describe("能力档案：读取与当前run", () => {
  test("缺档返回完整unknown/0且不创建目录，缺失dataRoot也不写", () => {
    const root = path.join(fixture(), "missing"), store = new CapabilityStore(root)
    expect(store.read(A)).toEqual({ schema: "killstata_capability_snapshot", version: 1, bindingId: A, revision: 0, runId: null, updatedAt: null, availability: "available", checks: Object.fromEntries(names.map(n => [n, unchecked])) as Record<CapabilityName, CapabilityCheck> })
    expect(existsSync(root)).toBe(false)
  })
  test("begin使用0700目录/0600原子文件，四项pending，重启不改revision或bytes", () => {
    const { root, store } = started(), value = store.read(A), bytes = readFileSync(file(root), "utf8")
    expect(value).toMatchObject({ revision: 1, runId: "run1", updatedAt: 1000, availability: "available" })
    for (const n of names) expect(value.checks[n]).toEqual({ ...unchecked, reasonCode: "pending" })
    expect(lstatSync(path.join(root, "capabilities")).mode & 0o777).toBe(0o700)
    expect(lstatSync(file(root)).mode & 0o777).toBe(0o600)
    expect(new CapabilityStore(root).read(A)).toEqual(value)
    expect(readFileSync(file(root), "utf8")).toBe(bytes)
    expect(readdirSync(path.join(root, "capabilities"))).toEqual([`${A}.json`])
  })
  test("四项达到各自最低证据才可verified，明确unsupported独立保存", () => {
    const { root, store } = started()
    for (const n of names) expect(store.record(A, "run1", n, passed(n))).toBe(true)
    expect(store.read(A).revision).toBe(5)
    for (const n of names) expect(store.read(A).checks[n]).toEqual(passed(n))
    const value: CapabilityCheck = { status: "unsupported", reasonCode: "provider_feature_unsupported", checkedAt: 1100, evidence: { modelRequests: 1, toolReceipts: 0 } }
    expect(store.record(A, "run1", "tool_chain", value)).toBe(true)
    expect(new CapabilityStore(root).read(A).checks.tool_chain).toEqual(value)
  })
  test("同run begin和完全重复record幂等，不重置checks或写新bytes/revision", () => {
    const { root, store, advance } = started(); store.record(A, "run1", "text_reply", passed("text_reply"))
    const before = readFileSync(file(root), "utf8"), value = store.read(A); advance(9000)
    expect(store.begin(A, "run1", 0)).toBe(true)
    expect(store.record(A, "run1", "text_reply", passed("text_reply"))).toBe(true)
    expect(store.read(A)).toEqual(value); expect(readFileSync(file(root), "utf8")).toBe(before)
  })
  test("newrun按revision CAS重置为pending；迟到record和旧revision在重启后拒绝，bytes不变", () => {
    const { root, store, advance } = started(); store.record(A, "run1", "text_reply", passed("text_reply")); advance(900)
    expect(store.begin(A, "run2", 2)).toBe(true)
    expect(store.read(A)).toMatchObject({ revision: 3, runId: "run2", updatedAt: 1000 })
    expect(store.read(A).checks.text_reply).toEqual({ ...unchecked, reasonCode: "pending" })
    const reopened = new CapabilityStore(root), before = readFileSync(file(root), "utf8")
    expect(reopened.record(A, "run1", "text_reply", passed("text_reply"))).toBe(false)
    expect(reopened.begin(A, "run1", 0)).toBe(false)
    expect(readFileSync(file(root), "utf8")).toBe(before)
  })
  test("绑定隔离，错run不能盖另一个binding，返回值无共享引用", () => {
    const { root, store } = started(); expect(store.begin(B, "run2", 0)).toBe(true)
    const before = readFileSync(file(root, B), "utf8")
    expect(store.record(B, "run1", "text_reply", passed("text_reply"))).toBe(false)
    expect(readFileSync(file(root, B), "utf8")).toBe(before)
    expect(store.record(A, "run1", "text_reply", passed("text_reply"))).toBe(true)
    const copy = store.read(A); copy.checks.text_reply.evidence.modelRequests = 900
    expect(store.read(A).checks.text_reply.evidence.modelRequests).toBe(1)
    expect(store.read(B).checks.text_reply.status).toBe("unknown")
  })
  test("record不能凭finish造档案或新目录", () => {
    const root = fixture(), store = new CapabilityStore(root)
    expect(store.record(A, "run1", "text_reply", passed("text_reply"))).toBe(false)
    expect(existsSync(path.join(root, "capabilities"))).toBe(false)
  })
})

describe("能力档案：输入确实拒绝", () => {
  test("未知status/reason、自由字段、坏时间/计数与overflow均拒绝且不写", () => {
    const { root, store } = started(), before = readFileSync(file(root), "utf8"), p = passed("text_reply")
    const invalid: unknown[] = [null, [], "verified", { ...p, status: "success" }, { ...p, reasonCode: "raw error" }, { ...p, rawError: "secret" }, { ...p, evidence: { ...p.evidence, url: "https://example.invalid" } }, { ...p, checkedAt: null }, { ...p, checkedAt: "1000" }, { ...p, checkedAt: -1 }, { ...p, checkedAt: Infinity }]
    for (const n of [-1, 0.5, "1", true, null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      invalid.push({ ...p, evidence: { modelRequests: n, toolReceipts: 0 } }, { ...p, evidence: { modelRequests: 1, toolReceipts: n } })
    }
    for (const value of invalid) expect(store.record(A, "run1", "text_reply", value as CapabilityCheck)).toBe(false)
    expect(store.record(A, "run1", "images" as CapabilityName, p)).toBe(false)
    expect(readFileSync(file(root), "utf8")).toBe(before)
  })
  test("verified逐项最低证据真拒；unknown/unsupported不能冒充probe_passed", () => {
    const { root, store } = started(), before = readFileSync(file(root), "utf8")
    for (const n of names) {
      const p = passed(n)
      expect(store.record(A, "run1", n, { ...p, evidence: { ...p.evidence, modelRequests: p.evidence.modelRequests - 1 } })).toBe(false)
      if (p.evidence.toolReceipts) expect(store.record(A, "run1", n, { ...p, evidence: { ...p.evidence, toolReceipts: p.evidence.toolReceipts - 1 } })).toBe(false)
      for (const reasonCode of ["pending", "probe_failed", "provider_feature_unsupported"] as const) expect(store.record(A, "run1", n, { ...p, reasonCode })).toBe(false)
      for (const status of ["unknown", "unsupported"] as const) expect(store.record(A, "run1", n, { ...p, status })).toBe(false)
      expect(store.record(A, "run1", n, { ...p, status: "unsupported", reasonCode: "provider_error" })).toBe(false)
    }
    expect(readFileSync(file(root), "utf8")).toBe(before)
  })
  test("unknown只收有限reason；pending/not_checked不能藏已完成证据", () => {
    const { store } = started()
    for (const reasonCode of ["probe_failed", "cancelled", "binding_changed", "provider_error", "permission_denied", "usage_unknown"] as const) expect(store.record(A, "run1", "text_reply", { status: "unknown", reasonCode, checkedAt: 1000, evidence: { modelRequests: 1, toolReceipts: 0 } })).toBe(true)
    for (const reasonCode of ["pending", "not_checked"] as const) expect(store.record(A, "run1", "text_reply", { status: "unknown", reasonCode, checkedAt: 1000, evidence: { modelRequests: 1, toolReceipts: 0 } })).toBe(false)
  })
  test("reason必须真字符串，数组/可转字符串对象不能借枚举名入档", () => {
    const { root, store } = started(), bytes = readFileSync(file(root), "utf8")
    for (const reasonCode of [["provider_error"], { toString: () => "probe_failed" }, { broken: true }, null, 1, true]) expect(store.record(A, "run1", "text_reply", { status: "unknown", reasonCode, checkedAt: 1000, evidence: { modelRequests: 1, toolReceipts: 0 } } as CapabilityCheck)).toBe(false)
    expect(readFileSync(file(root), "utf8")).toBe(bytes)
    corrupt(x => ({ ...x, checks: { ...x.checks, text_reply: { status: "unknown", reasonCode: ["provider_error"], checkedAt: 1000, evidence: { modelRequests: 1, toolReceipts: 0 } } } }))
  })
  test("非法身份拒绝路径、控制符、对象与过长输入，不创建目录", () => {
    const root = fixture(), store = new CapabilityStore(root)
    for (const id of ["bindingA", "A".repeat(64), "", "..", "a/b", "a\\b", "https://host", "x\n", "x".repeat(81), null, 17, {}]) {
      expect(store.begin(id as string, "run1", 0)).toBe(false)
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) expect(store.begin(A, id as string, 0)).toBe(false)
      expect(store.record(id as string, "run1", "text_reply", passed("text_reply"))).toBe(false)
      expect(() => store.read(id as string)).toThrow()
    }
    expect(existsSync(path.join(root, "capabilities"))).toBe(false)
  })
  test("newrun需要当前revision，缺档必须0；坏revision不写", () => {
    const root = fixture(), store = new CapabilityStore(root)
    for (const revision of [-1, 0.5, "0", null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 1]) expect(store.begin(A, "run1", revision as number)).toBe(false)
    expect(existsSync(path.join(root, "capabilities"))).toBe(false)
    expect(store.begin(A, "run1", 0)).toBe(true)
    const bytes = readFileSync(file(root), "utf8")
    expect(store.begin(A, "run2", 0)).toBe(false); expect(readFileSync(file(root), "utf8")).toBe(bytes)
    expect(store.begin(A, "run2", 1)).toBe(true)
  })
})

describe("能力档案：坏历史与IO保留", () => {
  for (const moved of ["file", "directory"] as const) test(`首次只见坏历史后移开${moved}，不能回到fresh或新建rev1`, () => {
    const root = fixture(), dir = path.join(root, "capabilities"), bytes = '{"schema":"killstata_capability_snapshot","version":99}\n'
    mkdirSync(dir, { mode: 0o700 }); writeFileSync(file(root), bytes, { mode: 0o600 })
    const store = new CapabilityStore(root)
    expect(store.read(A).availability).toBe("unavailable")
    const preserved = moved === "file" ? file(root) + ".preserved" : path.join(dir + ".preserved", `${A}.json`)
    renameSync(moved === "file" ? file(root) : dir, moved === "file" ? preserved : dir + ".preserved")
    const entries = readdirSync(root).sort()
    expect(store.begin(A, "fresh-after-damage", 0)).toBe(false)
    expect(store.read(A)).toMatchObject({ availability: "unavailable", revision: 0, runId: null })
    expect(existsSync(file(root))).toBe(false); expect(readdirSync(root).sort()).toEqual(entries)
    expect(readFileSync(preserved, "utf8")).toBe(bytes)
  })
  test("坏JSON/版本/绑定/字段、伪verified与非法runID真拒且保原bytes", () => {
    for (const mutate of [(_: any) => "{bad", (x: any) => ({ ...x, version: 2 }), (x: any) => ({ ...x, body: "raw text" }), (x: any) => ({ ...x, bindingId: B }), (x: any) => ({ ...x, revision: -1 }), (x: any) => ({ ...x, runId: "../bad" }), (x: any) => ({ ...x, availability: "unavailable" }), (x: any) => ({ ...x, checks: { ...x.checks, text_reply: { ...passed("text_reply"), evidence: { modelRequests: 0, toolReceipts: 0 } } } })]) corrupt(mutate)
  })
  test("过大文件拒绝，不截断或覆盖；非法UTF8不被替换后接纳", () => {
    corrupt(() => " ".repeat(64 * 1024 + 1))
    const { root } = started(), f = file(root), b = Buffer.from(readFileSync(f, "utf8").replace("run1", "runX")); b[b.indexOf("runX") + 3] = 255; writeFileSync(f, b)
    expect(new CapabilityStore(root).read(A).availability).toBe("unavailable")
    expect(readFileSync(f)).toEqual(b)
  })
  test("revision溢出拒写；长期run替换保持单文件，不设固定次数停止", () => {
    const { root } = started(), f = file(root), value = JSON.parse(readFileSync(f, "utf8")); value.revision = Number.MAX_SAFE_INTEGER; writeFileSync(f, JSON.stringify(value))
    const before = readFileSync(f, "utf8"), store = new CapabilityStore(root)
    expect(store.begin(A, "next", Number.MAX_SAFE_INTEGER)).toBe(false); expect(store.read(A).availability).toBe("unavailable"); expect(readFileSync(f, "utf8")).toBe(before)
    const another = fixture(), reusable = new CapabilityStore(another)
    for (let i = 0; i < 200; i++) expect(reusable.begin(A, `run${i}`, i)).toBe(true)
    expect(reusable.read(A)).toMatchObject({ runId: "run199", revision: 200 })
    expect(readdirSync(path.join(another, "capabilities"))).toEqual([`${A}.json`])
    expect(readFileSync(file(another)).length).toBeLessThan(4096)
  })
  test("真实不可写目录：失败返回false/unavailable、原文件保留且无临时残留", () => {
    const { root, store } = started(), dir = path.join(root, "capabilities"), before = readFileSync(file(root), "utf8")
    chmodSync(dir, 0o500)
    try {
      expect(store.record(A, "run1", "text_reply", passed("text_reply"))).toBe(false)
      expect(store.read(A).availability).toBe("unavailable")
      expect(readFileSync(file(root), "utf8")).toBe(before); expect(readdirSync(dir)).toEqual([`${A}.json`])
    } finally { chmodSync(dir, 0o700) }
  })
  test("root/目录/文件symlink与dangling link不跟随，外部目标原bytes不变", () => {
    const root = fixture(), outside = fixture(), sentinel = path.join(outside, "keep"); writeFileSync(sentinel, "keep")
    symlinkSync(outside, path.join(root, "capabilities")); const a = new CapabilityStore(root)
    expect(a.read(A).availability).toBe("unavailable"); expect(a.begin(A, "run1", 0)).toBe(false)
    expect(readdirSync(outside)).toEqual(["keep"])
    for (const dangling of [false, true]) {
      const next = fixture(); mkdirSync(path.join(next, "capabilities"), { mode: 0o700 }); symlinkSync(dangling ? path.join(outside, "missing") : sentinel, file(next))
      const s = new CapabilityStore(next); expect(s.read(A).availability).toBe("unavailable"); expect(s.begin(A, "run1", 0)).toBe(false); expect(lstatSync(file(next)).isSymbolicLink()).toBe(true)
    }
    const base = fixture(); symlinkSync(root, path.join(base, "root-link")); expect(new CapabilityStore(path.join(base, "root-link")).begin(A, "run1", 0)).toBe(false)
    expect(readFileSync(sentinel, "utf8")).toBe("keep")
  })
  test("硬链接拒绝，不通过rename更新目标；文件占目录/目录占文件也保留", () => {
    const { root } = started(), outside = fixture(), original = file(root), target = path.join(outside, "linked"); linkSync(original, target)
    const before = readFileSync(target, "utf8"), store = new CapabilityStore(root); expect(store.read(A).availability).toBe("unavailable"); expect(store.begin(A, "run2", 2)).toBe(false); expect(readFileSync(target, "utf8")).toBe(before)
    const next = fixture(); writeFileSync(path.join(next, "capabilities"), "occupied"); expect(new CapabilityStore(next).begin(A, "run1", 0)).toBe(false); expect(readFileSync(path.join(next, "capabilities"), "utf8")).toBe("occupied")
    const last = fixture(); mkdirSync(file(last), { recursive: true, mode: 0o700 }); expect(new CapabilityStore(last).begin(A, "run1", 0)).toBe(false); expect(lstatSync(file(last)).isDirectory()).toBe(true)
  })
  test("已见历史丢失/倒退/同revision内容变化不能被当缺档或新历史", () => {
    const { root, store } = started(), old = readFileSync(file(root), "utf8")
    store.record(A, "run1", "text_reply", passed("text_reply")); writeFileSync(file(root), old)
    expect(store.read(A).availability).toBe("unavailable"); expect(store.begin(A, "next", 0)).toBe(false); expect(readFileSync(file(root), "utf8")).toBe(old)
    const other = started(); renameSync(file(other.root), file(other.root) + ".saved"); expect(other.store.read(A).availability).toBe("unavailable"); expect(other.store.begin(A, "next", 0)).toBe(false); expect(existsSync(file(other.root))).toBe(false)
    const same = started(), changed = JSON.parse(readFileSync(file(same.root), "utf8")); changed.checks.text_reply = passed("text_reply"); writeFileSync(file(same.root), JSON.stringify(changed))
    expect(same.store.read(A).availability).toBe("unavailable"); expect(same.store.begin(A, "next", 1)).toBe(false)
  })
})
