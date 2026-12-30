// 本机 HTTP/SSE 薄入口：只监听回环，校验 Host/Origin/会话；凭据不进入前端，业务路由委派至 routes/* 模块。
import { randomBytes } from "node:crypto"
import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { DEFAULT_CONTEXT_WINDOW_PRESET, type GatewayEvent, type Health } from "../../../packages/contract/src"
import { startAdapter } from "../../../packages/model-adapter/src/server"
import { bind } from "./bindings"
import { CandidateRunService } from "./candidate-run"
import { CapabilityStore } from "./capabilities"
import { CapabilityController } from "./capability-controller"
import { handleCapabilityHTTP } from "./capability-http"
import { limits } from "./circuit"
import { model, paths } from "./config"
import { migrateAllLegacyConventions } from "./conventions"
import { assertDataChangePreviewCurrent, prepareDataChangePreview } from "./data-changes"
import { DataProfileManager } from "./data-profile"
import { handleDecisionReferenceHTTP } from "./decision-reference-http"
import { exportDiagnostics, readDiagnostics } from "./diagnostics"
import { handleDiagnosticsHTTP } from "./diagnostics-http"
import { DictionaryService } from "./dictionary-service"
import { inGatewayDataDir, resolveDataDir } from "./env"
import { EXPERIMENT_PROVIDER_IDS, type GatewayExperiment } from "./gateway-experiment"
import { currentMainSpec } from "./ledger"
import { runManagedExecution } from "./managed-run"
import { resolveManagedExecutionSource } from "./managed-source"
import { startMethodCheckWorker } from "./method-check-worker"
import { MethodPackageCheckService } from "./method-package-checks"
import { handleMethodPackageHTTP } from "./method-package-http"
import { MethodPackageService } from "./method-package-service"
import { createProbeTargetSource } from "./probe-target"
import { providerDefaultProtocol, providerExtraBody } from "./providers"
import { closeSharedReadonlyPythonPool } from "./readonly-python-pool"
import { redact } from "./redact"
import { ResearchBranchError, ResearchBranchService } from "./research-branches"
import { ResearchInspectService } from "./research-inspect"
import { createResearchPackagesHandler } from "./research-packages"
import { createResearchReport } from "./research-report-tool"
import { ResearchStateService } from "./research-state"
import { handleAuditReviewRoute } from "./routes/audit-review"
import { handleMigrationReplicationRoutes } from "./routes/migration-replication"
import { handleStudioFeatureRoutes } from "./routes/studio-features"
import { BoundedJsonError, fail, isKeylessProvider, json, KEYLESS_LOCAL_SENTINEL, MAX_UPLOAD, type RouteContext, same, VERSION } from "./routes/context"
import { handleInputsRoutes } from "./routes/inputs"
import { handleMcpSkillsRoutes } from "./routes/mcp-skills"
import { handleReportsRoutes } from "./routes/reports"
import { createModelDiscovery, handleSettingsRoutes } from "./routes/settings"
import { handleSpecCurveRoute } from "./routes/spec-curve"
import { handleWorkspaceCollectionRoutes, handleWorkspaceCoreRoutes } from "./routes/workspaces"
import { createRuntimeIdentityProbe } from "./runtime-identity"
import { publicSettings, resolveEffectiveMaxOutputTokens, resolveProviderById, resolveUpstream, upstreamRuntimeFields } from "./settings"
import { VerificationService } from "./verifications"
import { DEFAULT_WORKER_IDLE_MS, WorkspaceWorker, type WorkerUpstreamSnapshot } from "./worker"
import { WorkspaceFileWatcherManager } from "./workspace-watcher"
import { workspaceExists, workspacePaths } from "./workspaces"

export type { GatewayExperiment } from "./gateway-experiment"
export { formatProviderHttpError, safeInputRelName, safeUploadName } from "./routes/context"

type GatewayOptions = { port?: number; experiment?: GatewayExperiment }

export function startGateway(opts: GatewayOptions = {}) {
  const dataRoot = resolveDataDir()
  return inGatewayDataDir(dataRoot, () => serveGateway(opts, dataRoot))
}

function serveGateway(opts: GatewayOptions, dataRoot: string) {
  try { migrateAllLegacyConventions() } catch {}
  const experiment = opts.experiment
  if (experiment && experiment.providerId !== undefined && !(EXPERIMENT_PROVIDER_IDS as readonly string[]).includes(experiment.providerId)) {
    throw new Error("可信实验厂商无效")
  }
  if (experiment && (!experiment.upstream.model || !experiment.upstream.apiKey || !path.isAbsolute(experiment.controlDir))) {
    throw new Error("可信实验配置缺少模型、凭据或固定控制目录")
  }
  const selectedModel = () => experiment?.upstream.model ?? model.id
  const selectedProvider = () => experiment ? experiment.providerId === undefined ? "deepseek" : experiment.providerId : model.provider
  const selectedKey = () => experiment ? experiment.upstream.apiKey : model.apiKey()
  let launchToken = randomBytes(24).toString("base64url")
  let launchTokenUsed = false
  const session = randomBytes(32).toString("base64url")
  const adapterToken = randomBytes(24).toString("base64url")

  const workers = new Map<string, WorkspaceWorker>()
  const methodChecks = new Map<string, MethodPackageCheckService>()
  const candidateRuns = new Map<string, CandidateRunService>()
  const dataProfiles = new DataProfileManager()
  const verifications = new Map<string, VerificationService>()
  const researchBranches = new Map<string, ResearchBranchService>()
  const runningMonteCarlo = new Set<string>()
  const { cachedModels, fetchModels, clearModelListCache } = createModelDiscovery()

  const capabilityController = new CapabilityController(
    createProbeTargetSource({
      runtime: createRuntimeIdentityProbe({ root: paths.harnessRoot, homeRoot: path.join(paths.data, "capability-runtime") }),
      bootId: randomBytes(16).toString("hex"),
      probeVersion: "s02-four-probes@1",
      ...(experiment ? { experiment } : {}),
    }),
    new CapabilityStore(paths.data),
  )

  let closingMethodChecks: Promise<void> | undefined
  const closeMethodChecks = () => closingMethodChecks ??= inGatewayDataDir(dataRoot, () =>
    Promise.allSettled([...methodChecks.values(), ...candidateRuns.values(), capabilityController].map(service => service.close())).then(results => {
      if (results.some(result => result.status === "rejected")) throw new Error("本地方法检查清理未确认。")
    }),
  )
  const methodCheckService = (id: string) => {
    if (closingMethodChecks) throw new Error("本地方法检查正在关闭。")
    let service = methodChecks.get(id)
    if (!service) { service = new MethodPackageCheckService(workspacePaths(id)); methodChecks.set(id, service) }
    return service
  }
  const candidateRunService = (id: string) => {
    if (closingMethodChecks) throw new Error("本地方法执行正在关闭。")
    let service = candidateRuns.get(id)
    if (!service) {
      service = new CandidateRunService(workspacePaths(id), (probeId, deniedRoots) => startMethodCheckWorker(probeId, [...deniedRoots, ...(adapterInfo.deniedRoots ?? [])]))
      candidateRuns.set(id, service)
    }
    return service
  }

  // 请求开始时绑定真实归属；worker清理/新回合不能把迟到的用量移交给“当前”研究。
  const usageRequests = new Map<string, WorkspaceWorker>()
  const buildLiveUpstream = (): WorkerUpstreamSnapshot => {
    const u = resolveUpstream()
    const proto = u.settings.protocol ?? providerDefaultProtocol(u.provider)
    const apiKey = u.apiKey || (isKeylessProvider(u.provider) ? KEYLESS_LOCAL_SENTINEL : undefined)
    const maxOutputTokens = resolveEffectiveMaxOutputTokens(u)
    return {
      upstream: {
        baseURL: u.baseURL, apiKey, model: u.settings.model, imageInput: u.images,
        ...(u.contextWindow ? { contextWindow: u.contextWindow } : {}),
        maxTokensField: u.provider.maxTokensField,
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        extraBody: providerExtraBody(u.provider, proto), ...upstreamRuntimeFields(u),
      },
      binding: { provider: u.provider.id, model: u.settings.model },
    }
  }
  const captureWorkerUpstream = () => inGatewayDataDir(dataRoot, () =>
    experiment
      ? { upstream: experiment.upstream, binding: { provider: experiment.providerId ?? "deepseek", model: experiment.upstream.model ?? "" } }
      : buildLiveUpstream(),
  )
  const adapter = startAdapter({
    requireToken: adapterToken,
    accounting: experiment?.accounting,
    observe: {
      started(meta) {
        const owners = meta.threadId ? [...workers.values()].filter((w) => w.ownsThread(meta.threadId!)) : []
        if (!meta.threadId || !meta.turnId || owners.length !== 1) {
          for (const w of owners.length === 1 ? owners : workers.values()) w.usageCoverageGap(owners.length === 1 ? meta.threadId! : undefined)
          return
        }
        const owner = owners[0]!; usageRequests.set(meta.requestId, owner); owner.usageRequestStarted(meta); owner.observeUpstream("observed", meta)
      },
      finished(meta, terminal) {
        const owner = usageRequests.get(meta.requestId); usageRequests.delete(meta.requestId)
        owner?.usageRequestFinished(meta, terminal); owner?.observeUpstream("terminal", meta, terminal)
      },
    },
    probeObserve: {
      sent(meta) { usageRequests.get(meta.requestId)?.observeUpstream("sent", meta) },
      finished() {},
    },
    resolve: (ctx) => inGatewayDataDir(dataRoot, () => {
      if (experiment) return experiment.upstream
      if (ctx?.threadId) {
        const owners = [...workers.values()].filter((w) => w.ownsThread(ctx.threadId!))
        const pinned = owners.length === 1 ? owners[0]!.activeUpstream(ctx.threadId) : undefined
        if (pinned) return pinned
      }
      return buildLiveUpstream().upstream
    }),
  })
  const adapterInfo = { url: `http://127.0.0.1:${adapter.port}/v1`, token: adapterToken, ...(experiment ? { modelId: experiment.upstream.model, deniedRoots: [experiment.controlDir] } : {}) }
  const dictionaryService = (id: string, w: WorkspaceWorker) => new DictionaryService(id, workspacePaths(id), dataProfiles, (file, output) => w.profileDataInput(file, output), metadata => w.dictionaryProposed(metadata))
  const inspectService = (id: string, w: WorkspaceWorker) => new ResearchInspectService(id, workspacePaths(id), dataProfiles, (file, output) => w.profileDataInput(file, output))

  const worker = (id: string): WorkspaceWorker => {
    let w: WorkspaceWorker | undefined = workers.get(id)
    if (!w) {
      w = new WorkspaceWorker(id, adapterInfo, {
        learn: true,
        captureUpstream: captureWorkerUpstream,
        dictionary: (args, context) => dictionaryService(id, w!).forModel(args, context),
        inspect: (args, context, runPython) => inspectService(id, w!).forModel(args, context, runPython),
        researchState: (raw, context) => {
          const service = new ResearchStateService(workspacePaths(id))
          return context.channel === "http" && raw && typeof raw === "object" && "action" in raw && raw.action === "read" ? service.read(raw, context) : service.forModel(raw, context)
        },
        managedRun: (specId, context, exec, options) => {
          const wp = workspacePaths(id), source = resolveManagedExecutionSource(wp), selected = currentMainSpec(wp, context.threadId)
          return selected?.id === specId && selected.spec?.execution?.codeRef
            ? candidateRunService(id).create(specId, context, (...args) => w!.runVerificationCommand(...args), source)
            : runManagedExecution(wp, context, specId, exec, source, options)
        },
        dataChanges: {
          prepare: (spec, context, exec) => prepareDataChangePreview(workspacePaths(id), spec, context, exec, resolveManagedExecutionSource(workspacePaths(id))),
          current: (spec, context, preparedRunId) => assertDataChangePreviewCurrent(workspacePaths(id), spec, context, preparedRunId, resolveManagedExecutionSource(workspacePaths(id))),
        },
        methods: (raw, context) => new MethodPackageService(workspacePaths(id)).forModel(raw, context),
        report: (raw, context, exec) => createResearchReport(workspacePaths(id), raw, context, exec),
        packages: createResearchPackagesHandler({ pythonBin: paths.python, harnessRoot: paths.harnessRoot, engineDir: paths.engine, workspace: workspacePaths(id) }),
        ...(experiment ? { skillSelection: experiment.skillSelection ?? ("static" as const) } : {}),
      })
      workers.set(id, w)
    }
    return w
  }

  const verificationService = (id: string, w: WorkspaceWorker) => {
    let service = verifications.get(id)
    if (!service) { service = new VerificationService(workspacePaths(id), (...args) => w.runVerificationCommand(...args)); verifications.set(id, service) }
    return service
  }
  const branchService = (id: string) => {
    let service = researchBranches.get(id)
    if (!service) {
      service = new ResearchBranchService(workspacePaths(id), (childId, name) => {
        const child = worker(childId), binding = { provider: selectedProvider(), model: selectedModel() }
        return {
          async start(signal) {
            await child.ensure()
            if (signal.aborted) throw new ResearchBranchError("branch_cancelled")
            const threadId = await child.createThread()
            if (signal.aborted) throw new ResearchBranchError("branch_cancelled")
            await child.renameThread(threadId, name)
            if (signal.aborted) throw new ResearchBranchError("branch_cancelled")
            bind(childId, threadId, binding); return threadId
          },
          async close() {
            await child.closeProbeAndWait()
            if (workers.get(childId) === child) workers.delete(childId)
          },
        }
      })
      researchBranches.set(id, service)
    }
    return service
  }

  const streams = new Set<() => void>()
  const workspaceWatcher = new WorkspaceFileWatcherManager()
  const sse = (w: WorkspaceWorker, req: Request, workspaceId = w.id) => {
    const enc = new TextEncoder()
    const parsedUrl = new URL(req.url)
    const last =
      req.headers.get("last-event-id")?.trim() ||
      parsedUrl.searchParams.get("last")?.trim() ||
      parsedUrl.searchParams.get("lastEventId")?.trim() ||
      parsedUrl.searchParams.get("since")?.trim() ||
      null
    let unsub = () => {}; let releaseWatch = () => {}; let beat: ReturnType<typeof setInterval> | undefined; let closed = false; let drop = () => {}
    const stream = new ReadableStream({
      start(c) {
        drop = () => {
          if (closed) return
          closed = true
          streams.delete(drop)
          if (beat !== undefined) { clearInterval(beat); beat = undefined }
          unsub()
          const rel = releaseWatch; releaseWatch = () => {}; rel()
          try { c.close() } catch {}
        }
        const push = (chunk: string) => {
          if (closed) return
          try { c.enqueue(enc.encode(chunk)) } catch { drop() }
        }
        streams.add(drop)
        if (req.signal.aborted) { drop(); return }
        push("retry: 500\n\n")
        if (closed) return
        const send = (e: GatewayEvent) => push(`id: ${w.bootId}:${e.seq}\ndata: ${JSON.stringify(e)}\n\n`)
        unsub = w.subscribe(send) as () => void
        releaseWatch = workspaceWatcher.acquire(workspaceId, workspacePaths(workspaceId), w, { extraDenied: [paths.harnessRoot] })
        const replay = w.replay(last)
        if (replay === undefined) push(`data: ${JSON.stringify({ type: "resync", seq: 0 })}\n\n`)
        else {
          replay.forEach(send)
          if (!last && !w.isRunning()) {
            push(`data: ${JSON.stringify({ type: "worker.status", status: "ready", seq: 0 })}\n\n`)
            if ((process.env.KAUSAL_GATE ?? process.env.KILLSTATA_GATE) === "off") {
              push(`data: ${JSON.stringify({ type: "notice", level: "warning", message: "交付闸门（停止前检查）当前不可用：给出估计结果但没有交付时，只会在回合结束后标记，不会要求模型继续。", seq: 0 })}\n\n`)
            }
          }
        }
        if (closed) return
        beat = setInterval(() => push(": hb\n\n"), 15000)
        req.signal.addEventListener("abort", drop, { once: true })
      },
      cancel() { drop() },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } })
  }

  const reloadAllWorkersMcp = async () => {
    await Promise.all([...workers.values()].map((wk) => wk.reloadMcpConfig().catch(() => {})))
  }

  const routeCtx: RouteContext = {
    dataRoot, experiment, workers, worker, selectedModel, selectedProvider, selectedKey,
    dataProfiles, verifications, researchBranches, methodChecks, candidateRuns, runningMonteCarlo,
    verificationService, branchService, dictionaryService, reloadAllWorkersMcp,
    cachedModels, fetchModels, clearModelListCache, sse,
    closeWorkspaceWatcher: (id: string) => workspaceWatcher.closeWorkspace(id),
  }

  const api = async (req: Request, url: URL): Promise<Response> => {
    const p = url.pathname, m = req.method
    const capabilityResponse = await handleCapabilityHTTP(req, url, capabilityController, experiment !== undefined)
    if (capabilityResponse) return capabilityResponse
    const methodResponse = await handleMethodPackageHTTP(req, url)
    if (methodResponse) return methodResponse
    if (p === "/api/health" && m === "GET") {
      const L = limits()
      const up = experiment ? undefined : resolveUpstream()
      const upProto = up ? (up.settings.protocol ?? providerDefaultProtocol(up.provider)) : "openai-completions"
      const cached = up && (up.apiKey || isKeylessProvider(up.provider)) ? cachedModels(up.provider.id, up.baseURL, up.apiKey ?? "", upProto)?.find((x) => x.id === up.settings.model) : undefined
      const displayName = up ? up.settings.modelName ?? cached?.name : undefined
      const limitWindow = up?.settings.contextWindowLimit ?? null
      const declaredWindow = up?.settings.modelInfo.contextWindow ?? cached?.contextWindow ?? null
      const contextWindow = up
        ? (limitWindow !== null && declaredWindow !== null ? Math.min(limitWindow, declaredWindow) : (limitWindow ?? declaredWindow ?? DEFAULT_CONTEXT_WINDOW_PRESET))
        : null
      const activeProv = experiment ? undefined : resolveProviderById(selectedProvider())
      const modelConfigured = !!selectedKey() || (!experiment && isKeylessProvider(activeProv))
      let fallbackConfiguredProvider: Health["fallbackConfiguredProvider"] = null
      if (!modelConfigured && !experiment) {
        try {
          const fb = publicSettings().providers.find((item) => item.configured && item.id !== activeProv?.id && typeof item.defaultModel === "string" && item.defaultModel.trim().length > 0)
          if (fb) fallbackConfiguredProvider = { id: fb.id, name: fb.name, defaultModel: fb.defaultModel.trim() }
        } catch {}
      }
      return json({
        ok: true, version: VERSION,
        ...(activeProv ? { provider: activeProv.id } : {}),
        model: selectedModel(),
        ...(displayName ? { modelName: displayName } : {}),
        modelConfigured, fallbackConfiguredProvider, contextWindow,
        reasoningEffort: up?.settings.reasoningEffort ?? null,
        turnLimits: { schema: "killstata_turn_limits", version: 1, tokens: L.tokens, commands: L.commands, activeMs: L.wallclockMs, repeatErrors: L.repeatErrors, memoryMB: L.memoryMB },
      } satisfies Health)
    }

    if (p.startsWith("/api/settings") || p === "/api/conventions" || p === "/api/typography" || p.startsWith("/api/runtime")) {
      const settingsRes = await handleSettingsRoutes(req, url, routeCtx)
      if (settingsRes) return settingsRes
    }
    if (p.startsWith("/api/skills") || p.startsWith("/api/mcp")) {
      const mcpSkillsRes = await handleMcpSkillsRoutes(req, url, routeCtx)
      if (mcpSkillsRes) return mcpSkillsRes
    }
    if (p.startsWith("/api/local") || p === "/api/workspaces" || p.startsWith("/api/workspaces/")) {
      const wsCollRes = await handleWorkspaceCollectionRoutes(req, url, routeCtx)
      if (wsCollRes) return wsCollRes
    }

    const ws = /^\/api\/workspaces\/([^/]+)(\/.*)?$/.exec(p)
    if (!ws) return fail(404, "not found")
    const id = ws[1]!; const rest = ws[2] ?? ""
    if (!workspaceExists(id)) return fail(404, "工作区不存在")
    const wp = workspacePaths(id)
    const decisionReferenceResponse = await handleDecisionReferenceHTTP(req, url, rest, wp)
    if (decisionReferenceResponse) return decisionReferenceResponse
    const diagnosticsResponse = await handleDiagnosticsHTTP(req, url, wp, { read: readDiagnostics, export: exportDiagnostics })
    if (diagnosticsResponse) return diagnosticsResponse
    const w = worker(id)
    const workspaceMethodResponse = await handleMethodPackageHTTP(req, url, wp, /\/method-packages\/[^/]+\/versions\/[^/]+\/checks$/.test(url.pathname) ? methodCheckService(id) : undefined)
    if (workspaceMethodResponse) return workspaceMethodResponse

    const wsCtx = { ctx: routeCtx, id, wp, w, rest }
    const specCurveRes = await handleSpecCurveRoute(req, url, wp)
    if (specCurveRes) return specCurveRes
    const auditReviewRes = await handleAuditReviewRoute(req, url, wp)
    if (auditReviewRes) return auditReviewRes
    const studioRes = await handleStudioFeatureRoutes(req, url, wp, rest)
    if (studioRes) return studioRes
    const migrationRes = await handleMigrationReplicationRoutes(req, url, wp, rest)
    if (migrationRes) return migrationRes
    const reportsRes = await handleReportsRoutes(req, url, wsCtx)
    if (reportsRes) return reportsRes
    const wsCoreRes = await handleWorkspaceCoreRoutes(req, url, wsCtx)
    if (wsCoreRes) return wsCoreRes
    const inputsRes = await handleInputsRoutes(req, url, wsCtx)
    if (inputsRes) return inputsRes
    return fail(404, "not found")
  }

  const authed = (req: Request) => {
    const c = /(?:^|;\s*)ks_session=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1]
    return !!c && same(c, session)
  }
  const PUBLIC_STATIC_ICONS = new Set([
    "/favicon.svg", "/favicon.png", "/favicon.ico",
    "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png",
    "/kausal-shark-64.png", "/kausal-shark-180.png",
    "/kausal-shark-icon-512.png", "/kausal-shark-touch-180.png", "/kausal-shark-mask.svg",
  ])
  const isDesktop = process.env.KAUSAL_DESKTOP === "1"
  const gzipAssetCache = new Map<string, { etag: string; gz: Uint8Array }>()
  const staticFile = async (url: URL, method = "GET", req?: Request) => {
    let rel: string
    try { rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1)) }
    catch { return new Response("请求路径编码无效", { status: 400 }) }
    const root = path.resolve(paths.webDist); const full = path.resolve(root, rel)
    let file = full.startsWith(root + path.sep) && existsSync(full) && statSync(full).isFile() ? full : path.join(root, "index.html")
    if (url.pathname === "/favicon.ico" && file.endsWith("index.html")) {
      const fallback = path.join(root, "kausal-shark-64.png")
      if (existsSync(fallback) && statSync(fallback).isFile()) file = fallback
    }
    if (!existsSync(file)) return new Response("Web 尚未构建：bun run build:web", { status: 503 })
    const isIndexHtml = file.endsWith("index.html")
    const isHashedAsset = !isIndexHtml && url.pathname.startsWith("/assets/")
    const isPublicIcon = PUBLIC_STATIC_ICONS.has(url.pathname) && !isIndexHtml
    const st = statSync(file)
    const etag = `"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`
    const bunFile = Bun.file(file)
    const headers: Record<string, string> = {
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      ...(isIndexHtml ? { "cache-control": "no-store, no-cache, must-revalidate" } : {}),
      ...(isHashedAsset ? { "cache-control": "public, max-age=31536000, immutable", etag } : {}),
      ...(isPublicIcon ? { "cache-control": "public, max-age=86400", etag } : {}),
      ...(file.endsWith(".ico") ? { "content-type": "image/x-icon" } : {}),
      "content-security-policy": isDesktop
        ? "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' ipc: http://ipc.localhost"
        : "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'",
    }
    if (!isIndexHtml && req?.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers })
    if (method === "HEAD") {
      if (!headers["content-type"] && bunFile.type) headers["content-type"] = bunFile.type
      headers["content-length"] = String(st.size)
      return new Response(null, { status: 200, headers })
    }
    const acceptEnc = req?.headers.get("accept-encoding") ?? ""
    if (isHashedAsset && /\bgzip\b/i.test(acceptEnc) && /\.(?:js|mjs|css|svg|json|map|txt)$/i.test(file)) {
      let cached = gzipAssetCache.get(file)
      if (!cached || cached.etag !== etag) {
        const gz = Bun.gzipSync(new Uint8Array(await bunFile.arrayBuffer()))
        if (gzipAssetCache.size >= 128) { const oldest = gzipAssetCache.keys().next().value; if (oldest !== undefined) gzipAssetCache.delete(oldest) }
        cached = { etag, gz }; gzipAssetCache.set(file, cached)
      }
      if (!headers["content-type"] && bunFile.type) headers["content-type"] = bunFile.type
      headers["content-encoding"] = "gzip"; headers["vary"] = "Accept-Encoding"; headers["content-length"] = String(cached.gz.byteLength)
      return new Response(cached.gz, { headers })
    }
    return new Response(bunFile, { headers })
  }

  const server = Bun.serve({
    hostname: "127.0.0.1", port: opts.port ?? 3090, idleTimeout: 0, maxRequestBodySize: MAX_UPLOAD,
    async fetch(req, srv) {
      const url = new URL(req.url); const authority = `127.0.0.1:${srv.port}`
      if (req.headers.get("host") !== authority) return fail(403, "Host 无效")
      const addr = srv.requestIP(req)?.address
      if (addr && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(addr)) return fail(403, "只接受本机访问")
      const origin = req.headers.get("origin")
      const allowHeadIcon = !origin && req.method === "HEAD" && PUBLIC_STATIC_ICONS.has(url.pathname)
      if (origin ? origin !== `http://${authority}` : (req.method !== "GET" && !allowHeadIcon)) return fail(403, "Origin 无效")
      const unauthorizedHtml = (title: string, subtitle: string) => {
        const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kausal</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#f8f8f7;color:#1f2328}.card{max-width:380px;margin:16px;padding:28px 24px;border-radius:16px;border:1px solid #e5e7eb;background:#fff;text-align:center}.t{margin:0 0 8px;font-size:16px;font-weight:600}.sub{margin:0;font-size:13px;line-height:1.6;color:#57606a}@media(prefers-color-scheme:dark){body{background:#121316;color:#e6edf3}.card{background:#1b1d22;border-color:#2d3139}.sub{color:#9ca3af}}</style></head><body><main class="card"><h1 class="t">${title}</h1><p class="sub">${subtitle}</p></main></body></html>`
        return new Response(req.method === "HEAD" ? null : html, {
          status: 401,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" },
        })
      }
      if (url.pathname === "/" && url.searchParams.has("token")) {
        if (authed(req) && (req.method === "GET" || req.method === "HEAD")) {
          if (same(url.searchParams.get("token")!, launchToken)) launchTokenUsed = true
          return new Response(null, { status: 302, headers: { location: "/", "cache-control": "no-store" } })
        }
        if (launchTokenUsed || !same(url.searchParams.get("token")!, launchToken)) {
          const wantsHtml = (req.headers.get("accept") ?? "").includes("text/html") && (req.method === "GET" || req.method === "HEAD")
          if (wantsHtml) return unauthorizedHtml("启动链接已失效", "该一次性启动链接已使用或无效。请直接打开本机工作台，或从桌面图标与终端重新启动 Kausal。")
          return fail(401, "启动链接无效")
        }
        launchTokenUsed = true
        const cookieHeader = `ks_session=${session}; HttpOnly; SameSite=Strict; Path=/`
        if (isDesktop && req.method === "GET") {
          // Tauri WKWebView/WebView2 从 tauri:// 跨站跳转后若直接 302，WebKit 不会在重定向链携带 SameSite=Strict Cookie；
          // 先以 200 OK 在同源落盘 Cookie，再用 meta refresh 发起纯同源跳转到 /，保持 SameSite=Strict 与零 ?token= 残留。
          const handoffHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><title>Kausal</title><style>html,body{margin:0;height:100%;background:#ffffff}@media(prefers-color-scheme:dark){html,body{background:#0e1014}}</style></head><body></body></html>`
          return new Response(handoffHtml, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "set-cookie": cookieHeader,
              "x-content-type-options": "nosniff",
              "x-frame-options": "DENY",
              "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
            },
          })
        }
        return new Response(null, { status: 302, headers: { location: "/", "cache-control": "no-store", "set-cookie": cookieHeader } })
      }
      if ((req.method === "GET" || req.method === "HEAD") && PUBLIC_STATIC_ICONS.has(url.pathname)) return staticFile(url, req.method)
      if (!authed(req)) {
        if (url.pathname.startsWith("/api/")) return fail(401, "未认证")
        const wantsHtml = (req.headers.get("accept") ?? "").includes("text/html") && (req.method === "GET" || req.method === "HEAD")
        if (!wantsHtml) return new Response("请使用启动链接打开", { status: 401 })
        return unauthorizedHtml("请使用启动链接打开", "为保护本机研究数据，请从桌面图标或终端重新启动 Kausal，系统会自动带上安全会话。")
      }
      if (!url.pathname.startsWith("/api/")) return staticFile(url, req.method, req)
      try { return await inGatewayDataDir(dataRoot, () => api(req, url)) }
      catch (e) {
        if (e instanceof BoundedJsonError) return fail(e.status, e.message)
        return fail(500, redact((e as Error).message))
      }
    },
  })

  const rawIdleMs = Number(process.env.KAUSAL_WORKER_IDLE_MS)
  const workerIdleMs = Number.isFinite(rawIdleMs) && rawIdleMs > 0 ? rawIdleMs : DEFAULT_WORKER_IDLE_MS
  const reaperIntervalMs = Math.max(50, Math.min(30_000, Math.floor(workerIdleMs / 2)))
  const idleReaper = setInterval(() => {
    for (const wk of workers.values()) void wk.reapIfIdle(workerIdleMs).catch(() => {})
  }, reaperIntervalMs)
  if (typeof idleReaper.unref === "function") idleReaper.unref()

  return {
    /** 测试/运维：强制断开所有事件流；resync=true 时让重连的客户端收到 resync。 */
    dropEventStreams(opts: { resync?: boolean } = {}) { if (opts.resync) for (const w of workers.values()) w.forceResync(); for (const d of [...streams]) d() },
    closeMethodChecks,
    workspaceWatcher,
    workers, server, launchUrl: `http://127.0.0.1:${server.port}/?token=${launchToken}`, session, adapter,
    renewLaunchUrl() {
      if (launchTokenUsed) {
        launchToken = randomBytes(24).toString("base64url")
        launchTokenUsed = false
      }
      return `http://127.0.0.1:${server.port}/?token=${launchToken}`
    },
    stop() { clearInterval(idleReaper); workspaceWatcher.closeAll(); closeSharedReadonlyPythonPool(); inGatewayDataDir(dataRoot, () => { void closeMethodChecks().catch(() => console.error("本地方法检查清理未确认。")); for (const w of workers.values()) w.stop(); server.stop(true); adapter.stop(true) }) },
    async stopAndWait() {
      clearInterval(idleReaper)
      for (const drop of [...streams]) drop()
      workspaceWatcher.closeAll()
      await inGatewayDataDir(dataRoot, async () => {
        await closeMethodChecks().catch(() => console.error("本地方法检查清理未确认。"))
        await Promise.allSettled([...workers.values()].map((w) => w.stopAndWait()))
        closeSharedReadonlyPythonPool()
        try { server.stop(true) } catch {}
        try { adapter.stop(true) } catch {}
      })
    },
  }
}
