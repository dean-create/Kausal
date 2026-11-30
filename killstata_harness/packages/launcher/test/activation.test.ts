import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import path from "node:path"
import type { ReadyRelease } from "../src/runtime"

const root = path.resolve(import.meta.dir, "../../.."), dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
async function fixture() {
  expect(existsSync(path.join(root, "packages/launcher/src/activation.ts")), "activation module is missing").toBe(true)
  const api = await import("../src/activation")
  const dir = mkdtempSync(path.join(root, ".cache/activation-")); dirs.push(dir)
  writeFileSync(path.join(dir, ".killstata-install.json"), '{"schema":"killstata_install_root","version":1}')
  const ready = (id: string, env: string) => {
    const environmentDir = path.join(dir, "runtime/environments", env); mkdirSync(environmentDir, { recursive: true })
    writeFileSync(path.join(environmentDir, "ready.json"), JSON.stringify({ schema: "killstata_python_ready", version: 1, environmentId: env }))
    return { status: "runtime_ready", release: { id, directory: path.join(dir, "versions", id), status: "assets_installed", manifest: {} }, environmentId: env, environmentDir, runtimeRoot: path.join(dir, "runtime"), python: path.join(environmentDir, "venv/bin/python") } as ReadyRelease
  }
  return { ...api, dir, ready }
}

test("首次激活写当前版本；后续保留可精确回退的前版引用", async () => {
  const f = await fixture(), a = f.ready("a".repeat(64), "b".repeat(64)), b = f.ready("c".repeat(64), "d".repeat(64))
  const first = f.activatePreparedRelease(a, { expectedCurrentSha256: null })
  expect(first.value.releaseId).toBe(a.release.id)
  expect(first.value.previous).toBeUndefined()
  const next = f.activatePreparedRelease(b, { expectedCurrentSha256: first.sha256 })
  expect(next.value.releaseId).toBe(b.release.id)
  expect(next.value.previous).toEqual({ releaseId: a.release.id, environmentId: a.environmentId })
  const rollback = f.activatePreparedRelease(a, { expectedCurrentSha256: next.sha256 })
  expect(rollback.value.releaseId).toBe(a.release.id)
  expect(rollback.value.previous?.releaseId).toBe(b.release.id)
})

test("过期CAS或伪造摘要拒绝覆盖，原指针字节不变", async () => {
  const f = await fixture(), a = f.ready("a".repeat(64), "b".repeat(64)), b = f.ready("c".repeat(64), "d".repeat(64))
  f.activatePreparedRelease(a, { expectedCurrentSha256: null })
  const old = readFileSync(path.join(f.dir, "current.json"))
  for (const digest of [null, "0".repeat(64), "unsafe"]) expect(() => f.activatePreparedRelease(b, { expectedCurrentSha256: digest })).toThrow(/current|changed|digest|SHA/i)
  expect(readFileSync(path.join(f.dir, "current.json"))).toEqual(old)
})

test("缺就绪回执、错环境及非自有安装根拒绝激活", async () => {
  const f = await fixture(), a = f.ready("a".repeat(64), "b".repeat(64))
  rmSync(path.join(a.environmentDir, "ready.json"))
  expect(() => f.activatePreparedRelease(a, { expectedCurrentSha256: null })).toThrow()
  expect(existsSync(path.join(f.dir, "current.json"))).toBe(false)
  writeFileSync(path.join(a.environmentDir, "ready.json"), '{"schema":"killstata_python_ready","version":1,"environmentId":"wrong"}')
  expect(() => f.activatePreparedRelease(a, { expectedCurrentSha256: null })).toThrow(/ready|environment/i)
  rmSync(path.join(f.dir, ".killstata-install.json"))
  expect(() => f.activatePreparedRelease(a, { expectedCurrentSha256: null })).toThrow()
})

test("锁占用时不覆盖，未知格式旧指针也保持原字节", async () => {
  const f = await fixture(), a = f.ready("a".repeat(64), "b".repeat(64))
  writeFileSync(path.join(f.dir, ".activation.lock"), "occupied")
  expect(() => f.activatePreparedRelease(a, { expectedCurrentSha256: null })).toThrow(/progress|busy|activation/i)
  rmSync(path.join(f.dir, ".activation.lock")); writeFileSync(path.join(f.dir, "current.json"), "old-invalid-pointer")
  expect(() => f.currentRelease(f.dir)).toThrow()
  expect(readFileSync(path.join(f.dir, "current.json"), "utf8")).toBe("old-invalid-pointer")
})
