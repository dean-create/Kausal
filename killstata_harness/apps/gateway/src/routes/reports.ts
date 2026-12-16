// 交付、论文表图报告、证据矩阵、便携复现包、L3 蒙特卡洛与 Stata .do 导出路由。
import { createHash, randomUUID } from "node:crypto"
import { cpSync, existsSync, mkdirSync, statSync } from "node:fs"
import path from "node:path"
import type { Delivery, MainSpec } from "../../../../packages/contract/src"
import { sanitizedPythonEnv } from "../codex-home"
import { paths } from "../config"
import { deliveryById, snapshotFile, writeDeliveryManifestAtomic } from "../delivery"
import { EvidenceMatrixError, exportEvidenceMatrix, getEvidenceMatrix, putEvidenceMatrix } from "../evidence-matrix"
import { currentMainSpec } from "../ledger"
import { atomicWriteFileSync, safeRmSync } from "../lib/file-safety"
import { buildPortableBundleCached, PortableReproductionError, streamZipEntries } from "../portable-repro"
import { StructuredPreviewError, verifyPdfMagic } from "../preview"
import { redact } from "../redact"
import { buildReportPortableBundle, ReportPortableReproductionError } from "../report-portable-repro"
import { buildStataDoForThread, buildStataDoScript, createReport, listReportCandidates, listReports, readReport, readReportFile, ReportsError } from "../reports"
import { readWorkspacePydepsManifest } from "../research-packages"
import { exportSampleFlowAppendixA1, SampleFlowAppendixError } from "../sample-flow-appendix"
import { readWorkspaceSourceDir, workspaceExists, type WorkspacePaths } from "../workspaces"
import { DEFAULT_JSON_LIMIT, fail, INLINE_PDF_CSP, json, readBoundedJson, type WorkspaceRouteContext } from "./context"

function reproReadme(d: Delivery, workspaceRoot?: string) {
  const r = d.reproduction
  const status = { reproduced: "已在干净目录中复现", mismatch: "复现结果与交付不一致", failed: "复现运行失败", not_comparable: "无法比较", not_requested: "未做复现检查" }[r.status]
  const pydeps = workspaceRoot ? readWorkspacePydepsManifest(workspaceRoot) : null
  const pydepsEntries = pydeps ? Object.values(pydeps.packages) : []
  const pydepsSection = pydepsEntries.length > 0
    ? `\n## 扩展依赖（pydeps）\n本次交付工作区通过受控扩展层额外安装了以下 Python 依赖（不修改核心底座环境）：\n${pydepsEntries.map((pkg) => `- \`${pkg.name}==${pkg.version}\`（来源：${pkg.source}）`).join("\n")}\n\n可使用如下命令补充安装：\n\n    uv pip install --only-binary=:all: ${pydepsEntries.map((pkg) => `${pkg.name}==${pkg.version}`).join(" ")}\n`
    : ""
  return `# ${d.title}

${d.summary}

## 内容
- \`files/\`：交付时冻结的文件（报告、表图、结果数据、程序）
- \`manifest.json\`：文件哈希、输入文件哈希、运行环境版本、复现检查结果

## 复现检查：${status}
${r.reason}

> ${r.note}
> 此交付的结论**未经独立核验**。

## 如何重新运行
${d.ledger?.managed ? "受管结果引用研究工作区保留的固定输入与代码，逐字节重放状态见上方。此下载包含所选冻结产物和证据清单，不包含完整输入与执行环境；不能脱离原研究工作区直接运行。附带的报告或自由脚本不表示已重新生成，详见逐文件复现记录。" : d.entrypoint ? `1. 准备与 \`manifest.json\` 中 \`inputs\` 哈希一致的原始数据文件。
2. 使用与 \`environment\` 相同或兼容的 Python 与库版本。
3. 在一个空目录中运行 \`python ${d.entrypoint}\`，程序只使用相对路径写出结果；
4. 把生成文件的 SHA-256 与 \`files\` 中的哈希比较。
注意：程序里读取原始数据的路径可能是绝对路径，需要按你的环境修改。` : "这次交付没有提供入口脚本。"}
${pydepsSection}`
}

const INTERCEPT_TERM_RE = /^(?:intercept|\(intercept\)|_cons|const|constant|cons)$/i

export function extractMonteCarloSpecHints(wp: WorkspacePaths, d: Delivery): {
  clusterColumns?: string[]
  fixedEffects?: string[]
  targetTerm?: string
  targetTerms?: string[]
} {
  const cleanStrings = (value: unknown): string[] =>
    Array.isArray(value)
      ? [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))]
      : []

  const decisions = Array.isArray(d.ledger?.decisions) ? d.ledger.decisions : []
  let mainSpec: MainSpec | undefined
  if (d.ledger?.mainSpecId) {
    mainSpec = decisions.find((item) => item.id === d.ledger?.mainSpecId && item.spec)?.spec
  }
  if (!mainSpec) {
    mainSpec = [...decisions]
      .filter((item) => item.kind === "main_spec" && item.decidedBy === "user" && item.spec)
      .reverse()
      .sort((a, b) => b.at - a.at)[0]?.spec
  }
  if (!mainSpec && typeof d.threadId === "string" && d.threadId) {
    try {
      mainSpec = currentMainSpec(wp, d.threadId)?.spec
    } catch {
      mainSpec = undefined
    }
  }
  if (!mainSpec) return {}
  const rawCluster = mainSpec.clusterBy ?? (mainSpec as Record<string, unknown>).clusters
  const clusterColumns = cleanStrings(rawCluster)
  const fixedEffects = cleanStrings(mainSpec.fixedEffects)
  const rawKeyVars = (mainSpec as Record<string, unknown>).keyVars
  const targetTerms = [...new Set([...cleanStrings(rawKeyVars), ...cleanStrings(mainSpec.explanatory)])].filter(
    (term) => !INTERCEPT_TERM_RE.test(term),
  )
  return {
    ...(clusterColumns.length > 0 ? { clusterColumns } : {}),
    ...(fixedEffects.length > 0 ? { fixedEffects } : {}),
    ...(targetTerms.length > 0 ? { targetTerm: targetTerms[0], targetTerms } : {}),
  }
}

export async function handleReportsRoutes(req: Request, url: URL, wsCtx: WorkspaceRouteContext): Promise<Response | null> {
  const { ctx, id, wp, w, rest } = wsCtx
  const m = req.method

  const stataDoThread = /^\/threads\/([^/]+)\/(?:stata-do|stata\.do)$/.exec(rest)
  if (stataDoThread) {
    if (m !== "GET") return fail(405, "不支持的操作")
    if (url.searchParams.size) return fail(400, "Stata 脚本请求参数无效。")
    try {
      const script = buildStataDoForThread(wp, stataDoThread[1]!)
      return new Response(script.content, { headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-disposition": `attachment; filename="${script.filename}"` } })
    } catch (error) {
      if (error instanceof ReportsError) return json({ error: error.message, code: error.code }, error.status)
      throw error
    }
  }

  const reportPortable = /^\/deliveries\/([0-9a-f-]+)\/report-reproduction-bundle$/.exec(rest)
  if (reportPortable) {
    if (m !== "POST") return fail(405, "不支持的操作")
    if (url.searchParams.size) return fail(400, "报告复现包请求参数无效。")
    const raw = new Uint8Array(4096); let length = 0
    if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
      if (length + chunk.byteLength > raw.length) return fail(413, "报告复现包请求过大。")
      raw.set(chunk, length); length += chunk.byteLength
    }
    let body: any
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, length))) }
    catch { return fail(400, "报告复现包请求须为有效JSON。") }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(" ") !== "recoverExactRenderer reportId" || body.recoverExactRenderer !== true || typeof body.reportId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.reportId)) {
      return fail(400, "须明确选择报告并允许原指纹精确恢复。")
    }
    try {
      const result = buildReportPortableBundle(wp, reportPortable[1]!, body.reportId, () => !req.signal.aborted && workspaceExists(id))
      return new Response(result.raw, { headers: { "content-type": "application/zip", "content-length": String(result.bytes), "x-content-sha256": result.sha256, "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("研究复现包-报告-" + body.reportId.slice(0, 8) + ".zip")}` } })
    } catch (error) {
      const failure = error instanceof ReportPortableReproductionError ? error : new ReportPortableReproductionError("report_portable_unavailable")
      return json({ error: failure.message, code: failure.code }, failure.status)
    }
  }

  const portable = /^\/deliveries\/([0-9a-f-]+)\/reproduction-bundle$/.exec(rest)
  if (portable) {
    if (m !== "GET") return fail(405, "不支持的操作")
    if (url.searchParams.size) return fail(400, "完整复现包请求参数无效。")
    try {
      const result = buildPortableBundleCached(wp, portable[1]!, () => !req.signal.aborted && workspaceExists(id))
      const headers = { "content-type": "application/zip", "content-length": String(result.bytes), "x-content-sha256": result.sha256, "etag": result.etag, "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("研究复现包-" + portable[1]!.slice(0, 8) + ".zip")}` }
      if (req.headers.get("if-none-match") === result.etag) return new Response(null, { status: 304, headers })
      return new Response(Bun.file(result.filePath), { headers })
    } catch (error) {
      const failure = error instanceof PortableReproductionError ? error : new PortableReproductionError("portable_unavailable")
      return json({ error: failure.message, code: failure.code }, failure.status)
    }
  }

  const stataDoDelivery = /^\/deliveries\/([^/]+)\/(?:stata-do|stata\.do)$/.exec(rest)
  if (stataDoDelivery) {
    if (m !== "GET") return fail(405, "不支持的操作")
    if (url.searchParams.size) return fail(400, "Stata 脚本请求参数无效。")
    try {
      const script = buildStataDoScript(wp, stataDoDelivery[1]!)
      return new Response(script.content, { headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-disposition": `attachment; filename="${script.filename}"` } })
    } catch (error) {
      if (error instanceof ReportsError) return json({ error: error.message, code: error.code }, error.status)
      throw error
    }
  }

  const appendixA1 = /^\/deliveries\/([^/]+)\/appendix-a1$/.exec(rest)
  if (appendixA1) {
    if (m !== "GET") return fail(405, "不支持的操作")
    for (const key of url.searchParams.keys()) {
      if (key !== "format" && key !== "preset") return fail(400, "附录表 A1 请求参数无效。")
    }
    if (url.searchParams.getAll("format").length > 1 || url.searchParams.getAll("preset").length > 1) {
      return fail(400, "附录表 A1 请求参数重复。")
    }
    try {
      const out = await exportSampleFlowAppendixA1(wp, appendixA1[1]!, {
        format: url.searchParams.get("format"),
        preset: url.searchParams.get("preset"),
      })
      const safeAscii = out.filename.replace(/[^A-Za-z0-9._-]/g, "_")
      return new Response(out.bytes, {
        headers: {
          "content-type": out.mimeType,
          "content-length": String(out.bytes.byteLength),
          "x-content-sha256": out.sha256,
          "x-content-type-options": "nosniff",
          "cache-control": "private, no-store",
          "content-disposition": `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(out.filename)}`,
        },
      })
    } catch (error) {
      if (error instanceof SampleFlowAppendixError) return json({ error: error.message, code: error.code }, error.status)
      return json({ error: "附录表 A1 导出失败。", code: "appendix_a1_failed" }, 500)
    }
  }

  const monteCarlo = /^\/deliveries\/([^/]+)\/monte-carlo$/.exec(rest)
  if (monteCarlo) {
    if (m !== "POST") return fail(405, "不支持的操作")
    const did = monteCarlo[1]!
    const d = deliveryById(wp, did)
    if (!d) return fail(404, "交付不存在")
    if (d.credibilityTier !== "L3" || d.ledger?.method?.implementation !== "handwritten" || d.provenance !== "script_reproduced" || !d.entrypoint) {
      return json({ error: "仅支持对已复现的 L3 手写估计量交付执行按需蒙特卡洛验证。", code: "monte_carlo_not_applicable" }, 409)
    }
    const mcLockKey = `${id}:${d.id}`
    if (ctx.runningMonteCarlo.has(mcLockKey)) {
      return json({ error: "该交付已有蒙特卡洛验证正在运行。", code: "monte_carlo_running" }, 409)
    }
    ctx.runningMonteCarlo.add(mcLockKey)
    let jobDir: string | undefined
    try {
      const body = await readBoundedJson(req, DEFAULT_JSON_LIMIT, { allowEmpty: true })
      if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体必须是对象。")
      for (const k of Object.keys(body)) if (k !== "reps") return fail(400, `不支持的参数：${k}`)
      const reps = body.reps === undefined ? 50 : body.reps
      if (typeof reps !== "number" || !Number.isInteger(reps) || reps < 50 || reps > 500) {
        return fail(400, "reps 必须是 50 至 500 之间的整数。")
      }
      const mainRel = d.ledger?.mainResult
      if (!mainRel) return json({ error: "交付缺少主结果文件。", code: "monte_carlo_not_applicable" }, 409)
      const flowEntry = d.files.find(f => path.basename(f.path) === "sample_flow.json")
      const supportRels = d.files.filter(f => f.role === "code" && f.path !== d.entrypoint).map(f => f.path)
      try {
        snapshotFile(wp, d, mainRel)
        snapshotFile(wp, d, d.entrypoint)
        if (flowEntry) snapshotFile(wp, d, flowEntry.path)
        for (const rel of supportRels) snapshotFile(wp, d, rel)
      } catch {
        return json({ error: "交付冻结文件不完整，无法运行蒙特卡洛验证。", code: "monte_carlo_not_applicable" }, 409)
      }
      const pydepsDir = wp.pydeps ?? path.join(wp.root, "pydeps")
      mkdirSync(wp.repro, { recursive: true })
      jobDir = path.join(wp.repro, `mc-${randomUUID()}`)
      const stagedFilesDir = path.join(jobDir, "files")
      mkdirSync(stagedFilesDir, { recursive: true })
      const stageFile = (rel: string): string => {
        const src = snapshotFile(wp, d, rel)
        const dst = path.join(stagedFilesDir, rel)
        mkdirSync(path.dirname(dst), { recursive: true })
        cpSync(src, dst)
        return dst
      }
      const stagedMainResult = stageFile(mainRel)
      const stagedEntrypoint = stageFile(d.entrypoint)
      const stagedSampleFlow = flowEntry ? stageFile(flowEntry.path) : undefined
      const stagedSupport = supportRels.map(stageFile)

      const reqPath = path.join(jobDir, "request.json")
      const mcSourceDir = readWorkspaceSourceDir(wp)
      const mcSpecHints = extractMonteCarloSpecHints(wp, d)
      atomicWriteFileSync(reqPath, JSON.stringify({
        mainResultPath: stagedMainResult,
        ...(stagedSampleFlow ? { sampleFlowPath: stagedSampleFlow } : {}),
        entrypointPath: stagedEntrypoint,
        supportPaths: stagedSupport,
        inputsDir: wp.inputs,
        ...(mcSourceDir ? { sourceDir: mcSourceDir } : {}),
        outputsDir: stagedFilesDir,
        workDir: jobDir,
        ...(existsSync(pydepsDir) ? { pydepsDir } : {}),
        ...(mcSpecHints.clusterColumns ? { clusterColumns: mcSpecHints.clusterColumns, clusterBy: mcSpecHints.clusterColumns } : {}),
        ...(mcSpecHints.fixedEffects ? { fixedEffects: mcSpecHints.fixedEffects } : {}),
        ...(mcSpecHints.targetTerm ? { targetTerm: mcSpecHints.targetTerm } : {}),
        ...(mcSpecHints.targetTerms ? { targetTerms: mcSpecHints.targetTerms } : {}),
        reps,
      }), { encoding: "utf8" })
      const cmdArgs = ["-P", "-m", "killstata_econometrics_engine.credibility_checks", "run-l3-mc", "--request", reqPath]
      const activePydeps = existsSync(pydepsDir) ? pydepsDir : undefined
      let stdout: string
      try {
        await w.ensure()
        const extraEnv: Record<string, string> = activePydeps ? { PYTHONPATH: sanitizedPythonEnv(activePydeps, jobDir).PYTHONPATH! } : {}
        const r = await w.execInRepro([paths.python, ...cmdArgs], jobDir, 180_000, extraEnv, 2 * 1024 * 1024)
        if (r.exitCode !== 0 || r.timedOut) throw new Error(r.stderr || `蒙特卡洛验证失败（退出码 ${r.exitCode}）`)
        stdout = r.stdout
        const mcRes = JSON.parse(stdout)
        const mcStatus = mcRes.mcStatus === "passed" ? ("passed" as const) : ("failed" as const)
        const updatedDetails = {
          ...(d.credibilityDetails ?? {}),
          mcStatus,
          mcReps: typeof mcRes.mcReps === "number" ? mcRes.mcReps : reps,
          mcSummary: String(mcRes.mcSummary ?? ""),
        }
        const updated: typeof d = { ...d, credibilityDetails: updatedDetails }
        if (workspaceExists(id)) writeDeliveryManifestAtomic(wp, updated)
        return json({
          ok: true, deliveryId: d.id, mcStatus, status: mcStatus,
          mcReps: updatedDetails.mcReps, mcSummary: updatedDetails.mcSummary,
          meanEstimate: mcRes.meanEstimate ?? null, sd: mcRes.sd ?? null,
          bias: mcRes.bias ?? null, convergedRate: mcRes.convergedRate ?? null, delivery: updated,
        })
      } catch (err: any) {
        const updatedDetails = {
          ...(d.credibilityDetails ?? {}),
          mcStatus: "failed" as const,
          mcReps: reps,
          mcSummary: redact(err instanceof Error ? err.message : "蒙特卡洛验证失败"),
        }
        if (workspaceExists(id)) {
          try { writeDeliveryManifestAtomic(wp, { ...d, credibilityDetails: updatedDetails }) } catch {}
        }
        return json({ error: updatedDetails.mcSummary, code: "monte_carlo_failed" }, 500)
      }
    } finally {
      ctx.runningMonteCarlo.delete(mcLockKey)
      if (jobDir) safeRmSync(jobDir, { recursive: true, force: true })
    }
  }

  if (rest === "/evidence-matrix" || rest === "/evidence-matrix/export") {
    try {
      if (url.searchParams.size) return fail(400, "证据矩阵请求参数无效。")
      if (rest === "/evidence-matrix") {
        if (m === "GET") return json(getEvidenceMatrix(wp))
        if (m !== "PUT") return fail(405, "不支持的操作")
        const buffer = new Uint8Array(1024 * 1024); let length = 0
        if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
          if (length + chunk.byteLength > buffer.length) return fail(413, "证据矩阵请求超过1MiB。")
          buffer.set(chunk, length); length += chunk.byteLength
        }
        let body: unknown
        try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))) }
        catch { return fail(400, "证据矩阵请求须为有效JSON。") }
        return json(putEvidenceMatrix(wp, body))
      }
      if (m !== "POST") return fail(405, "不支持的操作")
      const buffer = new Uint8Array(1024 * 1024); let length = 0
      if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
        if (length + chunk.byteLength > buffer.length) return fail(413, "证据矩阵导出请求超过1MiB。")
        buffer.set(chunk, length); length += chunk.byteLength
      }
      const rawText = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))
      let body: unknown = {}
      if (rawText.trim()) {
        try { body = JSON.parse(rawText) } catch { return fail(400, "证据矩阵导出请求须为有效JSON。") }
      }
      const record = await exportEvidenceMatrix(wp, body, (command, cwd, env, timeout) => w.renderReport(command, cwd, env, timeout), () => !req.signal.aborted && workspaceExists(id))
      return json(record, 201)
    } catch (error) {
      if (error instanceof EvidenceMatrixError) {
        return json({
          error: error.message, code: error.code,
          ...(error.currentRevision !== undefined ? { currentRevision: error.currentRevision } : {}),
        }, error.status)
      }
      if (error instanceof ReportsError) return json({ error: error.message, code: error.code }, error.status)
      return json({ error: "证据矩阵操作未完成。", code: "matrix_failed" }, 500)
    }
  }

  const dl = /^\/deliveries\/([0-9a-f-]+)(?:\/(bundle)|\/files\/(.+))?$/.exec(rest)
  const reportSelection = /^\/deliveries\/([0-9a-f-]+)\/(reports|report-models)$/.exec(rest)
  const reportDownload = /^\/reports\/([0-9a-f-]+)(?:\/(bundle)|\/files\/(.+))?$/.exec(rest)
  if (reportSelection || reportDownload) {
    try {
      const inline = url.searchParams.get("inline") === "1"
      if ([...url.searchParams.keys()].some(k => k !== "inline") || url.searchParams.size && (!reportDownload?.[3] || !inline || url.searchParams.size !== 1)) {
        return fail(400, "报告请求参数无效。")
      }
      if (reportSelection) {
        const deliveryId = reportSelection[1]!
        if (m === "GET") return json(reportSelection[2] === "report-models" ? listReportCandidates(wp, deliveryId) : listReports(wp, deliveryId))
        if (m !== "POST" || reportSelection[2] !== "reports") return fail(405, "不支持的操作")
        const buffer = new Uint8Array(1024 * 1024); let length = 0
        if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
          if (length + chunk.byteLength > buffer.length) return fail(413, "报告请求超过1MiB。")
          buffer.set(chunk, length); length += chunk.byteLength
        }
        let body: unknown
        try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))) }
        catch { return fail(400, "报告请求须为有效JSON。") }
        return json(await createReport(wp, deliveryId, body, (command, cwd, env, timeout) => w.renderReport(command, cwd, env, timeout), () => !req.signal.aborted && workspaceExists(id)), 201)
      }
      if (m !== "GET") return fail(405, "不支持的操作")
      const reportId = reportDownload![1]!, record = readReport(wp, reportId)
      if (!record) return fail(404, "报告不存在。")
      if (!reportDownload![2] && !reportDownload![3]) return json(record)
      if (reportDownload![3]) {
        let name: string
        try { name = decodeURIComponent(reportDownload![3]!) } catch { return fail(400, "报告文件名无效。") }
        const { raw } = readReportFile(wp, reportId, name)
        const fileEntry = record.files.find((f) => f.path === name)
        const etag = `"${fileEntry?.sha256 ?? createHash("sha256").update(raw).digest("hex")}"`
        const contentType: Record<string, string> = { "table.docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "table.xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "coefficients.svg": "image/svg+xml", "confidence-set.svg": "image/svg+xml", "table.csv": "text/csv; charset=utf-8", "table.json": "application/json", "derivation.json": "application/json" }
        const headers = { "content-type": contentType[name] ?? "text/plain; charset=utf-8", "etag": etag, "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "content-disposition": `${inline && contentType[name] === "image/svg+xml" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}` }
        if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers })
        return new Response(raw, { headers })
      }
      const mtime = new Date(1980, 0, 1)
      const streamItems: Array<{ name: string; data: Uint8Array; mtime: Date }> = []
      for (const { path: name } of record.files) streamItems.push({ name, data: new Uint8Array(readReportFile(wp, reportId, name).raw), mtime })
      streamItems.push({ name: "manifest.json", data: new TextEncoder().encode(JSON.stringify(record, null, 2) + "\n"), mtime })
      return new Response(streamZipEntries(streamItems, 6), { headers: { "content-type": "application/zip", "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("论文表图-" + record.id.slice(0, 8) + ".zip")}` } })
    } catch (error) {
      if (error instanceof ReportsError) return json({ error: error.message, code: error.code }, error.status)
      return json({ error: "报告操作未完成，请检查所选冻结结果。", code: "report_failed" }, 500)
    }
  }

  if (dl && m === "GET") {
    const d = deliveryById(wp, dl[1]!); if (!d) return fail(404, "交付不存在")
    if (!dl[2] && !dl[3]) return json(d)
    if (dl[3]) {
      let full: string
      try { full = snapshotFile(wp, d, decodeURIComponent(dl[3])) } catch (e) { return fail(404, (e as Error).message) }
      const wantInline = url.searchParams.get("inline") === "1"
      const isPdf = /\.pdf$/i.test(full)
      const isSvg = /\.svg$/i.test(full)
      const inline = wantInline && (/\.(png|jpe?g)$/i.test(full) || isSvg || isPdf)
      if (inline && isPdf) {
        try { verifyPdfMagic(full) } catch (e) {
          if (e instanceof StructuredPreviewError) return json({ error: e.message, code: e.code }, e.status)
          throw e
        }
      }
      const relDec = decodeURIComponent(dl[3])
      const deliveryEntry = d.files.find((f) => f.path === relDec)
      const fileStat = statSync(full)
      const etag = `"${deliveryEntry?.sha256 ?? `${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}`}"`
      const dlHeaders: Record<string, string> = {
        ...(inline && isPdf ? { "content-type": "application/pdf", "content-security-policy": INLINE_PDF_CSP } : {}),
        ...(isSvg ? { "content-type": "image/svg+xml", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}),
        "etag": etag,
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(full))}`,
      }
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: dlHeaders })
      return new Response(Bun.file(full), { headers: dlHeaders })
    }
    const total = d.files.reduce((n, f) => n + f.size, 0)
    if (total > 300 * 1024 * 1024) return fail(413, "交付文件总大小超过 300MB，无法打包下载；请逐个下载")
    const enc = new TextEncoder()
    const streamItems: Array<{ name: string; data: Uint8Array }> = []
    for (const f of d.files) streamItems.push({ name: "files/" + f.path, data: new Uint8Array(await Bun.file(snapshotFile(wp, d, f.path)).arrayBuffer()) })
    const manifest = { deliveryId: d.id, title: d.title, summary: d.summary, createdAt: new Date(d.createdAt).toISOString(), verification: d.verification,
      files: d.files, entrypoint: d.entrypoint ?? null, reproduction: d.reproduction, inputs: d.inputs, environment: d.environment }
    streamItems.push({ name: "manifest.json", data: enc.encode(JSON.stringify(manifest, null, 2)) })
    streamItems.push({ name: "README.md", data: enc.encode(reproReadme(d, wp.root)) })
    return new Response(streamZipEntries(streamItems, 6), { headers: { "content-type": "application/zip", "cache-control": "private, max-age=31536000, immutable", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("复现包-" + d.id.slice(0, 8) + ".zip")}` } })
  }
  return null
}
