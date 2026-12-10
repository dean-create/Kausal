import { Check, ChevronRight, CircleAlert, Plus, Search, Trash2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { CONTEXT_WINDOW_PRESETS, type ContextWindowPreset, type ModelDeclaration, type ModelProtocol, type ProviderCategory, type ReasoningEffort } from "../../../../packages/contract/src"
import { api, type ProviderView, type SettingsView, type TestResult } from "../api"
import { tr, useLang } from "../prefs"
import { clearSettingsFocusProvider, refreshHealth, useStore } from "../store"
import { AgnesFreeGuideBanner } from "./FreeTrialGuide"
import { curatedProviderOrder, isCuratedProvider, ProviderBadge, ProviderLogo } from "./ProviderLogos"
import { InlineAddProviderPanel, InlineProviderEditor } from "./ProvidersSettings"

export { ProviderBadge, ProviderLogo }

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
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState<"all" | ProviderCategory>("all")
  const [moreOpen, setMoreOpen] = useState(() => !view.providers.some((p) => p.configured))
  const [editingUnconfiguredId, setEditingUnconfiguredId] = useState<string | null>(() => {
    if (view.providers.some((p) => p.configured)) return null
    if (view.providers.some((p) => !p.configured && p.builtin === false)) return null
    return view.providers.find((p) => p.id === "deepseek")?.id ?? view.providers[0]?.id ?? null
  })
  const [openModelGroups, setOpenModelGroups] = useState<Record<string, boolean>>({})
  const [modelQueries, setModelQueries] = useState<Record<string, string>>({})
  const [manualOpen, setManualOpen] = useState(false)
  const [freeGuideDismissed, setFreeGuideDismissed] = useState(false)
  const focusProviderId = useStore((s) => s.settingsFocusProviderId)

  useEffect(() => {
    if (!focusProviderId) return
    const target = view.providers.find((p) => p.id === focusProviderId)
    if (target) {
      setQuery("")
      setCategory("all")
      setAddOpen(false)
      setMoreOpen(true)
      setExpandedId(target.id)
      setEditingUnconfiguredId(target.configured ? null : target.id)
      setAutoFocusId(target.id)
    }
    clearSettingsFocusProvider()
  }, [focusProviderId, view.providers])

  const focusAgnes = () => {
    const target = view.providers.find((p) => p.id === "agnes")
    if (!target) return
    setQuery("")
    setCategory("all")
    setAddOpen(false)
    setMoreOpen(true)
    setExpandedId(target.id)
    setEditingUnconfiguredId(target.configured ? null : target.id)
    setAutoFocusId(target.id)
  }

  const connected = useMemo(
    () => view.providers.filter((p) => p.configured).sort((a, b) => (a.id === view.provider ? -1 : b.id === view.provider ? 1 : curatedProviderOrder(a.id) - curatedProviderOrder(b.id))),
    [view.providers, view.provider],
  )
  const unconfiguredCustom = useMemo(
    () => view.providers.filter((p) => !p.configured && p.builtin === false),
    [view.providers],
  )
  const unconfiguredCurated = useMemo(
    () => view.providers
      .filter((p) => ((!p.configured && p.builtin !== false && isCuratedProvider(p.id)) || (editingUnconfiguredId === p.id && expandedId === p.id)))
      .sort((a, b) => curatedProviderOrder(a.id) - curatedProviderOrder(b.id)),
    [view.providers, editingUnconfiguredId, expandedId],
  )
  const topProviders = useMemo(
    () => [...connected.filter((p) => !(editingUnconfiguredId === p.id && expandedId === p.id)), ...unconfiguredCustom],
    [connected, unconfiguredCustom, editingUnconfiguredId, expandedId],
  )
  const unconfiguredCuratedList = useMemo(() => {
    const list: ProviderView[] = [...unconfiguredCurated]
    if (pendingProviderId && !topProviders.some((p) => p.id === pendingProviderId) && !list.some((p) => p.id === pendingProviderId)) {
      const picked = view.providers.find((p) => p.id === pendingProviderId)
      if (picked) list.push(picked)
    }
    if (topProviders.length === 0 && list.length === 0 && view.providers[0]) list.push(view.providers[0])
    return list
  }, [topProviders, unconfiguredCurated, pendingProviderId, view.providers])

  const prevConnectedLen = useRef(connected.length)
  useEffect(() => {
    if (prevConnectedLen.current > 0 && connected.length === 0) setMoreOpen(true)
    else if (prevConnectedLen.current === 0 && connected.length > 0) setMoreOpen(false)
    prevConnectedLen.current = connected.length
  }, [connected.length])

  const effectiveMoreOpen = moreOpen || unconfiguredCuratedList.some((p) => p.id === expandedId)

  const unconfiguredRows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return unconfiguredCuratedList.filter((p) => {
      if (category !== "all" && p.builtin !== false && p.category !== category) return false
      if (category !== "all" && p.builtin === false) return false
      if (!q) return true
      return (
        p.name.toLowerCase().includes(q)
        || p.id.toLowerCase().includes(q)
        || (p.aliases?.some((a) => a.toLowerCase().includes(q)) ?? false)
      )
    })
  }, [unconfiguredCuratedList, category, query])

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
      setEditingUnconfiguredId(null)
      setAutoFocusId(null)
      if (pendingProviderId === p.id && !p.configured) setPendingProviderId(null)
    } else {
      setAddOpen(false)
      setAutoFocusId(p.id)
      setExpandedId(p.id)
      setEditingUnconfiguredId(!p.configured && p.builtin !== false ? p.id : null)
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
        ...(view.maxOutputTokens !== undefined ? { maxOutputTokens: view.maxOutputTokens } : {}),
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

  const applyFastModel = async (val: string) => {
    if (busy) return
    setBusy(true); setLocalMsg(undefined)
    try {
      const next = await api.saveSettings({ fastModel: val === "" ? null : val })
      await refreshHealth()
      onUpdate(next, { ok: true, text: "已更新辅助模型" })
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

  const currentProviderModels = groups.find((g) => g.p.id === view.provider)?.items ?? []
  const fastModelValue = view.fastModel === "auto" ? "auto" : (view.fastModel ?? "")
  const fastModelOptions = fastModelValue && fastModelValue !== "auto" && !currentProviderModels.some((m) => m.id === fastModelValue)
    ? [{ id: fastModelValue, name: fastModelValue }, ...currentProviderModels]
    : currentProviderModels

  const feedback = localMsg ?? notice

  const renderProviderCard = (p: ProviderView) => {
    const current = p.configured && p.id === view.provider
    const proto = current ? (view.protocol ?? p.defaultProtocol) : p.defaultProtocol
    const isOpen = expandedId === p.id
    const cat = catalogs[p.id]
    const modelCount = cat?.res?.ok ? (cat.res.models?.length ?? 0) : null
    const metaParts: string[] = []
    if (p.builtin === false && proto) metaParts.push(PROTOCOL_SHORT_LABELS[proto])
    if (modelCount !== null && modelCount > 0) metaParts.push(tr(lang, `${modelCount} 个模型`, `${modelCount} models`))
    return (
      <div
        key={p.id}
        className={`overflow-hidden rounded-xl border bg-card transition-colors ${current ? "border-accent/40" : "border-line"}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <ProviderBadge id={p.id} name={p.name} />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="min-w-0 max-w-full truncate text-sm font-medium text-ink">{p.name}</span>
                {current ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-ok-soft px-2 py-0.5 text-[11px] font-medium text-ok">
                    <span className="size-1.5 rounded-full bg-ok" aria-hidden />
                    {tr(lang, "当前使用", "Active")}
                  </span>
                ) : p.configured ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-ok-soft/75 px-2 py-0.5 text-[11px] font-medium text-ok">
                    <span className="size-1.5 rounded-full bg-ok" aria-hidden />
                    {tr(lang, "已配置", "Configured")}
                  </span>
                ) : (
                  <span className="rounded-full border border-line bg-sunk px-2 py-0.5 text-[11px] text-mute">
                    {tr(lang, "未配置", "Not configured")}
                  </span>
                )}
              </div>
              {metaParts.length > 0 ? (
                <p className="mt-0.5 truncate text-[11px] text-mute">{metaParts.join(" · ")}</p>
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
            <button type="button" aria-expanded={isOpen} aria-label={isOpen ? `收起 ${p.name}` : (p.configured ? `编辑 ${p.name}` : `配置 ${p.name}`)}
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
            onSaved={() => { setExpandedId(null); setEditingUnconfiguredId(null); setAutoFocusId(null); if (pendingProviderId === p.id) setPendingProviderId(null) }}
          />
        ) : null}
      </div>
    )
  }

  return (
    <div className="min-w-0 flex-1 space-y-5 px-6 pb-6 max-sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-ink">{tr(lang, "模型", "Models")}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-2.5 py-0.5 text-xs font-medium text-soft">
            <span className={`size-1.5 rounded-full ${connected.length > 0 ? "bg-ok" : "bg-mute"}`} aria-hidden />
            <span className="num">{tr(lang, `${connected.length} 个可用供应商`, `${connected.length} connected`)}</span>
          </span>
          <button
            type="button"
            aria-expanded={addOpen}
            onClick={() => {
              setAddOpen((v) => !v)
              if (!addOpen) setExpandedId(null)
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-xs font-medium text-soft transition-colors hover:border-line-strong hover:bg-hover hover:text-ink"
          >
            <Plus size={13} aria-hidden />{tr(lang, "自定义模型 API", "Custom API")}
          </button>
        </div>
      </div>

      {feedback ? <p role={feedback.ok ? "status" : "alert"} className={`rounded-lg px-3 py-2 text-xs ${feedback.ok ? "bg-ok-soft text-ok" : "bg-danger-soft text-danger"}`}>{feedback.text}</p> : null}

      {view.credentialsError ? (
        <div role="alert" className="flex items-start gap-2 rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger">
          <CircleAlert size={14} aria-hidden className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">{view.credentialsError}</span>
        </div>
      ) : null}

      {connected.length === 0 && !freeGuideDismissed && view.providers.some((p) => p.id === "agnes") ? (
        <AgnesFreeGuideBanner onGoConfigure={focusAgnes} onDismiss={() => setFreeGuideDismissed(true)} />
      ) : null}

      {addOpen ? (
        <InlineAddProviderPanel
          customOnly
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

      <section aria-label={tr(lang, "模型提供商", "Providers")} className="space-y-2.5">
        {topProviders.length > 0 ? (
          <div className="space-y-2">
            {topProviders.map(renderProviderCard)}
          </div>
        ) : null}

        {unconfiguredCuratedList.length > 0 ? (
          <div className="overflow-hidden rounded-xl border border-line bg-card/70">
            <button
              type="button"
              aria-expanded={effectiveMoreOpen}
              onClick={() => setMoreOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/50"
            >
              <span className="flex min-w-0 items-center gap-2">
                <ChevronRight size={14} aria-hidden className={`shrink-0 text-mute transition-transform ${effectiveMoreOpen ? "rotate-90" : ""}`} />
                <span className="text-[13.5px] font-medium text-ink">{tr(lang, "更多模型提供商", "More providers")}</span>
              </span>
              <span className="num shrink-0 text-xs text-mute">
                {tr(lang, `${unconfiguredCuratedList.length} 家未配置`, `${unconfiguredCuratedList.length} available`)}
              </span>
            </button>

            {effectiveMoreOpen ? (
              <div className="space-y-3 border-t border-line/80 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1" role="group" aria-label="厂商分类">
                    {([
                      { id: "all", label: tr(lang, "全部", "All") },
                      { id: "official", label: tr(lang, "官方直连", "Official") },
                      { id: "aggregator", label: tr(lang, "算力与聚合", "Aggregators") },
                    ] as const).map((item) => {
                      const active = category === item.id
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setCategory(item.id)}
                          className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${active ? "border-accent bg-accent-soft text-accent" : "border-line bg-card text-soft hover:text-ink"}`}
                        >
                          {item.label}
                        </button>
                      )
                    })}
                  </div>
                  <div className="relative min-w-[12rem] flex-1 sm:max-w-60">
                    <Search size={13} aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-mute" />
                    <input
                      type="search"
                      aria-label="搜索厂商"
                      placeholder={tr(lang, "搜索厂商（如 DeepSeek、百炼、豆包）…", "Search providers…")}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      className="w-full rounded-lg border border-line bg-card py-1.5 pr-3 pl-8 text-xs text-ink outline-none focus:border-accent placeholder:text-mute"
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  {unconfiguredRows.length ? unconfiguredRows.map(renderProviderCard) : (
                    <p className="rounded-xl border border-dashed border-line px-4 py-4 text-xs text-mute">
                      {tr(lang, "未找到匹配厂商，可点击右上角「自定义模型 API」接入", "No matching provider found. Use Custom API above.")}
                    </p>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {connected.length ? (
        <section aria-label={tr(lang, "可用模型", "Available models")} className="space-y-3 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[11px] font-semibold tracking-wider text-mute">{tr(lang, "选择默认模型", "Default model")}</h3>
          </div>
          <div className="space-y-2.5">
            {groups.map(({ p, entry, items }) => {
              const hasError = !!entry?.res && !entry.res.ok
              const isGroupOpen = !!openModelGroups[p.id] || hasError
              const isCurrentProvider = p.id === view.provider
              const activeItem = isCurrentProvider ? items.find((m) => m.id === view.model) : undefined
              const activeLabel = isCurrentProvider && view.model
                ? (activeItem && !activeItem.manual ? activeItem.name : (view.modelName || view.model))
                : null
              const qModel = (modelQueries[p.id] ?? "").trim().toLowerCase()
              const filteredItems = qModel
                ? items.filter((m) => m.name.toLowerCase().includes(qModel) || m.id.toLowerCase().includes(qModel))
                : items
              return (
                <div key={p.id} className="overflow-hidden rounded-xl border border-line bg-card">
                  <button
                    type="button"
                    aria-expanded={isGroupOpen}
                    aria-label={`${isGroupOpen ? tr(lang, "收起", "Collapse") : tr(lang, "展开", "Expand")} ${p.name}`}
                    onClick={() => setOpenModelGroups((prev) => ({ ...prev, [p.id]: !isGroupOpen }))}
                    className="flex w-full items-center justify-between gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/50"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ChevronRight size={14} aria-hidden className={`shrink-0 text-mute transition-transform ${isGroupOpen ? "rotate-90" : ""}`} />
                      <ProviderBadge id={p.id} name={p.name} size="sm" />
                      <span className="min-w-0 truncate text-sm font-medium text-ink">{p.name}</span>
                      {items.length > 0 ? (
                        <span className="num shrink-0 text-xs text-mute">{tr(lang, `${items.length} 个模型`, `${items.length} models`)}</span>
                      ) : null}
                    </span>
                    {activeLabel ? (
                      <span className="inline-flex max-w-48 items-center gap-1 truncate rounded-full bg-accent-soft px-2.5 py-0.5 text-xs font-medium text-accent">
                        <Check size={12} className="shrink-0" aria-hidden />
                        <span className="truncate">{activeLabel}</span>
                      </span>
                    ) : entry?.loading && !items.length ? (
                      <span className="shrink-0 text-xs text-mute">{tr(lang, "读取中…", "Loading…")}</span>
                    ) : null}
                  </button>
                  {isGroupOpen ? (
                    <div className="border-t border-line/80">
                      {items.length >= 6 ? (
                        <div className="border-b border-line/70 px-3 py-2">
                          <div className="relative">
                            <Search size={13} aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-mute" />
                            <input
                              type="search"
                              aria-label={`搜索 ${p.name} 模型`}
                              placeholder={tr(lang, "搜索模型…", "Search models…")}
                              value={modelQueries[p.id] ?? ""}
                              onChange={(e) => setModelQueries((prev) => ({ ...prev, [p.id]: e.target.value }))}
                              className="w-full rounded-lg border border-line bg-bg py-1 pr-2.5 pl-8 text-xs text-ink outline-none focus:border-accent placeholder:text-mute"
                            />
                          </div>
                        </div>
                      ) : null}
                      {entry?.loading && !items.length ? (
                        <p className="px-3.5 py-3 text-xs text-mute">{tr(lang, "正在读取模型列表…", "Loading models…")}</p>
                      ) : null}
                      {hasError ? (
                        <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs text-danger">
                          <span className="min-w-0 break-words [overflow-wrap:anywhere]">{entry.res?.error ?? "模型列表读取失败"}</span>
                          <button type="button" onClick={() => fetchProvider(p.id)} className="shrink-0 rounded border border-line px-2 py-0.5 text-ink hover:bg-hover">重试</button>
                        </div>
                      ) : null}
                      {filteredItems.length > 0 ? (
                        <div className="max-h-72 divide-y divide-line overflow-y-auto">
                          {filteredItems.map((m) => {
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
                      ) : items.length > 0 ? (
                        <p className="px-3.5 py-3 text-xs text-mute">{tr(lang, "无匹配模型", "No matching models")}</p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-card px-3.5 py-2.5">
            <label htmlFor="fast-model-select" className="text-[13.5px] font-medium text-ink">
              {tr(lang, "辅助模型", "Fast model")}
            </label>
            <select
              id="fast-model-select"
              aria-label={tr(lang, "辅助模型", "Fast model")}
              disabled={busy}
              value={fastModelValue}
              onChange={(e) => void applyFastModel(e.target.value)}
              className="max-w-full rounded-lg border border-line bg-bg px-2.5 py-1 text-xs text-ink outline-none focus:border-accent disabled:opacity-50"
            >
              <option value="auto">{tr(lang, "自动（推荐）", "Auto (recommended)")}</option>
              <option value="">{tr(lang, "跟随主模型", "Follow main model")}</option>
              {fastModelOptions.map((m) => (
                <option key={m.id} value={m.id}>{m.name !== m.id ? `${m.name} (${m.id})` : m.id}</option>
              ))}
            </select>
          </div>

          <div className="border-t border-line pt-3">
            <button
              type="button"
              aria-expanded={manualOpen}
              onClick={() => setManualOpen((v) => !v)}
              className="flex cursor-pointer items-center gap-1 text-xs text-soft hover:text-ink"
            >
              <ChevronRight size={13} aria-hidden className={`transition-transform ${manualOpen ? "rotate-90" : ""}`} />
              <span>{tr(lang, "手动填写模型 ID", "Enter model ID manually")}</span>
            </button>
            {manualOpen ? (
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
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  )
}
