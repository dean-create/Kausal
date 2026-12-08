// 从历史私有完成事实生成固定字节包；只读归档，不重新执行或签发研究完成。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { Zip, ZipDeflate, zipSync, type Zippable } from "fflate"
import { PORTABLE_REPRODUCTION_FILES, type PortableReproductionManifest, type PortableReproductionRun, type PortableScriptReproductionManifest } from "../../../packages/contract/src"
import { paths } from "./config"
import { readCompletedManagedRun } from "./managed-run"
import { inventoryManagedCode, MAX_MANAGED_CODE_FILES, MAX_MANAGED_CODE_FILE_BYTES, MAX_MANAGED_CODE_TOTAL_BYTES } from "./managed-code"
import { SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import { readWorkspaceSourceDir, type WorkspacePaths } from "./workspaces"

const LIMIT = 300 * 1024 * 1024, META = 2 * 1024 * 1024, BLOB = 64 * 1024 * 1024
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
type Code = "portable_unavailable" | "portable_changed" | "portable_limit" | "portable_cancelled"
export class PortableReproductionError extends Error {
  readonly status: number
  constructor(readonly code: Code) {
    super(({ portable_unavailable: "该交付缺少完整复现来源，旧文件下载仍可使用。", portable_changed: "复现包来源、路径或字节已变化，未生成完整包。", portable_limit: "复现包超过文件数量或容量限制。", portable_cancelled: "复现包生成已取消。" })[code])
    this.status = code === "portable_limit" ? 413 : 409
  }
}
function need(value: unknown, code: Code = "portable_changed"): asserts value { if (!value) throw new PortableReproductionError(code) }
const sha = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const order = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
// JS没有casefold：采用更保守的Unicode大小写冲突键，额外拒少量合法名字，不改原名。
const collisionKey = (value: string) => value.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC").replaceAll("ß", "ss")
function relative(value: any): string {
  need(typeof value === "string" && !!value && Buffer.byteLength(value) <= 4096 && Buffer.from(value).toString("utf8") === value && !path.isAbsolute(value) && !/[\\:\x00-\x1f\x7f]/.test(value) && value.split("/").every((part: string) => !!part && part !== "." && part !== ".."))
  return value
}
function directories(directory: string) {
  let current = path.parse(directory).root
  const identities: string[] = []
  for (const part of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part)
    const s = lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); identities.push(current + "\0" + s.dev + ":" + s.ino)
  }
  return JSON.stringify(identities)
}
function strictJSON(raw: Buffer): any {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw), stack: (Set<string> | null)[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      const start = i; for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++
      let next = i + 1; while (next < text.length && /\s/.test(text[next]!)) next++
      if (text[next] === ":") { const keys = stack.at(-1), key = JSON.parse(text.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) }
    } else if (c === "{" || c === "[") { stack.push(c === "{" ? new Set() : null); need(stack.length <= 100) }
    else if (c === "}" || c === "]") stack.pop()
  }
  const result = JSON.parse(text)
  const finite = (value: any): void => { if (typeof value === "number") need(Number.isFinite(value)); else if (Array.isArray(value)) value.forEach(finite); else if (object(value)) Object.values(value).forEach(finite) }
  finite(result); return result
}
const json = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n")
const README = Buffer.from("# 完整主结果复现包\n\n包含原始研究输入、当时读取确认、固定分析代码与依赖声明，以及四份原始产物。\n\n使用自行准备的Python环境，按source/code/requirements.lock核对依赖后运行：\n\n    python package.zip --output /absolute/new-directory        # macOS / Linux\n    python package.zip --output C:\\path\\to\\new-directory    # Windows\n\n入口不自动安装、不依赖产品服务器、不调用模型。输出必须为新的绝对目录；失败保留本次过程。\n严格比较四份原产物；环境不同或任一字节不同均不能当成严格通过。\n这是可信本地Python执行，不具有产品权限档案的OS隔离；包未签名，不应执行不信任的代码。\n只证明固定计算可重跑，不证明研究识别或结论成立。依赖锁并非完整BLAS/操作系统环境锁。\n支持 macOS、Linux 与 Windows；Windows 请传入尚不存在的盘符绝对路径（如 C:\\repro\\run1），实际跨平台通过性以当前环境依赖与实机验收为准。\n归档对Unicode名称采用保守大小写冲突检测，会额外拒绝少量合法名字，不重命名来源。\n")
const SCRIPT_README_HEAD = "# 标准模式脚本复现包\n\n包含原始研究输入、当时读取确认、冻结引擎源码与依赖锁文件、冻结入口脚本与辅助脚本，以及所有干净目录重跑逐字节一致的产物。\n\n推荐使用 uv 快速准备一致的 Python 环境：\n\n    uv venv && uv pip install -r source/code/requirements.lock\n"
const SCRIPT_README_TAIL = "\n随后运行本复现包（输出目录必须为尚不存在的绝对路径）：\n\n    python package.zip --output /absolute/new-directory        # macOS / Linux\n    python package.zip --output C:\\path\\to\\new-directory    # Windows\n\n入口不自动安装、不依赖产品服务器、不调用模型；失败保留本次过程。\n严格比较全部预期产物 SHA-256；环境不同或任一字节不同均不能当成严格通过。\n这是可信本地 Python 执行，不具有产品权限档案的 OS 隔离；包未签名，不应执行不信任的代码。\n只证明固定脚本可重跑复现，不证明研究识别或结论成立。依赖锁并非完整 BLAS/操作系统环境锁。\n归档对 Unicode 名称采用保守大小写冲突检测，会额外拒绝少量合法名字，不重命名来源。\n"
function buildScriptReadme(environment: Record<string, string>): Buffer {
  const extEntries = Object.entries(environment)
    .filter(([k, v]) => k.startsWith("ext:") && k.length > 4 && typeof v === "string" && v.length > 0)
    .sort(([a], [b]) => order(a, b))
  const extSection = extEntries.length
    ? `\n## 扩展依赖（pydeps）\n\n本工作区额外使用了以下扩展包（请先安装上方锁定依赖，再补装扩展包，勿覆盖核心版本）：\n\n    uv pip install --no-deps --only-binary=:all: ${extEntries.map(([k, v]) => `${k.slice(4)}==${v}`).join(" ")}\n`
    : ""
  return Buffer.from(SCRIPT_README_HEAD + extSection + SCRIPT_README_TAIL)
}

export function buildManagedPortableBundle(w: WorkspacePaths, deliveryId: string, isCurrent: () => boolean = () => true): { raw: Buffer; sha256: string; bytes: number; assertCurrent: () => void } {
  try {
    const scope = () => need(isCurrent() === true, "portable_cancelled")
    scope(); need(typeof deliveryId === "string" && UUID.test(deliveryId) && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && UUID.test(path.basename(w.root)))
    for (const key of ["inputs", "outputs", "deliveries", "repro"] as const) need(w[key] === path.join(w.root, key))
    need(w.codexHome === path.join(w.root, "codex-home")); directories(w.root)
    const tracked = new Map<string, { sha256: string; bytes: number; stamp: string; ancestors: string; maximum: number }>()
    const read = (file: string, maximum: number, record = true) => {
      scope(); const ancestors = directories(path.dirname(file)), before = lstatSync(file)
      need(before.isFile() && !before.isSymbolicLink() && Number.isSafeInteger(before.size) && before.size >= 0)
      need(before.size <= maximum, "portable_limit")
      const fd = openSync(file, SAFE_READ_OPEN_FLAGS), hash = createHash("sha256"), chunks: Buffer[] = []
      let size = 0
      try {
        need(stamp(before) === stamp(fstatSync(fd)))
        const buffer = Buffer.alloc(64 * 1024); let n
        while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) { scope(); size += n; need(size <= maximum, "portable_limit"); need(size <= before.size); hash.update(buffer.subarray(0, n)); if (record) chunks.push(Buffer.from(buffer.subarray(0, n))) }
        need(size === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && ancestors === directories(path.dirname(file)))
        const old = tracked.get(file), proof = { sha256: hash.digest("hex"), bytes: size, stamp: stamp(before), ancestors, maximum: old?.maximum ?? maximum }
        if (old) need(JSON.stringify(proof) === JSON.stringify(old))
        if (record) tracked.set(file, proof)
        return { raw: Buffer.concat(chunks), ...proof }
      } finally { closeSync(fd) }
    }
    const listing = (root: string, code = false) => {
      const files: string[] = [], keys = new Set<string>(); let bytes = 0, entries = 0
      const walk = (directory: string, prefix: string, depth: number) => {
        scope(); need(depth <= 20, "portable_limit"); directories(directory)
        for (const name of readdirSync(directory)) {
          need(++entries <= 4096, "portable_limit"); const rel = relative(prefix + name), full = path.join(directory, name), s = lstatSync(full), key = collisionKey(rel)
          need(!keys.has(key)); keys.add(key)
          if (s.isDirectory() && !s.isSymbolicLink()) walk(full, rel + "/", depth + 1)
          else { need(s.isFile() && !s.isSymbolicLink() && Number.isSafeInteger(s.size) && s.size >= 0); need((bytes += s.size) <= LIMIT && (!code || s.size <= MAX_MANAGED_CODE_FILE_BYTES), "portable_limit"); files.push(rel) }
        }
      }
      walk(root, "", 0); need(!code || files.length <= MAX_MANAGED_CODE_FILES + 1, "portable_limit"); return files.sort(order)
    }
    const deliveryFile = path.join(w.deliveries, deliveryId + ".json"), d = strictJSON(read(deliveryFile, META).raw)
    need(object(d) && d.id === deliveryId && typeof d.threadId === "string" && UUID.test(d.threadId) && Array.isArray(d.files) && d.files.length >= 1 && d.files.length <= 100 && object(d.ledger) && object(d.ledger.managed), "portable_unavailable")
    const selected = new Map<string, any>(), selectedKeys = new Set<string>()
    for (const file of d.files) { need(object(file) && typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256) && Number.isSafeInteger(file.size) && file.size >= 0); const rel = relative(file.path), key = collisionKey(rel); need(!selectedKeys.has(key)); selectedKeys.add(key); selected.set(rel, file) }
    const runId = d.ledger.managed.runId; need(typeof runId === "string" && UUID.test(runId), "portable_unavailable")
    const snapshot = path.join(w.inputs, ".ks-managed", runId), privateRoot = path.join(w.codexHome, "harness-runs", runId), inputRoot = path.join(snapshot, "inputs"), codeRoot = path.join(snapshot, "code")
    // 先按真实磁盘大小预检，避免私有validator先扫描无界输入；此处不授完成身份。
    const inputListing = listing(inputRoot), codeListing = listing(codeRoot, true)
    read(path.join(privateRoot, "completed.json"), BLOB)
    const receipt = readCompletedManagedRun(w, runId)
    need((receipt?.version === 2 || receipt?.version === 3 && receipt.resultKind === "arci") && receipt.workspaceId === path.basename(w.root) && receipt.threadId === d.threadId && d.ledger.mainSpecId === receipt.specId, "portable_unavailable")
    const arF = receipt.version === 3, kind = arF ? { resultKind: "arci" as const } : {}
    const main = relative(d.ledger.mainResult), mainSelected = selected.get(main)
    need(d.ledger.managed.mainResult === main && mainSelected?.sha256 === receipt.result.sha256 && mainSelected.size === receipt.result.bytes, "portable_unavailable")
    const match = (value: ReturnType<typeof read>, expected: { sha256: string; bytes: number }) => need(value.sha256 === expected.sha256 && value.bytes === expected.bytes)
    const frozenRoot = path.join(w.deliveries, deliveryId, "files")
    match(read(path.join(frozenRoot, main), BLOB), receipt.result)
    for (const artifact of receipt.artifacts) {
      const file = selected.get(artifact.path)
      if (file) { need(file.sha256 === artifact.sha256 && file.size === artifact.bytes); match(read(path.join(frozenRoot, artifact.path), BLOB), artifact) }
    }
    const env = arF ? receipt.observations.environment : receipt.resultRecord.environment
    need(object(env), "portable_unavailable")
    const environment: PortableReproductionManifest["environment"] = { python: env.python, numpy: env.numpy, pandas: env.pandas, scipy: env.scipy, ...(arF ? {} : { pyfixest: receipt.observations.fit.library_version }) }
    for (const value of Object.values(environment)) need(typeof value === "string" && /^[0-9][0-9A-Za-z.+_!-]{0,99}$/.test(value), "portable_unavailable")
    const data = new Map<string, { raw: Buffer; role: PortableReproductionManifest["files"][number]["role"] }>(), archiveKeys = new Set<string>(); let total = 0
    const add = (name: string, raw: Buffer, role: PortableReproductionManifest["files"][number]["role"]) => {
      relative(name); const key = collisionKey(name); need(!archiveKeys.has(key)); archiveKeys.add(key)
      need(data.size + 1 < 4096 && (total += raw.length) <= LIMIT, "portable_limit"); data.set(name, { raw, role })
    }
    const assetRoot = paths.harnessRoot
    const remaining = (maximum: number) => Math.min(maximum, LIMIT - total)
    for (const [source, target] of [["portable-main.py", "__main__.py"], ["portable-repro.py", "reproduce.py"]]) add(target!, read(path.join(assetRoot, "config", source!), remaining(META)).raw, "bootstrap")
    add("README.md", README, "metadata")
    add("source/prepared.json", read(path.join(snapshot, "manifest.json"), META).raw, "metadata")
    add("source/code-manifest.json", read(path.join(codeRoot, "manifest.json"), META).raw, "metadata")
    const execution = read(path.join(snapshot, "execution.json"), META); need(execution.sha256 === receipt.executionSHA256); add("source/execution.json", execution.raw, "metadata")
    const expectedPreview = read(path.join(snapshot, "expected-preview.json"), remaining(BLOB)); match(expectedPreview, receipt.preview.expected); add("source/expected-preview.json", expectedPreview.raw, "metadata")
    const wantedInputs: string[] = []
    for (const input of receipt.prepared.inputs) {
      const name = relative(input.inputName); wantedInputs.push(name); const value = read(path.join(inputRoot, name), remaining(LIMIT)); match(value, input); add("source/inputs/" + name, value.raw, "input")
      if (input.confirmation) { const rel = ".ks-meta/" + name + ".read.json"; wantedInputs.push(rel); const value = read(path.join(inputRoot, rel), remaining(META)); match(value, input.confirmation); add("source/inputs/" + rel, value.raw, "input") }
    }
    need(JSON.stringify(inputListing) === JSON.stringify(wantedInputs.sort(order)))
    need(receipt.code.files.length <= MAX_MANAGED_CODE_FILES, "portable_limit"); let codeBytes = 0
    for (const file of receipt.code.files) { const rel = relative(file.path), value = read(path.join(codeRoot, rel), remaining(MAX_MANAGED_CODE_FILE_BYTES)); match(value, file); need((codeBytes += value.bytes) <= MAX_MANAGED_CODE_TOTAL_BYTES, "portable_limit"); add("source/code/" + rel, value.raw, "code") }
    need(JSON.stringify(codeListing) === JSON.stringify([...receipt.code.files.map(file => file.path), "manifest.json"].sort(order)))
    const expected: PortableReproductionManifest["expected"] = []
    for (const [i, name] of PORTABLE_REPRODUCTION_FILES.entries()) {
      const artifact = receipt.artifacts[i]!; need(artifact.path === `managed/${runId}/${name}`)
      let file: string
      if (name === "model.result.csv") {
        const frozen = selected.get(artifact.path) ?? [...selected.values()].filter(item => item.sha256 === artifact.sha256 && item.size === artifact.bytes).sort((a, b) => order(a.path, b.path))[0]
        file = frozen ? path.join(frozenRoot, relative(frozen.path)) : path.join(w.repro, "managed-" + runId, "outputs", name)
      } else file = path.join(privateRoot, name === "model.result.json" ? "result.json" : name === "run.observed.json" ? "observed.json" : name)
      const value = read(file, remaining(BLOB)); match(value, artifact); add("expected/" + name, value.raw, "expected"); expected.push({ path: name, sha256: artifact.sha256, bytes: artifact.bytes })
    }
    const run: PortableReproductionRun = { schema: "killstata_portable_run", version: 1, ...kind, workspaceId: receipt.workspaceId, deliveryId, threadId: receipt.threadId, turnId: receipt.turnId, runId, specId: receipt.specId, specRevision: 1, spec: receipt.spec, executionBinding: receipt.executionBinding, codeDigest: receipt.code.digest, executionSHA256: receipt.executionSHA256, preview: receipt.preview, artifacts: receipt.artifacts, environment }
    add("source/run.json", json(run), "metadata")
    const names = [...data.keys()].sort(order), manifest: PortableReproductionManifest = { schema: "killstata_portable_reproduction", version: 1, ...kind, workspaceId: receipt.workspaceId, deliveryId, threadId: receipt.threadId, runId, codeDigest: receipt.code.digest, environment, expected, files: names.map(name => { const item = data.get(name)!; return { path: name, sha256: sha(item.raw), bytes: item.raw.length, role: item.role } }) }
    const manifestRaw = json(manifest); need(manifestRaw.length <= META && total + manifestRaw.length <= LIMIT, "portable_limit")
    const check = () => {
      scope(); need(paths.harnessRoot === assetRoot && JSON.stringify(readCompletedManagedRun(w, runId)) === JSON.stringify(receipt))
      need(JSON.stringify(listing(inputRoot)) === JSON.stringify(inputListing) && JSON.stringify(listing(codeRoot, true)) === JSON.stringify(codeListing))
      for (const [file, expected] of tracked) { const now = read(file, expected.maximum, false); need(now.sha256 === expected.sha256 && now.bytes === expected.bytes) }
    }
    check()
    const zip: Zippable = Object.create(null), mtime = new Date(1980, 0, 1, 0, 0, 0)
    for (const name of [...names, "manifest.json"].sort(order)) zip[name] = [name === "manifest.json" ? manifestRaw : data.get(name)!.raw, { mtime, os: 3, attrs: (0o100444 << 16) >>> 0 }]
    const raw = Buffer.from(zipSync(zip, { level: 6 })); need(raw.length <= LIMIT, "portable_limit"); check()
    return { raw, sha256: sha(raw), bytes: raw.length, assertCurrent: check }
  } catch (error) { if (error instanceof PortableReproductionError) throw error; throw new PortableReproductionError("portable_unavailable") }
}

export function buildScriptPortableBundle(w: WorkspacePaths, deliveryId: string, isCurrent: () => boolean = () => true): { raw: Buffer; sha256: string; bytes: number; assertCurrent: () => void } {
  try {
    const scope = () => need(isCurrent() === true, "portable_cancelled")
    scope(); need(typeof deliveryId === "string" && UUID.test(deliveryId) && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && UUID.test(path.basename(w.root)))
    for (const key of ["inputs", "outputs", "deliveries", "repro"] as const) need(w[key] === path.join(w.root, key))
    need(w.codexHome === path.join(w.root, "codex-home")); directories(w.root)
    const tracked = new Map<string, { sha256: string; bytes: number; stamp: string; ancestors: string; maximum: number }>()
    const read = (file: string, maximum: number, record = true) => {
      scope(); const ancestors = directories(path.dirname(file)), before = lstatSync(file)
      need(before.isFile() && !before.isSymbolicLink() && Number.isSafeInteger(before.size) && before.size >= 0)
      need(before.size <= maximum, "portable_limit")
      const fd = openSync(file, SAFE_READ_OPEN_FLAGS), hash = createHash("sha256"), chunks: Buffer[] = []
      let size = 0
      try {
        need(stamp(before) === stamp(fstatSync(fd)))
        const buffer = Buffer.alloc(64 * 1024); let n
        while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) { scope(); size += n; need(size <= maximum, "portable_limit"); need(size <= before.size); hash.update(buffer.subarray(0, n)); if (record) chunks.push(Buffer.from(buffer.subarray(0, n))) }
        need(size === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && ancestors === directories(path.dirname(file)))
        const old = tracked.get(file), proof = { sha256: hash.digest("hex"), bytes: size, stamp: stamp(before), ancestors, maximum: old?.maximum ?? maximum }
        if (old) need(JSON.stringify(proof) === JSON.stringify(old))
        if (record) tracked.set(file, proof)
        return { raw: Buffer.concat(chunks), ...proof }
      } finally { closeSync(fd) }
    }
    const deliveryFile = path.join(w.deliveries, deliveryId + ".json"), d = strictJSON(read(deliveryFile, META).raw)
    need(
      object(d) && d.id === deliveryId && typeof d.threadId === "string" && UUID.test(d.threadId)
      && d.provenance === "script_reproduced" && typeof d.entrypoint === "string" && d.entrypoint.endsWith(".py")
      && object(d.reproduction) && d.reproduction.status === "reproduced" && Array.isArray(d.reproduction.files)
      && Array.isArray(d.files) && d.files.length >= 1 && d.files.length <= 100
      && Array.isArray(d.inputs) && object(d.environment),
      "portable_unavailable",
    )
    const entrypoint = relative(d.entrypoint)
    const selected = new Map<string, { path: string; sha256: string; size: number; role: "result" | "code" }>(), selectedKeys = new Set<string>()
    for (const file of d.files) {
      need(object(file) && typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256) && Number.isSafeInteger(file.size) && file.size >= 0 && (file.role === "result" || file.role === "code"))
      const rel = relative(file.path), key = collisionKey(rel); need(!selectedKeys.has(key)); selectedKeys.add(key)
      selected.set(rel, { path: rel, sha256: file.sha256, size: file.size, role: file.role })
    }
    need(selected.get(entrypoint)?.role === "code", "portable_unavailable")
    const support = [...selected.values()].filter(f => f.role === "code" && f.path !== entrypoint).map(f => f.path).sort(order)
    const matchedKeys = new Set<string>(), matchedPaths: string[] = []
    for (const item of d.reproduction.files) {
      if (!object(item) || item.result !== "match") continue
      const rel = relative(item.path), key = collisionKey(rel)
      need(!matchedKeys.has(key)); matchedKeys.add(key)
      const delivered = selected.get(rel); need(delivered && delivered.role === "result", "portable_unavailable")
      matchedPaths.push(rel)
    }
    matchedPaths.sort(order)
    need(matchedPaths.length > 0, "portable_unavailable")

    const data = new Map<string, { raw: Buffer; role: PortableScriptReproductionManifest["files"][number]["role"] }>(), archiveKeys = new Set<string>(); let total = 0
    const add = (name: string, raw: Buffer, role: PortableScriptReproductionManifest["files"][number]["role"]) => {
      relative(name); const key = collisionKey(name); need(!archiveKeys.has(key)); archiveKeys.add(key)
      need(data.size + 1 < 4096 && (total += raw.length) <= LIMIT, "portable_limit"); data.set(name, { raw, role })
    }
    const environment: Record<string, string> = {}
    for (const [k, v] of Object.entries(d.environment).sort(([a], [b]) => order(a, b))) {
      if (typeof v === "string") environment[k] = v
    }
    const assetRoot = paths.harnessRoot, engineRoot = paths.engine
    const remaining = (maximum: number) => Math.min(maximum, LIMIT - total)
    for (const [source, target] of [["portable-main.py", "__main__.py"], ["portable-repro.py", "reproduce.py"]]) {
      add(target!, read(path.join(assetRoot, "config", source!), remaining(META)).raw, "bootstrap")
    }
    add("README.md", buildScriptReadme(environment), "metadata")

    const inputEntries: { path: string; sha256: string; size: number }[] = [], inputKeys = new Set<string>()
    for (const item of d.inputs) {
      need(object(item) && typeof item.sha256 === "string" && /^[a-f0-9]{64}$/.test(item.sha256) && Number.isSafeInteger(item.size) && item.size >= 0)
      const rel = relative(item.path), key = collisionKey(rel); need(!inputKeys.has(key)); inputKeys.add(key)
      inputEntries.push({ path: rel, sha256: item.sha256, size: item.size })
    }
    inputEntries.sort((a, b) => order(a.path, b.path))
    const sourceDir = readWorkspaceSourceDir(w)
    for (const input of inputEntries) {
      if (input.path.startsWith("workdir/")) {
        need(Boolean(sourceDir))
        const subRel = input.path.slice("workdir/".length)
        const value = read(path.join(sourceDir!, subRel), remaining(LIMIT))
        need(value.sha256 === input.sha256 && value.bytes === input.size)
        add("source/workdir/" + subRel, value.raw, "input")
      } else {
        const value = read(path.join(w.inputs, input.path), remaining(input.path.startsWith(".ks-meta/") ? META : LIMIT))
        need(value.sha256 === input.sha256 && value.bytes === input.size)
        add("source/inputs/" + input.path, value.raw, "input")
      }
    }

    const inventory = inventoryManagedCode(engineRoot)
    need(inventory.files.length <= MAX_MANAGED_CODE_FILES, "portable_limit")
    let codeBytes = 0
    for (const file of inventory.files) {
      const rel = relative(file.path), value = read(path.join(engineRoot, rel), remaining(MAX_MANAGED_CODE_FILE_BYTES))
      need(value.sha256 === file.sha256 && value.bytes === file.bytes)
      need((codeBytes += value.bytes) <= MAX_MANAGED_CODE_TOTAL_BYTES, "portable_limit")
      add("source/code/" + rel, value.raw, "code")
    }

    const frozenRoot = path.join(w.deliveries, deliveryId, "files")
    for (const rel of [entrypoint, ...support]) {
      const entry = selected.get(rel)!
      const value = read(path.join(frozenRoot, rel), remaining(MAX_MANAGED_CODE_FILE_BYTES))
      need(value.sha256 === entry.sha256 && value.bytes === entry.size)
      add("source/outputs-code/" + rel, value.raw, "script")
    }

    const expected: PortableScriptReproductionManifest["expected"] = []
    for (const rel of matchedPaths) {
      const entry = selected.get(rel)!
      const value = read(path.join(frozenRoot, rel), remaining(BLOB))
      need(value.sha256 === entry.sha256 && value.bytes === entry.size)
      add("expected/" + rel, value.raw, "expected")
      expected.push({ path: rel, sha256: entry.sha256, bytes: entry.size })
    }

    const names = [...data.keys()].sort(order)
    const manifest: PortableScriptReproductionManifest = {
      schema: "killstata_portable_reproduction",
      version: 3,
      mode: "script",
      workspaceId: path.basename(w.root),
      deliveryId,
      threadId: d.threadId,
      entrypoint,
      support,
      codeDigest: inventory.digest,
      environment,
      expected,
      files: names.map(name => {
        const item = data.get(name)!
        return { path: name, sha256: sha(item.raw), bytes: item.raw.length, role: item.role }
      }),
    }
    const manifestRaw = json(manifest); need(manifestRaw.length <= META && total + manifestRaw.length <= LIMIT, "portable_limit")
    const check = () => {
      scope()
      need(paths.harnessRoot === assetRoot && paths.engine === engineRoot)
      need(JSON.stringify(inventoryManagedCode(engineRoot)) === JSON.stringify(inventory))
      for (const [file, exp] of tracked) { const now = read(file, exp.maximum, false); need(now.sha256 === exp.sha256 && now.bytes === exp.bytes) }
    }
    check()
    const zip: Zippable = Object.create(null), mtime = new Date(1980, 0, 1, 0, 0, 0)
    for (const name of [...names, "manifest.json"].sort(order)) zip[name] = [name === "manifest.json" ? manifestRaw : data.get(name)!.raw, { mtime, os: 3, attrs: (0o100444 << 16) >>> 0 }]
    const raw = Buffer.from(zipSync(zip, { level: 6 })); need(raw.length <= LIMIT, "portable_limit"); check()
    return { raw, sha256: sha(raw), bytes: raw.length, assertCurrent: check }
  } catch (error) { if (error instanceof PortableReproductionError) throw error; throw new PortableReproductionError("portable_unavailable") }
}

/** 使用 fflate.Zip 流式打包 ZIP（避免 600-900MB 全缓冲 zipSync 峰值内存）。 */
export function streamZipEntries(
  entries: Iterable<{ name: string; data: Uint8Array; mtime?: Date; os?: number; attrs?: number }>,
  level: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 6,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const zipper = new Zip((err, chunk, final) => {
        if (err) {
          controller.error(err)
          return
        }
        if (chunk && chunk.byteLength > 0) controller.enqueue(chunk)
        if (final) controller.close()
      })
      try {
        const defaultMtime = new Date(1980, 0, 1, 0, 0, 0)
        for (const item of entries) {
          const entry = new ZipDeflate(item.name, { level })
          entry.mtime = item.mtime ?? defaultMtime
          if (item.os !== undefined) entry.os = item.os
          if (item.attrs !== undefined) entry.attrs = item.attrs
          zipper.add(entry)
          entry.push(item.data, true)
        }
        zipper.end()
      } catch (err) {
        controller.error(err)
      }
    },
  })
}

export type CachedPortableBundle = {
  filePath: string
  sha256: string
  bytes: number
  etag: string
  cacheHit: boolean
}

/** 将交付复现包按 (deliveryId, reportId) 落盘缓存并流式写入，附带强 ETag 供 304 复用。 */
export function buildPortableBundleCached(
  w: WorkspacePaths,
  deliveryId: string,
  isCurrent: () => boolean = () => true,
  reportId = "",
): CachedPortableBundle {
  need(isCurrent() === true, "portable_cancelled")
  need(typeof deliveryId === "string" && UUID.test(deliveryId) && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && UUID.test(path.basename(w.root)))
  const safeReport = reportId && /^[a-zA-Z0-9_-]{1,64}$/.test(reportId) ? reportId : "core"
  const cacheDir = path.join(w.root, ".ks-portable-cache")
  const cacheKey = `${deliveryId}.${safeReport}`
  const zipPath = path.join(cacheDir, `${cacheKey}.zip`)
  const metaPath = path.join(cacheDir, `${cacheKey}.meta.json`)
  try {
    const dirSt = lstatSync(cacheDir)
    if (dirSt.isDirectory() && !dirSt.isSymbolicLink()) {
      const zipSt = lstatSync(zipPath)
      const metaSt = lstatSync(metaPath)
      if (zipSt.isFile() && !zipSt.isSymbolicLink() && metaSt.isFile() && !metaSt.isSymbolicLink() && metaSt.size <= META) {
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { sha256?: string; bytes?: number }
        if (typeof meta.sha256 === "string" && /^[a-f0-9]{64}$/.test(meta.sha256) && zipSt.size === meta.bytes) {
          return { filePath: zipPath, sha256: meta.sha256, bytes: zipSt.size, etag: `"${meta.sha256}"`, cacheHit: true }
        }
      }
    }
  } catch {}
  const built = buildPortableBundle(w, deliveryId, isCurrent)
  let tmpZip = ""
  let tmpMeta = ""
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    const dirSt = lstatSync(cacheDir)
    need(dirSt.isDirectory() && !dirSt.isSymbolicLink())
    const suffix = `${process.pid}.${randomUUID()}`
    tmpZip = `${zipPath}.${suffix}.tmp`
    const fd = openSync(tmpZip, "wx", 0o600)
    try {
      let written = 0
      while (written < built.raw.length) {
        const n = writeSync(fd, built.raw, written, built.raw.length - written)
        written += n
      }
    } finally {
      closeSync(fd)
    }
    renameSync(tmpZip, zipPath)
    tmpZip = ""
    tmpMeta = `${metaPath}.${suffix}.tmp`
    writeFileSync(tmpMeta, JSON.stringify({ sha256: built.sha256, bytes: built.bytes }) + "\n", { flag: "wx", mode: 0o600 })
    renameSync(tmpMeta, metaPath)
    tmpMeta = ""
    return { filePath: zipPath, sha256: built.sha256, bytes: built.bytes, etag: `"${built.sha256}"`, cacheHit: false }
  } catch (error) {
    if (tmpZip) try { unlinkSync(tmpZip) } catch {}
    if (tmpMeta) try { unlinkSync(tmpMeta) } catch {}
    if (error instanceof PortableReproductionError) throw error
    throw new PortableReproductionError("portable_unavailable")
  }
}

export function buildPortableBundle(w: WorkspacePaths, deliveryId: string, isCurrent: () => boolean = () => true): { raw: Buffer; sha256: string; bytes: number; assertCurrent: () => void } {
  try {
    need(isCurrent() === true, "portable_cancelled")
    need(typeof deliveryId === "string" && UUID.test(deliveryId) && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && UUID.test(path.basename(w.root)))
    need(w.deliveries === path.join(w.root, "deliveries")); directories(w.deliveries)
    const deliveryFile = path.join(w.deliveries, deliveryId + ".json"), before = lstatSync(deliveryFile)
    need(before.isFile() && !before.isSymbolicLink() && Number.isSafeInteger(before.size) && before.size >= 0 && before.size <= META)
    const fd = openSync(deliveryFile, SAFE_READ_OPEN_FLAGS)
    let raw: Buffer
    try {
      need(stamp(before) === stamp(fstatSync(fd)))
      const buf = Buffer.alloc(before.size); let offset = 0, n
      while (offset < buf.length && (n = readSync(fd, buf, offset, buf.length - offset, null)) > 0) offset += n
      need(offset === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(deliveryFile)))
      raw = buf
    } finally { closeSync(fd) }
    const d = strictJSON(raw)
    if (object(d?.ledger?.managed) && typeof d.ledger.managed.runId === "string") return buildManagedPortableBundle(w, deliveryId, isCurrent)
    if (d?.provenance === "script_reproduced") return buildScriptPortableBundle(w, deliveryId, isCurrent)
    throw new PortableReproductionError("portable_unavailable")
  } catch (error) { if (error instanceof PortableReproductionError) throw error; throw new PortableReproductionError("portable_unavailable") }
}
