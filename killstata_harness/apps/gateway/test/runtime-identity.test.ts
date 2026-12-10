import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { createRuntimeIdentityProbe, runtimeIdentityAssetsFor } from "../src/runtime-identity"
import { processGroupRunning } from "../../../packages/launcher/src/process-group"

const ROOT = path.resolve(import.meta.dir, "../../..")
const DEV = [
  "apps/gateway/src/observations.ts",
  "apps/gateway/src/lib/file-safety.ts",
  "apps/gateway/src/diagnostics.ts", "apps/gateway/src/diagnostics-http.ts", "apps/gateway/src/usage.ts", "packages/contract/src/diagnostics.ts",
  ...["capabilities", "capability-controller", "capability-http", "http"].map(n => `apps/gateway/src/${n}.ts`),
  ...["server", "translate", "translate-anthropic", "accounting", "index", "stream", "stream-anthropic", "usage"].map(n => `packages/model-adapter/src/${n}.ts`),
  ...["rpc", "identity", "catalog", "profile"].map(n => `packages/codex-client/src/${n}.ts`),
  ...["worker", "codex-home", "runtime-identity", "probe-target", "settings", "providers", "gateway-experiment", "workspaces", "probe-worker", "execution-snapshot", "instruction-snapshots", "data-dictionary", "data-dictionary-tool", "execution-plan", "managed-inputs", "managed-approval", "data-changes", "data-change-card", "ledger", "managed-code", "managed-run", "managed-delivery", "managed-repro", "delivery", "repro", "reports", "portable-repro", "report-renderer", "report-portable-repro", "research-state", "answer-receipts", "interaction-body", "data-profile", "dictionary-service", "verifications", "verification-report"].map(n => `apps/gateway/src/${n}.ts`),
  ...["branch-workspace", "branch-source", "research-branches"].map(n => `apps/gateway/src/${n}.ts`),
  ...["prefix-cache", "managed-source", "branch-comparison", "branch-comparison-model", "method-packages", "method-package-service", "method-package-http"].map(n => `apps/gateway/src/${n}.ts`),
  ...["fs-helpers", "scaffold", "secret-expr-mul", "secret-expr-ops", "secret-expr-val", "secret-fstring-stack", "secret-layer-code", "secret-layer-helpers", "secret-layer-scan", "secret-layer-state", "secret-lexical", "secret-rhs-delim", "secret-rhs-eval", "secret-rhs-frames", "secret-rhs-lexer", "secret-rhs-operand", "secret-rhs-reduce", "secret-rhs-reduce-arith", "secret-string-decode", "secret-types", "shared", "win-path-redact"].map(n => `apps/gateway/src/method-packages/${n}.ts`),
  "packages/contract/src/method-package.ts",
  "packages/contract/src/arci.ts", "packages/contract/src/execution-plan.ts",
  ...["method-check-worker", "method-check-records", "method-package-checks", "candidate-code", "candidate-run", "arci-comparison"].map(n => `apps/gateway/src/${n}.ts`),
  "config/method-self-check.py", "config/method-run.py", "engine/src/killstata_econometrics_engine/candidate_input.py",
  "config/model-catalog.template.json", "config/compact-prompt.md", "packages/contract/src/report.ts", "packages/contract/src/portable-repro.ts", "packages/contract/src/research-state.ts", "packages/contract/src/verification.ts", "packages/contract/src/research-branch.ts", "config/portable-main.py", "config/portable-repro.py",
]

test("B1观察来源改写使身份失效", async () => {
  const f = fixture()
  expect((await f.probe.read()).availability).toBe("available")
  f.write("apps/gateway/src/observations.ts", "// changed observation collector\n")
  expect(f.probe.checkCurrent()).toBe(false)
  expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: "assets_changed" })
})

for (const rel of ["apps/gateway/src/diagnostics.ts", "apps/gateway/src/diagnostics-http.ts", "apps/gateway/src/usage.ts", "packages/contract/src/diagnostics.ts"]) test(`S11诊断来源改写使身份失效 ${rel}`, async () => {
  const f = fixture()
  expect((await f.probe.read()).availability).toBe("available")
  f.write(rel, "// changed diagnostics source\n")
  expect(f.probe.checkCurrent()).toBe(false)
  expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: "assets_changed" })
})

for (const name of ["capabilities", "capability-controller", "capability-http", "http"]) test(`S02自检身份绑定真实入口 ${name}`, async () => {
  const f = fixture(), rel = `apps/gateway/src/${name}.ts`
  expect((await f.probe.read()).availability).toBe("available")
  f.write(rel, "// changed probe implementation\n")
  expect(f.probe.checkCurrent()).toBe(false)
  expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: "assets_changed" })
})
const platformPackage = `@openai/codex-${process.platform}-${process.arch}`
const triple = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl"}`
const JS = ".cache/npm-codex/node_modules/@openai/codex/bin/codex.js"
const LAUNCH = ".cache/npm-codex/node_modules/.bin/codex"
const PKG = ".cache/npm-codex/node_modules/@openai/codex/package.json"
const NATIVEPKG = `.cache/npm-codex/node_modules/${platformPackage}/package.json`
const NATIVE = `.cache/npm-codex/node_modules/${platformPackage}/vendor/${triple}/bin/codex`
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")
afterEach(() => mock.restore())

function fixture(mode: "dev" | "release" = "dev", body = 'printf "codex-cli 0.166.0\\n"') {
  const base = fs.mkdtempSync(path.join(ROOT, ".cache/runtime-identity-test-")), root = path.join(base, "app"), homeRoot = path.join(base, "homes")
  fs.mkdirSync(root); fs.mkdirSync(homeRoot)
  const write = (rel: string, value: string, executable = false) => {
    const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, value, { mode: executable ? 0o755 : 0o644 })
  }
  for (const name of DEV) write(name, `// synthetic source ${name}\n`)
  write("codex.lock", "runtime=npm:@openai/codex@0.166.0\n")
  write(PKG, JSON.stringify({ name: "@openai/codex", version: "0.166.0", type: "module", optionalDependencies: { [platformPackage]: `npm:@openai/codex@0.166.0-${process.platform}-${process.arch}` } }))
  write(NATIVEPKG, JSON.stringify({ name: "@openai/codex", version: `0.166.0-${process.platform}-${process.arch}`, os: [process.platform], cpu: [process.arch] }))
  write(JS, `#!/usr/bin/env node
import {spawnSync} from 'node:child_process';import{writeFileSync}from'node:fs';import path from'node:path';import{fileURLToPath}from'node:url';
writeFileSync(path.join(process.env.CODEX_HOME,'launcher-pid'),String(process.pid));
const r=spawnSync(path.join(path.dirname(fileURLToPath(import.meta.url)),'../../codex-${process.platform}-${process.arch}/vendor/${triple}/bin/codex'),process.argv.slice(2),{stdio:'inherit',env:process.env});process.exit(r.status??1);
`, true)
  write(NATIVE, `#!/bin/sh
set -eu
[ "$#" = 1 ] && [ "$1" = --version ] || exit 91
[ "$HOME" = "$CODEX_HOME/home" ] || exit 92
grep -q 'plugins = false' "$CODEX_HOME/config.toml" || exit 93
[ -z "\${DEEPSEEK_API_KEY:-}" ] || exit 94
printf x >> "$CODEX_HOME/cli-count"
${body}
`, true)
  fs.mkdirSync(path.dirname(path.join(root, LAUNCH)), { recursive: true })
  if (mode === "dev") fs.symlinkSync("../@openai/codex/bin/codex.js", path.join(root, LAUNCH))
  else {
    write(LAUNCH, `#!/bin/sh\nexec /opt/homebrew/bin/node "$(dirname "$0")/../@openai/codex/bin/codex.js" "$@"\n`, true)
    write("apps/gateway/src/main.js", "// actual synthetic bundle\n")
    write("runtime/bun", "synthetic runtime bytes", true)
    for (const name of ["start.sh", "apps/gateway/hooks/delivery-gate.ts", "apps/gateway/hooks/pretool-guard.ts", "apps/web/dist/index.html", "engine/src/killstata_econometrics_engine/__init__.py"]) write(name, "synthetic asset\n")
    write("engine/requirements.lock", "synthetic==1\n")
    // 发布fixture确实没有TS源，不能靠dev分支冒充通过。
    for (const name of DEV) fs.renameSync(path.join(root, name), path.join(base, name.replaceAll("/", "-")))
    const walk = (dir: string): string[] => fs.readdirSync(dir).flatMap(n => { const f = path.join(dir, n); return fs.lstatSync(f).isDirectory() ? walk(f) : [f] })
    const files = walk(root).map(f => ({ path: path.relative(root, f), size: fs.statSync(f).size, sha256: sha(fs.readFileSync(f)), mode: fs.statSync(f).mode & 0o777 }))
    write("release-manifest.json", JSON.stringify({ schema: "killstata_release", version: 1, platform: process.platform, arch: process.arch, entrypoint: "apps/gateway/src/main.js", bun: { path: "runtime/bun", version: Bun.version }, codex: { path: LAUNCH, version: "0.166.0", platformPackage }, python: { status: "bootstrap_required", requestedVersion: "3.12", requirements: "engine/requirements.lock", requirementsSha256: sha("synthetic==1\n") }, files }))
  }
  const homes = () => fs.readdirSync(homeRoot).map(n => path.join(homeRoot, n)).filter(f => fs.lstatSync(f).isDirectory())
  const count = () => homes().reduce((n, h) => n + (fs.existsSync(path.join(h, "cli-count")) ? fs.readFileSync(path.join(h, "cli-count")).length : 0), 0)
  return { root, homeRoot, base, write, homes, count, probe: createRuntimeIdentityProbe({ root, homeRoot }) }
}

test("dev固定集合真实读取；并发共用一次CLI且metadata不泄路径/secret", async () => {
  const f = fixture(); const before = process.env.DEEPSEEK_API_KEY; process.env.DEEPSEEK_API_KEY = "synthetic-host-secret"
  try {
    expect(f.probe.checkCurrent()).toBe(false)
    const [a, b] = await Promise.all([f.probe.read(), f.probe.read()])
    expect(a).toMatchObject({ availability: "available", mode: "dev_source", codexVersion: "0.166.0", bunVersion: Bun.version })
    expect(a).toEqual(b); expect(f.count()).toBe(1); expect(f.probe.checkCurrent()).toBe(true)
    expect(Object.keys(a).sort()).toEqual(["adapterDigest", "availability", "bunVersion", "codexDigest", "codexVersion", "mode"])
    expect(JSON.stringify(a)).not.toContain(f.root); expect(JSON.stringify(a)).not.toContain("synthetic-host-secret")
    if (a.availability === "available") a.adapterDigest = "changed"
    expect(await f.probe.read()).toEqual(b); expect(f.count()).toBe(1)
  } finally { if (before === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = before }
})
test("release只实际bundle，无TS仍通过，后续其它已核资产变化也失效", async () => {
  const f = fixture("release"); expect(fs.existsSync(path.join(f.root, DEV[0]!))).toBe(false)
  const value = await f.probe.read(); expect(value).toMatchObject({ availability: "available", mode: "release_bundle", codexVersion: "0.166.0" })
  expect(f.count()).toBe(1)
  f.write("apps/web/dist/index.html", "changed")
  expect(f.probe.checkCurrent()).toBe(false); expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: "assets_changed" })
})
test("摘要不混物理路径/stat；同字节不同root结果相同", async () => {
  const a = fixture(), b = fixture(), first = await a.probe.read(), second = await b.probe.read()
  expect(first).toEqual(second); expect(first.availability).toBe("available")
})
test("缺固定文件/native/坏包声明拒绝且初次失败缓存，不补文件重跑", async () => {
  for (const rel of [DEV[0]!, "apps/gateway/src/runtime-identity.ts", NATIVE, PKG]) {
    const f = fixture(); fs.renameSync(path.join(f.root, rel), path.join(f.base, "preserved"))
    const first = await f.probe.read(); expect(first.availability).toBe("unavailable"); expect(f.count()).toBe(0)
    fs.renameSync(path.join(f.base, "preserved"), path.join(f.root, rel)); expect(await f.probe.read()).toEqual(first); expect(f.count()).toBe(0)
  }
})
test("坏manifest不能转dev；release链接/声明hash错误确实拒绝", async () => {
  const bad = fixture("release"); bad.write("release-manifest.json", "{bad"); expect((await bad.probe.read()).availability).toBe("unavailable"); expect(bad.count()).toBe(0)
  const linked = fixture("release"); fs.renameSync(path.join(linked.root, NATIVE), path.join(linked.base, "native")); fs.symlinkSync(path.join(linked.base, "native"), path.join(linked.root, NATIVE)); expect((await linked.probe.read()).availability).toBe("unavailable")
  const changed = fixture("release"); changed.write("apps/gateway/src/main.js", "changed without manifest"); expect((await changed.probe.read()).availability).toBe("unavailable")
})
test("dev launcher仅接受规范JS symlink，不允许外部目标或源码链接", async () => {
  const f = fixture(); fs.renameSync(path.join(f.root, LAUNCH), path.join(f.base, "shim")); fs.symlinkSync("/bin/echo", path.join(f.root, LAUNCH))
  expect((await f.probe.read()).availability).toBe("unavailable"); expect(f.count()).toBe(0)
  const s = fixture(); fs.renameSync(path.join(s.root, DEV[0]!), path.join(s.base, "source")); fs.symlinkSync(path.join(s.base, "source"), path.join(s.root, DEV[0]!)); expect((await s.probe.read()).availability).toBe("unavailable")
})
for (const change of ["write", "replace", "move"] as const) test(`捕获后${change}再恢复仍永久unavailable，CLI不重跑`, async () => {
  const f = fixture(), rel = DEV[0]!, full = path.join(f.root, rel), original = fs.readFileSync(full)
  expect((await f.probe.read()).availability).toBe("available")
  if (change === "write") fs.writeFileSync(full, "changed")
  else { fs.renameSync(full, full + ".preserved"); if (change === "replace") f.write(rel, original.toString()) }
  expect(f.probe.checkCurrent()).toBe(false)
  if (change === "write") fs.writeFileSync(full, original)
  else { if (fs.existsSync(full)) fs.renameSync(full, full + ".replacement"); fs.renameSync(full + ".preserved", full) }
  expect(f.probe.checkCurrent()).toBe(false); expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: "assets_changed" }); expect(f.count()).toBe(1)
})
test("预检读取期间尚未读到的文件变更不能混版", async () => {
  const f = fixture(), original = fs.readSync as (...args: any[]) => number; let changed = false
  spyOn(fs, "readSync").mockImplementation((...args: any[]) => { const n = original(...args); if (!changed && n > 0) { changed = true; f.write(DEV[0]!, "interposed write") } return n })
  expect((await f.probe.read()).availability).toBe("unavailable"); expect(changed).toBe(true)
})
test("CLI执行期间改写已捕获文件，完成时也不能available", async () => {
  const f = fixture("dev", 'printf "changed during CLI" > packages/model-adapter/src/server.ts\nprintf "codex-cli 0.166.0\\n"')
  expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: "assets_changed" }); expect(f.count()).toBe(1)
})
for (const [body, reason] of [["exit 7", "cli_failed"], ['printf "codex-cli 9.9.9\\n"', "cli_output_invalid"], ['printf "codex-cli 0.166.0\\nextra\\n"', "cli_output_invalid"], ['head -c 4097 /dev/zero', "cli_output_limit"], ['head -c 2048 /dev/zero; head -c 2049 /dev/zero >&2', "cli_output_limit"]] as const) test(`CLI失败有限返回${reason}并缓存`, async () => {
  const f = fixture("dev", body)
  expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: reason }); expect(f.probe.checkCurrent()).toBe(false)
  expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: reason }); expect(f.count()).toBe(1)
})
test("10秒超时清理自有进程组，不泄漏launcher/后代", async () => {
  const f = fixture("dev", "trap '' TERM\nsleep 30")
  expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: "cli_timeout" })
  expect(f.count()).toBe(1)
  const pid = Number(fs.readFileSync(path.join(f.homes()[0]!, "launcher-pid"), "utf8"))
  expect(processGroupRunning(pid)).toBe(false)
}, 20000)
test("缺Node PATH只让预检不可用，不改宿主PATH或反复调用", async () => {
  const f = fixture(), saved = process.env.PATH; process.env.PATH = "/usr/bin:/bin"
  try { expect((await f.probe.read()).availability).toBe("unavailable"); expect(f.probe.checkCurrent()).toBe(false); expect(process.env.PATH).toBe("/usr/bin:/bin") }
  finally { process.env.PATH = saved }
  expect((await f.probe.read()).availability).toBe("unavailable")
})
test("launcher执行失败返回有限失败，不留下未处理spawn错误", async () => {
  const f = fixture(); fs.chmodSync(path.join(f.root, JS), 0o644)
  expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: "cli_failed" })
  expect(f.count()).toBe(0); expect(f.probe.checkCurrent()).toBe(false)
})

for (const name of ["probe-target", "settings", "providers", "gateway-experiment", "workspaces", "execution-snapshot", "instruction-snapshots", "data-dictionary", "data-dictionary-tool", "execution-plan", "managed-inputs", "managed-approval", "data-changes", "data-change-card", "ledger", "managed-code", "managed-run", "managed-delivery", "managed-repro", "delivery", "repro", "reports", "portable-repro", "report-renderer", "report-portable-repro", "research-state", "answer-receipts", "interaction-body", "data-profile", "dictionary-service", "verifications", "verification-report"]) test(`固定Target来源${name}缺失或捕获后改写都使运行身份失效`, async () => {
  const rel = `apps/gateway/src/${name}.ts`, missing = fixture()
  fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-target-source"))
  expect((await missing.probe.read()).availability).toBe("unavailable"); expect(missing.count()).toBe(0)
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "// changed Target source\n"); expect(changed.probe.checkCurrent()).toBe(false)
  expect((await changed.probe.read()).availability).toBe("unavailable"); expect(changed.count()).toBe(1)
}, 20000)

test("DEV包含私有路径来源，缺失或改写workspaces即失效", async () => {
  const rel = "apps/gateway/src/workspaces.ts", missing = fixture()
  fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-workspaces"))
  expect((await missing.probe.read()).availability).toBe("unavailable"); expect(missing.count()).toBe(0)
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "// changed private paths\n"); expect(changed.probe.checkCurrent()).toBe(false)
})

test("DEV包含报告运行时文件名契约，缺失或改写即失效", async () => {
  const rel = "packages/contract/src/report.ts", missing = fixture()
  fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-report-contract"))
  expect((await missing.probe.read()).availability).toBe("unavailable"); expect(missing.count()).toBe(0)
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "// changed report filenames\n"); expect(changed.probe.checkCurrent()).toBe(false)
})

for (const rel of ["packages/contract/src/portable-repro.ts", "config/portable-main.py", "config/portable-repro.py"]) test(`离线复现来源${rel}缺失或改写即失效`, async () => {
  const missing = fixture()
  fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-portable-source"))
  expect((await missing.probe.read()).availability).toBe("unavailable"); expect(missing.count()).toBe(0)
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "# changed portable source\n"); expect(changed.probe.checkCurrent()).toBe(false)
})

test("研究事实运行时契约缺失或改写会使身份失效", async () => {
  const rel = "packages/contract/src/research-state.ts", missing = fixture()
  fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-state-contract"))
  expect((await missing.probe.read()).availability).toBe("unavailable"); expect(missing.count()).toBe(0)
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "// changed research state contract\n"); expect(changed.probe.checkCurrent()).toBe(false)
})

test("DEV包含实际probe工厂，缺失或改写probe-worker即失效", async () => {
  const rel = "apps/gateway/src/probe-worker.ts", missing = fixture()
  fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-probe-worker"))
  expect((await missing.probe.read()).availability).toBe("unavailable"); expect(missing.count()).toBe(0)
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "// changed probe factory\n"); expect(changed.probe.checkCurrent()).toBe(false)
})

for (const rel of ["apps/gateway/src/branch-workspace.ts", "apps/gateway/src/branch-source.ts", "apps/gateway/src/research-branches.ts", "packages/contract/src/research-branch.ts"]) test(`分支来源${rel}缺失或改写使身份失效`, async () => {
  const missing = fixture()
  fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-branch-source"))
  expect((await missing.probe.read()).availability).toBe("unavailable"); expect(missing.count()).toBe(0)
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "// changed branch source\n"); expect(changed.probe.checkCurrent()).toBe(false)
})

for (const rel of ["prefix-cache", "managed-source", "branch-comparison", "branch-comparison-model", "method-packages", "method-package-service", "method-package-http"].map(n => `apps/gateway/src/${n}.ts`).concat("packages/contract/src/method-package.ts")) test(`本地方法与增量来源${rel}缺失或改写使身份失效`, async () => {
  const missing = fixture()
  fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-method-source"))
  expect((await missing.probe.read()).availability).toBe("unavailable"); expect(missing.count()).toBe(0)
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "// changed package source\n"); expect(changed.probe.checkCurrent()).toBe(false)
})

for (const rel of ["apps/gateway/src/method-check-worker.ts", "apps/gateway/src/method-check-records.ts", "apps/gateway/src/method-package-checks.ts", "config/method-self-check.py"]) test(`方法自检来源${rel}缺失或改写使身份失效`, async () => {
  const missing = fixture()
  fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-method-check-source"))
  expect((await missing.probe.read()).availability).toBe("unavailable"); expect(missing.count()).toBe(0)
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "# changed method check source\n"); expect(changed.probe.checkCurrent()).toBe(false)
})

for (const rel of ["packages/contract/src/arci.ts", "packages/contract/src/execution-plan.ts"]) test(`AR-F执行契约来源${rel}缺失或改写使身份失效`, async () => {
  const missing = fixture(); fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-arci-contract"))
  expect((await missing.probe.read()).availability).toBe("unavailable"); expect(missing.count()).toBe(0)
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "// changed AR-F contract\n"); expect(changed.probe.checkCurrent()).toBe(false)
})

test("DEV绑定候选代码快照实现，缺失或改写不能保留运行身份", async () => {
  const rel = "apps/gateway/src/candidate-code.ts", missing = fixture()
  fs.renameSync(path.join(missing.root, rel), path.join(missing.base, "preserved-candidate-code"))
  expect((await missing.probe.read()).availability).toBe("unavailable")
  const changed = fixture(); expect((await changed.probe.read()).availability).toBe("available")
  changed.write(rel, "// changed candidate snapshot source\n")
  expect(changed.probe.checkCurrent()).toBe(false)
})

for (const rel of ["apps/gateway/src/candidate-run.ts", "apps/gateway/src/arci-comparison.ts", "config/method-run.py", "engine/src/killstata_econometrics_engine/candidate_input.py"]) test(`E2候选执行来源固定 ${rel}`, async () => {
  const f = fixture(); expect((await f.probe.read()).availability).toBe("available")
  f.write(rel, "# changed E2 implementation\n")
  expect(f.probe.checkCurrent()).toBe(false)
})

test("runtimeIdentityAssetsFor 正确解析 win32 x64/arm64 资产路径与 release chain", () => {
  const winX64Dev = runtimeIdentityAssetsFor("win32", "x64", false)
  expect(winX64Dev.platformPackage).toBe("@openai/codex-win32-x64")
  expect(winX64Dev.triple).toBe("x86_64-pc-windows-msvc")
  expect(winX64Dev.native).toBe(".cache/npm-codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe")
  expect(winX64Dev.chain).not.toContain(LAUNCH)
  expect(winX64Dev.chain).not.toContain("runtime/bun.exe")

  const winArmRelease = runtimeIdentityAssetsFor("win32", "arm64", true)
  expect(winArmRelease.triple).toBe("aarch64-pc-windows-msvc")
  expect(winArmRelease.native).toBe(".cache/npm-codex/node_modules/@openai/codex-win32-arm64/vendor/aarch64-pc-windows-msvc/bin/codex.exe")
  expect(winArmRelease.chain).toContain("runtime/bun.exe")
  expect(winArmRelease.chain).not.toContain(LAUNCH)
})

test("DEV 包含 file-safety.ts 且 home() 拒绝 homeRoot 位于 root 之内", async () => {
  const f = fixture()
  expect((await f.probe.read()).availability).toBe("available")
  f.write("apps/gateway/src/lib/file-safety.ts", "// changed file-safety\n")
  expect(f.probe.checkCurrent()).toBe(false)
  expect(await f.probe.read()).toEqual({ availability: "unavailable", reasonCode: "assets_changed" })

  const nestedHome = path.join(f.root, "nested-home")
  fs.mkdirSync(nestedHome, { recursive: true })
  const badProbe = createRuntimeIdentityProbe({ root: f.root, homeRoot: nestedHome })
  expect(await badProbe.read()).toEqual({ availability: "unavailable", reasonCode: "assets_unavailable" })
})
