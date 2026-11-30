import { afterEach, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { DeliveryFile } from "../../../packages/contract/src"
import { captureThreadInstructions } from "../src/codex-home"
import { paths } from "../src/config"
import { prepareDataChangePreview, readDataChangePreview, verifyCompositeKeyWithPython } from "../src/data-changes"
import { assertNoModelAcknowledgeSampleLoss, executionPlanSchema, parseExecutionPlan } from "../src/execution-plan"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { confirmMainSpec, parseMainSpec } from "../src/ledger"
import { reproduceManaged } from "../src/managed-repro"
import { readCompletedManagedRun, runManagedExecution, type ManagedFeolsResultSummary } from "../src/managed-run"
import { createWorkspace, workspacePaths } from "../src/workspaces"

const previousData = process.env.KILLSTATA_DATA_DIR
afterEach(() => {
  if (previousData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = previousData
})

const hash = (raw: string | Buffer) => createHash("sha256").update(raw).digest("hex")

function makeWorkspace(name: string) {
  const cacheRoot = path.resolve(import.meta.dir, "../../../.cache")
  mkdirSync(cacheRoot, { recursive: true })
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(cacheRoot, "managed-perf-summary-"))
  const w = workspacePaths(createWorkspace(name).id)
  const threadId = randomUUID()
  bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  const scope = {
    threadId,
    turnId: randomUUID(),
    mode: "default" as const,
    modeDeveloperInstructionsSHA256: hash("perf-summary-turn"),
    isCurrent: () => true,
  }
  return { w, scope }
}

async function runPythonExec(command: string[], cwd: string, env: Record<string, string>, timeoutMs: number) {
  const runtime = path.join(cwd, "perf-test-runtime")
  for (const name of ["home", "tmp", "mpl", "jit-cache"]) mkdirSync(path.join(runtime, name), { recursive: true, mode: 0o700 })
  const childEnv = {
    PATH: path.dirname(command[0]!) + ":/usr/bin:/bin",
    MPLBACKEND: "Agg",
    HOME: path.join(runtime, "home"),
    TMPDIR: path.join(runtime, "tmp"),
    MPLCONFIGDIR: path.join(runtime, "mpl"),
    NUMBA_CACHE_DIR: path.join(runtime, "jit-cache"),
    ...env,
  }
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = "", timedOut = false
    child.stdout.on("data", b => { stdout += b })
    child.stderr.on("data", b => { stderr += b })
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeoutMs)
    child.on("error", err => { clearTimeout(timer); reject(err) })
    child.on("close", exitCode => { clearTimeout(timer); resolve({ exitCode, stdout, stderr, timedOut }) })
  })
}

test("第1项：大预览/完成回执 LRU 内容寻址缓存显著提速、隔离拷贝且严守篡改/权限/软链/账本底线", async () => {
  const { w, scope } = makeWorkspace("大面板LRU性能")
  // 2400 行面板 + merge + filter 产出多 MB 级 preview.observed.json 与 completed.json
  const rows = 2400
  const left = ["id,firm,x,y"]
  const right = ["id,z"]
  for (let i = 1; i <= rows; i++) {
    const firm = i % 40
    const x = (i * 17) % 100
    const z = (i * 13) % 50
    const y = 1.5 * x - 0.8 * z + firm + (i % 7) * 0.1
    left.push(`${i},${firm},${x},${y.toFixed(4)}`)
    right.push(`${i},${z}`)
  }
  writeFileSync(path.join(w.inputs, "big_left.csv"), left.join("\n") + "\n")
  writeFileSync(path.join(w.inputs, "big_right.csv"), right.join("\n") + "\n")

  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: ["z"],
    sample: "2400行合并大面板性能测试",
    fixedEffects: ["firm"],
    clusterBy: ["firm"],
    inference: "firm 聚类 CRV1",
    identification: "性能与缓存测试",
    execution: {
      reads: [{ name: "a", inputName: "big_left.csv" }, { name: "b", inputName: "big_right.csv" }],
      steps: [
        { kind: "merge", left: "a", right: "b", output: "m", on: ["id"], relationship: "one_to_one", how: "inner" },
        { kind: "filter", input: "m", output: "f", predicates: [{ column: "id", op: "ge", value: 11 }] },
      ],
      data: "f",
      model: { vcov: "CRV1" },
    },
  })

  const preview = await prepareDataChangePreview(w, spec, scope, runPythonExec)
  const prevDir = path.join(w.codexHome, "harness-runs", preview.binding.preparedRunId)
  const prevReceiptFile = path.join(prevDir, "preview.json")
  const previewBlobBytes = lstatSync(path.join(prevDir, "preview.observed.json")).size
  expect(previewBlobBytes).toBeGreaterThan(1_000_000)

  // prepareDataChangePreview 内部 prefix-cache 已暖过原字节缓存；追加合法尾部换行以触发全新 SHA-256 真实冷读，再测热读并还原原字节
  const origReceiptRaw = readFileSync(prevReceiptFile)
  writeFileSync(prevReceiptFile, Buffer.concat([origReceiptRaw, Buffer.from("\n")]), { mode: 0o600 })
  chmodSync(prevReceiptFile, 0o600)

  const t0 = performance.now()
  const coldPreview = readDataChangePreview(w, preview.binding.preparedRunId)!
  const coldPreviewMs = performance.now() - t0

  const t1 = performance.now()
  const warmPreview = readDataChangePreview(w, preview.binding.preparedRunId)!
  const warmPreviewMs = performance.now() - t1

  writeFileSync(prevReceiptFile, origReceiptRaw, { mode: 0o600 })
  chmodSync(prevReceiptFile, 0o600)

  const decision = confirmMainSpec(w, scope.threadId, "perf-confirm", spec, preview.binding)
  const run = await runManagedExecution(w, scope, decision.id, runPythonExec)

  const completedBytes = lstatSync(path.join(w.codexHome, "harness-runs", run.runId, "completed.json")).size
  expect(completedBytes).toBeGreaterThan(1_000_000)

  const t2 = performance.now()
  const coldRun = readCompletedManagedRun(w, run.runId)!
  const coldRunMs = performance.now() - t2

  const t3 = performance.now()
  const warmRun = readCompletedManagedRun(w, run.runId)!
  const warmRunMs = performance.now() - t3

  console.log(JSON.stringify({
    perfBenchmark: {
      previewBlobMB: +(previewBlobBytes / 1024 / 1024).toFixed(2),
      completedMB: +(completedBytes / 1024 / 1024).toFixed(2),
      coldPreviewMs: +coldPreviewMs.toFixed(1),
      warmPreviewMs: +warmPreviewMs.toFixed(1),
      coldRunMs: +coldRunMs.toFixed(1),
      warmRunMs: +warmRunMs.toFixed(1),
    },
  }))

  expect(warmPreview).toEqual(coldPreview)
  expect(warmRun).toEqual(coldRun)
  expect(warmPreviewMs).toBeLessThan(coldPreviewMs)
  expect(warmRunMs).toBeLessThan(coldRunMs)

  // 深拷贝隔离：修改返回对象绝不污染缓存
  ;(warmPreview as any).spec.dependent = "MUTATED"
  ;(warmPreview as any).preview.status = "tampered"
  const afterMutatePreview = readDataChangePreview(w, preview.binding.preparedRunId)!
  expect(afterMutatePreview.spec.dependent).toBe("y")
  expect(afterMutatePreview.preview.status).toBe("ready")

  ;(warmRun as any).spec.dependent = "MUTATED"
  const afterMutateRun = readCompletedManagedRun(w, run.runId)!
  expect(afterMutateRun.spec.dependent).toBe("y")

  // 缓存命中后仍严守全部安全底线（权限/软链/篡改/指令/账本）
  const prevBlob = path.join(prevDir, "preview.observed.json")
  const prevBlobRaw = readFileSync(prevBlob)

  // 1) 改权限 0o644 必须拒绝
  chmodSync(prevBlob, 0o644)
  expect(() => readDataChangePreview(w, preview.binding.preparedRunId)).toThrow()
  chmodSync(prevBlob, 0o600)
  expect(readDataChangePreview(w, preview.binding.preparedRunId)?.previewDigest).toBe(coldPreview.previewDigest)

  // 2) 改字节 1 字节篡改必须拒绝
  const tamperedBlob = Buffer.from(prevBlobRaw)
  tamperedBlob[tamperedBlob.length - 2] = tamperedBlob[tamperedBlob.length - 2] === 0x20 ? 0x0a : 0x20
  writeFileSync(prevBlob, tamperedBlob)
  expect(() => readDataChangePreview(w, preview.binding.preparedRunId)).toThrow()
  writeFileSync(prevBlob, prevBlobRaw)

  // 3) 软链替换必须拒绝
  renameSync(prevBlob, prevBlob + ".real")
  symlinkSync(prevBlob + ".real", prevBlob)
  expect(() => readDataChangePreview(w, preview.binding.preparedRunId)).toThrow()
  renameSync(prevBlob + ".real", prevBlob)

  // 4) 命中 completedRunCache 后篡改私有 observed.json / 账本 / 指令必须拒绝
  const runDir = path.join(w.codexHome, "harness-runs", run.runId)
  const runObs = path.join(runDir, "observed.json")
  const runObsRaw = readFileSync(runObs)
  writeFileSync(runObs, "corrupted")
  expect(() => readCompletedManagedRun(w, run.runId)).toThrow()
  writeFileSync(runObs, runObsRaw)

  const ledgerFile = path.join(w.root, "ledger", scope.threadId + ".json")
  const ledgerRaw = readFileSync(ledgerFile)
  writeFileSync(ledgerFile, "[]")
  expect(() => readCompletedManagedRun(w, run.runId)).toThrow()
  writeFileSync(ledgerFile, ledgerRaw)

  const threadInstFile = path.join(w.codexHome, "harness-threads", scope.threadId + ".json")
  renameSync(threadInstFile, threadInstFile + ".saved")
  expect(() => readCompletedManagedRun(w, run.runId)).toThrow()
  expect(() => readDataChangePreview(w, preview.binding.preparedRunId)).toThrow()
  renameSync(threadInstFile + ".saved", threadInstFile)

  // 恢复后再次读取通过
  expect(readCompletedManagedRun(w, run.runId)?.runId).toBe(run.runId)
}, 60_000)

test("第1项补充：转义重复键/非有限值/UTF-16代理对键序与Python sort_keys=True 100%字节一致", async () => {
  const { w, scope } = makeWorkspace("JSON扫描与代理对键序")
  writeFileSync(path.join(w.inputs, "tiny.csv"), "x,y\n1,2\n2,4\n3,7\n4,8\n")
  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    sample: "测试",
    inference: "iid",
    identification: "测试",
    execution: { reads: [{ name: "a", inputName: "tiny.csv" }], steps: [], data: "a", model: { vcov: "iid" } },
  })
  const preview = await prepareDataChangePreview(w, spec, scope, runPythonExec)
  const receiptFile = path.join(w.codexHome, "harness-runs", preview.binding.preparedRunId, "preview.json")
  const orig = readFileSync(receiptFile, "utf8")

  // 转义等价重复键（"version" 与 "\u0076ersion"）必须被优化后的扫描器拒绝
  writeFileSync(receiptFile, orig.replace('"version":1', '"version":1,"\\u0076ersion":1'))
  expect(() => readDataChangePreview(w, preview.binding.preparedRunId)).toThrow()
  // 普通重复键必须拒绝
  writeFileSync(receiptFile, orig.replace('"version":1', '"version":1,"version":1'))
  expect(() => readDataChangePreview(w, preview.binding.preparedRunId)).toThrow()
  // 非有限数必须拒绝
  writeFileSync(receiptFile, orig.replace('"version":1', '"version":1e999'))
  expect(() => readDataChangePreview(w, preview.binding.preparedRunId)).toThrow()
  writeFileSync(receiptFile, orig)
  expect(readDataChangePreview(w, preview.binding.preparedRunId)?.previewDigest).toBe(preview.receipt.previewDigest)

  // 验证含代理对 (U+1F600 😀) 与 U+E000 / U+FFFD / 中文的键序与 Python json.dumps(sort_keys=True) 一致
  const mixedObj = { "\uE000": 1, "😀": 2, "中文": 3, a: 4, "\uFFFD": 5 }
  const py = spawnSync(paths.python, ["-c", "import json, sys; d = json.loads(sys.argv[1]); print(json.dumps(d, ensure_ascii=False, sort_keys=True, separators=(',', ':')))", JSON.stringify(mixedObj)], { encoding: "utf8" })
  expect(py.status).toBe(0)
  const keys = Object.keys(mixedObj)
  const HAS_SURROGATE = /[\ud800-\udfff]/
  const sorted = keys.some(k => HAS_SURROGATE.test(k))
    ? keys.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    : keys.sort()
  const tsCanonical = "{" + sorted.map(k => JSON.stringify(k) + ":" + JSON.stringify((mixedObj as Record<string, number>)[k])).join(",") + "}"
  expect(tsCanonical).toBe(py.stdout.trim())
}, 30_000)

test("第2项：verifyCompositeKeyWithPython 注入 tmpdir 下的 MPLCONFIGDIR/XDG_CACHE_HOME 且不污染 w.repro", async () => {
  const { w, scope } = makeWorkspace("组合键缓存隔离")
  writeFileSync(path.join(w.inputs, "panel.csv"), "firm,year,x,y\n1,2020,1,10\n1,2021,2,20\n2,2020,3,30\n2,2021,4,40\n")
  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    sample: "缓存隔离测试",
    inference: "iid",
    identification: "组合键缓存隔离",
    execution: { reads: [{ name: "a", inputName: "panel.csv" }], steps: [], data: "a", model: { vcov: "iid" } },
  })
  const preview = await prepareDataChangePreview(w, spec, scope, runPythonExec)
  const check = verifyCompositeKeyWithPython(w, preview.binding.preparedRunId, ["firm", "year"])
  expect(check.verified).toBe(true)
  expect(check.unique).toBe(true)
  expect(check.duplicateRows).toBe(0)
  expect(existsSync(path.join(w.repro, "mpl"))).toBe(false)
}, 30_000)

test("第3项 + 第5项：feols resultSummary（含中文列名与 droppedCollinear）不可变、合并面板落盘且不进 artifacts、支持受管重放", async () => {
  const { w, scope } = makeWorkspace("结果摘要与合并面板")
  // 构造中文列名 + 完全共线列（绿色信贷_复制 = 绿色信贷）+ 多表合并
  const left = ["编码,年份,被解释变量,绿色信贷,绿色信贷_复制"]
  const right = ["编码,年份,控制变量"]
  for (let firm = 1; firm <= 10; firm++) {
    for (let year = 2018; year <= 2021; year++) {
      const g = firm * 2 + (year - 2018) * 3.5 + (firm % 3)
      const c = firm * 0.5 + (year % 2) * 4.2
      const y = 3.2 * g - 1.1 * c + firm * 1.5 + (year - 2018) * 0.7 + ((firm * year) % 5) * 0.05
      left.push(`${firm},${year},${y.toFixed(6)},${g.toFixed(6)},${g.toFixed(6)}`)
      right.push(`${firm},${year},${c.toFixed(6)}`)
    }
  }
  writeFileSync(path.join(w.inputs, "main.csv"), left.join("\n") + "\n")
  writeFileSync(path.join(w.inputs, "ctrl.csv"), right.join("\n") + "\n")

  const specWithSteps = parseMainSpec({
    dependent: "被解释变量",
    explanatory: ["绿色信贷", "绿色信贷_复制"],
    controls: ["控制变量"],
    sample: "中文列名与共线列合并面板",
    fixedEffects: ["编码"],
    clusterBy: ["编码"],
    inference: "编码聚类 CRV1",
    identification: "结果摘要与面板落盘",
    execution: {
      reads: [{ name: "a", inputName: "main.csv" }, { name: "b", inputName: "ctrl.csv" }],
      steps: [
        { kind: "merge", left: "a", right: "b", output: "m", on: ["编码", "年份"], relationship: "one_to_one", how: "inner" },
        { kind: "filter", input: "m", output: "f", predicates: [{ column: "年份", op: "ge", value: 2019 }] },
      ],
      data: "f",
      model: { vcov: "CRV1" },
    },
  })

  const preview = await prepareDataChangePreview(w, specWithSteps, scope, runPythonExec)
  const decision = confirmMainSpec(w, scope.threadId, "cn-summary", specWithSteps, preview.binding)
  const run = await runManagedExecution(w, scope, decision.id, runPythonExec)

  // 1) resultSummary 精确且不可变
  const summary = run.resultSummary as ManagedFeolsResultSummary
  expect(Object.isFrozen(summary)).toBe(true)
  expect(Object.isFrozen(summary.coefficients)).toBe(true)
  expect(Object.isFrozen(summary.coefficients[0])).toBe(true)
  expect(Object.isFrozen(summary.droppedCollinear)).toBe(true)
  expect(summary.dependent).toBe("被解释变量")
  expect(summary.nobs).toBe(30)
  expect(summary.physicalCount).toBe(30)
  expect(summary.vcov).toBe("CRV1")
  expect(summary.clusters.variables).toEqual(["编码"])
  expect(summary.clusters.counts["编码"]).toBe(10)
  expect(typeof summary.r2).toBe("number")
  // 中文列名已去外层引号，且共线项显示原始中文列名而非 ksv*
  const termNames = summary.coefficients.map(c => c.term)
  expect(termNames).toContain("绿色信贷")
  expect(termNames).toContain("控制变量")
  expect(termNames.every(t => !t.startsWith('"') && !t.startsWith("ksv"))).toBe(true)
  expect(summary.droppedCollinear).toEqual(["绿色信贷_复制"])

  // 与 model.result.json 数值逐项对齐
  const rawRecord = JSON.parse(readFileSync(path.join(w.outputs, run.result.path), "utf8"))
  for (let i = 0; i < summary.coefficients.length; i++) {
    expect(summary.coefficients[i]!.estimate).toBe(rawRecord.coefficients.estimate[i])
    expect(summary.coefficients[i]!.stdError).toBe(rawRecord.coefficients.std_error[i])
    expect(summary.coefficients[i]!.t).toBe(rawRecord.coefficients.t[i])
    expect(summary.coefficients[i]!.p).toBe(rawRecord.coefficients.p[i])
    expect(summary.coefficients[i]!.ciLow).toBe(rawRecord.coefficients.ci_low[i])
    expect(summary.coefficients[i]!.ciHigh).toBe(rawRecord.coefficients.ci_high[i])
  }

  // 2) prepared_panel.csv 落盘且不包含内部列，同时严禁进入 receipt.artifacts
  expect(run.panelCsvPath).toBe(`managed/${run.runId}/prepared_panel.csv`)
  expect(run.artifacts).toHaveLength(4)
  expect(run.artifacts.map(a => path.basename(a.path))).toEqual([
    "model.result.json",
    "model.result.csv",
    "run.observed.json",
    "data.preview.observed.json",
  ])
  const panelAbs = path.join(w.outputs, run.panelCsvPath!)
  expect(existsSync(panelAbs)).toBe(true)
  expect(lstatSync(panelAbs).mode & 0o777).toBe(0o444)
  const panelRaw = readFileSync(panelAbs)
  // 无 UTF-8 BOM
  expect(panelRaw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false)
  const panelLines = panelRaw.toString("utf8").trim().split(/\r?\n/)
  expect(panelLines[0]).not.toContain("__ks_managed_row_")
  expect(panelLines[0]).toContain("被解释变量")
  expect(panelLines[0]).toContain("控制变量")
  expect(panelLines).toHaveLength(31) // 1 header + 30 rows

  // 3) 受管重放契约保持 4/4 match
  const deliveryFiles: DeliveryFile[] = run.artifacts.map(a => ({ path: a.path, sha256: a.sha256, size: a.bytes, role: "result" }))
  const repro = await reproduceManaged(w, randomUUID(), run.runId, deliveryFiles, (cmd, cwd, timeoutMs, env) => runPythonExec(cmd, cwd, env ?? {}, timeoutMs))
  expect(repro.status).toBe("reproduced")
  expect(repro.files.map(f => f.result)).toEqual(["match", "match", "match", "match"])

  // 4) steps 为空时不落盘 prepared_panel.csv
  const specNoSteps = parseMainSpec({
    dependent: "被解释变量",
    explanatory: ["绿色信贷"],
    controls: [],
    sample: "无steps不落盘",
    fixedEffects: [],
    clusterBy: [],
    inference: "iid",
    identification: "无steps对比",
    execution: { reads: [{ name: "a", inputName: "main.csv" }], steps: [], data: "a", model: { vcov: "iid" } },
  })
  const previewNoSteps = await prepareDataChangePreview(w, specNoSteps, scope, runPythonExec)
  const decisionNoSteps = confirmMainSpec(w, scope.threadId, "no-steps", specNoSteps, previewNoSteps.binding)
  const runNoSteps = await runManagedExecution(w, scope, decisionNoSteps.id, runPythonExec)
  expect(runNoSteps.panelCsvPath).toBeUndefined()
  expect(existsSync(path.join(w.outputs, `managed/${runNoSteps.runId}/prepared_panel.csv`))).toBe(false)
}, 60_000)

test("第3项补充：AR-F (arci) resultSummary 精确不可变", async () => {
  const { w, scope } = makeWorkspace("AR-F结果摘要")
  const lines = ["y,x,z,w"]
  for (let i = 1; i <= 30; i++) {
    const z = ((i * 7) % 13) - 6
    const wCol = ((i * 5) % 11) - 5
    const x = 1.8 * z + 0.4 * wCol + (i % 4) * 0.25
    const y = 2.0 * x + 0.5 * wCol + ((i * 3) % 7) * 0.1
    lines.push(`${y.toFixed(6)},${x.toFixed(6)},${z},${wCol}`)
  }
  writeFileSync(path.join(w.inputs, "iv.csv"), lines.join("\n") + "\n")
  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: ["w"],
    sample: "AR-F 合成样本",
    fixedEffects: [],
    clusterBy: [],
    inference: "经典同方差 AR-F",
    identification: "弱工具变量 95% 置信集",
    execution: {
      reads: [{ name: "a", inputName: "iv.csv" }],
      steps: [],
      data: "a",
      model: { engine: "killstata.ar_f@1", intercept: true, alpha: 0.05, instrument: "z", missing: "error" },
    },
  })
  const preview = await prepareDataChangePreview(w, spec, scope, runPythonExec)
  const decision = confirmMainSpec(w, scope.threadId, "arci-summary", spec, preview.binding)
  const run = await runManagedExecution(w, scope, decision.id, runPythonExec)

  expect(Object.isFrozen(run.resultSummary)).toBe(true)
  expect(run.resultSummary).toMatchObject({
    dependent: "y",
    nobs: 30,
    alpha: 0.05,
  })
  const rawRecord = JSON.parse(readFileSync(path.join(w.outputs, run.result.path), "utf8"))
  expect((run.resultSummary as any).confidenceSet).toEqual(rawRecord.confidenceSet)
}, 45_000)

test("第4项：堵死模型自填 acknowledgeSampleLoss，预览放行纯样本流失交人类确认，执行仍强阻断", async () => {
  // 1) 工具 Schema 不再暴露 acknowledgeSampleLoss
  expect(Object.hasOwn(executionPlanSchema.properties as Record<string, unknown>, "acknowledgeSampleLoss")).toBe(false)

  // 2) parseExecutionPlan(..., { allowModelAcknowledgeLoss: false }) 与 assertNoModelAcknowledgeSampleLoss 拒绝模型自填
  const baseSpec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    sample: "流失门禁",
    inference: "iid",
    identification: "流失测试",
  })
  const rawPlanWithTrue = {
    reads: [{ name: "a", inputName: "panel.csv" }],
    steps: [],
    data: "a",
    acknowledgeSampleLoss: true,
    model: { vcov: "iid" },
  }
  const rawPlanWithFalse = { ...rawPlanWithTrue, acknowledgeSampleLoss: false }
  expect(() => parseExecutionPlan(rawPlanWithTrue, baseSpec, { allowModelAcknowledgeLoss: false })).toThrow(/acknowledgeSampleLoss/)
  expect(() => parseExecutionPlan(rawPlanWithFalse, baseSpec, { allowModelAcknowledgeLoss: false })).toThrow(/acknowledgeSampleLoss/)
  expect(() => assertNoModelAcknowledgeSampleLoss({ ...baseSpec, execution: rawPlanWithTrue })).toThrow(/acknowledgeSampleLoss/)
  expect(() => assertNoModelAcknowledgeSampleLoss(rawPlanWithTrue)).toThrow(/acknowledgeSampleLoss/)
  // 默认模式仍兼容历史账本
  expect(parseExecutionPlan(rawPlanWithTrue, baseSpec).acknowledgeSampleLoss).toBe(true)
  // 正常不含 acknowledgeSampleLoss 的计划通过
  const cleanPlan = { reads: [{ name: "a", inputName: "panel.csv" }], steps: [], data: "a", model: { vcov: "iid" } }
  expect(() => assertNoModelAcknowledgeSampleLoss({ ...baseSpec, execution: cleanPlan })).not.toThrow()
  expect(parseExecutionPlan(cleanPlan, baseSpec, { allowModelAcknowledgeLoss: false }).acknowledgeSampleLoss).toBeUndefined()

  // 3) prepareDataChangePreview 对仅 excessive_sample_loss 不阻断预览生成，返回 blocked qualityGate 供人类确认；
  //    但 runManagedExecution 在未收到人类确认选项前依然强阻断！
  const { w, scope } = makeWorkspace("高流失预览与执行门禁")
  const csv = ["id,x,y"]
  for (let i = 1; i <= 20; i++) csv.push(`${i},${i},${2 * i + (i % 3)}`)
  writeFileSync(path.join(w.inputs, "loss.csv"), csv.join("\n") + "\n")

  // 仅保留 5/20 行（75% 流失 > 50%）
  const lossSpec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    sample: "高流失样本",
    inference: "iid",
    identification: "仅样本流失不阻断预览",
    execution: {
      reads: [{ name: "a", inputName: "loss.csv" }],
      steps: [{ kind: "filter", input: "a", output: "f", predicates: [{ column: "id", op: "le", value: 5 }] }],
      data: "f",
      model: { vcov: "iid" },
    },
  })

  // 默认选项（enforceQualityGate 默认开启）下：仅 excessive_sample_loss 不抛错，正常返回 qualityGate 供前端主规格卡高亮预警
  const preview = await prepareDataChangePreview(w, lossSpec, scope, runPythonExec)
  expect(preview.receipt.status).toBe("ready")
  expect(preview.qualityGate.status).toBe("blocked")
  expect(preview.qualityGate.blocked).toBe(true)
  expect(preview.qualityGate.checks.find(c => c.code === "excessive_sample_loss")?.status).toBe("blocked")

  // 执行阶段未传人工确认选项必须阻断（0 次 Python 执行）
  const decision = confirmMainSpec(w, scope.threadId, "human-pending", lossSpec, preview.binding)
  let execCalls = 0
  await expect(
    runManagedExecution(w, scope, decision.id, async (...args) => { execCalls++; return runPythonExec(...args) }),
  ).rejects.toMatchObject({ code: "run_invalid" })
  expect(execCalls).toBe(0)

  // 人类确认后由 Gateway 传 { acknowledgeSampleLoss: true } 放行
  const completed = await runManagedExecution(w, scope, decision.id, runPythonExec, undefined, { acknowledgeSampleLoss: true })
  expect(completed.status).toBe("completed")
  expect(completed.qualityGate.status).toBe("warning")
  expect(completed.qualityGate.acknowledged).toBe(true)

  // 4) 若同时存在硬阻断（如零样本），prepareDataChangePreview 仍必须立即阻断且不写 receipt
  const zeroSpec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    sample: "零样本硬阻断",
    inference: "iid",
    identification: "零样本阻断",
    execution: {
      reads: [{ name: "a", inputName: "loss.csv" }],
      steps: [{ kind: "filter", input: "a", output: "f", predicates: [{ column: "id", op: "gt", value: 999 }] }],
      data: "f",
      model: { vcov: "iid" },
    },
  })
  const beforeReceipts = readdirSync(path.join(w.codexHome, "harness-runs")).filter(id => existsSync(path.join(w.codexHome, "harness-runs", id, "preview.json")))
  await expect(prepareDataChangePreview(w, zeroSpec, scope, runPythonExec)).rejects.toMatchObject({ code: "preview_failed" })
  const afterReceipts = readdirSync(path.join(w.codexHome, "harness-runs")).filter(id => existsSync(path.join(w.codexHome, "harness-runs", id, "preview.json")))
  expect(afterReceipts).toEqual(beforeReceipts)
}, 60_000)
