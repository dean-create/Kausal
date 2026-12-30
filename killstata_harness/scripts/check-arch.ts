/**
 * 10 项确定性 AGENTS.md 架构守卫：静态约束边界、安全卫生与单体文件上限。
 * 退出码：0 = 全部通过；1 = 存在架构违规。
 */
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export type ArchViolation = {
  guard: string
  file: string
  line?: number
  message: string
}

export type ArchGuardResult = {
  id: string
  ok: boolean
  violations: ArchViolation[]
}

export type ArchCheckResult = {
  ok: boolean
  guards: ArchGuardResult[]
  violations: ArchViolation[]
}

export type ArchCheckOptions = {
  harnessRoot?: string
  repoRoot?: string
  checkDataSha256?: boolean
  expectedDataSha256?: Record<string, string>
  checkGitFrozen?: boolean
}

export const NEW_FILE_LINE_LIMIT = 600

/** 存量超 600 行单体的上限棘轮（只允许持平或收缩，禁止无节制膨胀）。 */
export const FILE_SIZE_RATCHET: Record<string, number> = {
  "apps/gateway/src/codex-home.ts": 950,
  "apps/gateway/src/data-changes.ts": 850,
  "apps/gateway/src/delivery.ts": 800,
  "apps/gateway/src/evidence-matrix.ts": 700,
  "apps/gateway/src/ledger.ts": 1200,
  "apps/gateway/src/managed-run.ts": 700,
  "apps/gateway/src/method-packages.ts": 450,
  "apps/gateway/src/reports.ts": 650,
  "apps/gateway/src/research-inspect.ts": 1150,
  "apps/gateway/src/research-packages.ts": 950,
  "apps/gateway/src/research-state.ts": 1500,
  "apps/gateway/src/settings.ts": 1050,
  "apps/gateway/src/skills-registry.ts": 900,
  "apps/gateway/src/worker.ts": 3850,
  "apps/web/src/components/Canvas.tsx": 800,
  "apps/web/src/components/Composer.tsx": 1200,
  "apps/web/src/components/DataProfile.tsx": 900,
  "apps/web/src/components/Interaction.tsx": 800,
  "apps/web/src/components/Items.tsx": 1450,
  "apps/web/src/components/ModelChip.tsx": 1150,
  "apps/web/src/components/ModelsSettings.tsx": 850,
  "apps/web/src/components/ProvidersSettings.tsx": 800,
  "apps/web/src/components/RuntimeMethodsSettings.tsx": 700,
  "apps/web/src/components/Sidebar.tsx": 750,
  "apps/web/src/components/SkillsSettings.tsx": 850,
  "apps/web/src/omml.ts": 700,
  "apps/web/src/store.ts": 1850,
  "engine/src/killstata_econometrics_engine/credibility_checks.py": 2700,
  "engine/src/killstata_econometrics_engine/data_profile.py": 1200,
  "engine/src/killstata_econometrics_engine/duckdb_layer.py": 1450,
  "engine/src/killstata_econometrics_engine/inspect_tool.py": 1100,
  "engine/src/killstata_econometrics_engine/managed_data.py": 900,
  "engine/src/killstata_econometrics_engine/preflight.py": 1300,
  "engine/src/killstata_econometrics_engine/r_bridge.py": 2090,
  "engine/src/killstata_econometrics_engine/regtable.py": 650,
  "engine/src/killstata_econometrics_engine/save_result.py": 2150,
  "engine/src/killstata_econometrics_engine/schemas.py": 800,
  "engine/src/killstata_econometrics_engine/sdk_econometrics.py": 4900,
  "engine/src/killstata_econometrics_engine/sdk_features.py": 1000,
  "engine/src/killstata_econometrics_engine/stata_bridge.py": 1820,
  "engine/src/killstata_econometrics_engine/tables.py": 2350,
  "engine/src/killstata_econometrics_engine/verification.py": 750,
  "engine/src/killstata_econometrics_engine/verification_oracles.py": 3450,
}

/** 显式豁免不进 Gallery.tsx 的外壳、设置页与受控子组件。 */
export const GALLERY_EXEMPT_COMPONENTS = new Set([
  "CanvasStudioControls.tsx",
  "CommandPalette.tsx",
  "Composer.tsx",
  "ConventionsSettings.tsx",
  "DataDictionaryProposals.tsx",
  "DecisionReferences.tsx",
  "Dialog.tsx",
  "EnvironmentSettings.tsx",
  "EvidenceMatrixPanel.tsx",
  "GeneralSettings.tsx",
  "HomeChips.tsx",
  "LocalImport.tsx",
  "Logo.tsx",
  "McpBuiltinCards.tsx",
  "McpJsonImport.tsx",
  "McpServerForm.tsx",
  "McpSettings.tsx",
  "ModelCapabilities.tsx",
  "ModelChip.tsx",
  "ModelsSettings.tsx",
  "ProjectsDataSettings.tsx",
  "ProviderLogos.tsx",
  "ProvidersSettings.tsx",
  "ReadConfirm.tsx",
  "ReferenceAnchorsPanel.tsx",
  "ReportExport.tsx",
  "ReproductionDownload.tsx",
  "ResearchState.tsx",
  "RuntimeMethodsSettings.tsx",
  "Settings.tsx",
  "Sidebar.tsx",
  "SkillsSettings.tsx",
  "Thread.tsx",
  "TypographySettings.tsx",
])

/** 存量直接 writeFileSync(.json) 白名单（新增文件或其余文件必须走原子写或 wx 排他创建）。 */
export const LEGACY_JSON_WRITE_ALLOWLIST = new Set([
  "apps/gateway/src/lib/file-safety.ts",
  "apps/gateway/src/codex-home.ts",
  "apps/gateway/src/plans.ts",
  "apps/gateway/src/workspaces.ts",
])

const DEFAULT_DATA_SHA256: Record<string, string> = {
  "data/did.xlsx": "1f906de3652b904a1436b1e5169a049ac2bbc948001b072bb2b349b92c7bd5db",
  "data/gf.xlsx": "1267c12c512cdf0d42eeb3bb722b89c2f52ce7d75a55c4ecb6bf47bac632deb6",
  "data/test_datasets.xlsx": "a001c91e746b69d37cb3beeb46b1059065691fa532cb65b1e462eb4c10a02927",
}

const HEAVY_PY_IMPORTS = new Set(["numpy", "pandas", "scipy", "statsmodels", "pyfixest", "statspai", "duckdb"])
const FORBIDDEN_LOCK_DEV_DEPS = new Set(["hypothesis", "pytest", "ruff", "mypy"])

function walkFiles(dir: string, exts: readonly string[]): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__pycache__" || name === "dist" || name === ".cache") continue
    const full = path.join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkFiles(full, exts))
    else if (exts.some((ext) => name.endsWith(ext))) out.push(full)
  }
  return out.sort()
}

function toPosixRel(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/")
}

/** 1. Web 导入边界：apps/web/src 严禁导入 gateway / codex-client / model-adapter。 */
function checkWebImportBoundary(harnessRoot: string): ArchViolation[] {
  const guard = "1-web-import-boundary"
  const violations: ArchViolation[] = []
  const webSrc = path.join(harnessRoot, "apps/web/src")
  const forbiddenRe = /(?:from\s+["']|import\s*\(\s*["']|require\s*\(\s*["'])([^"']*(?:apps\/gateway|packages\/codex-client|packages\/model-adapter)[^"']*)["']/
  for (const file of walkFiles(webSrc, [".ts", ".tsx"])) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/)
    lines.forEach((text, idx) => {
      const m = forbiddenRe.exec(text)
      if (m) {
        violations.push({
          guard,
          file: toPosixRel(harnessRoot, file),
          line: idx + 1,
          message: `Forbidden backend/adapter import in web bundle: ${m[1]}`,
        })
      }
    })
  }
  return violations
}

/** 2. 前端凭据卫生：严禁向 localStorage/sessionStorage 写入 apiKey/token/secret/credential。 */
function checkFrontendCredentialHygiene(harnessRoot: string): ArchViolation[] {
  const guard = "2-frontend-credential-hygiene"
  const violations: ArchViolation[] = []
  const webSrc = path.join(harnessRoot, "apps/web/src")
  const storageRe = /\b(?:localStorage|sessionStorage)\.setItem\s*\(\s*([^,)]+)/
  const secretKeyRe = /(?:api[_-]?key|token|secret|credential)/i
  for (const file of walkFiles(webSrc, [".ts", ".tsx"])) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/)
    lines.forEach((text, idx) => {
      const m = storageRe.exec(text)
      if (m && secretKeyRe.test(m[1]!)) {
        violations.push({
          guard,
          file: toPosixRel(harnessRoot, file),
          line: idx + 1,
          message: `Credential-like key must not be persisted in Web Storage: ${m[1]!.trim()}`,
        })
      }
    })
  }
  return violations
}

/** 3. Biome 安全基线：noDangerouslySetInnerHtml 必须保持为 "error"。 */
function checkBiomeSecurity(harnessRoot: string): ArchViolation[] {
  const guard = "3-biome-no-dangerously-set-inner-html"
  const biomeFile = path.join(harnessRoot, "biome.json")
  if (!existsSync(biomeFile)) {
    return [{ guard, file: "biome.json", message: "Missing biome.json" }]
  }
  try {
    const cfg = JSON.parse(readFileSync(biomeFile, "utf8")) as {
      linter?: { rules?: { security?: { noDangerouslySetInnerHtml?: unknown } } }
    }
    const level = cfg?.linter?.rules?.security?.noDangerouslySetInnerHtml
    if (level !== "error") {
      return [{
        guard,
        file: "biome.json",
        message: `linter.rules.security.noDangerouslySetInnerHtml must be "error", got ${JSON.stringify(level)}`,
      }]
    }
  } catch (err) {
    return [{ guard, file: "biome.json", message: `Invalid biome.json: ${(err as Error).message}` }]
  }
  return []
}

/** 4. Python __init__.py 惰性导入检查：顶层不得引入重型科学计算库。 */
function checkPythonInitLazy(harnessRoot: string): ArchViolation[] {
  const guard = "4-python-init-lazy-imports"
  const initRel = "engine/src/killstata_econometrics_engine/__init__.py"
  const initFile = path.join(harnessRoot, initRel)
  if (!existsSync(initFile)) {
    return [{ guard, file: initRel, message: "Missing engine __init__.py" }]
  }
  const violations: ArchViolation[] = []
  const lines = readFileSync(initFile, "utf8").split(/\r?\n/)
  let inTriple: string | null = null
  lines.forEach((raw, idx) => {
    const trimmed = raw.trim()
    if (inTriple) {
      if (trimmed.includes(inTriple)) inTriple = null
      return
    }
    if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
      const q = trimmed.slice(0, 3)
      if (trimmed.indexOf(q, 3) < 0) inTriple = q
      return
    }
    if (raw.startsWith(" ") || raw.startsWith("\t") || trimmed.startsWith("#") || !trimmed) return
    const imp = /^import\s+(.+)$/.exec(trimmed)
    if (imp) {
      for (const part of imp[1]!.split(",")) {
        const mod = part.trim().split(/\s+/)[0]?.split(".")[0]
        if (mod && HEAVY_PY_IMPORTS.has(mod)) {
          violations.push({ guard, file: initRel, line: idx + 1, message: `Heavy top-level import disallowed in __init__.py: ${mod}` })
        }
      }
      return
    }
    const fromImp = /^from\s+([A-Za-z0-9_]+)(?:\.[A-Za-z0-9_.]+)?\s+import\b/.exec(trimmed)
    if (fromImp && HEAVY_PY_IMPORTS.has(fromImp[1]!)) {
      violations.push({ guard, file: initRel, line: idx + 1, message: `Heavy top-level import disallowed in __init__.py: ${fromImp[1]}` })
    }
  })
  return violations
}

/** 5. requirements.lock 禁止混入开发/测试依赖。 */
function checkRequirementsLockNoDevDeps(harnessRoot: string): ArchViolation[] {
  const guard = "5-requirements-lock-no-dev-deps"
  const lockRel = "engine/requirements.lock"
  const lockFile = path.join(harnessRoot, lockRel)
  if (!existsSync(lockFile)) {
    return [{ guard, file: lockRel, message: "Missing engine/requirements.lock" }]
  }
  const violations: ArchViolation[] = []
  readFileSync(lockFile, "utf8").split(/\r?\n/).forEach((line, idx) => {
    const clean = line.split("#")[0]?.trim() ?? ""
    if (!clean) return
    const pkg = /^([A-Za-z0-9._-]+)/.exec(clean)?.[1]?.toLowerCase()
    if (pkg && FORBIDDEN_LOCK_DEV_DEPS.has(pkg)) {
      violations.push({ guard, file: lockRel, line: idx + 1, message: `Dev/test dependency must not appear in runtime requirements.lock: ${pkg}` })
    }
  })
  return violations
}

/** 6. api.ts ↔ http.ts 路由前缀卫生检查。 */
function checkApiHttpRoutes(harnessRoot: string): ArchViolation[] {
  const guard = "6-api-http-route-hygiene"
  const apiRel = "apps/web/src/api.ts"
  const httpRel = "apps/gateway/src/http.ts"
  const apiFile = path.join(harnessRoot, apiRel)
  const httpFile = path.join(harnessRoot, httpRel)
  if (!existsSync(apiFile) || !existsSync(httpFile)) {
    return [{ guard, file: existsSync(apiFile) ? httpRel : apiRel, message: "Missing api.ts or http.ts" }]
  }
  const gatewaySrc = path.join(harnessRoot, "apps/gateway/src")
  const httpFiles = [httpFile]
  if (existsSync(gatewaySrc)) {
    for (const name of readdirSync(gatewaySrc)) {
      if (name.endsWith("-http.ts")) httpFiles.push(path.join(gatewaySrc, name))
    }
    const routesDir = path.join(gatewaySrc, "routes")
    if (existsSync(routesDir)) {
      for (const file of walkFiles(routesDir, [".ts"])) {
        if (!file.endsWith(".test.ts")) httpFiles.push(file)
      }
    }
  }
  const registered = new Set<string>()
  for (const f of httpFiles) {
    const content = readFileSync(f, "utf8")
    for (const m of content.matchAll(/(?:["'`]|\\\/)\/?api(?:\/|\\\/)([a-z0-9-]+)/g)) {
      registered.add(`/api/${m[1]}`)
    }
  }
  const violations: ArchViolation[] = []
  const seenMissing = new Set<string>()
  readFileSync(apiFile, "utf8").split(/\r?\n/).forEach((line, idx) => {
    for (const m of line.matchAll(/["'`](\/api\/[a-z0-9-]+)(?:[/"'`?]|$)/g)) {
      const prefix = m[1]!
      if (!registered.has(prefix) && !seenMissing.has(prefix)) {
        seenMissing.add(prefix)
        violations.push({
          guard,
          file: apiRel,
          line: idx + 1,
          message: `API prefix ${prefix} is referenced in api.ts but not registered in gateway http handlers`,
        })
      }
    }
  })
  return violations
}

/** 7. Web 组件 Gallery 覆盖率检查（新增组件须纳入 Gallery.tsx 或显式豁免表）。 */
function checkGalleryCoverage(harnessRoot: string): ArchViolation[] {
  const guard = "7-web-components-gallery-coverage"
  const compDir = path.join(harnessRoot, "apps/web/src/components")
  const galleryFile = path.join(harnessRoot, "apps/web/src/Gallery.tsx")
  if (!existsSync(compDir) || !existsSync(galleryFile)) {
    return [{ guard, file: "apps/web/src/Gallery.tsx", message: "Missing components directory or Gallery.tsx" }]
  }
  const gallery = readFileSync(galleryFile, "utf8")
  const violations: ArchViolation[] = []
  for (const name of readdirSync(compDir).filter((f) => f.endsWith(".tsx")).sort()) {
    const stem = name.replace(/\.tsx$/, "")
    if (!gallery.includes(stem) && !GALLERY_EXEMPT_COMPONENTS.has(name)) {
      violations.push({
        guard,
        file: `apps/web/src/components/${name}`,
        message: `Component ${name} is neither rendered in Gallery.tsx nor listed in GALLERY_EXEMPT_COMPONENTS`,
      })
    }
  }
  return violations
}

/** 8. 文件行数棘轮：新文件 <= 600 行，存量单体不得超过棘轮上限。 */
function checkFileSizeRatchet(harnessRoot: string): ArchViolation[] {
  const guard = "8-file-size-ratchet"
  const violations: ArchViolation[] = []
  const targets: [string, readonly string[]][] = [
    ["apps/gateway/src", [".ts"]],
    ["apps/web/src", [".ts", ".tsx"]],
    ["engine/src", [".py"]],
  ]
  for (const [sub, exts] of targets) {
    for (const file of walkFiles(path.join(harnessRoot, sub), exts)) {
      const rel = toPosixRel(harnessRoot, file)
      if (rel.endsWith(".test.ts") || path.basename(rel).startsWith("test_")) continue
      const lines = readFileSync(file, "utf8").split(/\r?\n/).length
      const limit = FILE_SIZE_RATCHET[rel] ?? NEW_FILE_LINE_LIMIT
      if (lines > limit) {
        violations.push({
          guard,
          file: rel,
          line: lines,
          message: Object.hasOwn(FILE_SIZE_RATCHET, rel)
            ? `Monolith grew past ratchet ceiling (${lines} > ${limit} lines)`
            : `New/unlisted source file exceeds ${NEW_FILE_LINE_LIMIT}-line limit (${lines} lines)`,
        })
      }
    }
  }
  return violations
}

/** 9. Gateway 状态 JSON 原子写守卫：禁止新增裸 writeFileSync(*.json)。 */
function checkGatewayAtomicWrite(harnessRoot: string): ArchViolation[] {
  const guard = "9-gateway-atomic-write-guard"
  const gwSrc = path.join(harnessRoot, "apps/gateway/src")
  const violations: ArchViolation[] = []
  for (const file of walkFiles(gwSrc, [".ts"])) {
    const rel = toPosixRel(harnessRoot, file)
    if (rel.endsWith(".test.ts") || LEGACY_JSON_WRITE_ALLOWLIST.has(rel)) continue
    readFileSync(file, "utf8").split(/\r?\n/).forEach((line, idx) => {
      if (
        /\bwriteFileSync\s*\(/.test(line) &&
        /\.json\b/.test(line) &&
        !/\.tmp\b/.test(line) &&
        !/flag:\s*["']wx["']/.test(line)
      ) {
        violations.push({
          guard,
          file: rel,
          line: idx + 1,
          message: "Bare writeFileSync targeting .json state file is disallowed; use atomic temp+rename or wx create-exclusive",
        })
      }
    })
  }
  return violations
}

/** 10. 冻结路径完整性检查（eval/、killstata_harness/evals/ 与可选 data/ SHA-256 校验）。 */
function checkFrozenPaths(harnessRoot: string, repoRoot: string, opts: ArchCheckOptions): ArchViolation[] {
  const guard = "10-frozen-path-integrity"
  const violations: ArchViolation[] = []

  const shouldCheckGit = opts.checkGitFrozen ?? existsSync(path.join(repoRoot, ".git"))
  if (shouldCheckGit && existsSync(path.join(repoRoot, ".git"))) {
    const frozenTargets = ["eval", "killstata_harness/evals"].filter((p) => existsSync(path.join(repoRoot, p)))
    if (frozenTargets.length > 0) {
      try {
        const out = execFileSync("git", ["status", "--porcelain", "--", ...frozenTargets], {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: 10_000,
        }).trimEnd()
        if (out) {
          for (const entry of out.split(/\r?\n/)) {
            if (!entry.trim()) continue
            const rel = entry.slice(3).trim()
            violations.push({
              guard,
              file: rel || entry,
              message: `Frozen path has uncommitted modifications: ${entry.trim()}`,
            })
          }
        }
      } catch (err) {
        violations.push({
          guard,
          file: "eval",
          message: `Failed to inspect git status for frozen paths: ${(err as Error).message}`,
        })
      }
    }
  }

  if (opts.checkDataSha256) {
    const expected = opts.expectedDataSha256 ?? DEFAULT_DATA_SHA256
    for (const [rel, sha] of Object.entries(expected)) {
      const full = path.join(repoRoot, rel)
      if (!existsSync(full)) continue
      const st = lstatSync(full)
      if (!st.isFile() || st.isSymbolicLink()) {
        violations.push({ guard, file: rel, message: "Frozen data fixture must be a regular non-symlink file" })
        continue
      }
      const actual = createHash("sha256").update(readFileSync(full)).digest("hex")
      if (actual !== sha) {
        violations.push({ guard, file: rel, message: `Frozen data SHA-256 mismatch: expected ${sha}, got ${actual}` })
      }
    }
  }
  return violations
}

export function runArchChecks(opts: ArchCheckOptions = {}): ArchCheckResult {
  const harnessRoot = path.resolve(opts.harnessRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."))
  const repoRoot = path.resolve(opts.repoRoot ?? path.resolve(harnessRoot, ".."))

  const checks: [string, () => ArchViolation[]][] = [
    ["1-web-import-boundary", () => checkWebImportBoundary(harnessRoot)],
    ["2-frontend-credential-hygiene", () => checkFrontendCredentialHygiene(harnessRoot)],
    ["3-biome-no-dangerously-set-inner-html", () => checkBiomeSecurity(harnessRoot)],
    ["4-python-init-lazy-imports", () => checkPythonInitLazy(harnessRoot)],
    ["5-requirements-lock-no-dev-deps", () => checkRequirementsLockNoDevDeps(harnessRoot)],
    ["6-api-http-route-hygiene", () => checkApiHttpRoutes(harnessRoot)],
    ["7-web-components-gallery-coverage", () => checkGalleryCoverage(harnessRoot)],
    ["8-file-size-ratchet", () => checkFileSizeRatchet(harnessRoot)],
    ["9-gateway-atomic-write-guard", () => checkGatewayAtomicWrite(harnessRoot)],
    ["10-frozen-path-integrity", () => checkFrozenPaths(harnessRoot, repoRoot, opts)],
  ]

  const guards: ArchGuardResult[] = checks.map(([id, fn]) => {
    const violations = fn()
    return { id, ok: violations.length === 0, violations }
  })
  const violations = guards.flatMap((g) => g.violations)
  return { ok: violations.length === 0, guards, violations }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2))
  const res = runArchChecks({
    checkDataSha256: args.has("--check-data-sha256"),
    checkGitFrozen: args.has("--no-git-frozen") ? false : undefined,
  })
  for (const g of res.guards) {
    console.log(`[${g.ok ? "PASS" : "FAIL"}] ${g.id}`)
    for (const v of g.violations) {
      const loc = v.line !== undefined ? `${v.file}:${v.line}` : v.file
      console.error(`  - ${loc}: ${v.message}`)
    }
  }
  if (!res.ok) {
    console.error(`[check-arch] ${res.violations.length} architecture violation(s) detected.`)
    process.exit(1)
  }
  console.log(`[check-arch] All ${res.guards.length} architecture guards passed.`)
}
