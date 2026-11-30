import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"

const root = path.resolve(import.meta.dir, "../../..")
for (const scenario of ["ordering", "immediate", "initial", "workspace"]) test(`输入文件代次：${scenario}`, () => {
  const home = mkdtempSync(path.join(root, ".cache/files-generation-"))
  const result = spawnSync(process.execPath, ["--no-env-file", path.join(import.meta.dir, "fixtures/files-generation.ts"), scenario],
    { cwd: root, env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 10000 })
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" })
  expect(JSON.parse(result.stdout)).toEqual({ scenario, passed: true })
})
