import { existsSync, lstatSync, mkdirSync, readdirSync, copyFileSync } from "node:fs"
import path from "node:path"
import {
  assertCleanWindowsZipLayout,
  assertDataExcelBaseline,
  createFakeUvScript,
  createIsolatedSandbox,
  DATA_EXCEL_BASELINES,
  detectChromiumExecutable,
  findForbiddenZipEntries,
  findWindowsReleaseArtifacts,
  FROZEN_PROTOCOL_IDENTIFIERS,
  inspectZipEntries,
  KSH_ROOT,
  launchAuthedBrowser,
  openWorkspaceSse,
  PLAYWRIGHT_CORE_ENTRY,
  PYTHON_BIN,
  REAL_HOME,
  REPO_ROOT,
  runCmd,
  scanBufferForSecrets,
  scanBufferOrTextForSecrets,
  scanDirectoryForSecretLeaks,
  sha256File,
  startMockLlmServer,
  startOpaqueGateway,
  VERIFIED_UPSTREAM_BINARY_ALLOWLIST,
  verifySha256SumsStrict,
  encodeOpenAiSseChunks,
} from "../_harness"
import type {
  AuthedBrowserSession,
  FakeUvConfig,
  ForbiddenZipEntryFinding,
  IsolatedSandbox,
  MockLlmReply,
  MockLlmServer,
  MockModelSpec,
  OpaqueGateway,
  RecordedLlmRequest,
  SandboxOptions,
  SecretLeakFinding,
  WindowsReleaseArtifacts,
  ZipEntryInfo,
} from "../_harness"

export const UPGRADE_ROOT = path.resolve(import.meta.dir)
export const REPO_DATA_DIR = path.join(REPO_ROOT, "data")
export const EXPECTED_REPO_DATA_FILE_COUNT = 23

export const EXTRA_STRIPPED_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "OPENROUTER_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "KAUSAL_LOG_DIR",
  "KILLSTATA_LOG_DIR",
] as const

export type DataFileInventoryEntry = {
  name: string
  size: number
  sha256: string
}

let cachedInitialInventory: DataFileInventoryEntry[] | null = null

export async function snapshotDataInventory(): Promise<DataFileInventoryEntry[]> {
  if (!existsSync(REPO_DATA_DIR)) {
    throw new Error(`Repository data directory not found: ${REPO_DATA_DIR}`)
  }
  const names = readdirSync(REPO_DATA_DIR).sort((a, b) => a.localeCompare(b))
  const entries: DataFileInventoryEntry[] = []
  for (const name of names) {
    if (name.startsWith(".")) continue
    const fullPath = path.join(REPO_DATA_DIR, name)
    const st = lstatSync(fullPath)
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`Unexpected non-regular entry in data/: ${fullPath}`)
    }
    const sha256 = await sha256File(fullPath)
    entries.push({ name, size: st.size, sha256 })
  }
  return entries
}

export async function assertAllRepoDataBaselines(
  expected?: DataFileInventoryEntry[],
): Promise<DataFileInventoryEntry[]> {
  await assertDataExcelBaseline()
  const actual = await snapshotDataInventory()
  if (actual.length !== EXPECTED_REPO_DATA_FILE_COUNT) {
    throw new Error(
      `Expected ${EXPECTED_REPO_DATA_FILE_COUNT} files in data/, found ${actual.length}: ${actual.map((e) => e.name).join(", ")}`,
    )
  }

  const baseline = expected ?? cachedInitialInventory
  if (baseline) {
    if (baseline.length !== actual.length) {
      throw new Error(
        `data/ file count changed: expected ${baseline.length}, got ${actual.length}`,
      )
    }
    const byName = new Map(actual.map((e) => [e.name, e]))
    for (const exp of baseline) {
      const got = byName.get(exp.name)
      if (!got) {
        throw new Error(`Read-only data/ file missing: ${exp.name}`)
      }
      if (got.size !== exp.size || got.sha256 !== exp.sha256) {
        throw new Error(
          `Read-only data/ file modified: ${exp.name} (expected size=${exp.size} sha256=${exp.sha256}, got size=${got.size} sha256=${got.sha256})`,
        )
      }
    }
  } else {
    cachedInitialInventory = actual
  }
  return actual
}

export function copyRealDataSubset(
  sandbox: IsolatedSandbox,
  filenames: string[],
): { dir: string; files: Record<string, string> } {
  const dir = sandbox.copiedDataDir ?? path.join(sandbox.root, "inputs_copy")
  mkdirSync(dir, { recursive: true })
  const files: Record<string, string> = {}

  for (const filename of filenames) {
    if (
      !filename ||
      filename.includes("\0") ||
      filename.includes("/") ||
      filename.includes("\\") ||
      filename === "." ||
      filename === ".."
    ) {
      throw new Error(`Invalid data filename requested for copy: ${filename}`)
    }
    const src = path.join(REPO_DATA_DIR, filename)
    if (!existsSync(src)) {
      throw new Error(`Real data file does not exist in data/: ${src}`)
    }
    const st = lstatSync(src)
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`Real data entry is not a regular file: ${src}`)
    }
    const dst = path.join(dir, filename)
    copyFileSync(src, dst)
    files[filename] = dst
  }

  return { dir, files }
}

export function detectUpgradeChromiumExecutable(): string | undefined {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH
  }
  const candidateBases = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(REAL_HOME, ".kausal", "browsers"),
    path.join(REAL_HOME, ".killstata-harness", "browsers"),
  ].filter((d): d is string => Boolean(d && existsSync(d)))

  for (const base of candidateBases) {
    const dirs = readdirSync(base)
      .filter((name) => name.startsWith("chromium-"))
      .sort()
      .reverse()
    for (const dir of dirs) {
      for (const rel of [
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
        "chrome-linux/chrome",
        "chrome-win/chrome.exe",
      ]) {
        const candidate = path.join(base, dir, rel)
        if (existsSync(candidate)) return candidate
      }
    }
  }

  return detectChromiumExecutable()
}

export function createUpgradeSandbox(
  prefix: string,
  opts: SandboxOptions = {},
): IsolatedSandbox {
  const sandbox = createIsolatedSandbox(prefix, opts)
  const explicitExtraKeys = new Set(Object.keys(opts.extraEnv ?? {}))

  for (const key of EXTRA_STRIPPED_ENV_KEYS) {
    if (!explicitExtraKeys.has(key)) {
      delete sandbox.env[key]
    }
  }

  // Ensure Playwright browsers path checks ~/.kausal/browsers when ~/.killstata-harness/browsers is absent
  if (!sandbox.env.PLAYWRIGHT_BROWSERS_PATH && !explicitExtraKeys.has("PLAYWRIGHT_BROWSERS_PATH")) {
    const kausalBrowsers = path.join(REAL_HOME, ".kausal", "browsers")
    const legacyBrowsers = path.join(REAL_HOME, ".killstata-harness", "browsers")
    if (existsSync(kausalBrowsers)) {
      sandbox.env.PLAYWRIGHT_BROWSERS_PATH = kausalBrowsers
    } else if (existsSync(legacyBrowsers)) {
      sandbox.env.PLAYWRIGHT_BROWSERS_PATH = legacyBrowsers
    }
  }

  return sandbox
}

export {
  assertCleanWindowsZipLayout,
  assertDataExcelBaseline,
  createFakeUvScript,
  createIsolatedSandbox,
  DATA_EXCEL_BASELINES,
  detectChromiumExecutable,
  encodeOpenAiSseChunks,
  findForbiddenZipEntries,
  findWindowsReleaseArtifacts,
  FROZEN_PROTOCOL_IDENTIFIERS,
  inspectZipEntries,
  KSH_ROOT,
  launchAuthedBrowser,
  openWorkspaceSse,
  PLAYWRIGHT_CORE_ENTRY,
  PYTHON_BIN,
  REAL_HOME,
  REPO_ROOT,
  runCmd,
  scanBufferForSecrets,
  scanBufferOrTextForSecrets,
  scanDirectoryForSecretLeaks,
  sha256File,
  startMockLlmServer,
  startOpaqueGateway,
  VERIFIED_UPSTREAM_BINARY_ALLOWLIST,
  verifySha256SumsStrict,
}

export type {
  AuthedBrowserSession,
  FakeUvConfig,
  ForbiddenZipEntryFinding,
  IsolatedSandbox,
  MockLlmReply,
  MockLlmServer,
  MockModelSpec,
  OpaqueGateway,
  RecordedLlmRequest,
  SandboxOptions,
  SecretLeakFinding,
  WindowsReleaseArtifacts,
  ZipEntryInfo,
}
