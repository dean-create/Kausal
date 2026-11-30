// 执行真实run-one脚本；只替换外部I/O，不启动Gateway、Native、Provider或owner。
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { resolvePresetAnswers } from "./preset-answers"

const runner = path.join(import.meta.dir, "run-one.ts")
async function exercise(kind: string, foreign = false, approvedQuestion = false, options: { oldReservation?: boolean; pending?: boolean; blocked?: boolean; closeReject?: boolean } = {}) {
  const source = readFileSync(runner, "utf8").replace(/^import .*\n/gm, "").replaceAll("import.meta.dir", JSON.stringify(import.meta.dir))
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source), writes = new Map<string, string>(), calls: string[] = []
  let stream!: ReadableStreamDefaultController<Uint8Array>, resumed = 0, closed = 0, ran = false
  const emit = (event: unknown) => stream.enqueue(new TextEncoder().encode("data:" + JSON.stringify(event) + "\n\n"))
  const snapshot = () => ({ knownSpent: ran && !options.pending && !options.blocked ? 12 : 0,
    requests: [...(options.oldReservation ? [{ experimentId: "old-run", role: "baseline", status: "unknown", settlement: { usage: null } }] : []),
      ...(ran ? [{ experimentId: "synthetic-run:" + "f".repeat(16), role: "baseline", status: options.pending ? "pending" : options.blocked ? "unknown" : "completed", settlement: options.pending || options.blocked ? undefined : { usage: { input: 10, output: 2, total: 12 } } }] : [])],
    blocked: !!options.blocked, outstandingReservation: (options.oldReservation ? 100 : 0) + (ran && (options.pending || options.blocked) ? 50 : 0) })
  const gateway = { server: { port: 1 }, launchUrl: "http://127.0.0.1:1/launch", workers: new Map([["w", { async closeProbeAndWait() { closed++; calls.push("worker.close"); if (options.closeReject) throw Error("synthetic cleanup failure") } }]]), dropEventStreams() { calls.push("streams.close") }, stop() { calls.push("stop") } }
  const approved = { providerId: "zhipu", upstream: { model: "synthetic", baseURL: "http://127.0.0.1:1/v1" },
    runSpec: { manifestSha256: "a".repeat(64), experimentId: "synthetic-run", role: "baseline", caseId: "synthetic", rep: 1, caseSpec: { id: "synthetic", data: [], limits: { wallclock_s: 900 } }, prompt: "synthetic",
      files: {}, preset: { mainSpecCard: null, answers: approvedQuestion ? [{ match: "^Which unit\\?", answer: "entity" }] : [], readSpecs: {} } }, snapshot,
    async start() { return gateway }, close() {} }
  const fetch = async (url: string, options: any = {}) => {
    const route = new URL(url).pathname, method = options.method ?? "GET"; calls.push(method + " " + route)
    const response = (value: unknown) => Response.json(value)
    if (route === "/launch") return new Response("", { status: 302, headers: { "set-cookie": "test=synthetic" } })
    if (route.endsWith("/events")) return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; options.signal.addEventListener("abort", () => controller.close(), { once: true }) } }))
    if (route === "/api/workspaces") return response({ id: "w" })
    if (route.endsWith("/threads") && method === "POST") return response({ id: "thread" })
    if (route.endsWith("/turns") && method === "POST") {
      ran = true
      emit({ seq: 1, type: "turn.started", threadId: "thread", turnId: "turn" })
      emit({ seq: 2, type: "interaction.requested", interaction: { id: "interaction", threadId: foreign ? "foreign" : "thread", turnId: "turn", kind,
        questions: kind === "question" ? [{ id: "unit", question: "Which unit?", options: [{ label: "entity" }] }] : undefined } })
      if (foreign) emit({ type: "turn.completed", threadId: "thread", turnId: "turn", status: "completed" })
      return response({ turnId: "turn" })
    }
    if (route.includes("/interactions/")) { resumed++; emit({ type: "turn.completed", threadId: "thread", turnId: "turn", status: "completed" }); return response({ ok: true }) }
    if (route.endsWith("/interrupt")) { emit({ type: "turn.completed", threadId: "thread", turnId: "turn", status: "interrupted" }); return response({ ok: true }) }
    if (route.endsWith("/threads/thread")) return response({ turns: [] })
    if (route.endsWith("/state")) return response({ deliveries: [] })
    throw Error("unexpected synthetic boundary " + route)
  }
  const sandbox = vm.createContext({ path, Buffer, TextEncoder, TextDecoder, Response, AbortController, console: { log() {} },
    createExperimentOutputDirectory: () => "/synthetic/results", parseExperimentCLI: () => ({ factory: { openRun: () => approved }, selection: { caseId: "synthetic", role: "baseline", rep: 1 }, target: "deepseek", readKey() { throw Error("KEY_FORBIDDEN") } }),
    process: { env: {}, argv: [], exit() {} }, Bun: { sleep: async () => {}, spawnSync: () => ({ stdout: new Uint8Array() }) }, fetch,
    setTimeout: (callback: () => void) => setTimeout(callback, 100), cpSync() { throw Error("COPY_FORBIDDEN") }, existsSync: () => false, mkdtempSync: () => "/synthetic/data", realpathSync: (value: string) => value,
    tmpdir: () => "/synthetic", readdirSync: () => [], statSync() { throw Error("STAT_FORBIDDEN") }, writeFileSync: (file: string, value: string) => writes.set(file, value),
    endpointId: () => "synthetic", experimentRunId: () => "f".repeat(64), scanDir: () => [], resolvePresetAnswers, captureRunScoreV2: () => ({}), workspacePaths: () => ({ root: "/synthetic/workspace" }) })
  await new vm.Script("(async()=>{" + js + "})()", { filename: runner }).runInContext(sandbox)
  return { result: JSON.parse(writes.get("/synthetic/results/result.json")!), resumed, closed, calls }
}

test("unapproved permissions stop the actual runner before a denial can resume the model", async () => {
  const observed = []
  for (const kind of ["command", "file_change", "network", "permissions"]) observed.push(await exercise(kind))
  for (const row of observed) {
    expect(row.result.failure).toBe("unapproved_interaction")
    expect(row.resumed).toBe(0)
    expect(row.calls.filter(call => call.endsWith("/interrupt"))).toHaveLength(1)
  }
})
test("unknown questions stop, approved exact answers work and foreign interactions are untouched", async () => {
  const unknown = await exercise("question"), allowed = await exercise("question", false, true), foreign = await exercise("permissions", true)
  expect(unknown.result.failure).toBe("scenario_undefined"); expect(unknown.resumed).toBe(0)
  expect(allowed.result.failure).toBeNull(); expect(allowed.resumed).toBe(1)
  expect(foreign.result.failure).toBeNull(); expect(foreign.resumed).toBe(0)
  expect(foreign.calls.filter(call => call.endsWith("/interrupt"))).toHaveLength(0)
})
test("old acknowledged reservations stay global while this run records its known consumption", async () => {
  const row = await exercise("question", false, true, { oldReservation: true })
  expect(row.result.actualTokens).toBe(12); expect(row.result.knownTokenSubtotal).toBe(12)
  expect(row.result.budget.outstandingReservation).toBe(100)
  expect(row.result.budget.requests[0]).toMatchObject({ experimentId: "old-run", status: "unknown", settlement: { usage: null } })
  const pending = await exercise("question", false, true, { oldReservation: true, pending: true })
  const unknown = await exercise("question", false, true, { oldReservation: true, blocked: true })
  expect(pending.result.actualTokens).toBeNull(); expect(unknown.result.actualTokens).toBeNull()
})
test("runner waits for owned workers and closes streams before reporting cleanup", async () => {
  const row = await exercise("question", false, true)
  expect(row.closed).toBe(1); expect(row.calls.indexOf("worker.close")).toBeLessThan(row.calls.indexOf("stop"))
  expect(row.result.cleanup.confirmed).toBe(true)
  const failed = await exercise("question", false, true, { closeReject: true })
  expect(failed.result.failure).toBe("cleanup_unconfirmed"); expect(failed.result.cleanup.confirmed).toBe(false)
})
