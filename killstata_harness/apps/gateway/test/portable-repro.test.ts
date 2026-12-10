import { afterEach, expect, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import path from "node:path"
import { randomUUID, createHash } from "node:crypto"
import { unzipSync } from "fflate"
import { PORTABLE_REPRODUCTION_FILES } from "../../../packages/contract/src"
import { createDelivery } from "../src/delivery"
import { readCompletedManagedRun } from "../src/managed-run"
import { paths } from "../src/config"
import { actualCalls, policyDirectory, policyExec, policyManagedFixture } from "./fixtures/policy-v2"
import { cloneManagedFixture } from "./fixtures/managed-v2"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { captureThreadInstructions } from "../src/codex-home"
import { confirmMainSpec, parseMainSpec } from "../src/ledger"
import { prepareDataChangePreview } from "../src/data-changes"
import { runManagedExecution } from "../src/managed-run"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const harness = paths.harnessRoot
afterEach(() => { paths.harnessRoot = harness })
const hash = (raw: Buffer | Uint8Array) => createHash("sha256").update(raw).digest("hex")
const api = async () => { const file = path.resolve(import.meta.dir, "../src/portable-repro.ts"); expect(fs.existsSync(file)).toBe(true); return import(file) }
async function fixture(all = false) {
  const f = await policyManagedFixture(), receipt = readCompletedManagedRun(f.w, f.completed.runId)!
  const delivery = await createDelivery(f.w, f.threadId, { title: "完整复现测试", summary: "冻结来源边界", files: all ? receipt.artifacts.map(a => a.path) : [receipt.result.path], method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" } })
  if (process.env.KILLSTATA_PORTABLE_TEST_ASSET_ROOT) paths.harnessRoot = process.env.KILLSTATA_PORTABLE_TEST_ASSET_ROOT
  return { ...f, receipt, delivery, snapshot: path.join(f.w.inputs, ".ks-managed", receipt.runId), privateRoot: path.join(f.w.codexHome, "harness-runs", receipt.runId), manifest: path.join(f.w.deliveries, delivery.id + ".json") }
}
function inventory(root: string) {
  const files = new Map<string, string>()
  const visit = (directory: string) => { for (const name of fs.readdirSync(directory)) { const file = path.join(directory, name), st = fs.lstatSync(file); if (st.isDirectory()) visit(file); else files.set(path.relative(root, file), hash(fs.readFileSync(file))) } }
  visit(root); return files
}
function archive(value: { raw: Buffer }) { return Object.fromEntries(Object.entries(unzipSync(value.raw)).map(([key, raw]) => [key, Buffer.from(raw)])) }
function modify(file: string, value: Buffer | string) { fs.chmodSync(file, 0o600); fs.writeFileSync(file, value) }
function zipMetadata(raw: Buffer) {
  const end = raw.length - 22; expect(raw.readUInt32LE(end)).toBe(0x06054b50)
  const count = raw.readUInt16LE(end + 10); let offset = raw.readUInt32LE(end + 16); const names: string[] = []
  for (let i = 0; i < count; i++) {
    expect(raw.readUInt32LE(offset)).toBe(0x02014b50); expect(raw.readUInt16LE(offset + 4) >>> 8).toBe(3)
    expect(raw.readUInt16LE(offset + 8) & 1).toBe(0); expect([0, 8]).toContain(raw.readUInt16LE(offset + 10))
    expect(raw.readUInt16LE(offset + 12)).toBe(0); expect(raw.readUInt16LE(offset + 14)).toBe(33)
    expect(raw.readUInt32LE(offset + 38) >>> 16).toBe(0o100444)
    const length = raw.readUInt16LE(offset + 28), extra = raw.readUInt16LE(offset + 30), comment = raw.readUInt16LE(offset + 32)
    names.push(raw.subarray(offset + 46, offset + 46 + length).toString("utf8")); offset += 46 + length + extra + comment
  }
  expect(names).toEqual([...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))))
  return names
}

test("真实v2私有reader+真实发布：仅主JSON仍收齐四expected，重复同ZIP且所有原文件不变", async () => {
  const service = await api(), f = await fixture(), before = inventory(f.w.root), calls = actualCalls.python
  const first = service.buildManagedPortableBundle(f.w, f.delivery.id), second = service.buildManagedPortableBundle(f.w, f.delivery.id), entries = archive(first)
  expect(first.raw).toEqual(second.raw); expect(first.bytes).toBe(first.raw.length); expect(first.sha256).toBe(hash(first.raw)); expect(inventory(f.w.root)).toEqual(before)
  expect(zipMetadata(first.raw).sort()).toEqual(Object.keys(entries).sort())
  const manifest = JSON.parse(entries["manifest.json"]!.toString()), run = JSON.parse(entries["source/run.json"]!.toString())
  expect(manifest).toMatchObject({ schema: "killstata_portable_reproduction", version: 1, workspaceId: f.receipt.workspaceId, deliveryId: f.delivery.id, runId: f.receipt.runId, codeDigest: f.receipt.code.digest })
  expect(Object.keys(entries).sort()).toEqual(["manifest.json", ...manifest.files.map((file: any) => file.path)].sort())
  expect(manifest.expected.map((file: any) => file.path)).toEqual([...PORTABLE_REPRODUCTION_FILES])
  for (const file of manifest.files) { expect(file.bytes).toBe(entries[file.path]!.length); expect(file.sha256).toBe(hash(entries[file.path]!)) }
  for (const [i, name] of PORTABLE_REPRODUCTION_FILES.entries()) { expect(hash(entries["expected/" + name]!)).toBe(f.receipt.artifacts[i]!.sha256) }
  expect(entries["source/prepared.json"]!.equals(fs.readFileSync(path.join(f.snapshot, "manifest.json")))).toBe(true)
  expect(entries["source/code-manifest.json"]!.equals(fs.readFileSync(path.join(f.snapshot, "code/manifest.json")))).toBe(true)
  for (const item of f.receipt.prepared.inputs) expect(hash(entries["source/inputs/" + item.inputName]!)).toBe(item.sha256)
  for (const item of f.receipt.code.files) expect(hash(entries["source/code/" + item.path]!)).toBe(item.sha256)
  expect(run).toMatchObject({ schema: "killstata_portable_run", version: 1, specId: f.receipt.specId, executionBinding: f.receipt.executionBinding, environment: manifest.environment })
  expect(Object.keys(run.environment).sort()).toEqual(["numpy", "pandas", "pyfixest", "python", "scipy"])
  expect(run.workspaceRoot).toBeUndefined(); expect(run.observations).toBeUndefined(); expect(run.resultRecord).toBeUndefined()
  expect(Object.keys(entries).some(n => /codex-home|secrets|events|threads/.test(n))).toBe(false)
  expect(actualCalls.python).toBe(calls)
}, 30_000)

test("历史主规格仍可打包；live数据变化不借用，CSV优先已发布冻结否则只原repro", async () => {
  const service = await api(), f = await fixture(true)
  const first = service.buildManagedPortableBundle(f.w, f.delivery.id)
  for (const item of f.receipt.prepared.inputs) modify(path.join(f.w.inputs, item.inputName), "later live content")
  const ledger = path.join(f.w.root, "ledger", f.threadId + ".json"), rows = JSON.parse(fs.readFileSync(ledger, "utf8")), later = structuredClone(rows[0]); later.id = "1".repeat(16); later.at++; later.spec.sample = "后续不同方案"; fs.writeFileSync(ledger, JSON.stringify([...rows, later]))
  modify(path.join(f.w.repro, "managed-" + f.receipt.runId, "outputs/model.result.csv"), "later repro CSV")
  expect(service.buildManagedPortableBundle(f.w, f.delivery.id).raw).toEqual(first.raw)
  modify(path.join(f.w.deliveries, f.delivery.id, "files", f.receipt.artifacts[1]!.path), "bad frozen CSV")
  expect(() => service.buildManagedPortableBundle(f.w, f.delivery.id)).toThrow(service.PortableReproductionError)
}, 30_000)

test("复合包复用同一来源校验，不重新压缩也能拒绝后续来源变化", async () => {
  const service = await api(), f = await fixture(), bundle = service.buildManagedPortableBundle(f.w, f.delivery.id) as any
  expect(typeof bundle.assertCurrent).toBe("function")
  expect(() => bundle.assertCurrent()).not.toThrow()
  modify(f.manifest, JSON.stringify({ ...f.delivery, title: "later changed source" }))
  expect(() => bundle.assertCurrent()).toThrow(service.PortableReproductionError)
}, 30_000)

test("非受管/v1/错归属/坏主结果/重复JSON key在归档前拒绝", async () => {
  const service = await api()
  for (const kind of ["free", "v1", "thread", "run", "spec", "mainHash", "duplicate", "path", "caseAlias", "nfcAlias"] as const) {
    const f = await fixture(), d = structuredClone(f.delivery)
    if (kind === "free") delete (d.ledger as any).managed
    if (kind === "thread") d.threadId = randomUUID()
    if (kind === "run") d.ledger!.managed!.runId = randomUUID()
    if (kind === "spec") d.ledger!.mainSpecId = "0".repeat(16)
    if (kind === "mainHash") d.files[0]!.sha256 = "0".repeat(64)
    if (kind === "path") d.files[0]!.path = "../escape.json"
    if (kind === "caseAlias") d.files.push({ ...d.files[0]!, path: d.files[0]!.path.toUpperCase() })
    if (kind === "nfcAlias") d.files.push({ ...d.files[0]!, path: "extra/é.txt" }, { ...d.files[0]!, path: "extra/é.txt" })
    if (kind === "v1") { const file = path.join(f.privateRoot, "completed.json"), receipt = JSON.parse(fs.readFileSync(file, "utf8")); receipt.version = 1; modify(file, JSON.stringify(receipt)); fs.chmodSync(file, 0o600) }
    fs.writeFileSync(f.manifest, kind === "duplicate" ? JSON.stringify(d).replace('"id":', '"id":"x","id":') : JSON.stringify(d))
    expect(() => service.buildManagedPortableBundle(f.w, f.delivery.id)).toThrow(service.PortableReproductionError)
  }
}, 30_000)

test("固定input/code/preview/CSV/确认声明缺失或坏字节拒绝，无live补源", async () => {
  const service = await api()
  for (const kind of ["input", "code", "expectedPreview", "actualPreview", "csvMissing", "confirmation", "extra", "colon"] as const) {
    const f = await fixture()
    if (kind === "input") modify(path.join(f.snapshot, "inputs", f.receipt.prepared.inputs[0]!.inputName), "changed")
    if (kind === "code") modify(path.join(f.snapshot, "code", f.receipt.code.files[0]!.path), "changed")
    if (kind === "expectedPreview") modify(path.join(f.snapshot, "expected-preview.json"), "changed")
    if (kind === "actualPreview") modify(path.join(f.privateRoot, "data.preview.observed.json"), "changed")
    if (kind === "csvMissing") fs.renameSync(path.join(f.w.repro, "managed-" + f.receipt.runId, "outputs/model.result.csv"), path.join(f.w.repro, "saved.csv"))
    if (kind === "confirmation") { const file = path.join(f.privateRoot, "prepared.json"), prepared = JSON.parse(fs.readFileSync(file, "utf8")); prepared.inputs[0].confirmation = { sha256: "0".repeat(64), bytes: 1 }; modify(file, JSON.stringify(prepared) + "\n") }
    if (kind === "extra" || kind === "colon") fs.writeFileSync(path.join(f.snapshot, "inputs", kind === "colon" ? "bad:name.csv" : "unlisted-secret.txt"), "never include")
    expect(() => service.buildManagedPortableBundle(f.w, f.delivery.id)).toThrow(service.PortableReproductionError)
  }
}, 30_000)

test("文件/祖先链接、声明外容量和打包中改写或取消均拒绝；缺源不执行补齐", async () => {
  const service = await api()
  for (const kind of ["fileLink", "directoryLink", "limit", "cancel", "interpose"] as const) {
    const f = await fixture(), input = path.join(f.snapshot, "inputs", f.receipt.prepared.inputs[0]!.inputName), callsBefore = actualCalls.python
    if (kind === "fileLink") { fs.renameSync(input, input + ".saved"); fs.symlinkSync(input + ".saved", input) }
    if (kind === "directoryLink") { const dir = path.join(f.snapshot, "inputs"); fs.renameSync(dir, dir + ".saved"); fs.symlinkSync(dir + ".saved", dir) }
    if (kind === "limit") { fs.chmodSync(input, 0o600); fs.truncateSync(input, 300 * 1024 * 1024 + 1) }
    let calls = 0, changed = false
    const read = fs.readSync, open = fs.openSync; let selected = -1
    const opened = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => { const fd = (open as any)(file, ...args); if (file === input) selected = fd; return fd }) as any)
    const reading = spyOn(fs, "readSync").mockImplementation(((fd: any, ...args: any[]) => { const n = (read as any)(fd, ...args); if (kind === "interpose" && fd === selected && n && !changed) { changed = true; modify(input, Buffer.alloc(fs.statSync(input).size, 65)) }; return n }) as any)
    try { expect(() => service.buildManagedPortableBundle(f.w, f.delivery.id, () => kind !== "cancel" || ++calls < 5)).toThrow(service.PortableReproductionError) }
    finally { reading.mockRestore(); opened.mockRestore() }
    if (kind === "interpose") expect(changed).toBe(true)
    expect(actualCalls.python).toBe(callsBefore)
  }
}, 30_000)

async function confirmedFixture() {
  const reuse = process.env.KILLSTATA_PORTABLE_CONFIRMED_FIXTURE
  if (reuse) return cloneManagedFixture(JSON.parse(fs.readFileSync(reuse, "utf8"))) as { w: import("../src/workspaces").WorkspacePaths; completed: { runId: string }; scope: { threadId: string } }
  const previous = process.env.KILLSTATA_DATA_DIR; process.env.KILLSTATA_DATA_DIR = policyDirectory("portable-confirmed")
  try {
    const w = workspacePaths(createWorkspace("公开合成读取确认").id), threadId = randomUUID()
    bindThreadInstructions(w, threadId, captureThreadInstructions(w))
    const raw = "id,x,y\n" + Array.from({ length: 12 }, (_, i) => `${i},${i + 1},${2.5 * (i + 1) + (i % 3) / 10}`).join("\n") + "\n"
    fs.writeFileSync(path.join(w.inputs, "data.csv"), raw); fs.mkdirSync(path.join(w.inputs, ".ks-meta"), { recursive: true })
    fs.writeFileSync(path.join(w.inputs, ".ks-meta/data.csv.read.json"), JSON.stringify({ sha256: hash(Buffer.from(raw)), confirmedBy: "user" }))
    const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], controls: [], sample: "公开12行", fixedEffects: [], clusterBy: [], inference: "iid", identification: "只作工程校验", execution: { reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { vcov: "iid" } } })
    const scope = { threadId, turnId: randomUUID(), mode: "default" as const, modeDeveloperInstructionsSHA256: hash(Buffer.from("actual default turn")), isCurrent: () => true }
    const preview = await prepareDataChangePreview(w, spec, scope, policyExec), decision = confirmMainSpec(w, threadId, "unit user confirmation", spec, preview.binding), completed = await runManagedExecution(w, scope, decision.id, policyExec)
    return { w, completed, scope }
  } finally { if (previous === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = previous }
}

test("独立12行既有真实读取确认随原字节入包，缺确认明确拒绝且不补live文件", async () => {
  const service = await api(), f = await confirmedFixture(), receipt = readCompletedManagedRun(f.w, f.completed.runId)!
  const d = await createDelivery(f.w, receipt.threadId, { title: "读取确认复现", summary: "独立12行固定来源", files: [receipt.result.path], method: { kind: receipt.spec.fixedEffects.length ? "panel_fe" : "ols", implementation: "library", library: "pyfixest.feols" } })
  if (process.env.KILLSTATA_PORTABLE_TEST_ASSET_ROOT) paths.harnessRoot = process.env.KILLSTATA_PORTABLE_TEST_ASSET_ROOT
  const input = receipt.prepared.inputs.find(item => item.confirmation)!; expect(input).toBeDefined()
  expect(receipt.observations.fit.physical_count).toBe(12)
  const calls = actualCalls.python, entries = archive(service.buildManagedPortableBundle(f.w, d.id)), rel = ".ks-meta/" + input.inputName + ".read.json", file = path.join(f.w.inputs, ".ks-managed", receipt.runId, "inputs", rel)
  expect(entries["source/inputs/" + rel]!.equals(fs.readFileSync(file))).toBe(true); expect(hash(entries["source/inputs/" + rel]!)).toBe(input.confirmation!.sha256)
  fs.renameSync(file, file + ".saved"); expect(() => service.buildManagedPortableBundle(f.w, d.id)).toThrow(service.PortableReproductionError)
  expect(actualCalls.python).toBe(calls)
}, 30_000)

test("v3脚本复现透传外部PYTHONPATH扩展依赖、保持code/src优先并拒绝缺扩展包环境", async () => {
  const service = await api()
  const baseDir = policyDirectory("portable-script-pydeps")
  const previousData = process.env.KILLSTATA_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = path.join(baseDir, "data")
  fs.mkdirSync(process.env.KILLSTATA_DATA_DIR, { recursive: true })
  try {
    const w = workspacePaths(createWorkspace("脚本pydeps便携重放测试").id)
    const threadId = randomUUID(), deliveryId = randomUUID()
    const pydepsDir = path.join(baseDir, "pydeps")
    fs.mkdirSync(path.join(pydepsDir, "custom_econ_addon"), { recursive: true })
    fs.mkdirSync(path.join(pydepsDir, "custom_econ_addon-1.2.3.dist-info"), { recursive: true })
    fs.writeFileSync(path.join(pydepsDir, "custom_econ_addon/__init__.py"), "ADDON_VALUE = 42\n")
    fs.writeFileSync(path.join(pydepsDir, "custom_econ_addon-1.2.3.dist-info/METADATA"), "Metadata-Version: 2.1\nName: custom-econ-addon\nVersion: 1.2.3\n")
    // 故意在外部 pydeps 放入同名包陷阱，验证 code_dir/src 始终优先于外部 PYTHONPATH
    fs.mkdirSync(path.join(pydepsDir, "killstata_econometrics_engine"), { recursive: true })
    fs.writeFileSync(path.join(pydepsDir, "killstata_econometrics_engine/__init__.py"), 'raise RuntimeError("external PYTHONPATH shadowed code_dir/src")\n')

    const dataBytes = Buffer.from("id,x,y\n1,2,5\n2,4,9\n")
    fs.writeFileSync(path.join(w.inputs, "data.csv"), dataBytes)

    const analysisPy = Buffer.from(
      [
        "import json",
        "from pathlib import Path",
        "import custom_econ_addon",
        "import killstata_econometrics_engine as eng",
        "",
        'lines = Path("../inputs/data.csv").read_text(encoding="utf-8").splitlines()',
        'payload = {"rows": len(lines) - 1, "addon": custom_econ_addon.ADDON_VALUE, "has_engine": hasattr(eng, "__file__")}',
        'Path("result.json").write_text(json.dumps(payload, sort_keys=True) + "\\n", encoding="utf-8")',
        'Path("sample_flow.json").write_text(json.dumps({"rows": len(lines) - 1}, sort_keys=True) + "\\n", encoding="utf-8")',
        "",
      ].join("\n"),
    )
    const frozenDir = path.join(w.deliveries, deliveryId, "files")
    fs.mkdirSync(frozenDir, { recursive: true })
    fs.writeFileSync(path.join(frozenDir, "analysis.py"), analysisPy)
    fs.writeFileSync(path.join(w.outputs, "analysis.py"), analysisPy)

    const pre = spawnSync(paths.python, ["analysis.py"], {
      cwd: w.outputs,
      env: { PATH: process.env.PATH ?? "", PYTHONPATH: [path.join(paths.engine, "src"), pydepsDir].join(path.delimiter) },
      encoding: "utf8",
      timeout: 30_000,
    })
    expect(pre.status, pre.stderr).toBe(0)
    const resultBytes = fs.readFileSync(path.join(w.outputs, "result.json"))
    const flowBytes = fs.readFileSync(path.join(w.outputs, "sample_flow.json"))
    expect(JSON.parse(resultBytes.toString("utf8"))).toEqual({ addon: 42, has_engine: true, rows: 2 })
    fs.writeFileSync(path.join(frozenDir, "result.json"), resultBytes)
    fs.writeFileSync(path.join(frozenDir, "sample_flow.json"), flowBytes)

    fs.writeFileSync(
      path.join(w.deliveries, deliveryId + ".json"),
      JSON.stringify({
        id: deliveryId,
        threadId,
        provenance: "script_reproduced",
        entrypoint: "analysis.py",
        reproduction: {
          status: "reproduced",
          files: [
            { path: "result.json", result: "match" },
            { path: "sample_flow.json", result: "match" },
          ],
        },
        files: [
          { path: "analysis.py", sha256: hash(analysisPy), size: analysisPy.length, role: "code" },
          { path: "result.json", sha256: hash(resultBytes), size: resultBytes.length, role: "result" },
          { path: "sample_flow.json", sha256: hash(flowBytes), size: flowBytes.length, role: "result" },
        ],
        inputs: [{ path: "data.csv", sha256: hash(dataBytes), size: dataBytes.length }],
        environment: { "ext:custom-econ-addon": "1.2.3" },
      }),
    )

    const bundle = service.buildScriptPortableBundle(w, deliveryId)
    const zipPath = path.join(baseDir, "package.zip")
    fs.writeFileSync(zipPath, bundle.raw)

    // 1. 缺少 ext:* 扩展包时必须保持 environment_mismatch 拒收
    const cleanEnv = { PATH: process.env.PATH ?? "" }
    const outMissing = path.join(baseDir, "replay-missing-ext")
    const resMissing = spawnSync(paths.python, [zipPath, "--output", outMissing], {
      cwd: baseDir,
      env: cleanEnv,
      encoding: "utf8",
      timeout: 60_000,
    })
    expect(resMissing.status).not.toBe(0)
    expect(JSON.parse(resMissing.stdout)).toMatchObject({ status: "failed", reason: "environment_mismatch" })

    // 2. 传入含空项、空格、重复项的 PYTHONPATH 时：严格匹配且 code_dir/src 优先于外部陷阱
    const outWithExt = path.join(baseDir, "replay-with-ext")
    const noisyPythonPath = [
      "",
      "  ",
      ` ${pydepsDir} `,
      pydepsDir,
      "",
    ].join(path.delimiter)
    const resPass = spawnSync(paths.python, [zipPath, "--output", outWithExt], {
      cwd: baseDir,
      env: { ...cleanEnv, PYTHONPATH: noisyPythonPath },
      encoding: "utf8",
      timeout: 60_000,
    })
    expect(resPass.status, `stdout=${resPass.stdout}\nstderr=${resPass.stderr}`).toBe(0)
    const passJson = JSON.parse(resPass.stdout)
    expect(passJson).toMatchObject({
      status: "strict_bytes_match",
      reason: "script_expected_artifacts_match",
      environment: { extensions: { "custom-econ-addon": "1.2.3" } },
    })

    // 3. 验证 _script_pythonpath 始终将 code_dir/src 置于首位并去重/剔除自身与空项
    const codeSrc = path.join(baseDir, "code", "src")
    const helperCheck = spawnSync(
      paths.python,
      [
        "-c",
        [
          "import importlib.util, os, sys",
          `spec = importlib.util.spec_from_file_location("portable_repro_unit", ${JSON.stringify(path.join(paths.harnessRoot, "config/portable-repro.py"))})`,
          "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)",
          `got = mod._script_pythonpath(sys.argv[1]).split(os.pathsep)`,
          "assert got == [sys.argv[1], sys.argv[2], sys.argv[3]], got",
        ].join("; "),
        codeSrc,
        pydepsDir,
        path.join(baseDir, "extra"),
      ],
      {
        cwd: baseDir,
        env: {
          ...cleanEnv,
          PYTHONPATH: ["", codeSrc + path.sep, ` ${pydepsDir} `, pydepsDir, path.join(baseDir, "extra"), " "].join(path.delimiter),
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    )
    expect(helperCheck.status, helperCheck.stderr).toBe(0)
  } finally {
    if (previousData === undefined) delete process.env.KILLSTATA_DATA_DIR
    else process.env.KILLSTATA_DATA_DIR = previousData
  }
}, 60_000)
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
