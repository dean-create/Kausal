import { expect, spyOn, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import * as runs from "../src/managed-run"
import { reproduceManaged } from "../src/managed-repro"

const hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
function fixture() {
  // 私有resolver替身只验证clone传输；真实回执已由managed-run测试核验。
  const base = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/repro-preview-")), root = path.join(base, randomUUID())
  const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const d of Object.values(w)) mkdirSync(d, { recursive: true })
  const runId = randomUUID(), snapshot = path.join(w.inputs, ".ks-managed", runId)
  mkdirSync(path.join(snapshot, "inputs"), { recursive: true }); mkdirSync(path.join(snapshot, "code/src"), { recursive: true })
  const input = Buffer.from("x\n1\n"), code = Buffer.from("# fixed synthetic driver\n"), execution = Buffer.from('{"version":2}\n')
  const expected = Buffer.from(JSON.stringify({ fixture: "opaque verified envelope", text: "x".repeat(2 * 1024 * 1024 + 17) }))
  const actual = Buffer.from('{"fixture":"actual preview"}\n'), model = Buffer.from('{"fixture":"model"}\n')
  writeFileSync(path.join(snapshot, "inputs/public.csv"), input); writeFileSync(path.join(snapshot, "code/src/driver.py"), code)
  writeFileSync(path.join(snapshot, "execution.json"), execution); writeFileSync(path.join(snapshot, "expected-preview.json"), expected)
  const artifact = (name: string, raw: Buffer) => ({ path: `managed/${runId}/${name}`, sha256: hash(raw), bytes: raw.length })
  const main = artifact("model.result.json", model), preview = artifact("data.preview.observed.json", actual)
  const receipt: any = { version: 2, workspaceId: path.basename(root), prepared: { workspaceRoot: root, inputs: [{ inputName: "public.csv", bytes: input.length, sha256: hash(input), confirmation: null }] },
    code: { files: [{ path: "src/driver.py", bytes: code.length, sha256: hash(code) }] }, executionSHA256: hash(execution),
    artifacts: [main, preview], preview: { expected: { sha256: hash(expected), bytes: expected.length }, observed: preview } }
  return { w, runId, snapshot, receipt, expected, actual, model, main, files: [{ path: main.path, size: main.bytes, sha256: main.sha256, role: "result" as const }] }
}
test("v2 clone复制完整expected原字节，未选preview仍核实际preview且保原件", async () => {
  const f = fixture(), read = spyOn(runs, "readCompletedManagedRun").mockReturnValue(f.receipt); let calls = 0
  try {
    const result = await reproduceManaged(f.w, randomUUID(), f.runId, f.files, async command => {
      calls++; const manifest = command[command.indexOf("--manifest") + 1]!, output = command[command.indexOf("--output") + 1]!
      expect(readFileSync(path.join(path.dirname(manifest), "expected-preview.json"))).toEqual(f.expected)
      mkdirSync(output, { recursive: true }); writeFileSync(path.join(output, "model.result.json"), f.model); writeFileSync(path.join(output, "data.preview.observed.json"), f.actual)
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" }
    })
    expect(result.status).toBe("reproduced"); expect(calls).toBe(1)
    expect(readFileSync(path.join(f.snapshot, "expected-preview.json"))).toEqual(f.expected)
  } finally { read.mockRestore() }
})
test("只选main也不能漏掉或篡改实际preview", async () => {
  for (const mode of ["missing", "changed"]) {
    const f = fixture(), read = spyOn(runs, "readCompletedManagedRun").mockReturnValue(f.receipt)
    try {
      const result = await reproduceManaged(f.w, randomUUID(), f.runId, f.files, async command => {
        const output = command[command.indexOf("--output") + 1]!
        mkdirSync(output, { recursive: true }); writeFileSync(path.join(output, "model.result.json"), f.model)
        if (mode === "changed") writeFileSync(path.join(output, "data.preview.observed.json"), "changed")
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" }
      })
      expect(result.status).not.toBe("reproduced")
    } finally { read.mockRestore() }
  }
})
test("原expected哈希错误在Exec前拒绝，不改源文件", async () => {
  const f = fixture(), read = spyOn(runs, "readCompletedManagedRun").mockReturnValue(f.receipt); let calls = 0
  const expectedFile = path.join(f.snapshot, "expected-preview.json"); writeFileSync(expectedFile, "changed")
  try {
    const result = await reproduceManaged(f.w, randomUUID(), f.runId, f.files, async () => { calls++; return { exitCode: 1, timedOut: false, stdout: "", stderr: "" } })
    expect(calls).toBe(0); expect(result.status).toBe("failed"); expect(readFileSync(expectedFile, "utf8")).toBe("changed")
  } finally { read.mockRestore() }
})
