import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { runArchChecks } from "./check-arch"

const harnessRoot = path.resolve(import.meta.dir, "..")
const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function makeCleanWorkspace() {
  const cache = path.join(harnessRoot, ".cache")
  mkdirSync(cache, { recursive: true })
  const repoRoot = mkdtempSync(path.join(cache, "arch-test-"))
  dirs.push(repoRoot)
  const ksh = path.join(repoRoot, "killstata_harness")
  for (const rel of [
    "apps/web/src/components",
    "apps/gateway/src/lib",
    "engine/src/killstata_econometrics_engine",
  ]) {
    mkdirSync(path.join(ksh, rel), { recursive: true })
  }
  writeFileSync(
    path.join(ksh, "biome.json"),
    JSON.stringify({ linter: { rules: { security: { noDangerouslySetInnerHtml: "error" } } } }),
  )
  writeFileSync(
    path.join(ksh, "engine/src/killstata_econometrics_engine/__init__.py"),
    '"""Lazy init."""\nfrom __future__ import annotations\nPROTOCOL_VERSION = 1\n',
  )
  writeFileSync(
    path.join(ksh, "engine/requirements.lock"),
    "numpy==2.5.3\npandas==2.3.0\n",
  )
  writeFileSync(
    path.join(ksh, "apps/web/src/api.ts"),
    'export const ping = () => fetch("/api/health")\n',
  )
  writeFileSync(
    path.join(ksh, "apps/gateway/src/http.ts"),
    'export function route(p: string) { return p === "/api/health" }\n',
  )
  writeFileSync(
    path.join(ksh, "apps/web/src/components/Badge.tsx"),
    "export function Badge() { return <span /> }\n",
  )
  writeFileSync(
    path.join(ksh, "apps/web/src/Gallery.tsx"),
    'import { Badge } from "./components/Badge"\nexport const Gallery = () => <Badge />\n',
  )
  writeFileSync(
    path.join(ksh, "apps/gateway/src/lib/file-safety.ts"),
    'import { writeFileSync } from "node:fs"\nexport const raw = (p: string) => writeFileSync(p + ".json", "{}")\n',
  )
  return { repoRoot, ksh }
}

describe("check-arch 10 deterministic guards", () => {
  test("clean synthetic workspace passes all 10 guards", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    const res = runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false })
    expect(res.ok).toBe(true)
    expect(res.guards).toHaveLength(10)
    expect(res.violations).toHaveLength(0)
  })

  test("guard 1 catches forbidden backend/adapter imports in apps/web/src", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    writeFileSync(
      path.join(ksh, "apps/web/src/bad-import.ts"),
      'import { x } from "../../../apps/gateway/src/http"\nexport const y = x\n',
    )
    const res = runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false })
    expect(res.ok).toBe(false)
    expect(res.violations.some((v) => v.guard === "1-web-import-boundary" && v.line === 1)).toBe(true)
  })

  test("guard 2 catches credential-like keys written to localStorage", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    writeFileSync(
      path.join(ksh, "apps/web/src/bad-storage.ts"),
      'localStorage.setItem("deepseek_apiKey", "sk-test")\n',
    )
    const res = runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false })
    expect(res.ok).toBe(false)
    expect(res.violations.some((v) => v.guard === "2-frontend-credential-hygiene" && v.line === 1)).toBe(true)
  })

  test("guard 3 catches downgraded noDangerouslySetInnerHtml in biome.json", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    writeFileSync(
      path.join(ksh, "biome.json"),
      JSON.stringify({ linter: { rules: { security: { noDangerouslySetInnerHtml: "warn" } } } }),
    )
    const res = runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false })
    expect(res.ok).toBe(false)
    expect(res.violations.some((v) => v.guard === "3-biome-no-dangerously-set-inner-html")).toBe(true)
  })

  test("guard 4 catches heavy top-level imports in engine __init__.py", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    writeFileSync(
      path.join(ksh, "engine/src/killstata_econometrics_engine/__init__.py"),
      "import pandas as pd\nfrom statsmodels.api import OLS\n",
    )
    const res = runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false })
    expect(res.ok).toBe(false)
    const hits = res.violations.filter((v) => v.guard === "4-python-init-lazy-imports")
    expect(hits).toHaveLength(2)
  })

  test("guard 5 catches dev/test deps leaked into engine/requirements.lock", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    writeFileSync(
      path.join(ksh, "engine/requirements.lock"),
      "numpy==2.5.3\nhypothesis==6.120.0\npytest==8.3.0\n",
    )
    const res = runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false })
    expect(res.ok).toBe(false)
    const hits = res.violations.filter((v) => v.guard === "5-requirements-lock-no-dev-deps")
    expect(hits).toHaveLength(2)
  })

  test("guard 6 catches unregistered /api prefix in apps/web/src/api.ts and scans apps/gateway/src/routes/*.ts", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    mkdirSync(path.join(ksh, "apps/gateway/src/routes"), { recursive: true })
    writeFileSync(
      path.join(ksh, "apps/gateway/src/routes/custom.ts"),
      'export function handle(p: string) { return p.startsWith("/api/custom-route") }\n',
    )
    writeFileSync(
      path.join(ksh, "apps/web/src/api.ts"),
      'export const ping = () => fetch("/api/health")\nexport const custom = () => fetch("/api/custom-route/run")\n',
    )
    expect(runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false }).ok).toBe(true)

    writeFileSync(
      path.join(ksh, "apps/web/src/api.ts"),
      'export const ping = () => fetch("/api/health")\nexport const ghost = () => fetch("/api/ghost-route/list")\n',
    )
    const res = runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false })
    expect(res.ok).toBe(false)
    expect(res.violations.some((v) => v.guard === "6-api-http-route-hygiene" && v.message.includes("/api/ghost-route"))).toBe(true)
  })

  test("guard 7 catches new component missing from Gallery.tsx and allowlist", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    writeFileSync(
      path.join(ksh, "apps/web/src/components/UnlistedWidget.tsx"),
      "export function UnlistedWidget() { return <div /> }\n",
    )
    const res = runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false })
    expect(res.ok).toBe(false)
    expect(res.violations.some((v) => v.guard === "7-web-components-gallery-coverage" && v.file.endsWith("UnlistedWidget.tsx"))).toBe(true)
  })

  test("guard 8 catches new source file exceeding 600-line limit", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    writeFileSync(
      path.join(ksh, "apps/gateway/src/giant-new.ts"),
      Array.from({ length: 605 }, (_, i) => `export const v${i} = ${i}`).join("\n"),
    )
    const res = runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false })
    expect(res.ok).toBe(false)
    expect(res.violations.some((v) => v.guard === "8-file-size-ratchet" && v.file === "apps/gateway/src/giant-new.ts")).toBe(true)
  })

  test("guard 9 catches bare writeFileSync on .json in gateway while allowing atomic .tmp or wx", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    writeFileSync(
      path.join(ksh, "apps/gateway/src/safe-writer.ts"),
      'import { renameSync, writeFileSync } from "node:fs"\nwriteFileSync("state.json.tmp", "{}")\nrenameSync("state.json.tmp", "state.json")\nwriteFileSync("once.json", "{}", { flag: "wx" })\n',
    )
    expect(runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false }).ok).toBe(true)

    writeFileSync(
      path.join(ksh, "apps/gateway/src/unsafe-writer.ts"),
      'import { writeFileSync } from "node:fs"\nwriteFileSync("state.json", JSON.stringify({ a: 1 }))\n',
    )
    const res = runArchChecks({ harnessRoot: ksh, repoRoot, checkGitFrozen: false })
    expect(res.ok).toBe(false)
    expect(res.violations.some((v) => v.guard === "9-gateway-atomic-write-guard" && v.file === "apps/gateway/src/unsafe-writer.ts")).toBe(true)
  })

  test("guard 10 catches frozen evals modification and data SHA-256 tamper", () => {
    const { repoRoot, ksh } = makeCleanWorkspace()
    mkdirSync(path.join(repoRoot, "eval"), { recursive: true })
    mkdirSync(path.join(repoRoot, "data"), { recursive: true })
    writeFileSync(path.join(repoRoot, "eval/case.json"), '{"id":1}\n')
    const sampleData = Buffer.from("immutable-dataset")
    const expectedSha = createHash("sha256").update(sampleData).digest("hex")
    writeFileSync(path.join(repoRoot, "data/did.xlsx"), sampleData)

    const git = (args: string[]) => execFileSync("git", args, { cwd: repoRoot, stdio: "pipe" })
    git(["init", "-q"])
    git(["config", "user.email", "test@example.com"])
    git(["config", "user.name", "Arch Test"])
    git(["add", "eval/case.json"])
    git(["commit", "-q", "-m", "baseline"])

    // Clean git + matching SHA-256 passes
    const clean = runArchChecks({
      harnessRoot: ksh,
      repoRoot,
      checkGitFrozen: true,
      checkDataSha256: true,
      expectedDataSha256: { "data/did.xlsx": expectedSha },
    })
    expect(clean.ok).toBe(true)

    // Mutating frozen eval/ + tampering data/did.xlsx fails
    writeFileSync(path.join(repoRoot, "eval/case.json"), '{"id":2}\n')
    writeFileSync(path.join(repoRoot, "data/did.xlsx"), Buffer.from("tampered"))
    const dirty = runArchChecks({
      harnessRoot: ksh,
      repoRoot,
      checkGitFrozen: true,
      checkDataSha256: true,
      expectedDataSha256: { "data/did.xlsx": expectedSha },
    })
    expect(dirty.ok).toBe(false)
    const hits = dirty.violations.filter((v) => v.guard === "10-frozen-path-integrity")
    expect(hits.some((v) => v.file.includes("eval/case.json"))).toBe(true)
    expect(hits.some((v) => v.file === "data/did.xlsx")).toBe(true)
  })
})
