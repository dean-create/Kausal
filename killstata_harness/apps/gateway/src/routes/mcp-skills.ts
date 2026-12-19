// MCP 服务器、内置 Stata/R MCP 与 Skills 管理路由。
import { importLocalMcpSource, probeLocalMcpSources } from "../mcp-local-sources"
import { deleteMcpServer, importMcpJson, listMcpServers, McpRegistryError, readMcpStore, upsertMcpServer, type McpRuntimeStatus } from "../mcp-registry"
import { BUILTIN_R_MCP_ID, getBuiltinRView, getBuiltinRViewAsync, isBuiltinREnabled, probeLocalRAsync, readBuiltinRConfig, updateBuiltinRConfig, validateCustomRPath } from "../r-mcp"
import { deleteCustomSkill, getSkillDetail, importGithubSkill, importLocalSkill, listSkillsCatalog, setSyncExternalDirs, SkillRegistryError, toggleSkill, upsertCustomSkill } from "../skills-registry"
import { BUILTIN_STATA_MCP_ID, getBuiltinStataView, getBuiltinStataViewAsync, isBuiltinStataEnabled, probeLocalStataAsync, readBuiltinStataConfig, updateBuiltinStataConfig, validateCustomStataPath } from "../stata-mcp"
import { listWorkspaces, workspaceExists, workspacePaths } from "../workspaces"
import { BoundedJsonError, fail, json, readBoundedJson, type RouteContext } from "./context"

export async function handleMcpSkillsRoutes(req: Request, url: URL, ctx: RouteContext): Promise<Response | null> {
  const p = url.pathname
  const m = req.method
  const { workers, worker, reloadAllWorkersMcp } = ctx

  // ---- 技能管理 ----
  if (p.startsWith("/api/skills")) {
    const resolveOptWs = (rawId: unknown): { wsId: string | null; wp: ReturnType<typeof workspacePaths> | null } => {
      const wsRaw = typeof rawId === "string" ? rawId.trim() : ""
      if (!wsRaw) return { wsId: null, wp: null }
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(wsRaw) || !workspaceExists(wsRaw)) {
        throw new SkillRegistryError(404, "找不到指定工作区")
      }
      return { wsId: wsRaw, wp: workspacePaths(wsRaw) }
    }
    try {
      if (p === "/api/skills" && m === "GET") {
        const { wsId, wp } = resolveOptWs(url.searchParams.get("workspaceId"))
        return json(listSkillsCatalog(wsId, wp))
      }
      const itemToggle = /^\/api\/skills\/items\/([^/]+)\/toggle$/.exec(p)
      if (itemToggle && (m === "PUT" || m === "POST")) {
        const name = decodeURIComponent(itemToggle[1]!)
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        const { wsId, wp } = resolveOptWs(body.workspaceId)
        toggleSkill(name, {
          enabled: body.enabled,
          scope: body.scope,
          workspaceId: body.workspaceId,
          ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {}),
        }, wp)
        return json(listSkillsCatalog(wsId, wp))
      }
      const itemDetail = /^\/api\/skills\/items\/([^/]+)$/.exec(p)
      if (itemDetail && m === "GET") {
        const name = decodeURIComponent(itemDetail[1]!)
        const { wp } = resolveOptWs(url.searchParams.get("workspaceId"))
        return json(getSkillDetail(name, wp))
      }
      if (p === "/api/skills/sync-external" && (m === "PUT" || m === "POST")) {
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        const nextEnabled = typeof body?.syncExternalDirs === "boolean" ? body.syncExternalDirs : body?.enabled
        if (!body || typeof body !== "object" || typeof nextEnabled !== "boolean") return fail(400, "syncExternalDirs 必须是布尔值")
        const { wsId, wp } = resolveOptWs(url.searchParams.get("workspaceId") ?? body.workspaceId)
        setSyncExternalDirs(nextEnabled, {
          workspace: wp,
          ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {}),
        })
        return json(listSkillsCatalog(wsId, wp))
      }
      if (p === "/api/skills/custom" && m === "POST") {
        const body = (await readBoundedJson(req, 1024 * 1024).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        const { wsId, wp } = resolveOptWs(body.workspaceId)
        upsertCustomSkill(body, wp)
        return json(listSkillsCatalog(wsId, wp), 201)
      }
      const customItem = /^\/api\/skills\/custom\/([^/]+)$/.exec(p)
      if (customItem && m === "PUT") {
        const name = decodeURIComponent(customItem[1]!)
        const body = (await readBoundedJson(req, 1024 * 1024).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        const { wsId, wp } = resolveOptWs(body.workspaceId)
        upsertCustomSkill({ ...body, name }, wp)
        return json(listSkillsCatalog(wsId, wp))
      }
      if (customItem && m === "DELETE") {
        const name = decodeURIComponent(customItem[1]!)
        const scope = url.searchParams.get("scope") === "workspace" ? "workspace" : "global"
        const { wsId, wp } = resolveOptWs(url.searchParams.get("workspaceId"))
        const rawRev = url.searchParams.get("expectedRevision")
        let expectedRevision: number | undefined
        if (rawRev !== null) {
          if (!/^\d+$/.test(rawRev)) return fail(400, "expectedRevision 必须是非负整数")
          expectedRevision = Number(rawRev)
        }
        deleteCustomSkill(name, scope, wp, expectedRevision !== undefined ? { expectedRevision } : undefined)
        return json(listSkillsCatalog(wsId, wp))
      }
      if (p === "/api/skills/import-local" && m === "POST") {
        const body = (await readBoundedJson(req, 2 * 1024 * 1024).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        const { wsId, wp } = resolveOptWs(body.workspaceId)
        importLocalSkill(body, wp)
        return json(listSkillsCatalog(wsId, wp), 201)
      }
      if (p === "/api/skills/import-github" && m === "POST") {
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.url !== "string") return fail(400, "缺少 GitHub URL")
        const { wsId, wp } = resolveOptWs(body.workspaceId)
        await importGithubSkill(body, wp)
        return json(listSkillsCatalog(wsId, wp), 201)
      }
    } catch (e) {
      if (e instanceof SkillRegistryError) {
        return json({
          error: e.message,
          ...(e.code ? { code: e.code } : {}),
          ...(e.currentRevision !== undefined ? { currentRevision: e.currentRevision } : {}),
        }, e.status)
      }
      throw e
    }
  }

  // ---- MCP 服务器管理 ----
  if (p.startsWith("/api/mcp")) {
    const collectRuntimeStatuses = async (ensureIfEnabled: boolean) => {
      const wsRaw = url.searchParams.get("workspaceId")?.trim() || null
      const runtimeStatuses: Record<string, McpRuntimeStatus> = {}
      const hasEnabled = Object.values(readMcpStore().servers).some((s) => s.enabled) || isBuiltinStataEnabled() || isBuiltinREnabled()
      let targetWorker = wsRaw ? workers.get(wsRaw) : workers.values().next().value
      if (ensureIfEnabled && hasEnabled && !targetWorker) {
        const wsId = (wsRaw && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(wsRaw) && workspaceExists(wsRaw))
          ? wsRaw
          : listWorkspaces()[0]?.id
        if (wsId) targetWorker = worker(wsId)
      }
      if (targetWorker) {
        if (ensureIfEnabled && hasEnabled) await targetWorker.ensure().catch(() => {})
        Object.assign(runtimeStatuses, await targetWorker.listMcpStatuses())
      }
      return runtimeStatuses
    }
    const mcpListResponse = async (status = 200, ensureIfEnabled = true, extra?: Record<string, unknown>) => {
      const runtimeStatuses = await collectRuntimeStatuses(ensureIfEnabled)
      const [builtinStata, builtinR] = await Promise.all([
        getBuiltinStataViewAsync(runtimeStatuses[BUILTIN_STATA_MCP_ID]),
        getBuiltinRViewAsync(runtimeStatuses[BUILTIN_R_MCP_ID]),
      ])
      return json({
        schema: "killstata_mcp_servers",
        version: 1,
        revision: readMcpStore().revision,
        servers: listMcpServers(runtimeStatuses),
        builtinStata,
        builtinR,
        ...(extra ?? {}),
      }, status)
    }
    try {
      if (p === "/api/mcp" && m === "GET") return await mcpListResponse(200, false)
      if (p === "/api/mcp/local-sources" && m === "GET") {
        return json(probeLocalMcpSources(), 200)
      }
      if (p === "/api/mcp/import-local" && m === "POST") {
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        const importSummary = importLocalMcpSource(body)
        if (importSummary.importedIds.length > 0) await reloadAllWorkersMcp()
        return await mcpListResponse(importSummary.importedIds.length > 0 ? 201 : 200, false, { importSummary })
      }
      if (p === "/api/mcp" && m === "POST") {
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        upsertMcpServer(body)
        await reloadAllWorkersMcp()
        return await mcpListResponse(201)
      }
      if (p === "/api/mcp/import-json" && m === "POST") {
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        importMcpJson(body)
        await reloadAllWorkersMcp()
        return await mcpListResponse(201)
      }
      if (p === "/api/mcp/reload" && m === "POST") {
        const wsRaw = url.searchParams.get("workspaceId")?.trim() || null
        let targetWorker = wsRaw ? workers.get(wsRaw) : workers.values().next().value
        if (!targetWorker) {
          const wsId = (wsRaw && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(wsRaw) && workspaceExists(wsRaw))
            ? wsRaw
            : listWorkspaces()[0]?.id
          if (wsId) {
            targetWorker = worker(wsId)
            await targetWorker.ensure().catch(() => {})
          }
        }
        await reloadAllWorkersMcp()
        const runtimeStatuses: Record<string, McpRuntimeStatus> = {}
        if (targetWorker) Object.assign(runtimeStatuses, await targetWorker.listMcpStatuses(null))
        return json({
          schema: "killstata_mcp_servers",
          version: 1,
          revision: readMcpStore().revision,
          servers: listMcpServers(runtimeStatuses),
          builtinStata: getBuiltinStataView(runtimeStatuses[BUILTIN_STATA_MCP_ID], { forceProbe: true }),
          builtinR: getBuiltinRView(runtimeStatuses[BUILTIN_R_MCP_ID], { forceProbe: true }),
        }, 200)
      }
      if (p === "/api/mcp/builtin/stata" && m === "GET") {
        const runtimeStatuses = await collectRuntimeStatuses(true)
        return json({
          schema: "killstata_builtin_stata",
          version: 1,
          builtinStata: getBuiltinStataView(runtimeStatuses[BUILTIN_STATA_MCP_ID]),
        }, 200)
      }
      if (p === "/api/mcp/builtin/stata" && m === "PUT") {
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        updateBuiltinStataConfig(body)
        await reloadAllWorkersMcp()
        const runtimeStatuses = await collectRuntimeStatuses(true)
        return json({
          schema: "killstata_builtin_stata",
          version: 1,
          builtinStata: getBuiltinStataView(runtimeStatuses[BUILTIN_STATA_MCP_ID]),
        }, 200)
      }
      if (p === "/api/mcp/builtin/stata/probe" && m === "POST") {
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (body !== null && (typeof body !== "object" || Array.isArray(body))) return fail(400, "请求体格式无效")
        const hasCustomPath = Boolean(body && Object.hasOwn(body, "customStataPath"))
        const targetPath = hasCustomPath ? validateCustomStataPath(body.customStataPath) : readBuiltinStataConfig().customStataPath
        const probe = await probeLocalStataAsync(targetPath, { forceProbe: true })
        const runtimeStatuses = await collectRuntimeStatuses(false)
        return json({
          schema: "killstata_builtin_stata_probe",
          version: 1,
          probe,
          builtinStata: getBuiltinStataView(runtimeStatuses[BUILTIN_STATA_MCP_ID], {
            probeOverride: probe,
            ...(hasCustomPath ? { customStataPathOverride: targetPath ?? null } : {}),
          }),
        }, 200)
      }
      if (p === "/api/mcp/builtin/r" && m === "GET") {
        const runtimeStatuses = await collectRuntimeStatuses(false)
        return json({
          schema: "killstata_builtin_r",
          version: 1,
          builtinR: await getBuiltinRViewAsync(runtimeStatuses[BUILTIN_R_MCP_ID]),
        }, 200)
      }
      if (p === "/api/mcp/builtin/r" && m === "PUT") {
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        updateBuiltinRConfig(body)
        await reloadAllWorkersMcp()
        const runtimeStatuses = await collectRuntimeStatuses(true)
        return json({
          schema: "killstata_builtin_r",
          version: 1,
          builtinR: await getBuiltinRViewAsync(runtimeStatuses[BUILTIN_R_MCP_ID]),
        }, 200)
      }
      if (p === "/api/mcp/builtin/r/probe" && m === "POST") {
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (body !== null && (typeof body !== "object" || Array.isArray(body))) return fail(400, "请求体格式无效")
        const hasCustomPath = Boolean(body && Object.hasOwn(body, "customRPath"))
        const targetPath = hasCustomPath ? validateCustomRPath(body.customRPath) : readBuiltinRConfig().customRPath
        const probe = await probeLocalRAsync(targetPath, { forceProbe: true })
        const runtimeStatuses = await collectRuntimeStatuses(false)
        return json({
          schema: "killstata_builtin_r_probe",
          version: 1,
          probe,
          builtinR: getBuiltinRView(runtimeStatuses[BUILTIN_R_MCP_ID], {
            probeOverride: probe,
            ...(hasCustomPath ? { customRPathOverride: targetPath ?? null } : {}),
          }),
        }, 200)
      }
      const mcpItem = /^\/api\/mcp\/([^/]+)$/.exec(p)
      if (mcpItem && m === "PUT") {
        const id = decodeURIComponent(mcpItem[1]!)
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        upsertMcpServer({ ...body, id })
        await reloadAllWorkersMcp()
        return await mcpListResponse(200)
      }
      if (mcpItem && m === "DELETE") {
        const id = decodeURIComponent(mcpItem[1]!)
        const rawRev = url.searchParams.get("expectedRevision")
        let expectedRevision: number | undefined
        if (rawRev !== null) {
          if (!/^\d+$/.test(rawRev)) return fail(400, "expectedRevision 必须是非负整数")
          expectedRevision = Number(rawRev)
        }
        deleteMcpServer(id, expectedRevision !== undefined ? { expectedRevision } : undefined)
        await reloadAllWorkersMcp()
        return await mcpListResponse(200)
      }
    } catch (e) {
      if (e instanceof McpRegistryError) {
        return json({
          error: e.message,
          ...(e.code ? { code: e.code } : {}),
          ...(e.currentRevision !== undefined ? { currentRevision: e.currentRevision } : {}),
        }, e.status)
      }
      throw e
    }
  }
  return null
}
