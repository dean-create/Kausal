import { createHash } from "node:crypto"
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import type {
  Browser,
  BrowserContext,
  ConsoleMessage,
  Page,
} from "../../killstata_harness/apps/web/node_modules/playwright-core/types/types"

export const REPO_ROOT = path.resolve(import.meta.dir, "../..")
export const KSH_ROOT = path.join(REPO_ROOT, "killstata_harness")
export const REAL_HOME = homedir()

function resolveExistingHomeSubdir(...subpath: string[]): string {
  const preferred = path.join(REAL_HOME, ".kausal", ...subpath)
  if (existsSync(preferred)) return preferred
  return path.join(REAL_HOME, ".killstata-harness", ...subpath)
}

export const PYTHON_BIN =
  process.env.KAUSAL_PYTHON ??
  process.env.KILLSTATA_PYTHON ??
  resolveExistingHomeSubdir(
    "runtime",
    process.platform === "win32" ? "venv/Scripts/python.exe" : "venv/bin/python",
  )
export const PLAYWRIGHT_CORE_ENTRY = path.join(
  KSH_ROOT,
  "apps/web/node_modules/playwright-core/index.mjs",
)

export const DATA_EXCEL_BASELINES: Record<string, string> = {
  "data/did.xlsx": "1f906de3652b904a1436b1e5169a049ac2bbc948001b072bb2b349b92c7bd5db",
  "data/gf.xlsx": "1267c12c512cdf0d42eeb3bb722b89c2f52ce7d75a55c4ecb6bf47bac632deb6",
  "data/test_datasets.xlsx": "a001c91e746b69d37cb3beeb46b1059065691fa532cb65b1e462eb4c10a02927",
}

export const FROZEN_PROTOCOL_IDENTIFIERS = {
  pythonPackage: "killstata_econometrics_engine",
  schemaPrefix: "killstata_",
  hashDomainPrefixes: ["KillStata.*.v1\0", "KillStata.data-profile.v2\0"],
  arFId: "killstata.ar_f@1",
  runtimeHealthPrefix: "KILLSTATA_RUNTIME_HEALTH=",
  verificationReadyMarker: "KILLSTATA_VERIFICATION_READY",
  codexClientName: "killstata",
  codexServerVersionPrefix: "killstata/",
  envFallbackPrefix: "KILLSTATA_",
} as const

const STRIPPED_LLM_ENV_KEYS = [
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "OPENROUTER_API_KEY",
  "DASHSCOPE_API_KEY",
  "ALIBABA_API_KEY",
  "ARK_API_KEY",
  "VOLCENGINE_API_KEY",
  "ZHIPU_API_KEY",
  "ZAI_API_KEY",
  "MOONSHOT_API_KEY",
  "MOONSHOTAI_API_KEY",
  "MINIMAX_API_KEY",
  "QIANFAN_API_KEY",
  "BAIDU_API_KEY",
  "HUNYUAN_API_KEY",
  "STEPFUN_API_KEY",
  "SPARK_API_KEY",
  "XFYUN_API_KEY",
  "SENSENOVA_API_KEY",
  "SILICONFLOW_API_KEY",
  "MODELSCOPE_API_KEY",
  "MODELSCOPE_TOKEN",
  "SCNET_API_KEY",
  "TENCENT_TOKENHUB_API_KEY",
  "TENCENT_API_KEY",
  "INFINIAI_API_KEY",
  "PPIO_API_KEY",
  "QINIU_API_KEY",
  "UPSTREAM_BASE_URL",
] as const

const FORBIDDEN_LIVE_PORT = 3090

const activeSyncCleanups = new Set<() => void>()
const activeAsyncCleanups = new Set<() => Promise<void>>()
let exitHookRegistered = false

function ensureExitHooks() {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.on("exit", () => {
    for (const fn of [...activeSyncCleanups]) {
      try {
        fn()
      } catch {
        // Best-effort process exit cleanup
      }
    }
  })
}

export async function sha256File(filePath: string): Promise<string> {
  if (!existsSync(filePath)) {
    throw new Error(`sha256File: file does not exist: ${filePath}`)
  }
  const hash = createHash("sha256")
  const stream = Bun.file(filePath).stream()
  const reader = stream.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) hash.update(value)
    }
  } finally {
    reader.releaseLock()
  }
  return hash.digest("hex")
}

export async function assertDataExcelBaseline(): Promise<Record<string, string>> {
  const actual: Record<string, string> = {}
  for (const [relPath, expected] of Object.entries(DATA_EXCEL_BASELINES)) {
    const absPath = path.join(REPO_ROOT, relPath)
    const digest = await sha256File(absPath)
    if (digest !== expected) {
      throw new Error(
        `Read-only data baseline mismatch for ${relPath}: expected ${expected}, got ${digest}`,
      )
    }
    actual[relPath] = digest
  }
  return actual
}

function makeWritableRecursive(targetPath: string): void {
  if (!existsSync(targetPath)) return
  const st = lstatSync(targetPath)
  if (st.isSymbolicLink()) return
  if (st.isDirectory()) {
    try {
      chmodSync(targetPath, (st.mode & 0o777) | 0o700)
    } catch {
      chmodSync(targetPath, 0o755)
    }
    for (const entry of readdirSync(targetPath)) {
      makeWritableRecursive(path.join(targetPath, entry))
    }
    return
  }
  try {
    chmodSync(targetPath, (st.mode & 0o777) | 0o600)
  } catch {
    chmodSync(targetPath, 0o644)
  }
}

export type SandboxOptions = {
  dataDirMode?: "both" | "kausal_only" | "killstata_only" | "none"
  extraEnv?: Record<string, string | undefined>
  copyDataFiles?: boolean
}

export type IsolatedSandbox = {
  root: string
  homeDir: string
  dataDir: string
  tmpDir: string
  copiedDataDir: string | null
  env: Record<string, string | undefined>
  cleanup: () => Promise<void>
}

export function createIsolatedSandbox(
  prefix: string,
  opts: SandboxOptions = {},
): IsolatedSandbox {
  ensureExitHooks()
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "_") || "kausal_e2e"
  const root = mkdtempSync(path.join(tmpdir(), `${safePrefix}-`))
  const homeDir = path.join(root, "home")
  const dataDir = path.join(root, "data")
  const tmpDir = path.join(root, "tmp")
  const localAppData = path.join(homeDir, "AppData", "Local")
  const appData = path.join(homeDir, "AppData", "Roaming")
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(tmpDir, { recursive: true })
  mkdirSync(localAppData, { recursive: true })
  mkdirSync(appData, { recursive: true })

  let copiedDataDir: string | null = null
  if (opts.copyDataFiles) {
    copiedDataDir = path.join(root, "inputs_copy")
    mkdirSync(copiedDataDir, { recursive: true })
    for (const relPath of Object.keys(DATA_EXCEL_BASELINES)) {
      const src = path.join(REPO_ROOT, relPath)
      const dst = path.join(copiedDataDir, path.basename(relPath))
      copyFileSync(src, dst)
    }
  }

  const env: Record<string, string | undefined> = { ...process.env }
  for (const key of STRIPPED_LLM_ENV_KEYS) {
    delete env[key]
  }
  delete env.KAUSAL_DATA_DIR
  delete env.KILLSTATA_DATA_DIR
  delete env.KAUSAL_APP_ROOT
  delete env.KILLSTATA_APP_ROOT
  delete env.KAUSAL_READY_FD
  delete env.KILLSTATA_READY_FD

  const dataDirMode = opts.dataDirMode ?? "both"
  if (dataDirMode === "both" || dataDirMode === "kausal_only") {
    env.KAUSAL_DATA_DIR = dataDir
  }
  if (dataDirMode === "both" || dataDirMode === "killstata_only") {
    env.KILLSTATA_DATA_DIR = dataDir
  }

  env.PORT = "0"
  env.HOME = homeDir
  env.USERPROFILE = homeDir
  env.LOCALAPPDATA = localAppData
  env.APPDATA = appData
  env.TMPDIR = tmpDir
  env.TMP = tmpDir
  env.TEMP = tmpDir

  const realRuntimeDir = resolveExistingHomeSubdir("runtime")
  if (existsSync(realRuntimeDir)) {
    env.KAUSAL_RUNTIME_DIR = realRuntimeDir
    env.KILLSTATA_RUNTIME_DIR = realRuntimeDir
  }
  if (existsSync(PYTHON_BIN)) {
    env.KAUSAL_PYTHON = PYTHON_BIN
    env.KILLSTATA_PYTHON = PYTHON_BIN
  }
  const realBrowsersDir = resolveExistingHomeSubdir("browsers")
  if (existsSync(realBrowsersDir)) {
    env.PLAYWRIGHT_BROWSERS_PATH = realBrowsersDir
  }

  if (opts.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) {
      if (v === undefined) delete env[k]
      else env[k] = v
    }
  }

  let cleaned = false
  const syncRemove = () => {
    if (cleaned) return
    cleaned = true
    activeSyncCleanups.delete(syncRemove)
    if (existsSync(root)) {
      makeWritableRecursive(root)
      rmSync(root, { recursive: true, force: true })
    }
  }
  activeSyncCleanups.add(syncRemove)

  return {
    root,
    homeDir,
    dataDir,
    tmpDir,
    copiedDataDir,
    env,
    async cleanup() {
      syncRemove()
    },
  }
}

export type MockModelSpec = {
  id: string
  name?: string
  context_window?: number
  input_modalities?: string[]
}

export type RecordedLlmRequest = {
  method: string
  path: string
  query: string
  headers: Record<string, string>
  rawBody: string
  body: unknown
  receivedAt: number
}

export type MockLlmReply =
  | { type: "sse"; events: string[]; delayMs?: number }
  | { type: "json"; status?: number; body: unknown; headers?: Record<string, string> }
  | { type: "text"; text: string; delayMs?: number }
  | {
      type: "tool_call"
      name: string
      arguments: unknown
      callId?: string
      delayMs?: number
    }
  | { type: "error"; status: number; body: unknown }
  | ((req: RecordedLlmRequest) => MockLlmReply | Promise<MockLlmReply>)

export type MockLlmServer = {
  port: number
  url: string
  baseUrlV1: string
  requests: RecordedLlmRequest[]
  enqueue: (...replies: MockLlmReply[]) => void
  clearRequests: () => void
  stop: () => void
}

function encodeOpenAiSseChunks(chunks: unknown[]): string {
  return (
    chunks
      .map((c) => `data: ${c === "[DONE]" ? "[DONE]" : JSON.stringify(c)}\n\n`)
      .join("")
  )
}

function formatOpenAiTextSse(text: string): string[] {
  return [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ]
}

function formatOpenAiToolCallSse(
  name: string,
  args: unknown,
  callId = `call_${Math.random().toString(36).slice(2, 10)}`,
): string[] {
  const serialized = typeof args === "string" ? args : JSON.stringify(args)
  return [
    `data: ${JSON.stringify({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name, arguments: serialized },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
    "data: [DONE]\n\n",
  ]
}

function formatAnthropicTextSse(text: string): string[] {
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_mock", type: "message", role: "assistant", model: "mock-model", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ]
}

function formatAnthropicToolUseSse(
  name: string,
  args: unknown,
  callId = `toolu_${Math.random().toString(36).slice(2, 10)}`,
): string[] {
  const inputObj =
    typeof args === "string" ? JSON.parse(args) : (args ?? {})
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_mock", type: "message", role: "assistant", model: "mock-model", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: callId, name, input: {} } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(inputObj) } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ]
}

export function startMockLlmServer(
  opts: {
    models?: Array<string | MockModelSpec>
    requireAuth?: boolean
  } = {},
): MockLlmServer {
  ensureExitHooks()
  const models: MockModelSpec[] = (
    opts.models ?? [
      {
        id: "deepseek-flash",
        name: "DeepSeek-V4.1-Flash",
        context_window: 1048576,
        input_modalities: ["text"],
      },
      {
        id: "qwen2.5:7b",
        name: "qwen2.5:7b",
        context_window: 32768,
        input_modalities: ["text"],
      },
    ]
  ).map((m) => (typeof m === "string" ? { id: m, name: m } : m))

  const queue: MockLlmReply[] = []
  const requests: RecordedLlmRequest[] = []

  const buildSseResponse = (events: string[], delayMs = 0): Response => {
    const enc = new TextEncoder()
    if (delayMs <= 0) {
      return new Response(events.join(""), {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        },
      })
    }
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const chunk of events) {
          controller.enqueue(enc.encode(chunk))
          await Bun.sleep(delayMs)
        }
        controller.close()
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      },
    })
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const headers: Record<string, string> = {}
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
      const rawBody =
        req.method === "GET" || req.method === "HEAD" ? "" : await req.text()
      let body: unknown = null
      if (rawBody) {
        try {
          body = JSON.parse(rawBody)
        } catch {
          body = rawBody
        }
      }
      const record: RecordedLlmRequest = {
        method: req.method,
        path: url.pathname,
        query: url.search,
        headers,
        rawBody,
        body,
        receivedAt: Date.now(),
      }
      requests.push(record)

      if (opts.requireAuth) {
        const auth = headers.authorization ?? ""
        const xApiKey = headers["x-api-key"] ?? ""
        const hasBearer = /^Bearer\s+\S+/i.test(auth)
        if (!hasBearer && !xApiKey.trim()) {
          return Response.json(
            { error: { message: "Missing authorization", type: "auth_error" } },
            { status: 401 },
          )
        }
      }

      if (
        req.method === "GET" &&
        (url.pathname === "/v1/models" || url.pathname === "/models")
      ) {
        return Response.json({
          object: "list",
          data: models.map((m) => ({
            id: m.id,
            name: m.name ?? m.id,
            context_window: m.context_window ?? 131072,
            input_modalities: m.input_modalities ?? ["text"],
          })),
        })
      }

      if (req.method === "GET" && url.pathname === "/api/tags") {
        return Response.json({
          models: models.map((m) => ({
            name: m.id,
            model: m.id,
            size: 1024,
            details: { family: "qwen2" },
          })),
        })
      }

      if (
        req.method === "POST" &&
        (url.pathname === "/v1/chat/completions" ||
          url.pathname === "/v1/messages")
      ) {
        const isAnthropic = url.pathname === "/v1/messages"
        const bodyObj =
          body && typeof body === "object" && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : {}
        const wantStream = bodyObj.stream !== false

        let reply: MockLlmReply = queue.shift() ?? {
          type: "text",
          text: "mock-response-ok",
        }
        while (typeof reply === "function") {
          reply = await reply(record)
        }

        if (reply.type === "error") {
          const payload =
            typeof reply.body === "string"
              ? reply.body
              : JSON.stringify(reply.body)
          return new Response(payload, {
            status: reply.status,
            headers: { "content-type": "application/json" },
          })
        }
        if (reply.type === "json") {
          return Response.json(reply.body, {
            status: reply.status ?? 200,
            headers: reply.headers,
          })
        }
        if (reply.type === "sse") {
          return buildSseResponse(reply.events, reply.delayMs ?? 0)
        }
        if (reply.type === "tool_call") {
          if (!wantStream) {
            if (isAnthropic) {
              const inputObj =
                typeof reply.arguments === "string"
                  ? JSON.parse(reply.arguments)
                  : (reply.arguments ?? {})
              return Response.json({
                id: "msg_mock",
                type: "message",
                role: "assistant",
                model: String(bodyObj.model ?? "mock-model"),
                content: [
                  {
                    type: "tool_use",
                    id:
                      reply.callId ??
                      `toolu_${Math.random().toString(36).slice(2, 10)}`,
                    name: reply.name,
                    input: inputObj,
                  },
                ],
                stop_reason: "tool_use",
                usage: { input_tokens: 1, output_tokens: 1 },
              })
            }
            return Response.json({
              id: "chatcmpl_mock",
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: reply.callId ?? "call_mock",
                        type: "function",
                        function: {
                          name: reply.name,
                          arguments:
                            typeof reply.arguments === "string"
                              ? reply.arguments
                              : JSON.stringify(reply.arguments),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })
          }
          const events = isAnthropic
            ? formatAnthropicToolUseSse(
                reply.name,
                reply.arguments,
                reply.callId,
              )
            : formatOpenAiToolCallSse(
                reply.name,
                reply.arguments,
                reply.callId,
              )
          return buildSseResponse(events, reply.delayMs ?? 0)
        }

        // reply.type === "text"
        if (!wantStream) {
          if (isAnthropic) {
            return Response.json({
              id: "msg_mock",
              type: "message",
              role: "assistant",
              model: String(bodyObj.model ?? "mock-model"),
              content: [{ type: "text", text: reply.text }],
              stop_reason: "end_turn",
              usage: { input_tokens: 1, output_tokens: 1 },
            })
          }
          return Response.json({
            id: "chatcmpl_mock",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: reply.text },
                finish_reason: "stop",
              },
            ],
          })
        }
        const events = isAnthropic
          ? formatAnthropicTextSse(reply.text)
          : formatOpenAiTextSse(reply.text)
        return buildSseResponse(events, reply.delayMs ?? 0)
      }

      return Response.json(
        { error: { message: `Unhandled mock route: ${req.method} ${url.pathname}` } },
        { status: 404 },
      )
    },
  })

  if (server.port === FORBIDDEN_LIVE_PORT) {
    server.stop(true)
    throw new Error(`Mock LLM server unexpectedly bound forbidden port ${FORBIDDEN_LIVE_PORT}`)
  }

  const stop = () => {
    activeSyncCleanups.delete(stop)
    server.stop(true)
  }
  activeSyncCleanups.add(stop)

  const port = server.port!
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    baseUrlV1: `http://127.0.0.1:${port}/v1`,
    requests,
    enqueue(...replies: MockLlmReply[]) {
      queue.push(...replies)
    },
    clearRequests() {
      requests.length = 0
    },
    stop,
  }
}

export { encodeOpenAiSseChunks }

export type OpaqueGateway = {
  pid: number
  port: number
  origin: string
  launchUrl: string
  bannerPrefix: string
  authedFetch: (pathOrUrl: string, init?: RequestInit) => Promise<Response>
  authenticate: () => Promise<string>
  getSessionCookie: () => string | undefined
  setSessionCookie: (cookie: string) => void
  getHealth: () => Promise<{ status: number; data: any }>
  stdout: () => string
  stderr: () => string
  stop: () => Promise<void>
}

export async function startOpaqueGateway(
  sandbox: IsolatedSandbox,
  extraEnv: Record<string, string | undefined> = {},
): Promise<OpaqueGateway> {
  ensureExitHooks()
  const spawnEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(sandbox.env)) {
    if (v !== undefined) spawnEnv[k] = v
  }
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete spawnEnv[k]
    else spawnEnv[k] = v
  }
  // Never connect to or collide with 3090
  spawnEnv.PORT = "0"

  const proc = Bun.spawn(
    ["bun", "--no-env-file", "--no-install", "apps/gateway/src/main.ts"],
    {
      cwd: KSH_ROOT,
      env: spawnEnv,
      stdout: "pipe",
      stderr: "pipe",
    },
  )

  let stdoutText = ""
  let stderrText = ""
  const dec = new TextDecoder()

  const pump = async (
    stream: ReadableStream<Uint8Array>,
    append: (chunk: string) => void,
  ) => {
    const reader = stream.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) append(dec.decode(value, { stream: true }))
      }
      append(dec.decode())
    } catch {
      // Stream cancelled during shutdown
    } finally {
      reader.releaseLock()
    }
  }

  const stdoutPump = pump(proc.stdout, (s) => {
    stdoutText += s
  })
  const stderrPump = pump(proc.stderr, (s) => {
    stderrText += s
  })

  let exited = false
  let exitCode: number | null = null
  const exitPromise = proc.exited.then((code) => {
    exited = true
    exitCode = code
    return code
  })

  const killSync = () => {
    if (!exited) {
      try {
        proc.kill("SIGKILL")
      } catch {
        // Ignore already-dead process
      }
    }
  }
  activeSyncCleanups.add(killSync)

  const stop = async () => {
    activeSyncCleanups.delete(killSync)
    activeAsyncCleanups.delete(stop)
    if (!exited) {
      try {
        proc.kill("SIGTERM")
      } catch {
        // Ignore
      }
      const winner = await Promise.race([
        exitPromise.then(() => "exited" as const),
        Bun.sleep(5000).then(() => "timeout" as const),
      ])
      if (winner === "timeout" && !exited) {
        try {
          proc.kill("SIGKILL")
        } catch {
          // Ignore
        }
        await Promise.race([exitPromise, Bun.sleep(2000)])
      }
    }
    await Promise.allSettled([stdoutPump, stderrPump])
  }
  activeAsyncCleanups.add(stop)

  const bannerRe =
    /(Kausal 已启动，请打开：|KillStata 已启动，请打开：)[\r\n]+\s*(http:\/\/127\.0\.0\.1:(\d+)\/\?token=[^\s\r\n]+)/
  const deadline = Date.now() + 20_000
  let match: RegExpExecArray | null = null
  while (Date.now() < deadline) {
    match = bannerRe.exec(stdoutText)
    if (match) break
    if (exited) {
      await Promise.allSettled([stdoutPump, stderrPump])
      await stop()
      throw new Error(
        `Gateway exited prematurely (code=${exitCode}) before printing launch URL.\nstdout:\n${stdoutText}\nstderr:\n${stderrText}`,
      )
    }
    await Bun.sleep(30)
  }

  if (!match) {
    await stop()
    throw new Error(
      `Timed out waiting for Gateway launch URL.\nstdout:\n${stdoutText}\nstderr:\n${stderrText}`,
    )
  }

  const bannerPrefix = match[1]!
  const launchUrl = match[2]!
  const parsedUrl = new URL(launchUrl)
  const port = Number(parsedUrl.port)
  if (!Number.isSafeInteger(port) || port <= 0 || port === FORBIDDEN_LIVE_PORT) {
    await stop()
    throw new Error(`Invalid or forbidden Gateway port: ${port} (url=${launchUrl})`)
  }
  const origin = parsedUrl.origin

  // Confirm HTTP listener responds (without consuming single-use ?token=)
  let ready = false
  while (Date.now() < deadline) {
    try {
      const probe = await fetch(`${origin}/api/health`)
      if (probe.status === 401 || probe.status === 200) {
        ready = true
        break
      }
    } catch {
      // Wait for socket bind
    }
    if (exited) break
    await Bun.sleep(30)
  }
  if (!ready) {
    await stop()
    throw new Error(
      `Gateway failed /api/health readiness probe on ${origin}.\nstdout:\n${stdoutText}\nstderr:\n${stderrText}`,
    )
  }

  let sessionCookie: string | undefined

  const authenticate = async (): Promise<string> => {
    if (sessionCookie) return sessionCookie
    const res = await fetch(launchUrl, { redirect: "manual" })
    if (res.status !== 302) {
      const bodyText = await res.text().catch(() => "")
      throw new Error(
        `Expected 302 redeeming launchUrl, got ${res.status}: ${bodyText}`,
      )
    }
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [res.headers.get("set-cookie") ?? ""]
    const joined = setCookies.join("; ")
    const cookieMatch = /(ks_session=[^;,\s]+)/.exec(joined)
    if (!cookieMatch) {
      throw new Error(`No ks_session cookie returned from launchUrl: ${joined}`)
    }
    sessionCookie = cookieMatch[1]!
    return sessionCookie
  }

  const authedFetch = async (
    pathOrUrl: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const cookie = await authenticate()
    const targetUrl = pathOrUrl.startsWith("http")
      ? pathOrUrl
      : `${origin}${pathOrUrl.startsWith("/") ? "" : "/"}${pathOrUrl}`
    const headers = new Headers(init.headers)
    if (!headers.has("cookie")) {
      headers.set("cookie", cookie)
    }
    const method = (init.method ?? "GET").toUpperCase()
    if (method !== "GET" && method !== "HEAD" && !headers.has("origin")) {
      headers.set("origin", origin)
    }
    return fetch(targetUrl, { ...init, headers })
  }

  return {
    pid: proc.pid,
    port,
    origin,
    launchUrl,
    bannerPrefix,
    authedFetch,
    authenticate,
    getSessionCookie: () => sessionCookie,
    setSessionCookie(cookie: string) {
      sessionCookie = cookie
    },
    async getHealth() {
      const res = await authedFetch("/api/health")
      const data = await res.json().catch(() => null)
      return { status: res.status, data }
    },
    stdout: () => stdoutText,
    stderr: () => stderrText,
    stop,
  }
}

export function detectChromiumExecutable(): string | undefined {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH
  }
  const candidates =
    process.env.PLAYWRIGHT_BROWSERS_PATH &&
    existsSync(process.env.PLAYWRIGHT_BROWSERS_PATH)
      ? [process.env.PLAYWRIGHT_BROWSERS_PATH]
      : [
          path.join(REAL_HOME, ".kausal", "browsers"),
          path.join(REAL_HOME, ".killstata-harness", "browsers"),
        ]
  for (const browsersBase of candidates) {
    if (!existsSync(browsersBase)) continue
    const dirs = readdirSync(browsersBase)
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
        const candidate = path.join(browsersBase, dir, rel)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return undefined
}

export type AuthedBrowserSession = {
  browser: Browser
  context: BrowserContext
  page: Page
  responseStatus: number | null
  consoleErrors: string[]
  pageErrors: string[]
  close: () => Promise<void>
}

let sharedHeadlessBrowser: Browser | null = null
let sharedHeadlessBrowserSyncKill: (() => void) | null = null

const CHROMIUM_LAUNCH_ARGS = ["--disable-gpu", "--use-gl=swiftshader"]

async function closeSharedHeadlessBrowser(): Promise<void> {
  const b = sharedHeadlessBrowser
  sharedHeadlessBrowser = null
  if (sharedHeadlessBrowserSyncKill) {
    activeSyncCleanups.delete(sharedHeadlessBrowserSyncKill)
    sharedHeadlessBrowserSyncKill = null
  }
  if (!b) return
  const winner = await Promise.race([
    b.close().then(() => "closed" as const).catch(() => "closed" as const),
    Bun.sleep(5_000).then(() => "timeout" as const),
  ])
  if (winner === "timeout") {
    try {
      const proc = (b as unknown as { process?: () => { kill?: (sig?: string) => void } | null }).process?.()
      proc?.kill?.("SIGKILL")
    } catch {
      // Ignore if already exited
    }
  }
}

try {
  // Register synchronously at module load time when running inside bun:test
  const bunTest = require("bun:test") as { afterAll?: (fn: () => void | Promise<void>) => void }
  bunTest.afterAll?.(async () => {
    await closeSharedHeadlessBrowser()
  })
} catch {
  // Not running inside bun:test; process exit hook still cleans up
}

export async function launchAuthedBrowser(
  launchUrl: string,
  opts: {
    headless?: boolean
    viewport?: { width: number; height: number }
    cookie?: string
  } = {},
): Promise<AuthedBrowserSession> {
  ensureExitHooks()
  const parsed = new URL(launchUrl)
  if (Number(parsed.port) === FORBIDDEN_LIVE_PORT) {
    throw new Error(`Refusing to open browser on forbidden port ${FORBIDDEN_LIVE_PORT}`)
  }
  if (!existsSync(PLAYWRIGHT_CORE_ENTRY)) {
    throw new Error(`playwright-core entry not found at ${PLAYWRIGHT_CORE_ENTRY}`)
  }
  const executablePath = detectChromiumExecutable()
  if (!executablePath) {
    throw new Error(
      `Chromium executable not found under ${path.join(REAL_HOME, ".kausal", "browsers")} or ${path.join(REAL_HOME, ".killstata-harness", "browsers")}`,
    )
  }

  const pw = (await import(PLAYWRIGHT_CORE_ENTRY)) as {
    chromium: {
      launch: (options: {
        executablePath: string
        headless: boolean
        args?: string[]
      }) => Promise<Browser>
    }
  }
  const headless = opts.headless ?? true
  const ensureSharedHeadless = async (): Promise<Browser> => {
    if (!sharedHeadlessBrowser || !sharedHeadlessBrowser.isConnected()) {
      await closeSharedHeadlessBrowser()
      sharedHeadlessBrowser = await pw.chromium.launch({
        executablePath,
        headless: true,
        args: CHROMIUM_LAUNCH_ARGS,
      })
      const spawned = sharedHeadlessBrowser
      const syncKill = () => {
        try {
          const proc = (spawned as unknown as { process?: () => { kill?: (sig?: string) => void } | null }).process?.()
          proc?.kill?.("SIGKILL")
        } catch {
          // Ignore if already exited
        }
      }
      sharedHeadlessBrowserSyncKill = syncKill
      activeSyncCleanups.add(syncKill)
    }
    return sharedHeadlessBrowser
  }

  let browser: Browser = headless
    ? await ensureSharedHeadless()
    : await pw.chromium.launch({
        executablePath,
        headless: false,
        args: CHROMIUM_LAUNCH_ARGS,
      })

  let context: BrowserContext | null = null
  const close = async () => {
    activeAsyncCleanups.delete(close)
    if (headless) {
      const ctx = context
      context = null
      if (!ctx) return
      const winner = await Promise.race([
        ctx.close().then(() => "closed" as const).catch(() => "closed" as const),
        Bun.sleep(5_000).then(() => "timeout" as const),
      ])
      if (winner === "timeout") {
        await closeSharedHeadlessBrowser()
      }
      return
    }
    const winner = await Promise.race([
      browser.close().then(() => "closed" as const).catch(() => "closed" as const),
      Bun.sleep(5_000).then(() => "timeout" as const),
    ])
    if (winner === "timeout") {
      try {
        const proc = (browser as unknown as { process?: () => { kill?: (sig?: string) => void } | null }).process?.()
        proc?.kill?.("SIGKILL")
      } catch {
        // Ignore if already exited
      }
    }
  }
  activeAsyncCleanups.add(close)

  const createIsolatedContext = async (targetBrowser: Browser): Promise<BrowserContext> => {
    const contextOpts = { viewport: opts.viewport ?? { width: 1360, height: 860 } }
    if (!headless) return targetBrowser.newContext(contextOpts)
    let timedOut = false
    const result = await Promise.race([
      targetBrowser.newContext(contextOpts),
      Bun.sleep(10_000).then(() => {
        timedOut = true
        return null
      }),
    ])
    if (timedOut || !result) {
      throw new Error("shared browser newContext timed out")
    }
    return result
  }

  try {
    try {
      context = await createIsolatedContext(browser)
    } catch (firstErr) {
      if (!headless) throw firstErr
      await closeSharedHeadlessBrowser()
      browser = await ensureSharedHeadless()
      context = await createIsolatedContext(browser)
    }
    if (opts.cookie) {
      const eq = opts.cookie.indexOf("=")
      if (eq > 0) {
        await context.addCookies([
          {
            name: opts.cookie.slice(0, eq),
            value: opts.cookie.slice(eq + 1),
            url: parsed.origin,
          },
        ])
      }
    }
    const page = await context.newPage()
    const consoleErrors: string[] = []
    const pageErrors: string[] = []

    page.on("console", (msg: ConsoleMessage) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    page.on("pageerror", (err: Error) => {
      pageErrors.push(String(err))
    })

    const response = await page.goto(launchUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    })
    await page
      .waitForLoadState("domcontentloaded", { timeout: 10_000 })
      .catch(() => {})

    return {
      browser,
      context,
      page,
      responseStatus: response ? response.status() : null,
      consoleErrors,
      pageErrors,
      close,
    }
  } catch (err) {
    await close()
    throw err
  }
}

export async function runCmd(
  cmd: string[],
  opts: {
    cwd?: string
    env?: Record<string, string | undefined>
    timeoutMs?: number
  } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const spawnEnv: Record<string, string> = {}
  const baseEnv = opts.env ?? process.env
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) spawnEnv[k] = v
  }
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: spawnEnv,
    stdout: "pipe",
    stderr: "pipe",
  })

  const timeoutMs = opts.timeoutMs ?? 60_000
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill("SIGTERM")
    } catch {
      // Ignore
    }
    setTimeout(() => {
      try {
        proc.kill("SIGKILL")
      } catch {
        // Ignore
      }
    }, 2000)
  }, timeoutMs)

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (timedOut) {
      throw new Error(
        `Command timed out after ${timeoutMs}ms: ${cmd.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      )
    }
    return { exitCode, stdout, stderr }
  } finally {
    clearTimeout(timer)
  }
}

export type WindowsReleaseArtifacts = {
  releaseDir: string | null
  zipPath: string | null
  exePath: string | null
  sha256SumsPath: string | null
  installDocPath: string | null
  checklistPath: string | null
}

function collectCandidateDirs(): string[] {
  const dirs: string[] = []
  const addDir = (d: string | undefined) => {
    if (d && existsSync(d) && !dirs.includes(d)) dirs.push(d)
  }
  addDir(process.env.KAUSAL_WIN_RELEASE_DIR)
  if (process.env.KAUSAL_WIN_ZIP && existsSync(process.env.KAUSAL_WIN_ZIP)) {
    addDir(path.dirname(process.env.KAUSAL_WIN_ZIP))
  }
  addDir(path.join(KSH_ROOT, "dist"))
  const cacheReleases = path.join(KSH_ROOT, ".cache", "releases")
  if (existsSync(cacheReleases)) {
    addDir(cacheReleases)
    try {
      const subdirs = readdirSync(cacheReleases, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
        .reverse()
      for (const name of subdirs) {
        addDir(path.join(cacheReleases, name))
      }
    } catch {
      // Ignore unreadable cache subdir
    }
  }
  addDir(path.join(REPO_ROOT, "dist"))
  return dirs
}

function firstExistingFile(dirs: string[], filenames: string[]): string | null {
  for (const dir of dirs) {
    for (const name of filenames) {
      const candidate = path.join(dir, name)
      if (existsSync(candidate) && lstatSync(candidate).isFile()) {
        return candidate
      }
    }
  }
  return null
}

export function findWindowsReleaseArtifacts(): WindowsReleaseArtifacts {
  const dirs = collectCandidateDirs()
  const explicitZip =
    process.env.KAUSAL_WIN_ZIP && existsSync(process.env.KAUSAL_WIN_ZIP)
      ? process.env.KAUSAL_WIN_ZIP
      : null
  const zipPath = explicitZip ?? firstExistingFile(dirs, ["Kausal-win-x64.zip"])
  const exePath = firstExistingFile(dirs, ["Kausal.exe"])
  const sha256SumsPath = firstExistingFile(dirs, ["SHA256SUMS.txt"])

  const docDirs = [
    ...dirs,
    path.join(KSH_ROOT, "docs"),
    KSH_ROOT,
    REPO_ROOT,
  ].filter((d, i, arr) => existsSync(d) && arr.indexOf(d) === i)

  const installDocPath = firstExistingFile(docDirs, [
    "INSTALL-WINDOWS.md",
    "WINDOWS-INSTALL.md",
    "WINDOWS_INSTALL.md",
    "README-Windows.md",
    "install.md",
  ])

  let checklistPath = firstExistingFile(docDirs, [
    "Windows实机终验清单.md",
    "Windows 实机终验清单.md",
    "WINDOWS-ACCEPTANCE-CHECKLIST.md",
    "WINDOWS_ACCEPTANCE_CHECKLIST.md",
    "windows-checklist.md",
  ])
  if (!checklistPath) {
    for (const dir of docDirs) {
      try {
        const hit = readdirSync(dir).find(
          (name) =>
            /windows/i.test(name) &&
            /终验清单|checklist/i.test(name) &&
            name.endsWith(".md"),
        )
        if (hit) {
          checklistPath = path.join(dir, hit)
          break
        }
      } catch {
        // Ignore
      }
    }
  }

  const releaseDir =
    (zipPath ? path.dirname(zipPath) : null) ??
    (exePath ? path.dirname(exePath) : null) ??
    (sha256SumsPath ? path.dirname(sha256SumsPath) : null) ??
    (dirs[0] ?? null)

  return {
    releaseDir,
    zipPath,
    exePath,
    sha256SumsPath,
    installDocPath,
    checklistPath,
  }
}

function hasNativeExecutableMagic(header: Uint8Array): boolean {
  if (header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a) {
    // PE / DOS MZ
    return true
  }
  if (
    header.length >= 4 &&
    header[0] === 0x7f &&
    header[1] === 0x45 &&
    header[2] === 0x4c &&
    header[3] === 0x46
  ) {
    // ELF
    return true
  }
  if (
    header.length >= 4 &&
    ((header[0] === 0xfe &&
      header[1] === 0xed &&
      header[2] === 0xfa &&
      (header[3] === 0xce || header[3] === 0xcf)) ||
      ((header[0] === 0xce || header[0] === 0xcf) &&
        header[1] === 0xfa &&
        header[2] === 0xed &&
        header[3] === 0xfe) ||
      (header[0] === 0xca &&
        header[1] === 0xfe &&
        header[2] === 0xba &&
        header[3] === 0xbe))
  ) {
    // Mach-O
    return true
  }
  return false
}

export type UpstreamBinaryAllowlistEntry = {
  sha256: string
  allowedSkTokens?: ReadonlySet<string>
  allowedPemHeaders?: ReadonlySet<string>
}

export const VERIFIED_UPSTREAM_BINARY_ALLOWLIST: Readonly<
  Record<string, UpstreamBinaryAllowlistEntry>
> = {
  ".cache/npm-codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe":
    {
      sha256:
        "9d563ee4e0441ff9d59d612013e0460ddf8e5709735c2d9f6b98b7ef8ca4eb42",
      allowedSkTokens: new Set([
        "sk-proj-sk-svcacct-sk-admin-sk-",
        "sk-proj-sk-svcacct-sk-admin-sk-xy",
        "sk-svcacct-fedramp-authentication",
        "sk-svcacct-fedraoken_invalidatedrefresh_token_inused",
        "sk-svcacct-fedraoken_invalidatedrefresh_token_inusedrefresh_token_resh_token_expiredrefresh_token_ex_external_issuerwif_external_issderation_rule_idwif_federation_rvider_idwif_identity_pro_organization_idchatgpt_backing_wif_principal_kirock_access_keysbedrock_access_knal_access_tokenpersonal_access_C",
      ]),
    },
  ".cache/npm-codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/codex-resources/voice/bin/gio-2.0-0.dll":
    {
      sha256:
        "48e22ffbb076a07719f315c9fdc994516e7769b008e445931e042ba3b96621cb",
      allowedPemHeaders: new Set(["-----BEGIN ENCRYPTED PRIVATE KEY-----"]),
    },
}

function scanTextChunkForSecrets(
  text: string,
  opts: {
    skipDotEnvReference?: boolean
    allowedSkTokens?: ReadonlySet<string>
    allowedPemHeaders?: ReadonlySet<string>
  } = {},
): string[] {
  const findings: string[] = []

  const rawSkMatches = text.match(/\bsk-[A-Za-z0-9_-]{16,}/g) ?? []
  const skMatches = opts.allowedSkTokens
    ? rawSkMatches.filter((m) => !opts.allowedSkTokens!.has(m))
    : rawSkMatches
  if (skMatches.length > 0) {
    findings.push(
      `detected ${skMatches.length} sk-* API key token(s) (first len=${skMatches[0]!.length})`,
    )
  }

  const kvSkMatches =
    text.match(
      /["']?(?:api_?key|secret(?:_?key)?|(?:access|auth)_?token|token)["']?\s*[:=]\s*["']?sk-[A-Za-z0-9_-]{8,}/gi,
    ) ?? []
  if (kvSkMatches.length > 0) {
    findings.push(
      `detected ${kvSkMatches.length} key-value sk-* credential assignment(s)`,
    )
  }

  const envAssignRe =
    /["']?\b(?:DEEPSEEK|OPENAI|ANTHROPIC|DASHSCOPE|ALIBABA|ARK|VOLCENGINE|ZHIPU|ZAI|MOONSHOT|MOONSHOTAI|MINIMAX|QIANFAN|BAIDU|HUNYUAN|STEPFUN|SPARK|XFYUN|SENSENOVA|SILICONFLOW|MODELSCOPE|SCNET|TENCENT_TOKENHUB|TENCENT|INFINIAI|PPIO|QINIU)_(?:API_KEY|TOKEN)["']?\s*[:=]\s*["']?[^\s"',}\]]{6,}/g
  const envMatches = text.match(envAssignRe) ?? []
  for (const m of envMatches) {
    const keyName =
      m
        .split(/[:=]/)[0]
        ?.replace(/["'\s]/g, "")
        .trim() ?? "API_KEY"
    findings.push(`detected credential assignment for ${keyName}`)
  }

  if (/(?:^|[\s"'/\\=:])token\.md(?:$|[\s"'/:,;\r\n])/im.test(text)) {
    findings.push("detected reference to token.md")
  }

  const rawPemMatches = text.match(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g) ?? []
  const pemMatches = opts.allowedPemHeaders
    ? rawPemMatches.filter((m) => !opts.allowedPemHeaders!.has(m))
    : rawPemMatches
  if (pemMatches.length > 0) {
    findings.push("detected PEM private key block")
  }

  if (
    !opts.skipDotEnvReference &&
    /(?:^|[\s"'/\\=:])\.env(?:\.[A-Za-z0-9_-]+)?(?:$|[\s"'/:=,;\r\n])/im.test(
      text,
    )
  ) {
    findings.push("detected .env credential file reference")
  }

  return findings
}

const SECRET_SCAN_CHUNK_BYTES = 4 * 1024 * 1024 // even for UTF-16LE alignment
const SECRET_SCAN_OVERLAP_BYTES = 1024 // even for UTF-16LE alignment

export function scanBufferForSecrets(
  buf: Uint8Array,
  opts: {
    skipDotEnvReference?: boolean
    allowedSkTokens?: ReadonlySet<string>
    allowedPemHeaders?: ReadonlySet<string>
  } = {},
): string[] {
  const skipDotEnvReference =
    opts.skipDotEnvReference ?? hasNativeExecutableMagic(buf)
  const chunkOpts = {
    skipDotEnvReference,
    allowedSkTokens: opts.allowedSkTokens,
    allowedPemHeaders: opts.allowedPemHeaders,
  }
  const findings = new Set<string>()
  const addAll = (items: string[], tag?: string) => {
    for (const item of items) {
      findings.add(tag ? `[${tag}] ${item}` : item)
    }
  }

  const scanSlice = (slice: Uint8Array) => {
    if (slice.byteLength === 0) return
    const nodeBuf = Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength)
    const utf8Text = new TextDecoder("utf-8", { fatal: false }).decode(slice)
    addAll(scanTextChunkForSecrets(utf8Text, chunkOpts))

    const latin1Text = nodeBuf.toString("latin1")
    if (latin1Text !== utf8Text) {
      addAll(scanTextChunkForSecrets(latin1Text, chunkOpts), "latin1")
    }

    if (slice.byteLength >= 2) {
      const evenLen = slice.byteLength - (slice.byteLength % 2)
      const utf16Even = Buffer.from(
        slice.buffer,
        slice.byteOffset,
        evenLen,
      ).toString("utf16le")
      addAll(scanTextChunkForSecrets(utf16Even, chunkOpts), "utf16le")
    }
    if (slice.byteLength >= 3) {
      const oddLen = slice.byteLength - 1 - ((slice.byteLength - 1) % 2)
      const utf16Odd = Buffer.from(
        slice.buffer,
        slice.byteOffset + 1,
        oddLen,
      ).toString("utf16le")
      addAll(scanTextChunkForSecrets(utf16Odd, chunkOpts), "utf16le+1")
    }

    if (latin1Text.includes("\0")) {
      const nullStripped = latin1Text.replace(/\0/g, "")
      addAll(scanTextChunkForSecrets(nullStripped, chunkOpts), "null-stripped")
    }
  }

  if (buf.byteLength <= SECRET_SCAN_CHUNK_BYTES) {
    scanSlice(buf)
  } else {
    let offset = 0
    while (offset < buf.byteLength) {
      const end = Math.min(buf.byteLength, offset + SECRET_SCAN_CHUNK_BYTES)
      scanSlice(buf.subarray(offset, end))
      if (end >= buf.byteLength) break
      offset = end - SECRET_SCAN_OVERLAP_BYTES
    }
  }

  return [...findings]
}

export function scanBufferOrTextForSecrets(
  input: string | Uint8Array,
): string[] {
  if (typeof input !== "string") {
    return scanBufferForSecrets(input)
  }
  const skipDotEnvReference = input.startsWith("MZ")
  const findings = new Set<string>(
    scanTextChunkForSecrets(input, { skipDotEnvReference }),
  )
  if (input.includes("\0")) {
    for (const item of scanBufferForSecrets(Buffer.from(input, "latin1"), {
      skipDotEnvReference,
    })) {
      findings.add(item)
    }
  }
  return [...findings]
}

export type ZipEntryInfo = {
  filename: string
  isSymlink: boolean
  isDir: boolean
  fileSize: number
}

export type ForbiddenZipEntryFinding = {
  filename: string
  reason: string
}

const FORBIDDEN_SECRET_BASENAMES = new Set([
  "token.md",
  "credentials.json",
  "did.xlsx",
  "gf.xlsx",
  "test_datasets.xlsx",
])

function isForbiddenSecretBasename(lowerBase: string): boolean {
  return (
    FORBIDDEN_SECRET_BASENAMES.has(lowerBase) ||
    lowerBase === ".env" ||
    lowerBase.startsWith(".env.")
  )
}

export async function inspectZipEntries(
  zipPath: string,
): Promise<ZipEntryInfo[]> {
  if (!existsSync(zipPath)) {
    throw new Error(`inspectZipEntries: ZIP does not exist: ${zipPath}`)
  }
  const pyBin = existsSync(PYTHON_BIN) ? PYTHON_BIN : "python3"
  const pyScript = [
    "import json, sys, zipfile",
    "with zipfile.ZipFile(sys.argv[1], 'r') as zf:",
    "    entries = []",
    "    for info in zf.infolist():",
    "        mode = (info.external_attr >> 16) & 0o170000",
    "        entries.append({",
    "            'filename': info.filename,",
    "            'isSymlink': mode == 0o120000,",
    "            'isDir': info.is_dir(),",
    "            'fileSize': info.file_size,",
    "        })",
    "    print(json.dumps(entries))",
  ].join("\n")

  const res = await runCmd([pyBin, "-c", pyScript, zipPath])
  if (res.exitCode !== 0) {
    throw new Error(
      `inspectZipEntries failed (exit=${res.exitCode}) for ${zipPath}: ${res.stderr || res.stdout}`,
    )
  }
  try {
    return JSON.parse(res.stdout) as ZipEntryInfo[]
  } catch (err) {
    throw new Error(
      `inspectZipEntries failed to parse JSON output for ${zipPath}: ${String(err)}`,
    )
  }
}

export function findForbiddenZipEntries(
  entries: ZipEntryInfo[],
): ForbiddenZipEntryFinding[] {
  const findings: ForbiddenZipEntryFinding[] = []

  for (const entry of entries) {
    const name = entry.filename
    if (entry.isSymlink) {
      findings.push({ filename: name, reason: "symlink entry in ZIP" })
    }
    if (name.includes("\0")) {
      findings.push({ filename: name, reason: "null byte in ZIP entry name" })
    }
    if (name.includes("\\")) {
      findings.push({ filename: name, reason: "backslash in ZIP entry name" })
    }
    if (name.startsWith("/")) {
      findings.push({
        filename: name,
        reason: "leading slash in ZIP entry name",
      })
    }
    if (/^[A-Za-z]:/.test(name)) {
      findings.push({
        filename: name,
        reason: "drive-prefixed ZIP entry name",
      })
    }

    const rawSegments = name.replace(/\\/g, "/").split("/")
    if (rawSegments.includes("..")) {
      findings.push({
        filename: name,
        reason: "path traversal (..) in ZIP entry name",
      })
    }

    const segments = rawSegments.filter((s) => s.length > 0 && s !== ".")
    const lowerSegments = segments.map((s) => s.toLowerCase())

    for (const seg of lowerSegments) {
      if (seg === ".git" || seg === "eval" || seg === "evals") {
        findings.push({
          filename: name,
          reason: `forbidden directory/path segment (${seg})`,
        })
        break
      }
    }

    if (lowerSegments.length > 0) {
      const base = lowerSegments[lowerSegments.length - 1]!
      if (isForbiddenSecretBasename(base)) {
        findings.push({
          filename: name,
          reason: `forbidden file basename (${base})`,
        })
      }
    }
  }

  return findings
}

export async function assertCleanWindowsZipLayout(
  zipPath: string,
): Promise<ZipEntryInfo[]> {
  const entries = await inspectZipEntries(zipPath)
  if (entries.length === 0) {
    throw new Error(`ZIP archive has zero entries: ${zipPath}`)
  }
  const findings = findForbiddenZipEntries(entries)
  if (findings.length > 0) {
    const summary = findings
      .slice(0, 20)
      .map((f) => `${f.filename} (${f.reason})`)
      .join("; ")
    throw new Error(
      `Forbidden ZIP entries detected in ${zipPath}: ${summary}`,
    )
  }
  return entries
}

export type SecretLeakFinding = {
  path: string
  reason: string
}

function hasOpaqueBinaryMagic(header: Uint8Array): boolean {
  if (header.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      header[0] === 0x89 &&
      header[1] === 0x50 &&
      header[2] === 0x4e &&
      header[3] === 0x47 &&
      header[4] === 0x0d &&
      header[5] === 0x0a &&
      header[6] === 0x1a &&
      header[7] === 0x0a
    ) {
      return true
    }
  }
  if (header.length >= 5) {
    // PDF: %PDF-
    if (
      header[0] === 0x25 &&
      header[1] === 0x50 &&
      header[2] === 0x44 &&
      header[3] === 0x46 &&
      header[4] === 0x2d
    ) {
      return true
    }
  }
  if (header.length >= 4) {
    // ICO: 00 00 01 00
    if (
      header[0] === 0x00 &&
      header[1] === 0x00 &&
      header[2] === 0x01 &&
      header[3] === 0x00
    ) {
      return true
    }
    // WOFF: wOFF (77 4F 46 46) / WOFF2: wOF2 (77 4F 46 32)
    if (
      header[0] === 0x77 &&
      header[1] === 0x4f &&
      header[2] === 0x46 &&
      (header[3] === 0x46 || header[3] === 0x32)
    ) {
      return true
    }
    // ZIP: PK\x03\x04 / PK\x05\x06 / PK\x07\x08
    if (
      header[0] === 0x50 &&
      header[1] === 0x4b &&
      ((header[2] === 0x03 && header[3] === 0x04) ||
        (header[2] === 0x05 && header[3] === 0x06) ||
        (header[2] === 0x07 && header[3] === 0x08))
    ) {
      return true
    }
  }
  return false
}

function sha256FileSync(filePath: string, size: number): string {
  const hash = createHash("sha256")
  const fd = openSync(filePath, "r")
  try {
    const chunkLen = Math.min(Math.max(size, 1), SECRET_SCAN_CHUNK_BYTES)
    const buf = Buffer.allocUnsafe(chunkLen)
    let offset = 0
    while (offset < size) {
      const n = readSync(fd, buf, 0, Math.min(chunkLen, size - offset), offset)
      if (n <= 0) break
      hash.update(buf.subarray(0, n))
      offset += n
    }
    return hash.digest("hex")
  } finally {
    closeSync(fd)
  }
}

function scanRegularFileStreaming(
  filePath: string,
  size: number,
  relPath?: string,
): string[] {
  if (size <= 0) return []
  const allowEntry = relPath
    ? VERIFIED_UPSTREAM_BINARY_ALLOWLIST[relPath]
    : undefined
  let matchedAllowEntry: UpstreamBinaryAllowlistEntry | undefined
  if (allowEntry) {
    const actualSha256 = sha256FileSync(filePath, size)
    if (actualSha256 === allowEntry.sha256) {
      matchedAllowEntry = allowEntry
    }
  }

  const fd = openSync(filePath, "r")
  try {
    const headerBuf = Buffer.allocUnsafe(Math.min(16, size))
    const headerRead = readSync(fd, headerBuf, 0, headerBuf.length, 0)
    const headerSlice = headerBuf.subarray(0, headerRead)
    if (hasOpaqueBinaryMagic(headerSlice)) {
      return []
    }
    const skipDotEnvReference = hasNativeExecutableMagic(headerSlice)

    const findings = new Set<string>()
    const chunkLen = Math.min(size, SECRET_SCAN_CHUNK_BYTES)
    const buf = Buffer.allocUnsafe(chunkLen)
    let offset = 0
    while (offset < size) {
      const toRead = Math.min(chunkLen, size - offset)
      let filled = 0
      while (filled < toRead) {
        const n = readSync(fd, buf, filled, toRead - filled, offset + filled)
        if (n <= 0) break
        filled += n
      }
      if (filled <= 0) break
      for (const hit of scanBufferForSecrets(buf.subarray(0, filled), {
        skipDotEnvReference,
        allowedSkTokens: matchedAllowEntry?.allowedSkTokens,
        allowedPemHeaders: matchedAllowEntry?.allowedPemHeaders,
      })) {
        findings.add(hit)
      }
      if (offset + filled >= size) break
      offset = offset + filled - SECRET_SCAN_OVERLAP_BYTES
    }
    return [...findings]
  } finally {
    closeSync(fd)
  }
}

export function scanDirectoryForSecretLeaks(
  rootDir: string,
): SecretLeakFinding[] {
  if (!existsSync(rootDir)) {
    throw new Error(
      `scanDirectoryForSecretLeaks: directory does not exist: ${rootDir}`,
    )
  }
  const rootStat = lstatSync(rootDir)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [{ path: ".", reason: "rootDir is a symlink or not a directory" }]
  }

  const findings: SecretLeakFinding[] = []

  const walk = (absDir: string) => {
    const entries = readdirSync(absDir).sort()
    for (const name of entries) {
      const fullPath = path.join(absDir, name)
      const relPath = path.relative(rootDir, fullPath).split(path.sep).join("/")
      const lowerName = name.toLowerCase()
      const st = lstatSync(fullPath)

      if (st.isSymbolicLink()) {
        findings.push({ path: relPath, reason: "symlink entry in directory" })
        continue
      }

      if (st.isDirectory()) {
        if (
          lowerName === ".git" ||
          lowerName === "eval" ||
          lowerName === "evals"
        ) {
          findings.push({
            path: relPath,
            reason: `forbidden directory (${lowerName})`,
          })
        }
        walk(fullPath)
        continue
      }

      if (!st.isFile()) {
        findings.push({
          path: relPath,
          reason: "non-regular file entry in directory",
        })
        continue
      }

      if (isForbiddenSecretBasename(lowerName)) {
        findings.push({
          path: relPath,
          reason: `forbidden file (${lowerName})`,
        })
      }

      const secretHits = scanRegularFileStreaming(fullPath, st.size, relPath)
      for (const hit of secretHits) {
        findings.push({ path: relPath, reason: hit })
      }
    }
  }

  walk(rootDir)
  return findings
}

export async function verifySha256SumsStrict(
  sumsPath: string,
  baseDir: string,
  requiredFiles: string[],
): Promise<Record<string, string>> {
  if (!existsSync(sumsPath)) {
    throw new Error(`SHA256SUMS.txt does not exist: ${sumsPath}`)
  }
  const st = lstatSync(sumsPath)
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`SHA256SUMS.txt is not a regular file: ${sumsPath}`)
  }

  const rawText = await Bun.file(sumsPath).text()
  const lines = rawText.split(/\r?\n/)
  const verified: Record<string, string> = {}
  const resolvedBase = path.resolve(baseDir)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (!trimmed) continue

    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(trimmed)
    if (!m) {
      throw new Error(
        `Malformed SHA256SUMS.txt line ${i + 1}: ${JSON.stringify(line)}`,
      )
    }

    const expectedHash = m[1]!.toLowerCase()
    const rawFileName = m[2]!
    if (
      rawFileName.includes("\0") ||
      rawFileName.includes("\\") ||
      path.isAbsolute(rawFileName)
    ) {
      throw new Error(
        `Unsafe path in SHA256SUMS.txt line ${i + 1}: ${rawFileName}`,
      )
    }

    const normalizedName = rawFileName.replace(/^\.\//, "")
    const segments = normalizedName.split("/")
    if (
      !normalizedName ||
      segments.some((s) => s === "" || s === "." || s === "..")
    ) {
      throw new Error(
        `Invalid relative path in SHA256SUMS.txt line ${i + 1}: ${rawFileName}`,
      )
    }

    const candidate = path.resolve(resolvedBase, normalizedName)
    if (
      candidate !== resolvedBase &&
      !candidate.startsWith(resolvedBase + path.sep)
    ) {
      throw new Error(
        `Path escapes baseDir in SHA256SUMS.txt line ${i + 1}: ${rawFileName}`,
      )
    }

    if (!existsSync(candidate)) {
      throw new Error(
        `SHA256SUMS.txt lists missing file on disk: ${normalizedName}`,
      )
    }
    const fileStat = lstatSync(candidate)
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      throw new Error(
        `SHA256SUMS.txt target is not a regular file: ${normalizedName}`,
      )
    }

    const actualHash = await sha256File(candidate)
    if (actualHash !== expectedHash) {
      throw new Error(
        `SHA-256 mismatch for ${normalizedName}: expected ${expectedHash}, got ${actualHash}`,
      )
    }

    if (
      Object.hasOwn(verified, normalizedName) &&
      verified[normalizedName] !== actualHash
    ) {
      throw new Error(
        `Duplicate conflicting entry in SHA256SUMS.txt for ${normalizedName}`,
      )
    }
    verified[normalizedName] = actualHash
  }

  for (const reqFile of requiredFiles) {
    const normReq = reqFile.replace(/^\.\//, "")
    if (!Object.hasOwn(verified, normReq)) {
      throw new Error(
        `Required file missing from SHA256SUMS.txt: ${reqFile}`,
      )
    }
  }

  return verified
}

export type FakeUvConfig = {
  freezePins?: string[]
  failMirrors?: string[]
  compilePins?: string[]
  installDelayMs?: number
  extraFiles?: Record<string, string>
}

export function createFakeUvScript(
  dir: string,
  cfg: FakeUvConfig = {},
): {
  uvBin: string
  readCalls: () => Array<{ args: string[]; stdin: string }>
} {
  mkdirSync(dir, { recursive: true })
  const cfgPath = path.join(dir, "fake_uv_cfg.json")
  const logPath = path.join(dir, "fake_uv_calls.jsonl")
  const pyScript = path.join(dir, "fake_uv.py")
  const shWrapper = path.join(dir, "uv")
  const pyBin = existsSync(PYTHON_BIN) ? PYTHON_BIN : "python3"
  writeFileSync(cfgPath, JSON.stringify(cfg), "utf8")
  writeFileSync(
    pyScript,
    `import json, sys, time
from pathlib import Path

base = Path(__file__).resolve().parent
cfg = json.loads((base / "fake_uv_cfg.json").read_text(encoding="utf-8"))
args = sys.argv[1:]
stdin_text = "" if sys.stdin.isatty() else sys.stdin.read()
with open(base / "fake_uv_calls.jsonl", "a", encoding="utf-8") as f:
    f.write(json.dumps({"args": args, "stdin": stdin_text}) + "\\n")

if len(args) >= 2 and args[0] == "pip" and args[1] == "freeze":
    for pin in cfg.get("freezePins", ["numpy==2.5.3", "pandas==3.0.5", "killstata-econometrics-engine==0.1.0"]):
        print(pin)
    sys.exit(0)

if len(args) >= 2 and args[0] == "pip" and args[1] == "compile":
    idx = args[args.index("--index-url") + 1] if "--index-url" in args else ""
    if idx in cfg.get("failMirrors", []):
        sys.stderr.write(f"mirror {idx} unavailable\\n")
        sys.exit(1)
    pins = cfg.get("compilePins")
    if pins is None:
        pins = [line.strip() for line in stdin_text.splitlines() if line.strip()]
    for pin in pins:
        print(pin)
    sys.exit(0)

if len(args) >= 2 and args[0] == "pip" and args[1] == "install":
    delay_ms = int(cfg.get("installDelayMs", 0))
    if delay_ms > 0:
        time.sleep(delay_ms / 1000.0)
    target = Path(args[args.index("--target") + 1])
    target.mkdir(parents=True, exist_ok=True)
    for rel_path, content in cfg.get("extraFiles", {}).items():
        dst = target / rel_path
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(content, encoding="utf-8")
    for spec in args:
        if "==" in spec:
            name, ver = spec.split("==", 1)
            mod_name = name.replace("-", "_").replace(".", "_")
            mod_dir = target / mod_name
            mod_dir.mkdir(parents=True, exist_ok=True)
            (mod_dir / "__init__.py").write_text(
                f"VERSION = {ver!r}\\n"
                "def package_marker(val=1.0):\\n"
                "    return float(val) + 0.25\\n",
                encoding="utf-8",
            )
            dist_info = target / f"{mod_name}-{ver}.dist-info"
            dist_info.mkdir(parents=True, exist_ok=True)
            (dist_info / "METADATA").write_text(
                f"Metadata-Version: 2.1\\nName: {name}\\nVersion: {ver}\\n",
                encoding="utf-8",
            )
    sys.exit(0)

sys.stderr.write("unsupported fake uv args\\n")
sys.exit(2)
`,
    "utf8",
  )
  writeFileSync(
    shWrapper,
    `#!/bin/sh\nexec ${JSON.stringify(pyBin)} ${JSON.stringify(pyScript)} "$@"\n`,
    "utf8",
  )
  chmodSync(shWrapper, 0o700)
  return {
    uvBin: shWrapper,
    readCalls: (): Array<{ args: string[]; stdin: string }> =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
  }
}

export async function openWorkspaceSse(
  origin: string,
  cookie: string,
  workspaceId: string,
  signal: AbortSignal,
) {
  const events: any[] = []
  const res = await fetch(`${origin}/api/workspaces/${workspaceId}/events`, {
    headers: { cookie },
    signal,
  })
  if (res.status !== 200 || !res.body) {
    throw new Error(`Failed to open workspace SSE: status=${res.status}`)
  }
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  const pump = (async () => {
    let buf = ""
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let idx: number
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "))
          if (dataLine) {
            try {
              events.push(JSON.parse(dataLine.slice(6)))
            } catch {
              // Ignore malformed heartbeat
            }
          }
        }
      }
    } catch {
      // Stream aborted cleanly on teardown
    } finally {
      reader.releaseLock()
    }
  })()

  const waitFor = async (
    pred: (ev: any) => boolean,
    from = 0,
    timeoutMs = 90_000,
  ) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const hit = events.slice(from).find(pred)
      if (hit) return hit
      await Bun.sleep(50)
    }
    const seen = events.slice(from).map((e) => e.type)
    throw new Error(
      `Timed out waiting for SSE event after ${timeoutMs}ms. Seen: ${JSON.stringify(seen)}`,
    )
  }

  return { events, waitFor, pump }
}
