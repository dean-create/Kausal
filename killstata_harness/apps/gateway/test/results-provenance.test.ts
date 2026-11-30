// 结果归属的“不猜”一侧：文件修改时间不在命令运行时间窗内，就不记归属（并行命令时不乱认）。
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { scanResults, snapshotOutputs } from "../src/results"

const RES = JSON.stringify({ schema_version: 1, label: "m", coefficients: { names: ["x"], estimate: [1], std_error: [0.1], p: [0.01] }, vcov: { type: "iid" }, nobs: 10, clusters: { variables: [], counts: {} }, fixed_effects: [] })
const workspace = () => { const root = mkdtempSync(path.join(tmpdir(), "ks-prov-")); mkdirSync(path.join(root, "outputs")); return { root, outputs: path.join(root, "outputs") } as any }

describe("结果归属", () => {
  test("文件修改时间在命令时间窗内 → 记 itemId", () => {
    const w = workspace(); const before = snapshotOutputs(w); writeFileSync(path.join(w.outputs, "a.json"), RES)
    const now = Date.now(); const r = scanResults(w, "t1", "u1", before, { itemId: "cmd-1", startedAt: now - 2000, endedAt: now })
    expect(r.length).toBe(1); expect(r[0]!.itemId).toBe("cmd-1")
  })
  test("文件修改时间在时间窗之外（另一条并行命令写的）→ 照常出结果卡，但不记归属", () => {
    const w = workspace(); const before = snapshotOutputs(w); const f = path.join(w.outputs, "b.json"); writeFileSync(f, RES)
    const old = (Date.now() - 60_000) / 1000; utimesSync(f, old, old) // 一分钟前写的
    const now = Date.now(); const r = scanResults(w, "t1", "u1", before, { itemId: "cmd-2", startedAt: now - 2000, endedAt: now })
    expect(r.length).toBe(1); expect(r[0]!.itemId).toBeUndefined()
  })
  test("没有触发命令（回合结束时的补扫）→ 不记归属", () => {
    const w = workspace(); const before = snapshotOutputs(w); writeFileSync(path.join(w.outputs, "c.json"), RES)
    const r = scanResults(w, "t1", "u1", before); expect(r.length).toBe(1); expect(r[0]!.itemId).toBeUndefined()
  })
})
