import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Delivery } from "../../../packages/contract/src"
import { inGatewayDataDir } from "../src/env"
import { applyRecipeCapsule, exportRecipeCapsule, MAX_RECIPE_BYTES, RecipeCapsuleError, validateRecipeCapsule } from "../src/recipe-capsule"
import {
  buildResponseToReferees,
  listRefereeCandidates,
  listRefereeReviews,
  RefereeError,
  simulateRefereeReview,
} from "../src/referee-simulator"
import { listAllProviders } from "../src/settings"
import type { WorkspacePaths } from "../src/workspaces"

const tempDirs: string[] = []
let savedEnv: Record<string, string | undefined> = {}

const DEEPSEEK_KEY = "sk-deepseek-secret-unit-111111111111"
const ANTHROPIC_KEY = "sk-ant-secret-unit-2222222222222222"
const HISTORY_CANARY = "SECRET_CONVERSATION_CANARY_99887766"

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeWorkspace(dataRoot: string): WorkspacePaths {
  const id = randomUUID()
  const root = path.join(dataRoot, "workspaces", id)
  const wp: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    deliveries: path.join(root, "deliveries"),
    repro: path.join(root, "repro"),
    codexHome: path.join(root, "codex-home"),
  }
  for (const d of [wp.inputs, wp.outputs, wp.deliveries, wp.repro, wp.codexHome, path.join(root, "sessions")]) {
    mkdirSync(d, { recursive: true })
  }
  writeFileSync(path.join(root, "sessions", "rollout.jsonl"), JSON.stringify({ role: "user", text: HISTORY_CANARY }))
  return wp
}

function seedDelivery(wp: WorkspacePaths, opts: { title: string; coef: number; p: number; summary?: string }): string {
  const id = randomUUID()
  const dir = path.join(wp.deliveries, id)
  const filesDir = path.join(dir, "files")
  mkdirSync(filesDir, { recursive: true })
  const mainBuf = Buffer.from(JSON.stringify({
    dependent: "y_out",
    nobs: 500,
    r2: 0.35,
    vcov_type: "cluster",
    clusters: { counts: { firm_id: 48 } },
    coefficients: { names: ["treat"], estimate: [opts.coef], std_error: [0.05], t: [opts.coef / 0.05], p: [opts.p] },
  }))
  writeFileSync(path.join(filesDir, "main.json"), mainBuf)
  const delivery: Delivery = {
    id,
    threadId: randomUUID(),
    title: opts.title,
    summary: opts.summary ?? "处理变量呈显著正向效应。",
    createdAt: Date.now(),
    files: [{ path: "main.json", size: mainBuf.byteLength, sha256: createHash("sha256").update(mainBuf).digest("hex"), role: "result" }],
    verification: "unverified",
    provenance: "script_reproduced",
    credibilityTier: "L2",
    statspai: { maxTier: 1, functions: ["did"], notes: ["已开启聚类标准误"] },
    reproduction: { status: "reproduced", reason: "ok", files: [{ path: "main.json", result: "match" }], note: "ok" },
    ledger: {
      estimation: true,
      decisions: [
        { id: randomUUID(), threadId: randomUUID(), kind: "main_spec", content: "主设定", basis: "用户确认", decidedBy: "user", at: Date.now(), spec: { dependent: "y_out", explanatory: ["treat"], controls: ["age", "size"], sample: "2015-2023", fixedEffects: ["firm_id", "year"], clusterBy: ["firm_id"], inference: "cluster", identification: "did" } },
      ],
      mainResult: "main.json",
      sampleFlow: { schema: "sample_flow", version: 1, name: "panel", startRows: 600, finalRows: 500, steps: [{ reason: "去缺失", kind: "missing", before: 600, after: 500, dropped: 100 }] },
      method: { kind: "did", label: "DID", implementation: "library", library: "pyfixest.feols", diagnostics: [{ name: "pretrend", required: true, present: true, file: "pretrend.json", note: "ok" }], strictness: "flag" },
      checks: [],
    },
    inputs: [{ path: "data/private_firm_panel.xlsx", size: 123, sha256: "a".repeat(64) }],
    environment: { python: "3.12" },
  }
  const raw = JSON.stringify(delivery, null, 2)
  writeFileSync(path.join(dir, "manifest.json"), raw)
  writeFileSync(path.join(wp.deliveries, `${id}.json`), raw)
  return id
}

beforeEach(() => {
  savedEnv = {}
  const keys = new Set(["UPSTREAM_BASE_URL", "KAUSAL_DATA_DIR", "KILLSTATA_DATA_DIR"])
  for (const p of listAllProviders()) {
    for (const k of p.envKeys) keys.add(k)
  }
  for (const k of keys) {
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

describe("referee-simulator", () => {
  test("prefers heterogeneous anthropic candidate, isolates history, persists 0600, and builds response letter", async () => {
    const dataRoot = makeTempDir("ks-ref-data-")
    const wp = makeWorkspace(dataRoot)
    const deliveryId = seedDelivery(wp, { title: "基准 DID 交付", coef: 0.24, p: 0.001 })
    const followupId = seedDelivery(wp, { title: "安慰剂补充检验", coef: 0.21, p: 0.002 })

    process.env.DEEPSEEK_API_KEY = DEEPSEEK_KEY
    process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY

    await inGatewayDataDir(dataRoot, async () => {
      const candidates = listRefereeCandidates()
      expect(candidates.length).toBeGreaterThanOrEqual(2)
      expect(candidates[0]!.providerId).toBe("anthropic")
      expect(candidates[0]!.blindMode).toBe("heterogeneous")
      expect(JSON.stringify(candidates)).not.toContain(DEEPSEEK_KEY)
      expect(JSON.stringify(candidates)).not.toContain(ANTHROPIC_KEY)

      let capturedUrl = ""
      let capturedInit: RequestInit | undefined
      const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url)
        capturedInit = init
        return Response.json({
          content: [{
            type: "text",
            text: "```json\n" + JSON.stringify({
              overallDecision: "major_revision",
              summary: "识别设计清晰，但需补充动态平行趋势检验。",
              comments: [
                { id: "R1", severity: "major", title: "平行趋势检验不足", critique: "缺少事前各期置信区间。", evidenceRef: "主系数表", actionPrompt: "请补充事件研究动态期回归并绘图。" },
                { id: "R2", severity: "minor", title: "聚类层级敏感性", critique: "请尝试按行业-年份双聚类。", evidenceRef: "数据编辑预审", actionPrompt: "请使用行业-年份双向聚类重跑主回归。" },
              ],
            }) + "\n```",
          }],
        })
      }) as unknown as typeof fetch

      const review = await simulateRefereeReview(wp, { deliveryId, journal: "aer" }, { fetchFn: mockFetch })
      expect(capturedUrl).toContain("/messages")
      expect(capturedInit?.redirect).toBe("manual")
      const sentBody = JSON.parse(String(capturedInit?.body)) as { system: string; messages: Array<{ role: string; content: string }> }
      expect(sentBody.messages.length).toBe(1)
      expect(sentBody.messages[0]!.content).toContain("基准 DID 交付")
      expect(sentBody.messages[0]!.content).toContain("已开启聚类标准误")
      expect(JSON.stringify(sentBody)).not.toContain(HISTORY_CANARY)

      expect(review.blindMode).toBe("heterogeneous")
      expect(review.providerId).toBe("anthropic")
      expect(review.protocol).toBe("anthropic-messages")
      expect(review.comments.length).toBe(2)

      if (process.platform !== "win32") {
        const mode = statSync(path.join(wp.root, "referee-reviews", `${review.id}.json`)).mode & 0o777
        expect(mode).toBe(0o600)
      }
      expect(listRefereeReviews(wp, deliveryId).length).toBe(1)

      const letter = buildResponseToReferees(wp, review.id, [followupId])
      expect(letter.markdown).toContain("# Response to Referees")
      expect(letter.markdown).toContain("平行趋势检验不足")
      expect(letter.markdown).toContain("安慰剂补充检验")
      expect(letter.markdown).toContain("异构模型盲审")
    })
  })

  test("falls back to same_model_isolated on openai-completions and redacts keys and loopback URLs on 401/500", async () => {
    const dataRoot = makeTempDir("ks-ref-single-")
    const wp = makeWorkspace(dataRoot)
    const deliveryId = seedDelivery(wp, { title: "单模型测试交付", coef: 0.12, p: 0.04 })
    process.env.DEEPSEEK_API_KEY = DEEPSEEK_KEY

    await inGatewayDataDir(dataRoot, async () => {
      let sentBodyText = ""
      const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toContain("/chat/completions")
        sentBodyText = String(init?.body ?? "")
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                overallDecision: "minor_revision",
                summary: "总体稳健。",
                comments: [{ id: "R1", severity: "minor", title: "补充缩尾", critique: "检验 1% 缩尾。", evidenceRef: "样本流", actionPrompt: "做 1% 缩尾检验。" }],
              }),
            },
          }],
        })
      }) as unknown as typeof fetch

      const review = await simulateRefereeReview(wp, { deliveryId, journal: "economic_research" }, { fetchFn: okFetch })
      expect(review.blindMode).toBe("same_model_isolated")
      expect(review.protocol).toBe("openai-completions")
      const parsedSent = JSON.parse(sentBodyText) as { messages: unknown[] }
      expect(parsedSent.messages.length).toBe(2)
      expect(sentBodyText).not.toContain(HISTORY_CANARY)

      for (const status of [401, 500]) {
        const failFetch = (async () =>
          new Response(`upstream failed for key ${DEEPSEEK_KEY} at http://127.0.0.1:45678/v1/secret`, { status })) as unknown as typeof fetch
        try {
          await simulateRefereeReview(wp, { deliveryId, journal: "qje" }, { fetchFn: failFetch })
          expect.unreachable("should throw RefereeError")
        } catch (err) {
          expect(err).toBeInstanceOf(RefereeError)
          const msg = (err as Error).message
          expect(msg).not.toContain(DEEPSEEK_KEY)
          expect(msg).not.toContain("127.0.0.1:45678")
        }
      }
      const bareSocketFetch = (async () => {
        throw new Error(`ECONNREFUSED 127.0.0.1:19999 with bearer ${DEEPSEEK_KEY}. For more information, pass \`verbose: true\` in the second argument to fetch().`)
      }) as unknown as typeof fetch
      try {
        await simulateRefereeReview(wp, { deliveryId, journal: "qje" }, { fetchFn: bareSocketFetch })
        expect.unreachable("should throw RefereeError on socket failure")
      } catch (err) {
        expect(err).toBeInstanceOf(RefereeError)
        const msg = (err as Error).message
        expect(msg).not.toContain(DEEPSEEK_KEY)
        expect(msg).not.toContain("127.0.0.1:19999")
        expect(msg).not.toContain("verbose: true")
        expect(msg).toContain("[内部地址已隐藏]")
      }

      const redirectFetch = (async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } })) as unknown as typeof fetch
      await expect(simulateRefereeReview(wp, { deliveryId, journal: "aer" }, { fetchFn: redirectFetch })).rejects.toThrow(RefereeError)
    })
  })

  test("推理模型放宽输出上限并省略 temperature，普通模型保持 4096 与 temperature=0.3，截断时给明确提示", async () => {
    const dataRoot = makeTempDir("ks-ref-reasoning-")
    const wp = makeWorkspace(dataRoot)
    const deliveryId = seedDelivery(wp, { title: "推理模型盲审测试", coef: 0.18, p: 0.01 })
    process.env.DEEPSEEK_API_KEY = DEEPSEEK_KEY
    process.env.OPENAI_API_KEY = "sk-openai-secret-unit-333333333333"

    const okBody = JSON.stringify({
      overallDecision: "minor_revision",
      summary: "设计清晰。",
      comments: [{ id: "R1", severity: "minor", title: "补充稳健性", critique: "换聚类口径。", evidenceRef: "主表", actionPrompt: "换聚类口径重跑。" }],
    })

    await inGatewayDataDir(dataRoot, async () => {
      const sentBodies: Array<Record<string, unknown>> = []
      const captureFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
        return Response.json({ choices: [{ finish_reason: "stop", message: { content: okBody } }] })
      }) as unknown as typeof fetch

      await simulateRefereeReview(wp, { deliveryId, journal: "aer", providerId: "deepseek", model: "deepseek-flash" }, { fetchFn: captureFetch })
      await simulateRefereeReview(wp, { deliveryId, journal: "aer", providerId: "deepseek", model: "deepseek-reasoner" }, { fetchFn: captureFetch })
      await simulateRefereeReview(wp, { deliveryId, journal: "aer", providerId: "openai", model: "o3-mini" }, { fetchFn: captureFetch })
      await simulateRefereeReview(wp, { deliveryId, journal: "aer", providerId: "deepseek", model: "deepseek-chat" }, { fetchFn: captureFetch })

      // deepseek-flash & deepseek-reasoner: 8192 + 无 temperature
      expect(sentBodies[0]!.max_tokens).toBe(8192)
      expect(sentBodies[0]!.temperature).toBeUndefined()
      expect(sentBodies[1]!.max_tokens).toBe(8192)
      expect(sentBodies[1]!.temperature).toBeUndefined()
      // OpenAI o3-mini: max_completion_tokens=8192 + 无 temperature（防 HTTP 400）
      expect(sentBodies[2]!.max_completion_tokens).toBe(8192)
      expect(sentBodies[2]!.temperature).toBeUndefined()
      // 普通非推理模型 deepseek-chat: 4096 + temperature=0.3
      expect(sentBodies[3]!.max_tokens).toBe(4096)
      expect(sentBodies[3]!.temperature).toBe(0.3)

      // 输出被长度截断时给出清晰中文截断提示而非泛化 JSON 解析错误
      const truncatedFetch = (async () =>
        Response.json({ choices: [{ finish_reason: "length", message: { content: '{"overallDecision":"major_revision","summary":"截断' } }] })) as unknown as typeof fetch
      await expect(
        simulateRefereeReview(wp, { deliveryId, journal: "aer", providerId: "deepseek", model: "deepseek-flash" }, { fetchFn: truncatedFetch }),
      ).rejects.toThrow(/截断|长度上限/)
    })
  })
})

describe("recipe-capsule", () => {
  test("sanitizes absolute paths, secrets, emails, and IDs on export and renders 5 slots on apply", () => {
    const dataRoot = makeTempDir("ks-recipe-")
    const wp = makeWorkspace(dataRoot)
    const deliveryId = seedDelivery(wp, {
      title: `政策评估 /Users/alice/secret.csv /etc/passwd ${DEEPSEEK_KEY} alice@example.com ${path.basename(wp.root)}`,
      coef: 0.3,
      p: 0.01,
    })

    const capsule = exportRecipeCapsule(wp, { deliveryId })
    const dumped = JSON.stringify(capsule)
    expect(capsule.schema).toBe("kausal_recipe_capsule")
    expect(capsule.version).toBe(1)
    expect(dumped).not.toContain("/Users/alice")
    expect(dumped).not.toContain("/etc/passwd")
    expect(dumped).not.toContain(DEEPSEEK_KEY)
    expect(dumped).not.toContain("alice@example.com")
    expect(dumped).not.toContain(path.basename(wp.root))
    expect(dumped).not.toContain(deliveryId)
    expect(dumped).not.toContain("private_firm_panel.xlsx")
    expect(validateRecipeCapsule(capsule).ok).toBe(true)

    const applied = applyRecipeCapsule(capsule, {
      y: "roa",
      d: "policy_post",
      x: "size, lev, age",
      id: "stkcd",
      time: "year",
    })
    expect(applied.ok).toBe(true)
    expect(applied.prompt).toContain("roa")
    expect(applied.prompt).toContain("policy_post")
    expect(applied.prompt).toContain("size, lev, age")
    expect(applied.prompt).toContain("stkcd")
    expect(applied.prompt).toContain("year")

    expect(() => applyRecipeCapsule(capsule, { y: "", d: "treat" })).toThrow(RecipeCapsuleError)
    expect(() => applyRecipeCapsule(capsule, { y: "roa", d: "<script>alert(1)</script>" })).toThrow(RecipeCapsuleError)
  })

  test("rejects oversized capsule, prototype pollution keys, invalid schema, and control chars", () => {
    const huge = JSON.stringify({ schema: "kausal_recipe_capsule", version: 1, title: "a".repeat(MAX_RECIPE_BYTES + 64) })
    const hugeRes = validateRecipeCapsule(huge)
    expect(hugeRes.ok).toBe(false)
    if (!hugeRes.ok) expect(hugeRes.code).toBe("recipe_too_large")

    const protoRaw = '{"schema":"kausal_recipe_capsule","version":1,"__proto__":{"polluted":true}}'
    expect(validateRecipeCapsule(protoRaw).ok).toBe(false)
    expect(validateRecipeCapsule(JSON.parse(protoRaw)).ok).toBe(false)
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()

    const ctorObj = JSON.parse('{"schema":"kausal_recipe_capsule","version":1,"slots":{"constructor":{}}}')
    expect(validateRecipeCapsule(ctorObj).ok).toBe(false)

    const badSchema = {
      schema: "other_schema",
      version: 1,
      title: "t",
      createdAt: "2026-01-01T00:00:00Z",
      methodKind: "did",
      library: "pyfixest",
      journalPreset: "aer",
      steps: [],
      diagnostics: [],
      robustnessChecks: [],
      slots: { y: "y", d: "d", x: "", id: "", time: "" },
    }
    expect(validateRecipeCapsule(badSchema).ok).toBe(false)
    expect(validateRecipeCapsule({ ...badSchema, schema: "kausal_recipe_capsule", title: "bad\u0007title" }).ok).toBe(false)
    expect(validateRecipeCapsule({ ...badSchema, schema: "kausal_recipe_capsule", extraKey: 1 }).ok).toBe(false)
  })
})
