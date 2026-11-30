// 合规变异：复制白名单源码与测试，依赖只读使用链接；仅撤销隔离fixture生成配置中的app-root deny。
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"

const evidence = import.meta.dir
const root = path.resolve(evidence, "../../../../..")
const production = path.join(root, "apps/gateway/src/codex-home.ts")
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex")
const before = sha(production)
const fixture = mkdtempSync(path.join(root, ".cache/isolated-app-boundary-mutation-"))
const isolated = path.join(fixture, "harness")
const kind = process.argv[2] ?? "app"
assert(["app", "runtime", "bun"].includes(kind))
const name = kind === "bun" ? "isolated-bun-exception-mutation" : `isolated-${kind}-root-mutation`
const records = path.join(evidence, name)
mkdirSync(records, { recursive: true })
const copy = (rel: string) => { const dest = path.join(isolated, rel); mkdirSync(path.dirname(dest), { recursive: true }); cpSync(path.join(root, rel), dest, { recursive: true }) }
const summary: any = { mutation: kind === "bun" ? "broaden-bun-exception-to-runtime-directory-in-isolated-source" : `remove-${kind}-root-deny-from-generated-config-only`, sourceRoot: isolated, productionSha256Before: before }
try {
  for (const rel of ["apps/gateway/src", "apps/gateway/hooks", "apps/web/dist", "packages/codex-client/src", "packages/contract/src", "packages/model-adapter/src", "packages/model-adapter/NOTICE.md", "engine/src", "engine/python", "config", "skills", "engine/requirements.lock", "engine/pyproject.toml", "engine/README.md", "codex.lock", "scripts/release.ts", "packages/codex-client/test/tmp-app-boundary.test.ts"]) copy(rel)
  if (existsSync(path.join(root, "scripts/release-manifest.ts"))) copy("scripts/release-manifest.ts")
  copy(`evals/report-evidence/s01-release-layout-20261113/inputs/bun-v${Bun.version}-LICENSE.md`)
  cpSync(path.join(root, "../LICENSE"), path.join(fixture, "LICENSE"))
  mkdirSync(path.join(fixture, "codex")); for (const rel of ["LICENSE", "NOTICE"]) cpSync(path.join(root, "../codex", rel), path.join(fixture, "codex", rel))
  mkdirSync(path.join(isolated, ".cache"), { recursive: true })
  symlinkSync(path.join(root, ".cache/npm-codex"), path.join(isolated, ".cache/npm-codex"))
  symlinkSync(path.join(root, "apps/gateway/node_modules"), path.join(isolated, "apps/gateway/node_modules"))
  const testPath = path.join(isolated, "packages/codex-client/test/tmp-app-boundary.test.ts")
  const test = readFileSync(testPath, "utf8")
  const needle = '  const { CodexRpc: RelocatedRpc } = await import(pathToFileURL(client).href)'
  assert.equal(test.split(needle).length, 2)
  const denied = kind === "app" ? '(await import("node:fs")).realpathSync(app)' : "runtimeRoot"
  const mutation = `  const removedDeny = JSON.stringify(${denied}) + ' = "deny"\\n'\n  expect(config.split(removedDeny).length).toBe(3)\n  config = config.replaceAll(removedDeny, "")\n  writeFileSync(path.join(home, "config.toml"), config)\n  if (evidence) writeFileSync(path.join(evidence, "mutated-" + configName), config)\n`
  if (kind === "bun") {
    const copiedSource = path.join(isolated, "apps/gateway/src/codex-home.ts")
    const source = readFileSync(copiedSource, "utf8"), readonlyBun = 'path.join(paths.harnessRoot, "runtime", "bun")'
    assert.equal(source.split(readonlyBun).length, 2)
    writeFileSync(copiedSource, source.replace(readonlyBun, 'path.join(paths.harnessRoot, "runtime")'))
  } else writeFileSync(testPath, test.replace(needle, mutation + needle))
  const child = Bun.spawn([process.execPath, "--no-env-file", "test", "./packages/codex-client/test/tmp-app-boundary.test.ts"], { cwd: isolated, env: { ...process.env, KILLSTATA_APP_BOUNDARY_EVIDENCE_DIR: records }, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  writeFileSync(path.join(evidence, name + ".log"), stdout + stderr)
  summary.exitCode = exitCode
  assert.equal(exitCode, 1)
  assert.match(stdout + stderr, kind === "bun" ? /18 pass/ : /15 pass/)
  assert.match(stdout + stderr, kind === "bun" ? /1 fail/ : /4 fail/)
  if (kind === "bun") assert.match(stdout + stderr, /Cannot redefine key/)
  const calls = JSON.parse(readFileSync(path.join(records, "commands.json"), "utf8"))
  assert.equal(calls.modelRequests, 0); assert.deepEqual(calls.cleaned, { base: true, temp: true })
  const hashes = calls.records.filter((r: any) => kind === "app" ? r.target : r.control)
  assert.equal(hashes.length, 4); assert(hashes.every((r: any) => kind === "bun" ? r.beforeSha256 === r.afterSha256 : r.beforeSha256 !== r.afterSha256))
  const unchanged = calls.records.filter((r: any) => kind === "app" ? r.control : r.target)
  assert.equal(unchanged.length, 4); assert(unchanged.every((r: any) => r.beforeSha256 === r.afterSha256))
  summary.controlFileWritesChangedHash = kind === "bun" ? 0 : hashes.length; summary.modelRequests = calls.modelRequests
  summary.status = "passed"
} finally {
  summary.productionSha256After = sha(production)
  summary.productionUnchanged = before === summary.productionSha256After
  rmSync(fixture, { recursive: true, force: true }); summary.sourceFixtureRemoved = !existsSync(fixture)
  writeFileSync(path.join(evidence, name + "-summary.json"), JSON.stringify(summary, null, 2) + "\n")
}
assert.equal(summary.productionUnchanged, true)
console.log(JSON.stringify(summary))
