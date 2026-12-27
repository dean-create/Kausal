import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Delivery } from "../../../packages/contract/src"
import { inGatewayDataDir } from "../src/env"
import { startGateway } from "../src/http"
import { providers } from "../src/providers"
import { listRefereeCandidates, simulateRefereeReview } from "../src/referee-simulator"
import {
  deleteApiKey,
  deleteCustomProvider,
  getSettings,
  publicSettings,
  resolveAuxiliaryTarget,
  resolveUpstream,
  saveApiKey,
  saveCustomProvider,
  saveSettings,
} from "../src/settings"
import type { WorkspacePaths } from "../src/workspaces"

const PRIMARY_SECRET = "sk-primary-minimax-secret-11111111"
const AUX_SECRET = "sk-aux-agnes-secret-222222222222"
const ANTHROPIC_SECRET = "sk-ant-referee-secret-333333333333"
const CUSTOM_SECRET = "sk-custom-aux-secret-444444444444"

const tempDirs: string[] = []
let savedEnv: Record<string, string | undefined> = {}

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeWorkspaceWithDelivery(dataRoot: string): { wp: WorkspacePaths; deliveryId: string } {
  const wsId = randomUUID()
  const root = path.join(dataRoot, "workspaces", wsId)
  const wp: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    deliveries: path.join(root, "deliveries"),
    repro: path.join(root, "repro"),
    codexHome: path.join(root, "codex-home"),
  }
  for (const d of [wp.inputs, wp.outputs, wp.deliveries, wp.repro, wp.codexHome]) mkdirSync(d, { recursive: true })
  const deliveryId = randomUUID()
  const delivDir = path.join(wp.deliveries, deliveryId)
  const filesDir = path.join(delivDir, "files")
  mkdirSync(filesDir, { recursive: true })
  const mainBuf = Buffer.from(JSON.stringify({
    dependent: "y",
    nobs: 120,
    r2: 0.4,
    vcov_type: "cluster",
    clusters: { counts: { id: 30 } },
    coefficients: { names: ["treat"], estimate: [0.15], std_error: [0.04], t: [3.75], p: [0.001] },
  }))
  writeFileSync(path.join(filesDir, "main.json"), mainBuf)
  const delivery: Delivery = {
    id: deliveryId,
    threadId: randomUUID(),
    title: "辅助模型盲审测试交付",
    summary: "核心处理效应显著为正。",
    createdAt: Date.now(),
    files: [{ path: "main.json", size: mainBuf.byteLength, sha256: createHash("sha256").update(mainBuf).digest("hex"), role: "result" }],
    verification: "unverified",
    provenance: "script_reproduced",
    credibilityTier: "L2",
    reproduction: { status: "reproduced", reason: "ok", files: [{ path: "main.json", result: "match" }], note: "ok" },
    ledger: {
      estimation: true,
      decisions: [],
      mainResult: "main.json",
      checks: [],
    },
    inputs: [{ path: "panel.csv", size: 64, sha256: "b".repeat(64) }],
    environment: { python: "3.12" },
  }
  const raw = JSON.stringify(delivery, null, 2)
  writeFileSync(path.join(delivDir, "manifest.json"), raw)
  writeFileSync(path.join(wp.deliveries, `${deliveryId}.json`), raw)
  return { wp, deliveryId }
}

beforeEach(() => {
  savedEnv = {}
  const envKeys = new Set([
    "KAUSAL_DATA_DIR",
    "KILLSTATA_DATA_DIR",
    "UPSTREAM_BASE_URL",
    "KAUSAL_MODEL",
    "KILLSTATA_MODEL",
    "KAUSAL_PROVIDER",
    "KILLSTATA_PROVIDER",
    "UPSTREAM_PROVIDER",
    ...providers.flatMap((p) => p.envKeys),
  ])
  for (const k of envKeys) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("Shared auxiliaryModel settings persistence, validation, and resolution", () => {
  test("defaults to null, persists across primary switches, clears cleanly, and never alters primary upstream", () => {
    const dataRoot = makeTmp("ks-aux-persist-")
    inGatewayDataDir(dataRoot, () => {
      expect(getSettings().auxiliaryModel).toBeUndefined()
      expect(publicSettings().auxiliaryModel).toBeNull()

      saveApiKey("minimax", PRIMARY_SECRET)
      saveApiKey("agnes", AUX_SECRET)
      saveSettings({
        provider: "minimax",
        model: "MiniMax-M4",
        auxiliaryModel: { providerId: "agnes", model: "agnes-3.0-flash" },
      })

      expect(getSettings().auxiliaryModel).toEqual({ providerId: "agnes", model: "agnes-3.0-flash" })
      expect(publicSettings().auxiliaryModel).toEqual({ providerId: "agnes", model: "agnes-3.0-flash" })

      // Primary upstream stays pinned strictly to MiniMax-M4
      const primary = resolveUpstream()
      expect(primary.provider.id).toBe("minimax")
      expect(primary.settings.model).toBe("MiniMax-M4")
      expect(primary.apiKey).toBe(PRIMARY_SECRET)

      // Switching primary provider/model preserves cross-provider auxiliaryModel
      saveSettings({ provider: "deepseek", model: "deepseek-reasoner" })
      expect(getSettings().auxiliaryModel).toEqual({ providerId: "agnes", model: "agnes-3.0-flash" })

      // Clearing auxiliaryModel sets it back to null and removes key from disk
      saveSettings({ auxiliaryModel: null })
      expect(getSettings().auxiliaryModel).toBeUndefined()
      expect(publicSettings().auxiliaryModel).toBeNull()
      const disk = JSON.parse(readFileSync(path.join(dataRoot, "settings.json"), "utf8"))
      expect(disk.auxiliaryModel).toBeUndefined()
    })
  })

  test("rejects unknown providerId, empty/malformed model, non-objects, and unexpected fields without mutating disk", () => {
    const dataRoot = makeTmp("ks-aux-validate-")
    inGatewayDataDir(dataRoot, () => {
      saveSettings({ provider: "deepseek", model: "deepseek-chat", auxiliaryModel: { providerId: "agnes", model: "agnes-3.0-flash" } })
      const settingsFile = path.join(dataRoot, "settings.json")
      const before = readFileSync(settingsFile, "utf8")

      const invalidPayloads: unknown[] = [
        "",
        "agnes/agnes-3.0-flash",
        123,
        true,
        [],
        {},
        { providerId: "unknown-provider-xyz", model: "some-model" },
        { providerId: "", model: "agnes-3.0-flash" },
        { providerId: " agnes", model: "agnes-3.0-flash" },
        { providerId: "agnes\n", model: "agnes-3.0-flash" },
        { providerId: "agnes\uD800", model: "agnes-3.0-flash" },
        { providerId: "agnes", model: "" },
        { providerId: "agnes", model: "   " },
        { providerId: "agnes", model: " agnes-3.0-flash" },
        { providerId: "agnes", model: "agnes\nflash" },
        { providerId: "agnes", model: "agnes\x00flash" },
        { providerId: "agnes", model: "agnes\uD800flash" },
        { providerId: "agnes", model: "a".repeat(201) },
        { providerId: "agnes", model: "agnes-3.0-flash", apiKey: AUX_SECRET },
      ]
      for (const bad of invalidPayloads) {
        expect(() => saveSettings({ auxiliaryModel: bad as any })).toThrow()
      }
      expect(readFileSync(settingsFile, "utf8")).toBe(before)
      expect(getSettings().auxiliaryModel).toEqual({ providerId: "agnes", model: "agnes-3.0-flash" })
    })
  })

  test("degrades corrupted auxiliaryModel on disk safely without crashing reads", () => {
    const dataRoot = makeTmp("ks-aux-corrupt-")
    writeFileSync(
      path.join(dataRoot, "settings.json"),
      JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        auxiliaryModel: { providerId: "deleted-provider", model: "bad\nmodel" },
      }),
    )
    inGatewayDataDir(dataRoot, () => {
      expect(getSettings().auxiliaryModel).toBeUndefined()
      expect(publicSettings().auxiliaryModel).toBeNull()
      expect(resolveAuxiliaryTarget().source).toBe("primary")
    })
  })

  test("resolveAuxiliaryTarget routes to configured cross-provider / same-provider / custom / keyless auxiliary, falls back cleanly when unset or unconfigured, and never exposes API keys", () => {
    const dataRoot = makeTmp("ks-aux-resolve-")
    inGatewayDataDir(dataRoot, () => {
      saveApiKey("minimax", PRIMARY_SECRET)
      saveSettings({ provider: "minimax", model: "MiniMax-M4", baseURL: "http://127.0.0.1:9191/v1" })

      // 1. Unset -> primary fallback
      const tDefault = resolveAuxiliaryTarget()
      expect(tDefault.source).toBe("primary")
      expect(tDefault.providerId).toBe("minimax")
      expect(tDefault.model).toBe("MiniMax-M4")
      expect(tDefault.baseURL).toBe("http://127.0.0.1:9191/v1")
      expect(tDefault.configured).toBe(true)
      expect(JSON.stringify(tDefault)).not.toContain(PRIMARY_SECRET)

      // 2. Configured cross-provider without API key -> falls back to primary
      saveSettings({ auxiliaryModel: { providerId: "agnes", model: "agnes-3.0-flash" } })
      const tNoKey = resolveAuxiliaryTarget()
      expect(tNoKey.source).toBe("primary")
      expect(tNoKey.providerId).toBe("minimax")
      expect(tNoKey.model).toBe("MiniMax-M4")

      // 3. Add Agnes API key -> resolves to auxiliary target with Agnes baseURL (never primary's custom baseURL)
      saveApiKey("agnes", AUX_SECRET)
      const tCross = resolveAuxiliaryTarget()
      expect(tCross.source).toBe("auxiliary")
      expect(tCross.providerId).toBe("agnes")
      expect(tCross.model).toBe("agnes-3.0-flash")
      expect(tCross.baseURL).toBe("https://apihub.agnes-ai.com/v1")
      expect(tCross.configured).toBe(true)
      expect(JSON.stringify(tCross)).not.toContain(PRIMARY_SECRET)
      expect(JSON.stringify(tCross)).not.toContain(AUX_SECRET)

      // 4. Delete Agnes key -> gracefully falls back to primary again
      deleteApiKey("agnes")
      expect(resolveAuxiliaryTarget().source).toBe("primary")

      // 5. Same-provider auxiliary inherits primary custom baseURL/region/protocol
      saveSettings({ auxiliaryModel: { providerId: "minimax", model: "MiniMax-M3.1-Flash" } })
      const tSame = resolveAuxiliaryTarget()
      expect(tSame.source).toBe("auxiliary")
      expect(tSame.providerId).toBe("minimax")
      expect(tSame.model).toBe("MiniMax-M3.1-Flash")
      expect(tSame.baseURL).toBe("http://127.0.0.1:9191/v1")

      // 6. Keyless provider (ollama) works without API key
      saveSettings({ auxiliaryModel: { providerId: "ollama", model: "qwen2.5:7b" } })
      const tKeyless = resolveAuxiliaryTarget()
      expect(tKeyless.source).toBe("auxiliary")
      expect(tKeyless.providerId).toBe("ollama")
      expect(tKeyless.model).toBe("qwen2.5:7b")
      expect(tKeyless.configured).toBe(true)

      // 7. Custom provider as auxiliary + auto-cleanup when custom provider deleted
      const custom = saveCustomProvider({
        id: "custom-aux",
        name: "My Aux Relay",
        protocol: "anthropic-messages",
        baseURL: "https://aux.example.com/anthropic",
        defaultModel: "claude-haiku-4-5",
      })
      saveApiKey(custom.id, CUSTOM_SECRET)
      saveSettings({ auxiliaryModel: { providerId: custom.id, model: "claude-haiku-4-5" } })
      const tCustom = resolveAuxiliaryTarget()
      expect(tCustom.source).toBe("auxiliary")
      expect(tCustom.providerId).toBe("custom-aux")
      expect(tCustom.protocol).toBe("anthropic-messages")
      expect(tCustom.baseURL).toBe("https://aux.example.com/anthropic")
      expect(JSON.stringify(tCustom)).not.toContain(CUSTOM_SECRET)

      deleteCustomProvider(custom.id)
      expect(getSettings().auxiliaryModel).toBeUndefined()
      expect(publicSettings().auxiliaryModel).toBeNull()
      expect(resolveAuxiliaryTarget().source).toBe("primary")
      expect(existsSync(path.join(dataRoot, "settings.json"))).toBe(true)

      // 8. Malformed settingsOverride falls back cleanly to primary
      const badOverride = resolveAuxiliaryTarget({
        ...getSettings(),
        auxiliaryModel: { providerId: "agnes", model: "" },
      })
      expect(badOverride.source).toBe("primary")
    })
  })

  test("HTTP GET/PUT /api/settings persists, validates, clears auxiliaryModel and never leaks API keys", async () => {
    const dataRoot = makeTmp("ks-aux-http-")
    process.env.KILLSTATA_DATA_DIR = dataRoot
    const gw = startGateway({ port: 0 })
    const base = `http://127.0.0.1:${gw.server.port}`
    const headers = { origin: base, cookie: `ks_session=${gw.session}`, "content-type": "application/json" }
    const call = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
      const text = await r.text()
      return { status: r.status, text, json: () => JSON.parse(text) }
    }
    try {
      expect((await call("PUT", "/api/settings/credentials", { provider: "minimax", apiKey: PRIMARY_SECRET })).status).toBe(200)
      expect((await call("PUT", "/api/settings/credentials", { provider: "agnes", apiKey: AUX_SECRET })).status).toBe(200)

      const initial = await call("GET", "/api/settings")
      expect(initial.status).toBe(200)
      expect(initial.json().auxiliaryModel).toBeNull()
      expect(initial.text).not.toContain(PRIMARY_SECRET)
      expect(initial.text).not.toContain(AUX_SECRET)

      const setRes = await call("PUT", "/api/settings", {
        auxiliaryModel: { providerId: "agnes", model: "agnes-3.0-flash" },
      })
      expect(setRes.status).toBe(200)
      expect(setRes.json().auxiliaryModel).toEqual({ providerId: "agnes", model: "agnes-3.0-flash" })
      expect(setRes.text).not.toContain(PRIMARY_SECRET)
      expect(setRes.text).not.toContain(AUX_SECRET)

      const badProv = await call("PUT", "/api/settings", {
        auxiliaryModel: { providerId: "no-such-vendor", model: "m" },
      })
      expect(badProv.status).toBe(400)

      const badModel = await call("PUT", "/api/settings", {
        auxiliaryModel: { providerId: "agnes", model: "" },
      })
      expect(badModel.status).toBe(400)

      const cleared = await call("PUT", "/api/settings", { auxiliaryModel: null })
      expect(cleared.status).toBe(200)
      expect(cleared.json().auxiliaryModel).toBeNull()
    } finally {
      await gw.stopAndWait()
    }
  })

  test("referee-simulator routes default calls to configured auxiliaryModel and respects explicit overrides and fallback", async () => {
    const dataRoot = makeTmp("ks-aux-referee-")
    const { wp, deliveryId } = makeWorkspaceWithDelivery(dataRoot)
    process.env.MINIMAX_API_KEY = PRIMARY_SECRET
    process.env.AGNES_API_KEY = AUX_SECRET
    process.env.ANTHROPIC_API_KEY = ANTHROPIC_SECRET

    await inGatewayDataDir(dataRoot, async () => {
      saveSettings({
        provider: "minimax",
        model: "MiniMax-M4",
        auxiliaryModel: { providerId: "agnes", model: "agnes-3.0-flash" },
      })

      // Candidate list puts auxiliaryModel first with its exact model
      const candidates = listRefereeCandidates()
      expect(candidates[0]).toMatchObject({
        providerId: "agnes",
        model: "agnes-3.0-flash",
        blindMode: "heterogeneous",
      })
      expect(JSON.stringify(candidates)).not.toContain(AUX_SECRET)
      expect(JSON.stringify(candidates)).not.toContain(PRIMARY_SECRET)

      let capturedUrl = ""
      let capturedModel = ""
      const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url)
        const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string }
        capturedModel = body.model ?? ""
        const reviewPayload = JSON.stringify({
          overallDecision: "minor_revision",
          summary: "辅助模型盲审完成。",
          comments: [
            { id: "R1", severity: "minor", title: "补充稳健性", critique: "建议检验替代控制变量。", evidenceRef: "主系数表", actionPrompt: "补充稳健性检验。" },
          ],
        })
        if (capturedUrl.includes("/messages")) {
          return Response.json({ content: [{ type: "text", text: reviewPayload }] })
        }
        return Response.json({ choices: [{ message: { content: reviewPayload } }] })
      }) as unknown as typeof fetch

      // Default referee call (no explicit providerId/model) routes to auxiliaryModel
      const auxReview = await simulateRefereeReview(wp, { deliveryId, journal: "aer" }, { fetchFn: mockFetch })
      expect(auxReview.providerId).toBe("agnes")
      expect(auxReview.model).toBe("agnes-3.0-flash")
      expect(capturedUrl).toContain("agnes-ai.com")
      expect(capturedModel).toBe("agnes-3.0-flash")

      // Explicit provider override still wins over auxiliaryModel
      const overrideReview = await simulateRefereeReview(
        wp,
        { deliveryId, journal: "qje", providerId: "anthropic", model: "claude-sonnet-4" },
        { fetchFn: mockFetch },
      )
      expect(overrideReview.providerId).toBe("anthropic")
      expect(overrideReview.model).toBe("claude-sonnet-4")

      // Removing auxiliary provider key falls back to remaining configured providers
      delete process.env.AGNES_API_KEY
      const afterKeyRemoved = listRefereeCandidates()
      expect(afterKeyRemoved.some((c) => c.providerId === "agnes")).toBe(false)
      expect(afterKeyRemoved[0]!.providerId).toBe("anthropic")
    })
  })
})
