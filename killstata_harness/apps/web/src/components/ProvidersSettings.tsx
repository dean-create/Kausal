import { CheckCircle2, ChevronDown, ChevronRight, CircleAlert, ExternalLink, Eye, EyeOff, Search, X } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { DEFAULT_CONTEXT_WINDOW_PRESET, type ContextWindowPreset, type ModelProtocol, type ProviderCategory, type ReasoningEffort } from "../../../../packages/contract/src"
import { api, type ProviderView, type SettingsView, type TestResult } from "../api"
import { refreshHealth } from "../store"
import {
  formatContextWindow,
  pickAllowedPreset,
  pickModelDeclaration,
  PROTOCOL_LABELS,
} from "../lib/model-utils"
import { isCuratedProvider, ProviderBadge } from "./ProviderLogos"

const field = "w-full rounded-lg border border-line bg-card px-3 py-2 text-sm text-ink outline-none focus:border-accent placeholder:text-mute"
const fieldLabel = "mb-1 block text-[13px] font-medium text-soft"
const btn = "shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50"
export const MAX_OUTPUT_TOKENS_LIMIT = 2_097_152

export function parseMaxOutputTokensInput(raw: string): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: null }
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: "最大输出长度必须是 1 到 2,097,152 之间的整数" }
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_OUTPUT_TOKENS_LIMIT) {
    return { ok: false, error: "最大输出长度必须是 1 到 2,097,152 之间的整数" }
  }
  return { ok: true, value }
}

export function resolveSafeProviderKeyURL(p: Pick<ProviderView, "apiKeyURL" | "regions">, regionId: string): string | undefined {
  const raw = p.regions.find((r) => r.id === regionId)?.apiKeyURL ?? p.apiKeyURL
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === "https:" ? parsed.href : undefined
  } catch {
    return undefined
  }
}

/** 厂商卡片内部极简内联配置：API 密钥与测连同行、默认模型下拉、低频协议/端点收在折叠区。 */
export function InlineProviderEditor({ providerId, view, autoFocus = false, onUpdate, onKeySaved, onCancel, onSaved }: {
  providerId: string
  view: SettingsView
  autoFocus?: boolean
  onUpdate: (next: SettingsView, notice?: { ok: boolean; text: string }) => void
  onKeySaved?: (providerId: string) => void
  onCancel?: () => void
  onSaved?: () => void
}) {
  const uid = useId()
  const p = view.providers.find((x) => x.id === providerId)
  const rootRef = useRef<HTMLDivElement>(null)
  const isCustom = p?.builtin === false
  const isCurrent = providerId === view.provider
  const availableProtocols: ModelProtocol[] = isCustom
    ? ["openai-completions", "anthropic-messages"]
    : (p?.protocols?.length ? p.protocols : ["openai-completions"])
  const defaultProto: ModelProtocol = p?.defaultProtocol ?? availableProtocols[0]!
  const initBase = !isCustom && isCurrent ? (view.baseURL ?? "") : ""
  const initProto: ModelProtocol = isCustom
    ? defaultProto
    : (isCurrent && view.protocol && availableProtocols.includes(view.protocol) ? view.protocol : defaultProto)

  const [cpName, setCpName] = useState(() => p?.name ?? "")
  const [cpBaseURL, setCpBaseURL] = useState(() => (isCustom ? (p?.regions[0]?.baseURL ?? "") : ""))
  const [cpDefaultModel, setCpDefaultModel] = useState(() =>
    isCustom && p?.defaultModel && p.defaultModel !== "default-model" ? p.defaultModel : "",
  )
  const [region, setRegion] = useState(() => (isCurrent ? view.region : p?.regions[0]?.id ?? ""))
  const [protocol, setProtocol] = useState<ModelProtocol>(initProto)
  const [baseURL, setBaseURL] = useState(initBase)
  const [maxOutputInput, setMaxOutputInput] = useState(() => (isCurrent && typeof view.maxOutputTokens === "number" ? String(view.maxOutputTokens) : ""))
  const initialMaxOutputRef = useRef(isCurrent && typeof view.maxOutputTokens === "number" ? String(view.maxOutputTokens) : "")
  const [advOpen, setAdvOpen] = useState(() => !isCustom && (!!initBase || initProto !== defaultProto))
  const [key, setKey] = useState("")
  const [revealed, setRevealed] = useState(false)
  const [test, setTest] = useState<TestResult & { binding?: string }>()
  const [pickedModelId, setPickedModelId] = useState<string>()
  const [busy, setBusy] = useState("")
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>()
  const effectiveBaseURL = isCustom ? cpBaseURL.trim() : baseURL
  const binding = JSON.stringify([providerId, region, protocol, effectiveBaseURL])
  const busyRef = useRef(busy), alive = useRef(true), bindingRef = useRef(binding)
  busyRef.current = busy
  bindingRef.current = binding

  useEffect(() => {
    alive.current = true
    if (autoFocus) {
      const inputs = rootRef.current?.querySelectorAll<HTMLInputElement>("input:not([type=search]):not(:disabled)")
      const visible = inputs ? [...inputs].find((el) => !el.closest("details:not([open])")) : undefined
      visible?.focus()
    }
    return () => { alive.current = false }
  }, [autoFocus])

  const prevConfiguredRef = useRef(!!p?.configured)
  const prevSourceRef = useRef(p?.source ?? null)
  useEffect(() => {
    const configuredNow = !!p?.configured
    const sourceNow = p?.source ?? null
    if (prevConfiguredRef.current && !configuredNow) {
      setTest(undefined)
      setPickedModelId(undefined)
      setKey("")
      setRevealed(false)
    } else if (prevSourceRef.current === "file" && sourceNow === "env") {
      setTest(undefined)
      setPickedModelId(undefined)
    }
    prevConfiguredRef.current = configuredNow
    prevSourceRef.current = sourceNow
  }, [p?.configured, p?.source])

  const prevModelRef = useRef({ provider: view.provider, model: view.model })
  useEffect(() => {
    if (prevModelRef.current.provider !== view.provider || prevModelRef.current.model !== view.model) {
      prevModelRef.current = { provider: view.provider, model: view.model }
      setPickedModelId(undefined)
    }
  }, [view.provider, view.model])

  if (!p) return null

  const requiresKey = p.requiresApiKey !== false
  const apiKeyURL = resolveSafeProviderKeyURL(p, region)
  const currentTest = test?.binding === binding ? test : undefined
  const anyConfigured = view.providers.some((x) => x.configured)
  const customRouteChanged = isCustom && (
    protocol !== defaultProto || cpBaseURL.trim() !== (p.regions[0]?.baseURL ?? "")
  )
  const customMetaChanged = isCustom && (
    cpName.trim() !== p.name
    || customRouteChanged
    || (cpDefaultModel.trim() || "default-model") !== (p.defaultModel || "default-model")
  )
  const routeChanged = (isCurrent && (region !== view.region || protocol !== initProto || baseURL !== (view.baseURL ?? ""))) || (isCurrent && customRouteChanged)

  const catalogModels = currentTest?.ok ? (currentTest.models ?? []) : []
  const fallbackDefaultModel = isCustom && cpDefaultModel.trim() ? cpDefaultModel.trim() : p.defaultModel
  const showModelSelect = currentTest?.ok === true && catalogModels.length > 0
  const keepManualOption = isCurrent && view.model && !catalogModels.some((m) => m.id === view.model)
  const selectedModelValue = pickedModelId
    ?? (isCurrent ? view.model : (catalogModels.find((m) => m.id === fallbackDefaultModel)?.id ?? catalogModels[0]?.id ?? fallbackDefaultModel))

  const activeProtoRegions = p.protocolBaseURLs?.[protocol]
  const activePlaceholderURL = activeProtoRegions?.[region]
    ?? (activeProtoRegions ? Object.values(activeProtoRegions)[0] : undefined)
    ?? p.regions.find((r) => r.id === region)?.baseURL

  const run = async (name: string, fn: () => Promise<void>) => {
    if (busyRef.current) return
    setBusy(name); setMsg(undefined)
    try { await fn() } catch (e) { if (alive.current) setMsg({ ok: false, text: (e as Error).message }) } finally { if (alive.current) setBusy("") }
  }

  const flushCustomMeta = async (latestView: SettingsView): Promise<SettingsView> => {
    if (!isCustom || !customMetaChanged) return latestView
    const updated = await api.updateProvider(p.id, {
      name: cpName.trim(),
      protocol,
      baseURL: cpBaseURL.trim(),
      ...(cpDefaultModel.trim() ? { defaultModel: cpDefaultModel.trim() } : {}),
    })
    await refreshHealth()
    onUpdate(updated)
    return updated
  }

  const flushKey = async (latestView: SettingsView): Promise<SettingsView> => {
    if (!key.trim()) return latestView
    const next = await api.saveKey(p.id, key)
    setKey(""); setRevealed(false)
    await refreshHealth()
    onUpdate(next)
    onKeySaved?.(p.id)
    return next
  }

  const resetTestState = () => {
    setTest(undefined)
    setPickedModelId(undefined)
  }

  const metaOnlySave = isCustom && !p.configured && !key.trim()

  const doTest = () => run("test", async () => {
    const requestBinding = bindingRef.current
    await flushKey(view)
    const r = await api.testConnection({ provider: p.id, region, protocol, baseURL: isCustom ? cpBaseURL.trim() : baseURL })
    if (!alive.current || bindingRef.current !== requestBinding) return
    setTest({ ...r, binding: requestBinding })
    if (r.ok && r.models?.length && !isCurrent) {
      const auto = r.models.find((m) => m.id === fallbackDefaultModel) ?? r.models[0]!
      setPickedModelId(auto.id)
    }
  })

  const saveAndUse = () => run("save", async () => {
    const parsedMax = parseMaxOutputTokensInput(maxOutputInput)
    if (!parsedMax.ok) throw new Error(parsedMax.error)
    const maxEdited = maxOutputInput.trim() !== initialMaxOutputRef.current.trim()
    const maxPatch = maxEdited
      ? { maxOutputTokens: parsedMax.value }
      : isCurrent
        ? (view.maxOutputTokens !== undefined ? { maxOutputTokens: view.maxOutputTokens } : {})
        : (parsedMax.value !== null ? { maxOutputTokens: parsedMax.value } : {})
    const afterMeta = await flushCustomMeta(view)
    if (metaOnlySave) {
      if (customMetaChanged) onUpdate(afterMeta, { ok: true, text: `已更新 ${cpName.trim() || p.name}` })
      if (alive.current) onSaved?.()
      return
    }
    await flushKey(afterMeta)
    const currentPreset: ContextWindowPreset = view.contextWindowLimit === 262144 || view.contextWindowLimit === 524288 || view.contextWindowLimit === 1048576
      ? view.contextWindowLimit
      : DEFAULT_CONTEXT_WINDOW_PRESET
    let payload: Record<string, unknown>
    if (isCurrent && pickedModelId === undefined) {
      const matched = currentTest?.ok ? currentTest.models?.find((m) => m.id === view.model) : undefined
      const baseDeclaredWindow = routeChanged ? matched?.contextWindow : (matched?.contextWindow ?? view.modelInfo?.contextWindow)
      const nextEffort: ReasoningEffort | null = routeChanged
        ? (matched?.supportedEfforts?.length ? (matched.defaultEffort ?? matched.supportedEfforts.at(-1) ?? null) : null)
        : (view.reasoningEffort ?? (matched?.supportedEfforts?.length ? (matched.defaultEffort ?? matched.supportedEfforts.at(-1) ?? null) : null))
      const nextLimit = pickAllowedPreset(currentPreset, baseDeclaredWindow) ?? null
      payload = {
        provider: p.id,
        model: view.model,
        modelName: routeChanged ? matched?.name : (matched?.name ?? view.modelName),
        region,
        protocol,
        baseURL: isCustom ? "" : baseURL,
        reasoningEffort: nextEffort,
        contextWindowLimit: nextLimit,
        ...maxPatch,
        modelInfo: matched ? pickModelDeclaration(matched) : (routeChanged ? { contextWindow: null, images: null } : (view.modelInfo ?? { contextWindow: null, images: null })),
      }
    } else {
      const picked = currentTest?.ok
        ? (catalogModels.find((m) => m.id === (pickedModelId ?? fallbackDefaultModel)) ?? catalogModels[0])
        : undefined
      const modelId = pickedModelId ?? picked?.id ?? fallbackDefaultModel
      const nextEffort: ReasoningEffort | null = picked?.supportedEfforts?.length
        ? (picked.defaultEffort ?? picked.supportedEfforts.at(-1) ?? null)
        : null
      const finalWindow = pickAllowedPreset(currentPreset, picked?.contextWindow) ?? null
      payload = {
        provider: p.id,
        model: modelId,
        modelName: picked?.name,
        region,
        protocol,
        baseURL: isCustom ? "" : baseURL,
        reasoningEffort: nextEffort,
        contextWindowLimit: finalWindow,
        ...maxPatch,
        modelInfo: picked ? pickModelDeclaration(picked) : { contextWindow: null, images: null },
      }
    }
    const next = await api.saveSettings(payload)
    initialMaxOutputRef.current = typeof next.maxOutputTokens === "number" ? String(next.maxOutputTokens) : ""
    await refreshHealth()
    onUpdate(next, { ok: true, text: "已保存，下一次对话生效" })
    if (alive.current) onSaved?.()
  })

  const saveKeyOnly = () => run("keyOnly", async () => {
    await flushCustomMeta(view)
    const next = await api.saveKey(p.id, key)
    setKey(""); setRevealed(false)
    await refreshHealth()
    onUpdate(next, { ok: true, text: `已保存 ${(isCustom ? cpName.trim() : p.name) || p.name} 密钥` })
    onKeySaved?.(p.id)
    if (alive.current) onSaved?.()
  })

  const removeKey = () => run("remove", async () => {
    const next = await api.deleteKey(p.id)
    resetTestState()
    await refreshHealth()
    const stillConfigured = next.providers.find((x) => x.id === p.id)?.configured
    const text = stillConfigured ? "已移除本地密钥，已回退使用默认密钥" : "密钥已移除"
    onUpdate(next, { ok: true, text: stillConfigured ? `已移除 ${p.name} 本地密钥，已回退使用默认密钥` : `已移除 ${p.name} 密钥` })
    if (alive.current) setMsg({ ok: true, text })
  })

  const customInvalid = isCustom && (!cpName.trim() || !cpBaseURL.trim())

  return (
    <div ref={rootRef} className="space-y-3 border-t border-line bg-sunk/40 p-4">
      {isCustom ? (
        <div className="space-y-3">
          <div>
            <label className={fieldLabel} htmlFor={`${uid}-cp-name`}>接入名称</label>
            <input id={`${uid}-cp-name`} className={field} placeholder="例如：校园私有代理 / NewAPI" value={cpName} onChange={(e) => setCpName(e.target.value)} />
          </div>
          <div>
            <span className={fieldLabel}>兼容协议</span>
            <div className="grid grid-cols-2 gap-2 max-[360px]:grid-cols-1" role="group" aria-label="兼容协议">
              {(["openai-completions", "anthropic-messages"] as const).map((proto) => (
                <button key={proto} type="button" aria-pressed={protocol === proto}
                  onClick={() => { setProtocol(proto); resetTestState() }}
                  className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${protocol === proto ? "border-accent bg-accent-soft text-accent" : "border-line bg-card text-soft hover:text-ink"}`}>
                  {PROTOCOL_LABELS[proto]}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className={fieldLabel} htmlFor={`${uid}-cp-url`}>端点地址</label>
            <input id={`${uid}-cp-url`} className={field}
              placeholder={protocol === "anthropic-messages" ? "https://api.example.com/anthropic" : "https://api.example.com/v1"}
              value={cpBaseURL} onChange={(e) => { setCpBaseURL(e.target.value); resetTestState() }} />
          </div>
        </div>
      ) : null}

      <div>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <label className="text-[13px] font-medium text-soft" htmlFor={`${uid}-key`}>{requiresKey ? "API 密钥" : "API 密钥（可选）"}</label>
          {apiKeyURL || (p.configured && p.source === "file") ? (
            <div className="flex items-center gap-3">
              {apiKeyURL ? (
                <a
                  href={apiKeyURL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-accent underline-offset-2 hover:underline"
                >
                  {requiresKey ? "获取密钥" : "下载 Ollama"}
                  <ExternalLink size={12} aria-hidden />
                </a>
              ) : null}
              {p.configured && p.source === "file" ? (
                <button type="button" disabled={busy !== ""} onClick={removeKey} className="text-xs text-mute underline underline-offset-2 hover:text-danger disabled:opacity-50">移除密钥</button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[11rem] flex-1">
            <input id={`${uid}-key`} type={key.length > 0 && revealed ? "text" : "password"} autoComplete="new-password"
              className={`${field} ${key.length > 0 ? "pr-9" : ""}`}
              value={key}
              onChange={(e) => { const v = e.target.value; setKey(v); if (!v) setRevealed(false) }}
              placeholder={!requiresKey ? "本地运行无需密钥（可留空）" : p.configured ? "已配置（输入新密钥可替换）" : "粘贴 API 密钥"} />
            {key.length > 0 ? (
              <button type="button" aria-label={revealed ? "隐藏密钥" : "显示密钥"} aria-pressed={revealed}
                onClick={() => setRevealed((v) => !v)}
                className="absolute inset-y-1 right-1 grid w-7 place-items-center rounded-md text-mute hover:text-ink">
                {revealed ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
              </button>
            ) : null}
          </div>
          <button type="button" className={`${btn} h-[38px] border border-line bg-card px-3.5 text-soft hover:bg-hover hover:text-ink`}
            disabled={(requiresKey && !p.configured && !key.trim()) || customInvalid || busy !== ""} onClick={doTest}>
            {busy === "test" ? "测试中…" : "测试连接"}
          </button>
        </div>
      </div>

      {currentTest ? (currentTest.ok
        ? <p className="flex items-center gap-1.5 text-xs text-ok"><CheckCircle2 size={13} className="shrink-0" />模型列表读取成功，读取到 {currentTest.models?.length ?? 0} 个模型</p>
        : <p role="alert" className="flex items-start gap-1.5 break-words [overflow-wrap:anywhere] text-xs text-danger"><CircleAlert size={13} className="mt-0.5 shrink-0" />{currentTest.error}</p>) : null}

      {showModelSelect ? (
        <div>
          <label className={fieldLabel} htmlFor={`${uid}-model`}>默认模型</label>
          <div className="relative">
            <select
              id={`${uid}-model`}
              aria-label="选择模型"
              value={selectedModelValue}
              onChange={(e) => {
                const v = e.target.value
                setPickedModelId(keepManualOption && v === view.model ? undefined : v)
              }}
              className={`${field} cursor-pointer appearance-none pr-8`}
            >
              {keepManualOption ? <option value={view.model}>{view.model}（保持当前）</option> : null}
              {catalogModels.map((m) => {
                const ctx = formatContextWindow(m.contextWindow)
                const label = m.name !== m.id ? `${m.name} (${m.id})` : m.name
                return <option key={m.id} value={m.id}>{ctx ? `${label} · ${ctx}` : label}</option>
              })}
            </select>
            <ChevronDown size={14} aria-hidden className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-mute" />
          </div>
        </div>
      ) : null}

      <details className="group" open={advOpen} onToggle={(e) => setAdvOpen(e.currentTarget.open)}>
        <summary className="flex cursor-pointer items-center gap-1 text-xs text-soft hover:text-ink [&::-webkit-details-marker]:hidden">
          <ChevronRight size={13} className="transition-transform group-open:rotate-90" />自定义设置
        </summary>
        <div className="mt-2 space-y-2.5 rounded-xl border border-line bg-card p-3">
          {!isCustom && availableProtocols.length > 1 ? (
            <div>
              <span className={fieldLabel}>接入协议</span>
              <div className="grid grid-cols-2 gap-2 max-[360px]:grid-cols-1" role="group" aria-label="接入协议">
                {availableProtocols.map((proto) => (
                  <button key={proto} type="button" aria-pressed={protocol === proto}
                    onClick={() => {
                      setProtocol(proto)
                      const protoRegions = p.protocolBaseURLs?.[proto]
                      if (protoRegions && !protoRegions[region]) {
                        const firstRegion = Object.keys(protoRegions)[0]
                        if (firstRegion && p.regions.some((r) => r.id === firstRegion)) setRegion(firstRegion)
                      }
                      setBaseURL("")
                      resetTestState()
                    }}
                    className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${protocol === proto ? "border-accent bg-accent-soft text-accent" : "border-line bg-sunk text-soft hover:text-ink"}`}>
                    {PROTOCOL_LABELS[proto]}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {!isCustom && p.regions.length > 1 ? (
            <div>
              <label className={fieldLabel} htmlFor={`${uid}-region`}>站点</label>
              <select id={`${uid}-region`} className={field} value={region} onChange={(e) => { setRegion(e.target.value); setBaseURL(""); resetTestState() }}>
                {p.regions.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
              </select>
            </div>
          ) : null}
          {!isCustom ? (
            <div>
              <label className={fieldLabel} htmlFor={`${uid}-burl`}>自定义地址（可选）</label>
              <input id={`${uid}-burl`} className={field} placeholder={activePlaceholderURL} value={baseURL}
                onChange={(e) => { setBaseURL(e.target.value); resetTestState() }} />
            </div>
          ) : (
            <div>
              <label className={fieldLabel} htmlFor={`${uid}-cp-model`}>默认模型 ID（可选）</label>
              <input id={`${uid}-cp-model`} className={field} placeholder="测试连接后也可从列表选择" value={cpDefaultModel} onChange={(e) => setCpDefaultModel(e.target.value)} />
            </div>
          )}
          <div>
            <label className={fieldLabel} htmlFor={`${uid}-max-output`}>最大输出长度（可选）</label>
            <input
              id={`${uid}-max-output`}
              type="text"
              inputMode="numeric"
              className={field}
              placeholder="默认由模型决定（1 – 2,097,152）"
              value={maxOutputInput}
              onChange={(e) => setMaxOutputInput(e.target.value)}
            />
          </div>
        </div>
      </details>

      {msg ? <p role={msg.ok ? "status" : "alert"} className={`break-words [overflow-wrap:anywhere] text-xs ${msg.ok ? "text-ok" : "text-danger"}`}>{msg.text}</p> : null}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {onCancel ? (
          <button type="button" className={`${btn} border border-line bg-card text-soft hover:text-ink`} disabled={busy !== ""} onClick={onCancel}>
            取消
          </button>
        ) : null}
        {!isCurrent && anyConfigured && key.trim() ? (
          <button type="button" className={`${btn} border border-line bg-card text-ink hover:bg-hover`} disabled={customInvalid || busy !== ""} onClick={saveKeyOnly}>
            {busy === "keyOnly" ? "保存中…" : "仅保存密钥"}
          </button>
        ) : null}
        <button type="button" className={`${btn} bg-accent text-accent-ink`}
          disabled={busy !== "" || customInvalid || (requiresKey && !p.configured && !key.trim() && !customMetaChanged)} onClick={saveAndUse}>
          {busy === "save" ? "保存中…" : metaOnlySave ? "保存接入" : "保存设置"}
        </button>
      </div>
    </div>
  )
}

/** 底部「+ 添加模型提供商」展开的内联面板：内置厂商检索 / 自定义模型 API 接入。 */
export function InlineAddProviderPanel({ view, onUpdate, onSelectBuiltin, onCreatedCustom, onCancel, customOnly = false }: {
  view: SettingsView
  onUpdate: (next: SettingsView, notice?: { ok: boolean; text: string }) => void
  onSelectBuiltin: (provider: ProviderView) => void
  onCreatedCustom: (providerId: string) => void
  onCancel: () => void
  customOnly?: boolean
}) {
  const availableBuiltin = view.providers.filter((p) => !p.configured && p.builtin !== false && isCuratedProvider(p.id))
  const uid = useId()
  const [mode, setMode] = useState<"builtin" | "custom">(() => (customOnly || availableBuiltin.length === 0 ? "custom" : "builtin"))
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState<"all" | ProviderCategory>("all")

  const [name, setName] = useState("")
  const [protocol, setProtocol] = useState<ModelProtocol>("openai-completions")
  const [baseURL, setBaseURL] = useState("")
  const [defaultModel, setDefaultModel] = useState("")
  const [setAsDefault, setSetAsDefault] = useState(true)
  const [apiKey, setApiKey] = useState("")
  const [keyRev, setKeyRev] = useState(0)
  const [revealed, setRevealed] = useState(false)
  const [createdId, setCreatedId] = useState("")
  const [test, setTest] = useState<TestResult & { binding?: string }>()
  const [busy, setBusy] = useState<"" | "test" | "save">("")
  const [error, setError] = useState("")
  const activeCreatedId = createdId && view.providers.some((p) => p.id === createdId) ? createdId : ""
  const binding = JSON.stringify([protocol, baseURL.trim(), keyRev, activeCreatedId])
  const busyRef = useRef(busy), alive = useRef(true), bindingRef = useRef(binding)
  busyRef.current = busy
  bindingRef.current = binding

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const currentTest = test?.binding === binding ? test : undefined
  const catalogModels = currentTest?.ok ? (currentTest.models ?? []) : []
  const showModelSelect = currentTest?.ok === true && catalogModels.length > 0
  const selectedModelValue = catalogModels.some((m) => m.id === defaultModel.trim())
    ? defaultModel.trim()
    : (catalogModels[0]?.id ?? "")

  const q = query.trim().toLowerCase()
  const filteredAvailable = availableBuiltin.filter((p) => {
    const catOk = category === "all" || p.category === category
    if (!catOk) return false
    if (!q) return true
    return (
      p.name.toLowerCase().includes(q)
      || p.id.toLowerCase().includes(q)
      || (p.aliases?.some((a) => a.toLowerCase().includes(q)) ?? false)
    )
  })

  const doTestCustom = async () => {
    if (busyRef.current) return
    const requestBinding = bindingRef.current
    setBusy("test"); setError("")
    try {
      const r = apiKey.trim()
        ? await api.testConnection({ draft: true, protocol, baseURL: baseURL.trim(), apiKey: apiKey.trim() })
        : await api.testConnection({ provider: activeCreatedId, protocol, baseURL: baseURL.trim() })
      if (!alive.current || bindingRef.current !== requestBinding) return
      setTest({ ...r, binding: requestBinding })
      if (r.ok && r.models?.length) {
        const models = r.models
        setDefaultModel((cur) => {
          const t = cur.trim()
          return t && models.some((m) => m.id === t) ? t : models[0]!.id
        })
      }
    } catch (e) {
      if (alive.current && bindingRef.current === requestBinding) {
        setTest({ ok: false, error: (e as Error).message, binding: requestBinding })
      }
    } finally {
      if (alive.current) setBusy("")
    }
  }

  const submitCustom = async () => {
    if (busyRef.current) return
    setBusy("save"); setError("")
    try {
      const effectiveDefaultModel = showModelSelect ? selectedModelValue : defaultModel.trim()
      const payload = {
        name: name.trim(),
        protocol,
        baseURL: baseURL.trim(),
        ...(effectiveDefaultModel ? { defaultModel: effectiveDefaultModel } : {}),
      }
      let targetId = activeCreatedId
      let latestView: SettingsView
      if (!targetId) {
        const created = await api.createProvider(payload)
        targetId = created.customProvider?.id ?? ""
        latestView = created
        if (targetId && alive.current) setCreatedId(targetId)
        onUpdate(created)
        await refreshHealth()
      } else {
        latestView = await api.updateProvider(targetId, payload)
        onUpdate(latestView)
        await refreshHealth()
      }
      if (apiKey.trim() && targetId) {
        latestView = await api.saveKey(targetId, apiKey)
        setApiKey(""); setKeyRev((n) => n + 1); setRevealed(false); setTest(undefined)
        if (setAsDefault && effectiveDefaultModel && (latestView.provider !== targetId || latestView.model !== effectiveDefaultModel)) {
          try { latestView = await api.saveSettings({ provider: targetId, model: effectiveDefaultModel }) } catch {}
        }
        await refreshHealth()
      }
      onUpdate(latestView, { ok: true, text: `已添加 ${name.trim()}` })
      if (!alive.current) return
      if (targetId) onCreatedCustom(targetId)
      else onCancel()
    } catch (e) {
      if (alive.current) setError((e as Error).message)
    } finally {
      if (alive.current) setBusy("")
    }
  }

  return (
    <div className="space-y-3.5 rounded-xl border border-line bg-sunk/40 p-4" aria-label="添加模型提供商">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {customOnly ? (
          <span className="text-xs font-semibold text-ink">自定义模型 API</span>
        ) : (
          <div className="inline-flex rounded-lg border border-line bg-sunk p-0.5" role="group" aria-label="提供商类型">
            <button type="button" disabled={busy !== ""} aria-pressed={mode === "builtin"} onClick={() => setMode("builtin")}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${mode === "builtin" ? "bg-card text-ink shadow-xs" : "text-soft hover:text-ink"}`}>
              内置厂商
            </button>
            <button type="button" disabled={busy !== ""} aria-pressed={mode === "custom"} onClick={() => setMode("custom")}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${mode === "custom" ? "bg-card text-ink shadow-xs" : "text-soft hover:text-ink"}`}>
              自定义模型 API
            </button>
          </div>
        )}
        <button type="button" aria-label="收起添加提供商" disabled={busy !== ""} onClick={onCancel}
          className="rounded-md p-1 text-soft hover:bg-hover hover:text-ink disabled:opacity-50">
          <X size={15} aria-hidden />
        </button>
      </div>

      {mode === "builtin" ? (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="厂商分类">
              {([
                { id: "all", label: "全部" },
                { id: "official", label: "官方直连" },
                { id: "aggregator", label: "算力与聚合" },
              ] as const).map((item) => {
                const active = category === item.id
                return (
                  <button key={item.id} type="button" aria-pressed={active} onClick={() => setCategory(item.id)}
                    className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${active ? "border-accent bg-accent-soft text-accent" : "border-line bg-card text-soft hover:text-ink"}`}>
                    {item.label}
                  </button>
                )
              })}
            </div>
            <span className="text-[11px] text-mute">共 {availableBuiltin.length} 家待配置</span>
          </div>

          <div className="relative">
            <Search size={13} aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-mute" />
            <input type="search" aria-label="搜索厂商" placeholder="搜索厂商（如 豆包、百炼、千帆、魔搭）…"
              value={query} onChange={(e) => setQuery(e.target.value)}
              className="w-full rounded-lg border border-line bg-card py-1.5 pr-3 pl-8 text-xs text-ink outline-none focus:border-accent placeholder:text-mute" />
          </div>

          {filteredAvailable.length ? (
            <div className="thin-scroll max-h-56 divide-y divide-line overflow-y-auto rounded-xl border border-line bg-card">
              {filteredAvailable.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <ProviderBadge id={p.id} name={p.name} size="sm" />
                    <span className="min-w-0 truncate text-xs font-medium text-ink">{p.name}</span>
                  </div>
                  <button type="button" aria-label={`连接 ${p.name}`} onClick={() => onSelectBuiltin(p)}
                    className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-xs font-medium text-soft hover:border-line-strong hover:bg-hover hover:text-ink">
                    连接
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="rounded-xl border border-dashed border-line px-4 py-4 text-xs text-mute">未找到匹配厂商，可切换到「自定义模型 API」接入</p>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div>
            <label className={fieldLabel} htmlFor={`${uid}-cp-name`}>接入名称</label>
            <input id={`${uid}-cp-name`} className={field} placeholder="例如：校园私有代理 / NewAPI" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <span className={fieldLabel}>兼容协议</span>
            <div className="grid grid-cols-2 gap-2 max-[360px]:grid-cols-1" role="group" aria-label="兼容协议">
              {(["openai-completions", "anthropic-messages"] as const).map((proto) => (
                <button key={proto} type="button" aria-pressed={protocol === proto} onClick={() => { setProtocol(proto); setError("") }}
                  className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${protocol === proto ? "border-accent bg-accent-soft text-accent" : "border-line bg-card text-soft hover:text-ink"}`}>
                  {PROTOCOL_LABELS[proto]}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className={fieldLabel} htmlFor={`${uid}-cp-url`}>端点地址</label>
            <input id={`${uid}-cp-url`} className={field}
              placeholder={protocol === "anthropic-messages" ? "https://api.example.com/anthropic" : "https://api.example.com/v1"}
              value={baseURL} onChange={(e) => { setBaseURL(e.target.value); setError("") }} />
          </div>
          <div>
            <label className={fieldLabel} htmlFor={`${uid}-cp-key`}>API 密钥</label>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[11rem] flex-1">
                <input id={`${uid}-cp-key`} type={apiKey.length > 0 && revealed ? "text" : "password"} autoComplete="new-password"
                  className={`${field} ${apiKey.length > 0 ? "pr-9" : ""}`} value={apiKey}
                  onChange={(e) => { const v = e.target.value; setApiKey(v); setKeyRev((n) => n + 1); setError(""); if (!v) { setRevealed(false); setTest(undefined) } }}
                  placeholder="粘贴 API 密钥" />
                {apiKey.length > 0 ? (
                  <button type="button" aria-label={revealed ? "隐藏密钥" : "显示密钥"} aria-pressed={revealed}
                    onClick={() => setRevealed((v) => !v)}
                    className="absolute inset-y-1 right-1 grid w-7 place-items-center rounded-md text-mute hover:text-ink">
                    {revealed ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
                  </button>
                ) : null}
              </div>
              <button type="button" className={`${btn} h-[38px] border border-line bg-card px-3.5 text-soft hover:bg-hover hover:text-ink`}
                disabled={!baseURL.trim() || (!apiKey.trim() && !activeCreatedId) || busy !== ""} onClick={() => void doTestCustom()}>
                {busy === "test" ? "测试中…" : "测试连接"}
              </button>
            </div>
          </div>
          {currentTest ? (currentTest.ok
            ? <p className="flex items-center gap-1.5 text-xs text-ok"><CheckCircle2 size={13} className="shrink-0" />模型列表读取成功，读取到 {currentTest.models?.length ?? 0} 个模型</p>
            : <p role="alert" className="flex items-start gap-1.5 break-words [overflow-wrap:anywhere] text-xs text-danger"><CircleAlert size={13} className="mt-0.5 shrink-0" />{currentTest.error}</p>) : null}
          {showModelSelect ? (
            <div>
              <label className={fieldLabel} htmlFor={`${uid}-cp-picked`}>默认模型</label>
              <div className="relative">
                <select
                  id={`${uid}-cp-picked`}
                  aria-label="选择模型"
                  value={selectedModelValue}
                  onChange={(e) => setDefaultModel(e.target.value)}
                  className={`${field} cursor-pointer appearance-none pr-8`}
                >
                  {catalogModels.map((m) => {
                    const ctx = formatContextWindow(m.contextWindow)
                    const label = m.name !== m.id ? `${m.name} (${m.id})` : m.name
                    return <option key={m.id} value={m.id}>{ctx ? `${label} · ${ctx}` : label}</option>
                  })}
                </select>
                <ChevronDown size={14} aria-hidden className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-mute" />
              </div>
            </div>
          ) : (
            <div>
              <label className={fieldLabel} htmlFor={`${uid}-cp-model`}>默认模型 ID（可选）</label>
              <input id={`${uid}-cp-model`} className={field} placeholder="例如：gpt-4o / claude-sonnet-4-5" value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)} />
            </div>
          )}
          <label className="flex cursor-pointer items-center gap-2 text-xs text-soft select-none">
            <input type="checkbox" checked={setAsDefault} onChange={(e) => setSetAsDefault(e.target.checked)} className="size-3.5 accent-accent" />
            <span>保存后设为当前默认模型</span>
          </label>
          {error ? <p role="alert" className="break-words [overflow-wrap:anywhere] text-xs text-danger">{error}</p> : null}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button type="button" className={`${btn} border border-line bg-card text-soft hover:text-ink`} disabled={busy !== ""} onClick={onCancel}>取消</button>
            <button type="button" className={`${btn} bg-accent text-accent-ink`} disabled={busy !== "" || !name.trim() || !baseURL.trim()} onClick={() => void submitCustom()}>
              {busy === "save" ? "保存中…" : "保存接入"}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
