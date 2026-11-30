// 在C1固定分析包上加入单主结果的报告派生链；不执行分析或签发新研究身份。
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { unzipSync, zipSync, type Zippable } from "fflate"
import type { PortableReproductionManifest } from "../../../packages/contract/src"
import { paths } from "./config"
import { inventoryManagedCode, MAX_MANAGED_CODE_FILES, MAX_MANAGED_CODE_FILE_BYTES, MAX_MANAGED_CODE_TOTAL_BYTES } from "./managed-code"
import { buildManagedPortableBundle, PortableReproductionError } from "./portable-repro"
import { captureReportRenderer, readReportRenderer } from "./report-renderer"
import { readReport, readReportFile } from "./reports"
import type { WorkspacePaths } from "./workspaces"

const LIMIT = 300 * 1024 * 1024, META = 2 * 1024 * 1024, DERIVED = 16 * 1024 * 1024, DERIVED_TOTAL = 64 * 1024 * 1024
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
type Code = "report_portable_unavailable" | "report_portable_changed" | "report_portable_limit" | "report_portable_cancelled"
export class ReportPortableReproductionError extends Error {
  readonly status: number
  constructor(readonly code: Code) {
    super(({ report_portable_unavailable: "该报告缺少完整单主结果派生来源，原表图下载仍可使用。", report_portable_changed: "报告复现包来源、路径或字节已变化，未生成完整包。", report_portable_limit: "报告复现包超过文件数量或容量限制。", report_portable_cancelled: "报告复现包生成已取消。" })[code])
    this.status = code === "report_portable_limit" ? 413 : 409
  }
}
function need(ok: unknown, code: Code = "report_portable_changed"): asserts ok { if (!ok) throw new ReportPortableReproductionError(code) }
const sha = (raw: Buffer | Uint8Array) => createHash("sha256").update(raw).digest("hex")
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
const same = isDeepStrictEqual
const order = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
const collision = (name: string) => name.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC").replaceAll("ß", "ss")
function relative(name: string) {
  need(typeof name === "string" && !!name && Buffer.byteLength(name) <= 4096 && Buffer.from(name).toString("utf8") === name && !path.isAbsolute(name) && !/[\\:\x00-\x1f\x7f]/.test(name) && name.split("/").every(part => !!part && part !== "." && part !== ".."))
  return name
}
function directories(directory: string) {
  let current = path.parse(directory).root
  const ids: string[] = []
  for (const part of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) { if (part) current = path.join(current, part); const s = lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); ids.push(current + "\0" + s.dev + ":" + s.ino) }
  return JSON.stringify(ids)
}
/** 仅供显式选择report并允许exact恢复的入口；普通报告GET不调用本函数。 */
export function buildReportPortableBundle(w: WorkspacePaths, deliveryId: string, reportId: string, isCurrent: () => boolean = () => true): { raw: Buffer; sha256: string; bytes: number } {
  try {
    const scope = () => need(isCurrent() === true, "report_portable_cancelled")
    scope(); need(typeof reportId === "string" && UUID.test(reportId), "report_portable_unavailable")
    const tracked = new Map<string, { sha256: string; bytes: number; stamp: string; ancestors: string; maximum: number }>()
    const read = (file: string, maximum: number, materialize = true) => {
      scope(); const ancestors = directories(path.dirname(file)), before = lstatSync(file)
      need(before.isFile() && !before.isSymbolicLink() && Number.isSafeInteger(before.size) && before.size >= 0)
      need(before.size <= maximum, "report_portable_limit")
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK), chunks: Buffer[] = [], hash = createHash("sha256"); let bytes = 0
      try {
        need(stamp(before) === stamp(fstatSync(fd)))
        const buffer = Buffer.alloc(64 * 1024); let n
        while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) { scope(); bytes += n; need(bytes <= maximum, "report_portable_limit"); need(bytes <= before.size); hash.update(buffer.subarray(0, n)); if (materialize) chunks.push(Buffer.from(buffer.subarray(0, n))) }
        need(bytes === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && ancestors === directories(path.dirname(file)))
        const old = tracked.get(file), proof = { sha256: hash.digest("hex"), bytes, stamp: stamp(before), ancestors, maximum: old?.maximum ?? maximum }
        if (old) need(same(old, proof)); else tracked.set(file, proof)
        return { raw: Buffer.concat(chunks), ...proof }
      } finally { closeSync(fd) }
    }
    // 先锚定已发布选择；C1本身仍执行全部历史来源准入，不调用当前main_spec发布门禁。
    need(typeof deliveryId === "string" && UUID.test(deliveryId), "report_portable_unavailable")
    const base = buildManagedPortableBundle(w, deliveryId, isCurrent)
    const delivery = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read(path.join(w.deliveries, deliveryId + ".json"), META).raw))
    need(base.bytes === base.raw.length && sha(base.raw) === base.sha256)
    const unpacked = unzipSync(base.raw), core = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(unpacked["manifest.json"]!)) as PortableReproductionManifest
    need(core.version === 1 && core.schema === "killstata_portable_reproduction" && core.deliveryId === deliveryId && core.threadId === delivery.threadId)
    const reportFile = path.join(w.root, "reports", reportId + ".json"), recordRaw = read(reportFile, META).raw
    const report = readReport(w, reportId)
    need(report && report.id === reportId && report.workspaceId === core.workspaceId && report.deliveryId === deliveryId && report.threadId === core.threadId && report.resultKind === core.resultKind && report.models.length === 1 && same(JSON.parse(recordRaw.toString("utf8")), report), "report_portable_unavailable")
    const model = report.models[0]!, main = core.expected.find(file => file.path === "model.result.json")!
    need(model.path === delivery.ledger?.mainResult && model.path === delivery.ledger?.managed?.mainResult && model.sha256 === main.sha256 && model.bytes === main.bytes, "report_portable_unavailable")
    scope()
    let renderer = readReportRenderer(w, reportId)
    if (!renderer) {
      const engine = paths.engine
      need(inventoryManagedCode(engine).digest === report.rendererFingerprint, "report_portable_unavailable")
      scope(); renderer = captureReportRenderer(w, reportId, engine, "recovered_exact_fingerprint")
    }
    need(renderer.workspaceId === core.workspaceId && renderer.reportId === reportId && renderer.digest === report.rendererFingerprint)
    const rendererRaw = read(path.join(w.codexHome, "harness-reports", reportId, "renderer.json"), META).raw
    const { codeRoot, ...description } = renderer
    need(same(JSON.parse(rendererRaw.toString("utf8")), description))

    const data = new Map<string, { raw: Buffer; role: PortableReproductionManifest["files"][number]["role"] }>(), names = new Set<string>(); let total = 0
    const add = (name: string, raw: Buffer, role: PortableReproductionManifest["files"][number]["role"]) => {
      relative(name); const key = collision(name); need(!names.has(key)); names.add(key)
      need(data.size + 1 < 4096 && (total += raw.length) <= LIMIT, "report_portable_limit"); data.set(name, { raw, role })
    }
    const sourceFiles = new Set(core.files.map(file => file.path))
    need(Object.keys(unpacked).length === core.files.length + 1 && Object.keys(unpacked).every(name => name === "manifest.json" || sourceFiles.has(name)))
    for (const file of core.files) {
      const raw = Buffer.from(unpacked[file.path]!); need(raw.length === file.bytes && sha(raw) === file.sha256)
      add(file.path, file.path === "README.md" ? Buffer.concat([raw, Buffer.from("\n## 此报告派生链\n\n先严格比较四份主分析产物，再从本次实际主JSON重建所选报告九文件；全部匹配才通过。renderer恢复来源见manifest，exact补捕获不证明历史执行已使用该副本。\n")]) : raw, file.role)
    }
    add("report/record.json", recordRaw, "metadata"); add("report/renderer-manifest.json", rendererRaw, "metadata")
    need(renderer.files.length <= MAX_MANAGED_CODE_FILES, "report_portable_limit")
    let codeBytes = 0
    for (const file of renderer.files) {
      need((codeBytes += file.bytes) <= MAX_MANAGED_CODE_TOTAL_BYTES, "report_portable_limit")
      const value = read(path.join(codeRoot, relative(file.path)), Math.min(MAX_MANAGED_CODE_FILE_BYTES, LIMIT - total))
      need(value.sha256 === file.sha256 && value.bytes === file.bytes); add("report/code/" + file.path, value.raw, "renderer")
    }
    let derivedBytes = 0
    for (const { path: name } of report.files) {
      const value = read(path.join(w.root, "reports", reportId, "files", name), Math.min(DERIVED, LIMIT - total)), selected = readReportFile(w, reportId, name)
      need(same(selected.record, report) && selected.raw.equals(value.raw)); need((derivedBytes += value.bytes) <= DERIVED_TOTAL, "report_portable_limit")
      add("report/expected/" + name, value.raw, "derived")
    }
    const check = () => {
      scope(); base.assertCurrent(); need(same(readReport(w, reportId), report) && same(readReportRenderer(w, reportId), renderer))
      for (const [file, expected] of tracked) read(file, expected.maximum, false)
    }
    check()
    const ordered = [...data.keys()].sort(order), manifest: PortableReproductionManifest = { ...core, version: 2, report: { id: reportId, rendererDigest: renderer.digest, rendererOrigin: renderer.origin }, files: ordered.map(name => { const value = data.get(name)!; return { path: name, sha256: sha(value.raw), bytes: value.raw.length, role: value.role } }) }
    const manifestRaw = Buffer.from(JSON.stringify(manifest) + "\n"); need(manifestRaw.length <= META && total + manifestRaw.length <= LIMIT, "report_portable_limit")
    const zip: Zippable = Object.create(null), mtime = new Date(1980, 0, 1)
    for (const name of [...ordered, "manifest.json"].sort(order)) zip[name] = [name === "manifest.json" ? manifestRaw : data.get(name)!.raw, { mtime, os: 3, attrs: (0o100444 << 16) >>> 0 }]
    const raw = Buffer.from(zipSync(zip, { level: 6 })); need(raw.length <= LIMIT, "report_portable_limit"); check()
    return { raw, bytes: raw.length, sha256: sha(raw) }
  } catch (error) {
    if (error instanceof ReportPortableReproductionError) throw error
    if (error instanceof PortableReproductionError) throw new ReportPortableReproductionError(error.code === "portable_cancelled" ? "report_portable_cancelled" : error.code === "portable_limit" ? "report_portable_limit" : error.code === "portable_changed" ? "report_portable_changed" : "report_portable_unavailable")
    throw new ReportPortableReproductionError("report_portable_unavailable")
  }
}
