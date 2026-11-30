import { Check, ChevronRight, CircleAlert, Plus, Trash2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { CONTEXT_WINDOW_PRESETS, type ContextWindowPreset, type ModelDeclaration, type ModelProtocol, type ReasoningEffort } from "../../../../packages/contract/src"
import { api, type ProviderView, type SettingsView, type TestResult } from "../api"
import { tr, useLang } from "../prefs"
import { refreshHealth } from "../store"
import { InlineAddProviderPanel, InlineProviderEditor } from "./ProvidersSettings"

export const CONTEXT_PRESET_OPTIONS: readonly { value: ContextWindowPreset; label: string }[] = [
  { value: 262144, label: "256K" },
  { value: 524288, label: "512K" },
  { value: 1048576, label: "1M" },
]

export const PROTOCOL_LABELS: Record<ModelProtocol, string> = {
  "openai-completions": "OpenAI 兼容",
  "anthropic-messages": "Anthropic 兼容",
}

export const PROTOCOL_SHORT_LABELS: Record<ModelProtocol, string> = {
  "openai-completions": "OpenAI",
  "anthropic-messages": "Anthropic",
}

export const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  off: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  max: "极高",
}

export const EFFORT_LABELS_EN: Record<ReasoningEffort, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  max: "Max",
}

export function effortLabel(effort: ReasoningEffort, lang: "zh" | "en" = "zh"): string {
  return lang === "en" ? EFFORT_LABELS_EN[effort] : EFFORT_LABELS[effort]
}

export const ALL_EFFORTS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "max"]

export type ContextWindowOption = { value: number; label: string }
export type EffortOption = { value: ReasoningEffort | null; label: string }

/** 按模型实际声明的上下文上限动态生成合理档位（严格不超过 declared；未知上限时默认 256K / 512K / 1M）。 */
export function contextOptionsForModel(declared: number | null | undefined): ContextWindowOption[] {
  if (typeof declared !== "number" || !Number.isSafeInteger(declared) || declared <= 0) {
    return CONTEXT_PRESET_OPTIONS.map((o) => ({ value: o.value, label: o.label }))
  }
  const presets: number[] =
    declared >= 1_000_000
      ? [262144, 524288, 1048576]
      : declared >= 512_000
        ? [131072, 262144]
        : declared >= 256_000
          ? [131072]
          : declared >= 190_000
            ? [65536, 131072]
            : declared >= 128_000
              ? [65536]
              : declared >= 32_768
                ? [32768]
                : []
  const raw = [...presets.filter((v) => v <= declared), declared]
  const byLabel = new Map<string, number>()
  for (const v of raw) {
    const label = formatContextWindow(v) ?? String(v)
    byLabel.set(label, v)
  }
  return [...byLabel.entries()].map(([label, value]) => ({ value, label }))
}

/** 按模型适配列表解析默认或已记忆的上下文窗口值。 */
export function resolveDefaultContextForModel(declared: number | null | undefined, saved?: number): number {
  const options = contextOptionsForModel(declared)
  if (typeof saved === "number" && options.some((o) => o.value === saved)) return saved
  const underDefault = [...options].reverse().find((o) => o.value <= 524288)
  return (underDefault ?? options.at(-1))!.value
}

/** 按模型声明与厂商思考方言动态适配可选思考强度（与 Gateway resolveUpstreamExecution 保持一致）。 */
export function effortOptionsForModel(
  provider: Pick<ProviderView, "reasoningDialect" | "defaultProtocol"> | undefined,
  info: Pick<ModelDeclaration, "supportedEfforts" | "defaultEffort"> | undefined,
  lang: "zh" | "en" = "zh",
  protocol?: ModelProtocol,
): { supported: boolean; choices: EffortOption[]; defaultValue: ReasoningEffort | null } {
  const effectiveProto = protocol ?? provider?.defaultProtocol ?? "openai-completions"
  const dialect = provider?.reasoningDialect ?? (effectiveProto === "anthropic-messages" ? "anthropic-adaptive" : "none")
  if (dialect === "none") return { supported: false, choices: [], defaultValue: null }
  if (Array.isArray(info?.supportedEfforts) && info.supportedEfforts.length === 0) {
    return { supported: false, choices: [], defaultValue: null }
  }
  const declared = availableEffortsForModel({ reasoningDialect: dialect }, info)
  if (declared) {
    return {
      supported: true,
      choices: declared.map((e) => ({ value: e, label: effortLabel(e, lang) })),
      defaultValue: info?.defaultEffort ?? declared.at(-1) ?? null,
    }
  }
  const defLabel = tr(lang, "默认", "Default")
  if (dialect === "dashscope" || dialect === "thinking-toggle") {
    return {
      supported: true,
      choices: [
        { value: null, label: defLabel },
        { value: "off", label: tr(lang, "关闭", "Off") },
        { value: "high", label: tr(lang, "开启", "On") },
      ],
      defaultValue: null,
    }
  }
  const fallback: readonly ReasoningEffort[] =
    dialect === "deepseek"
      ? ["off", "low", "high", "max"]
      : dialect === "anthropic-adaptive"
        ? ["off", "low", "medium", "high", "max"]
        : ["off", "low", "medium", "high"]
  return {
    supported: true,
    choices: [{ value: null, label: defLabel }, ...fallback.map((e) => ({ value: e, label: effortLabel(e, lang) }))],
    defaultValue: null,
  }
}

export function availableEffortsForModel(
  provider: Pick<ProviderView, "reasoningDialect"> | undefined,
  info: Pick<ModelDeclaration, "supportedEfforts"> | undefined,
): ReasoningEffort[] | null {
  const list = info?.supportedEfforts
  if (!list || list.length === 0) return null
  if (provider?.reasoningDialect === "deepseek" && !list.includes("off")) {
    return ["off", ...list]
  }
  return [...list]
}

const MIN_DECLARED_FOR_PRESET: Record<ContextWindowPreset, number> = {
  262144: 256000,
  524288: 512000,
  1048576: 1000000,
}

export function isPresetOverDeclared(preset: ContextWindowPreset, declared: number | null | undefined): boolean {
  return typeof declared === "number" && Number.isSafeInteger(declared) && declared > 0 && declared < MIN_DECLARED_FOR_PRESET[preset]
}

export function effectiveContextWindow(limit: number | null | undefined, declared: number | null | undefined): number | null {
  if (typeof limit === "number" && typeof declared === "number") return Math.min(limit, declared)
  return limit ?? declared ?? null
}

export function pickAllowedPreset(preferred: ContextWindowPreset, declared: number | null | undefined): ContextWindowPreset | undefined {
  if (!isPresetOverDeclared(preferred, declared)) return preferred
  for (let i = CONTEXT_WINDOW_PRESETS.length - 1; i >= 0; i--) {
    const preset = CONTEXT_WINDOW_PRESETS[i]!
    if (!isPresetOverDeclared(preset, declared)) return preset
  }
  return undefined
}

export function pickModelDeclaration(m: Pick<ModelDeclaration, "contextWindow" | "images" | "maxOutputTokens" | "supportedEfforts" | "defaultEffort">): ModelDeclaration {
  return {
    contextWindow: m.contextWindow ?? null,
    images: m.images ?? null,
    ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
    ...(m.supportedEfforts !== undefined ? { supportedEfforts: m.supportedEfforts } : {}),
    ...(m.defaultEffort !== undefined ? { defaultEffort: m.defaultEffort } : {}),
  }
}

export function formatContextWindow(n: number | null | undefined): string | null {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) return null
  if (n >= 1_000_000) {
    const m = n % 1_000_000 === 0 ? n / 1_000_000 : n % 131_072 === 0 ? n / 1_048_576 : n / 1_000_000
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
  }
  if (n >= 1000) {
    const k = n % 1000 !== 0 && n % 1024 === 0 ? n / 1024 : Math.round(n / 1000)
    return `${k}K`
  }
  return String(n)
}

type CatalogEntry = { loading: boolean; res?: TestResult }
type ModelRowItem = {
  id: string
  name: string
  contextWindow: number | null
  images: boolean | null
  maxOutputTokens?: number | null
  supportedEfforts?: ReasoningEffort[] | null
  defaultEffort?: ReasoningEffort | null
  manual?: boolean
}

export function ModelsTab({ view, notice, onUpdate }: {
  view: SettingsView
  notice?: { ok: boolean; text: string }
  onUpdate: (next: SettingsView, notice?: { ok: boolean; text: string }) => void
}) {
  const lang = useLang()
  const [catalogs, setCatalogs] = useState<Record<string, CatalogEntry>>({})
  const [busy, setBusy] = useState(false)
  const [providerBusyId, setProviderBusyId] = useState("")
  const [manualProvider, setManualProvider] = useState(view.provider)
  const [manualModel, setManualModel] = useState("")
  const [localMsg, setLocalMsg] = useState<{ ok: boolean; text: string }>()
  const [pendingProviderId, setPendingProviderId] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(() => {
    const hasConnected = view.providers.some((p) => p.configured)
    if (hasConnected) return null
    const firstCustom = view.providers.find((p) => !p.configured && p.builtin === false)
    if (firstCustom) return firstCustom.id
    return view.providers.find((p) => p.id === "deepseek")?.id ?? view.providers[0]?.id ?? null
  })
  const [autoFocusId, setAutoFocusId] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)

  const connected = useMemo(
    () => view.providers.filter((p) => p.configured).sort((a, b) => (a.id === view.provider ? -1 : b.id === view.provider ? 1 : 0)),
    [view.providers, view.provider],
  )
  const unconfiguredCustom = useMemo(
    () => view.providers.filter((p) => !p.configured && p.builtin === false),
    [view.providers],
  )
  const providerRows = useMemo(() => {
    const list: ProviderView[] = [...connected, ...unconfiguredCustom]
    if (pendingProviderId && !list.some((p) => p.id === pendingProviderId)) {
      const picked = view.providers.find((p) => p.id === pendingProviderId)
      if (picked) list.push(picked)
    }
    if (connected.length === 0) {
      const ds = view.providers.find((p) => p.id === "deepseek")
      if (ds && !list.some((p) => p.id === ds.id)) list.unshift(ds)
      else if (list.length === 0 && view.providers[0]) list.push(view.providers[0])
    }
    return list
  }, [connected, unconfiguredCustom, pendingProviderId, view.providers])

  const configuredSig = connected.map((p) => `${p.id}:${p.source}:${p.defaultProtocol ?? ""}:${p.regions[0]?.baseURL ?? ""}`).join(",")

  useEffect(() => {
    if (!connected.some((p) => p.id === manualProvider) && connected[0]) setManualProvider(connected[0].id)
  }, [configuredSig, manualProvider])

  const gen = useRef<Record<string, number>>({})

  const fetchProvider = (id: string) => {
    const nextGen = (gen.current[id] ?? 0) + 1
    gen.current[id] = nextGen
    setCatalogs((prev) => ({ ...prev, [id]: { loading: true } }))
    void api.models(id)
      .then((res) => { if (gen.current[id] === nextGen) setCatalogs((prev) => ({ ...prev, [id]: { loading: false, res } })) })
      .catch((e) => { if (gen.current[id] === nextGen) setCatalogs((prev) => ({ ...prev, [id]: { loading: false, res: { ok: false, error: (e as Error).message } } })) })
  }

  useEffect(() => {
    if (!connected.length) { setCatalogs({}); return }
    for (const p of connected) fetchProvider(p.id)
    return () => {
      for (const p of connected) gen.current[p.id] = (gen.current[p.id] ?? 0) + 1
    }
  }, [configuredSig, view.provider, view.region, view.protocol, view.baseURL])

  const toggleExpand = (p: ProviderView) => {
    if (expandedId === p.id) {
      setExpandedId(null)
      setAutoFocusId(null)
      if (pendingProviderId === p.id && !p.configured) setPendingProviderId(null)
    } else {
      setAddOpen(false)
      setAutoFocusId(p.id)
      setExpandedId(p.id)
    }
  }

  const disconnect = async (p: ProviderView) => {
    if (providerBusyId) return
    setProviderBusyId(p.id); setLocalMsg(undefined)
    try {
      const next = await api.deleteKey(p.id)
      await refreshHealth()
      const stillAny = next.providers.some((x) => x.configured)
      if (!stillAny && expandedId === null && next.providers.some((x) => x.id === "deepseek")) {
        setExpandedId("deepseek")
      }
      const stillConfigured = next.providers.find((x) => x.id === p.id)?.configured
      onUpdate(next, { ok: true, text: stillConfigured ? `已移除 ${p.name} 本地密钥，已回退使用默认密钥` : `已断开 ${p.name}` })
    } catch (e) {
      setLocalMsg({ ok: false, text: (e as Error).message })
    } finally {
      setProviderBusyId("")
    }
  }

  const removeCustom = async (p: ProviderView) => {
    if (providerBusyId) return
    setProviderBusyId(p.id); setLocalMsg(undefined)
    try {
      const next = await api.deleteProvider(p.id)
      await refreshHealth()
      const stillAny = next.providers.some((x) => x.configured)
      if (expandedId === p.id || (!stillAny && expandedId === null)) {
        setExpandedId(!stillAny && next.providers.some((x) => x.id === "deepseek") ? "deepseek" : null)
      }
      onUpdate(next, { ok: true, text: `已删除 ${p.name}` })
    } catch (e) {
      setLocalMsg({ ok: false, text: (e as Error).message })
    } finally {
      setProviderBusyId("")
    }
  }

  const applyModel = async (p: ProviderView, item: ModelRowItem, isManual: boolean, explicitManual = false) => {
    if (busy) return
    setBusy(true); setLocalMsg(undefined)
    const sameProvider = p.id === view.provider
    const sameModel = sameProvider && item.id === view.model
    const preserve = sameModel && !explicitManual
    const nextModelInfo = preserve
      ? (view.modelInfo ?? { contextWindow: null, images: null })
      : isManual
        ? { contextWindow: null, images: null }
        : pickModelDeclaration(item)
    const nextEffort: ReasoningEffort | null = preserve
      ? (view.reasoningEffort ?? null)
      : item.supportedEfforts?.length
        ? (item.defaultEffort ?? item.supportedEfforts.at(-1) ?? null)
        : null
    try {
      const next = await api.saveSettings({
        provider: p.id,
        model: item.id,
        modelName: preserve ? view.modelName : isManual ? undefined : item.name,
        region: sameProvider ? view.region : p.regions[0]!.id,
        baseURL: sameProvider ? view.baseURL : undefined,
        protocol: sameProvider ? view.protocol : p.defaultProtocol,
        reasoningEffort: nextEffort,
        modelInfo: nextModelInfo,
      })
      await refreshHealth()
      onUpdate(next, { ok: true, text: "已切换，下一次对话生效" })
      if (explicitManual) setManualModel("")
    } catch (e) {
      setLocalMsg({ ok: false, text: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  const groups = connected.map((p) => {
    const entry = catalogs[p.id]
    const listed: ModelRowItem[] = entry?.res?.ok ? (entry.res.models ?? []).map((m) => ({ ...m })) : []
    const isCurrentProvider = p.id === view.provider
    const catalogFailed = !!entry?.res && !entry.res.ok
    if (isCurrentProvider && view.model && !entry?.loading && !listed.some((m) => m.id === view.model)) {
      listed.unshift({
        id: view.model,
        name: catalogFailed ? (view.modelName || view.model) : view.model,
        contextWindow: view.modelInfo?.contextWindow ?? null,
        images: view.modelInfo?.images ?? null,
        manual: !catalogFailed,
      })
    }
    return { p, entry, items: listed }
  })

  const feedback = localMsg ?? notice

  return (
    <div className="min-w-0 flex-1 space-y-5 px-6 pb-6 max-sm:px-4">
      <div className="min-w-0">
        <h3 className="text-base font-semibold text-ink">{tr(lang, "模型", "Models")}</h3>
      </div>

      {feedback ? <p role={feedback.ok ? "status" : "alert"} className={`rounded-lg px-3 py-2 text-xs ${feedback.ok ? "bg-ok-soft text-ok" : "bg-danger-soft text-danger"}`}>{feedback.text}</p> : null}

      {view.credentialsError ? (
        <div role="alert" className="flex items-start gap-2 rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger">
          <CircleAlert size={14} aria-hidden className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">{view.credentialsError}</span>
        </div>
      ) : null}

      <section aria-label={tr(lang, "模型提供商", "Providers")} className="space-y-2.5">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <h4 className="text-[11px] font-semibold tracking-wider text-mute">{tr(lang, "模型提供商", "Providers")}</h4>
        </div>
        <div className="space-y-2">
          {providerRows.map((p) => {
            const current = p.configured && p.id === view.provider
            const proto = current ? (view.protocol ?? p.defaultProtocol) : p.defaultProtocol
            const isOpen = expandedId === p.id
            return (
              <div key={p.id} className="overflow-hidden rounded-xl border border-line bg-card">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span className={`size-2 shrink-0 rounded-full ${p.configured ? "bg-ok" : "bg-danger/70"}`} aria-hidden />
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="min-w-0 max-w-full truncate text-sm font-medium text-ink">{p.name}</span>
                      {current ? <span className="rounded-md bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent">{tr(lang, "当前使用", "Active")}</span> : null}
                      {!p.configured ? (
                        <span className="rounded-md border border-line bg-sunk px-1.5 py-0.5 text-[11px] text-mute">{tr(lang, "未配置", "Not configured")}</span>
                      ) : null}
                      {p.builtin === false && proto ? (
                        <span className="rounded-md border border-line bg-sunk px-1.5 py-0.5 text-[11px] text-mute">{PROTOCOL_SHORT_LABELS[proto]}</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {p.builtin === false ? (
                      <button type="button" aria-label={`删除 ${p.name}`} disabled={providerBusyId !== ""} onClick={() => void removeCustom(p)}
                        className="rounded-md p-1.5 text-soft hover:bg-danger-soft hover:text-danger disabled:opacity-50">
                        <Trash2 size={13} aria-hidden />
                      </button>
                    ) : null}
                    {p.configured && p.source === "file" ? (
                      <button type="button" aria-label={`断开 ${p.name}`} disabled={providerBusyId !== ""} onClick={() => void disconnect(p)}
                        className="rounded-md px-2 py-1 text-xs text-soft hover:bg-danger-soft hover:text-danger disabled:opacity-50">
                        {providerBusyId === p.id ? "断开中…" : "断开"}
                      </button>
                    ) : null}
                    <button type="button" aria-expanded={isOpen} aria-label={isOpen ? `收起 ${p.name}` : `编辑 ${p.name}`}
                      disabled={providerBusyId !== ""} onClick={() => toggleExpand(p)}
                      className="rounded-lg border border-line px-2.5 py-1 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50">
                      {isOpen ? tr(lang, "收起", "Close") : (p.configured ? tr(lang, "编辑", "Edit") : tr(lang, "配置", "Configure"))}
                    </button>
                  </div>
                </div>
                {isOpen ? (
                  <InlineProviderEditor
                    key={p.id}
                    providerId={p.id}
                    view={view}
                    autoFocus={autoFocusId === p.id}
                    onUpdate={onUpdate}
                    onKeySaved={fetchProvider}
                    onCancel={() => toggleExpand(p)}
                    onSaved={() => { setExpandedId(null); setAutoFocusId(null); if (pendingProviderId === p.id) setPendingProviderId(null) }}
                  />
                ) : null}
              </div>
            )
          })}
        </div>

        <button type="button" aria-expanded={addOpen}
          onClick={() => {
            setAddOpen((v) => !v)
            if (!addOpen) setExpandedId(null)
          }}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-line px-3.5 py-2.5 text-xs font-medium text-soft transition-colors hover:border-line-strong hover:bg-hover hover:text-ink">
          <Plus size={14} aria-hidden />{tr(lang, "添加模型提供商", "Add model provider")}
        </button>

        {addOpen ? (
          <InlineAddProviderPanel
            view={view}
            onUpdate={onUpdate}
            onSelectBuiltin={(p) => {
              setAddOpen(false)
              setPendingProviderId(p.id)
              setAutoFocusId(p.id)
              setExpandedId(p.id)
            }}
            onCreatedCustom={(id) => {
              setAddOpen(false)
              setAutoFocusId(id)
              setExpandedId(id)
            }}
            onCancel={() => setAddOpen(false)}
          />
        ) : null}
      </section>

      {connected.length ? (
        <section aria-label={tr(lang, "可用模型", "Available models")} className="space-y-3 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-[11px] font-semibold tracking-wider text-mute">{tr(lang, "选择默认模型", "Default model")}</h4>
          </div>
          <div className="space-y-4">
            {groups.map(({ p, entry, items }) => (
              <div key={p.id}>
                <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
                  <span className="min-w-0 truncate text-[11px] font-semibold tracking-wider text-mute">{p.name}</span>
                  <button type="button" onClick={() => { setAddOpen(false); setAutoFocusId(p.id); setExpandedId(p.id) }} className="shrink-0 text-xs text-mute hover:text-ink">{tr(lang, "配置", "Configure")}</button>
                </div>
                <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">
                  {entry?.loading && !items.length ? (
                    <p className="px-3.5 py-3 text-xs text-mute">{tr(lang, "正在读取模型列表…", "Loading models…")}</p>
                  ) : null}
                  {entry?.res && !entry.res.ok ? (
                    <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs text-danger">
                      <span className="min-w-0 break-words [overflow-wrap:anywhere]">{entry.res.error ?? "模型列表读取失败"}</span>
                      <button type="button" onClick={() => fetchProvider(p.id)} className="shrink-0 rounded border border-line px-2 py-0.5 text-ink hover:bg-hover">重试</button>
                    </div>
                  ) : null}
                  {items.map((m) => {
                    const active = p.id === view.provider && m.id === view.model
                    const ctx = formatContextWindow(m.contextWindow)
                    return (
                      <button key={m.id} type="button" disabled={busy || entry?.loading} aria-pressed={active}
                        onClick={() => void applyModel(p, m, m.manual === true)}
                        className={`flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors disabled:opacity-50 ${active ? "bg-accent-soft/55" : "hover:bg-hover"}`}>
                        <span className="grid size-4 shrink-0 place-items-center text-accent" aria-hidden>{active ? <Check size={14} /> : null}</span>
                        <span className="min-w-0 flex-1">
                          <span className={`block truncate text-[13.5px] ${active ? "font-semibold text-ink" : "font-medium text-ink"}`}>{m.name}</span>
                          {m.name !== m.id ? <span className="num block truncate font-mono text-[11px] text-mute">{m.id}</span> : null}
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {m.manual ? <span className="rounded bg-sunk px-1.5 py-0.5 text-[11px] text-mute">手动</span> : null}
                          {ctx ? <span className="num rounded bg-sunk px-1.5 py-0.5 text-[11px] text-mute">{ctx}</span> : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>

          <details className="group border-t border-line pt-3">
            <summary className="flex cursor-pointer items-center gap-1 text-xs text-soft hover:text-ink [&::-webkit-details-marker]:hidden">
              <ChevronRight size={13} className="transition-transform group-open:rotate-90" />{tr(lang, "手动填写模型 ID", "Enter model ID manually")}
            </summary>
            <div className="mt-2.5 flex flex-wrap items-end gap-2 rounded-xl border border-line bg-sunk p-3">
              {connected.length > 1 ? (
                <div className="w-full sm:w-40">
                  <label htmlFor="manual-provider" className="mb-1 block text-xs text-soft">归属厂商</label>
                  <select id="manual-provider" value={manualProvider} onChange={(e) => setManualProvider(e.target.value)}
                    className="w-full rounded-lg border border-line bg-card px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent">
                    {connected.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </div>
              ) : null}
              <div className="min-w-0 flex-1">
                <label htmlFor="manual-model" className="mb-1 block text-xs text-soft">模型 ID</label>
                <input id="manual-model" value={manualModel} onChange={(e) => setManualModel(e.target.value)} placeholder="输入未列出的模型标识"
                  className="w-full rounded-lg border border-line bg-card px-3 py-1.5 text-sm text-ink outline-none focus:border-accent placeholder:text-mute" />
              </div>
              <button type="button" disabled={!manualModel.trim() || busy}
                onClick={() => {
                  const target = connected.find((x) => x.id === manualProvider) ?? connected[0]!
                  void applyModel(target, { id: manualModel.trim(), name: manualModel.trim(), contextWindow: null, images: null }, true, true)
                }}
                className="shrink-0 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink disabled:opacity-50">
                使用此模型
              </button>
            </div>
          </details>
        </section>
      ) : null}
    </div>
  )
}
