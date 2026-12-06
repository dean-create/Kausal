import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { unzipSync } from "fflate"
import type { DataQualityGateSummary, Delivery } from "../../../packages/contract/src"
import { paths } from "../src/config"
import { captureThreadInstructions, MANAGED_THREAD_INSTRUCTIONS, prepareCodexHome, renderConfig, reproEnv } from "../src/codex-home"
import { createDelivery, deliveryById, snapshotFile } from "../src/delivery"
import { prepareDataChangePreview } from "../src/data-changes"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { CONFIRM_LABEL, confirmMainSpec, parseMainSpec } from "../src/ledger"
import { runManagedExecution } from "../src/managed-run"
import { buildPortableBundle, buildScriptPortableBundle, PortableReproductionError } from "../src/portable-repro"
import type { Exec } from "../src/repro"
import { ResearchStateService } from "../src/research-state"
import { bindThreadProfile } from "../src/thread-profiles"
import { formatPreviewFailureError, WorkspaceWorker } from "../src/worker"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../src/workspaces"

const oldData = process.env.KILLSTATA_DATA_DIR
const tempDirs: string[] = []
const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }
const hash = (raw: Buffer | Uint8Array | string) => createHash("sha256").update(raw).digest("hex")

afterEach(() => {
  if (oldData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = oldData
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

function makeWorkspace(): { id: string; w: WorkspacePaths; root: string } {
  const cache = path.resolve(import.meta.dir, "../../../.cache")
  mkdirSync(cache, { recursive: true })
  const dataRoot = mkdtempSync(path.join(cache, "script-delivery-oracle-"))
  tempDirs.push(dataRoot)
  process.env.KILLSTATA_DATA_DIR = dataRoot
  const ws = createWorkspace("双轨交付与自动Oracle测试")
  return { id: ws.id, w: workspacePaths(ws.id), root: dataRoot }
}

const realPythonExec: Exec = async (command, cwd, timeoutMs, env = {}) => {
  const proc = spawnSync(command[0]!, command.slice(1), {
    cwd,
    env: { ...process.env, ...reproEnv(), ...env },
    encoding: "utf8",
    timeout: timeoutMs,
  })
  return {
    exitCode: proc.status,
    stdout: proc.stdout ?? "",
    stderr: proc.stderr ?? "",
    timedOut: proc.error?.message?.includes("ETIMEDOUT") ?? false,
  }
}

const OLS_SPEC = {
  dependent: "y",
  explanatory: ["x"],
  controls: [],
  sample: "合成 30 行 OLS 样本",
  fixedEffects: [],
  clusterBy: [],
  inference: "常规标准误（OLS）",
  identification: "仅作关联复算测试",
}

function seedOlsScriptWorkspace(w: WorkspacePaths, threadId: string, options: { bindInstructions?: boolean } = {}) {
  const rows = ["id,x,y"]
  for (let i = 1; i <= 30; i++) {
    const x = (i - 15.5) / 5
    const y = 1.2 + 2.5 * x + ((i % 5) - 2) * 0.1
    rows.push(`${i},${x.toFixed(6)},${y.toFixed(6)}`)
  }
  const csv = rows.join("\n") + "\n"
  writeFileSync(path.join(w.inputs, "ols.csv"), csv)
  mkdirSync(path.join(w.inputs, ".ks-meta"), { recursive: true })
  writeFileSync(path.join(w.inputs, ".ks-meta", "ols.csv.read.json"), JSON.stringify({ sha256: hash(csv), confirmedBy: "user" }))

  const helperPy = `def load_data():
    import pandas as pd
    return pd.read_csv("../inputs/ols.csv")
`
  const analysisPy = `import statsmodels.api as sm
from helper import load_data
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.ledger import SampleFlow

df = load_data()
flow = SampleFlow(df, "ols.csv")
d2 = flow.keep(df, df["y"].notna() & df["x"].notna(), "保留非缺失观测")
X = sm.add_constant(d2[["x"]])
m = sm.OLS(d2["y"], X).fit()
save_result(m, "main_result.json", data=d2, label="主规格OLS")
flow.save("sample_flow.json")
`
  writeFileSync(path.join(w.outputs, "helper.py"), helperPy)
  writeFileSync(path.join(w.outputs, "analysis.py"), analysisPy)
  const run = spawnSync(paths.python, ["analysis.py"], {
    cwd: w.outputs,
    env: { ...process.env, ...reproEnv() },
    encoding: "utf8",
    timeout: 30_000,
  })
  expect(run.status).toBe(0)
  expect(existsSync(path.join(w.outputs, "main_result.json"))).toBe(true)
  expect(existsSync(path.join(w.outputs, "sample_flow.json"))).toBe(true)

  if (options.bindInstructions !== false) {
    bindThreadInstructions(w, threadId, captureThreadInstructions(w, { profile: "free" }))
  }
  confirmMainSpec(w, threadId, "turn-spec", parseMainSpec(OLS_SPEC))
}

function attachFakeRpc(worker: WorkspaceWorker) {
  const replies: { id: unknown; body: any }[] = []
  const rpc = {
    async request(method: string, params: any) {
      if (method === "thread/start" || method === "thread/fork") return { thread: { id: randomUUID() } }
      if (method === "turn/start") return { turn: { id: randomUUID() } }
      if (method === "thread/read") return { thread: { id: params.threadId, turns: [] } }
      return {}
    },
    respond(id: unknown, body: any) {
      replies.push({ id, body })
    },
  }
  ;(worker as any).rpc = rpc
  return { rpc, replies }
}

test("标准模式强重放交付：门禁正反例（缺 entrypoint / 缺 flow / 重跑不一致 / 藏匿 support / 受管线程阻断）全覆盖", async () => {
  const { w } = makeWorkspace()
  const threadId = randomUUID()
  seedOlsScriptWorkspace(w, threadId)

  const baseArgs = {
    title: "标准模式OLS主回归",
    summary: "含完整入口脚本与样本流转",
    files: ["main_result.json", "sample_flow.json"],
    mainResult: "main_result.json",
    entrypoint: "analysis.py",
    support: ["helper.py"],
    method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
  }

  // 1) 不带 entrypoint 的裸估计 JSON 仍走 resolveManaged 并报 "受管来源存在未知或错配"
  const { entrypoint: _dropEntry, ...noEntryArgs } = baseArgs
  await expect(createDelivery(w, threadId, noEntryArgs, realPythonExec)).rejects.toThrow("受管来源存在未知或错配")
  expect(readdirSync(w.deliveries)).toEqual([])

  // 2) 未提供 exec 时拒绝发布并清理临时目录
  await expect(createDelivery(w, threadId, baseArgs)).rejects.toThrow("无法执行复现")
  expect(readdirSync(w.deliveries)).toEqual([])

  // 3) 缺少 sample_flow.json 时拒绝发布并清理
  await expect(createDelivery(w, threadId, { ...baseArgs, files: ["main_result.json"] }, realPythonExec)).rejects.toThrow("样本流转表")
  expect(readdirSync(w.deliveries)).toEqual([])

  // 4) 试图把 main_result.json 放进 support 逃避重跑对比 -> 拒绝发布并清理
  await expect(
    createDelivery(w, threadId, { ...baseArgs, support: ["helper.py", "main_result.json"] }, realPythonExec),
  ).rejects.toThrow("support 只能包含输出目录内的 .py 脚本")
  expect(readdirSync(w.deliveries)).toEqual([])

  // 4b) P0 回归：entrypoint 用符号链接指向 outputs 里的手写文件企图绕过重放 -> 必须判 mismatch 拒绝发布
  writeFileSync(
    path.join(w.outputs, "symlink_spoof.py"),
    'import os\nos.symlink("../../../outputs/main_result.json", "main_result.json")\nos.symlink("../../../outputs/sample_flow.json", "sample_flow.json")\n',
  )
  await expect(
    createDelivery(w, threadId, { ...baseArgs, entrypoint: "symlink_spoof.py", support: [] }, realPythonExec),
  ).rejects.toThrow("未通过干净目录重跑复现校验")
  expect(readdirSync(w.deliveries)).toEqual([])

  // 5) 篡改主结果文件导致干净目录重跑字节不一致 -> 拒绝发布并清理
  const origMain = readFileSync(path.join(w.outputs, "main_result.json"), "utf8")
  const tampered = JSON.parse(origMain)
  tampered.label = "篡改后标签"
  writeFileSync(path.join(w.outputs, "main_result.json"), JSON.stringify(tampered))
  await expect(createDelivery(w, threadId, baseArgs, realPythonExec)).rejects.toThrow("未通过干净目录重跑复现校验")
  expect(readdirSync(w.deliveries)).toEqual([])
  writeFileSync(path.join(w.outputs, "main_result.json"), origMain)

  // 6) 受管线程即使提供 entrypoint 也不能走标准模式脚本通道，仍走 resolveManaged 拒收
  const managedTid = randomUUID()
  bindThreadProfile(w, managedTid, "managed")
  confirmMainSpec(w, managedTid, "t-m", parseMainSpec(OLS_SPEC))
  await expect(createDelivery(w, managedTid, baseArgs, realPythonExec)).rejects.toThrow("受管来源存在未知或错配")
  expect(readdirSync(w.deliveries)).toEqual([])

  // 7) 合法标准模式重放交付成功发布，provenance === "script_reproduced"
  const delivery = await createDelivery(w, threadId, baseArgs, realPythonExec)
  expect(delivery.provenance).toBe("script_reproduced")
  expect(delivery.entrypoint).toBe("analysis.py")
  expect(delivery.reproduction.status).toBe("reproduced")
  expect(delivery.ledger?.estimation).toBe(true)
  expect(delivery.ledger?.mainResult).toBe("main_result.json")
  expect(delivery.reproduction.files.find(f => f.path === "main_result.json")?.result).toBe("match")
  expect(delivery.reproduction.files.find(f => f.path === "sample_flow.json")?.result).toBe("match")
  expect(deliveryById(w, delivery.id)?.provenance).toBe("script_reproduced")
}, 60_000)

test("标准模式脚本复现包 buildScriptPortableBundle 与 buildPortableBundle：确定性 ZIP、结构校验与篡改拒收", async () => {
  const { w } = makeWorkspace()
  const threadId = randomUUID()
  seedOlsScriptWorkspace(w, threadId)

  const delivery = await createDelivery(
    w,
    threadId,
    {
      title: "可复现包OLS",
      summary: "测试 script portable bundle",
      files: ["main_result.json", "sample_flow.json"],
      mainResult: "main_result.json",
      entrypoint: "analysis.py",
      support: ["helper.py"],
      method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
    },
    realPythonExec,
  )

  const first = buildPortableBundle(w, delivery.id)
  const second = buildScriptPortableBundle(w, delivery.id)
  expect(first.raw).toEqual(second.raw)
  expect(first.sha256).toBe(hash(first.raw))
  expect(first.bytes).toBe(first.raw.length)

  const entries = Object.fromEntries(Object.entries(unzipSync(first.raw)).map(([k, v]) => [k, Buffer.from(v)]))
  const manifest = JSON.parse(entries["manifest.json"]!.toString("utf8"))
  expect(manifest).toMatchObject({
    schema: "killstata_portable_reproduction",
    version: 3,
    mode: "script",
    workspaceId: path.basename(w.root),
    deliveryId: delivery.id,
    threadId,
    entrypoint: "analysis.py",
    support: ["helper.py"],
  })
  expect(entries["__main__.py"]).toBeDefined()
  expect(entries["reproduce.py"]).toBeDefined()
  expect(entries["README.md"]!.toString("utf8")).toContain("uv venv && uv pip install -r source/code/requirements.lock")
  expect(entries["source/inputs/ols.csv"]).toEqual(readFileSync(path.join(w.inputs, "ols.csv")))
  expect(entries["source/inputs/.ks-meta/ols.csv.read.json"]).toEqual(readFileSync(path.join(w.inputs, ".ks-meta/ols.csv.read.json")))
  expect(entries["source/code/requirements.lock"]).toBeDefined()
  expect(entries["source/outputs-code/analysis.py"]).toEqual(readFileSync(snapshotFile(w, delivery, "analysis.py")))
  expect(entries["source/outputs-code/helper.py"]).toEqual(readFileSync(snapshotFile(w, delivery, "helper.py")))
  expect(entries["expected/main_result.json"]).toEqual(readFileSync(snapshotFile(w, delivery, "main_result.json")))
  expect(entries["expected/sample_flow.json"]).toEqual(readFileSync(snapshotFile(w, delivery, "sample_flow.json")))
  expect(manifest.expected.map((e: any) => e.path)).toEqual(["main_result.json", "sample_flow.json"])
  for (const f of manifest.files) {
    expect(entries[f.path]!.length).toBe(f.bytes)
    expect(hash(entries[f.path]!)).toBe(f.sha256)
  }

  // assertCurrent 正常通过；输入文件篡改后拒绝
  expect(() => first.assertCurrent()).not.toThrow()
  const origInput = readFileSync(path.join(w.inputs, "ols.csv"))
  writeFileSync(path.join(w.inputs, "ols.csv"), "id,x,y\n1,0,0\n")
  expect(() => first.assertCurrent()).toThrow(PortableReproductionError)
  expect(() => buildPortableBundle(w, delivery.id)).toThrow(PortableReproductionError)
  writeFileSync(path.join(w.inputs, "ols.csv"), origInput)

  // 取消信号拒绝
  expect(() => buildScriptPortableBundle(w, delivery.id, () => false)).toThrow(PortableReproductionError)

  // 符号链接输入拒绝
  const inputPath = path.join(w.inputs, "ols.csv")
  renameSync(inputPath, inputPath + ".real")
  symlinkSync(inputPath + ".real", inputPath)
  expect(() => buildScriptPortableBundle(w, delivery.id)).toThrow(PortableReproductionError)
  rmSync(inputPath)
  renameSync(inputPath + ".real", inputPath)

  // 非复现普通描述交付被 buildPortableBundle 拒绝（portable_unavailable）
  writeFileSync(path.join(w.outputs, "note.txt"), "hello")
  const plain = await createDelivery(w, threadId, { title: "说明", summary: "纯文本", files: ["note.txt"] })
  expect(() => buildPortableBundle(w, plain.id)).toThrow(PortableReproductionError)
}, 60_000)

test("WorkspaceWorker 自动跨库 Oracle 复算：标准模式 script_reproduced 真实复算升级 verified 并原子同步清单，fake exec 静默保持 unverified", async () => {
  const { id, w } = makeWorkspace()
  const worker = new WorkspaceWorker(id, adapter)
  const { replies } = attachFakeRpc(worker)
  const events: any[] = []
  worker.subscribe(e => events.push(e))

  const threadId = await worker.createThread()
  const turnId = await worker.startTurn(threadId, "跑 OLS 并交付")
  seedOlsScriptWorkspace(w, threadId, { bindInstructions: false })

  // 注入真实本地 Python exec
  ;(worker as any).exec = async (command: string[], cwd: string, timeoutMs: number, env: Record<string, string> = {}) =>
    realPythonExec(command, cwd, timeoutMs, env)

  await (worker as any).onDynamicTool({
    id: "deliver-script-oracle",
    method: "item/tool/call",
    params: {
      tool: "research_deliver",
      threadId,
      turnId,
      arguments: {
        title: "自动Oracle复算OLS",
        summary: "主回归结果",
        files: ["main_result.json", "sample_flow.json"],
        mainResult: "main_result.json",
        entrypoint: "analysis.py",
        support: ["helper.py"],
        method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
      },
    },
  })

  const reply = replies.at(-1)!.body
  if (!reply.success) throw new Error(String(reply.contentItems?.[0]?.text ?? JSON.stringify(reply)))
  expect(reply.success).toBe(true)
  const payload = JSON.parse(reply.contentItems[0].text)
  expect(payload.provenance).toBe("script_reproduced")
  expect(payload.verification).toBe("verified")
  expect(payload.verificationSummary).toMatchObject({
    oracleId: "builtin-free-ols-v1",
    status: "matched",
    note: "纯 NumPy/SciPy 独立复算一致",
  })
  expect(payload.reproductionBundleReady).toBe(true)
  expect(JSON.stringify(payload)).not.toContain("/api/workspaces/")
  expect(payload.mainResultSummary).toBeDefined()
  expect(payload.mainResultSummary.dependent).toBe("y")
  expect(payload.mainResultSummary.nobs).toBe(30)
  expect(Array.isArray(payload.mainResultSummary.coefficients)).toBe(true)
  expect(payload.mainResultSummary.coefficients.some((c: any) => c.term === "x")).toBe(true)

  // 验证 manifest.json 与 <id>.json 原子同步落盘且 SSE 事件一致
  const savedIndex = JSON.parse(readFileSync(path.join(w.deliveries, `${payload.deliveryId}.json`), "utf8")) as Delivery
  const savedManifest = JSON.parse(readFileSync(path.join(w.deliveries, payload.deliveryId, "manifest.json"), "utf8")) as Delivery
  expect(savedIndex.verification).toBe("verified")
  expect(savedManifest).toEqual(savedIndex)
  const createdEvent = events.find(e => e.type === "delivery.created")?.delivery as Delivery
  expect(createdEvent.verification).toBe("verified")
  expect(createdEvent.verificationSummary?.oracleId).toBe("builtin-free-ols-v1")

  // Fake exec（脚本重跑成功，但 Oracle 子进程返回非法协议）-> 静默保持 unverified，不破坏已发布交付
  ;(worker as any).exec = async (command: string[], cwd: string, timeoutMs: number, env: Record<string, string> = {}) => {
    if (command.some(c => c.includes("verification_cli.py"))) {
      return { exitCode: 0, stdout: "not-a-valid-oracle-protocol\n", stderr: "", timedOut: false }
    }
    return realPythonExec(command, cwd, timeoutMs, env)
  }

  await (worker as any).onDynamicTool({
    id: "deliver-script-fake-oracle",
    method: "item/tool/call",
    params: {
      tool: "research_deliver",
      threadId,
      turnId,
      arguments: {
        title: "FakeOracle降级测试",
        summary: "主回归结果",
        files: ["main_result.json", "sample_flow.json"],
        mainResult: "main_result.json",
        entrypoint: "analysis.py",
        support: ["helper.py"],
        method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
      },
    },
  })

  const fallbackReply = replies.at(-1)!.body
  expect(fallbackReply.success).toBe(true)
  const fallbackPayload = JSON.parse(fallbackReply.contentItems[0].text)
  expect(fallbackPayload.verification).toBe("unverified")
  expect(fallbackPayload.verificationSummary).toBeUndefined()
  expect(fallbackPayload.provenance).toBe("script_reproduced")
  expect(deliveryById(w, fallbackPayload.deliveryId)?.verification).toBe("unverified")
}, 90_000)

test("WorkspaceWorker 受管 feols 交付自动触发 VerificationService.create 升级 verified", async () => {
  const { id, w } = makeWorkspace()
  const worker = new WorkspaceWorker(id, adapter)
  const { rpc, replies } = attachFakeRpc(worker)
  const threadId = await worker.createThread({ profile: "managed" })
  const turnId = await worker.startTurn(threadId, "受管 FEOLS 自动 Oracle")

  const rows = ["id,firm,x,y"]
  for (let i = 0; i < 48; i++) {
    const firm = Math.floor(i / 6)
    const x = (i % 6) - 2.5 + firm * 0.25 + Math.cos(i * 0.7) * 0.3
    const noise = Math.sin(i * 1.7 + firm * 3.1) * 0.4 + Math.cos(i * 2.3) * 0.2
    const y = 3.0 * x + firm * 1.5 + noise
    rows.push(`${i},${firm},${x.toFixed(6)},${y.toFixed(6)}`)
  }
  writeFileSync(path.join(w.inputs, "panel.csv"), rows.join("\n") + "\n")
  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: [],
    sample: "合成无权重面板 36 行",
    fixedEffects: ["firm"],
    clusterBy: ["firm"],
    inference: "按 firm 聚类稳健标准误",
    identification: "仅作自动复算测试",
    execution: { reads: [{ name: "df", inputName: "panel.csv" }], steps: [], data: "df", model: { vcov: "CRV1" } },
  })
  const scope = { threadId, turnId, mode: "default" as const, modeDeveloperInstructionsSHA256: hash("managed-auto-oracle"), isCurrent: () => true }
  const managedExec = async (command: string[], cwd: string, env: Record<string, string>, timeoutMs: number) =>
    realPythonExec(command, cwd, timeoutMs, env)
  const preview = await prepareDataChangePreview(w, spec, scope, managedExec)
  const decision = confirmMainSpec(w, threadId, turnId, spec, preview.binding)
  const completed = await runManagedExecution(w, scope, decision.id, managedExec)

  ;(worker as any).managedTurnContexts.set(threadId, { rpc, turnId, mode: "default", modeDeveloperInstructionsSHA256: scope.modeDeveloperInstructionsSHA256 })
  ;(worker as any).exec = async (command: string[], cwd: string, timeoutMs: number, env: Record<string, string> = {}) =>
    realPythonExec(command, cwd, timeoutMs, env)

  await (worker as any).onDynamicTool({
    id: "deliver-managed-oracle",
    method: "item/tool/call",
    params: {
      tool: "research_deliver",
      threadId,
      turnId,
      arguments: {
        title: "受管自动Oracle复算",
        summary: "主规格 FEOLS 交付",
        files: [completed.result.path],
        mainResult: completed.result.path,
        runId: completed.runId,
        method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
      },
    },
  })

  const reply = replies.at(-1)!.body
  if (!reply.success) throw new Error(String(reply.contentItems?.[0]?.text ?? JSON.stringify(reply)))
  expect(reply.success).toBe(true)
  const payload = JSON.parse(reply.contentItems[0].text)
  expect(payload.provenance).toBe("managed")
  expect(payload.verification).toBe("verified")
  expect(payload.verificationSummary?.oracleId).toBe("builtin-ols-fe-v1")
  expect(payload.verificationSummary?.status).toBe("matched")
  expect(payload.mainResultSummary?.dependent).toBe("y")
  expect(payload.reproductionBundleReady).toBe(true)
  expect(JSON.stringify(payload)).not.toContain("/api/workspaces/")
  const saved = deliveryById(w, payload.deliveryId)!
  expect(saved.verification).toBe("verified")
  expect(saved.provenance).toBe("managed")

  // P0 回归：带 provenance 与 verified 的新交付不能令 ResearchStateService 抛 state_invalid
  const stateService = new ResearchStateService(w)
  const stateSnap = await stateService.summary({
    workspaceId: id,
    threadId,
    turnId,
    mode: "default",
    isCurrent: () => true,
    volatile: () => ({ pending: false }),
    readThread: async () => ({ id: threadId, turns: [] }),
  })
  expect(stateSnap.schema).toBe("killstata_research_state")
  expect(stateSnap.facts.some(f => f.kind === "deliveries")).toBe(true)
}, 90_000)

test("codex-home：系统字体目录放行、mpl/xdg 缓存预建与受管指令四项更新", () => {
  const { w } = makeWorkspace()
  prepareCodexHome(w, "http://127.0.0.1:1/v1")
  const toml = renderConfig(w, "http://127.0.0.1:1/v1")

  // 存在的系统字体目录放行到 readonlyExtra
  for (const fontDir of ["/System/Library/Fonts", "/System/Library/Fonts/Supplemental", "/Library/Fonts", "/usr/share/fonts"]) {
    if (existsSync(fontDir)) expect(toml).toContain(fontDir)
  }

  // prepareCodexHome 预建工作区 mpl/xdg 目录
  const mplMatch = /MPLCONFIGDIR = "([^"]+)"/.exec(toml)
  const xdgMatch = /XDG_CACHE_HOME = "([^"]+)"/.exec(toml)
  expect(mplMatch?.[1]).toBeTruthy()
  expect(xdgMatch?.[1]).toBeTruthy()
  expect(existsSync(mplMatch![1]!)).toBe(true)
  expect(existsSync(xdgMatch![1]!)).toBe(true)

  // reproEnv 预建 repro mpl/xdg 目录
  const rEnv = reproEnv()
  expect(existsSync(rEnv.MPLCONFIGDIR)).toBe(true)
  expect(existsSync(rEnv.XDG_CACHE_HOME)).toBe(true)

  // MANAGED_THREAD_INSTRUCTIONS 四项更新
  expect(MANAGED_THREAD_INSTRUCTIONS).toContain("collinearity")
  expect(MANAGED_THREAD_INSTRUCTIONS).toContain("missing_audit")
  expect(MANAGED_THREAD_INSTRUCTIONS).toContain("panel_coverage")
  expect(MANAGED_THREAD_INSTRUCTIONS).toContain("request_user_input")
  expect(MANAGED_THREAD_INSTRUCTIONS).toContain("DID2S")
  expect(MANAGED_THREAD_INSTRUCTIONS).toContain("droppedCollinear")
  expect(MANAGED_THREAD_INSTRUCTIONS).not.toContain("acknowledgeSampleLoss: true")
})

test("worker：字典工具防跨工作区串味、formatPreviewFailureError 去过时提示、高样本流失人工回执透传 onManagedRun", async () => {
  const { id, w } = makeWorkspace()
  const runCalls: { specId: string; options: unknown }[] = []

  // 1) formatPreviewFailureError 不再提示在 execution 中传 acknowledgeSampleLoss: true
  const lossGate: DataQualityGateSummary = {
    schema: "killstata_data_quality_gate",
    version: 1,
    status: "blocked",
    blocked: true,
    acknowledged: false,
    sourceRows: 200,
    finalRows: 60,
    effectiveRows: 60,
    lossFraction: 0.7,
    threshold: 0.5,
    declaredKeys: [],
    checks: [{ code: "excessive_sample_loss", status: "blocked", message: "清洗/筛选后样本损失达 70%" }],
    warnings: [],
    blockers: ["清洗/筛选后样本损失达 70%"],
  }
  const formatted = formatPreviewFailureError(Object.assign(new Error("固定预览失败"), { qualityGate: lossGate }))
  expect(formatted).toContain("样本损失达 70%")
  expect(formatted).not.toContain("acknowledgeSampleLoss: true")

  // 2) onDictionaryTool 剔除跨工作区 suggestions
  const worker = new WorkspaceWorker(id, adapter, {
    dictionary: async () => ({
      schema: "killstata_data_dictionary_view",
      version: 1,
      columns: [{ name: "y", meaning: "结果" }],
      suggestions: [{ column: "y", source: "suggested", values: { meaning: "来自其他工作区的串味定义" } }],
    }),
    dataChanges: {
      async prepare(spec, context) {
        const preparedRunId = randomUUID()
        const instr = captureThreadInstructions(w, { profile: "managed" })
        const binding = {
          preparedRunId,
          productDigest: hash("p"),
          contextDigest: hash("c"),
          baseInstructionsSHA256: hash(instr.baseInstructions),
          developerInstructionsSHA256: hash(instr.developerInstructions),
          conventionsSHA256: hash(instr.conventionsText),
        }
        const preview = {
          schema: "killstata_data_change_preview",
          version: 1,
          status: "ready",
          plan: spec.execution,
          reads: [],
          steps: [],
          final: { proof: { rows: 60 }, statistics: { rows: 60, columns: [], keys: [], duplicateRows: 0, duplicateExcessRows: 0 } },
        }
        const receipt: any = {
          schema: "killstata_data_change_preview_receipt",
          version: 1,
          status: "ready",
          workspaceId: id,
          workspaceRoot: w.root,
          threadId: context.threadId,
          turnId: context.turnId,
          preparedRunId,
          spec,
          binding,
          prepared: { reads: spec.execution!.reads, inputs: [] },
          code: { digest: hash("code"), files: [] },
          python: { executable: paths.python, realpath: paths.python, sha256: hash("py") },
          executionSHA256: hash("exec"),
          observed: { sha256: hash("obs"), bytes: 10 },
          previewDigest: hash("prev"),
          preview,
        }
        ;(this as any)._receipt = receipt
        return { binding, preview, receipt, qualityGate: lossGate }
      },
      current() {
        return (this as any)._receipt
      },
    },
    managedRun: async (specId, _ctx, _exec, options) => {
      runCalls.push({ specId, options })
      return { runId: randomUUID(), specId, status: "completed" }
    },
  })

  const { replies } = attachFakeRpc(worker)
  const threadId = await worker.createThread({ profile: "managed" })
  const turnId = await worker.startTurn(threadId, "受管高流失测试")

  // 2a) research_dictionary 响应中已剔除 suggestions
  await (worker as any).onDynamicTool({
    id: "dict-read",
    method: "item/tool/call",
    params: { tool: "research_dictionary", threadId, turnId, arguments: { action: "read", inputName: "a.csv" } },
  })
  const dictReply = JSON.parse(replies.at(-1)!.body.contentItems[0].text)
  expect(dictReply.columns).toHaveLength(1)
  expect("suggestions" in dictReply).toBe(false)

  // 3) 模型在 execution 中自填 acknowledgeSampleLoss -> 被 onSpec 直接拒收
  const managedExecPlan = {
    reads: [{ name: "df", inputName: "a.csv" }],
    steps: [],
    data: "df",
    model: { vcov: "iid" },
  }
  await (worker as any).onDynamicTool({
    id: "spec-self-ack",
    method: "item/tool/call",
    params: {
      tool: "research_spec",
      threadId,
      turnId,
      arguments: { ...OLS_SPEC, execution: { ...managedExecPlan, acknowledgeSampleLoss: true } },
    },
  })
  expect(replies.at(-1)!.body.success).toBe(false)
  expect(JSON.parse(replies.at(-1)!.body.contentItems[0].text).error).toContain("人工批准")

  // 4) 去掉 acknowledgeSampleLoss 后，onSpec 向主规格卡追加高样本流失预警行；用户确认后 onManagedRun 透传 { acknowledgeSampleLoss: true }
  // 准备受管批准依赖（避免 confirmMainSpec 报缺快照）
  const { readThreadInstructions } = await import("../src/instruction-snapshots")
  const threadInstr = readThreadInstructions(w, threadId)!
  const origPrepare = (worker as any).dataChanges.prepare.bind((worker as any).dataChanges)
  ;(worker as any).dataChanges.prepare = async (spec: any, ctx: any, exec: any) => {
    const out = await origPrepare(spec, ctx, exec)
    const { captureManagedApproval } = await import("../src/managed-approval")
    writeFileSync(path.join(w.inputs, "a.csv"), "x,y\n1,2\n")
    const realBinding = captureManagedApproval(w, threadId, spec.execution.reads)
    out.binding = realBinding
    out.receipt.binding = realBinding
    out.receipt.preparedRunId = realBinding.preparedRunId
    out.receipt.binding.productDigest = threadInstr.productDigest
    out.receipt.binding.contextDigest = threadInstr.contextDigest
    ;(worker as any).dataChanges._receipt = out.receipt
    return out
  }

  await (worker as any).onDynamicTool({
    id: "spec-high-loss",
    method: "item/tool/call",
    params: {
      tool: "research_spec",
      threadId,
      turnId,
      arguments: { ...OLS_SPEC, execution: managedExecPlan },
    },
  })

  const pending = worker.pendingInteractions()
  expect(pending).toHaveLength(1)
  const card = (pending[0] as any).questions[0].card
  expect(card.rows.some((r: any) => r.label.includes("高样本流失预警") && r.value.includes("70%"))).toBe(true)

  worker.reply(pending[0]!.id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })
  const confirmed = JSON.parse(replies.at(-1)!.body.contentItems[0].text)
  expect(confirmed.confirmed).toBe(true)
  expect(typeof confirmed.specId).toBe("string")

  await (worker as any).onDynamicTool({
    id: "run-after-human-ack",
    method: "item/tool/call",
    params: { tool: "research_run", threadId, turnId, arguments: { specId: confirmed.specId } },
  })
  expect(replies.at(-1)!.body.success).toBe(true)
  expect(runCalls).toHaveLength(1)
  expect(runCalls[0]).toEqual({ specId: confirmed.specId, options: { acknowledgeSampleLoss: true } })
})

test("受管预览失败透传 previewError（含步骤号与多表 suffixes 重名提示）且不改变裸错误默认文案", async () => {
  const { DataChangePreviewError, prepareDataChangePreview } = await import("../src/data-changes")
  const { bindThreadInstructions } = await import("../src/instruction-snapshots")
  const { spawnSync } = await import("node:child_process")

  // 1) 裸 preview_failed 保持原默认文案，带 previewError 则附带步骤与 suffixes 提示
  expect(formatPreviewFailureError(new DataChangePreviewError("preview_failed"))).toBe("固定预览失败，没有可确认记录。")
  const withMergeErr = Object.assign(new DataChangePreviewError("preview_failed"), {
    previewError: {
      code: "INVALID_ARGUMENT",
      message: "多表合并产生重名列",
      field: "merge",
      stepIndex: 1,
      parameters: { kind: "merge" },
    },
  })
  const formattedMerge = formatPreviewFailureError(withMergeErr)
  expect(formattedMerge).toContain("步骤 #2 merge")
  expect(formattedMerge).toContain("多表合并产生重名列")
  expect(formattedMerge).toContain("suffixes")

  // 2) 真实 3 表连续 merge（默认 suffixes 导致同名 prov_right 冲突）抛 preview_failed 且挂 previewError
  const { id, w } = makeWorkspace()
  writeFileSync(path.join(w.inputs, "t1.csv"), "id,yr,prov,y\n1,2020,A,10\n2,2020,B,20\n")
  writeFileSync(path.join(w.inputs, "t2.csv"), "id,yr,prov,x1\n1,2020,A,1\n2,2020,B,2\n")
  writeFileSync(path.join(w.inputs, "t3.csv"), "id,yr,prov,x2\n1,2020,A,3\n2,2020,B,4\n")
  const threadId = randomUUID()
  bindThreadInstructions(w, threadId, captureThreadInstructions(w, { profile: "managed" }))
  const spec: any = {
    dependent: "y",
    explanatory: ["x1"],
    controls: ["x2"],
    fixedEffects: [],
    clusterBy: [],
    sample: "三表合并",
    inference: "iid",
    identification: "回归",
    execution: {
      version: 1,
      reads: [
        { name: "a", inputName: "t1.csv" },
        { name: "b", inputName: "t2.csv" },
        { name: "c", inputName: "t3.csv" },
      ],
      steps: [
        { kind: "merge", left: "a", right: "b", output: "m1", on: ["id", "yr"], relationship: "one_to_one", how: "inner" },
        { kind: "merge", left: "m1", right: "c", output: "m2", on: ["id", "yr"], relationship: "one_to_one", how: "inner" },
      ],
      data: "m2",
      model: { engine: "pyfixest.feols@0.60.0", vcov: "iid" },
    },
  }
  const runPy = async (cmd: string[], cwd: string, env: Record<string, string>) => {
    const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd, env: { ...process.env, ...env }, encoding: "utf8" })
    return { exitCode: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: false }
  }
  let caught: any = null
  try {
    await prepareDataChangePreview(w, spec, { threadId, turnId: "t1", mode: "default", isCurrent: () => true }, runPy)
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(DataChangePreviewError)
  expect(caught.code).toBe("preview_failed")
  expect(caught.previewError).toBeDefined()
  expect(caught.previewError.field).toBe("merge")
  expect(caught.previewError.stepIndex).toBe(1)
  expect(String(caught.previewError.message)).toContain("suffixes")
  expect(formatPreviewFailureError(caught)).toContain("步骤 #2 merge")
  expect(id).toBeTruthy()

  // 3) dynamicToolErrorText + errorSignature 区分不同 previewError，且对相同错误仍命中同一签名
  const { dynamicToolErrorText } = await import("../src/worker")
  const { errorSignature } = await import("../src/circuit")
  const itemSuffix = { contentItems: [{ type: "inputText", text: JSON.stringify({ confirmed: false, error: "固定预览失败，没有可确认记录。 预览阻断原因（步骤 #2 merge）：多表合并产生重名列" }) }] }
  const itemDupKey = { contentItems: [{ type: "inputText", text: JSON.stringify({ confirmed: false, error: "固定预览失败，没有可确认记录。 预览阻断原因（步骤 #1 merge）：合并键唯一性校验（relationship=one_to_one）未通过：右表存在重复键" }) }] }
  const itemMissing = { contentItems: [{ type: "inputText", text: JSON.stringify({ confirmed: false, error: "固定预览失败，没有可确认记录。 质量门禁阻断：缺失列：绿色金融指数" }) }] }
  const sigSuffix = errorSignature(dynamicToolErrorText(itemSuffix), null)
  const sigDupKey = errorSignature(dynamicToolErrorText(itemDupKey), null)
  const sigMissing = errorSignature(dynamicToolErrorText(itemMissing), null)
  expect(sigSuffix).not.toBe(sigDupKey)
  expect(sigSuffix).not.toBe(sigMissing)
  expect(sigDupKey).not.toBe(sigMissing)
  expect(errorSignature(dynamicToolErrorText(itemSuffix), null)).toBe(sigSuffix)
})

test("多文件工作区 + NaN 缺失值 OLS 自动 Oracle 复算，且 pydeps 扩展依赖贯通 delivery.environment、portable-repro README 与 script_environment 校验", async () => {
  const { id, w, root } = makeWorkspace()
  const worker = new WorkspaceWorker(id, adapter)
  const { replies } = attachFakeRpc(worker)
  const threadId = await worker.createThread()
  const turnId = await worker.startTurn(threadId, "多文件含缺失值OLS与pydeps便携复现")

  // 在 inputs 写入多份数据（包含主数据与辅助查找表）
  const mainRows = ["id,x,y"]
  for (let i = 1; i <= 32; i++) {
    if (i === 5 || i === 19) {
      mainRows.push(`${i},,`)
      continue
    }
    const x = (i - 16) / 4
    const y = 2.0 + 1.8 * x + ((i % 4) - 1.5) * 0.1
    mainRows.push(`${i},${x.toFixed(6)},${y.toFixed(6)}`)
  }
  const mainCsv = mainRows.join("\n") + "\n"
  const auxCsv = "k,label\n1,a\n2,b\n"
  writeFileSync(path.join(w.inputs, "ols_main.csv"), mainCsv)
  writeFileSync(path.join(w.inputs, "aux_lookup.csv"), auxCsv)
  mkdirSync(path.join(w.inputs, ".ks-meta"), { recursive: true })
  writeFileSync(path.join(w.inputs, ".ks-meta", "ols_main.csv.read.json"), JSON.stringify({ sha256: hash(mainCsv), confirmedBy: "user" }))
  writeFileSync(path.join(w.inputs, ".ks-meta", "aux_lookup.csv.read.json"), JSON.stringify({ sha256: hash(auxCsv), confirmedBy: "user" }))

  // 伪造工作区已登记 pydeps.json + 可导入的 dist-info（测试环境透传与 portable-repro.py script_environment）
  const distInfo = path.join(w.pydeps!, "custom_demo-1.4.2.dist-info")
  mkdirSync(distInfo, { recursive: true })
  writeFileSync(path.join(distInfo, "METADATA"), "Metadata-Version: 2.1\nName: custom-demo\nVersion: 1.4.2\n")
  writeFileSync(
    path.join(w.root, "pydeps.json"),
    JSON.stringify({
      schema: 1,
      updatedAt: "2026-11-30T00:00:00.000Z",
      indexUrl: "https://pypi.tuna.tsinghua.edu.cn/simple",
      packages: {
        "custom-demo": {
          name: "custom-demo",
          version: "1.4.2",
          requestedSpec: "custom-demo==1.4.2",
          installedAt: "2026-11-30T00:00:00.000Z",
          source: "https://pypi.tuna.tsinghua.edu.cn/simple",
        },
      },
    }),
    { mode: 0o600 },
  )

  const analysisPy = `import pandas as pd
import statsmodels.api as sm
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.ledger import SampleFlow

aux = pd.read_csv("../inputs/aux_lookup.csv")
df = pd.read_csv("../inputs/ols_main.csv")
flow = SampleFlow(df, "ols_main.csv")
d2 = flow.keep(df, df["y"].notna() & df["x"].notna(), "剔除 y/x 缺失观测")
X = sm.add_constant(d2[["x"]])
m = sm.OLS(d2["y"], X).fit()
save_result(m, "main_result.json", data=d2, label="多文件含缺失OLS")
flow.save("sample_flow.json")
`
  writeFileSync(path.join(w.outputs, "analysis.py"), analysisPy)
  const pre = spawnSync(paths.python, ["analysis.py"], {
    cwd: w.outputs,
    env: { ...process.env, ...reproEnv(process.platform, process.env, { pydepsDir: w.pydeps }) },
    encoding: "utf8",
    timeout: 30_000,
  })
  expect(pre.status).toBe(0)
  confirmMainSpec(w, threadId, "turn-spec", parseMainSpec(OLS_SPEC))

  ;(worker as any).exec = async (command: string[], cwd: string, timeoutMs: number, env: Record<string, string> = {}) =>
    realPythonExec(command, cwd, timeoutMs, env)

  await (worker as any).onDynamicTool({
    id: "deliver-multi-nan-ols",
    method: "item/tool/call",
    params: {
      tool: "research_deliver",
      threadId,
      turnId,
      arguments: {
        title: "多文件含缺失OLS交付",
        summary: "验证 locateScriptInputDataPath、NaN listwise drop 与 pydeps.json 贯通",
        files: ["main_result.json", "sample_flow.json"],
        mainResult: "main_result.json",
        entrypoint: "analysis.py",
        method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
      },
    },
  })

  const reply = replies.at(-1)!.body
  if (!reply.success) throw new Error(String(reply.contentItems?.[0]?.text ?? JSON.stringify(reply)))
  expect(reply.success).toBe(true)
  const payload = JSON.parse(reply.contentItems[0].text)
  expect(payload.provenance).toBe("script_reproduced")
  expect(payload.verification).toBe("verified")
  expect(payload.verificationSummary).toMatchObject({
    oracleId: "builtin-free-ols-v1",
    status: "matched",
  })

  const saved = deliveryById(w, payload.deliveryId)!
  expect(saved.environment["ext:custom-demo"]).toBe("1.4.2")

  const bundle = buildScriptPortableBundle(w, payload.deliveryId)
  const entries = Object.fromEntries(Object.entries(unzipSync(bundle.raw)).map(([k, v]) => [k, Buffer.from(v)]))
  const manifest = JSON.parse(entries["manifest.json"]!.toString("utf8"))
  expect(Object.keys(manifest).sort()).toEqual([
    "codeDigest",
    "deliveryId",
    "entrypoint",
    "environment",
    "expected",
    "files",
    "mode",
    "schema",
    "support",
    "threadId",
    "version",
    "workspaceId",
  ])
  expect(manifest.environment["ext:custom-demo"]).toBe("1.4.2")
  const readme = entries["README.md"]!.toString("utf8")
  expect(readme).toContain("## 扩展依赖（pydeps）")
  expect(readme).toContain("custom-demo==1.4.2")

  // 验证 config/portable-repro.py script_environment 对 ext:* 进行真实校验
  const lockBytes = readFileSync(path.join(paths.engine, "requirements.lock"))
  const pyCheck = spawnSync(
    paths.python,
    [
      "-c",
      `import json, pathlib, sys
sys.path.insert(0, ${JSON.stringify(path.join(paths.harnessRoot, "config"))})
mod = __import__("portable-repro")
lock = pathlib.Path(${JSON.stringify(path.join(paths.engine, "requirements.lock"))}).read_bytes()
manifest_env = json.loads(sys.argv[1])
ok = mod.script_environment(manifest_env, lock)
assert ok["extensions"] == {"custom-demo": "1.4.2"}, ok
for bad_env in (
    {**manifest_env, "ext:custom-demo": "9.9.9"},
    {**manifest_env, "ext:missing-pkg": "0.1.0"},
):
    try:
        mod.script_environment(bad_env, lock)
    except mod.ReplayError as err:
        assert err.code == "environment_mismatch", err.code
    else:
        raise AssertionError("expected ReplayError environment_mismatch")
print("SCRIPT_ENV_OK")
`,
      JSON.stringify(manifest.environment),
    ],
    {
      cwd: root,
      env: { ...process.env, ...reproEnv(process.platform, process.env, { pydepsDir: w.pydeps }) },
      encoding: "utf8",
      timeout: 30_000,
    },
  )
  if (pyCheck.status !== 0) throw new Error(pyCheck.stderr + "\n" + pyCheck.stdout)
  expect(pyCheck.status).toBe(0)
  expect(pyCheck.stdout).toContain("SCRIPT_ENV_OK")
  expect(lockBytes.length).toBeGreaterThan(0)
}, 90_000)

test("WorkspaceWorker 标准模式 pf.did2s 事件研究（staggered_did + NaN + -inf）自动跨库 Oracle 复算 matched", async () => {
  const { id, w } = makeWorkspace()
  const worker = new WorkspaceWorker(id, adapter)
  const { replies } = attachFakeRpc(worker)
  const threadId = await worker.createThread()
  const turnId = await worker.startTurn(threadId, "交付 did2s 事件研究")

  const rows = ["firm_id,year,first_treat,treat,rel_year,x_ctrl,y"]
  let seed = 17
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return (seed / 0x7fffffff) - 0.5
  }
  for (let firm = 1; firm <= 18; firm++) {
    const cohort = firm <= 6 ? 2015 : firm <= 12 ? 2017 : 0
    for (let yr = 2012; yr <= 2020; yr++) {
      if (firm === 3 && yr === 2016) {
        rows.push(`${firm},${yr},${cohort},0,-inf,,`)
        continue
      }
      const treat = cohort > 0 && yr >= cohort ? 1 : 0
      const rel = cohort > 0 ? String(yr - cohort) : "-inf"
      const xCtrl = (firm * 0.07 + yr * 0.03 + rand() * 0.4).toFixed(6)
      const effect = treat ? (1.2 + 0.25 * (yr - cohort)) : 0
      const y = (firm * 0.3 + (yr - 2012) * 0.2 + 0.5 * Number(xCtrl) + effect + rand() * 0.15).toFixed(6)
      rows.push(`${firm},${yr},${cohort},${treat},${rel},${xCtrl},${y}`)
    }
  }
  const didCsv = rows.join("\n") + "\n"
  writeFileSync(path.join(w.inputs, "did_panel.csv"), didCsv)
  mkdirSync(path.join(w.inputs, ".ks-meta"), { recursive: true })
  writeFileSync(path.join(w.inputs, ".ks-meta", "did_panel.csv.read.json"), JSON.stringify({ sha256: hash(didCsv), confirmedBy: "user" }))

  const analysisPy = `import json
import numpy as np
import pandas as pd
import pyfixest as pf
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.ledger import SampleFlow

df = pd.read_csv("../inputs/did_panel.csv")
flow = SampleFlow(df, "did_panel.csv")
d2 = flow.keep(df, df["y"].notna() & df["x_ctrl"].notna(), "剔除缺失值，保留 -inf 未处理组")
m = pf.did2s(
    d2,
    yname="y",
    first_stage="~ x_ctrl | firm_id + year",
    second_stage="~ i(rel_year, ref=-1.0)",
    treatment="treat",
    cluster="firm_id",
)
save_result(m, "main_result.json", data=d2, label="did2s事件研究")
with open("main_result.json", "r", encoding="utf-8") as fh:
    doc = json.load(fh)
doc.update({
    "dependent": "y",
    "treatmentVar": "treat",
    "entityVar": "firm_id",
    "timeVar": "year",
    "relativeTimeVar": "rel_year",
    "clusterVar": "firm_id",
    "referencePeriod": -1.0,
    "covariates": ["x_ctrl"],
})
with open("main_result.json", "w", encoding="utf-8") as fh:
    json.dump(doc, fh, ensure_ascii=False, sort_keys=True, indent=2)
flow.save("sample_flow.json")
`
  writeFileSync(path.join(w.outputs, "analysis.py"), analysisPy)
  const pre = spawnSync(paths.python, ["analysis.py"], {
    cwd: w.outputs,
    env: { ...process.env, ...reproEnv() },
    encoding: "utf8",
    timeout: 60_000,
  })
  expect(pre.status).toBe(0)

  confirmMainSpec(
    w,
    threadId,
    "turn-did2s",
    parseMainSpec({
      dependent: "y",
      explanatory: ["rel_year"],
      controls: ["x_ctrl"],
      sample: "交错 DID 合成面板（含缺失与 -inf 未处理组）",
      fixedEffects: ["firm_id", "year"],
      clusterBy: ["firm_id"],
      inference: "企业层面聚类稳健标准误",
      identification: "Gardner (2022) 两阶段 DID2S",
    }),
  )

  ;(worker as any).exec = async (command: string[], cwd: string, timeoutMs: number, env: Record<string, string> = {}) =>
    realPythonExec(command, cwd, timeoutMs, env)

  await (worker as any).onDynamicTool({
    id: "deliver-did2s-oracle",
    method: "item/tool/call",
    params: {
      tool: "research_deliver",
      threadId,
      turnId,
      arguments: {
        title: "标准模式 did2s 事件研究交付",
        summary: "验证 pf.did2s save_result schema_version=2 跨库 Oracle 自动复算",
        files: ["main_result.json", "sample_flow.json"],
        mainResult: "main_result.json",
        entrypoint: "analysis.py",
        method: { kind: "staggered_did", implementation: "library", library: "pyfixest.did2s" },
      },
    },
  })

  const reply = replies.at(-1)!.body
  if (!reply.success) throw new Error(String(reply.contentItems?.[0]?.text ?? JSON.stringify(reply)))
  expect(reply.success).toBe(true)
  const payload = JSON.parse(reply.contentItems[0].text)
  expect(payload.provenance).toBe("script_reproduced")
  expect(payload.verification).toBe("verified")
  expect(payload.verificationSummary).toMatchObject({
    oracleId: "builtin-did2s-v1",
    status: "matched",
  })
}, 90_000)
