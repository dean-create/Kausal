// 工作区输入/输出文件、上传、本地导入、读取确认、预览、数据字典与参考锚点路由。
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs"
import path from "node:path"
import type {
  DataDictionaryRelation,
  DataDictionaryResponse,
  InputPreviewResponse,
  InputReadConfirmResponse,
  ReferenceAnchorsResponse,
  WorkspaceFiles,
} from "../../../../packages/contract/src"
import { paths } from "../config"
import { DataDictionaryError, MAX_DICTIONARY_FILE_BYTES, MAX_DICTIONARY_RELATIONS, readDictionary, updateDictionary } from "../data-dictionary"
import { DataProfileRequestError } from "../data-profile"
import { resolveOutput } from "../delivery"
import { dictionaryBinding, dictionaryBindingOf, inspectDictionaryWithProfile } from "../dictionary-service"
import { ensureProfile, needsConfirmation, readProfile, readSpec, readState, removeReadMeta, saveReadPreferences, saveSpec, SpecError, validateEncoding, waitForProfile } from "../inputs-read"
import { copyFileReflinkSync } from "../lib/file-safety"
import { copyIntoInputs, listSourceDirFiles, listSourceDirFolders, LocalFileError, resolveRevealDirectory, resolveSafeSourceFile, revealDirectory } from "../local-files"
import { buildStructuredPreviewWithEtag, StructuredPreviewError, verifyPdfMagic } from "../preview"
import { redact } from "../redact"
import { readWorkspaceSourceDir, trashFile, workspaceExists } from "../workspaces"
import { executeWorkspaceFileAction, resolveWorkspaceFileAction } from "../workspace-file-actions"
import {
  BoundedJsonError,
  fail,
  INLINE_PDF_CSP,
  json,
  MAX_UPLOAD,
  readBoundedJson,
  resolveSafeInputFile,
  safeInputRelName,
  safeUploadName,
  UploadError,
  walk,
  type WorkspaceRouteContext,
} from "./context"

function serveWorkspaceFile(fullPath: string, url: URL): Response {
  const wantInline = url.searchParams.get("inline") === "1"
  const isPdf = /\.pdf$/i.test(fullPath)
  const inline = wantInline && (/\.(png|jpe?g)$/i.test(fullPath) || isPdf)
  if (inline && isPdf) {
    try { verifyPdfMagic(fullPath) } catch (e) {
      if (e instanceof StructuredPreviewError) return json({ error: e.message, code: e.code }, e.status)
      throw e
    }
  }
  return new Response(Bun.file(fullPath), {
    headers: {
      ...(inline && isPdf ? { "content-type": "application/pdf", "cache-control": "private, no-store", "content-security-policy": INLINE_PDF_CSP } : {}),
      "x-content-type-options": "nosniff",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(fullPath))}`,
    },
  })
}

export async function handleInputsRoutes(req: Request, url: URL, wsCtx: WorkspaceRouteContext): Promise<Response | null> {
  const { ctx, id, wp, w, rest } = wsCtx
  const { dataProfiles, dictionaryService } = ctx
  const m = req.method

  if (rest === "/sample-data" && m === "POST") {
    const sampleName = "低碳城市试点企业面板.csv"
    const dst = path.join(wp.inputs, sampleName)
    mkdirSync(wp.inputs, { recursive: true })
    if (existsSync(dst)) return json({ ok: true, path: sampleName, size: statSync(dst).size, alreadyExisted: true })
    const candidates = [
      path.join(paths.webDist, "demos", "low-carbon-did-v1", "inputs", sampleName),
      path.join(paths.harnessRoot, "apps", "web", "public", "demos", "low-carbon-did-v1", "inputs", sampleName),
    ]
    const src = candidates.find((c) => existsSync(c))
    if (!src) return fail(404, "内置示例数据文件不存在")
    copyFileReflinkSync(src, dst)
    w.filesChanged()
    return json({ ok: true, path: sampleName, size: statSync(dst).size, alreadyExisted: false }, 201)
  }

  if (rest === "/reveal" && m === "POST") {
    const body = await readBoundedJson(req)
    try {
      revealDirectory(resolveRevealDirectory(wp, body, { sourceDir: readWorkspaceSourceDir(wp), extraDenied: [paths.harnessRoot] }))
      return json({ ok: true })
    } catch (e) {
      if (e instanceof LocalFileError) return fail(e.status, e.message)
      throw e
    }
  }

  if (rest === "/file-action" && m === "POST") {
    const body = await readBoundedJson(req)
    try {
      const resolved = resolveWorkspaceFileAction(wp, body, { sourceDir: readWorkspaceSourceDir(wp), extraDenied: [paths.harnessRoot] })
      executeWorkspaceFileAction(resolved.full, resolved.action)
      return json({ ok: true, action: resolved.action })
    } catch (e) {
      if (e instanceof LocalFileError) return fail(e.status, e.message)
      throw e
    }
  }

  if (rest === "/files" && m === "GET") {
    const inputs = walk(wp.inputs).map((f) => {
      if (needsConfirmation(f.path)) ensureProfile(wp, f.path, (p) => w.profileInput(p), () => w.filesChanged())
      const read = readState(wp, f.path)
      return read ? { ...f, read } : f
    })
    const sourceDir = readWorkspaceSourceDir(wp)
    const sourceFiles = sourceDir ? listSourceDirFiles(sourceDir, { extraDenied: [paths.harnessRoot] }) : undefined
    const sourceDirs = sourceDir ? listSourceDirFolders(sourceDir, { extraDenied: [paths.harnessRoot] }) : undefined
    return json({ inputs, outputs: walk(wp.outputs), ...(sourceDir ? { sourceDir, sourceFiles, sourceDirs } : {}) } satisfies WorkspaceFiles)
  }

  if (rest === "/source/stage" && m === "POST") {
    const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.path !== "string" || !body.path.trim()) return fail(400, "缺少要载入的文件路径")
    const sourceDir = readWorkspaceSourceDir(wp)
    if (!sourceDir) return fail(404, "项目未绑定本地工作目录")
    let safe
    try { safe = resolveSafeSourceFile(sourceDir, body.path.trim(), { extraDenied: [paths.harnessRoot] }) }
    catch (e) { if (e instanceof LocalFileError) return fail(e.status, e.message); throw e }
    const limit = Number(process.env.KILLSTATA_MAX_UPLOAD ?? MAX_UPLOAD)
    try {
      const name = await copyIntoInputs(wp.inputs, safe.full, { limit })
      if (needsConfirmation(name)) ensureProfile(wp, name, (pr) => w.profileInput(pr), () => w.filesChanged())
      w.filesChanged()
      return json({ path: name, size: statSync(path.join(wp.inputs, name)).size, read: readState(wp, name) }, 201)
    } catch (e) {
      if (e instanceof LocalFileError) return fail(e.status, e.message)
      throw e
    }
  }

  const proposal = /^\/files\/inputs\/([^/]+)\/dictionary\/proposals(?:\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}))?$/.exec(rest)
  if (proposal) {
    if (m !== "GET") return fail(405, "不支持的操作")
    try {
      if ([...url.searchParams.keys()].length) throw new DataDictionaryError("dictionary_invalid")
      let name: string
      try { name = decodeURIComponent(proposal[1]!); if (safeUploadName(name) !== name) throw Error() } catch { throw new DataDictionaryError("dictionary_invalid") }
      const access = dictionaryService(id, w)
      return json(proposal[2] ? await access.proposal(name, proposal[2]) : await access.proposals(name))
    } catch (error) {
      if (!workspaceExists(id)) return fail(404, "工作区不存在")
      if (error instanceof DataProfileRequestError) return json({ error: error.message, code: error.code }, error.status)
      const failure = error instanceof DataDictionaryError ? error : new DataDictionaryError("dictionary_unavailable")
      return json({ error: failure.message, code: failure.code }, failure.code === "dictionary_invalid" ? 400 : failure.code === "dictionary_limit" ? 413 : failure.code === "dictionary_conflict" ? 409 : 503)
    }
  }

  const dictionary = /^\/files\/inputs\/([^/]+)\/dictionary$/.exec(rest)
  if (dictionary) {
    if (m !== "GET" && m !== "PUT") return fail(405, "不支持的操作")
    const invalid = () => new DataDictionaryError("dictionary_invalid")
    const conflict = () => new DataDictionaryError("dictionary_conflict")
    try {
      let name: string
      try { name = decodeURIComponent(dictionary[1]!); if (safeUploadName(name) !== name) throw invalid() } catch { throw invalid() }
      let body: any
      if (m === "GET") { if ([...url.searchParams.keys()].some(k => k !== "jobId")) throw invalid() }
      else {
        if ([...url.searchParams.keys()].length) throw invalid()
        try {
          const raw = Buffer.alloc(MAX_DICTIONARY_FILE_BYTES); let size = 0
          if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) { if (size + chunk.byteLength > raw.length) throw new DataDictionaryError("dictionary_limit"); raw.set(chunk, size); size += chunk.byteLength }
          body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, size)))
        } catch (error) { if (error instanceof DataDictionaryError) throw error; throw invalid() }
        const fields = ["expectedBinding", "expectedRevision", "changes", ...(Object.hasOwn(body ?? {}, "relations") ? ["relations"] : [])]
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== fields.length || fields.some(k => !Object.hasOwn(body, k)) || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 || !Array.isArray(body.changes) || body.relations !== undefined && !Array.isArray(body.relations)) throw invalid()
        body.expectedBinding = dictionaryBinding(body.expectedBinding)
        if (body.relations?.length > MAX_DICTIONARY_RELATIONS) throw new DataDictionaryError("dictionary_limit")
      }
      if (!workspaceExists(id)) return fail(404, "工作区不存在")
      const access = dictionaryService(id, w), observation = m === "PUT" ? access.observe() : undefined
      const owned = (input: string, query = new URLSearchParams()) => observation ? observation.profile(input, query) : access.profile(input, query)
      const profile = await owned(name, m === "GET" ? url.searchParams : undefined)
      if (!workspaceExists(id)) return fail(404, "工作区不存在")
      const response = { schema: "killstata_data_dictionary_response" as const, version: 1 as const, workspaceId: id, inputName: name, jobId: profile.jobId }
      if (profile.status !== "ready") {
        if (m === "PUT") return json({ error: profile.status === "pending" ? "数据画像尚未就绪，请稍后刷新。" : profile.message, code: profile.status === "pending" ? "dictionary_not_ready" : profile.code }, 409)
        return json(profile.status === "pending" ? { ...response, status: "pending" } satisfies DataDictionaryResponse : { ...response, status: "failed", code: profile.code, message: profile.message } satisfies DataDictionaryResponse, profile.status === "pending" ? 202 : 200)
      }
      const binding = dictionaryBindingOf(profile)
      const dictOpts = { variableLabels: profile.profile.variableLabels }
      if (m === "GET") {
        const current = readDictionary(wp, binding, dictOpts)
        const { consistencyIssues, suggestions } = inspectDictionaryWithProfile(wp, current, profile.profile)
        return json({ ...response, status: "ready", binding, dictionary: current, ...(consistencyIssues.length ? { consistencyIssues } : {}), ...(suggestions.length ? { suggestions } : {}) } satisfies DataDictionaryResponse)
      }
      if (JSON.stringify(body.expectedBinding) !== JSON.stringify(binding)) throw conflict()
      for (const relation of (body.relations ?? []) as DataDictionaryRelation[]) {
        const fields = ["other", "columns", "otherColumns", "meaning", "note"]
        if (!relation || typeof relation !== "object" || Array.isArray(relation) || Object.keys(relation).length !== fields.length || fields.some(k => !Object.hasOwn(relation, k))) throw invalid()
        const other = dictionaryBinding(relation.other)
        if (other.workspaceId !== id) throw conflict()
        if (other.inputName === name) throw invalid()
        if (safeUploadName(other.inputName) !== other.inputName) throw invalid()
        const actual = await owned(other.inputName)
        if (actual.status !== "ready") return json({ error: actual.status === "pending" ? "关系所指数据的画像尚未就绪，请稍后刷新。" : actual.message, code: actual.status === "pending" ? "dictionary_not_ready" : actual.code }, 409)
        if (JSON.stringify(other) !== JSON.stringify(dictionaryBindingOf(actual))) throw conflict()
      }
      if (!workspaceExists(id)) return fail(404, "工作区不存在")
      observation!.verify()
      const saved = updateDictionary(wp, binding, body.expectedRevision, body.changes, body.relations, dictOpts)
      w.dictionaryChanged({ inputName: name, revision: saved.revision, digest: saved.digest })
      const { consistencyIssues, suggestions } = inspectDictionaryWithProfile(wp, saved, profile.profile)
      return json({ ...response, status: "ready", binding, dictionary: saved, ...(consistencyIssues.length ? { consistencyIssues } : {}), ...(suggestions.length ? { suggestions } : {}) } satisfies DataDictionaryResponse)
    } catch (error) {
      if (!workspaceExists(id)) return fail(404, "工作区不存在")
      if (error instanceof DataProfileRequestError) { if (m === "PUT" && error.status === 404) return json({ error: "数据来源已变化，请刷新后保存。", code: "dictionary_conflict" }, 409); return json({ error: error.message, code: error.code }, error.status) }
      const failure = error instanceof DataDictionaryError ? error : new DataDictionaryError("dictionary_unavailable")
      return json({ error: failure.message, code: failure.code }, failure.code === "dictionary_invalid" ? 400 : failure.code === "dictionary_limit" ? 413 : failure.code === "dictionary_unavailable" ? 503 : 409)
    }
  }

  const dp = /^\/files\/inputs\/([^/]+)\/data-profile$/.exec(rest)
  if (dp) {
    if (m !== "GET") return fail(405, "不支持的操作")
    let name: string
    try { name = decodeURIComponent(dp[1]!) } catch { return json({ error: "文件名无效。", code: "invalid_request" }, 400) }
    try {
      const profile = await dataProfiles.get(id, wp, name, url.searchParams, (file, output) => w.profileDataInput(file, output))
      return json(profile, profile.status === "pending" ? 202 : 200)
    } catch (error) { if (error instanceof DataProfileRequestError) return json({ error: error.message, code: error.code }, error.status); throw error }
  }

  const rd = /^\/files\/inputs\/([^/]+)\/(profile|read-spec)$/.exec(rest)
  if (rd) {
    let name: string
    try { name = safeUploadName(decodeURIComponent(rd[1]!)) } catch (e) { return fail(400, (e as Error).message) }
    if (!existsSync(path.join(wp.inputs, name)) || !needsConfirmation(name)) return fail(404, "不是需要确认读取方式的输入文件")
    if (rd[2] === "profile" && m === "GET") {
      const prof = readProfile(wp, name); if (!prof) return fail(404, "读取说明还在生成")
      return json({ profile: prof, spec: readSpec(wp, name) ?? null, state: readState(wp, name) })
    }
    if (rd[2] === "read-spec" && m === "PUT") {
      if (w.hasActive()) return json({ error: "有研究正在运行，结束后再修改读取方式", code: "turn_in_progress" }, 409)
      try { const spec = saveSpec(wp, name, await readBoundedJson(req)); dataProfiles.invalidate(id, name); w.filesChanged(); return json({ spec, state: readState(wp, name) }) }
      catch (e) { if (e instanceof BoundedJsonError) throw e; if (e instanceof SpecError) return fail(400, e.message); throw e }
    }
    return fail(405, "不支持的操作")
  }

  if (rest === "/inputs/preview") {
    if (m !== "GET") return fail(405, "不支持的操作")
    const allowedQuery = new Set(["path", "scope", "offset", "limit", "colOffset", "colLimit", "encoding", "labels", "sheet"])
    for (const k of url.searchParams.keys()) if (!allowedQuery.has(k)) return fail(400, `不支持的查询参数：${k}`)
    const rawScope = url.searchParams.get("scope") ?? "inputs"
    if (rawScope !== "inputs" && rawScope !== "source") return fail(400, "scope 必须是 inputs 或 source")
    let name: string, fullPath: string
    if (rawScope === "source") {
      const rawPath = url.searchParams.get("path")
      if (!rawPath) return fail(400, "缺少预览文件路径")
      const sourceDir = readWorkspaceSourceDir(wp)
      if (!sourceDir) return fail(404, "项目未绑定本地工作目录")
      try { const safe = resolveSafeSourceFile(sourceDir, rawPath, { extraDenied: [paths.harnessRoot] }); name = safe.rel; fullPath = safe.full }
      catch (e) { if (e instanceof LocalFileError) return fail(e.status, e.message); throw e }
    } else {
      try { name = safeInputRelName(url.searchParams.get("path")) } catch (e) { return fail(400, (e as Error).message) }
      const resolved = resolveSafeInputFile(wp.inputs, name)
      if ("error" in resolved) return fail(resolved.status, resolved.error)
      fullPath = resolved.full
    }
    if (![".csv", ".tsv", ".xlsx", ".xlsm", ".xls", ".dta", ".sav", ".zsav", ".parquet", ".pq"].includes(path.extname(name).toLowerCase())) {
      return fail(415, "该文件格式不支持表格分页预览")
    }
    let offset = 0
    const rawOffset = url.searchParams.get("offset")
    if (rawOffset !== null) {
      if (!/^\d+$/.test(rawOffset)) return fail(400, "offset 必须是非负整数")
      offset = Number(rawOffset)
      if (!Number.isSafeInteger(offset) || offset < 0) return fail(400, "offset 必须是非负整数")
    }
    let limit = 50
    const rawLimit = url.searchParams.get("limit")
    if (rawLimit !== null) {
      if (!/^\d+$/.test(rawLimit)) return fail(400, "limit 必须是正整数")
      const parsedLimit = Number(rawLimit)
      if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) return fail(400, "limit 必须是正整数")
      limit = Math.min(parsedLimit, 1000)
    }
    let colOffset: number | undefined
    const rawColOffset = url.searchParams.get("colOffset")
    if (rawColOffset !== null) {
      if (!/^\d+$/.test(rawColOffset)) return fail(400, "colOffset 必须是非负整数")
      const parsedColOffset = Number(rawColOffset)
      if (!Number.isSafeInteger(parsedColOffset) || parsedColOffset < 0) return fail(400, "colOffset 必须是非负整数")
      colOffset = parsedColOffset
    }
    let colLimit: number | undefined
    const rawColLimit = url.searchParams.get("colLimit")
    if (rawColLimit !== null) {
      if (!/^\d+$/.test(rawColLimit)) return fail(400, "colLimit 必须是 1-200 的整数")
      const parsedColLimit = Number(rawColLimit)
      if (!Number.isSafeInteger(parsedColLimit) || parsedColLimit < 1 || parsedColLimit > 200) return fail(400, "colLimit 必须是 1-200 的整数")
      colLimit = parsedColLimit
    }
    let encoding: string | undefined
    const rawEnc = url.searchParams.get("encoding")
    if (rawEnc !== null) { try { encoding = validateEncoding(rawEnc) } catch (e) { return fail(400, (e as Error).message) } }
    const savedRead = rawScope === "inputs" ? readState(wp, name) : undefined
    const rawLabels = url.searchParams.get("labels")
    let labels: "raw" | "labels" = savedRead?.useValueLabels === true ? "labels" : "raw"
    if (rawLabels !== null) {
      if (rawLabels !== "raw" && rawLabels !== "labels") return fail(400, "labels 必须是 raw 或 labels")
      labels = rawLabels
    }
    const sheet = url.searchParams.get("sheet") ?? undefined
    if (sheet !== undefined) {
      if (!sheet || sheet.includes("\0")) return fail(400, "sheet 参数无效")
      if (!needsConfirmation(name)) return fail(400, "非 Excel 文件不支持 sheet 参数")
    }
    try {
      const preview = (await w.previewInput(fullPath, {
        encoding: encoding ?? savedRead?.encoding, labels, sheet, offset, limit,
        ...(colOffset !== undefined ? { colOffset } : {}), ...(colLimit !== undefined ? { colLimit } : {}),
      })) as InputPreviewResponse
      if (encoding && (encoding === "latin1" || encoding === "iso-8859-1")) preview.encoding = encoding
      if (preview.totalCols === undefined) {
        const allCols = Array.isArray(preview.columns) ? preview.columns : []
        preview.totalCols = allCols.length
        if (colOffset !== undefined || colLimit !== undefined) {
          const effColOffset = colOffset ?? 0, effColLimit = colLimit ?? Math.max(1, allCols.length)
          const slicedCols = allCols.slice(effColOffset, effColOffset + effColLimit)
          preview.columns = slicedCols
          preview.rows = Array.isArray(preview.rows) ? preview.rows.map((row) => Object.fromEntries(slicedCols.map((c) => [c, row[c]]))) : []
          preview.colOffset = effColOffset; preview.colLimit = effColLimit
        } else { preview.colOffset = 0; preview.colLimit = allCols.length }
      } else {
        if (preview.colOffset === undefined) preview.colOffset = colOffset ?? 0
        if (preview.colLimit === undefined) preview.colLimit = colLimit ?? preview.columns.length
      }
      return json(preview)
    } catch (e) {
      const code = (e as Error & { code?: string }).code
      const status = code === "DATA_FILE_NOT_FOUND" ? 404 : code === "DATA_FORMAT_UNSUPPORTED" ? 415 : code === "DATA_ENCODING_ERROR" || code === "INVALID_ARGUMENT" || code === "DATA_SHEET_NOT_FOUND" ? 400 : 422
      return json({ error: (e as Error).message, ...(code ? { code } : {}) }, status)
    }
  }

  if (rest === "/inputs/read") {
    if (m !== "POST") return fail(405, "不支持的操作")
    if (w.hasActive()) return json({ error: "有研究正在运行，结束后再修改读取方式", code: "turn_in_progress" }, 409)
    const body = await readBoundedJson(req)
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体必须是对象")
    const allowedBody = new Set(["path", "encoding", "useValueLabels", "sheet", "headerRow", "headerRows", "nameRow", "namesMode", "footerRows", "textColumns", "textColumnIndexes"])
    for (const k of Object.keys(body)) if (!allowedBody.has(k)) return fail(400, `不支持的参数：${k}`)
    let name: string
    try { name = safeInputRelName(body.path) } catch (e) { return fail(400, (e as Error).message) }
    const resolved = resolveSafeInputFile(wp.inputs, name)
    if ("error" in resolved) return fail(resolved.status, resolved.error)
    if (![".csv", ".tsv", ".xlsx", ".xlsm", ".xls", ".dta", ".sav", ".zsav", ".parquet", ".pq"].includes(path.extname(name).toLowerCase())) {
      return fail(415, "该文件格式不支持数据读取配置")
    }
    try {
      let spec: any
      if (needsConfirmation(name)) { await waitForProfile(wp, name); spec = saveSpec(wp, name, body) }
      else {
        for (const k of ["sheet", "headerRow", "headerRows", "nameRow", "namesMode", "footerRows", "textColumns", "textColumnIndexes"]) {
          if (body[k] !== undefined) return fail(400, `非 Excel 文件不支持参数：${k}`)
        }
        spec = saveReadPreferences(wp, name, { encoding: body.encoding, useValueLabels: body.useValueLabels })
      }
      dataProfiles.invalidate(id, name); w.filesChanged()
      return json({
        ok: true, path: name,
        ...(typeof spec.encoding === "string" ? { encoding: spec.encoding } : {}),
        ...(typeof spec.useValueLabels === "boolean" ? { useValueLabels: spec.useValueLabels } : {}),
        read: readState(wp, name),
      } satisfies InputReadConfirmResponse)
    } catch (e) { if (e instanceof SpecError) return fail(400, e.message); throw e }
  }

  if (rest === "/preview/structured") {
    if (m !== "GET") return fail(405, "不支持的操作")
    const allowedQuery = new Set(["path", "scope", "sheet", "maxRows"])
    for (const k of url.searchParams.keys()) {
      if (!allowedQuery.has(k) || url.searchParams.getAll(k).length !== 1) return fail(400, `不支持的预览查询参数：${k}`)
    }
    const rawPath = url.searchParams.get("path")
    if (!rawPath) return fail(400, "缺少预览文件路径")
    const rawScope = url.searchParams.get("scope") ?? "files"
    if (rawScope !== "files" && rawScope !== "inputs" && rawScope !== "source") return fail(400, "scope 必须是 files、inputs 或 source")
    const rawSheet = url.searchParams.get("sheet") ?? undefined
    if (rawSheet !== undefined && (!rawSheet || rawSheet.includes("\0"))) return fail(400, "sheet 参数无效")
    let maxRows = 200
    const rawMaxRows = url.searchParams.get("maxRows")
    if (rawMaxRows !== null) {
      if (!/^[1-9][0-9]*$/.test(rawMaxRows)) return fail(400, "maxRows 必须是 1 至 500 的整数")
      const n = Number(rawMaxRows)
      if (!Number.isSafeInteger(n) || n < 1 || n > 500) return fail(400, "maxRows 必须是 1 至 500 的整数")
      maxRows = n
    }
    try {
      const { response, etag } = await buildStructuredPreviewWithEtag(id, wp, { path: rawPath, scope: rawScope, ...(rawSheet !== undefined ? { sheet: rawSheet } : {}), maxRows })
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag, "cache-control": "private, no-cache" } })
      return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json; charset=utf-8", etag, "cache-control": "private, no-cache" } })
    } catch (e) {
      if (e instanceof StructuredPreviewError) return json({ error: e.message, code: e.code }, e.status)
      return json({ error: redact((e as Error).message), code: "preview_failed" }, 422)
    }
  }

  if (rest === "/references/anchors") {
    if (m !== "GET") return fail(405, "不支持的操作")
    for (const k of url.searchParams.keys()) if (k !== "path") return fail(400, `不支持的查询参数：${k}`)
    const rawPath = url.searchParams.get("path")
    let filename: string | undefined
    if (rawPath !== null) {
      try { filename = safeInputRelName(rawPath) } catch (e) { return fail(400, (e as Error).message) }
      const resolved = resolveSafeInputFile(wp.inputs, filename)
      if ("error" in resolved) return fail(resolved.status, resolved.error)
      if (![".pdf", ".docx"].includes(path.extname(filename).toLowerCase())) return fail(415, "参考锚点提取仅支持 .pdf 或 .docx 文件")
    }
    try { return json((await w.extractReferenceAnchors(wp.inputs, { filename, maxBytes: 256 * 1024 })) as ReferenceAnchorsResponse) }
    catch (e) {
      const code = (e as Error & { code?: string }).code
      const status = code === "DATA_FILE_NOT_FOUND" ? 404 : code === "INVALID_ARGUMENT" ? 400 : 422
      return json({ error: (e as Error).message, ...(code ? { code } : {}) }, status)
    }
  }

  if (rest === "/import" && m === "POST") {
    const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return {} })) as any
    const srcPaths: unknown = body.paths
    if (!Array.isArray(srcPaths) || !srcPaths.length || srcPaths.length > 50 || srcPaths.some((x) => typeof x !== "string")) return fail(400, "paths 需要 1 到 50 个文件路径")
    const limit = Number(process.env.KILLSTATA_MAX_UPLOAD ?? MAX_UPLOAD)
    const imported: { path: string; size: number }[] = [], failed: { path: string; error: string }[] = []
    for (const src of srcPaths as string[]) {
      try {
        const name = await copyIntoInputs(wp.inputs, src, { limit })
        if (needsConfirmation(name)) ensureProfile(wp, name, (pr) => w.profileInput(pr), () => w.filesChanged())
        imported.push({ path: name, size: statSync(path.join(wp.inputs, name)).size })
      } catch (e) { failed.push({ path: src, error: e instanceof LocalFileError ? e.message : "导入失败" }) }
    }
    if (imported.length) w.filesChanged()
    return json({ imported, failed })
  }

  if (rest === "/files/inputs" && m === "POST") {
    let name: string
    try { name = safeUploadName(url.searchParams.get("name") ?? "") } catch (e) { return fail(400, (e as Error).message) }
    const target = path.join(wp.inputs, name)
    if (existsSync(target)) return fail(409, "同名文件已存在；原始数据不可覆盖")
    if (!req.body) return fail(400, "没有文件内容")
    const declared = Number(req.headers.get("content-length") ?? NaN)
    const limit = Number(process.env.KILLSTATA_MAX_UPLOAD ?? MAX_UPLOAD)
    if (Number.isFinite(declared) && declared > limit) return fail(413, `文件超过上限 ${limit} 字节`)
    const tmp = path.join(wp.inputs, `.upload-${randomBytes(6).toString("hex")}.tmp`)
    const out = Bun.file(tmp).writer(); let written = 0
    try {
      for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
        written += chunk.byteLength
        if (written > limit) throw new UploadError(413, `文件超过上限 ${limit} 字节`)
        out.write(chunk)
      }
      await out.end()
      if (Number.isFinite(declared) && declared !== written) throw new UploadError(400, `上传不完整：声明 ${declared} 字节，实际收到 ${written} 字节`)
      if (existsSync(target)) throw new UploadError(409, "同名文件已存在；原始数据不可覆盖")
      renameSync(tmp, target); chmodSync(target, 0o444)
      if (needsConfirmation(name)) ensureProfile(wp, name, (p) => w.profileInput(p), () => w.filesChanged())
      w.filesChanged()
      return json({ path: name, size: written, read: readState(wp, name) }, 201)
    } catch (e) {
      try { await out.end() } catch {}
      try { unlinkSync(tmp) } catch {}
      if (e instanceof UploadError) return fail(e.status, e.message)
      return fail(400, "上传中断：" + redact((e as Error).message))
    }
  }

  if (rest.startsWith("/files/outputs/") && m === "DELETE") {
    let full: string
    try { full = resolveOutput(wp, decodeURIComponent(rest.slice("/files/outputs/".length))) } catch (e) { return fail(404, (e as Error).message) }
    trashFile(wp, full); return json({ ok: true })
  }

  if (rest.startsWith("/files/source/") && m === "GET") {
    const sourceDir = readWorkspaceSourceDir(wp)
    if (!sourceDir) return fail(404, "项目未绑定本地工作目录")
    let rel: string
    try { rel = decodeURIComponent(rest.slice("/files/source/".length)) } catch { return fail(400, "文件路径编码无效") }
    let safe
    try { safe = resolveSafeSourceFile(sourceDir, rel, { extraDenied: [paths.harnessRoot] }) }
    catch (e) { if (e instanceof LocalFileError) return fail(e.status, e.message); throw e }
    return serveWorkspaceFile(safe.full, url)
  }

  if (rest.startsWith("/files/inputs/") && m === "GET") {
    let name: string
    try { name = safeInputRelName(decodeURIComponent(rest.slice("/files/inputs/".length))) } catch (e) { return fail(400, (e as Error).message) }
    const resolved = resolveSafeInputFile(wp.inputs, name)
    if ("error" in resolved) return fail(resolved.status, resolved.error)
    return serveWorkspaceFile(resolved.full, url)
  }

  if (rest.startsWith("/files/inputs/") && m === "DELETE") {
    let name: string
    try { name = safeInputRelName(decodeURIComponent(rest.slice("/files/inputs/".length))) } catch (e) { return fail(400, (e as Error).message) }
    const full = path.join(wp.inputs, name)
    if (!existsSync(full) || lstatSync(full).isSymbolicLink() || !lstatSync(full).isFile()) return fail(404, "文件不存在")
    const resolved = resolveSafeInputFile(wp.inputs, name)
    if ("error" in resolved) return fail(resolved.status, resolved.error)
    trashFile(wp, resolved.full); removeReadMeta(wp, name); dataProfiles.invalidate(id, name); w.filesChanged(); return json({ ok: true })
  }

  if (rest.startsWith("/files/outputs/") && m === "GET") {
    let full: string
    try { full = resolveOutput(wp, decodeURIComponent(rest.slice("/files/outputs/".length))) } catch (e) { return fail(404, (e as Error).message) }
    return serveWorkspaceFile(full, url)
  }

  return null
}
