// E0：研究结果记录与可进化层版本。
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.join(tmpdir(), "ks-out-")); process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake-key"
const { appendOutcome, readOutcomes, harnessVersion } = await import("../src/outcomes")
afterAll(() => rmSync(data, { recursive: true, force: true }))
const W = (name: string) => { const root = path.join(data, name); mkdirSync(path.join(root, "outputs"), { recursive: true }); return { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") } }

describe("结果记录", () => {
  test("追加写在工作区根目录的 outcomes/（不在沙箱可写的 outputs 里），按时间顺序读回", () => {
    const w = W("a"); const T = "01a1c620-0591-7fe3-9c61-f6a0b153e572"
    appendOutcome(w, { at: 2, kind: "turn_completed", threadId: T, turnId: "t2", status: "completed", tokens: 1234 })
    appendOutcome(w, { at: 1, kind: "delivery_refused", threadId: T, turnId: "t1", reason: "没有经用户确认的主规格卡" })
    const f = path.join(w.root, "outcomes", `${T}.jsonl`); expect(existsSync(f)).toBe(true); expect(existsSync(path.join(w.outputs, "outcomes"))).toBe(false)
    const rows = readOutcomes(w, T); expect(rows.map((r) => r.kind)).toEqual(["delivery_refused", "turn_completed"]); expect(rows[1]).toMatchObject({ tokens: 1234, status: "completed" })
    expect(typeof rows[0]!.harnessVersion).toBe("string"); expect(readOutcomes(w).length).toBe(2)
  })
  test("字符串限长并脱敏（密钥不会进记录），数组限长", () => {
    const w = W("b"); const T = "01a1c620-0591-7fe3-9c61-f6a0b153e573"
    appendOutcome(w, { at: 1, kind: "delivery_refused", threadId: T, reason: "错误 sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 " + "长".repeat(5000), badFiles: Array.from({ length: 100 }, (_, i) => "f" + i) })
    const raw = readFileSync(path.join(w.root, "outcomes", `${T}.jsonl`), "utf8"); expect(raw).not.toContain("sk-ABCDEFGHIJ")
    const r = readOutcomes(w, T)[0]!; expect(String(r.reason).length).toBeLessThanOrEqual(600); expect((r.badFiles as string[]).length).toBe(40)
  })
  test("写入失败不抛错（记录不能影响研究）；坏行被跳过", () => {
    const w = W("c"); writeFileSync(path.join(w.root, "outcomes"), "我是个文件，不是目录") // 目录位置被文件占了
    expect(() => appendOutcome(w, { at: 1, kind: "turn_completed", threadId: "t" })).not.toThrow()
    const w2 = W("d"); mkdirSync(path.join(w2.root, "outcomes")); writeFileSync(path.join(w2.root, "outcomes", "x.jsonl"), 'not json\n{"at":1,"kind":"turn_completed","threadId":"x"}\n')
    expect(readOutcomes(w2).length).toBe(1)
  })
  test("线程 ID 里的路径字符被清掉，不能借此写到别处", () => {
    const w = W("e"); appendOutcome(w, { at: 1, kind: "turn_completed", threadId: "../../evil" })
    expect(existsSync(path.join(data, "evil.jsonl"))).toBe(false); expect(existsSync(path.join(w.root, "outcomes", "evil.jsonl"))).toBe(true)
  })
})

describe("可进化层版本", () => {
  const mk = () => { const root = mkdtempSync(path.join(data, "h-")); mkdirSync(path.join(root, "skills/a"), { recursive: true }); mkdirSync(path.join(root, "skills/b"), { recursive: true }); mkdirSync(path.join(root, "config"), { recursive: true })
    writeFileSync(path.join(root, "skills/a/SKILL.md"), "A"); writeFileSync(path.join(root, "skills/b/SKILL.md"), "B"); writeFileSync(path.join(root, "config/base-instructions.md"), "I"); writeFileSync(path.join(root, "config/method-requirements.json"), "{}"); return root }
  test("内容不变则版本不变；技能、系统提示词、方法诊断表任何一处改动版本都变，且分别体现在对应部分", () => {
    const root = mk(); const v0 = harnessVersion(root); expect(harnessVersion(root).version).toBe(v0.version)
    writeFileSync(path.join(root, "skills/b/SKILL.md"), "B2"); const v1 = harnessVersion(root)
    expect(v1.version).not.toBe(v0.version); expect(v1.parts.skills).not.toBe(v0.parts.skills); expect(v1.parts.instructions).toBe(v0.parts.instructions)
    writeFileSync(path.join(root, "config/base-instructions.md"), "I2"); const v2 = harnessVersion(root); expect(v2.parts.instructions).not.toBe(v1.parts.instructions); expect(v2.version).not.toBe(v1.version)
    writeFileSync(path.join(root, "config/method-requirements.json"), '{"x":1}'); const v3 = harnessVersion(root); expect(v3.parts.methods).not.toBe(v2.parts.methods); expect(v3.version).not.toBe(v2.version)
  })
  test("目录不存在也不抛错；仓库里真实的版本是 12 位十六进制", () => {
    expect(() => harnessVersion(path.join(data, "不存在"))).not.toThrow(); expect(harnessVersion().version).toMatch(/^[0-9a-f]{12}$/)
  })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
