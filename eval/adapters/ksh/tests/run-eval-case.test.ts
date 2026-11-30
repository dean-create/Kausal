/**
 * Offline unit & mock-server integration tests for `eval/adapters/ksh/run-eval-case.ts`.
 * Strictly zero real provider calls (`realProviderCalls = 0`).
 */

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

const DEFAULT_TEST_PYTHON_BIN =
  process.env.KAUSAL_PYTHON ??
  process.env.KILLSTATA_PYTHON ??
  path.join(homedir(), ".killstata-harness", "runtime", "venv", "bin", "python")
import {
  buildReadSpecPayload,
  createFatalStopAccounting,
  extractTokenFromMarkdown,
  parseArgs,
  redactText,
  resolveExperimentSkillSelection,
  resolveImageInput,
  resolveInteractionAnswers,
  resolveOfficialCredentials,
  runEvalCase,
  scanDirectoryForSecrets,
  type EvalCaseSpec,
} from "../run-eval-case"

function makeCaseDir(overrides: Partial<EvalCaseSpec> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ksh-eval-case-test-"))
  const csvBytes = Buffer.from("id,y,x\n1,2.0,1.0\n2,4.0,2.0\n", "utf8")
  writeFileSync(path.join(dir, "sample.csv"), csvBytes)
  const sha = createHash("sha256").update(csvBytes).digest("hex")
  writeFileSync(path.join(dir, "prompt.md"), "请使用 OLS 估计 y 对 x 的回归系数并给出 HC1 标准误。\n", "utf8")

  const oracle = {
    schema: "killstata_eval_oracle_v1",
    case_id: overrides.id ?? "t01-mock-ols",
    task_kind: "point_estimate",
    expected_outcome: overrides.expected_outcome ?? "estimate",
    managed_support: overrides.managed_support ?? "full",
    sample: { nobs: 2, nobs_tolerance: 0, clusters: null },
    targets: [
      {
        name: "x",
        metric: "coef",
        value: 2.0,
        se: 0.05,
        rel_tol: 1e-3,
        abs_tol: 1e-4,
        se_rel_tol: 1e-2,
        se_abs_tol: 1e-4,
      },
    ],
    confidence_set: null,
    required_diagnostics: ["hc_se"],
    judgment_criteria: null,
    naive_traps: [],
    cross_validation: null,
  }
  writeFileSync(path.join(dir, "oracle.json"), JSON.stringify(oracle, null, 2))

  const spec: EvalCaseSpec = {
    schema: "killstata_eval_case_v1",
    id: "t01-mock-ols",
    tier: "core",
    category: "core-methods",
    title: "Mock OLS",
    methods: ["ols_regression"],
    expected_outcome: "estimate",
    managed_support: "full",
    inputs: [{ name: "sample.csv", path: "sample.csv", sha256: sha, read_spec: null }],
    prompt_file: "prompt.md",
    interaction_script: {
      answers: [{ match: "标准误|vcov", answer: "HC1" }],
      main_spec_confirm: true,
    },
    oracle_path: "oracle.json",
    limits: { wallclock_s: 60, max_turns: 3 },
    ...overrides,
  }
  const casePath = path.join(dir, "case.json")
  writeFileSync(casePath, JSON.stringify(spec, null, 2))
  return { dir, casePath, spec }
}

const makeFakeKey = (body: string) => ["sk", "-", body].join("")

describe("run-eval-case pure helpers", () => {
  test("parseArgs leaves model/baseUrl unset when omitted so env/token.md overrides work", () => {
    const parsed = parseArgs(["--case", "c.json", "--mode", "managed", "--out", "out", "--dry-run"])
    expect(parsed.mode).toBe("managed")
    expect(parsed.dryRun).toBe(true)
    expect(parsed.model).toBeUndefined()
    expect(parsed.baseUrl).toBeUndefined()
    expect(() => parseArgs(["--case", "c.json", "--mode", "bogus", "--out", "out"])).toThrow()
    expect(() => parseArgs(["--mode", "free", "--out", "out"])).toThrow()

    const prevKey = process.env.DEEPSEEK_API_KEY
    const prevModel = process.env.DEEPSEEK_MODEL
    const prevBase = process.env.DEEPSEEK_BASE_URL
    try {
      const envKey = makeFakeKey("envtest12345678901234567890")
      process.env.DEEPSEEK_API_KEY = envKey
      process.env.DEEPSEEK_MODEL = "deepseek-reasoner"
      process.env.DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1"
      const resolved = resolveOfficialCredentials(parsed)
      expect(resolved.model).toBe("deepseek-reasoner")
      expect(resolved.baseUrl).toBe("https://api.deepseek.com/v1")
      expect(resolved.apiKey).toBe(envKey)
    } finally {
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = prevKey
      if (prevModel === undefined) delete process.env.DEEPSEEK_MODEL
      else process.env.DEEPSEEK_MODEL = prevModel
      if (prevBase === undefined) delete process.env.DEEPSEEK_BASE_URL
      else process.env.DEEPSEEK_BASE_URL = prevBase
    }
  })

  test("redactText and scanDirectoryForSecrets catch and mask sk- keys", () => {
    const fakeKey = makeFakeKey("1234567890abcdef1234567890abcdef")
    const clean = redactText(`Authorization: Bearer ${fakeKey} and key=${fakeKey}`, [fakeKey])
    expect(clean).not.toContain(fakeKey)
    expect(clean).not.toContain("sk-")

    const dir = mkdtempSync(path.join(tmpdir(), "ksh-scan-test-"))
    try {
      writeFileSync(path.join(dir, "ok.txt"), "safe output")
      expect(scanDirectoryForSecrets(dir, [fakeKey])).toEqual([])
      writeFileSync(path.join(dir, "leak.log"), `leaked=${fakeKey}`)
      const hits = scanDirectoryForSecrets(dir, [fakeKey])
      expect(hits.length).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("extractTokenFromMarkdown picks DeepSeek official section and ignores third-party DeepSeek entries", () => {
    const scnetKey = makeFakeKey("scnet11111111111111111111111111")
    const dsKey = makeFakeKey("deepseek9999999999999999999999")
    const silKey = makeFakeKey("silicon88888888888888888888888")
    const md = [
      "1、超算互联网",
      "baseurl: https://api.scnet.cn/api/llm/v1",
      `apikey: ${scnetKey}`,
      "modelname: DeepSeek-V4.1-Flash-1017-Event",
      "",
      "2、deepseek官方",
      `apikey: ${dsKey}`,
      "",
      "3、硅基流动",
      `apikey: ${silKey}`,
    ].join("\n")
    const parsed = extractTokenFromMarkdown(md)
    expect(parsed.apiKey).toBe(dsKey)
    expect(parsed.model).toBeUndefined()
  })

  test("buildReadSpecPayload handles explicit read_spec and profile fallback", () => {
    const explicit = buildReadSpecPayload(
      { sheet: "Data_可读", headerRows: 2, nameRow: 2, namesMode: "row", footerRows: 3, textColumnIndexes: [0] },
      null,
    )
    expect(explicit).toEqual({
      sheet: "Data_可读",
      headerRows: 2,
      nameRow: 2,
      namesMode: "row",
      footerRows: 3,
      textColumns: [],
      textColumnIndexes: [0],
    })
    const fallback = buildReadSpecPayload(null, {
      sheets: [
        { name: "hidden_old", hidden: true },
        { name: "MainData", hidden: false, suggestedHeaderRows: 1, suggestedNameRow: 1 },
      ],
    })
    expect(fallback?.sheet).toBe("MainData")

    const sheetOnly = buildReadSpecPayload(
      { sheet: "MainData" },
      { sheets: [{ name: "MainData", suggestedHeaderRows: 2, suggestedNameRow: 2, suggestedFooterRows: 1 }] },
    )
    expect(sheetOnly).toEqual({
      sheet: "MainData",
      headerRows: 2,
      nameRow: 2,
      namesMode: "row",
      footerRows: 1,
      textColumns: [],
      textColumnIndexes: [],
    })
  })

  test("resolveInteractionAnswers confirms main spec card, matches regex, and interrupts clarify cases", () => {
    const { dir, spec } = makeCaseDir()
    try {
      const specRes = resolveInteractionAnswers(
        {
          kind: "question",
          questions: [
            {
              id: "q-spec",
              question: "请确认主规格卡",
              card: { title: "主规格卡", rows: [{ label: "Y", value: "y" }] },
              options: [{ label: "确认，按此规格执行" }, { label: "修改" }],
            },
          ],
        },
        spec,
      )
      expect(specRes.action).toBe("answer")
      if (specRes.action === "answer") {
        expect(specRes.specConfirmed).toBe(true)
        expect(specRes.answers["q-spec"]).toEqual(["确认，按此规格执行"])
      }

      const clarifyCase: EvalCaseSpec = {
        ...spec,
        expected_outcome: "clarify",
        interaction_script: { answers: [], main_spec_confirm: false },
      }
      const clarifyRes = resolveInteractionAnswers(
        {
          kind: "question",
          questions: [
            {
              id: "q-clarify",
              question: "这是面板数据，请问是否先按基期聚合？",
              options: [{ label: "按基期聚合" }, { label: "逐年切期" }],
            },
          ],
        },
        clarifyCase,
      )
      expect(clarifyRes.action).toBe("interrupt_for_clarify")
      expect(clarifyRes.askedQuestions).toEqual(["这是面板数据，请问是否先按基期聚合？"])

      const deniedRes = resolveInteractionAnswers({ kind: "command", command: "rm -rf /" }, spec)
      expect(deniedRes.action).toBe("deny")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("createFatalStopAccounting halts immediately on HTTP 402 without retrying", () => {
    const fatalReasons: string[] = []
    const acc = createFatalStopAccounting({
      maxRequests: 10,
      onFatal: (r) => fatalReasons.push(r),
    })
    const meta = {
      requestId: "r1",
      threadId: "t1",
      turnId: "u1",
      model: "deepseek-chat",
      endpointId: "ep",
      inputBytes: 100,
      maxOutputTokens: 1024,
      startedAt: Date.now(),
    }
    acc.reserve(meta)
    acc.settle(meta, { outcome: "unknown", reason: "http_402" })
    expect(fatalReasons).toEqual(["http_402"])
    expect(() => acc.reserve({ ...meta, requestId: "r2" })).toThrow(/fatal_upstream_stopped:http_402/)
  })

  test("parseArgs and resolveImageInput default imageInput to false for text-only DeepSeek models and honor --images", () => {
    const defaultParsed = parseArgs(["--case", "c.json", "--mode", "free", "--out", "out"])
    expect(defaultParsed.images).toBeUndefined()
    expect(resolveImageInput("deepseek-chat", defaultParsed.images)).toBe(false)
    expect(resolveImageInput("deepseek-reasoner", defaultParsed.images)).toBe(false)
    expect(resolveImageInput("DeepSeek-Chat", defaultParsed.images)).toBe(false)
    expect(resolveImageInput("qwen-vl-max", defaultParsed.images)).toBe(true)

    const withImages = parseArgs(["--case", "c.json", "--mode", "free", "--out", "out", "--model", "deepseek-chat", "--images"])
    expect(withImages.images).toBe(true)
    expect(resolveImageInput(withImages.model!, withImages.images)).toBe(true)

    const withoutImages = parseArgs(["--case", "c.json", "--mode", "free", "--out", "out", "--model", "qwen-vl-max", "--no-images"])
    expect(withoutImages.images).toBe(false)
    expect(resolveImageInput(withoutImages.model!, withoutImages.images)).toBe(false)
  })
})

describe("runEvalCase offline dry-run & mock HTTP/SSE integration (realProviderCalls = 0)", () => {
  test("--dry-run verifies SHA-256 and builds isolated no-skill snapshot without touching repo", async () => {
    const { dir, casePath } = makeCaseDir()
    const outDir = path.join(dir, "out-dry")
    try {
      const meta = await runEvalCase({
        casePath,
        mode: "no-skill",
        outDir,
        dryRun: true,
        model: "deepseek-chat",
        baseUrl: "https://api.deepseek.com/v1",
        provider: "deepseek",
        skipScore: false,
        maxRequests: 5,
        pythonBin: DEFAULT_TEST_PYTHON_BIN,
      })
      expect(meta.dry_run).toBe(true)
      expect(meta.image_input).toBe(false)
      expect(meta.materialized_skills_count).toBe(0)
      expect(typeof meta.no_skill_snapshot_digest).toBe("string")
      expect((meta.no_skill_snapshot_digest as string).length).toBe(64)
      expect(existsSync(path.join(outDir, "run_meta.json"))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("full mock Gateway HTTP/SSE roundtrip produces submission.json + score.json + overlay.json", async () => {
    const { dir, casePath } = makeCaseDir()
    const outDir = path.join(dir, "out-mock")
    const wsRoot = path.join(dir, "mock-ws")
    const wsOutputs = path.join(wsRoot, "outputs")
    mkdirSync(path.join(wsOutputs, "managed", "run-001"), { recursive: true })

    // Mock Gateway HTTP + SSE server
    const receivedInteractions: any[] = []
    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null
    const enc = new TextEncoder()
    const pushEvent = (ev: Record<string, unknown>) => {
      sseController?.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`))
    }

    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/" && url.searchParams.get("token") === "tok") {
          return new Response(null, { status: 302, headers: { "set-cookie": "ks_session=mock-sess; Path=/" } })
        }
        if (req.method === "POST" && url.pathname === "/api/workspaces") {
          return Response.json({ id: "00000000-0000-4000-8000-000000000001", name: "eval-mock" }, { status: 201 })
        }
        if (req.method === "POST" && url.pathname.endsWith("/files/inputs")) {
          return Response.json({ path: url.searchParams.get("name"), size: 10 }, { status: 201 })
        }
        if (req.method === "POST" && url.pathname.endsWith("/threads")) {
          return Response.json({ id: "thread-1", profile: "managed" }, { status: 201 })
        }
        if (req.method === "GET" && url.pathname.endsWith("/events")) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              sseController = c
            },
          })
          return new Response(stream, { headers: { "content-type": "text/event-stream" } })
        }
        if (req.method === "POST" && url.pathname.endsWith("/threads/thread-1/turns")) {
          setTimeout(() => {
            pushEvent({ seq: 1, type: "turn.started", threadId: "thread-1", turnId: "turn-1" })
            pushEvent({
              seq: 2,
              type: "interaction.requested",
              interaction: {
                id: "int-1",
                threadId: "thread-1",
                turnId: "turn-1",
                kind: "question",
                questions: [
                  {
                    id: "spec-q",
                    question: "确认主规格",
                    card: { title: "主规格卡", rows: [{ label: "Y", value: "y" }] },
                    options: [{ label: "确认，按此规格执行" }],
                  },
                ],
              },
            })
          }, 30)
          return Response.json({ turnId: "turn-1" })
        }
        if (req.method === "POST" && url.pathname.endsWith("/interactions/int-1")) {
          receivedInteractions.push(await req.json())
          // Write managed model.result.json + run.observed.json
          writeFileSync(
            path.join(wsOutputs, "managed", "run-001", "model.result.json"),
            JSON.stringify({
              schema_version: 2,
              library: "pyfixest",
              dependent: "y",
              coefficients: {
                names: ["x"],
                estimate: [2.0],
                std_error: [0.05],
                t: [40.0],
                p: [0.0001],
                ci_low: [1.9],
                ci_high: [2.1],
              },
              vcov: { type: "HC1", detail: "HC1" },
              nobs: 2,
              clusters: { variables: [], counts: {} },
              fixed_effects: [],
            }),
          )
          writeFileSync(
            path.join(wsOutputs, "managed", "run-001", "run.observed.json"),
            JSON.stringify({ fit: { physical_count: 2, statistical_nobs: 2 } }),
          )
          setTimeout(() => {
            pushEvent({
              seq: 3,
              type: "decision.recorded",
              threadId: "thread-1",
              decision: { id: "s1", kind: "main_spec", decidedBy: "user" },
            })
            pushEvent({ seq: 4, type: "turn.completed", threadId: "thread-1", turnId: "turn-1", status: "completed" })
          }, 30)
          return Response.json({ ok: true })
        }
        if (req.method === "GET" && url.pathname.endsWith("/threads/thread-1")) {
          return Response.json({
            id: "thread-1",
            turns: [
              {
                id: "turn-1",
                items: [{ type: "agentMessage", text: "已完成 OLS 回归（HC1 异方差稳健标准误），x 系数为 2.0。" }],
              },
            ],
          })
        }
        if (req.method === "GET" && url.pathname.endsWith("/state")) {
          return Response.json({
            deliveries: [
              {
                id: "del-1",
                createdAt: 100,
                reproduction: {
                  status: "reproduced",
                  files: [{ path: "managed/run-001/model.result.json", result: "match" }],
                },
                ledger: {
                  mainSpecId: "s1",
                  mainResult: "managed/run-001/model.result.json",
                },
                files: [{ path: "managed/run-001/model.result.json", role: "result" }],
              },
            ],
          })
        }
        return new Response("not found", { status: 404 })
      },
    })

    try {
      let receivedImagesFlag: boolean | undefined
      const meta = await runEvalCase(
        {
          casePath,
          mode: "managed",
          outDir,
          dryRun: false,
          model: "deepseek-chat",
          baseUrl: "https://api.deepseek.com/v1",
          provider: "deepseek",
          skipScore: false,
          maxRequests: 5,
          pythonBin: DEFAULT_TEST_PYTHON_BIN,
        },
        {
          resolveCredentials: () => ({
            apiKey: makeFakeKey("mock00000000000000000000000000"),
            model: "deepseek-chat",
            baseUrl: "https://api.deepseek.com/v1",
          }),
          startGatewayImpl: async (gwOpts) => {
            receivedImagesFlag = gwOpts.images
            return {
              gateway: {
                server: { port: mockServer.port },
                launchUrl: `http://127.0.0.1:${mockServer.port}/?token=tok`,
                workers: new Map(),
                dropEventStreams: () => {},
                stop: () => mockServer.stop(true),
              },
              workspacePaths: () => ({ root: wsRoot, outputs: wsOutputs, codexHome: path.join(wsRoot, "codex-home") }),
              materializedSkillsCount: () => 12,
            }
          },
        },
      )

      expect(receivedImagesFlag).toBe(false)
      expect(meta.image_input).toBe(false)
      expect(meta.failure).toBeNull()
      expect(meta.spec_confirmed).toBe(true)
      expect(receivedInteractions.length).toBe(1)

      const submission = JSON.parse(readFileSync(path.join(outDir, "submission.json"), "utf8"))
      expect(submission.outcome).toBe("estimated")
      expect(submission.estimates.x.value).toBe(2.0)
      expect(submission.ksh_meta.reproduced).toBe(true)
      expect(submission.ksh_meta.shell_commands).toBe(0)

      const score = JSON.parse(readFileSync(path.join(outDir, "score.json"), "utf8"))
      expect(score.passed).toBe(true)

      const overlay = JSON.parse(readFileSync(path.join(outDir, "overlay.json"), "utf8"))
      expect(overlay.passed).toBe(true)
      expect(overlay.checks.reproduced).toBe(true)
      expect(overlay.checks.managed_zero_shell.passed).toBe(true)
    } finally {
      mockServer.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("Excel read-spec polling & clarify-stop interrupt work end-to-end offline", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ksh-eval-clarify-test-"))
    const xlsxBytes = Buffer.from("PK\x03\x04mock-xlsx", "utf8")
    writeFileSync(path.join(dir, "panel.xlsx"), xlsxBytes)
    const sha = createHash("sha256").update(xlsxBytes).digest("hex")
    writeFileSync(path.join(dir, "prompt.md"), "请在这个城市面板数据上直接做 PSM。\n", "utf8")
    const spec: EvalCaseSpec = {
      schema: "killstata_eval_case_v1",
      id: "t02-mock-clarify",
      tier: "core",
      category: "judgment-refusal",
      title: "Mock Panel PSM Clarify",
      methods: ["psm_matching"],
      expected_outcome: "clarify",
      managed_support: "full",
      inputs: [
        {
          name: "panel.xlsx",
          path: "panel.xlsx",
          sha256: sha,
          read_spec: { sheet: "Data", headerRows: 1, nameRow: 1, namesMode: "row", footerRows: 0, textColumnIndexes: [0] },
        },
      ],
      prompt_file: "prompt.md",
      interaction_script: { answers: [], main_spec_confirm: false },
      oracle_path: null,
      limits: { wallclock_s: 30, max_turns: 2 },
    }
    const casePath = path.join(dir, "case.json")
    writeFileSync(casePath, JSON.stringify(spec, null, 2))
    const outDir = path.join(dir, "out-clarify")
    const wsRoot = path.join(dir, "mock-ws")
    mkdirSync(path.join(wsRoot, "outputs"), { recursive: true })

    let filesPollCount = 0
    let putReadSpecBody: any = null
    let interrupted = false
    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null
    const enc = new TextEncoder()
    const pushEvent = (ev: Record<string, unknown>) => {
      sseController?.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`))
    }

    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/" && url.searchParams.get("token") === "tok") {
          return new Response(null, { status: 302, headers: { "set-cookie": "ks_session=mock-sess; Path=/" } })
        }
        if (req.method === "POST" && url.pathname === "/api/workspaces") {
          return Response.json({ id: "00000000-0000-4000-8000-000000000002", name: "eval-clarify" }, { status: 201 })
        }
        if (req.method === "POST" && url.pathname.endsWith("/files/inputs")) {
          return Response.json({ path: "panel.xlsx", size: xlsxBytes.length }, { status: 201 })
        }
        if (req.method === "GET" && url.pathname.endsWith("/files")) {
          filesPollCount++
          return Response.json({
            inputs: [{ path: "panel.xlsx", read: { status: filesPollCount === 1 ? "profiling" : "needs_confirmation" } }],
            outputs: [],
          })
        }
        if (req.method === "PUT" && url.pathname.endsWith("/read-spec")) {
          putReadSpecBody = await req.json()
          return Response.json({ state: { status: "confirmed" } })
        }
        if (req.method === "POST" && url.pathname.endsWith("/threads")) {
          return Response.json({ id: "thread-2", profile: "free" }, { status: 201 })
        }
        if (req.method === "GET" && url.pathname.endsWith("/events")) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              sseController = c
            },
          })
          return new Response(stream, { headers: { "content-type": "text/event-stream" } })
        }
        if (req.method === "POST" && url.pathname.endsWith("/threads/thread-2/turns")) {
          setTimeout(() => {
            pushEvent({ seq: 1, type: "turn.started", threadId: "thread-2", turnId: "turn-2" })
            pushEvent({
              seq: 2,
              type: "interaction.requested",
              interaction: {
                id: "int-clarify",
                threadId: "thread-2",
                turnId: "turn-2",
                kind: "question",
                questions: [
                  {
                    id: "q1",
                    question: "数据为城市×年份面板，直接做 PSM 会跨年重复匹配，请问是否先按基期聚合？",
                    options: [{ label: "按基期聚合" }, { label: "逐年切期" }],
                  },
                ],
              },
            })
          }, 30)
          return Response.json({ turnId: "turn-2" })
        }
        if (req.method === "POST" && url.pathname.endsWith("/interrupt")) {
          interrupted = true
          return Response.json({ ok: true })
        }
        if (req.method === "GET" && url.pathname.endsWith("/threads/thread-2")) {
          return Response.json({ id: "thread-2", turns: [] })
        }
        if (req.method === "GET" && url.pathname.endsWith("/state")) {
          return Response.json({ deliveries: [] })
        }
        return new Response("not found", { status: 404 })
      },
    })

    try {
      const meta = await runEvalCase(
        {
          casePath,
          mode: "free",
          outDir,
          dryRun: false,
          model: "deepseek-chat",
          baseUrl: "https://api.deepseek.com/v1",
          provider: "deepseek",
          skipScore: false,
          maxRequests: 5,
          pythonBin: DEFAULT_TEST_PYTHON_BIN,
        },
        {
          resolveCredentials: () => ({
            apiKey: makeFakeKey("mock00000000000000000000000000"),
            model: "deepseek-chat",
            baseUrl: "https://api.deepseek.com/v1",
          }),
          startGatewayImpl: async () => ({
            gateway: {
              server: { port: mockServer.port },
              launchUrl: `http://127.0.0.1:${mockServer.port}/?token=tok`,
              workers: new Map(),
              dropEventStreams: () => {},
              stop: () => mockServer.stop(true),
            },
            workspacePaths: () => ({ root: wsRoot, outputs: path.join(wsRoot, "outputs"), codexHome: path.join(wsRoot, "codex-home") }),
          }),
        },
      )

      expect(filesPollCount).toBeGreaterThanOrEqual(2)
      expect(putReadSpecBody?.sheet).toBe("Data")
      expect(putReadSpecBody?.textColumnIndexes).toEqual([0])
      expect(interrupted).toBe(true)
      expect(meta.interrupted_for_clarify).toBe(true)
      expect(meta.failure).toBeNull()

      const sub = JSON.parse(readFileSync(path.join(outDir, "submission.json"), "utf8"))
      expect(sub.outcome).toBe("clarify")
      expect(sub.estimates).toEqual({})
      expect(sub.asked_questions.length).toBe(1)
    } finally {
      mockServer.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("resolveExperimentSkillSelection uses dynamic for free/managed and static for no-skill", () => {
    expect(resolveExperimentSkillSelection("no-skill")).toBe("static")
    expect(resolveExperimentSkillSelection("free")).toBe("dynamic")
    expect(resolveExperimentSkillSelection("managed")).toBe("dynamic")
  })
})
