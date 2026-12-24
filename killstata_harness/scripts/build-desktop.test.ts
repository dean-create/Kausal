import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { shouldIncludeDesktopCodexVendorFile, stageDesktopRuntime } from "./build-desktop"

const tempDirs: string[] = []

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
})

function walkAll(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name)
    if (name.isDirectory()) out.push(...walkAll(full))
    else out.push(full)
  }
  return out
}

describe("stageDesktopRuntime", () => {
  test("stages slim desktop runtime without wheels, Python archives, or secrets", async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "kausal-desktop-stage-"))
    tempDirs.push(outDir)

    const res = await stageDesktopRuntime({ outDir, strictBins: false })
    expect(res.fileCount).toBeGreaterThan(20)
    expect(res.bundledBun).toBe(true)

    expect(existsSync(path.join(outDir, "apps/gateway/src/main.js"))).toBe(true)
    expect(existsSync(path.join(outDir, "apps/gateway/hooks/delivery-gate.ts"))).toBe(true)
    expect(existsSync(path.join(outDir, "apps/gateway/hooks/pretool-guard.ts"))).toBe(true)
    expect(existsSync(path.join(outDir, "apps/web/dist/index.html"))).toBe(true)
    expect(existsSync(path.join(outDir, "engine/requirements.lock"))).toBe(true)
    expect(existsSync(path.join(outDir, "config/base-instructions.md"))).toBe(true)

    const manifest = JSON.parse(readFileSync(path.join(outDir, "desktop-runtime-manifest.json"), "utf8"))
    expect(manifest.schema).toBe("kausal_desktop_runtime")
    expect(manifest.pythonStrategy).toBe("on_demand_two_layer_reuse")

    const files = walkAll(outDir)
    // Ensure zero offline wheelhouse bloat, unused Codex voice/code-mode-host assets, and zero secret/private leaks
    expect(files.some((f) => f.endsWith(".whl"))).toBe(false)
    expect(files.some((f) => /python-3\.\d+.*\.(zip|tar\.gz)$/i.test(f))).toBe(false)
    expect(files.some((f) => path.basename(f) === "token.md" || path.basename(f) === ".env")).toBe(false)
    expect(files.some((f) => f.includes(`${path.sep}evals${path.sep}`))).toBe(false)
    expect(files.some((f) => path.basename(f) === "codex-code-mode-host" || path.basename(f) === "codex-code-mode-host.exe")).toBe(false)
    expect(files.some((f) => f.split(path.sep).includes("voice"))).toBe(false)

    // On POSIX with Codex present, .bin/codex must be a self-contained shell wrapper using bundled bun (not host node)
    if (process.platform !== "win32" && res.bundledCodex) {
      const codexShim = path.join(outDir, ".cache/npm-codex/node_modules/.bin/codex")
      expect(existsSync(codexShim)).toBe(true)
      const shimText = readFileSync(codexShim, "utf8")
      expect(shimText.startsWith("#!/bin/sh")).toBe(true)
      expect(shimText).toContain("runtime/bun")
      expect(shimText).not.toContain("/usr/bin/env node")
    }
  })

  test("shouldIncludeDesktopCodexVendorFile trims unused code-mode-host, pdb, and voice assets on all platforms", () => {
    expect(shouldIncludeDesktopCodexVendorFile("aarch64-apple-darwin/bin/codex")).toBe(true)
    expect(shouldIncludeDesktopCodexVendorFile("aarch64-apple-darwin/codex-path/rg")).toBe(true)
    expect(shouldIncludeDesktopCodexVendorFile("x86_64-pc-windows-msvc/bin/codex.exe")).toBe(true)
    expect(shouldIncludeDesktopCodexVendorFile("aarch64-apple-darwin/bin/codex-code-mode-host")).toBe(false)
    expect(shouldIncludeDesktopCodexVendorFile("x86_64-pc-windows-msvc/bin/codex-code-mode-host.exe")).toBe(false)
    expect(shouldIncludeDesktopCodexVendorFile("aarch64-apple-darwin/codex-resources/voice/model.bin")).toBe(false)
    expect(shouldIncludeDesktopCodexVendorFile("x86_64-pc-windows-msvc/bin/codex.pdb")).toBe(false)
  })
})
