// 工作区 CRUD、跨项目搜索、批量 threads-summary、线程/消息/SSE、分支、复算、研究状态与交互路由。
import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs"
import path from "node:path"
import type {
  ForkThreadResponse,
  InteractionReply,
  ThreadProfile,
  WorkspaceThreadsSummaryItem,
  WorkspaceThreadsSummaryResponse,
} from "../../../../packages/contract/src"
import { AnswerReceiptError } from "../answer-receipts"
import { bind, bindingOf } from "../bindings"
import { readResearchBranchComparison } from "../branch-comparison"
import { workspaceCacheRoot } from "../codex-home"
import { paths } from "../config"
import { ConventionsRevisionConflict, ConventionsTooLarge, MAX_CONVENTIONS_BYTES, readGlobalConventionsView, saveGlobalConventions } from "../conventions"
import { listDeliveries } from "../delivery"
import { listUndelivered } from "../gate"
import { unconfirmed } from "../inputs-read"
import { InteractionBodyError, readInteractionBody } from "../interaction-body"
import { ledgerThreads, readLedger } from "../ledger"
import { browseLocal, defaultRoots, deniedWithExtra, IMPORT_EXTS, inspectLocalFolderForWorkspace, isPathInside, LocalFileError } from "../local-files"
import { listPlans } from "../plans"
import { readResearchBranchOrigin, readResearchBranchOriginDetails, ResearchBranchError } from "../research-branches"
import { deriveDynamicHarnessState, deriveWorkspaceWorkflowState, ResearchStateError } from "../research-state"
import { listResults } from "../results"
import { providerDefaultProtocol, providerExtraBody } from "../providers"
import { readApiKeyFor, resolveEffectiveMaxOutputTokens, resolveProviderById, resolveThreadSettingsPatch, upstreamRuntimeFields } from "../settings"
import { VerificationError } from "../verifications"
import { cancelWorkspacePrefetch, ForkError, SteerError, TurnInProgressError, type WorkerUpstreamSnapshot, type WorkspaceWorker } from "../worker"
import { listWorkspaceThreadsFromDisk, searchWorkspaces, WorkspaceSearchError } from "../workspace-search"
import { cleanName, createWorkspace, listWorkspaces, renameWorkspace, trashWorkspaceWithTarget, workspaceExists, workspacePaths } from "../workspaces"
import {
  BoundedJsonError,
  DEFAULT_JSON_LIMIT,
  fail,
  isKeylessProvider,
  json,
  KEYLESS_LOCAL_SENTINEL,
  MAX_TURN_IMAGES_TOTAL_CHARS,
  parseTurnImages,
  readBoundedJson,
  type RouteContext,
  UUID_RE,
  walk,
  type WorkspaceRouteContext,
} from "./context"

export async function handleWorkspaceCollectionRoutes(req: Request, url: URL, ctx: RouteContext): Promise<Response | null> {
  const p = url.pathname
  const m = req.method
  const { dataRoot, experiment, workers } = ctx

  if (p === "/api/local/browse" && m === "GET") {
    try { return json(browseLocal(url.searchParams.get("path") ?? undefined)) }
    catch (e) { if (e instanceof LocalFileError) return fail(e.status, e.message); throw e }
  }
  if (p === "/api/workspaces" && m === "GET") return json(listWorkspaces())
  if (p === "/api/workspaces/threads-summary" && m === "GET") {
    const wsList = listWorkspaces()
    const items: WorkspaceThreadsSummaryItem[] = await Promise.all(wsList.map(async (wsInfo) => {
      const running = workers.get(wsInfo.id)
      if (running?.isRunning()) {
        try { return { workspaceId: wsInfo.id, threads: await running.listThreads(false) } } catch {}
      }
      return { workspaceId: wsInfo.id, threads: listWorkspaceThreadsFromDisk(workspacePaths(wsInfo.id)) }
    }))
    const payload: WorkspaceThreadsSummaryResponse = { schema: "killstata_workspace_threads_summary", version: 1, workspaces: items }
    return json(payload)
  }
  if (p === "/api/workspaces" && m === "POST") {
    return json(createWorkspace(String(((await readBoundedJson(req)) as any).name ?? ""), experiment?.product), 201)
  }
  if (p === "/api/workspaces/from-local-dir" && m === "POST") {
    const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.path !== "string" || !body.path.trim()) {
      return fail(400, "需要提供有效的本地文件夹路径")
    }
    if (body.name !== undefined && typeof body.name !== "string") return fail(400, "项目名称必须是字符串")
    let folder
    try { folder = inspectLocalFolderForWorkspace(body.path.trim(), { extraDenied: [paths.harnessRoot] }) }
    catch (e) { if (e instanceof LocalFileError) return fail(e.status, e.message); throw e }
    const wsName = typeof body.name === "string" && body.name.trim() ? body.name.trim() : folder.name
    const created = createWorkspace(wsName, experiment?.product, undefined, { sourceDir: folder.path })
    return json({ workspace: created }, 201)
  }
  if (p === "/api/workspaces/from-local-file" && m === "POST") {
    const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.path !== "string" || !body.path.trim() || body.path.includes("\0")) {
      return fail(400, "需要提供有效的本地文件路径")
    }
    if (body.name !== undefined && typeof body.name !== "string") return fail(400, "项目名称必须是字符串")
    const rawPath = body.path.trim()
    if (!path.isAbsolute(rawPath)) return fail(400, "需要绝对路径")
    const normalizedPath = path.normalize(rawPath)
    let lst
    try { lst = lstatSync(normalizedPath) } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === "ENOTDIR") return fail(400, "目标不是普通文件")
      return fail(code === "EACCES" || code === "EPERM" ? 403 : 404, code === "EACCES" || code === "EPERM" ? "没有权限读取该文件" : "文件不存在")
    }
    if (lst.isSymbolicLink()) return fail(400, "不能打开符号链接文件")
    if (!lst.isFile()) return fail(400, "目标不是普通文件")
    const rawName = path.basename(normalizedPath)
    if (rawName.startsWith(".")) return fail(400, "不能打开隐藏文件")
    if (!IMPORT_EXTS.has(path.extname(rawName).toLowerCase())) return fail(400, "不支持打开该类型的文件")
    let realFile: string
    try { realFile = realpathSync(normalizedPath) } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      return fail(code === "EACCES" || code === "EPERM" ? 403 : 404, code === "EACCES" || code === "EPERM" ? "没有权限读取该文件" : "文件不存在")
    }
    if (deniedWithExtra(realFile, defaultRoots(), [paths.harnessRoot])) return fail(403, "这个位置的文件不能打开")
    const parentDir = path.dirname(realFile)
    let folder
    try { folder = inspectLocalFolderForWorkspace(parentDir, { extraDenied: [paths.harnessRoot] }) }
    catch (e) {
      if (e instanceof LocalFileError) return json({ error: e.message, code: "parent_dir_restricted" }, 400)
      throw e
    }
    const initialFile = path.basename(realFile)
    const existing = listWorkspaces().find(
      (ws) => typeof ws.sourceDir === "string" && isPathInside(ws.sourceDir, folder.path) && isPathInside(folder.path, ws.sourceDir),
    )
    if (existing) return json({ workspace: existing, initialFile, reused: true }, 200)
    const wsName = typeof body.name === "string" && body.name.trim() ? body.name.trim() : folder.name
    const created = createWorkspace(wsName, experiment?.product, undefined, { sourceDir: folder.path })
    return json({ workspace: created, initialFile, reused: false }, 201)
  }
  if (p === "/api/workspaces/search") {
    if (m !== "GET") return fail(405, "不支持的操作")
    const allowedQuery = new Set(["q", "limit"])
    for (const k of url.searchParams.keys()) {
      if (!allowedQuery.has(k) || url.searchParams.getAll(k).length !== 1) return json({ error: `无效的搜索参数：${k}`, code: "search_invalid_query" }, 400)
    }
    if (!url.searchParams.has("q")) return json({ error: "搜索关键词不能为空", code: "search_invalid_query" }, 400)
    let limit: number | undefined
    const rawLimit = url.searchParams.get("limit")
    if (rawLimit !== null) {
      if (!/^[1-9][0-9]*$/.test(rawLimit)) return json({ error: "limit 必须是正整数", code: "search_invalid_limit" }, 400)
      limit = Number(rawLimit)
    }
    try { return json(searchWorkspaces(dataRoot, url.searchParams.get("q")!, ...(limit !== undefined ? [{ limit }] : []))) }
    catch (e) { if (e instanceof WorkspaceSearchError) return json({ error: e.message, code: e.code }, e.status); throw e }
  }
  return null
}

export async function handleWorkspaceCoreRoutes(req: Request, url: URL, wsCtx: WorkspaceRouteContext): Promise<Response | null> {
  const { ctx, id, wp, w, rest } = wsCtx
  const {
    experiment, workers, selectedModel, selectedProvider, selectedKey,
    dataProfiles, verifications, researchBranches, methodChecks, candidateRuns, runningMonteCarlo,
    verificationService, branchService, sse,
  } = ctx
  const m = req.method

  if (rest === "" && m === "PATCH") {
    try { return json(renameWorkspace(id, ((await readBoundedJson(req)) as any).name)) }
    catch (e) { if (e instanceof BoundedJsonError) throw e; return fail(400, (e as Error).message) }
  }
  if (rest === "" && m === "DELETE") {
    if (w.hasActive()) return fail(409, "这个工作区有正在运行的研究，请先停止")
    if (dataProfiles.hasPending(id)) return json({ error: "数据体检正在进行，完成后再删除工作区。", code: "profile_pending" }, 409)
    if (verifications.get(id)?.hasPending()) return json({ error: "独立复算正在进行，完成或取消后再删除工作区。", code: "verification_running" }, 409)
    if (researchBranches.get(id)?.hasPending()) return json({ error: "研究分支正在创建，完成或取消后再删除父工作区。", code: "branch_running" }, 409)
    if ([...runningMonteCarlo].some((k) => k.startsWith(`${id}:`))) return json({ error: "蒙特卡洛验证正在进行，完成后再删除工作区。", code: "monte_carlo_running" }, 409)
    cancelWorkspacePrefetch(id)
    await w.stopAndWait(); workers.delete(id)
    ctx.closeWorkspaceWatcher?.(id)
    dataProfiles.invalidate(id); verifications.delete(id); researchBranches.delete(id)
    const mc = methodChecks.get(id); methodChecks.delete(id); if (mc) await mc.close().catch(() => {})
    const cr = candidateRuns.get(id); candidateRuns.delete(id); if (cr) await cr.close().catch(() => {})
    ctx.closeWorkspaceWatcher?.(id)
    try { rmSync(workspaceCacheRoot(wp), { recursive: true, force: true }) } catch {}
    const trashed = trashWorkspaceWithTarget(id)
    return json({ ok: true, movedTo: trashed.target === "system_trash" ? "system_trash" : path.relative(paths.data, trashed.dest) })
  }

  if (rest === "/conventions" && m === "GET") return json(readGlobalConventionsView())
  if (rest === "/conventions" && m === "PUT") {
    const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return {} })) as any
    if (typeof body.text !== "string") return fail(400, "缺少 text")
    if (body.expectedRevision !== undefined && (typeof body.expectedRevision !== "number" || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0)) {
      return fail(400, "expectedRevision 必须是非负整数")
    }
    try {
      const { revision } = saveGlobalConventions(body.text, body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : undefined)
      return json({ ok: true, revision })
    } catch (e) {
      if (e instanceof ConventionsRevisionConflict) return json({ error: e.message, code: e.code, currentRevision: e.currentRevision }, 409)
      if (e instanceof ConventionsTooLarge) return json({ error: e.message, code: "too_large", bytes: e.bytes, maxBytes: MAX_CONVENTIONS_BYTES }, 413)
      throw e
    }
  }
  if (rest === "/events" && m === "GET") { if (w.hasActive()) void w.ensure().catch(() => {}); return sse(w, req, id) }
  if (rest === "/state" && m === "GET") {
    const deliveries = (() => { try { return listDeliveries(wp) } catch { return [] } })()
    const undelivered = (() => { try { return listUndelivered(wp) } catch { return [] } })()
    const plans = (() => { try { return listPlans(wp) } catch { return [] } })()
    const results = (() => { try { return listResults(wp) } catch { return [] } })()
    const active = w.activeTurns().filter((t) => t.turnId !== "pending")
    const reqThreadId = url.searchParams.get("threadId")
    const queryParam = url.searchParams.get("query")
    const usage = w.usageSnapshots()
    const activeIds = active.map((t) => t.threadId)
    const { workflowStage, dataQualityGate, pendingValidators } = deriveWorkspaceWorkflowState(wp, { threadId: reqThreadId, deliveries, plans, results, activeThreadIds: activeIds })
    const ledger = Object.fromEntries(ledgerThreads(wp).map((t) => [t, (() => { try { return readLedger(wp, t) } catch { return [] } })()]))
    const usageEntry = reqThreadId ? usage.find((u) => u.threadId === reqThreadId) : undefined
    const cumulativeTokens = typeof usageEntry?.consumption?.cumulative?.total === "number"
      ? usageEntry.consumption.cumulative.total
      : (typeof (usageEntry as any)?.totals?.totalTokens === "number" ? (usageEntry as any).totals.totalTokens : null)
    const dynamicHarness = deriveDynamicHarnessState(wp, {
      threadId: reqThreadId, deliveries, plans, results, activeThreadIds: activeIds,
      query: queryParam ?? (reqThreadId ? w.lastThreadQuery(reqThreadId) : null), cumulativeTokens,
    })
    return json({ pending: w.pendingInteractions(), deliveries, undelivered, plans, results, ledger, active, usage, workflowStage, dataQualityGate, pendingValidators, dynamicHarness })
  }
  if (rest === "/dynamic-harness" && m === "GET") {
    const allowedQuery = new Set(["threadId", "query", "skillSelection"])
    for (const k of url.searchParams.keys()) {
      if (!allowedQuery.has(k) || url.searchParams.getAll(k).length !== 1) return fail(400, `无效的查询参数：${k}`)
    }
    const hasThreadId = url.searchParams.has("threadId")
    const reqThreadId = url.searchParams.get("threadId")
    if (hasThreadId && (!reqThreadId || !UUID_RE.test(reqThreadId))) return fail(400, "threadId 必须是合法 UUID")
    const queryParam = url.searchParams.get("query")
    const rawSkillSel = url.searchParams.get("skillSelection")
    if (rawSkillSel !== null && rawSkillSel !== "static" && rawSkillSel !== "dynamic") return fail(400, "skillSelection 必须是 static 或 dynamic")
    const skillSel = rawSkillSel === "static" || rawSkillSel === "dynamic" ? rawSkillSel : undefined
    const active = w.activeTurns().filter((t) => t.turnId !== "pending")
    const usage = w.usageSnapshots()
    const usageEntry = reqThreadId ? usage.find((u) => u.threadId === reqThreadId) : undefined
    const cumulativeTokens = typeof usageEntry?.consumption?.cumulative?.total === "number"
      ? usageEntry.consumption.cumulative.total
      : (typeof (usageEntry as any)?.totals?.totalTokens === "number" ? (usageEntry as any).totals.totalTokens : null)
    return json(deriveDynamicHarnessState(wp, {
      threadId: reqThreadId, explicitThreadId: hasThreadId, activeThreadIds: active.map((t) => t.threadId),
      query: queryParam ?? (reqThreadId ? w.lastThreadQuery(reqThreadId) : null),
      ...(skillSel ? { skillSelection: skillSel } : {}), cumulativeTokens,
    }))
  }
  if (rest === "/threads" && m === "GET") return json(await w.listThreads(url.searchParams.get("archived") === "1"))
  if (rest === "/threads" && m === "POST") {
    const buf = new Uint8Array(4096); let len = 0
    if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
      if (len + chunk.byteLength > buf.length) return fail(413, "请求体过大。")
      buf.set(chunk, len); len += chunk.byteLength
    }
    let profile: ThreadProfile | undefined
    if (len > 0) {
      let body: unknown
      try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, len))) }
      catch { return fail(400, "请求体须为有效 JSON。") }
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => k !== "profile")) return fail(400, "不支持的新建研究参数。")
      if (Object.hasOwn(body, "profile")) {
        const prof = (body as { profile: unknown }).profile
        if (prof !== "free" && prof !== "managed") return fail(400, "研究档位只能为 free 或 managed。")
        profile = prof
      }
    }
    const tid = await w.createThread(profile ? { profile } : undefined)
    bind(id, tid, { provider: selectedProvider(), model: selectedModel() })
    return json({ id: tid, ...(profile === "managed" ? { profile } : {}) }, 201)
  }

  const branchRoute = /^\/threads\/([0-9a-f-]+)\/runs\/([0-9a-f-]+)\/(branch-basis|branches)$/.exec(rest)
  const branchRuns = /^\/threads\/([0-9a-f-]+)\/branch-runs$/.exec(rest)
  const branchComparison = /^\/threads\/([0-9a-f-]+)\/branch-comparison$/.exec(rest)
  if (rest === "/branch-origin" || rest === "/branch-origin/details" || branchRuns || branchRoute || branchComparison) {
    if (branchRoute?.[3] === "branches" ? m !== "POST" && m !== "GET" : m !== "GET") return fail(405, "不支持的操作")
    try {
      if (branchComparison) {
        const keys = ["expectedBasisSHA256", "runId", "expectedResultSHA256"]
        if (url.searchParams.size !== keys.length || keys.some(key => url.searchParams.getAll(key).length !== 1)) throw new ResearchBranchError("branch_invalid")
        return json(readResearchBranchComparison(wp, branchComparison[1]!, Object.fromEntries(url.searchParams)))
      }
      if (rest === "/branch-origin" || rest === "/branch-origin/details") {
        if (url.searchParams.size) throw new ResearchBranchError("branch_invalid")
        return json(rest.endsWith("/details") ? readResearchBranchOriginDetails(wp) : readResearchBranchOrigin(wp))
      }
      const offset = () => {
        if ([...url.searchParams.keys()].some(key => key !== "offset") || url.searchParams.getAll("offset").length > 1) throw new ResearchBranchError("branch_invalid")
        const raw = url.searchParams.get("offset") ?? "0", value = Number(raw)
        if (!/^(?:0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(value)) throw new ResearchBranchError("branch_invalid")
        return value
      }
      if (branchRuns) return json(branchService(id).candidates(branchRuns[1]!, offset()))
      const [, threadId, runId, action] = branchRoute!
      if (action === "branches" && m === "GET") return json(branchService(id).history(threadId!, runId!, offset()))
      if (action === "branch-basis") {
        if (url.searchParams.size !== 1 || url.searchParams.getAll("expectedResultSHA256").length !== 1) throw new ResearchBranchError("branch_invalid")
        return json(branchService(id).preview(threadId!, runId!, url.searchParams.get("expectedResultSHA256")!))
      }
      if (url.searchParams.size) throw new ResearchBranchError("branch_invalid")
      const raw = new Uint8Array(4096); let length = 0
      if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
        if (length + chunk.byteLength > raw.length) return fail(413, "研究分支请求过大。")
        raw.set(chunk, length); length += chunk.byteLength
      }
      let body: unknown
      try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, length))) } catch { throw new ResearchBranchError("branch_invalid") }
      return json(await branchService(id).create(threadId!, runId!, body, { signal: req.signal, isCurrent: () => !req.signal.aborted && workspaceExists(id) }), 201)
    } catch (error) {
      const rejected = error instanceof ResearchBranchError ? error : new ResearchBranchError("branch_failed")
      return json({ error: rejected.message, code: rejected.code }, rejected.status)
    }
  }

  const verificationRuns = /^\/threads\/([0-9a-f-]+)\/verification-runs$/.exec(rest)
  const verificationRoute = /^\/threads\/([0-9a-f-]+)\/runs\/([0-9a-f-]+)\/verifications(?:\/([0-9a-f-]+))?$/.exec(rest)
  if (verificationRuns || verificationRoute) {
    if (verificationRuns ? m !== "GET" : verificationRoute![3] ? m !== "GET" : m !== "GET" && m !== "POST") return fail(405, "不支持的操作")
    try {
      const service = verificationService(id, w)
      if (verificationRuns) {
        if ([...url.searchParams.keys()].some(k => k !== "offset") || url.searchParams.getAll("offset").length > 1) throw new VerificationError("verification_invalid")
        const raw = url.searchParams.get("offset") ?? "0", offset = Number(raw)
        if (!/^(?:0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(offset)) throw new VerificationError("verification_invalid")
        return json(service.candidates(verificationRuns[1]!, offset))
      }
      if (url.searchParams.size) throw new VerificationError("verification_invalid")
      const [, tid, runId, reportId] = verificationRoute!
      if (reportId) return json(service.read(tid!, runId!, reportId))
      if (m === "GET") return json(service.list(tid!, runId!))
      const raw = new Uint8Array(4096); let length = 0
      if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
        if (length + chunk.byteLength > raw.length) return fail(413, "独立复算请求过大。")
        raw.set(chunk, length); length += chunk.byteLength
      }
      let body: unknown
      try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, length))) } catch { throw new VerificationError("verification_invalid") }
      return json(await service.create(tid!, runId!, body, { signal: req.signal, isCurrent: () => !req.signal.aborted && workspaceExists(id) }))
    } catch (error) {
      const failure = error instanceof VerificationError ? error : new VerificationError("verification_failed")
      return json({ error: failure.message, code: failure.code }, failure.status)
    }
  }

  const stateRoute = /^\/threads\/([0-9a-f-]+)\/research-state(?:\/refs\/([^/]+))?$/.exec(rest)
  if (stateRoute) {
    if (m !== "GET") return fail(405, "不支持的操作")
    try {
      let request: unknown = { action: "summary" }
      if (stateRoute[2]) {
        const keys = ["snapshotId", "expectedSHA256", "offset", "limit"]
        if ([...url.searchParams.keys()].some(key => !keys.includes(key) || url.searchParams.getAll(key).length !== 1) || !url.searchParams.has("snapshotId") || !url.searchParams.has("expectedSHA256")) throw new ResearchStateError("state_invalid")
        const numeric = (key: string) => { const value = url.searchParams.get(key); if (value === null) return undefined; if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new ResearchStateError("state_invalid"); return Number(value) }
        request = { action: "read", snapshotId: url.searchParams.get("snapshotId"), refId: stateRoute[2], expectedSHA256: url.searchParams.get("expectedSHA256"), ...(url.searchParams.has("offset") ? { offset: numeric("offset") } : {}), ...(url.searchParams.has("limit") ? { limit: numeric("limit") } : {}) }
      } else if (url.searchParams.size) throw new ResearchStateError("state_invalid")
      return json(await w.researchStateView(stateRoute[1]!, request, () => !req.signal.aborted && workspaceExists(id)))
    } catch (error) {
      const codes = ["state_invalid", "state_missing", "state_changed", "state_limit", "state_unavailable"] as const
      const code = codes.find(value => error && typeof error === "object" && "code" in error && error.code === value)
      const failure = new ResearchStateError(code ?? "state_unavailable")
      return json({ error: failure.message, code: failure.code }, failure.status)
    }
  }

  const th = /^\/threads\/([0-9a-f-]+)(\/.*)?$/.exec(rest)
  if (th) {
    const tid = th[1]!; const sub = th[2] ?? ""
    if (sub === "" && m === "GET") return json(await w.readThread(tid))
    if (sub === "/turns" && m === "POST") {
      const pending = unconfirmed(wp, walk(wp.inputs).map((f) => f.path))
      if (pending.length) return json({ error: `请先确认数据读取方式（工作表与表头）：${pending.join("、")}`, code: "inputs_unconfirmed", files: pending }, 409)
      const body = (await readBoundedJson(req, MAX_TURN_IMAGES_TOTAL_CHARS + DEFAULT_JSON_LIMIT).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
      if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
      let images: string[]
      try { images = parseTurnImages(body.images) } catch (e) { return fail(400, (e as Error).message) }
      const text = String(body.text ?? "").trim()
      if (!text && !images.length) return fail(400, "内容不能为空")
      const effectiveText = text || "请结合附图分析"
      const mode = body.mode ?? "default"
      if (mode !== "default" && mode !== "plan") return fail(400, "mode 只能是 default 或 plan")
      if (!selectedKey() && !(!experiment && isKeylessProvider(resolveProviderById(selectedProvider())))) {
        const credErr = !experiment ? readApiKeyFor(selectedProvider()).error : undefined
        return credErr ? json({ error: credErr.message, code: credErr.code }, 409) : fail(409, "尚未配置模型密钥")
      }
      let turnId: string
      const skills = Array.isArray(body.skills) ? body.skills.filter((s: unknown): s is string => typeof s === "string") : undefined
      const mentions = Array.isArray(body.mentions) ? body.mentions : undefined
      try { turnId = await w.startTurn(tid, effectiveText, mode, images, skills || mentions ? { skills, mentions } : undefined) }
      catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e }
      const bound = bindingOf(id, tid), active = w.activeBinding(tid)
      const nextProvider = active?.provider ?? selectedProvider(), nextModel = active?.model ?? selectedModel()
      if (!bound || bound.provider !== nextProvider || bound.model !== nextModel) bind(id, tid, { provider: nextProvider, model: nextModel })
      return json({ turnId }, 202)
    }
    if (sub === "/model" && m === "PUT") {
      if (experiment) return fail(403, "实验模式下不允许切换模型")
      const body = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })
      if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "切换模型参数必须是对象")
      const allowedKeys = new Set(["provider", "model", "modelName", "region", "baseURL", "protocol", "reasoningEffort", "maxOutputTokens", "modelInfo", "imageInputEnabled"])
      for (const k of Object.keys(body)) if (!allowedKeys.has(k)) return fail(400, `不支持的模型切换参数：${k}`)
      const knownLocal = w.ownsThread(tid) || Boolean(bindingOf(id, tid)) || existsSync(path.join(wp.codexHome, "harness-threads", `${tid}.json`)) || existsSync(path.join(wp.root, "ledger", `${tid}.json`))
      if (!knownLocal) {
        const hasSessions = existsSync(path.join(wp.codexHome, "sessions"))
        const knownInCodex = hasSessions && ((await w.listThreads(false)).some((t) => t.id === tid) || (await w.listThreads(true)).some((t) => t.id === tid))
        if (!knownInCodex) return json({ error: "找不到对应的研究线程", code: "thread_not_found" }, 404)
      }
      if (w.isThreadActivelyRunning(tid)) return json({ error: "当前研究回合正在执行，请等待完成或进入等待确认后再切换模型", code: "turn_in_progress" }, 409)
      const b = body as Record<string, any>
      let resolved
      try {
        resolved = resolveThreadSettingsPatch({
          ...(Object.hasOwn(b, "provider") ? { provider: b.provider } : {}),
          ...(Object.hasOwn(b, "model") ? { model: b.model } : {}),
          ...(Object.hasOwn(b, "modelName") ? { modelName: b.modelName } : {}),
          ...(Object.hasOwn(b, "region") ? { region: b.region } : {}),
          ...(Object.hasOwn(b, "baseURL") ? { baseURL: b.baseURL } : {}),
          ...(Object.hasOwn(b, "protocol") ? { protocol: b.protocol } : {}),
          ...(Object.hasOwn(b, "reasoningEffort") ? { reasoningEffort: b.reasoningEffort } : {}),
          ...(Object.hasOwn(b, "maxOutputTokens") ? { maxOutputTokens: b.maxOutputTokens } : {}),
          ...(Object.hasOwn(b, "modelInfo") ? { modelInfo: b.modelInfo } : {}),
          ...(Object.hasOwn(b, "imageInputEnabled") ? { imageInputEnabled: b.imageInputEnabled } : {}),
        }, w.threadStoredSettings(tid))
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
        if ((e as NodeJS.ErrnoException).code) throw e
        return fail(400, (e as Error).message)
      }
      const proto = resolved.settings.protocol ?? providerDefaultProtocol(resolved.provider)
      const apiKey = resolved.apiKey || (isKeylessProvider(resolved.provider) ? KEYLESS_LOCAL_SENTINEL : undefined)
      const maxOutputTokens = resolveEffectiveMaxOutputTokens(resolved)
      const snapshot: WorkerUpstreamSnapshot = {
        upstream: {
          baseURL: resolved.baseURL,
          apiKey,
          model: resolved.settings.model,
          imageInput: resolved.images,
          ...(resolved.contextWindow ? { contextWindow: resolved.contextWindow } : {}),
          maxTokensField: resolved.provider.maxTokensField,
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          extraBody: providerExtraBody(resolved.provider, proto),
          ...upstreamRuntimeFields(resolved),
        },
        binding: { provider: resolved.provider.id, model: resolved.settings.model },
        storedSettings: resolved.stored,
      }
      try { w.applyThreadSwitch(tid, snapshot) } catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e }
      bind(id, tid, w.activeBinding(tid) ?? snapshot.binding)
      return json({
        ok: true,
        provider: resolved.settings.provider,
        model: resolved.settings.model,
        reasoningEffort: resolved.settings.reasoningEffort ?? null,
        maxOutputTokens: resolved.settings.maxOutputTokens ?? null,
      })
    }
    if (sub === "/steer" && m === "POST") {
      const body = (await readBoundedJson(req, MAX_TURN_IMAGES_TOTAL_CHARS + DEFAULT_JSON_LIMIT).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
      if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
      let images: string[]
      try { images = parseTurnImages(body.images) } catch (e) { return fail(400, (e as Error).message) }
      const text = String(body.text ?? "").trim()
      if (!text && !images.length) return fail(400, "内容不能为空")
      try { return json(await w.steer(tid, text || "请结合附图分析", body.turnId ? String(body.turnId) : undefined, body.clientRequestId ? String(body.clientRequestId) : undefined, images), 202) }
      catch (e) { if (e instanceof SteerError) return json({ error: e.message, code: e.code }, 409); throw e }
    }
    if (sub === "/fork" && m === "POST") {
      const body = await readBoundedJson(req, MAX_TURN_IMAGES_TOTAL_CHARS + DEFAULT_JSON_LIMIT, { allowEmpty: true })
      if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "分叉参数必须是对象")
      const allowedForkKeys = new Set(["lastTurnId", "beforeTurnId", "editPrompt", "images"])
      for (const k of Object.keys(body)) if (!allowedForkKeys.has(k)) return fail(400, `不支持的分叉参数：${k}`)
      if (Object.hasOwn(body, "lastTurnId") && body.lastTurnId !== undefined && body.lastTurnId !== null && typeof body.lastTurnId !== "string") return fail(400, "lastTurnId 必须是字符串或 null")
      if (Object.hasOwn(body, "beforeTurnId") && body.beforeTurnId !== undefined && (typeof body.beforeTurnId !== "string" || !body.beforeTurnId)) return fail(400, "beforeTurnId 必须是非空字符串")
      if (body.lastTurnId !== undefined && body.beforeTurnId !== undefined) return fail(400, "不能同时指定 lastTurnId 和 beforeTurnId")
      let editPrompt: string | undefined
      if (Object.hasOwn(body, "editPrompt") && body.editPrompt !== undefined) {
        if (typeof body.editPrompt !== "string" || body.editPrompt.length > 200_000) return fail(400, "editPrompt 格式无效或过长")
        editPrompt = body.editPrompt
      }
      let images: string[] | undefined
      if (Object.hasOwn(body, "images") && body.images !== undefined) {
        try { images = parseTurnImages(body.images) } catch (e) { return fail(400, (e as Error).message) }
      }
      const forkOptions: Parameters<WorkspaceWorker["forkThread"]>[1] = {
        ...(editPrompt !== undefined ? { editPrompt } : {}),
        ...(images !== undefined ? { images } : {}),
        ...(body.lastTurnId === null || body.lastTurnId === "" ? { beforeFirst: true } : typeof body.lastTurnId === "string" ? { lastTurnId: body.lastTurnId } : typeof body.beforeTurnId === "string" ? { beforeTurnId: body.beforeTurnId } : {}),
      }
      const bound = bindingOf(id, tid)
      try {
        const forked: ForkThreadResponse = await w.forkThread(tid, forkOptions)
        bind(id, forked.id, bound ?? { provider: selectedProvider(), model: selectedModel() })
        return json(forked, 201)
      } catch (e) { if (e instanceof ForkError) return json({ error: e.message, code: e.code }, 409); throw e }
    }
    if (sub === "" && m === "PATCH") { try { await w.renameThread(tid, cleanName(((await readBoundedJson(req)) as any).name, 200)); return json({ ok: true }) } catch (e) { if (e instanceof BoundedJsonError) throw e; return fail(400, (e as Error).message) } }
    if (sub === "/auto-title" && m === "POST") {
      if (experiment) return json({ title: null, skipped: true })
      const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
      if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
      const text = typeof body.text === "string" ? body.text.trim() : ""
      if (!text) return fail(400, "内容不能为空")
      if (text.length > 8000) return fail(400, "内容过长")
      if (!selectedKey() && !isKeylessProvider(resolveProviderById(selectedProvider()))) return json({ title: null })
      return json({ title: await w.autoTitleThread(tid, text) })
    }
    if (sub === "/archive" && m === "POST") { try { await w.archiveThread(tid); return json({ ok: true }) } catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e } }
    if (sub === "/unarchive" && m === "POST") { await w.unarchiveThread(tid); return json({ ok: true }) }
    if (sub === "" && m === "DELETE") { try { await w.deleteThread(tid); return json({ ok: true }) } catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e } }
    if (sub === "/compact" && m === "POST") { try { await w.compact(tid); return json({ ok: true, threadId: tid }, 202) } catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e } }
    if (sub === "/interrupt" && m === "POST") { await w.interrupt(tid, String(((await readBoundedJson(req)) as any).turnId)); return json({ ok: true }) }
  }

  const ia = /^\/interactions\/([0-9a-f-]+)$/.exec(rest)
  if (ia && m === "POST") {
    const targetTid = w.pendingInteractions().find((x) => x.id === ia[1])?.threadId
    try {
      w.reply(ia[1]!, (await readInteractionBody(req)) as InteractionReply)
      if (targetTid) { const active = w.activeBinding(targetTid); if (active) bind(id, targetTid, active) }
      return json({ ok: true })
    } catch (e) {
      if (e instanceof InteractionBodyError) return fail(e.status, e.message)
      if (e instanceof AnswerReceiptError) {
        const status = e.code === "answer_invalid" ? 400 : e.code === "answer_limit" ? 413 : 409
        return json({ error: e.message, code: e.code }, status)
      }
      return fail(409, (e as Error).message)
    }
  }
  return null
}
