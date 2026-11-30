import { expect, test } from "bun:test"
import { parseMainSpec, specCard } from "../src/ledger"
import { executionPlanSchema } from "../src/execution-plan"

const hash = "a".repeat(64), packageId = "11111111-1111-4111-8111-111111111111"
const raw = (codeRef?: unknown): any => ({ dependent: "y", explanatory: ["x"], controls: ["w"], fixedEffects: [], clusterBy: [], sample: "公开完整样本", inference: "经典AR-F", identification: "待研究核验", execution: {
  reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { engine: "killstata.ar_f@1", intercept: true, alpha: .05, instrument: "z", missing: "error" }, ...(codeRef === undefined ? {} : { codeRef }),
} })
const references = [
  { kind: "workspace_python", path: "analysis/method.py", sha256: hash, bytes: 42 },
  { kind: "method_package", packageId, contentHash: hash, selectionRevision: 1 },
] as const

test("确切候选代码进入同一完整规格和卡；旧参考计划不补codeRef", () => {
  const reference = parseMainSpec(raw()), oldCard = specCard(reference)
  expect(Object.keys(reference.execution!)).toEqual(["version", "reads", "steps", "data", "model"])
  expect(oldCard.rows.some(row => row.value.includes("受信参考实现"))).toBe(true)
  for (const ref of references) {
    const spec = parseMainSpec(raw(ref)), card = specCard(spec)
    expect(spec.execution!.codeRef).toEqual(ref)
    expect(card.rows.length).toBe(oldCard.rows.length)
    expect(card.rows.some(row => row.value.includes("内部样本未知"))).toBe(true)
    expect(card.rows.some(row => row.value.includes(hash))).toBe(true)
  }
  expect((executionPlanSchema.properties as any).codeRef).toBeDefined()
})

test("候选引用的坏字段、身份、数量和路径真正拒绝", () => {
  const w = references[0]!, p = references[1]!
  for (const ref of [null, {}, { ...w, kind: "command" }, { ...w, command: "python method.py" }, { ...w, bytes: 0 }, { ...w, bytes: 512 * 1024 + 1 },
    { ...w, bytes: 1.5 }, { ...w, sha256: hash.toUpperCase() }, { ...w, path: "../method.py" }, { ...w, path: "/method.py" }, { ...w, path: "a\\method.py" },
    { ...w, path: "a//method.py" }, { ...w, path: ".secret/method.py" }, { ...w, path: "a/./method.py" }, { ...w, path: "a:method.py" },
    { ...w, path: "a /method.py" }, { ...w, path: "method.py\n" }, { ...w, path: "method.py " }, { ...w, path: "method.sh" },
    { ...p, packageId: "latest" }, { ...p, selectionRevision: 0 }, { ...p, selectionRevision: Number.MAX_SAFE_INTEGER + 1 }, { ...p, enabled: true }, { ...p, contentHash: "b" },
  ]) expect(() => parseMainSpec(raw(ref))).toThrow(/execution/)
})

test("候选不能借普通FE模型执行；两种引用不会静默互转", () => {
  const spec = raw(references[0]); spec.execution.model = { vcov: "iid" }
  expect(() => parseMainSpec(spec)).toThrow(/execution/)
  expect(() => parseMainSpec(raw({ ...references[0], packageId }))).toThrow(/execution/)
  expect(() => parseMainSpec(raw({ ...references[1], path: "method.py" }))).toThrow(/execution/)
})
