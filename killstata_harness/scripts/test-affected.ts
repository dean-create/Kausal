/**
 * 变更影响域测试调度器：扫描 apps/packages/scripts/engine 静态 import/from 依赖构建反向依赖图，
 * 基于 git diff --name-only HEAD 或 --files 计算受影响的 TS/Python 测试集合，支持 --dry-run 与 --run。
 */
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { pythonBin } from "../apps/gateway/src/env"

export type DependencyGraph = {
  files: Set<string>
  forwardDeps: Map<string, Set<string>>
  reverseDeps: Map<string, Set<string>>
}

export type AffectedTestsResult = {
  changedFiles: string[]
  tsTests: string[]
  pyTests: string[]
  visitedFiles: string[]
}

const SCAN_ROOTS = ["apps", "packages", "scripts", "engine"] as const
const SKIP_DIRS = new Set(["node_modules", "__pycache__", "dist", ".cache", ".venv", ".pytest_cache", "build"])
const TS_EXTS = [".ts", ".tsx", ".mts", ".js", ".mjs"] as const
const PY_PKG_PREFIX = "killstata_econometrics_engine"
const PY_SRC_ROOT = `engine/src/${PY_PKG_PREFIX}`

function toPosix(p: string): string {
  return p.split(path.sep).join("/")
}

function walkSourceFiles(harnessRoot: string): string[] {
  const out: string[] = []
  const visit = (dir: string) => {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name) || name.startsWith(".")) continue
      const full = path.join(dir, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) visit(full)
      else if (/\.(?:ts|tsx|mts|js|mjs|py)$/.test(name)) {
        out.push(toPosix(path.relative(harnessRoot, full)))
      }
    }
  }
  for (const sub of SCAN_ROOTS) visit(path.join(harnessRoot, sub))
  return out.sort()
}

export function isTsTestFile(rel: string): boolean {
  return /\.(?:test|spec)\.(?:ts|tsx|mts|js|mjs)$/.test(rel)
}

export function isPyTestFile(rel: string): boolean {
  if (!rel.endsWith(".py")) return false
  const base = path.posix.basename(rel)
  return base.startsWith("test_") || base.endsWith("_test.py")
}

function resolveTsSpecifier(fromRel: string, spec: string, knownFiles: Set<string>): string | null {
  if (!spec.startsWith(".")) return null
  const baseDir = path.posix.dirname(fromRel)
  const raw = path.posix.normalize(path.posix.join(baseDir, spec))
  const candidates: string[] = []
  if (knownFiles.has(raw)) return raw
  const withoutJs = raw.replace(/\.(?:js|mjs|cjs)$/, "")
  for (const ext of TS_EXTS) {
    candidates.push(`${raw}${ext}`)
    if (withoutJs !== raw) candidates.push(`${withoutJs}${ext}`)
  }
  for (const ext of TS_EXTS) candidates.push(`${raw}/index${ext}`)
  for (const cand of candidates) {
    if (knownFiles.has(cand)) return cand
  }
  return null
}

function extractTsSpecifiers(content: string): string[] {
  const specs: string[] = []
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g,
  ]
  for (const re of patterns) {
    for (const m of content.matchAll(re)) {
      if (m[1]) specs.push(m[1])
    }
  }
  return specs
}

function resolvePyModule(modPath: string, knownFiles: Set<string>): string | null {
  const clean = modPath.replace(/\.+$/, "")
  if (!clean) return null
  const parts = clean.split(".")
  if (parts[0] === PY_PKG_PREFIX) {
    const rest = parts.slice(1).join("/")
    const base = rest ? `${PY_SRC_ROOT}/${rest}` : PY_SRC_ROOT
    if (knownFiles.has(`${base}.py`)) return `${base}.py`
    if (knownFiles.has(`${base}/__init__.py`)) return `${base}/__init__.py`
    if (parts.length > 2) {
      const parent = `${PY_SRC_ROOT}/${parts.slice(1, -1).join("/")}`
      if (knownFiles.has(`${parent}.py`)) return `${parent}.py`
      if (knownFiles.has(`${parent}/__init__.py`)) return `${parent}/__init__.py`
    }
  }
  return null
}

function extractPyDeps(fromRel: string, content: string, knownFiles: Set<string>): string[] {
  const deps = new Set<string>()
  const fromDir = path.posix.dirname(fromRel)
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const fromMatch = /^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z0-9_.]+)\s+import\s+(.+)$/.exec(trimmed)
    if (fromMatch) {
      const target = fromMatch[1]!
      const importedNames = fromMatch[2]!
        .replace(/[()]/g, "")
        .split(",")
        .map((s) => s.trim().split(/\s+as\s+/)[0]?.trim() ?? "")
        .filter((s) => s && s !== "*")
      if (target.startsWith(".")) {
        const dots = /^\.+/.exec(target)![0]!.length
        const rest = target.slice(dots)
        let cur = fromDir
        for (let i = 1; i < dots; i++) cur = path.posix.dirname(cur)
        const base = rest ? path.posix.join(cur, ...rest.split(".")) : cur
        const direct = [`${base}.py`, `${base}/__init__.py`].find((c) => knownFiles.has(c))
        if (direct) deps.add(direct)
        for (const name of importedNames) {
          const sub = [`${base}/${name}.py`, `${base}/${name}/__init__.py`].find((c) => knownFiles.has(c))
          if (sub) deps.add(sub)
        }
      } else {
        const direct = resolvePyModule(target, knownFiles)
        if (direct) deps.add(direct)
        for (const name of importedNames) {
          const sub = resolvePyModule(`${target}.${name}`, knownFiles)
          if (sub) deps.add(sub)
        }
      }
      continue
    }
    const impMatch = /^import\s+(.+)$/.exec(trimmed)
    if (impMatch) {
      for (const part of impMatch[1]!.split(",")) {
        const mod = part.trim().split(/\s+as\s+/)[0]?.trim()
        if (!mod) continue
        const resolved = resolvePyModule(mod, knownFiles)
        if (resolved) deps.add(resolved)
      }
    }
  }
  return [...deps]
}

export function buildDependencyGraph(harnessRoot: string): DependencyGraph {
  const fileList = walkSourceFiles(harnessRoot)
  const files = new Set(fileList)
  const forwardDeps = new Map<string, Set<string>>()
  const reverseDeps = new Map<string, Set<string>>()

  for (const rel of fileList) {
    forwardDeps.set(rel, new Set())
    if (!reverseDeps.has(rel)) reverseDeps.set(rel, new Set())
  }

  for (const rel of fileList) {
    let content: string
    try { content = readFileSync(path.join(harnessRoot, rel), "utf8") } catch { continue }
    const resolved = rel.endsWith(".py")
      ? extractPyDeps(rel, content, files)
      : extractTsSpecifiers(content)
          .map((spec) => resolveTsSpecifier(rel, spec, files))
          .filter((x): x is string => x !== null)
    const fwd = forwardDeps.get(rel)!
    for (const dep of resolved) {
      if (dep === rel) continue
      fwd.add(dep)
      if (!reverseDeps.has(dep)) reverseDeps.set(dep, new Set())
      reverseDeps.get(dep)!.add(rel)
    }
  }

  return { files, forwardDeps, reverseDeps }
}

export function normalizeChangedPath(rawPath: string, harnessRoot: string): string {
  const normalized = rawPath.trim().replaceAll("\\", "/").replace(/^\.\//, "")
  if (!normalized) return ""
  if (path.isAbsolute(rawPath)) {
    return toPosix(path.relative(harnessRoot, rawPath))
  }
  const harnessBase = path.basename(harnessRoot)
  if (normalized.startsWith(`${harnessBase}/`)) {
    return normalized.slice(harnessBase.length + 1)
  }
  if (normalized.startsWith("killstata_harness/")) {
    return normalized.slice("killstata_harness/".length)
  }
  return normalized
}

export function findAffectedTests(
  changedFiles: readonly string[],
  opts: { harnessRoot: string; graph?: DependencyGraph },
): AffectedTestsResult {
  const graph = opts.graph ?? buildDependencyGraph(opts.harnessRoot)
  const normalizedChanged = [...new Set(changedFiles.map((f) => normalizeChangedPath(f, opts.harnessRoot)).filter(Boolean))].sort()
  const visited = new Set<string>()
  const queue: string[] = []

  for (const rel of normalizedChanged) {
    if (!visited.has(rel)) {
      visited.add(rel)
      queue.push(rel)
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift()!
    const dependents = graph.reverseDeps.get(cur)
    if (!dependents) continue
    for (const dep of dependents) {
      if (!visited.has(dep)) {
        visited.add(dep)
        queue.push(dep)
      }
    }
  }

  const tsTests: string[] = []
  const pyTests: string[] = []
  for (const rel of [...visited].sort()) {
    if (!graph.files.has(rel)) continue
    if (isTsTestFile(rel)) tsTests.push(rel)
    else if (isPyTestFile(rel)) pyTests.push(rel)
  }

  return {
    changedFiles: normalizedChanged,
    tsTests,
    pyTests,
    visitedFiles: [...visited].sort(),
  }
}

export function getGitChangedFiles(harnessRoot: string): string[] {
  const repoRoot = path.resolve(harnessRoot, "..")
  const cwd = existsSync(path.join(repoRoot, ".git")) ? repoRoot : harnessRoot
  const out = execFileSync("git", ["diff", "--name-only", "HEAD"], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
  })
  return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

function parseCliArgs(argv: string[]) {
  const files: string[] = []
  let run = false
  let dryRun = false
  let asJson = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--run") run = true
    else if (arg === "--dry-run") dryRun = true
    else if (arg === "--json") asJson = true
    else if (arg === "--files" && argv[i + 1]) {
      files.push(...argv[++i]!.split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg.startsWith("--files=")) {
      files.push(...arg.slice("--files=".length).split(",").map((s) => s.trim()).filter(Boolean))
    }
  }
  return { files, run: run && !dryRun, dryRun, asJson }
}

export function resolveAffectedPythonBin(harnessRoot: string): string {
  const managed = pythonBin()
  if (existsSync(managed)) return managed
  const venvPy = path.join(harnessRoot, "engine", ".venv", process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python")
  if (existsSync(venvPy)) return venvPy
  return "python3"
}

export function buildAffectedPythonEnv(harnessRoot: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const engineSrc = path.join(harnessRoot, "engine/src")
  return {
    ...baseEnv,
    PYTHONPATH: baseEnv.PYTHONPATH ? `${engineSrc}${path.delimiter}${baseEnv.PYTHONPATH}` : engineSrc,
  }
}

function runAffected(result: AffectedTestsResult, harnessRoot: string): number {
  let exitCode = 0
  if (result.tsTests.length > 0) {
    const r = spawnSync("bun", ["--no-env-file", "test", ...result.tsTests], {
      cwd: harnessRoot,
      stdio: "inherit",
    })
    if ((r.status ?? 1) !== 0) exitCode = r.status ?? 1
  }
  if (result.pyTests.length > 0) {
    const pyBin = resolveAffectedPythonBin(harnessRoot)
    const r = spawnSync(pyBin, ["-m", "pytest", ...result.pyTests], {
      cwd: harnessRoot,
      env: buildAffectedPythonEnv(harnessRoot),
      stdio: "inherit",
    })
    if ((r.status ?? 1) !== 0) exitCode = r.status ?? 1
  }
  return exitCode
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const harnessRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  const cli = parseCliArgs(process.argv.slice(2))
  const changed = cli.files.length > 0 ? cli.files : getGitChangedFiles(harnessRoot)
  const result = findAffectedTests(changed, { harnessRoot })

  if (cli.asJson) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`[test-affected] changed=${result.changedFiles.length} tsTests=${result.tsTests.length} pyTests=${result.pyTests.length}`)
    for (const f of result.tsTests) console.log(`  TS  ${f}`)
    for (const f of result.pyTests) console.log(`  PY  ${f}`)
  }

  if (cli.run) {
    process.exit(runAffected(result, harnessRoot))
  }
}
