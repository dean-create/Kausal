// 交付核对与复现必须消费同一份冻结文件；真实文件改写、真实本地 Python，不调用模型。
import { afterAll, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { createDelivery, deliveryById, snapshotFile } from "../src/delivery"
import { assessDelivery } from "../src/ledger"
import { assessManagedDelivery } from "../src/managed-delivery"
import { actualCalls, policyDirectory, policyExec, policyManagedFixture } from "./fixtures/policy-v2"
import { paths } from "../src/config"
import * as repro from "../src/repro"
import type { Exec } from "../src/repro"
import type { WorkspacePaths } from "../src/workspaces"

const THREAD = "12345678-abcd-1234-abcd-123456789abc"
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
function fixture(): WorkspacePaths {
  const root = policyDirectory("snapshot")
  const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const dir of [w.inputs, w.outputs, w.deliveries, w.repro]) fs.mkdirSync(dir)
  return w
}
const write = (w: WorkspacePaths, rel: string, value: string | Buffer) => { const f = path.join(w.outputs, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); if (fs.existsSync(f)) fs.chmodSync(f, 0o600); fs.writeFileSync(f, value) }
const args = (files: string[], extra: object = {}) => ({ title: "交付", summary: "本次文件", files, ...extra })
const environment = spyOn(repro, "environmentInfo").mockReturnValue({ fixture: "metadata-only-stub" })
afterAll(() => { environment.mockRestore(); console.log(JSON.stringify({ test: "delivery-snapshot", actualCalls })) })

test("真实v2核对冻结A后live改为B，清单和原工作区账本仍绑定A", async () => {
  const f = await policyManagedFixture(), w = f.w, main = f.completed.result.path, read = fs.readFileSync
  const original = read(path.join(w.outputs, main)), later = JSON.parse(original.toString()); later.dependent = "z"
  let assessed = ""
  const intercept = spyOn(fs, "readFileSync").mockImplementation(((file: any, ...rest: any[]) => {
    const value = (read as any)(file, ...rest)
    if (!assessed && typeof file === "string" && file.startsWith(w.deliveries + path.sep) && file.endsWith(main)) { assessed = file; write(w, main, JSON.stringify(later)) }
    return value
  }) as any)
  let d
  try { d = await createDelivery(w, f.threadId, args([main], { method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" } })) }
  finally { intercept.mockRestore() }
  expect(assessed).toBe(path.join(w.deliveries, d.id, "files", main))
  expect(read(snapshotFile(w, d, main))).toEqual(original)
  expect(JSON.parse(read(path.join(w.outputs, main), "utf8")).dependent).toBe("z")
  expect(d.ledger!.mainSpecId).toBe(f.decision.id)
  expect(d.ledger!.checks.find(c => c.name === "result_matches_main_spec")?.ok).toBe(true)
  expect(d.ledger!.managed!.checks.every(c => c.status === "matched")).toBe(true)
  expect(d.files.find(file => file.path === main)?.sha256).toBe(hash(original))
})

test("冻结代码A后live改B：默认实际Python，冻结复用仅校重放和哈希合同", async () => {
  const w = fixture(), mkdir = fs.mkdirSync
  const entry = (v: string) => `from helper import VALUE\nopen('result.txt', 'w').write('entry=${v};support=' + VALUE)\n`
  write(w, "run.py", entry("A")); write(w, "helper.py", "VALUE = 'A'\n"); write(w, "result.txt", "entry=A;support=A")
  let changed = false, actualEntry = "", actualSupport = "", actualOutput = ""
  const intercept = spyOn(fs, "mkdirSync").mockImplementation(((dir: any, ...rest: any[]) => {
    const value = (mkdir as any)(dir, ...rest)
    if (!changed && typeof dir === "string" && dir.startsWith(w.repro + path.sep) && dir.endsWith(path.sep + "outputs")) {
      changed = true; write(w, "run.py", entry("B")); write(w, "helper.py", "VALUE = 'B'\n")
    }
    return value
  }) as any)
  const exec: Exec = async (command, cwd) => {
    actualEntry = fs.readFileSync(path.join(cwd, "run.py"), "utf8"); actualSupport = fs.readFileSync(path.join(cwd, "helper.py"), "utf8")
    const reuse = process.env.KILLSTATA_POLICY_SNAPSHOT_REPLAY_FIXTURE
    if (reuse) {
      const saved = JSON.parse(fs.readFileSync(reuse, "utf8"))
      expect(actualEntry).toBe(saved.entry); expect(actualSupport).toBe(saved.support)
      fs.writeFileSync(path.join(cwd, "result.txt"), saved.output)
      actualOutput = saved.output
      return { exitCode: 0, stdout: "frozen replay fixture", stderr: "", timedOut: false }
    }
    const r = await policyExec(command, cwd, { PATH: path.dirname(paths.python) + ":/usr/bin:/bin", PYTHONPATH: path.join(paths.engine, "src"), PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0", MPLBACKEND: "Agg" }, 10_000, "plainReplay")
    expect(r.exitCode).toBe(0)
    actualOutput = fs.readFileSync(path.join(cwd, "result.txt"), "utf8")
    const index = path.join(policyDirectory("snapshot-replay-frozen"), "index.json")
    fs.writeFileSync(index, JSON.stringify({ entry: actualEntry, support: actualSupport, output: actualOutput }) + "\n", { flag: "wx" })
    console.log(JSON.stringify({ policySnapshotReplayFixture: index }))
    return r
  }
  let d
  try { d = await createDelivery(w, THREAD, args(["result.txt"], { entrypoint: "run.py", support: ["helper.py"] }), exec) }
  finally { intercept.mockRestore() }
  expect(changed).toBe(true)
  expect(actualOutput).toBe("entry=A;support=A")
  expect(actualEntry).toBe(entry("A")); expect(actualSupport).toBe("VALUE = 'A'\n")
  expect(fs.readFileSync(snapshotFile(w, d, "run.py"), "utf8")).toBe(actualEntry)
  expect(d.reproduction.status).toBe("reproduced")
  expect(deliveryById(w, d.id)?.reproduction.status).toBe("reproduced")
})

test("真实v2冻结错误规格后live改回正确仍拒绝，过程错误定位保留", async () => {
  const f = await policyManagedFixture(), w = f.w, main = f.completed.result.path, read = fs.readFileSync
  const original = read(path.join(w.outputs, main)), bad = JSON.parse(original.toString()); bad.dependent = "z"
  const method = { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" }
  const good = await createDelivery(w, f.threadId, args([main], { method })), before = fs.readdirSync(w.deliveries).sort()
  expect(good.ledger!.managed!.checks.every(c => c.status === "matched")).toBe(true)
  write(w, main, JSON.stringify(bad))
  const process = assessDelivery(w, f.threadId, { title: "过程核对", summary: "估计结果", method }, [main])
  expect(process.ledger.checks.find(c => c.name === "result_matches_main_spec")?.ok).toBe(false)
  expect(process.problems.join(" ")).toContain("没有与已确认主规格对上的模型")
  let assessed = "", sourceCheck = ""
  const intercept = spyOn(fs, "readFileSync").mockImplementation(((file: any, ...rest: any[]) => {
    const value = (read as any)(file, ...rest)
    if (!assessed && typeof file === "string" && file.startsWith(w.deliveries + path.sep) && file.endsWith(main)) {
      assessed = file; write(w, main, original)
      const root = file.slice(0, -(main.length + 1)), strict = assessManagedDelivery(w, root, f.threadId, [main])
      sourceCheck = strict.checks.find(c => c.name === "result_roles")!.status
      expect(strict.checks.find(c => c.name === "private_completed_run")?.status).toBe("matched")
      expect(strict.checks.find(c => c.name === "data_change_preview")?.status).toBe("matched")
    }
    return value
  }) as any)
  try { await expect(createDelivery(w, f.threadId, args([main], { method }))).rejects.toThrow("受管来源存在未知或错配") }
  finally { intercept.mockRestore() }
  expect(assessed).toBeTruthy(); expect(sourceCheck).toBe("mismatched")
  expect(fs.readdirSync(w.deliveries).sort()).toEqual(before)
  expect(read(path.join(w.outputs, main))).toEqual(original)
  expect(read(snapshotFile(w, good, main))).toEqual(original)
})

test("普通大文件、空文件逐字节冻结，hash和size对应实际写入的字节", async () => {
  const w = fixture(), data = Buffer.alloc(2 * 1024 * 1024 + 79)
  for (let i = 0; i < data.length; i++) data[i] = i % 251
  write(w, "nested/data.bin", data); write(w, "empty.bin", "")
  const d = await createDelivery(w, THREAD, args(["nested/data.bin", "empty.bin"]))
  for (const file of d.files) {
    const bytes = fs.readFileSync(snapshotFile(w, d, file.path))
    expect(file.size).toBe(bytes.length); expect(file.sha256).toBe(hash(bytes))
  }
  expect(fs.readFileSync(snapshotFile(w, d, "nested/data.bin"))).toEqual(data)
  expect(d.reproduction.status).toBe("not_requested"); expect(d.verification).toBe("unverified")
})

test("路径穿越、链接、目录与缺文件真实拒绝，旧交付和原输入保留", async () => {
  const w = fixture(); write(w, "old.txt", "旧过程文件")
  const old = await createDelivery(w, THREAD, args(["old.txt"])), before = fs.readdirSync(w.deliveries).sort()
  const input = path.join(w.inputs, "data.csv"); fs.writeFileSync(input, "x\n1\n")
  fs.symlinkSync(input, path.join(w.outputs, "linked.csv")); fs.symlinkSync(w.inputs, path.join(w.outputs, "linked-dir"))
  fs.mkdirSync(path.join(w.outputs, "directory"))
  for (const rel of ["../inputs/data.csv", input, "linked.csv", "linked-dir/data.csv", "directory", "missing.bin"]) {
    await expect(createDelivery(w, THREAD, args([rel]))).rejects.toThrow()
    expect(fs.readdirSync(w.deliveries).sort()).toEqual(before)
  }
  expect(fs.readFileSync(input, "utf8")).toBe("x\n1\n")
  expect(fs.readFileSync(snapshotFile(w, old, "old.txt"), "utf8")).toBe("旧过程文件")
})

test("读取中的同尺寸改写、替换、文件/祖先链接均拒绝，只清本次失败目录", async () => {
  for (const kind of ["overwrite", "replace", "link", "ancestor"]) {
    const w = fixture(); write(w, "old.txt", "旧过程文件")
    const old = await createDelivery(w, THREAD, args(["old.txt"])), before = fs.readdirSync(w.deliveries).sort()
    const manifest = fs.readFileSync(path.join(w.deliveries, old.id + ".json"))
    write(w, "nested/data.bin", Buffer.alloc(128 * 1024 + 3, 65))
    const live = path.join(w.outputs, "nested/data.bin"), outside = path.join(w.root, "outside")
    fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "data.bin"), "外部原文件")
    const open = fs.openSync, read = fs.readSync; let fd = -1, changed = false
    const opened = spyOn(fs, "openSync").mockImplementation(((file: any, ...rest: any[]) => {
      const value = (open as any)(file, ...rest); if (file === live) fd = value; return value
    }) as any)
    const reading = spyOn(fs, "readSync").mockImplementation(((input: any, ...rest: any[]) => {
      const n = (read as any)(input, ...rest)
      if (input === fd && n && !changed) {
        changed = true
        if (kind === "overwrite") fs.writeFileSync(live, Buffer.alloc(128 * 1024 + 3, 66))
        else if (kind === "ancestor") { fs.renameSync(path.dirname(live), path.dirname(live) + ".kept"); fs.symlinkSync(outside, path.dirname(live)) }
        else {
          fs.renameSync(live, live + ".kept")
          if (kind === "link") fs.symlinkSync(path.join(outside, "data.bin"), live)
          else fs.writeFileSync(live, Buffer.alloc(128 * 1024 + 3, 66))
        }
      }
      return n
    }) as any)
    try { await expect(createDelivery(w, THREAD, args(["nested/data.bin"]))).rejects.toThrow() }
    finally { reading.mockRestore(); opened.mockRestore() }
    expect(changed).toBe(true); expect(fs.readdirSync(w.deliveries).sort()).toEqual(before)
    expect(fs.existsSync(live)).toBe(true)
    expect(fs.readFileSync(path.join(outside, "data.bin"), "utf8")).toBe("外部原文件")
    expect(fs.readFileSync(path.join(w.deliveries, old.id + ".json"))).toEqual(manifest)
    expect(fs.readFileSync(snapshotFile(w, old, "old.txt"), "utf8")).toBe("旧过程文件")
  }
})

test("冻结程序被篡改时不执行，拒绝交付且保留live过程文件", async () => {
  const w = fixture(), mkdir = fs.mkdirSync
  write(w, "run.py", "open('result.txt','w').write('A')\n"); write(w, "result.txt", "A")
  let changed = false, executions = 0
  const intercept = spyOn(fs, "mkdirSync").mockImplementation(((dir: any, ...rest: any[]) => {
    const value = (mkdir as any)(dir, ...rest)
    if (!changed && typeof dir === "string" && dir.startsWith(w.repro + path.sep) && dir.endsWith(path.sep + "outputs")) {
      changed = true
      const id = path.basename(path.dirname(dir)); fs.writeFileSync(path.join(w.deliveries, id, "files/run.py"), "raise RuntimeError('B')\n")
    }
    return value
  }) as any)
  try { await expect(createDelivery(w, THREAD, args(["result.txt"], { entrypoint: "run.py" }), async () => { executions++; throw new Error("不能执行") })).rejects.toThrow("交付程序快照已变化") }
  finally { intercept.mockRestore() }
  expect(changed).toBe(true); expect(executions).toBe(0); expect(fs.readdirSync(w.deliveries)).toEqual([])
  expect(fs.readFileSync(path.join(w.outputs, "result.txt"), "utf8")).toBe("A")
})

test("冻结写入和最后发布失败均保原交付、保原过程文件", async () => {
  for (const failure of ["write", "publish"]) {
    const w = fixture(); write(w, "old.txt", "旧过程文件")
    const old = await createDelivery(w, THREAD, args(["old.txt"])), before = fs.readdirSync(w.deliveries).sort()
    write(w, "new.txt", "本次过程文件")
    const intercept = failure === "write" ? spyOn(fs, "writeSync").mockImplementation(() => { throw new Error("模拟写入失败") }) : spyOn(fs, "linkSync").mockImplementation(() => { throw new Error("模拟发布失败") })
    try { await expect(createDelivery(w, THREAD, args(["new.txt"]))).rejects.toThrow("模拟") }
    finally { intercept.mockRestore() }
    expect(fs.readdirSync(w.deliveries).sort()).toEqual(before)
    expect(deliveryById(w, old.id)?.id).toBe(old.id)
    expect(fs.readFileSync(snapshotFile(w, old, "old.txt"), "utf8")).toBe("旧过程文件")
    expect(fs.readFileSync(path.join(w.outputs, "new.txt"), "utf8")).toBe("本次过程文件")
  }
})
