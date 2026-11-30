import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  assertCleanWindowsZipLayout,
  assertDataExcelBaseline,
  createIsolatedSandbox,
  DATA_EXCEL_BASELINES,
  findForbiddenZipEntries,
  findWindowsReleaseArtifacts,
  FROZEN_PROTOCOL_IDENTIFIERS,
  inspectZipEntries,
  launchAuthedBrowser,
  PYTHON_BIN,
  runCmd,
  scanBufferForSecrets,
  scanBufferOrTextForSecrets,
  scanDirectoryForSecretLeaks,
  sha256File,
  startMockLlmServer,
  startOpaqueGateway,
  VERIFIED_UPSTREAM_BINARY_ALLOWLIST,
  verifySha256SumsStrict,
} from "./_harness"

let initialBaselines: Record<string, string> = {}

beforeAll(async () => {
  initialBaselines = await assertDataExcelBaseline()
})

afterAll(async () => {
  const finalBaselines = await assertDataExcelBaseline()
  expect(finalBaselines).toEqual(initialBaselines)
})

describe("Tier 0: Opaque-box E2E infrastructure self-test", () => {
  test("data/*.xlsx SHA-256 baselines match frozen read-only checksums", async () => {
    const verified = await assertDataExcelBaseline()
    expect(Object.keys(verified).sort()).toEqual(
      Object.keys(DATA_EXCEL_BASELINES).sort(),
    )
    for (const [relPath, expected] of Object.entries(DATA_EXCEL_BASELINES)) {
      expect(verified[relPath]).toBe(expected)
    }
    expect(FROZEN_PROTOCOL_IDENTIFIERS.pythonPackage).toBe(
      "killstata_econometrics_engine",
    )
  })

  test("createIsolatedSandbox strips real API keys, sets isolated HOME/TMPDIR, and cleans up 0o444 files", async () => {
    const prevDeepSeek = process.env.DEEPSEEK_API_KEY
    const prevOpenAi = process.env.OPENAI_API_KEY
    const prevUpstream = process.env.UPSTREAM_BASE_URL
    process.env.DEEPSEEK_API_KEY = "sk-tier0-synthetic-test-key-1234567890"
    process.env.OPENAI_API_KEY = "sk-tier0-openai-synthetic-1234567890"
    process.env.UPSTREAM_BASE_URL = "https://example.invalid/v1"

    let sandboxRoot = ""
    try {
      const sandbox = createIsolatedSandbox("tier0-sandbox", {
        dataDirMode: "both",
        copyDataFiles: true,
      })
      sandboxRoot = sandbox.root

      expect(sandbox.env.DEEPSEEK_API_KEY).toBeUndefined()
      expect(Object.hasOwn(sandbox.env, "DEEPSEEK_API_KEY")).toBe(false)
      expect(Object.hasOwn(sandbox.env, "OPENAI_API_KEY")).toBe(false)
      expect(Object.hasOwn(sandbox.env, "UPSTREAM_BASE_URL")).toBe(false)

      expect(sandbox.env.PORT).toBe("0")
      expect(sandbox.env.HOME).toBe(sandbox.homeDir)
      expect(sandbox.env.USERPROFILE).toBe(sandbox.homeDir)
      expect(sandbox.env.TMPDIR).toBe(sandbox.tmpDir)
      expect(sandbox.env.KAUSAL_DATA_DIR).toBe(sandbox.dataDir)
      expect(sandbox.env.KILLSTATA_DATA_DIR).toBe(sandbox.dataDir)

      // Verify copied data files match baseline without touching originals
      expect(sandbox.copiedDataDir).not.toBeNull()
      const copiedDid = path.join(sandbox.copiedDataDir!, "did.xlsx")
      expect(await sha256File(copiedDid)).toBe(
        DATA_EXCEL_BASELINES["data/did.xlsx"],
      )

      // Create 0o444 read-only file inside 0o555 read-only directory to test cleanup
      const lockedDir = path.join(sandbox.dataDir, "locked_ro_dir")
      mkdirSync(lockedDir, { recursive: true })
      const lockedFile = path.join(lockedDir, "readonly.txt")
      writeFileSync(lockedFile, "immutable-fixture", "utf8")
      chmodSync(lockedFile, 0o444)
      chmodSync(lockedDir, 0o555)

      await sandbox.cleanup()
      expect(existsSync(sandboxRoot)).toBe(false)
    } finally {
      if (prevDeepSeek === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = prevDeepSeek
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevOpenAi
      if (prevUpstream === undefined) delete process.env.UPSTREAM_BASE_URL
      else process.env.UPSTREAM_BASE_URL = prevUpstream
    }
  })

  test("startMockLlmServer serves /v1/models, /api/tags, and SSE /v1/chat/completions on ephemeral port !== 3090", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "mock-llama", name: "Mock Llama" }],
    })
    try {
      expect(mock.port).toBeGreaterThan(0)
      expect(mock.port).not.toBe(3090)

      const modelsRes = await fetch(`${mock.baseUrlV1}/models`)
      expect(modelsRes.status).toBe(200)
      const modelsJson = (await modelsRes.json()) as {
        data: Array<{ id: string }>
      }
      expect(modelsJson.data[0]?.id).toBe("mock-llama")

      const tagsRes = await fetch(`${mock.url}/api/tags`)
      expect(tagsRes.status).toBe(200)
      const tagsJson = (await tagsRes.json()) as {
        models: Array<{ name: string }>
      }
      expect(tagsJson.models[0]?.name).toBe("mock-llama")

      mock.enqueue({
        type: "tool_call",
        name: "research_inspect",
        arguments: { action: "list" },
        callId: "call_tier0",
      })
      mock.enqueue({ type: "text", text: "tier0-sse-hello" })

      const toolRes = await fetch(`${mock.baseUrlV1}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "mock-llama",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      })
      expect(toolRes.status).toBe(200)
      expect(toolRes.headers.get("content-type")).toContain("text/event-stream")
      const toolBody = await toolRes.text()
      expect(toolBody).toContain("research_inspect")
      expect(toolBody).toContain("call_tier0")
      expect(toolBody).toContain("data: [DONE]")

      const sseRes = await fetch(`${mock.baseUrlV1}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "mock-llama",
          stream: true,
          messages: [{ role: "user", content: "next" }],
        }),
      })
      expect(sseRes.status).toBe(200)
      const sseBody = await sseRes.text()
      expect(sseBody).toContain("tier0-sse-hello")
      expect(sseBody).toContain("data: [DONE]")
      expect(mock.requests.length).toBe(4)
    } finally {
      mock.stop()
    }
  })

  test("startOpaqueGateway boots on ephemeral port !== 3090, redeems ?token= cookie, fetches /api/health, and stops cleanly", async () => {
    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("tier0-gw", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })

    const gw = await startOpaqueGateway(sandbox)
    try {
      expect(gw.port).toBeGreaterThan(0)
      expect(gw.port).not.toBe(3090)
      expect(gw.origin).toBe(`http://127.0.0.1:${gw.port}`)
      expect(gw.launchUrl).toContain(`http://127.0.0.1:${gw.port}/?token=`)

      // Unauthenticated request must be rejected with 401
      const unauth = await fetch(`${gw.origin}/api/health`)
      expect(unauth.status).toBe(401)

      // Authenticated request via ?token= cookie exchange returns 200
      const health = await gw.getHealth()
      expect(health.status).toBe(200)
      expect(health.data?.ok).toBe(true)
      expect(typeof health.data?.version).toBe("string")
      expect(health.data?.modelConfigured).toBe(true)

      // Ensure no real secrets leaked in Gateway stdout/stderr
      expect(scanBufferOrTextForSecrets(gw.stdout())).toEqual([])
      expect(scanBufferOrTextForSecrets(gw.stderr())).toEqual([])
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  })

  test("launchAuthedBrowser opens ephemeral Gateway UI in headless Chromium, renders DOM, and records zero pageerrors", async () => {
    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("tier0-browser", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })

    const gw = await startOpaqueGateway(sandbox)
    let session: Awaited<ReturnType<typeof launchAuthedBrowser>> | null = null
    try {
      expect(gw.port).not.toBe(3090)
      session = await launchAuthedBrowser(gw.launchUrl)
      expect(session.responseStatus).toBe(200)

      const title = await session.page.title()
      expect(title.trim().length).toBeGreaterThan(0)

      const bodyText = await session.page.evaluate(
        () => document.body?.innerText ?? "",
      )
      expect(bodyText.trim().length).toBeGreaterThan(0)
      expect(session.pageErrors).toEqual([])
      expect(session.consoleErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  })

  test("scanBufferOrTextForSecrets & findWindowsReleaseArtifacts behave deterministically", () => {
    expect(scanBufferOrTextForSecrets("clean Kausal build output")).toEqual([])
    const bad = scanBufferOrTextForSecrets(
      "leak: sk-abcdefghijklmnop1234 DEEPSEEK_API_KEY=abcdef123456 token.md",
    )
    expect(bad.length).toBeGreaterThanOrEqual(3)

    const artifacts = findWindowsReleaseArtifacts()
    expect(artifacts).toHaveProperty("zipPath")
    expect(artifacts).toHaveProperty("exePath")
    expect(artifacts).toHaveProperty("sha256SumsPath")
    expect(artifacts).toHaveProperty("installDocPath")
    expect(artifacts).toHaveProperty("checklistPath")
  })

  test("scanBufferForSecrets & scanBufferOrTextForSecrets detect UTF-16LE (even/odd offset), null-stripped ASCII, YAML/INI/JSON secrets, and standalone .env", () => {
    const cleanPe = Buffer.concat([
      Buffer.from("MZ\x90\x00"),
      Buffer.from("process.env.DEEPSEEK_API_KEY\n.env.local\nKausal clean binary", "utf8"),
    ])
    expect(scanBufferForSecrets(cleanPe)).toEqual([])
    expect(scanBufferOrTextForSecrets(cleanPe.toString("latin1"))).toEqual([])

    // UTF-16LE even offset (4-byte prefix) inside PE-like buffer
    const utf16EvenLeak = Buffer.concat([
      Buffer.from([0x4d, 0x5a, 0x90, 0x00]),
      Buffer.from("sk-live1234567890abcdef", "utf16le"),
    ])
    expect(scanBufferForSecrets(utf16EvenLeak).length).toBeGreaterThan(0)
    expect(
      scanBufferOrTextForSecrets(utf16EvenLeak.toString("latin1")).length,
    ).toBeGreaterThan(0)

    // UTF-16LE odd offset (5-byte prefix) with sk-ant-
    const utf16OddLeak = Buffer.concat([
      Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x01]),
      Buffer.from("sk-ant-api03-abcdef123456", "utf16le"),
    ])
    const oddHits = scanBufferForSecrets(utf16OddLeak)
    expect(oddHits.some((h) => h.includes("utf16le+1"))).toBe(true)

    // YAML/INI/TOML/JSON key-value secrets & standalone .env
    const yamlHits = scanBufferForSecrets(
      Buffer.from('api_key: "sk-proj-12345678"\nOPENAI_API_KEY: "abcdef123456"\n', "utf8"),
    )
    expect(yamlHits.length).toBeGreaterThanOrEqual(2)

    const envHits = scanBufferOrTextForSecrets("bundled file: .env")
    expect(envHits.some((h) => h.includes(".env"))).toBe(true)
  })

  test("inspectZipEntries & assertCleanWindowsZipLayout detect ZIP symlinks, root .env/did.xlsx/token.md, traversal, and backslashes", async () => {
    const sandbox = createIsolatedSandbox("tier0-zip-audit")
    try {
      const pyBin = existsSync(PYTHON_BIN) ? PYTHON_BIN : "python3"
      const cleanZip = path.join(sandbox.root, "clean.zip")
      const dirtyZip = path.join(sandbox.root, "dirty.zip")

      const genScript = [
        "import sys, zipfile",
        "clean_zip, dirty_zip = sys.argv[1], sys.argv[2]",
        "with zipfile.ZipFile(clean_zip, 'w') as zf:",
        "    zf.writestr('release-manifest.json', '{\"schema\":\"killstata_release\"}')",
        "    zf.writestr('apps/web/dist/index.html', '<html>Kausal</html>')",
        "with zipfile.ZipFile(dirty_zip, 'w') as zf:",
        "    zf.writestr('apps/web/dist/index.html', '<html>Kausal</html>')",
        "    zf.writestr('.env', 'DEEPSEEK_API_KEY=secret')",
        "    zf.writestr('token.md', 'sk-live1234567890abcdef')",
        "    zf.writestr('did.xlsx', b'PK\\x03\\x04fake')",
        "    zf.writestr('../evil_escape.txt', 'escape')",
        "    zf.writestr('win\\\\bad.txt', 'backslash')",
        "    zf.writestr('evals/case.json', '{}')",
        "    sym = zipfile.ZipInfo('runtime/evil_link')",
        "    sym.create_system = 3",
        "    sym.external_attr = (0o120777 << 16)",
        "    zf.writestr(sym, '/etc/passwd')",
      ].join("\n")

      const genRes = await runCmd([pyBin, "-c", genScript, cleanZip, dirtyZip], {
        cwd: sandbox.root,
      })
      expect(genRes.exitCode, genRes.stderr).toBe(0)

      const cleanEntries = await assertCleanWindowsZipLayout(cleanZip)
      expect(cleanEntries.length).toBe(2)
      expect(findForbiddenZipEntries(cleanEntries)).toEqual([])

      const dirtyEntries = await inspectZipEntries(dirtyZip)
      expect(dirtyEntries.some((e) => e.filename === "runtime/evil_link" && e.isSymlink)).toBe(
        true,
      )
      const findings = findForbiddenZipEntries(dirtyEntries)
      expect(findings.some((f) => f.filename === ".env")).toBe(true)
      expect(findings.some((f) => f.filename === "token.md")).toBe(true)
      expect(findings.some((f) => f.filename === "did.xlsx")).toBe(true)
      expect(findings.some((f) => f.filename === "../evil_escape.txt")).toBe(true)
      expect(findings.some((f) => f.filename === "win\\bad.txt")).toBe(true)
      expect(findings.some((f) => f.filename === "evals/case.json")).toBe(true)
      expect(findings.some((f) => f.filename === "runtime/evil_link")).toBe(true)

      await expect(assertCleanWindowsZipLayout(dirtyZip)).rejects.toThrow(
        /Forbidden ZIP entries/,
      )
    } finally {
      await sandbox.cleanup()
    }
  })

  test("scanDirectoryForSecretLeaks catches symlinks, non-whitelist YAML secrets, and PE UTF-16LE leaks while skipping opaque PNG/ZIP", async () => {
    const sandbox = createIsolatedSandbox("tier0-dir-leak")
    try {
      const cleanDir = path.join(sandbox.root, "clean_release")
      const dirtyDir = path.join(sandbox.root, "dirty_release")
      mkdirSync(path.join(cleanDir, "assets"), { recursive: true })
      mkdirSync(path.join(dirtyDir, "config"), { recursive: true })

      // Clean opaque PNG & clean JS
      writeFileSync(
        path.join(cleanDir, "assets/logo.png"),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
      )
      writeFileSync(path.join(cleanDir, "app.js"), "console.log('Kausal')\n", "utf8")
      expect(scanDirectoryForSecretLeaks(cleanDir)).toEqual([])

      // Dirty: YAML secret, forbidden root .env, symlink, and PE with UTF-16LE secret
      writeFileSync(
        path.join(dirtyDir, "config/keys.yaml"),
        "upstream:\n  api_key: sk-live1234567890abcdef\n",
        "utf8",
      )
      writeFileSync(path.join(dirtyDir, ".env"), "OPENAI_API_KEY=sk-1234567890abcdef\n")
      writeFileSync(
        path.join(dirtyDir, "Kausal.exe"),
        Buffer.concat([
          Buffer.from("MZ\x90\x00"),
          Buffer.from("sk-live1234567890abcdef", "utf16le"),
        ]),
      )
      symlinkSync(path.join(cleanDir, "app.js"), path.join(dirtyDir, "link.js"))

      const leaks = scanDirectoryForSecretLeaks(dirtyDir)
      expect(leaks.some((l) => l.path === "config/keys.yaml")).toBe(true)
      expect(leaks.some((l) => l.path === ".env")).toBe(true)
      expect(leaks.some((l) => l.path === "Kausal.exe")).toBe(true)
      expect(leaks.some((l) => l.path === "link.js" && l.reason.includes("symlink"))).toBe(
        true,
      )
    } finally {
      await sandbox.cleanup()
    }
  })

  test("VERIFIED_UPSTREAM_BINARY_ALLOWLIST rejects modified binaries (wrong SHA-256) and unallowlisted sk-* tokens", async () => {
    const sandbox = createIsolatedSandbox("tier0-allowlist-neg")
    try {
      const codexRel =
        ".cache/npm-codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe"
      const dllRel =
        ".cache/npm-codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/codex-resources/voice/bin/gio-2.0-0.dll"

      const codexPath = path.join(sandbox.root, codexRel)
      const dllPath = path.join(sandbox.root, dllRel)
      mkdirSync(path.dirname(codexPath), { recursive: true })
      mkdirSync(path.dirname(dllPath), { recursive: true })

      // Modified PE binary at the exact allowlisted relPath (contains only allowlisted constant, but SHA-256 differs)
      writeFileSync(
        codexPath,
        Buffer.concat([
          Buffer.from("MZ\x90\x00"),
          Buffer.from("sk-svcacct-fedramp-authentication\0", "utf8"),
        ]),
      )
      writeFileSync(
        dllPath,
        Buffer.concat([
          Buffer.from("MZ\x90\x00"),
          Buffer.from("-----BEGIN ENCRYPTED PRIVATE KEY-----\0", "utf8"),
        ]),
      )

      const leaks = scanDirectoryForSecretLeaks(sandbox.root)
      expect(leaks.some((l) => l.path === codexRel && l.reason.includes("sk-*"))).toBe(true)
      expect(leaks.some((l) => l.path === dllRel && l.reason.includes("PEM"))).toBe(true)

      // Even if allowedSkTokens is active, any unallowlisted sk-* token must still fail
      const allowEntry = VERIFIED_UPSTREAM_BINARY_ALLOWLIST[codexRel]!
      const unallowlistedHits = scanBufferForSecrets(
        Buffer.from("MZ\x90\x00sk-svcacct-fedramp-authentication\0sk-real-leak-1234567890\0", "utf8"),
        { allowedSkTokens: allowEntry.allowedSkTokens },
      )
      expect(unallowlistedHits.length).toBeGreaterThan(0)
    } finally {
      await sandbox.cleanup()
    }
  })

  test("verifySha256SumsStrict validates hashes and rejects missing files, missing requiredFiles, malformed lines, and mismatches", async () => {
    const sandbox = createIsolatedSandbox("tier0-sha-strict")
    try {
      const relDir = path.join(sandbox.root, "rel")
      mkdirSync(relDir, { recursive: true })
      const exePath = path.join(relDir, "Kausal.exe")
      const zipPath = path.join(relDir, "Kausal-win-x64.zip")
      writeFileSync(exePath, "fake-exe-payload")
      writeFileSync(zipPath, "fake-zip-payload")
      const exeHash = await sha256File(exePath)
      const zipHash = await sha256File(zipPath)

      const sumsPath = path.join(relDir, "SHA256SUMS.txt")
      writeFileSync(
        sumsPath,
        `${exeHash}  Kausal.exe\n${zipHash} *Kausal-win-x64.zip\n`,
      )

      const ok = await verifySha256SumsStrict(sumsPath, relDir, [
        "Kausal.exe",
        "Kausal-win-x64.zip",
      ])
      expect(ok).toEqual({
        "Kausal.exe": exeHash,
        "Kausal-win-x64.zip": zipHash,
      })

      // Missing requiredFile
      await expect(
        verifySha256SumsStrict(sumsPath, relDir, [
          "Kausal.exe",
          "Kausal-win-x64.zip",
          "MISSING_REQUIRED.txt",
        ]),
      ).rejects.toThrow(/Required file missing/)

      // Listed file missing on disk
      const ghostSums = path.join(relDir, "SHA256SUMS.ghost.txt")
      writeFileSync(
        ghostSums,
        `${exeHash}  Kausal.exe\n${zipHash}  ghost-missing.zip\n`,
      )
      await expect(
        verifySha256SumsStrict(ghostSums, relDir, ["Kausal.exe"]),
      ).rejects.toThrow(/missing file on disk/)

      // Malformed line
      const badSums = path.join(relDir, "SHA256SUMS.bad.txt")
      writeFileSync(badSums, `${exeHash}  Kausal.exe\nnot-a-valid-line\n`)
      await expect(
        verifySha256SumsStrict(badSums, relDir, ["Kausal.exe"]),
      ).rejects.toThrow(/Malformed SHA256SUMS/)

      // Hash mismatch
      const mismatchSums = path.join(relDir, "SHA256SUMS.mismatch.txt")
      writeFileSync(mismatchSums, `${"0".repeat(64)}  Kausal.exe\n`)
      await expect(
        verifySha256SumsStrict(mismatchSums, relDir, ["Kausal.exe"]),
      ).rejects.toThrow(/SHA-256 mismatch/)
    } finally {
      await sandbox.cleanup()
    }
  })

  test("startMockLlmServer returns application/json for Anthropic /v1/messages when stream is false", async () => {
    const mock = startMockLlmServer()
    try {
      mock.enqueue({
        type: "tool_call",
        name: "research_inspect",
        arguments: { action: "list" },
        callId: "toolu_tier0",
      })
      mock.enqueue({ type: "text", text: "anthropic-non-stream-ok" })

      const toolRes = await fetch(`${mock.baseUrlV1}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-mock",
          stream: false,
          messages: [{ role: "user", content: "inspect" }],
        }),
      })
      expect(toolRes.status).toBe(200)
      expect(toolRes.headers.get("content-type")).toContain("application/json")
      const toolJson = (await toolRes.json()) as {
        stop_reason: string
        content: Array<{ type: string; id: string; name: string; input: unknown }>
      }
      expect(toolJson.stop_reason).toBe("tool_use")
      expect(toolJson.content[0]).toEqual({
        type: "tool_use",
        id: "toolu_tier0",
        name: "research_inspect",
        input: { action: "list" },
      })

      const textRes = await fetch(`${mock.baseUrlV1}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-mock",
          stream: false,
          messages: [{ role: "user", content: "done" }],
        }),
      })
      expect(textRes.status).toBe(200)
      expect(textRes.headers.get("content-type")).toContain("application/json")
      const textJson = (await textRes.json()) as {
        stop_reason: string
        content: Array<{ type: string; text: string }>
      }
      expect(textJson.stop_reason).toBe("end_turn")
      expect(textJson.content[0]?.text).toBe("anthropic-non-stream-ok")
    } finally {
      mock.stop()
    }
  })
})
