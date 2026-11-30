// 从已核私有固定事实克隆重放；不执行模型entry/support，不签发新完成回执。
import { createHash } from "node:crypto"
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { SAFE_READ_OPEN_FLAGS, safeRmSync } from "./lib/file-safety"
import type { DeliveryFile, Reproduction } from "../../../packages/contract/src"
import { paths } from "./config"
import { copyOutputSnapshot } from "./delivery"
import { readCompletedManagedRun } from "./managed-run"
import { redact } from "./redact"
import { NOTE, type Exec } from "./repro"
import type { WorkspacePaths } from "./workspaces"

const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
function need(condition: unknown): asserts condition { if (!condition) throw new Error("固定重放事实或作用域无效") }
function directories(directory: string) {
  let current = path.parse(directory).root; const identities: { path: string; dev: number; ino: number }[] = []
  const remember = () => { const s = lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); identities.push({ path: current, dev: s.dev, ino: s.ino }) }
  remember()
  for (const name of directory.slice(current.length).split(path.sep).filter(Boolean)) { current = path.join(current, name); remember() }
  return identities
}
function inspect(file: string, metadata = false) {
  directories(path.dirname(file)); const before = lstatSync(file)
  need(before.isFile() && !before.isSymbolicLink() && Number.isSafeInteger(before.size) && before.size >= 0 && (!metadata || before.size <= 2 * 1024 * 1024))
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)))
    const hash = createHash("sha256"), buffer = Buffer.alloc(64 * 1024), parts: Buffer[] = []; let bytes = 0, n
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) { bytes += n; need(bytes <= before.size); hash.update(buffer.subarray(0, n)); if (metadata) parts.push(Buffer.from(buffer.subarray(0, n))) }
    directories(path.dirname(file)); need(bytes === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)))
    return { sha256: hash.digest("hex"), bytes, raw: Buffer.concat(parts) }
  } finally { closeSync(fd) }
}
function listing(root: string) {
  const files: string[] = []; let seen = 0
  const walk = (directory: string, depth: number) => {
    need(depth <= 16); directories(directory)
    for (const name of readdirSync(directory)) {
      need(++seen <= 4096); const file = path.join(directory, name), stat = lstatSync(file)
      need(!stat.isSymbolicLink())
      if (stat.isDirectory()) walk(file, depth + 1)
      else { need(stat.isFile()); files.push(path.relative(root, file).split(path.sep).join("/")) }
    }
  }
  walk(root, 0); return files.sort()
}

export async function reproduceManaged(w: WorkspacePaths, deliveryId: string, runId: string, files: DeliveryFile[], exec: Exec, isCurrent: () => boolean = () => true): Promise<Reproduction> {
  const started = Date.now(), base = { note: NOTE, entrypoint: "killstata_econometrics_engine.managed_execution" }
  let result: Reproduction = { ...base, status: "failed", reason: "固定重放未成功，旧运行和产物保留。", files: [] }
  let owned: { path: string; dev: number; ino: number; ancestors: ReturnType<typeof directories> } | undefined
  const scope = () => need(isCurrent() === true)
  const ownership = () => {
    const value = owned; need(value && same(directories(path.dirname(value.path)), value.ancestors))
    const current = lstatSync(value.path); need(current.isDirectory() && !current.isSymbolicLink() && current.dev === value.dev && current.ino === value.ino)
  }
  try {
    scope(); need(uuid(deliveryId) && uuid(runId) && Array.isArray(files) && files.length <= 100)
    const receipt = readCompletedManagedRun(w, runId); need(receipt)
    const canonical = new Map(receipt.artifacts.map(item => [item.path, item])), selected: (typeof receipt.artifacts[number] | undefined)[] = []
    const names = new Set<string>()
    for (const file of files) {
      need(file && typeof file.path === "string" && !!file.path && !path.isAbsolute(file.path) && !/[\x00-\x1f\x7f\\]/.test(file.path)
        && file.path.split("/").every(part => part && part !== "." && part !== "..") && !names.has(file.path)
        && Number.isSafeInteger(file.size) && file.size >= 0 && digest(file.sha256) && ["result", "code"].includes(file.role))
      names.add(file.path)
      const expected = canonical.get(file.path)
      if (expected) selected.push(expected)
      else { const aliases = receipt.artifacts.filter(item => item.sha256 === file.sha256 && item.bytes === file.size); selected.push(aliases.length === 1 ? aliases[0] : undefined) }
    }
    const wrong = files.some((file, i) => canonical.has(file.path) && (selected[i]!.sha256 !== file.sha256 || selected[i]!.bytes !== file.size))
    if (wrong) return { ...base, status: "mismatch", reason: "交付中的受管标准路径字节与私有固定产物不同。", files: files.map((file, i) => ({ path: file.path,
      result: canonical.has(file.path) && (selected[i]!.sha256 !== file.sha256 || selected[i]!.bytes !== file.size) ? "mismatch" : "unchecked" })) }
    if (!selected.some(Boolean)) return { ...base, status: "not_comparable", reason: "没有可定位的受管固定产物；其他文件未重新生成。", files: files.map(file => ({ path: file.path, result: "unchecked" })) }
    const original = path.join(w.inputs, ".ks-managed", runId), replay = path.join(w.repro, "managed-replay-" + deliveryId)
    need(w.repro === path.join(w.root, "repro")); const ancestors = directories(w.repro); mkdirSync(replay, { mode: 0o700 })
    const identity = lstatSync(replay); owned = { path: replay, dev: identity.dev, ino: identity.ino, ancestors }
    const cloneRoot = path.join(replay, receipt.workspaceId), snapshot = path.join(cloneRoot, "inputs", ".ks-managed", runId)
    const inputRoot = path.join(snapshot, "inputs"), codeRoot = path.join(snapshot, "code"), repro = path.join(cloneRoot, "repro")
    for (const directory of [inputRoot, codeRoot, repro]) mkdirSync(directory, { recursive: true, mode: 0o700 })
    const expectedCopies: { file: string; sha256: string; bytes: number }[] = [], inputFiles: string[] = []
    const copy = (source: string, rel: string, destination: string, expected: { sha256: string; bytes: number }) => {
      directories(source); directories(path.dirname(destination)); const copied = copyOutputSnapshot({ ...w, outputs: source }, rel, destination)
      need(copied.sha256 === expected.sha256 && copied.size === expected.bytes); expectedCopies.push({ file: destination, ...expected })
    }
    for (const input of receipt.prepared.inputs) {
      inputFiles.push(input.inputName); copy(path.join(original, "inputs"), input.inputName, path.join(inputRoot, input.inputName), input)
      if (input.confirmation) {
        const relative = ".ks-meta/" + input.inputName + ".read.json"; mkdirSync(path.join(inputRoot, ".ks-meta"), { recursive: true, mode: 0o700 })
        inputFiles.push(relative); copy(path.join(original, "inputs"), relative, path.join(inputRoot, relative), input.confirmation)
      }
    }
    for (const file of receipt.code.files) { mkdirSync(path.dirname(path.join(codeRoot, file.path)), { recursive: true, mode: 0o700 }); copy(path.join(original, "code"), file.path, path.join(codeRoot, file.path), file) }
    const execution = inspect(path.join(original, "execution.json"), true); need(execution.sha256 === receipt.executionSHA256)
    const executionFile = path.join(snapshot, "execution.json"); writeFileSync(executionFile, execution.raw, { flag: "wx", mode: 0o444 }); chmodSync(executionFile, 0o444); expectedCopies.push({ file: executionFile, sha256: execution.sha256, bytes: execution.bytes })
    if (receipt.version === 2 || receipt.version === 3) {
      const expectedFile = path.join(snapshot, "expected-preview.json")
      copy(original, "expected-preview.json", expectedFile, receipt.preview.expected)
      chmodSync(expectedFile, 0o444)
    }
    const manifest = Buffer.from(JSON.stringify({ ...receipt.prepared, workspaceRoot: cloneRoot }) + "\n"), manifestFile = path.join(snapshot, "manifest.json")
    writeFileSync(manifestFile, manifest, { flag: "wx", mode: 0o444 }); chmodSync(manifestFile, 0o444); expectedCopies.push({ file: manifestFile, sha256: createHash("sha256").update(manifest).digest("hex"), bytes: manifest.length })
    const check = () => {
      ownership(); scope(); need(same(readCompletedManagedRun(w, runId), receipt))
      for (const file of expectedCopies) { const actual = inspect(file.file); need(actual.sha256 === file.sha256 && actual.bytes === file.bytes) }
      need(same(listing(inputRoot), inputFiles.sort()) && same(listing(codeRoot), receipt.code.files.map(file => file.path).sort()))
    }
    check()
    const output = path.join(repro, "managed-" + runId, "outputs")
    const response = await exec([paths.python, "-P", "-m", "killstata_econometrics_engine.managed_execution", "--manifest", executionFile, "--output", output], repro, 600_000,
      { PYTHONPATH: path.join(codeRoot, "src"), PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0" })
    result = { ...result, exitCode: response.exitCode, stderrTail: redact(response.stderr.slice(-1500)) }; check()
    if (response.timedOut || response.exitCode !== 0) result.reason = response.timedOut ? "固定重放超时，没有生成成功结论。" : "固定入口非零退出，没有生成成功结论。"
    else {
      if (receipt.version === 2 || receipt.version === 3) {
        const actual = inspect(path.join(output, "data.preview.observed.json"))
        need(actual.sha256 === receipt.preview.observed.sha256 && actual.bytes === receipt.preview.observed.bytes)
      }
      if(receipt.version === 3) for(const expected of receipt.artifacts) {
        const actual=inspect(path.join(output,path.basename(expected.path)))
        need(actual.sha256===expected.sha256 && actual.bytes===expected.bytes)
      }
      result.files = files.map((file, i) => {
        const expected = selected[i]
        if (!expected) return { path: file.path, result: "unchecked", note: "非受管固定产物，未声明已重新生成。" }
        try {
          const actual = inspect(path.join(output, path.basename(expected.path)))
          return { path: file.path, result: actual.sha256 === expected.sha256 && actual.bytes === expected.bytes ? "match" : "mismatch" }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: file.path, result: "missing" }
          throw error
        }
      })
      const bad = result.files.some(file => file.result === "mismatch" || file.result === "missing"), unknown = result.files.some(file => file.result === "unchecked")
      result.status = bad ? "mismatch" : unknown ? "not_comparable" : "reproduced"
      result.reason = bad ? "受管产物缺失或与私有固定字节不同。" : unknown ? "已知受管产物一致，其余文件未重新生成。" : "本次受管产物与私有固定字节全部一致。"
      check()
    }
  } catch { result.status = "failed"; result.reason = "固定重放的来源、副本或作用域无效；没有成功结论。" }
  finally {
    if (owned) {
      try { ownership(); safeRmSync(owned.path, { recursive: true }) }
      catch { result.status = "failed"; result.reason = "重放目录身份发生变化，未清理其它位置，也没有成功结论。" }
    }
    result.durationMs = Date.now() - started
  }
  return result
}
