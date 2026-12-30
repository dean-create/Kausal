import { ArrowRight, ChevronDown, ChevronRight, Download, FileJson, Pencil, Plug, Plus, RefreshCw, Trash2, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { McpApprovalMode, McpLocalSourceId, McpServerView, McpTransportKind } from "../../../../packages/contract/src"
import { api, isDemoReadOnly, isRevisionConflictError } from "../api"
import { setPrefs, tr, useLang } from "../prefs"
import { useStore } from "../store"
import { formatBuiltinRStatus, formatBuiltinStataStatus, formatMcpStatus, formatRProbeLabel, formatStataProbeLabel, McpToolList, SwitchButton } from "./McpBuiltinCards"
import { formatLocalImportResult, McpJsonImport, McpLocalImport } from "./McpJsonImport"
import { buildMcpUpsertPayload, formatMcpArgs, type KvRow, MASKED_SECRET, McpServerForm, parseMcpArgs } from "./McpServerForm"

export { buildMcpUpsertPayload, formatBuiltinRStatus, formatBuiltinStataStatus, formatLocalImportResult, formatMcpArgs, formatMcpStatus, formatRProbeLabel, formatStataProbeLabel, MASKED_SECRET, parseMcpArgs }

export function McpSettings() {
  const lang = useLang()
  const workspaceId = useStore((s) => s.workspaceId)
  const readOnly = useStore((s) => s.readOnlyDemo) || isDemoReadOnly()

  const [servers, setServers] = useState<McpServerView[]>([])
  const [revision, setRevision] = useState<number>()
  const [conflict, setConflict] = useState(false)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const addMenuRef = useRef<HTMLDivElement>(null)

  const [formOpen, setFormOpen] = useState(false)
  const [editingServer, setEditingServer] = useState<McpServerView | null>(null)
  const [jsonModalOpen, setJsonModalOpen] = useState(false)
  const [localModalOpen, setLocalModalOpen] = useState(false)
  const [localFeedback, setLocalFeedback] = useState("")

  const [name, setName] = useState("")
  const [transport, setTransport] = useState<McpTransportKind>("stdio")
  const [enabled, setEnabled] = useState(true)
  const [approvalMode, setApprovalMode] = useState<McpApprovalMode>("writes")
  const [command, setCommand] = useState("")
  const [argsText, setArgsText] = useState("")
  const [envRows, setEnvRows] = useState<KvRow[]>([])
  const [url, setUrl] = useState("")
  const [bearerToken, setBearerToken] = useState("")
  const [headerRows, setHeaderRows] = useState<KvRow[]>([])
  const [jsonText, setJsonText] = useState("")

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError("")
    setConflict(false)
    void api.mcpServers(workspaceId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setServers(res.servers)
          setRevision(res.revision)
          setLoading(false)
        }
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) {
          setError(e instanceof Error ? e.message : String(e))
          setLoading(false)
        }
      })
    return () => controller.abort()
  }, [workspaceId, reloadSeq])

  useEffect(() => {
    if (!addMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) {
        setAddMenuOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        setAddMenuOpen(false)
      }
    }
    document.addEventListener("mousedown", onDown)
    document.addEventListener("keydown", onKey, true)
    return () => {
      document.removeEventListener("mousedown", onDown)
      document.removeEventListener("keydown", onKey, true)
    }
  }, [addMenuOpen])

  const openCreateForm = () => {
    setAddMenuOpen(false)
    setEditingServer(null)
    setName("")
    setTransport("stdio")
    setEnabled(true)
    setApprovalMode("writes")
    setCommand("")
    setArgsText("")
    setEnvRows([])
    setUrl("")
    setBearerToken("")
    setHeaderRows([])
    setFormOpen(true)
  }

  const openEditForm = (server: McpServerView) => {
    setEditingServer(server)
    setName(server.name)
    setTransport(server.transport)
    setEnabled(server.enabled)
    setApprovalMode(server.approvalMode)
    setCommand(server.command ?? "")
    setArgsText(formatMcpArgs(server.args))
    setEnvRows((server.envKeys ?? Object.keys(server.envMasked ?? {})).map((k) => ({
      key: k,
      value: server.envMasked?.[k] ?? MASKED_SECRET,
    })))
    setUrl(server.url ?? "")
    setBearerToken(server.hasBearerToken ? MASKED_SECRET : "")
    setHeaderRows((server.headerKeys ?? Object.keys(server.headersMasked ?? {})).map((k) => ({
      key: k,
      value: server.headersMasked?.[k] ?? MASKED_SECRET,
    })))
    setFormOpen(true)
  }

  const handleReload = async () => {
    if (readOnly || busyKey) return
    setBusyKey("reload")
    setError("")
    setConflict(false)
    try {
      const res = await api.reloadMcpServers(workspaceId)
      setServers(res.servers)
      setRevision(res.revision)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const mutateServer = async <T extends { servers: McpServerView[]; revision?: number }>(key: string, fn: () => Promise<T>, onSuccess?: (res: T) => void) => {
    if (readOnly || busyKey) return
    setBusyKey(key)
    setError("")
    setConflict(false)
    setLocalFeedback("")
    try {
      const res = await fn()
      setServers(res.servers)
      setRevision(res.revision)
      onSuccess?.(res)
    } catch (e: unknown) {
      if (isRevisionConflictError(e)) setConflict(true)
      else setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleToggleEnabled = (server: McpServerView) =>
    mutateServer(`toggle:${server.id}`, () =>
      api.updateMcpServer(server.id, {
        id: server.id, name: server.name, transport: server.transport, enabled: !server.enabled,
        approvalMode: server.approvalMode, command: server.command, args: server.args,
        ...(server.cwd ? { cwd: server.cwd } : {}),
        url: server.url, keepExistingSecrets: true, ...(revision !== undefined ? { expectedRevision: revision } : {}),
      }, workspaceId),
    )

  const handleApprovalChange = (server: McpServerView, nextMode: McpApprovalMode) =>
    mutateServer(`approval:${server.id}`, () =>
      api.updateMcpServer(server.id, {
        id: server.id, name: server.name, transport: server.transport, enabled: server.enabled,
        approvalMode: nextMode, command: server.command, args: server.args,
        ...(server.cwd ? { cwd: server.cwd } : {}),
        url: server.url, keepExistingSecrets: true, ...(revision !== undefined ? { expectedRevision: revision } : {}),
      }, workspaceId),
    )

  const handleDelete = (server: McpServerView) =>
    mutateServer(`delete:${server.id}`, () => api.deleteMcpServer(server.id, workspaceId, revision), () => {
      if (expandedId === server.id) setExpandedId(null)
    })

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    const payload = {
      ...buildMcpUpsertPayload({
        editingId: editingServer?.id, name, transport, enabled, approvalMode,
        command, argsText, envRows, url, bearerToken,
        hadBearerToken: Boolean(editingServer?.hasBearerToken), headerRows,
      }),
      ...(transport === "stdio" && editingServer?.cwd ? { cwd: editingServer.cwd } : {}),
      ...(revision !== undefined ? { expectedRevision: revision } : {}),
    }
    await mutateServer("save-form", () =>
      editingServer ? api.updateMcpServer(editingServer.id, payload, workspaceId) : api.saveMcpServer(payload, workspaceId),
      () => setFormOpen(false),
    )
  }

  const handleImportJson = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!jsonText.trim()) return
    await mutateServer("import-json", () =>
      api.importMcpJson({
        jsonText: jsonText.trim(),
        ...(revision !== undefined ? { expectedRevision: revision } : {}),
      }, workspaceId),
      () => { setJsonModalOpen(false); setJsonText("") },
    )
  }

  const openLocalImport = () => {
    if (readOnly) return
    setAddMenuOpen(false); setError(""); setConflict(false); setLocalFeedback(""); setLocalModalOpen(true)
  }

  const handleImportLocal = (sourceId: McpLocalSourceId, serverIds: string[]) =>
    void mutateServer("import-local", () =>
      api.importLocalMcp({ sourceId, serverIds, ...(revision !== undefined ? { expectedRevision: revision } : {}) }, workspaceId),
      (res) => { setLocalModalOpen(false); setLocalFeedback(formatLocalImportResult(res.importSummary, lang)) },
    )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <h2 className="text-lg font-semibold text-ink">MCP</h2>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={readOnly || busyKey === "reload"}
            aria-label={tr(lang, "刷新 MCP 状态", "Reload MCP servers")}
            onClick={() => void handleReload()}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-line bg-card px-2.5 text-[13px] text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
          >
            <RefreshCw size={14} aria-hidden className={busyKey === "reload" ? "animate-spin" : ""} />
          </button>
          <button
            type="button"
            disabled={readOnly}
            onClick={openLocalImport}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-line bg-card px-3 text-[13px] text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
          >
            <Download size={14} aria-hidden />
            <span>{tr(lang, "从本机导入", "Import local")}</span>
          </button>
          <div ref={addMenuRef} className="relative">
            <button
              type="button"
              disabled={readOnly}
              aria-haspopup="menu"
              aria-expanded={addMenuOpen}
              onClick={() => setAddMenuOpen((v) => !v)}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-line bg-card px-3 text-[13px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
            >
              <Plus size={15} aria-hidden />
              <span>{tr(lang, "添加 MCP", "Add MCP")}</span>
              <ChevronDown size={14} aria-hidden className="text-mute" />
            </button>
            {addMenuOpen ? (
              <div role="menu" className="absolute right-0 z-20 mt-1.5 w-44 rounded-xl border border-line bg-card p-1 shadow-pop">
                <button type="button" role="menuitem" onClick={openCreateForm} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink hover:bg-hover">
                  <Plug size={14} aria-hidden className="text-soft" />
                  <span>{tr(lang, "表单配置", "Configure form")}</span>
                </button>
                <button type="button" role="menuitem" onClick={() => { setAddMenuOpen(false); setJsonModalOpen(true) }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink hover:bg-hover">
                  <FileJson size={14} aria-hidden className="text-soft" />
                  <span>{tr(lang, "粘贴 JSON 导入", "Paste JSON")}</span>
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-sunk/45 px-3.5 py-2 text-[12.5px] text-soft">
        <span>{tr(lang, "Stata / R 引擎已归入设置 → 环境", "Stata / R engines are now in Settings → Environment")}</span>
        <button
          type="button"
          onClick={() => setPrefs({ settingsTab: "environment" })}
          className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
        >
          <span>{tr(lang, "前往环境", "Open Environment")}</span>
          <ArrowRight size={13} aria-hidden />
        </button>
      </div>

      {conflict ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-warn-soft px-3 py-2 text-[12.5px] text-warn">
          <span>{tr(lang, "内容已在其他窗口更新，请刷新后重试", "Updated in another window. Refresh and try again.")}</span>
          <button type="button" onClick={() => { setConflict(false); setError(""); setReloadSeq((n) => n + 1) }} className="shrink-0 rounded-lg border border-warn/40 bg-card px-2.5 py-0.5 text-xs font-medium text-ink hover:bg-hover">
            {tr(lang, "刷新", "Refresh")}
          </button>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12.5px] text-danger">
          {error}
        </p>
      ) : null}

      {localFeedback ? (
        <div role="status" className="flex items-center justify-between gap-2 rounded-xl border border-line bg-sunk/70 px-3 py-2 text-[12.5px] text-soft">
          <span>{localFeedback}</span>
          <button type="button" aria-label={tr(lang, "关闭提示", "Dismiss")} onClick={() => setLocalFeedback("")} className="rounded p-0.5 text-mute hover:bg-hover hover:text-ink">
            <X size={13} aria-hidden />
          </button>
        </div>
      ) : null}

      <div className="rounded-2xl border border-line bg-card">
        {loading ? (
          <p className="px-4 py-8 text-center text-[13px] text-mute">{tr(lang, "正在读取…", "Loading…")}</p>
        ) : !servers.length ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
            <span className="grid size-10 place-items-center rounded-xl bg-sunk text-mute">
              <Plug size={18} aria-hidden />
            </span>
            <p className="text-[13.5px] font-medium text-ink">{tr(lang, "尚未配置 MCP 服务", "No MCP servers configured")}</p>
          </div>
        ) : (
          <div className="divide-y divide-line/80">
            {servers.map((server) => {
              const expanded = expandedId === server.id
              const st = formatMcpStatus(server.status, server.tools.length, lang)
              return (
                <div key={server.id} className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button type="button" aria-expanded={expanded} onClick={() => setExpandedId(expanded ? null : server.id)} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                      {expanded ? <ChevronDown size={15} aria-hidden className="shrink-0 text-mute" /> : <ChevronRight size={15} aria-hidden className="shrink-0 text-mute" />}
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[13.5px] font-medium text-ink">{server.name}</span>
                          <span className="rounded-md bg-sunk px-1.5 py-0.5 font-mono text-[10.5px] uppercase text-mute ring-1 ring-line/70">
                            {server.transport === "stdio" ? "STDIO" : "HTTP"}
                          </span>
                        </span>
                        <span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-mute">
                          <span aria-hidden className={`inline-block size-2 rounded-full ${st.dotClass}`} />
                          <span>{st.label}</span>
                        </span>
                        {server.status === "failed" && server.statusError ? (
                          <span title={server.statusError} className="mt-1 block truncate text-[12px] text-danger">
                            {server.statusError}
                          </span>
                        ) : null}
                      </span>
                    </button>

                    <select
                      aria-label={tr(lang, `${server.name} 审批策略`, `Approval mode for ${server.name}`)}
                      disabled={readOnly || busyKey === `approval:${server.id}`}
                      value={server.approvalMode}
                      onChange={(e) => void handleApprovalChange(server, e.target.value as McpApprovalMode)}
                      className="h-8 rounded-lg border border-line bg-sunk/80 px-2 text-[12px] text-ink outline-none hover:bg-hover disabled:opacity-45"
                    >
                      <option value="writes">{tr(lang, "仅写操作询问", "Prompt on writes")}</option>
                      <option value="approve">{tr(lang, "自动允许", "Auto-approve")}</option>
                      <option value="prompt">{tr(lang, "每次询问", "Always prompt")}</option>
                    </select>

                    <SwitchButton
                      checked={server.enabled}
                      disabled={readOnly || busyKey === `toggle:${server.id}`}
                      label={tr(lang, `启用 MCP ${server.name}`, `Toggle MCP ${server.name}`)}
                      onToggle={() => void handleToggleEnabled(server)}
                    />

                    <button type="button" disabled={readOnly} aria-label={tr(lang, `编辑 ${server.name}`, `Edit ${server.name}`)} onClick={() => openEditForm(server)} className="rounded-lg p-1.5 text-mute hover:bg-hover hover:text-ink disabled:opacity-45">
                      <Pencil size={14} aria-hidden />
                    </button>
                    <button type="button" disabled={readOnly || busyKey === `delete:${server.id}`} aria-label={tr(lang, `删除 ${server.name}`, `Delete ${server.name}`)} onClick={() => void handleDelete(server)} className="rounded-lg p-1.5 text-mute hover:bg-hover hover:text-danger disabled:opacity-45">
                      <Trash2 size={14} aria-hidden />
                    </button>
                  </div>

                  {expanded ? (
                    <div className="mt-3 rounded-xl border border-line bg-sunk/60 p-3">
                      {!server.tools.length ? (
                        <p className="text-[12px] text-mute">{tr(lang, "暂无已发现工具", "No discovered tools")}</p>
                      ) : McpToolList({ tools: server.tools, lang })}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {formOpen ? (
        <McpServerForm
          open={formOpen} lang={lang} editingServer={editingServer} busy={busyKey === "save-form"} conflict={conflict} error={error}
          name={name} onNameChange={setName} transport={transport} onTransportChange={setTransport}
          approvalMode={approvalMode} onApprovalModeChange={setApprovalMode}
          command={command} onCommandChange={setCommand} argsText={argsText} onArgsTextChange={setArgsText}
          envRows={envRows} onEnvRowsChange={setEnvRows} url={url} onUrlChange={setUrl}
          bearerToken={bearerToken} onBearerTokenChange={setBearerToken} headerRows={headerRows} onHeaderRowsChange={setHeaderRows}
          onSubmit={(e) => void handleSaveForm(e)} onClose={() => { setError(""); setFormOpen(false) }}
          onRefreshConflict={() => { setConflict(false); setError(""); setFormOpen(false); setReloadSeq((n) => n + 1) }}
        />
      ) : null}

      {jsonModalOpen ? (
        <McpJsonImport
          open={jsonModalOpen} lang={lang} busy={busyKey === "import-json"} conflict={conflict} error={error}
          jsonText={jsonText} onJsonTextChange={setJsonText} onSubmit={(e) => void handleImportJson(e)}
          onClose={() => { setError(""); setJsonModalOpen(false) }}
          onRefreshConflict={() => { setConflict(false); setError(""); setJsonModalOpen(false); setReloadSeq((n) => n + 1) }}
        />
      ) : null}

      {localModalOpen ? (
        <McpLocalImport
          open={localModalOpen} lang={lang} busy={busyKey === "import-local"} conflict={conflict} error={error}
          onRevisionSync={setRevision} onImport={handleImportLocal}
          onClose={() => { setError(""); setLocalModalOpen(false) }}
          onRefreshConflict={() => { setConflict(false); setError(""); setLocalModalOpen(false); setReloadSeq((n) => n + 1) }}
        />
      ) : null}
    </div>
  )
}
