import { expect, test } from "bun:test"
import { confirmMainSpec, parseMainSpec, reusableMainSpec, specCard } from "../src/ledger"
import { executionPlanSchema } from "../src/execution-plan"
import { mkdtempSync, mkdirSync } from "node:fs"
import { randomUUID } from "node:crypto"
import path from "node:path"
const model = () => ({ engine: "killstata.ar_f@1", intercept: true, alpha: .05, instrument: "z", missing: "error" } as const)
const spec = (): any => ({ dependent: "y", explanatory: ["x"], controls: ["w"], fixedEffects: [], clusterBy: [], sample: "完整合成四列，预处理另列", inference: "同方差经典AR-F 95%置信集", identification: "工具有效性须研究者另行判断", execution: { version: 1, reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: model() } })
test("AR-F显式角色与完整参数进入原主规格确认，不伪协方差/FE字段", () => {
  const parsed = parseMainSpec(spec()); expect(parsed.execution?.model).toEqual(model())
  const shown = specCard(parsed).rows.map(r => r.label+":"+r.value).join("\n")
  for (const text of ["y", "x", "w", "z", "killstata.ar_f@1", "95%", "0.05", "error", "F(1", "不自动删行"]) expect(shown).toContain(text)
  expect((executionPlanSchema as any).properties.model.anyOf.some((m: any) => m.properties.engine.enum.includes("killstata.ar_f@1"))).toBe(true)
})
test("错角色、alpha、误用FE/cluster与未支持包/command都确拒", () => {
  for (const edit of [
    (s: any) => s.execution.model.alpha=.1, (s: any) => s.execution.model.intercept=false, (s: any) => s.execution.model.instrument="x", (s: any) => s.execution.model.instrument="",
    (s: any) => s.execution.model.missing="drop", (s: any) => s.execution.model.vcov="iid", (s: any) => s.execution.model.packageId=randomUUID(), (s: any) => s.execution.model.command="python code.py",
    (s: any) => s.explanatory.push("x2"), (s: any) => s.controls=[], (s: any) => s.fixedEffects=["firm"], (s: any) => s.clusterBy=["firm"], (s: any) => delete s.execution.model.instrument,
  ]) { const value=spec(); edit(value); expect(()=>parseMainSpec(value)).toThrow() }
})
test("同一AR-F规格复用原确认，换z是实变", () => {
  const root=mkdtempSync(path.resolve(import.meta.dir,"../../../../killstata_harness/.cache/arci-spec-")), w={root} as any, thread=randomUUID();mkdirSync(path.join(root,"outputs"))
  const first=confirmMainSpec(w,thread,"turn-a",parseMainSpec(spec()));expect(reusableMainSpec(w,thread,parseMainSpec(spec()))).toEqual(first)
  const changed=spec();changed.execution.model.instrument="other_z";expect(reusableMainSpec(w,thread,parseMainSpec(changed))).toBeUndefined()
})
