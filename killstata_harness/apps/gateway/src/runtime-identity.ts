// 当前磁盘代码/CLI的有限观测；不是签名或已执行代码认证，也不阻断普通研究。
import { spawn } from "node:child_process"
import { createHash, type Hash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readlinkSync, readSync, realpathSync, writeFileSync, type BigIntStats } from "node:fs"
import path from "node:path"
import { codexLauncherPath, codexProcessEnv } from "../../../packages/codex-client/src/identity"
import { processGroupRunning, stopProcessGroup } from "../../../packages/launcher/src/process-group"
import { verifyRelease } from "../../../scripts/release-manifest"
import { killDescendantProcess } from "./circuit"
import { isPathInside } from "./local-files"

type Reason = "assets_unavailable" | "assets_changed" | "unsupported_platform" | "cli_failed" | "cli_output_invalid" | "cli_output_limit" | "cli_timeout" | "cleanup_unconfirmed"
export type RuntimeIdentity = { availability: "available"; mode: "dev_source" | "release_bundle"; adapterDigest: string; codexDigest: string; codexVersion: string; bunVersion: string } | { availability: "unavailable"; reasonCode: Reason }
export const DEV = [
  "apps/gateway/src/observations.ts",
  "apps/gateway/src/lib/builtin-mcp-base.ts",
  "apps/gateway/src/lib/dynamic-profile-match.ts",
  "apps/gateway/src/lib/file-safety.ts",
  "apps/gateway/src/diagnostics.ts", "apps/gateway/src/diagnostics-http.ts", "apps/gateway/src/usage.ts",
  ...["capabilities", "capability-controller", "capability-http", "http"].map(n => `apps/gateway/src/${n}.ts`),
  ...["audit-review", "context", "inputs", "mcp-skills", "migration-replication", "reports", "settings", "spec-curve", "studio-features", "workspaces"].map(n => `apps/gateway/src/routes/${n}.ts`),
  ...["server", "translate", "translate-anthropic", "accounting", "index", "stream", "stream-anthropic", "usage"].map(n => `packages/model-adapter/src/${n}.ts`),
  ...["rpc", "identity", "catalog", "profile"].map(n => `packages/codex-client/src/${n}.ts`),
  ...["worker", "worker-notices", "worker-telemetry", "worker-tool-specs", "codex-home", "runtime-identity", "probe-target", "settings", "providers", "gateway-experiment", "workspaces", "probe-worker", "execution-snapshot", "instruction-snapshots", "data-dictionary", "data-dictionary-tool", "execution-plan", "managed-inputs", "managed-approval", "data-changes", "data-change-card", "ledger", "ledger-helpers", "managed-code", "managed-run", "managed-delivery", "managed-repro", "delivery", "repro", "reports", "portable-repro", "report-renderer", "report-portable-repro", "research-state", "answer-receipts", "interaction-body", "data-profile", "dictionary-service", "verifications", "verification-report"].map(n => `apps/gateway/src/${n}.ts`),
  ...["branch-workspace", "branch-source", "research-branches"].map(n => `apps/gateway/src/${n}.ts`),
  ...["prefix-cache", "managed-source", "branch-comparison", "branch-comparison-model", "method-packages", "method-package-service", "method-package-http"].map(n => `apps/gateway/src/${n}.ts`),
  ...["fs-helpers", "scaffold", "secret-expr-mul", "secret-expr-ops", "secret-expr-val", "secret-fstring-stack", "secret-layer-code", "secret-layer-helpers", "secret-layer-scan", "secret-layer-state", "secret-lexical", "secret-rhs-delim", "secret-rhs-eval", "secret-rhs-frames", "secret-rhs-lexer", "secret-rhs-operand", "secret-rhs-reduce", "secret-rhs-reduce-arith", "secret-string-decode", "secret-types", "shared", "win-path-redact"].map(n => `apps/gateway/src/method-packages/${n}.ts`),
  ...["method-check-worker", "method-check-records", "method-package-checks", "candidate-code", "candidate-run", "arci-comparison"].map(n => `apps/gateway/src/${n}.ts`),
  ...["approval-policy", "auto-title", "bindings", "causal-dag", "circuit", "config", "conventions", "data-editor-audit", "decision-reference-http", "decision-reference-scope", "decision-references", "delivery-diff", "env", "evidence-matrix", "gate", "gate-rule", "identification-audit", "inputs-read", "local-files", "main", "mcp-local-sources", "mcp-registry", "method-ar-f-oracle", "network-storage", "outcomes", "panel-key-precheck", "plans", "pretool-rule", "preview", "protocol-coverage", "provider-usage", "python-runtime", "r-mcp", "readonly-python-pool", "recipe-capsule", "redact", "referee-simulator", "repro-cache", "research-briefing", "research-inspect", "research-inspect-catalog", "research-packages", "research-report-tool", "results", "resume-hint", "sample-flow-appendix", "script-preflight", "skills-registry", "spec-curve-service", "speculative-prefetch", "stata-mcp", "statspai-caveats", "statspai-tiers", "table1-service", "thread-profiles", "typography", "verifiable-review-html", "workspace-file-actions", "workspace-search", "workspace-watcher"].map(n => `apps/gateway/src/${n}.ts`),
  ...["arci", "data-dictionary", "data-profile", "diagnostics", "execution-plan", "index", "method-package", "portable-repro", "report", "research-branch", "research-state", "verification"].map(n => `packages/contract/src/${n}.ts`),
  "config/method-self-check.py", "config/method-run.py", "engine/src/killstata_econometrics_engine/candidate_input.py",
  "config/model-catalog.template.json", "config/compact-prompt.md", "config/portable-main.py", "config/portable-repro.py",
] as const
const DEV_SET: ReadonlySet<string> = new Set(DEV)
const LAUNCH = ".cache/npm-codex/node_modules/.bin/codex", JS = ".cache/npm-codex/node_modules/@openai/codex/bin/codex.js", PKG = ".cache/npm-codex/node_modules/@openai/codex/package.json"
const MAX_ASSET = 1024 ** 3, MAX_MANIFEST = 4 * 1024 ** 2, MAX_META = 1024 ** 2
class Failure extends Error { constructor(readonly reason: Reason) { super(reason) } }
function fail(reason: Reason): never { throw new Failure(reason) }
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const relative = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 1000 && !/[\\\x00-\x1f]/.test(v) && !path.isAbsolute(v) && v.split("/").every(p => p && p !== "." && p !== "..")
const stamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mode, s.nlink, s.mtimeNs, s.ctimeNs].map(String).join(":")
const directoryStamp = (s: BigIntStats) => [s.dev, s.ino, s.mode].map(String).join(":")
const decode = (b: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(b)

export function runtimeIdentityAssetsFor(platform: NodeJS.Platform, arch: string, release: boolean) {
  const platformPackage = `@openai/codex-${platform}-${arch}`
  const nativePkg = `.cache/npm-codex/node_modules/${platformPackage}/package.json`
  const triple = `${arch === "arm64" ? "aarch64" : "x86_64"}-${platform === "darwin" ? "apple-darwin" : platform === "win32" ? "pc-windows-msvc" : "unknown-linux-musl"}`
  const native = `.cache/npm-codex/node_modules/${platformPackage}/vendor/${triple}/bin/${platform === "win32" ? "codex.exe" : "codex"}`
  const bunRel = platform === "win32" ? "runtime/bun.exe" : "runtime/bun"
  const chain = platform === "win32"
    ? [native, JS, "codex.lock", PKG, nativePkg, ...(release ? [bunRel] : [])]
    : [LAUNCH, JS, native, "codex.lock", PKG, nativePkg, ...(release ? [bunRel] : [])]
  return { platformPackage, nativePkg, triple, native, bunRel, chain }
}

const winPidAlive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
async function stopWinChild(pid: number | undefined, closed: Promise<{ code: number | null }>): Promise<void> {
  if (pid && Number.isSafeInteger(pid) && pid > 0) killDescendantProcess(pid)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      closed,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("win child stop timeout")), 3000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  if (pid && winPidAlive(pid)) throw new Error("cleanup_unconfirmed")
}

/** 一个实例对应一个Gateway boot；失败/变化不会在旧进程内重新认新代码。 */
export function createRuntimeIdentityProbe(options: { root: string; homeRoot: string }) {
  let state: RuntimeIdentity | undefined, pending: Promise<void> | undefined, capturedPath = ""
  const files = new Map<string, { value: string; link?: string }>(), directories = new Map<string, string>()
  let root = "", homeRoot = ""
  try { root = path.resolve(options.root); homeRoot = path.resolve(options.homeRoot) } catch { state = { availability: "unavailable", reasonCode: "assets_unavailable" } }
  const unavailable = (reasonCode: Reason) => state = { availability: "unavailable", reasonCode }
  function parents(filename: string) {
    const rel = path.relative(root, filename).split(path.sep).join("/")
    if (rel && !relative(rel)) fail("assets_unavailable")
    let cursor = root
    for (const segment of ["", ...rel.split("/").slice(0, -1)]) {
      if (segment) cursor = path.join(cursor, segment)
      const stat = lstatSync(cursor, { bigint: true })
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail("assets_unavailable")
      const value = directoryStamp(stat), previous = directories.get(cursor)
      if (previous !== undefined && previous !== value) fail("assets_changed")
      directories.set(cursor, value)
    }
  }
  function current() {
    try {
      if ((process.env.PATH ?? "") !== capturedPath) return false
      for (const [filename, value] of directories) {
        const stat = lstatSync(filename, { bigint: true })
        if (!stat.isDirectory() || stat.isSymbolicLink() || directoryStamp(stat) !== value) return false
      }
      for (const [filename, old] of files) {
        const stat = lstatSync(filename, { bigint: true })
        if (stamp(stat) !== old.value || old.link !== undefined && (!stat.isSymbolicLink() || readlinkSync(filename) !== old.link)) return false
      }
      return true
    } catch { return false }
  }
  function asset(rel: string, group?: Hash, metadata = false, limit = MAX_ASSET) {
    if (!relative(rel)) fail("assets_unavailable")
    const filename = path.join(root, rel); parents(filename)
    const initial = lstatSync(filename, { bigint: true })
    if (!initial.isFile() || initial.isSymbolicLink() || initial.size > BigInt(limit)) fail("assets_unavailable")
    const observed = files.get(filename)
    if (observed && (observed.link !== undefined || observed.value !== stamp(initial))) fail("assets_changed")
    let fd: number | undefined
    try {
      fd = openSync(filename, (constants.O_RDONLY ?? 0) | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      const before = fstatSync(fd, { bigint: true })
      if (!before.isFile() || stamp(before) !== stamp(initial)) fail("assets_changed")
      const hash = createHash("sha256"), chunks: Buffer[] = [], block = Buffer.alloc(65536); let size = 0
      group?.update(JSON.stringify([rel, before.size.toString()]) + "\0")
      for (;;) {
        const length = readSync(fd, block, 0, block.length, size)
        if (!length) break
        size += length
        if (size > limit || BigInt(size) > before.size) fail("assets_changed")
        const chunk = block.subarray(0, length); hash.update(chunk); group?.update(chunk)
        if (metadata) chunks.push(Buffer.from(chunk))
      }
      const after = fstatSync(fd, { bigint: true }), now = lstatSync(filename, { bigint: true })
      if (BigInt(size) !== before.size || stamp(before) !== stamp(after) || stamp(after) !== stamp(now) || !now.isFile() || now.isSymbolicLink()) fail("assets_changed")
      files.set(filename, { value: stamp(after) }); group?.update("\0")
      return { sha256: hash.digest("hex"), bytes: metadata ? Buffer.concat(chunks) : undefined }
    } finally { if (fd !== undefined) closeSync(fd) }
  }
  function launcherLink(group: Hash) {
    const filename = codexLauncherPath(root); parents(filename)
    const initial = lstatSync(filename, { bigint: true })
    const observed = files.get(filename)
    if (observed && observed.value !== stamp(initial)) fail("assets_changed")
    if (!initial.isSymbolicLink()) { asset(LAUNCH, group); return }
    const link = readlinkSync(filename), target = path.join(root, JS)
    if (realpathSync(filename) !== target || realpathSync(target) !== target) fail("assets_unavailable")
    if (stamp(lstatSync(filename, { bigint: true })) !== stamp(initial) || readlinkSync(filename) !== link) fail("assets_changed")
    files.set(filename, { value: stamp(initial), link }); group.update(JSON.stringify([LAUNCH, "alias", JS]) + "\0")
  }
  // 先固定整批stat，避免较晚读取的文件在同一次预检中悄悄换版。
  function stage(names: string[], allowLauncherLink = false) {
    for (const name of names) {
      if (!relative(name)) fail("assets_unavailable")
      const filename = path.join(root, name); parents(filename)
      const stat = lstatSync(filename, { bigint: true })
      if (allowLauncherLink && name === LAUNCH && stat.isSymbolicLink()) {
        const target = path.join(root, JS)
        if (realpathSync(filename) !== target || realpathSync(target) !== target) fail("assets_unavailable")
        files.set(filename, { value: stamp(stat), link: readlinkSync(filename) })
      } else {
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BigInt(MAX_ASSET)) fail("assets_unavailable")
        files.set(filename, { value: stamp(stat) })
      }
    }
  }
  function home() {
    if (!root || !homeRoot || isPathInside(homeRoot, root)) fail("assets_unavailable")
    let cursor = path.parse(homeRoot).root
    for (const segment of homeRoot.slice(cursor.length).split(path.sep)) {
      cursor = path.join(cursor, segment)
      let stat
      try { stat = lstatSync(cursor) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; mkdirSync(cursor, { mode: 0o700 }); stat = lstatSync(cursor) }
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail("assets_unavailable")
    }
    const dir = mkdtempSync(path.join(homeRoot, "identity-")); mkdirSync(path.join(dir, "home"), { mode: 0o700 })
    writeFileSync(path.join(dir, "config.toml"), "[agents]\nenabled = false\n[features]\nplugins = false\napps = false\nmemories = false\n[skills.bundled]\nenabled = false\n", { mode: 0o600 })
    return dir
  }
  async function cli(expected: string) {
    const dir = home(), child = spawn(codexLauncherPath(root), ["--version"], { cwd: root, env: codexProcessEnv(dir), detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    let bytes = 0, stdout = "", failure: Reason | undefined, stopping: Promise<void> | undefined, cleanupFailed = false
    let resolveClosed!: (value: { code: number | null }) => void, resolveUncertain!: (value: null) => void
    const closed = new Promise<{ code: number | null }>(r => resolveClosed = r), uncertain = new Promise<null>(r => resolveUncertain = r)
    const stop = () => stopping ??= (process.platform === "win32" ? stopWinChild(child.pid, closed) : stopProcessGroup(child.pid, closed)).catch(() => { cleanupFailed = true; resolveUncertain(null) })
    const abort = (reason: Reason) => { failure ??= reason; void stop() }
    const timer = setTimeout(() => abort("cli_timeout"), 10000)
    child.stdout.on("data", chunk => { bytes += chunk.length; if (bytes > 4096) abort("cli_output_limit"); else stdout += chunk.toString() })
    child.stderr.on("data", chunk => { bytes += chunk.length; if (bytes > 4096) abort("cli_output_limit") })
    child.once("error", () => abort("cli_failed")); child.once("close", code => resolveClosed({ code }))
    const result = await Promise.race([closed, uncertain]); clearTimeout(timer)
    if (result === null) fail("cleanup_unconfirmed")
    const isRunning = (pid: number) => process.platform === "win32" ? winPidAlive(pid) : processGroupRunning(pid)
    try { if (stopping) await stopping; else if (child.pid && isRunning(child.pid)) await stop() } catch { cleanupFailed = true }
    if (cleanupFailed) fail("cleanup_unconfirmed")
    if (failure) fail(failure)
    if (result.code !== 0) fail("cli_failed")
    const match = /^codex-cli ([0-9]+\.[0-9]+\.[0-9]+)$/.exec(stdout.trim())
    if (!match || match[1] !== expected) fail("cli_output_invalid")
  }
  async function capture() {
    try {
      if (state) return
      if (!["darwin", "linux", "win32"].includes(process.platform) || !["arm64", "x64"].includes(process.arch)) fail("unsupported_platform")
      capturedPath = process.env.PATH ?? ""
      const bunVersion = process.versions.bun
      if (typeof bunVersion !== "string" || !bunVersion) fail("assets_unavailable")
      let release = false
      try { lstatSync(path.join(root, "release-manifest.json")); release = true } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
      const { platformPackage, nativePkg, chain } = runtimeIdentityAssetsFor(process.platform, process.arch, release)
      const mode = release ? "release_bundle" : "dev_source", adapter = createHash("sha256").update(mode + "\0adapter\0"), codex = createHash("sha256").update(mode + "\0codex\0")
      const metadata = new Map<string, Buffer>(), metaNames = ["codex.lock", PKG, nativePkg]
      let manifest: Awaited<ReturnType<typeof verifyRelease>> | undefined
      if (release) {
        const preliminary = JSON.parse(decode(asset("release-manifest.json", undefined, true, MAX_MANIFEST).bytes!))
        if (!object(preliminary) || !Array.isArray(preliminary.files) || preliminary.files.length > 4096 || preliminary.files.some((f: any) => !object(f) || !relative(f.path) || !Number.isSafeInteger(f.size) || f.size < 0 || f.size > MAX_ASSET) || preliminary.files.reduce((n: number, f: any) => n + f.size, 0) > 4 * MAX_ASSET) fail("assets_unavailable")
        stage(preliminary.files.map((f: any) => f.path))
        manifest = await verifyRelease(root)
        if (manifest.platform !== process.platform || manifest.arch !== process.arch || manifest.bun.version !== bunVersion || JSON.stringify(manifest) !== JSON.stringify(preliminary)) fail("assets_unavailable")
        for (const name of chain) if (!manifest.files.some(f => f.path === name)) fail("assets_unavailable")
        for (const entry of [...manifest.files].sort((a, b) => a.path.localeCompare(b.path))) {
          const isMeta = metaNames.includes(entry.path), value = asset(entry.path, entry.path === manifest.entrypoint ? adapter : chain.includes(entry.path) ? codex : undefined, isMeta, isMeta ? MAX_META : MAX_ASSET)
          if (value.sha256 !== entry.sha256) fail("assets_changed")
          if (value.bytes) metadata.set(entry.path, value.bytes)
        }
      } else {
        stage([...DEV, ...chain], process.platform !== "win32")
        for (const name of [...new Set([...DEV, ...chain])].sort()) {
          if (name === LAUNCH && process.platform !== "win32") { launcherLink(codex); continue }
          const isMeta = metaNames.includes(name), inDev = DEV_SET.has(name), value = asset(name, inDev ? adapter : codex, isMeta, isMeta ? MAX_META : inDev ? 16 * 1024 ** 2 : MAX_ASSET)
          if (value.bytes) metadata.set(name, value.bytes)
        }
      }
      const locks = [...decode(metadata.get("codex.lock")!).matchAll(/^runtime=npm:@openai\/codex@([0-9]+\.[0-9]+\.[0-9]+)$/gm)], version = locks.length === 1 ? locks[0]![1] : undefined
      const pkg = JSON.parse(decode(metadata.get(PKG)!)), npkg = JSON.parse(decode(metadata.get(nativePkg)!))
      if (!version || !object(pkg) || pkg.name !== "@openai/codex" || pkg.version !== version || pkg.optionalDependencies?.[platformPackage] !== `npm:@openai/codex@${version}-${process.platform}-${process.arch}` || !object(npkg) || npkg.name !== "@openai/codex" || npkg.version !== `${version}-${process.platform}-${process.arch}` || JSON.stringify(npkg.os) !== JSON.stringify([process.platform]) || JSON.stringify(npkg.cpu) !== JSON.stringify([process.arch])) fail("assets_unavailable")
      if (!current()) fail("assets_changed")
      await cli(version)
      if (!current()) fail("assets_changed")
      state = { availability: "available", mode, adapterDigest: adapter.digest("hex"), codexDigest: codex.digest("hex"), codexVersion: version, bunVersion }
    } catch (error) { unavailable(error instanceof Failure ? error.reason : "assets_unavailable") }
  }
  function checkCurrent() {
    if (state?.availability !== "available") return false
    if (!current()) { unavailable("assets_changed"); return false }
    return true
  }
  return {
    async read(): Promise<RuntimeIdentity> { pending ??= capture(); await pending; checkCurrent(); return { ...state! } },
    checkCurrent,
  }
}
