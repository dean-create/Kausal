// 工作区级论文证据矩阵持久化与多交付安全导出；所有可信度与来源均由后端从已发布交付实时水合，绝不信任客户端伪造字段。
import { randomUUID } from "node:crypto"
import { chmodSync, linkSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  EVIDENCE_MATRIX_SECTION_KEYS,
  REPORT_FILE_NAMES,
  type Delivery,
  type EvidenceMatrix,
  type EvidenceMatrixEntry,
  type EvidenceMatrixPutRequest,
  type EvidenceMatrixReportRecord,
  type EvidenceMatrixSection,
  type EvidenceMatrixSectionKey,
  type ReportOptions,
  type ReportRole,
} from "../../../packages/contract/src"
import { reproEnv } from "./codex-home"
import { paths } from "./config"
import { snapshotFile } from "./delivery"
import { atomicWriteFileSync, buildPythonSubprocessEnv, hasExpectedFileMode } from "./lib/file-safety"
import type { ManagedExec } from "./managed-run"
import { captureReportRenderer, readReportRenderer } from "./report-renderer"
import {
  copied,
  directories,
  directory,
  extractReportFailureDetail,
  FILE_LIMIT,
  fileManifest,
  hash,
  json,
  META_LIMIT,
  MODEL_LIMIT,
  object,
  optional,
  relative,
  REPORT_NOTICE,
  ReportsError,
  stable,
  text,
  UUID,
  validateReportOptions,
  validMatrixRecord,
  workspace,
} from "./reports"
import { summarize } from "./results"
import type { WorkspacePaths } from "./workspaces"

const MATRIX_FILE = "evidence-matrix.json"
const MAX_SECTIONS = 20
const MAX_ENTRIES = 100

type MatrixErrorCode =
  | "matrix_invalid"
  | "matrix_missing"
  | "matrix_empty"
  | "matrix_changed"
  | "matrix_cancelled"
  | "matrix_failed"
  | "matrix_io"
  | "revision_conflict"

export class EvidenceMatrixError extends Error {
  readonly status: number
  constructor(readonly code: MatrixErrorCode, detail?: string, readonly currentRevision?: number) {
    const defaults: Record<MatrixErrorCode, string> = {
      matrix_invalid: "论文证据矩阵请求或条目格式无效。",
      matrix_missing: "所选交付或模型结果文件不存在。",
      matrix_empty: "尚未保存任何证据矩阵条目，无法导出。",
      matrix_changed: "所引用的交付或模型文件已发生变化，无法确认导出。",
      matrix_cancelled: "证据矩阵导出已取消。",
      matrix_failed: "证据矩阵导出未完成。",
      matrix_io: "证据矩阵文件无法稳定读取或保存。",
      revision_conflict: "内容已被其他窗口更新，请刷新后再保存",
    }
    super(detail || defaults[code])
    this.status = ({
      matrix_invalid: 400,
      matrix_missing: 404,
      matrix_empty: 409,
      matrix_changed: 409,
      matrix_cancelled: 409,
      matrix_failed: 422,
      matrix_io: 500,
      revision_conflict: 409,
    })[code]
  }
}

function needMatrix(value: unknown, code: MatrixErrorCode = "matrix_invalid", detail?: string): asserts value {
  if (!value) throw new EvidenceMatrixError(code, detail)
}

function guardMatrix<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    if (error instanceof EvidenceMatrixError) throw error
    if (error instanceof ReportsError) {
      const codeMap: Record<ReportsError["code"], MatrixErrorCode> = {
        report_invalid: "matrix_invalid",
        report_missing: "matrix_missing",
        report_spec_missing: "matrix_invalid",
        report_changed: "matrix_changed",
        report_cancelled: "matrix_cancelled",
        report_failed: "matrix_failed",
        report_io: "matrix_io",
      }
      throw new EvidenceMatrixError(codeMap[error.code])
    }
    throw new EvidenceMatrixError("matrix_io")
  }
}

function readDeliveryNoFollow(w: WorkspacePaths, deliveryId: string): { delivery: Delivery; manifestPath: string; manifestSha256: string; manifestBytes: number } | null {
  if (!UUID.test(deliveryId)) return null
  const manifestPath = path.join(w.deliveries, deliveryId + ".json")
  if (!optional(manifestPath)) return null
  const loaded = stable(manifestPath, META_LIMIT)
  const parsed = json(loaded.raw)
  if (!object(parsed) || parsed.id !== deliveryId || !Array.isArray(parsed.files)) {
    throw new EvidenceMatrixError("matrix_changed", "所选交付清单格式无效或已被篡改。")
  }
  return {
    delivery: parsed as Delivery,
    manifestPath,
    manifestSha256: hash(loaded.raw),
    manifestBytes: loaded.raw.length,
  }
}

function isAuthoritativeDelivery(delivery: Delivery): boolean {
  return (delivery.provenance === "managed" || delivery.provenance === "script_reproduced") && delivery.reproduction?.status === "reproduced"
}

function resolveAuthoritativeEntry(
  w: WorkspacePaths,
  deliveryId: string,
  modelPath: string,
  label: string,
  role: ReportRole,
): { entry: EvidenceMatrixEntry; sourceRoot: string; manifestPath: string; manifestSha256: string; manifestBytes: number } {
  const loadedDelivery = readDeliveryNoFollow(w, deliveryId)
  needMatrix(loadedDelivery, "matrix_missing", "所选交付不存在于当前工作区。")
  const { delivery, manifestPath, manifestSha256, manifestBytes } = loadedDelivery
  needMatrix(isAuthoritativeDelivery(delivery), "matrix_invalid", "证据矩阵仅接受已通过受管或脚本重放复现的正式交付。")
  const file = delivery.files.find((f) => f.path === modelPath)
  needMatrix(file && (file.role === undefined || file.role === "result"), "matrix_missing", "所选模型结果不存在于该交付中。")

  let fullPath: string
  try {
    fullPath = snapshotFile(w, delivery, modelPath)
  } catch {
    throw new EvidenceMatrixError("matrix_missing", "所选模型文件无法定位或已被符号链接替换。")
  }

  const loaded = stable(fullPath, MODEL_LIMIT)
  needMatrix(loaded.raw.length === file.size && hash(loaded.raw) === file.sha256, "matrix_changed")

  let decoded: string
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(loaded.raw)
  } catch {
    throw new EvidenceMatrixError("matrix_invalid", "模型结果文件不是有效 UTF-8。")
  }

  const summary = summarize(null, decoded)
  needMatrix(summary && !summary.arF, "matrix_invalid", "模型文件不是有效的结构化估计结果 JSON。")

  const entry: EvidenceMatrixEntry = {
    deliveryId: delivery.id,
    modelPath,
    label,
    role,
    threadId: delivery.threadId,
    deliveryTitle: delivery.title,
    sha256: file.sha256,
    bytes: file.size,
    sourcePointer: `/deliveries/${delivery.id}/files/${modelPath}`,
    ...(delivery.provenance ? { provenance: delivery.provenance } : {}),
    verification: delivery.verification ?? "unverified",
    ...(delivery.credibilityTier ? { credibilityTier: delivery.credibilityTier } : {}),
    ...(delivery.credibilityLabel ? { credibilityLabel: delivery.credibilityLabel } : {}),
    ...(delivery.credibilityDetails ? { credibilityDetails: delivery.credibilityDetails } : {}),
    summary,
  }
  return { entry, sourceRoot: path.join(w.deliveries, delivery.id, "files"), manifestPath, manifestSha256, manifestBytes }
}

function hydrateEntryFromLiveDelivery(w: WorkspacePaths, entry: EvidenceMatrixEntry): EvidenceMatrixEntry {
  const {
    provenance: _p,
    credibilityTier: _t,
    credibilityLabel: _l,
    credibilityDetails: _d,
    ...baseEntry
  } = entry
  let loaded: ReturnType<typeof readDeliveryNoFollow> = null
  try {
    loaded = readDeliveryNoFollow(w, entry.deliveryId)
  } catch {
    loaded = null
  }
  const delivery = loaded?.delivery
  if (!delivery) {
    return {
      ...baseEntry,
      verification: "unverified",
    }
  }
  return {
    ...baseEntry,
    threadId: delivery.threadId,
    deliveryTitle: delivery.title,
    ...(delivery.provenance ? { provenance: delivery.provenance } : {}),
    verification: delivery.verification ?? "unverified",
    ...(delivery.credibilityTier ? { credibilityTier: delivery.credibilityTier } : {}),
    ...(delivery.credibilityLabel ? { credibilityLabel: delivery.credibilityLabel } : {}),
    ...(delivery.credibilityDetails ? { credibilityDetails: delivery.credibilityDetails } : {}),
  }
}

export function getEvidenceMatrix(w: WorkspacePaths): EvidenceMatrix {
  return guardMatrix(() => {
    workspace(w)
    const file = path.join(w.root, MATRIX_FILE)
    if (!optional(file)) {
      return {
        schema: "killstata_evidence_matrix",
        version: 1,
        revision: 0,
        workspaceId: path.basename(w.root),
        title: "",
        sections: [],
        updatedAt: null,
      }
    }
    const raw = stable(file, META_LIMIT)
    const parsed = json(raw.raw)
    needMatrix(
      object(parsed) &&
        parsed.schema === "killstata_evidence_matrix" &&
        parsed.version === 1 &&
        parsed.workspaceId === path.basename(w.root) &&
        Array.isArray(parsed.sections),
      "matrix_changed",
    )
    const sections: EvidenceMatrixSection<EvidenceMatrixEntry>[] = parsed.sections.map((sec: any) => ({
      key: sec.key as EvidenceMatrixSectionKey,
      title: String(sec.title ?? ""),
      entries: Array.isArray(sec.entries) ? sec.entries.map((e: any) => hydrateEntryFromLiveDelivery(w, e as EvidenceMatrixEntry)) : [],
    }))
    const revision = typeof parsed.revision === "number" && Number.isSafeInteger(parsed.revision) && parsed.revision >= 0
      ? parsed.revision
      : 1
    return {
      schema: "killstata_evidence_matrix",
      version: 1,
      revision,
      workspaceId: parsed.workspaceId,
      title: String(parsed.title ?? ""),
      sections,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : null,
    }
  })
}

export function putEvidenceMatrix(w: WorkspacePaths, raw: unknown): EvidenceMatrix {
  return guardMatrix(() => {
    workspace(w)
    needMatrix(object(raw), "matrix_invalid")
    const topKeys = Object.keys(raw)
    needMatrix(
      Object.hasOwn(raw, "title") &&
        Object.hasOwn(raw, "sections") &&
        topKeys.every((k) => k === "title" || k === "sections" || k === "expectedRevision"),
      "matrix_invalid",
      "证据矩阵仅接受 title、sections 与可选 expectedRevision 字段。",
    )
    const payload = raw as EvidenceMatrixPutRequest
    if (payload.expectedRevision !== undefined) {
      needMatrix(
        typeof payload.expectedRevision === "number" &&
          Number.isSafeInteger(payload.expectedRevision) &&
          payload.expectedRevision >= 0,
        "matrix_invalid",
        "expectedRevision 必须是非负整数。",
      )
    }
    const title = text(payload.title, 500, true)
    needMatrix(
      Array.isArray(payload.sections) && payload.sections.length >= 1 && payload.sections.length <= MAX_SECTIONS,
      "matrix_invalid",
      "证据矩阵至少包含 1 个板块（最多 20 个）。",
    )

    // Phase 1: 严格校验结构、板块枚举与容量上限（先于 deliveryById 查找，确保非法结构稳定返回 400）
    const seenSectionKeys = new Set<string>()
    let totalEntries = 0
    const validatedSections: {
      key: EvidenceMatrixSectionKey
      title: string
      entries: { deliveryId: string; modelPath: string; label: string; role: ReportRole }[]
    }[] = []

    for (const sec of payload.sections) {
      needMatrix(object(sec), "matrix_invalid")
      const secKeys = Object.keys(sec)
      needMatrix(
        secKeys.length === 3 && Object.hasOwn(sec, "key") && Object.hasOwn(sec, "title") && Object.hasOwn(sec, "entries"),
        "matrix_invalid",
      )
      needMatrix(
        typeof sec.key === "string" && (EVIDENCE_MATRIX_SECTION_KEYS as readonly string[]).includes(sec.key),
        "matrix_invalid",
        `不支持的证据矩阵板块：${String(sec.key)}`,
      )
      needMatrix(!seenSectionKeys.has(sec.key), "matrix_invalid", `重复的证据矩阵板块：${sec.key}`)
      seenSectionKeys.add(sec.key)

      const secTitle = text(sec.title, 200, true)
      needMatrix(Array.isArray(sec.entries) && sec.entries.length >= 1 && sec.entries.length <= MAX_ENTRIES, "matrix_invalid", "每个板块至少包含 1 个模型条目。")
      totalEntries += sec.entries.length
      needMatrix(totalEntries <= MAX_ENTRIES, "matrix_invalid", `证据矩阵总条目数不能超过 ${MAX_ENTRIES}。`)

      const validatedEntries: { deliveryId: string; modelPath: string; label: string; role: ReportRole }[] = []
      for (const entry of sec.entries) {
        needMatrix(object(entry), "matrix_invalid")
        needMatrix(
          typeof entry.deliveryId === "string" && UUID.test(entry.deliveryId),
          "matrix_invalid",
          "条目 deliveryId 必须是合法 UUID。",
        )
        const modelPath = relative(entry.modelPath)
        const label = text(entry.label, 500, true)
        needMatrix(
          typeof entry.role === "string" && ["main", "robustness", "exploratory"].includes(entry.role),
          "matrix_invalid",
          "条目 role 必须是 main / robustness / exploratory。",
        )
        validatedEntries.push({
          deliveryId: entry.deliveryId,
          modelPath,
          label,
          role: entry.role as ReportRole,
        })
      }

      validatedSections.push({
        key: sec.key as EvidenceMatrixSectionKey,
        title: secTitle,
        entries: validatedEntries,
      })
    }

    // Phase 2: 逐项校验同工作区交付与结果字节，并水合不可伪造的服务端可信度元信息
    const hydratedSections: EvidenceMatrixSection<EvidenceMatrixEntry>[] = validatedSections.map((sec) => ({
      key: sec.key,
      title: sec.title,
      entries: sec.entries.map((e) => resolveAuthoritativeEntry(w, e.deliveryId, e.modelPath, e.label, e.role).entry),
    }))

    const target = path.join(w.root, MATRIX_FILE)
    const existing = optional(target)
    let currentRevision = 0
    if (existing) {
      needMatrix(existing.isFile() && !existing.isSymbolicLink(), "matrix_changed")
      const prevRaw = stable(target, META_LIMIT)
      const prevParsed = json(prevRaw.raw)
      currentRevision = object(prevParsed) && typeof prevParsed.revision === "number" && Number.isSafeInteger(prevParsed.revision) && prevParsed.revision >= 0
        ? prevParsed.revision
        : 1
    }
    if (payload.expectedRevision !== undefined && payload.expectedRevision !== currentRevision) {
      throw new EvidenceMatrixError("revision_conflict", "内容已被其他窗口更新，请刷新后再保存", currentRevision)
    }

    const matrix: EvidenceMatrix = {
      schema: "killstata_evidence_matrix",
      version: 1,
      revision: currentRevision + 1,
      workspaceId: path.basename(w.root),
      title,
      sections: hydratedSections,
      updatedAt: Date.now(),
    }
    const serialized = Buffer.from(JSON.stringify(matrix, null, 2) + "\n", "utf8")
    needMatrix(serialized.length <= META_LIMIT, "matrix_invalid", "证据矩阵元数据超出大小限制。")

    atomicWriteFileSync(target, serialized, { mode: 0o600 })
    return matrix
  })
}

function parseMatrixExportOptions(raw: unknown, defaultTitle: string): ReportOptions {
  if (raw === undefined || raw === null) {
    return validateReportOptions({
      title: defaultTitle || "实证研究全篇证据矩阵",
      interpretation: "",
      limitations: "",
      precision: 3,
      uncertainty: "se",
      stars: true,
    })
  }
  needMatrix(object(raw), "matrix_invalid")
  const allowed = new Set(["title", "interpretation", "limitations", "precision", "uncertainty", "stars", "preset"])
  needMatrix(Object.keys(raw).every((k) => allowed.has(k)), "matrix_invalid", "导出请求包含不支持的字段。")
  const r = raw as Record<string, unknown>
  return validateReportOptions({
    title: r.title !== undefined ? r.title : defaultTitle || "实证研究全篇证据矩阵",
    interpretation: r.interpretation !== undefined ? r.interpretation : "",
    limitations: r.limitations !== undefined ? r.limitations : "",
    precision: r.precision !== undefined ? r.precision : 3,
    uncertainty: r.uncertainty !== undefined ? r.uncertainty : "se",
    stars: r.stars !== undefined ? r.stars : true,
    ...(r.preset !== undefined ? { preset: r.preset } : {}),
  })
}

export async function exportEvidenceMatrix(
  w: WorkspacePaths,
  raw: unknown,
  exec: ManagedExec,
  isCurrent: () => boolean = () => true,
): Promise<EvidenceMatrixReportRecord> {
  try {
    const checkScope = () => needMatrix(isCurrent() === true, "matrix_cancelled")
    checkScope()
    workspace(w)
    const matrix = getEvidenceMatrix(w)
    needMatrix(matrix.sections.length > 0, "matrix_empty")
    const options = parseMatrixExportOptions(raw, matrix.title)
    const engine = paths.engine
    const python = paths.python
    needMatrix(path.isAbsolute(python), "matrix_io")

    const id = randomUUID()
    const inputs = path.join(w.inputs, ".ks-reports")
    const snapshot = path.join(inputs, id)
    const runtime = path.join(w.repro, "report-" + id)
    const output = path.join(runtime, "files")
    const root = path.join(w.root, "evidence-matrix-reports")

    directory(root)
    directory(inputs)
    mkdirSync(snapshot, { mode: 0o700 })
    directory(snapshot)
    directory(w.repro)
    mkdirSync(runtime, { mode: 0o700 })
    directory(runtime)

    const models: EvidenceMatrixReportRecord["models"] = []
    const sectionsMeta: EvidenceMatrixReportRecord["sections"] = []
    const snapshots: { file: string; source: string; sourceStamp: string; savedStamp: string; sha256: string; bytes: number }[] = []
    const deliveryManifestPins = new Map<string, { sha256: string; bytes: number }>()

    let modelIndex = 0
    for (const section of matrix.sections) {
      const modelIds: string[] = []
      for (const item of section.entries) {
        const { entry, sourceRoot, manifestPath, manifestSha256, manifestBytes } = resolveAuthoritativeEntry(w, item.deliveryId, item.modelPath, item.label, item.role)
        needMatrix(entry.sha256 === item.sha256 && entry.bytes === item.bytes, "matrix_changed")
        const existingPin = deliveryManifestPins.get(manifestPath)
        if (existingPin) {
          needMatrix(existingPin.sha256 === manifestSha256 && existingPin.bytes === manifestBytes, "matrix_changed")
        } else {
          deliveryManifestPins.set(manifestPath, { sha256: manifestSha256, bytes: manifestBytes })
        }

        const modelId = `model-${modelIndex}`
        const saved = path.join(snapshot, `${modelId}.json`)
        const expected = { sha256: entry.sha256, bytes: entry.bytes }
        const stamps = copied(w, sourceRoot, item.modelPath, saved, MODEL_LIMIT, expected)
        snapshots.push({ file: saved, source: path.join(sourceRoot, item.modelPath), ...stamps, ...expected })

        models.push({
          id: modelId,
          deliveryId: entry.deliveryId,
          threadId: entry.threadId,
          sectionKey: section.key,
          sectionTitle: section.title,
          path: entry.modelPath,
          label: entry.label,
          role: entry.role,
          sha256: entry.sha256,
          bytes: entry.bytes,
          ...(entry.provenance ? { provenance: entry.provenance } : {}),
          verification: entry.verification,
          ...(entry.credibilityTier ? { credibilityTier: entry.credibilityTier } : {}),
          ...(entry.credibilityLabel ? { credibilityLabel: entry.credibilityLabel } : {}),
        })
        modelIds.push(modelId)
        modelIndex++
      }
      sectionsMeta.push({
        key: section.key,
        title: section.title,
        modelIds,
      })
    }

    needMatrix(models.length >= 1 && models.length <= MAX_ENTRIES, "matrix_invalid")
    checkScope()
    const renderer = captureReportRenderer(w, id, engine)
    const rendererFingerprint = renderer.digest

    const manifest = path.join(snapshot, "request.json")
    const requestPayload = {
      schema: "killstata_matrix_report_request",
      version: 1,
      workspaceId: path.basename(w.root),
      exportId: id,
      sections: sectionsMeta,
      models: models.map((model, i) => ({
        id: model.id,
        deliveryId: model.deliveryId,
        threadId: model.threadId,
        sectionKey: model.sectionKey,
        sectionTitle: model.sectionTitle,
        label: model.label,
        role: model.role,
        file: `model-${i}.json`,
        sha256: model.sha256,
        bytes: model.bytes,
        ...(model.provenance ? { provenance: model.provenance } : {}),
        verification: model.verification,
        ...(model.credibilityTier ? { credibilityTier: model.credibilityTier } : {}),
        ...(model.credibilityLabel ? { credibilityLabel: model.credibilityLabel } : {}),
      })),
      options,
    }
    const requestRaw = Buffer.from(JSON.stringify(requestPayload) + "\n")
    needMatrix(requestRaw.length <= META_LIMIT, "matrix_invalid")
    writeFileSync(manifest, requestRaw, { flag: "wx", mode: 0o444 })
    chmodSync(manifest, 0o444)
    const requestStamp = stable(manifest, META_LIMIT).stamp

    const check = () => {
      checkScope()
      const fixed = readReportRenderer(w, id)
      needMatrix(
        paths.python === python &&
          fixed?.digest === rendererFingerprint &&
          fixed.origin === renderer.origin &&
          fixed.codeRoot === renderer.codeRoot,
        "matrix_changed",
      )
      const manifestNow = stable(manifest, META_LIMIT)
      needMatrix(
        manifestNow.stamp === requestStamp &&
          manifestNow.raw.equals(requestRaw) &&
          hasExpectedFileMode(manifestNow.mode, 0o444),
        "matrix_changed",
      )
      for (const [mPath, expectedManifest] of deliveryManifestPins) {
        const currentManifest = stable(mPath, META_LIMIT)
        needMatrix(currentManifest.raw.length === expectedManifest.bytes && hash(currentManifest.raw) === expectedManifest.sha256, "matrix_changed")
      }
      for (const item of snapshots) {
        for (const [file, expectedStamp] of [
          [item.source, item.sourceStamp],
          [item.file, item.savedStamp],
        ]) {
          const value = stable(file!, MODEL_LIMIT)
          needMatrix(value.stamp === expectedStamp && value.raw.length === item.bytes && hash(value.raw) === item.sha256, "matrix_changed")
        }
      }
    }

    check()
    const cacheEnv = reproEnv()
    const result = await exec(
      [python, "-P", "-m", "killstata_econometrics_engine.report_export", "--manifest", manifest, "--output", output],
      runtime,
      buildPythonSubprocessEnv(python, {
        PYTHONPATH: path.join(renderer.codeRoot, "src"),
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONHASHSEED: "0",
        MPLBACKEND: "Agg",
        MPLCONFIGDIR: cacheEnv.MPLCONFIGDIR!,
        XDG_CACHE_HOME: cacheEnv.XDG_CACHE_HOME!,
        NUMBA_CACHE_DIR: cacheEnv.NUMBA_CACHE_DIR!,
      }),
      600_000,
    )
    checkScope()
    if (result.timedOut || result.exitCode !== 0 || typeof result.stdout !== "string" || Buffer.byteLength(result.stdout) > 65536) {
      const detail = extractReportFailureDetail(result)
      throw new EvidenceMatrixError("matrix_failed", detail ? `证据矩阵导出未完成：${detail}` : undefined)
    }
    check()
    const files = fileManifest(json(Buffer.from(result.stdout)), id, REPORT_FILE_NAMES)
    directories(output)
    needMatrix(readdirSync(output).sort().join("\0") === [...REPORT_FILE_NAMES].sort().join("\0"), "matrix_failed")

    const privateRoot = path.join(root, id)
    const privateFiles = path.join(privateRoot, "files")
    directories(root)
    mkdirSync(privateRoot, { mode: 0o700 })
    directory(privateRoot)
    mkdirSync(privateFiles, { mode: 0o700 })
    directory(privateFiles)
    for (const file of files) copied(w, output, file.path, path.join(privateFiles, file.path), FILE_LIMIT, file)
    check()
    for (const file of files) {
      const value = stable(path.join(privateFiles, file.path), FILE_LIMIT)
      needMatrix(hasExpectedFileMode(value.mode, 0o444) && value.raw.length === file.bytes && hash(value.raw) === file.sha256, "matrix_changed")
    }

    const record: EvidenceMatrixReportRecord = {
      schema: "killstata_report",
      version: 1,
      kind: "evidence_matrix",
      id,
      workspaceId: path.basename(w.root),
      deliveryId: null,
      threadId: null,
      createdAt: Date.now(),
      rendererFingerprint,
      options,
      sections: sectionsMeta,
      models,
      files,
      notice: REPORT_NOTICE,
    }
    validMatrixRecord(w, id, record)
    const recordRaw = Buffer.from(JSON.stringify(record) + "\n")
    needMatrix(recordRaw.length <= META_LIMIT, "matrix_invalid")
    const recordPath = path.join(privateRoot, "manifest.json")
    directories(privateRoot)
    writeFileSync(recordPath, recordRaw, { flag: "wx", mode: 0o600 })
    needMatrix(stable(recordPath, META_LIMIT).raw.equals(recordRaw), "matrix_changed")
    check()
    directories(root)
    linkSync(recordPath, path.join(root, id + ".json"))
    return record
  } catch (error) {
    if (error instanceof EvidenceMatrixError) throw error
    if (error instanceof ReportsError) {
      const codeMap: Record<ReportsError["code"], MatrixErrorCode> = {
        report_invalid: "matrix_invalid",
        report_missing: "matrix_missing",
        report_spec_missing: "matrix_invalid",
        report_changed: "matrix_changed",
        report_cancelled: "matrix_cancelled",
        report_failed: "matrix_failed",
        report_io: "matrix_io",
      }
      throw new EvidenceMatrixError(codeMap[error.code])
    }
    throw new EvidenceMatrixError("matrix_io")
  }
}
