// RuntimeIdentity执行的本地控制依赖必须跟随真实批次source pin。
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { createPlanExperimentFactory } from "./experiment"
import * as experiment from "./experiment"
const root = path.resolve(import.meta.dir, "../..")
for (const target of ["deepseek", "scnet-glm"] as const) {
  for (const file of ["packages/launcher/src/process-group.ts", "scripts/release-manifest.ts", "evals/evolve/trial-scope.ts"]) {
    test(`${target} 固定实际Runtime控制依赖 ${file}，无owner/key操作`, () => {
      const pins = createPlanExperimentFactory(target).sourcePins()
      expect(pins[file]).toBe(createHash("sha256").update(readFileSync(path.join(root, file))).digest("hex"))
    })
  }
}

test("review builder reuses the exact plan policy without opening its owner", () => {
  expect(typeof (experiment as any).createPlanExperimentPolicy).toBe("function")
  for (const target of ["deepseek", "scnet-glm"] as const) {
    const policy = (experiment as any).createPlanExperimentPolicy(target)
    expect(policy.controlDirectory).toBe(experiment.PLAN_CONTROL_DIR)
    expect(policy.ownerId).toBe(experiment.PLAN_OWNER_ID)
    expect(policy.limit).toBeNull()
    expect(experiment.captureExperimentSourcePins(policy)).toEqual(createPlanExperimentFactory(target).sourcePins())
  }
})
