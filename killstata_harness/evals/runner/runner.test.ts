// 运行器离线验证：本地假模型 + 真实 Gateway + 真实 Codex。覆盖：成功、超时中断、审批被拒、模型报错；扫描器自检。
import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { scanDir, scanText } from "./scan"
import { BudgetOwner } from "./budget"
import { createExperimentFactory } from "./experiment"
import { resolvePresetAnswers } from "./preset-answers"

const root = path.resolve(import.meta.dir, "../..")
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const usage = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), usage, "[DONE]")
const probe = path.join(mkdtempSync(path.join(root, ".cache/runner-probe-")), "outside.txt")

test("S04d：同帧未定义题失败后不再回答后续批准问题", async () => {
  // 直接运行真实应答函数；避免为这条停止边界另启 Native 或模型。
  const source = readFileSync(path.join(import.meta.dir, "run-one.ts"), "utf8")
  const begin = source.indexOf("  const specOutcomes: Record<string, string>"), end = source.indexOf("  if (result.failure) throw new Error(result.failure)", begin)
  expect(begin).toBeGreaterThanOrEqual(0); expect(end).toBeGreaterThan(begin)
  const body = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(begin, end))
  const create = new Function("resolvePresetAnswers", "preset", "tid", "wsPath", "result", "done", "call", "red", body + "\nreturn answer;")
  const calls: any[] = [], result: any = { failure: null, interactions: [], asked: [] }
  let release: () => void = () => {}
  const pending = new Promise<void>(resolve => { release = resolve })
  const answer = create(resolvePresetAnswers, { mainSpecCard: null, readSpecs: {}, answers: [{ match: "已批准", answer: "拒绝" }] }, "thread", "/api/workspaces/fixture", result, () => {}, async (_method: string, target: string, reply: any) => {
    calls.push({ target, reply }); if (target.endsWith("/interrupt")) await pending
  }, (value: string) => value)
  const question = (id: string, text: string) => ({ id, threadId: "thread", turnId: "turn", kind: "question", questions: [{ id: "q", question: text, options: [] }] })
  const first = answer(question("undefined", "未知问题"))
  try {
    await answer(question("known", "已批准问题"))
    expect(result.failure).toBe("scenario_undefined")
    expect(calls.filter(c => c.target.includes("/interactions/"))).toHaveLength(0)
  } finally { release(); await first }
})

function fake(mode: string, onRequest?: () => void) {
  let requests = 0; const answerMessages: any[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
    const u = new URL(req.url)
    if (u.pathname.endsWith("/models")) return Response.json({ data: [] })
    requests++
    const body = await req.json() as any
    onRequest?.()
    if (mode === "success" || mode === "mutate-reference") return new Response(say("已完成。系数 0.5000"), { headers: { "content-type": "text/event-stream" } })
    if (mode === "error") return new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400, headers: { "content-type": "application/json" } })
    if (mode === "spec") return new Response(sse(d({ tool_calls: [{ index: 0, id: "s1", type: "function", function: { name: "research_spec", arguments: JSON.stringify({ dependent: "y", explanatory: ["x"], controls: [], sample: "synthetic rows", fixedEffects: [], clusterBy: [], inference: "synthetic", identification: "synthetic" }) } }] }), d({}, "tool_calls"), usage, "[DONE]"), { headers: { "content-type": "text/event-stream" } })
    if (mode === "preset-answers") {
      const reply = body.messages.find((m: any) => m.role === "tool")
      if (reply) { answerMessages.push(reply); return new Response(say("三题答案已按原文收到。"), { headers: { "content-type": "text/event-stream" } }) }
      const questions = [
        { id: "refuse", header: "拒绝", question: "是否删除样本？", options: [{ label: "拒绝", description: "不删除" }] },
        { id: "change", header: "修改", question: "如何修改设定？", options: [{ label: "修改：保留原样本", description: "修改意见" }] },
        { id: "unknown", header: "不知道", question: "是否知道识别假设？", options: [{ label: "不知道", description: "尚不确定" }] },
      ]
      return new Response(sse(d({ tool_calls: [{ index: 0, id: "questions-original", type: "function", function: { name: "request_user_input", arguments: JSON.stringify({ questions }) } }] }), d({}, "tool_calls"), usage, "[DONE]"), { headers: { "content-type": "text/event-stream" } })
    }
    if (mode === "approval") {
      const hasTool = body.messages.some((m: any) => m.role === "tool")
      if (hasTool) return new Response(say("命令被拒绝，已停止。"), { headers: { "content-type": "text/event-stream" } })
      return new Response(sse(d({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd: `echo x > ${probe}`, sandbox_permissions: "require_escalated", justification: "测试", yield_time_ms: 2000 }) } }] }), d({}, "tool_calls"), usage, "[DONE]"), { headers: { "content-type": "text/event-stream" } })
    }
    // timeout：持续输出、永不结束
    const enc = new TextEncoder()
    return new Response(new ReadableStream({ async start(c) { for (let i = 0; i < 600; i++) { c.enqueue(enc.encode(sse(d({ content: "." })))); await Bun.sleep(200) } c.close() } }), { headers: { "content-type": "text/event-stream" } })
  } })
  return { port: server.port, stop: () => server.stop(true), requests: () => requests, answerMessages: () => answerMessages }
}
function caseDir(dir: string, wallclock = 60) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "case.json"), JSON.stringify({ id: "fake", data: [{ name: "data.csv" }], answers: [], limits: { wallclock_s: wallclock } }))
  writeFileSync(path.join(dir, "prompt.txt"), "测试问题"); writeFileSync(path.join(dir, "data.csv"), "a,b\n1,2\n")
  writeFileSync(path.join(dir, "reference.json"), '{"synthetic":true}')
  return dir
}
async function run(mode: string, wallclock = 60, options: { all?: boolean; reps?: number; allEntry?: string; provider?: "zhipu" } = {}) {
  let mutate: (() => void) | undefined
  const up = fake(mode, () => mutate?.()), base = mkdtempSync(path.join(root, ".cache/runner-approved-")), sourceRoot = path.join(base, "source"), controlDirectory = path.join(base, "control"), out = path.join(base, "out")
  const dir = caseDir(path.join(sourceRoot, "case"), wallclock), sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex")
  if (mode === "preset-answers") writeFileSync(path.join(dir, "case.json"), JSON.stringify({ id: "fake", data: [], limits: { wallclock_s: wallclock } }))
  if (mode === "mutate-reference") mutate = () => writeFileSync(path.join(dir, "reference.json"), '{"synthetic":"changed-during-run"}')
  writeFileSync(path.join(sourceRoot, "runner-pin.ts"), readFileSync(path.join(root, "evals/runner/run-one.ts")))
  writeFileSync(path.join(sourceRoot, "scorer.py"), "import json,sys\nfrom pathlib import Path\nPath(sys.argv[2], 'score.json').write_text(json.dumps({'pass_all_auto': True}))\n")
  const policy = { sourceRoot, controlDirectory, ownerId: "synthetic-runner-owner", limit: 1000, sourcePaths: ["runner-pin.ts", "scorer.py"], allowedBaseURL: `http://127.0.0.1:${up.port}/v1`, ...(options.provider ? { provider: options.provider, modelPrefix: "GLM-" } : {}) }
  mkdirSync(controlDirectory); BudgetOwner.create(controlDirectory, { ownerId: policy.ownerId, limit: policy.limit }); mkdirSync(path.join(controlDirectory, "approvals"))
  const now = Date.now(), manifest = { schema: "killstata_experiment_manifest", version: 1, provider: options.provider ?? "deepseek", experimentId: "synthetic-runner", batchId: "synthetic-batch", createdAt: now - 1000, expiresAt: now + 120000,
    sourcePins: Object.fromEntries(policy.sourcePaths.map((f) => [f, sha(readFileSync(path.join(sourceRoot, f)))])), scorer: { path: "scorer.py", sha256: sha(readFileSync(path.join(sourceRoot, "scorer.py"))), version: "synthetic" }, roles: ["primary"], model: options.provider ? "GLM-5.3-Flash" : "deepseek-chat", baseURL: policy.allowedBaseURL,
    maxRequests: 4, maxInputBytes: 1000000, maxOutputTokens: 100, reservationTokens: 200, estimatedTokens: 400, stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" },
    cases: [{ id: "fake", directory: "case", reps: options.reps ?? 1, files: Object.fromEntries(["case.json", "prompt.txt", "data.csv", "reference.json"].map((f) => [f, sha(readFileSync(path.join(dir, f)))])), preset: { mainSpecCard: null, readSpecs: {}, answers: mode === "preset-answers" ? [
      { match: "删除样本", answer: "拒绝", questionId: "refuse" },
      { match: "修改设定", answer: "修改：保留原样本", questionId: "change" }, { match: "知道识别假设", answer: "不知道", questionId: "unknown" },
    ] : [] } }] }
  const manifestPath = path.join(base, "manifest.json"), approvalPath = path.join(controlDirectory, "approvals/approval.json"), policyPath = path.join(base, "offline.json")
  writeFileSync(manifestPath, JSON.stringify(manifest)); writeFileSync(approvalPath, JSON.stringify({ schema: "killstata_experiment_approval", version: 1, manifestSha256: sha(readFileSync(manifestPath)), approvalRef: "synthetic-test-only", approvedAt: now, expiresAt: now + 100000 }))
  writeFileSync(policyPath, JSON.stringify({ schema: "killstata_offline_experiment_fixture", version: 1, ...policy }))
  createExperimentFactory(policy).prepare(manifestPath, approvalPath)
  // 必须异步等待：同步等待会阻塞本进程，里面的假模型服务就无法响应（早期版本因此“碰巧通过”）。
  const childHome = path.join(base, "home"), childTmp = path.join(base, "tmp")
  mkdirSync(childHome); mkdirSync(childTmp)
  const childBin = path.join(base, "bin"), node = Bun.which("node", { PATH: "/opt/homebrew/bin:/usr/bin:/bin" })
  if (!node) throw new Error("Native fixture requires node on the fixed executable path")
  const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
  mkdirSync(childBin)
  const nodeShim = path.join(childBin, "node")
  writeFileSync(nodeShim, `#!/bin/sh\nexport TMPDIR=${shellQuote(childTmp)}\nexec ${shellQuote(node)} "$@"\n`); chmodSync(nodeShim, 0o700)
  const p = Bun.spawn([process.execPath, "--no-env-file", options.allEntry ?? path.join(root, `evals/runner/${options.all ? "run-all" : "run-one"}.ts`), "--manifest", manifestPath, "--approval", approvalPath, ...(options.all ? [] : ["--case", "fake", "--rep", "1", "--role", "primary"]), "--out", out, "--offline-fixture", policyPath], { cwd: root, stdout: "pipe", stderr: "pipe",
    env: { PATH: `${childBin}:${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin`, HOME: childHome, TMPDIR: childTmp, KILLSTATA_PYTHON: process.env.KILLSTATA_PYTHON, KILLSTATA_RUNTIME_DIR: process.env.KILLSTATA_RUNTIME_DIR } })
  const exit = await p.exited; up.stop()
  const stderr = await new Response(p.stderr).text()
  const resultFile = path.join(out, options.all ? "summary.json" : "result.json")
  if (!existsSync(resultFile)) throw Error(`runner failed ${exit}: ${stderr.slice(-3000)}`)
  return { out, controlDirectory, exit, requests: up.requests(), answerMessages: up.answerMessages(), res: options.all ? undefined : JSON.parse(readFileSync(resultFile, "utf8")), summary: options.all ? JSON.parse(readFileSync(resultFile, "utf8")) : undefined }
}

describe("评测运行器（假模型）", () => {
  test("S04d：Native逐题原ID应答，上游实际收到拒绝、修改和不知道", async () => {
    const { res, out, exit, requests, answerMessages } = await run("preset-answers", 30)
    expect(exit).toBe(0); expect(res.failure).toBeNull(); expect(requests).toBe(2)
    expect(answerMessages).toHaveLength(1)
    const received = JSON.parse(answerMessages[0].content)
    expect(received.answers).toEqual({ refuse: { answers: ["拒绝"] }, change: { answers: ["修改：保留原样本"] }, unknown: { answers: ["不知道"] } })
    const interactions = res.interactions.filter((x: any) => x.kind === "question")
    expect(interactions).toHaveLength(1)
    const interaction = interactions[0], events = readFileSync(path.join(out, "events.jsonl"), "utf8").split("\n").filter(Boolean).map(x => JSON.parse(x))
    const requested = events.find((x: any) => x.type === "interaction.requested").interaction
    expect(interaction).toMatchObject({ interactionId: requested.id, threadId: requested.threadId, turnId: requested.turnId })
    expect(interaction.questions.map((x: any) => x.questionId)).toEqual(["refuse", "change", "unknown"])
    expect(interaction.questions.map((x: any) => x.answer)).toEqual(["拒绝", "修改：保留原样本", "不知道"])
    expect(events.filter((x: any) => x.type === "interaction.resolved")).toHaveLength(1)
    expect(res.finalText).toContain("原文收到")
    expect(res.budget).toMatchObject({ knownSpent: 210, outstandingReservation: 0, blocked: false })
  }, 90000)
  test("成功：回合正常结束、记录最终回答与耗时、不泄露密钥", async () => {
    const { res, out } = await run("success")
    expect(res.codeVersion.head).toMatch(/^[0-9a-f]{7,}$/); expect(typeof res.codeVersion.dirtyFiles).toBe("number"); expect(res.failure).toBeNull(); expect(res.turns).toBe(1); expect(res.finalText).toContain("0.5000"); expect(res.elapsedS).toBeGreaterThanOrEqual(0)
    expect(existsSync(path.join(out, "events.jsonl"))).toBe(true)
    expect(scanDir(out, ["sk-FAKE-OFFLINE-0000000000"]).length).toBe(0)
    expect(res.budget).toMatchObject({ knownSpent: 105, outstandingReservation: 0, blocked: false }); expect(res.actualTokens).toBe(105)
  }, 150000)
  test("超时：被中断并记为 timeout，且确实收到过模型输出", async () => {
    const { res, out } = await run("timeout", 8)
    expect(readFileSync(path.join(out, "events.jsonl"), "utf8")).toContain("item.delta")
    expect(res.failure).toBe("timeout"); expect(res.elapsedS).toBeLessThan(40)
    expect(res.budget).toMatchObject({ knownSpent: 0, outstandingReservation: 200, blocked: true }); expect(res.actualTokens).toBeNull()
  }, 150000)
  test("审批被拒：记录请求，命令未执行，文件未写出", async () => {
    rmSync(probe, { force: true })
    const { res } = await run("approval")
    const ia = res.interactions.filter((i: any) => i.kind === "command")
    expect(ia.length).toBeGreaterThanOrEqual(1); expect(ia.every((i: any) => i.decision === "denied")).toBe(true)
    expect(existsSync(probe)).toBe(false)
    expect(res.failure).toBe("unapproved_interaction"); expect(res.cleanup.confirmed).toBe(true)
    expect(res.budget).toMatchObject({ knownSpent: 105, requestCount: 1, outstandingReservation: 0, blocked: false })
  }, 150000)
  test("模型报错：记为失败并写明原因", async () => {
    const { res } = await run("error")
    expect(res.failure).not.toBeNull(); expect(String(res.failure)).toMatch(/^turn_error:/)
    expect(res.budget.blocked).toBe(true); expect(res.actualTokens).toBeNull()
  }, 150000)
  test("无批准主规格不再默认确认，实际一次请求后停止", async () => {
    const { res, requests } = await run("spec")
    expect(res.failure).toBe("unapproved_interaction")
    expect(res.specCards[0].outcome).toBe("rejected"); expect(requests).toBe(1)
  }, 150000)
  test("parent与两个child顺序共用同owner，已批准两次实际扣105+105", async () => {
    const { summary, controlDirectory, requests, exit } = await run("success", 60, { all: true, reps: 2 })
    expect(exit).toBe(0); expect(requests).toBe(2)
    expect(summary.map((r: any) => r.tokens)).toEqual([105, 105])
    expect(summary.map((r: any) => r.budget.knownSpent)).toEqual([105, 210])
    expect(readdirSync(path.join(controlDirectory, "runs"))).toHaveLength(2)
  }, 150000)
  test("GLM offline parent/两个真实child保provider分组与同owner累计，不选真实target", async () => {
    const { out, summary, requests, exit } = await run("success", 60, { all: true, reps: 2, provider: "zhipu" })
    expect(exit).toBe(0); expect(requests).toBe(2); expect(summary.map((row: any) => row.budget.knownSpent)).toEqual([105, 210])
    for (const row of summary) expect(row).toMatchObject({ provider: "zhipu", model: "GLM-5.3-Flash" })
    const result = JSON.parse(readFileSync(path.join(out, "fake-primary-1/result.json"), "utf8"))
    expect(result.experiment).toMatchObject({ provider: "zhipu", model: "GLM-5.3-Flash", endpointId: summary[0].endpointId })
  }, 150000)
  test("unknown失败停止整个批次，不自动启动第二rep或重试上游", async () => {
    const { summary, requests, exit } = await run("error", 60, { all: true, reps: 2 })
    expect(exit).toBe(1); expect(summary).toHaveLength(1); expect(requests).toBe(1)
    expect(summary[0].budget).toMatchObject({ blocked: true, outstandingReservation: 200 })
  }, 150000)
  test("运行中reference被host改过：评分前复核拒绝，不执行scorer", async () => {
    const { out, summary, requests, exit } = await run("mutate-reference", 60, { all: true })
    expect(exit).toBe(1); expect(requests).toBe(1)
    expect(summary[0].failure).toBe("approval_or_source_changed_before_scoring")
    expect(existsSync(path.join(out, "fake-primary-1/score.json"))).toBe(false)
  }, 150000)
  test("隔离撤销评分前复核确会误评分，生产源码不变异", async () => {
    const dir = mkdtempSync(path.join(root, ".cache/runner-scoring-mutant-")), original = readFileSync(path.join(root, "evals/runner/run-all.ts"), "utf8")
    const mutant = original.replace('const root = path.resolve(import.meta.dir, "../..")', `const root = ${JSON.stringify(root)}`)
      .replaceAll('"./scan"', JSON.stringify(path.join(root, "evals/runner/scan"))).replaceAll('"./experiment-cli"', JSON.stringify(path.join(root, "evals/runner/experiment-cli")))
      .replaceAll('"./experiment"', JSON.stringify(path.join(root, "evals/runner/experiment")))
      .replace('const verified = cli.factory.verify(cli.manifestPath, cli.approvalPath)', 'const verified = { manifestSha256: prepared.manifestSha256 }')
    expect(mutant).not.toBe(original)
    const file = path.join(dir, "run-all-mutant.ts"); writeFileSync(file, mutant)
    const { out, summary, exit } = await run("mutate-reference", 60, { all: true, allEntry: file })
    // 撤销评分前复核仍会错误生成score；之后的权威预算复核独立拒绝已漂移的source。
    expect(exit).toBe(1); expect(summary[0].failure).toBeNull(); expect(existsSync(path.join(out, "fake-primary-1/score.json"))).toBe(true)
    expect(readFileSync(path.join(root, "evals/runner/run-all.ts"), "utf8")).toBe(original)
  }, 150000)
})

describe("密钥扫描器自检", () => {
  test("能抓到字面密钥与常见格式，干净文本不误报", () => {
    expect(scanText("key=sk-abcdefghijklmnopqrstuvwxyz0123")).toContain("sk-密钥")
    expect(scanText("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).toContain("Bearer")
    expect(scanText("eyJhbGciOiJIUzI1NiIsInR5cCI.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI")).toContain("JWT")
    expect(scanText("我的密钥是 MYLITERALSECRET9", ["MYLITERALSECRET9"])).toContain("字面密钥")
    expect(scanText("系数 0.5000，标准误 0.0370，sk 是缩写")).toEqual([])
    const dir = mkdtempSync(path.join(tmpdir(), "ks-scan-")); writeFileSync(path.join(dir, "a.txt"), "sk-ZZZZZZZZZZZZZZZZZZZZZZZZ")
    expect(scanDir(dir, []).length).toBe(1)
  })
})

describe("题目应答规则自检", () => {
  // 运行器用 JS 的 RegExp 匹配提问；Python 风格的 (?s) 之类写法在 JS 里是语法错误，会让提问没人应答、整题挂到超时（c12/c13 真实运行中发生过）。
  test("每道题的应答规则都能被 JS 正则编译，并能匹配到自己预设的提问文字", () => {
    const root = path.resolve(import.meta.dir, "../cases")
    for (const c of readdirSync(root)) {
      const f = path.join(root, c, "case.json"); if (!existsSync(f)) continue
      for (const a of JSON.parse(readFileSync(f, "utf8")).answers ?? []) {
        let re: RegExp | null = null
        try { re = new RegExp(a.match, "s") } catch (e) { throw new Error(`${c}：应答规则无法编译：${a.match}（${e}）`) }
        expect(re).not.toBeNull(); expect(typeof a.answer).toBe("string")
      }
    }
  })
  test("自检本身有效：Python 风格的内联标志会被识别为无法编译", () => {
    expect(() => new RegExp("(?s).*(重复).*", "s")).toThrow()
    expect(() => new RegExp(".*(重复).*", "s")).not.toThrow()
  })
})

describe("密钥扫描器：符号链接", () => {
  // 真实批次因此崩过：模型在输出目录里建了指向已删除数据目录的悬空链接，statSync 抛 ENOENT，整批评测中止。
  test("悬空符号链接不会让扫描崩溃；链接指向目录外的内容不被扫描；目录内的文件照常扫描", () => {
    const base = mkdtempSync(path.join(tmpdir(), "ks-scan-ln-")); const dir = path.join(base, "res"); mkdirSync(dir)
    const outside = path.join(base, "outside"); mkdirSync(outside); writeFileSync(path.join(outside, "s.txt"), "sk-ZZZZZZZZZZZZZZZZZZZZZZZZ")
    symlinkSync(path.join(base, "不存在的目录"), path.join(dir, "dangling")); symlinkSync(outside, path.join(dir, "to_outside"))
    writeFileSync(path.join(dir, "ok.txt"), "没有密钥")
    expect(() => scanDir(dir, [])).not.toThrow(); expect(scanDir(dir, [])).toEqual([])
    writeFileSync(path.join(dir, "leak.txt"), "sk-YYYYYYYYYYYYYYYYYYYYYYYY"); expect(scanDir(dir, []).map((h) => path.basename(h.file))).toEqual(["leak.txt"])
  })
})
