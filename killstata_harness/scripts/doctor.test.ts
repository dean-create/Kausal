import { expect, test } from "bun:test"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

function checkDirectory(makeData: (data: string) => void) {
  const cache = path.resolve(import.meta.dir, "../.cache"); mkdirSync(cache, { recursive: true })
  const root = mkdtempSync(path.join(cache, "doctor-check-"))
  for (const dir of ["scripts", "apps/gateway/src"]) mkdirSync(path.join(root, dir), { recursive: true })
  copyFileSync(path.join(import.meta.dir, "doctor.ts"), path.join(root, "scripts/doctor.ts"))
  copyFileSync(path.resolve(import.meta.dir, "../apps/gateway/src/env.ts"), path.join(root, "apps/gateway/src/env.ts"))
  writeFileSync(path.join(root, "codex.lock"), "runtime=npm:@openai/codex@0.166.0\n")
  const data = path.join(root, "data"); makeData(data)
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/doctor.ts"], {
    cwd: root, env: { PATH: process.env.PATH ?? "", KILLSTATA_DATA_DIR: data, KILLSTATA_RUNTIME_DIR: path.join(root, "runtime"), KILLSTATA_PYTHON: path.join(root, "missing-python") },
    stdout: "pipe", stderr: "pipe",
  })
  return { root, data, result }
}

test("数据目录实际是普通文件时，doctor不能报告可写", () => {
  const f = checkDirectory((data) => writeFileSync(data, "keep-file"))
  try {
    expect(f.result.stdout.toString()).toContain("✗ 数据目录可写")
    expect(f.result.exitCode).toBe(1)
    expect(readFileSync(f.data, "utf8")).toBe("keep-file")
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test("可写目录检查真实完成且不覆盖已有.probe文件", () => {
  const f = checkDirectory((data) => { mkdirSync(data); writeFileSync(path.join(data, ".probe"), "keep-existing-probe") })
  try {
    expect(f.result.stdout.toString()).toContain("✓ 数据目录可写")
    expect(readFileSync(path.join(f.data, ".probe"), "utf8")).toBe("keep-existing-probe")
    expect(readdirSync(f.data)).toEqual([".probe"])
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test("首次使用的缺失目录可准备成功，检查文件清理干净", () => {
  const f = checkDirectory(() => {})
  try {
    expect(f.result.stdout.toString()).toContain("✓ 数据目录可写")
    expect(existsSync(f.data)).toBe(true)
    expect(readdirSync(f.data)).toEqual([])
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})
