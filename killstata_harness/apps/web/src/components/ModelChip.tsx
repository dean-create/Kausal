import { Check, ChevronRight, ChevronUp, Pencil } from "lucide-react"
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { DEFAULT_CONTEXT_WINDOW_PRESET, type ModelProtocol, type ReasoningEffort } from "../../../../packages/contract/src"
import { api, isDemoReadOnly, type ProviderView, type SettingsView, type TestResult } from "../api"
import { saveModelPref, setPrefs, tr, useLang, usePrefs } from "../prefs"
import { fail, openSettings, refreshHealth, switchThreadModel, useStore } from "../store"
import { inferProviderFromModel, ProviderLogo } from "./ProviderLogos"
import {
  contextOptionsForModel,
  effectiveContextWindow,
  effortLabel,
  effortOptionsForModel,
  formatContextWindow,
  pickModelDeclaration,
  resolveDefaultContextForModel,
} from "../lib/model-utils"

type ChipMenuModel = NonNullable<TestResult["models"]>[number]
type SubmenuKind = "effort" | "context" | null

const MODEL_CATALOG_TTL_MS = 60_000
const modelCatalogCache = new Map<string, { at: number; res: TestResult }>()
export function clearModelCatalogCache() {
  modelCatalogCache.clear()
}
async function fetchCachedModels(providerId: string): Promise<TestResult> {
  const cached = modelCatalogCache.get(providerId)
  if (cached && Date.now() - cached.at < MODEL_CATALOG_TTL_MS) return cached.res
  const res = await api.models(providerId)
  if (res.ok) modelCatalogCache.set(providerId, { at: Date.now(), res })
  return res
}

const L1_WIDTH = 228
const L2_WIDTH = 224
const L3_WIDTH = 160
const CASCADE_GAP = 8
const CASCADE_TOTAL_WIDTH = L1_WIDTH + CASCADE_GAP + L2_WIDTH + CASCADE_GAP + L3_WIDTH
const CASCADE_MIN_VIEWPORT = 680

function formatUsedTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0"
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`
  return String(Math.round(n))
}

/** 计算并格式化上下文圆环的占比、用量与悬浮深色胶囊提示文案（保证 524288 -> 512K 与档位按钮一致）。 */
export function formatContextUsageSummary(used: number, limit: number, lang: "zh" | "en" = "zh") {
  const safeUsed = Number.isFinite(used) && used > 0 ? used : 0
  const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 0
  const ratio = safeLimit > 0 ? Math.min(1, Math.max(0, safeUsed / safeLimit)) : 0
  const pct = Math.round(ratio * 100)
  const pctText = `${(ratio * 100).toFixed(1)}%`
  const usedLabel = formatUsedTokens(safeUsed)
  const limitLabel = formatContextWindow(safeLimit) ?? formatUsedTokens(safeLimit)
  const tooltipText = lang === "en"
    ? `${pctText} · ${usedLabel} / ${limitLabel} context used`
    : `${pctText} · ${usedLabel} / ${limitLabel} 上下文已使用`
  return { ratio, pct, pctText, usedLabel, limitLabel, tooltipText }
}

/** 输入框右下角圆环：显示当前上下文窗口占用比例，悬浮/聚焦展示深色胶囊提示条，点击可按当前模型动态适配切换窗口上限。 */
export function ContextWindowRing() {
  const lang = useLang()
  const tipId = useId()
  const configured = useStore((s) => s.health?.modelConfigured)
  const healthWindow = useStore((s) => s.health?.contextWindow)
  const threadId = useStore((s) => s.threadId)
  const snapshot = useStore((s) => (s.threadId ? s.usage.byThread[s.threadId] : undefined))
  const [open, setOpen] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [saving, setSaving] = useState(false)
  const [view, setView] = useState<SettingsView>()
  const [error, setError] = useState("")
  const [dialogPos, setDialogPos] = useState<{ right: number; bottom: number }>({ right: 12, bottom: 64 })
  const wrap = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const reqGen = useRef(0)

  const measureDialog = useCallback(() => {
    if (typeof window === "undefined") return
    const rect = trigger.current?.getBoundingClientRect()
    if (!rect) return
    const vw = (typeof document !== "undefined" && document.documentElement.clientWidth) || window.innerWidth
    const bottom = Math.max(12, Math.round(window.innerHeight - rect.top + 8))
    const dialogW = Math.min(256, vw - 24)
    const idealRight = Math.max(12, Math.round(vw - rect.right))
    const maxRight = Math.max(12, vw - dialogW - 12)
    setDialogPos({ right: Math.min(idealRight, maxRight), bottom })
  }, [])

  useLayoutEffect(() => {
    if (open) measureDialog()
  }, [open, measureDialog])

  const tipVisible = (hovered || focused) && !open

  useEffect(() => {
    if (!tipVisible) return
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setHovered(false); setFocused(false) }
    }
    window.addEventListener("keydown", onEsc)
    return () => window.removeEventListener("keydown", onEsc)
  }, [tipVisible])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    const gen = ++reqGen.current
    setView(undefined)
    setError("")
    void api.settings()
      .then((v) => { if (!cancelled && gen === reqGen.current) setView(v) })
      .catch((e) => { if (!cancelled && gen === reqGen.current) setError((e as Error).message) })
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); trigger.current?.focus() } }
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node
      if (!wrap.current?.contains(t) && !dialogRef.current?.contains(t)) setOpen(false)
    }
    window.addEventListener("keydown", onKey, true)
    window.addEventListener("pointerdown", onPointer)
    window.addEventListener("resize", measureDialog)
    window.addEventListener("scroll", measureDialog, true)
    return () => {
      cancelled = true
      window.removeEventListener("keydown", onKey, true)
      window.removeEventListener("pointerdown", onPointer)
      window.removeEventListener("resize", measureDialog)
      window.removeEventListener("scroll", measureDialog, true)
    }
  }, [open, measureDialog])

  const used = snapshot?.codexContext?.last.total ?? 0
  if (!configured || !threadId || used <= 0) return null
  const limit = healthWindow ?? snapshot?.codexContext?.modelContextWindow ?? DEFAULT_CONTEXT_WINDOW_PRESET
  const { ratio, pct, pctText, usedLabel, limitLabel, tooltipText } = formatContextUsageSummary(used, limit, lang)
  const r = 6.5
  const circ = 2 * Math.PI * r
  const offset = circ * (1 - ratio)
  const tone = pct >= 90 ? "text-danger" : pct >= 75 ? "text-warn" : "text-accent"
  const declaredWindow = view?.modelInfo?.contextWindow ?? null
  const activeLimit = view?.contextWindowLimit ?? null
  const options = contextOptionsForModel(declaredWindow)
  const gridCols = options.length <= 1 ? "grid-cols-1" : options.length === 2 ? "grid-cols-2" : options.length === 4 ? "grid-cols-4" : "grid-cols-3"

  const setPreset = async (value: number) => {
    if (!view || saving) return
    const gen = ++reqGen.current
    setSaving(true); setError("")
    try {
      const next = await api.saveSettings({ contextWindowLimit: value })
      if (gen === reqGen.current) setView(next)
      saveModelPref(`${next.provider}:${next.model}`, { contextWindowLimit: value })
      await refreshHealth()
    } catch (e) {
      if (gen === reqGen.current) setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const dialogNode = open ? (
    <div
      ref={dialogRef}
      role="dialog"
      aria-label={tr(lang, "上下文窗口用量", "Context window usage")}
      style={{ right: dialogPos.right, bottom: dialogPos.bottom }}
      className="rise fixed z-30 w-[min(16rem,calc(100vw-1.5rem))] rounded-xl border border-line bg-card p-3 shadow-pop"
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-ink">{tr(lang, "上下文窗口", "Context window")}</span>
        <span className={`num font-semibold ${tone}`}>{pctText}</span>
      </div>
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-sunk">
        <div className={`h-full rounded-full transition-all ${pct >= 90 ? "bg-danger" : pct >= 75 ? "bg-warn" : "bg-accent"}`} style={{ width: `${Math.max(used > 0 ? 4 : 0, pct)}%` }} />
      </div>
      <p className="num mt-1.5 flex items-center justify-between text-[11.5px] text-mute">
        <span>{tr(lang, "当前占用", "Used")}</span>
        <span className="text-soft">{usedLabel} / {limitLabel}</span>
      </p>
      <div className="mt-2.5 border-t border-line pt-2.5">
        <p className="mb-1.5 text-[11px] text-mute">{tr(lang, "窗口上限", "Window limit")}</p>
        <div className={`grid ${gridCols} gap-1.5`} role="group" aria-label={tr(lang, "圆环上下文窗口", "Context ring window presets")}>
          {options.map((opt) => {
            const selected = (activeLimit ?? limit) === opt.value
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={selected}
                disabled={saving || !view}
                onClick={() => void setPreset(opt.value)}
                className={`num rounded-lg border py-1 text-[11.5px] font-medium transition-colors disabled:opacity-40 ${selected ? "border-accent bg-accent-soft text-accent" : "border-line bg-sunk text-soft hover:text-ink"}`}
              >
                {opt.label}
              </button>
            )
          })}
        </div>
      </div>
      {error ? <p role="alert" className="mt-2 text-[11px] text-danger">{error}</p> : null}
    </div>
  ) : null

  return (
    <div ref={wrap} className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-describedby={tipVisible ? tipId : undefined}
        aria-label={tr(lang, `上下文窗口：${tooltipText}`, `Context window: ${tooltipText}`)}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onClick={() => setOpen((v) => !v)}
        className={`grid size-8 place-items-center rounded-full transition-colors hover:bg-hover ${open || hovered ? "bg-hover" : ""}`}
      >
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden className="-rotate-90">
          <circle cx="9" cy="9" r={r} fill="none" stroke="currentColor" strokeWidth="2.1" className="text-line-strong" />
          <circle
            cx="9"
            cy="9"
            r={r}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeDasharray={circ}
            strokeDashoffset={offset}
            className={tone}
          />
        </svg>
      </button>

      {tipVisible ? (
        <div
          id={tipId}
          role="tooltip"
          className="rise pointer-events-none absolute bottom-full left-1/2 z-30 mb-2 max-w-[calc(100vw-1.5rem)] -translate-x-1/2 whitespace-nowrap rounded-xl bg-tip px-3 py-1.5 text-[12px] font-medium text-tip-ink shadow-pop ring-1 ring-white/10"
        >
          <span className="num">{tooltipText}</span>
          <span aria-hidden className="absolute top-full left-1/2 -mt-1 size-2 -translate-x-1/2 rotate-45 bg-tip" />
        </div>
      ) : null}

      {dialogNode ? (typeof document !== "undefined" ? createPortal(dialogNode, document.body) : dialogNode) : null}
    </div>
  )
}

/** 输入框右下角模型选择：桌面端采用三级独立级联浮层（模型列表 → 模型详情卡 → 思考强度/上下文窗口垂直选项），按模型动态适配并独立记忆。 */
export function ModelChip() {
  const lang = useLang()
  const modelPrefs = usePrefs((p) => p.modelPrefs)
  const model = useStore((s) => s?.health?.model)
  const modelName = useStore((s) => s?.health?.modelName)
  const healthProvider = useStore((s) => s?.health?.provider)
  const configured = useStore((s) => s?.health?.modelConfigured)
  const threadId = useStore((s) => s?.threadId)
  const waiting = useStore((s) => !!s?.threadId && (s?.pending ?? []).some((p) => p.threadId === s.threadId))
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [view, setView] = useState<SettingsView>()
  const [catalogs, setCatalogs] = useState<Record<string, TestResult>>({})
  const [hovered, setHovered] = useState<{ providerId: string; modelId: string } | null>(null)
  const [submenu, setSubmenu] = useState<SubmenuKind>(null)
  const [wide, setWide] = useState(() => (typeof window !== "undefined" ? window.innerWidth >= CASCADE_MIN_VIEWPORT : true))
  const [anchor, setAnchor] = useState<{ left: number; bottom: number; maxHeight: number }>({ left: 12, bottom: 64, maxHeight: 480 })
  const wrap = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const level2Ref = useRef<HTMLDivElement>(null)
  const reqGen = useRef(0)

  const label = modelName || model

  const measureAnchor = useCallback(() => {
    if (typeof window === "undefined") return
    const vw = (typeof document !== "undefined" && document.documentElement.clientWidth) || window.innerWidth
    const isWide = vw >= CASCADE_MIN_VIEWPORT
    setWide(isWide)
    const rect = trigger.current?.getBoundingClientRect()
    if (!rect) return
    const bottom = Math.max(12, Math.round(window.innerHeight - rect.top + 8))
    const maxHeight = Math.max(160, Math.round(rect.top - 20))
    if (isWide) {
      const actualWidth = menuRef.current?.offsetWidth ?? 0
      const menuWidth = Math.max(CASCADE_TOTAL_WIDTH, actualWidth)
      const idealLeft = Math.round(rect.right - L1_WIDTH)
      const maxLeft = Math.max(12, vw - menuWidth - 12)
      const left = Math.max(12, Math.min(idealLeft, maxLeft))
      setAnchor({ left, bottom, maxHeight })
    } else {
      setAnchor({ left: 12, bottom, maxHeight })
    }
  }, [])

  useLayoutEffect(() => {
    if (open) measureAnchor()
  }, [open, measureAnchor])

  useEffect(() => {
    if (!open) {
      reqGen.current++
      return
    }
    let cancelled = false
    const gen = ++reqGen.current
    setView(undefined); setCatalogs({}); setLoading(true); setError(""); setHovered(null); setSubmenu(null)
    void api.settings().then((v) => {
      if (cancelled || gen !== reqGen.current) return
      setView(v)
      const activeFirst = v.providers.filter((p) => p.configured).sort((a, b) => (a.id === v.provider ? -1 : b.id === v.provider ? 1 : 0))
      if (!activeFirst.length) { setLoading(false); return }
      return Promise.all(activeFirst.map(async (p) => {
        try {
          const r = await fetchCachedModels(p.id)
          if (!cancelled && gen === reqGen.current) setCatalogs((prev) => ({ ...prev, [p.id]: r }))
        } catch (e) {
          if (!cancelled && gen === reqGen.current) setCatalogs((prev) => ({ ...prev, [p.id]: { ok: false, error: (e as Error).message } }))
        }
      })).finally(() => { if (!cancelled && gen === reqGen.current) setLoading(false) })
    }).catch((e) => { if (!cancelled && gen === reqGen.current) { setError((e as Error).message); setLoading(false) } })

    let rafId = 0
    const onResize = () => {
      measureAnchor()
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => { rafId = 0; measureAnchor() })
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); trigger.current?.focus() } }
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node
      if (!wrap.current?.contains(t) && !menuRef.current?.contains(t)) setOpen(false)
    }
    window.addEventListener("keydown", onKey, true)
    window.addEventListener("pointerdown", onPointer)
    window.addEventListener("resize", onResize)
    window.addEventListener("scroll", measureAnchor, true)
    return () => {
      cancelled = true
      reqGen.current++
      if (rafId) cancelAnimationFrame(rafId)
      window.removeEventListener("keydown", onKey, true)
      window.removeEventListener("pointerdown", onPointer)
      window.removeEventListener("resize", onResize)
      window.removeEventListener("scroll", measureAnchor, true)
    }
  }, [open, measureAnchor])

  useEffect(() => {
    const onOpenPicker = () => {
      if (!configured) { setPrefs({ settingsTab: "model" }); openSettings(); return }
      measureAnchor()
      setOpen(true)
    }
    window.addEventListener("ks-open-model-picker", onOpenPicker)
    return () => window.removeEventListener("ks-open-model-picker", onOpenPicker)
  }, [configured, measureAnchor])

  if (!label) return null

  const toggle = () => {
    if (!configured) { setPrefs({ settingsTab: "model" }); openSettings(); return }
    setOpen((v) => !v)
  }

  const connected = view?.providers.filter((p) => p.configured).sort((a, b) => (a.id === view.provider ? -1 : b.id === view.provider ? 1 : 0)) ?? []

  const listForProvider = (p: ProviderView): ChipMenuModel[] => {
    const res = catalogs[p.id]
    const list: ChipMenuModel[] = res?.ok ? [...(res.models ?? [])] : []
    if (p.id === view?.provider && view.model && !loading && !list.some((m) => m.id === view.model)) {
      list.unshift({
        id: view.model,
        name: view.modelName || view.model,
        contextWindow: view.modelInfo?.contextWindow ?? null,
        images: view.modelInfo?.images ?? null,
        maxOutputTokens: view.modelInfo?.maxOutputTokens,
        supportedEfforts: view.modelInfo?.supportedEfforts,
        defaultEffort: view.modelInfo?.defaultEffort,
      })
    }
    return list
  }

  const activeProvider = view?.providers.find((p) => p.id === view.provider)
  const activeFallbackModel: ChipMenuModel | undefined = view
    ? (catalogs[view.provider]?.models?.find((m) => m.id === view.model) ?? {
        id: view.model,
        name: view.modelName || view.model,
        contextWindow: view.modelInfo?.contextWindow ?? null,
        images: view.modelInfo?.images ?? null,
        maxOutputTokens: view.modelInfo?.maxOutputTokens,
        supportedEfforts: view.modelInfo?.supportedEfforts,
        defaultEffort: view.modelInfo?.defaultEffort,
      })
    : undefined

  const hoveredProvider = hovered ? connected.find((p) => p.id === hovered.providerId) : undefined
  const hoveredModel = hovered && hoveredProvider ? listForProvider(hoveredProvider).find((m) => m.id === hovered.modelId) : undefined

  const previewProvider = hoveredProvider ?? activeProvider
  const previewModel = hoveredModel ?? activeFallbackModel
  const previewIsActive = !!(view && previewProvider && previewModel && previewProvider.id === view.provider && previewModel.id === view.model)

  const protocolFor = (p: ProviderView): ModelProtocol =>
    view && p.id === view.provider
      ? (view.protocol ?? p.defaultProtocol ?? "openai-completions")
      : (p.defaultProtocol ?? "openai-completions")

  const resolveEffortFor = (p: ProviderView, item: ChipMenuModel, isCurrent: boolean): ReasoningEffort | null => {
    const meta = effortOptionsForModel(p, item, lang, protocolFor(p))
    if (!meta.supported) return null
    const allowed = new Set(meta.choices.map((c) => c.value))
    if (isCurrent && view) {
      const cur = view.reasoningEffort ?? null
      return allowed.has(cur) ? cur : meta.defaultValue
    }
    const saved = modelPrefs[`${p.id}:${item.id}`]
    if (saved && saved.reasoningEffort !== undefined && allowed.has(saved.reasoningEffort)) {
      return saved.reasoningEffort
    }
    return meta.defaultValue
  }

  const resolveWindowFor = (p: ProviderView, item: ChipMenuModel, isCurrent: boolean): number => {
    if (isCurrent && view) {
      const eff = effectiveContextWindow(view.contextWindowLimit, item.contextWindow)
      if (eff !== null) return eff
    }
    const saved = modelPrefs[`${p.id}:${item.id}`]
    return resolveDefaultContextForModel(item.contextWindow, saved?.contextWindowLimit)
  }

  const rememberCurrentModel = (cur: SettingsView) => {
    const patch: { reasoningEffort?: ReasoningEffort | null; contextWindowLimit?: number } = {
      reasoningEffort: cur.reasoningEffort ?? null,
    }
    if (typeof cur.contextWindowLimit === "number") patch.contextWindowLimit = cur.contextWindowLimit
    saveModelPref(`${cur.provider}:${cur.model}`, patch)
  }

  const pick = async (p: ProviderView, item: ChipMenuModel) => {
    if (!view || saving) return
    const sameProvider = p.id === view.provider
    const sameModel = sameProvider && item.id === view.model
    if (sameModel) { setOpen(false); return }
    const gen = ++reqGen.current
    setSaving(true); setError("")
    const nextEffort = resolveEffortFor(p, item, false)
    const nextWindow = resolveWindowFor(p, item, false)
    try {
      rememberCurrentModel(view)
      if (waiting && threadId) {
        await switchThreadModel(threadId, {
          provider: p.id,
          model: item.id,
          modelName: item.name,
          region: sameProvider ? view.region : p.regions?.[0]?.id,
          baseURL: sameProvider ? view.baseURL : undefined,
          protocol: sameProvider ? view.protocol : p.defaultProtocol,
          reasoningEffort: nextEffort,
          modelInfo: pickModelDeclaration(item),
        })
        saveModelPref(`${p.id}:${item.id}`, { reasoningEffort: nextEffort })
      } else {
        await api.saveSettings({
          provider: p.id,
          model: item.id,
          modelName: item.name,
          region: sameProvider ? view.region : p.regions?.[0]?.id,
          baseURL: sameProvider ? view.baseURL : undefined,
          protocol: sameProvider ? view.protocol : p.defaultProtocol,
          reasoningEffort: nextEffort,
          contextWindowLimit: nextWindow,
          modelInfo: pickModelDeclaration(item),
        })
        await refreshHealth()
      }
      if (gen === reqGen.current) setOpen(false)
    } catch (e) {
      if (gen === reqGen.current) setError((e as Error).message)
    } finally {
      if (gen === reqGen.current) setSaving(false)
    }
  }

  const applyOption = async (
    p: ProviderView,
    item: ChipMenuModel,
    patch: { reasoningEffort?: ReasoningEffort | null; contextWindowLimit?: number },
  ) => {
    if (!view || saving) return
    const gen = ++reqGen.current
    setSaving(true); setError("")
    const sameProvider = p.id === view.provider
    const sameModel = sameProvider && item.id === view.model
    const key = `${p.id}:${item.id}`
    try {
      if (!sameModel) rememberCurrentModel(view)
      let next: SettingsView
      if (waiting && threadId && patch.contextWindowLimit === undefined) {
        const eff = patch.reasoningEffort !== undefined ? patch.reasoningEffort : resolveEffortFor(p, item, false)
        const sw = sameModel
          ? await switchThreadModel(threadId, { provider: p.id, model: item.id, reasoningEffort: eff })
          : await switchThreadModel(threadId, {
              provider: p.id,
              model: item.id,
              modelName: item.name,
              region: sameProvider ? view.region : p.regions?.[0]?.id,
              baseURL: sameProvider ? view.baseURL : undefined,
              protocol: sameProvider ? view.protocol : p.defaultProtocol,
              reasoningEffort: eff,
              modelInfo: pickModelDeclaration(item),
            })
        next = {
          ...view,
          provider: sw?.provider ?? p.id,
          model: sw?.model ?? item.id,
          modelName: item.name,
          region: sameProvider ? view.region : (p.regions?.[0]?.id ?? view.region),
          protocol: sameProvider ? view.protocol : p.defaultProtocol,
          reasoningEffort: sw?.reasoningEffort ?? eff,
          modelInfo: pickModelDeclaration(item),
        }
      } else {
        next = sameModel
          ? await api.saveSettings(patch)
          : await api.saveSettings({
              provider: p.id,
              model: item.id,
              modelName: item.name,
              region: sameProvider ? view.region : p.regions?.[0]?.id,
              baseURL: sameProvider ? view.baseURL : undefined,
              protocol: sameProvider ? view.protocol : p.defaultProtocol,
              reasoningEffort: patch.reasoningEffort !== undefined ? patch.reasoningEffort : resolveEffortFor(p, item, false),
              contextWindowLimit: patch.contextWindowLimit !== undefined ? patch.contextWindowLimit : resolveWindowFor(p, item, false),
              modelInfo: pickModelDeclaration(item),
            })
        await refreshHealth()
      }
      saveModelPref(key, patch)
      if (gen === reqGen.current) {
        setView(next)
        setHovered({ providerId: p.id, modelId: item.id })
      }
    } catch (e) {
      if (gen === reqGen.current) setError((e as Error).message)
    } finally {
      if (gen === reqGen.current) setSaving(false)
    }
  }

  const previewProto: ModelProtocol = previewProvider ? protocolFor(previewProvider) : "openai-completions"
  const previewDeclaredWindow = previewModel?.contextWindow ?? null
  const previewEffortMeta = previewProvider && previewModel ? effortOptionsForModel(previewProvider, previewModel, lang, previewProto) : { supported: false, choices: [], defaultValue: null }
  const previewContextOptions = contextOptionsForModel(previewDeclaredWindow)
  const previewEffortVal = previewProvider && previewModel ? resolveEffortFor(previewProvider, previewModel, previewIsActive) : null
  const previewWindowVal = previewProvider && previewModel ? resolveWindowFor(previewProvider, previewModel, previewIsActive) : DEFAULT_CONTEXT_WINDOW_PRESET
  const previewEffortText = !previewEffortMeta.supported
    ? tr(lang, "不支持", "None")
    : (previewEffortMeta.choices.find((c) => c.value === previewEffortVal)?.label
      ?? (previewEffortVal ? effortLabel(previewEffortVal, lang) : tr(lang, "默认", "Default")))
  const previewWindowText = formatContextWindow(previewWindowVal) ?? tr(lang, "默认", "Default")

  const renderLevel1 = (
    <div className={wide ? "flex w-[14.25rem] shrink-0 flex-col rounded-2xl border border-line bg-card p-1.5 shadow-pop" : "flex min-w-0 flex-col p-1.5"}>
      <div className="thin-scroll max-h-64 space-y-1 overflow-y-auto">
        {connected.map((p) => {
          const list = listForProvider(p)
          if (!list.length) return null
          return (
            <div key={p.id} role="group" aria-labelledby={`chip-group-${p.id}`}>
              {connected.length > 1 ? (
                <div id={`chip-group-${p.id}`} role="presentation" className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-mute">{p.name}</div>
              ) : (
                <span id={`chip-group-${p.id}`} className="sr-only">{p.name}</span>
              )}
              {list.map((m) => {
                const isCurrent = p.id === view?.provider && m.id === view.model
                const isPreviewed = previewProvider?.id === p.id && previewModel?.id === m.id
                return (
                  <button
                    key={`${p.id}:${m.id}`}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isCurrent}
                    disabled={saving}
                    onMouseEnter={() => {
                      if (!isPreviewed) { setHovered({ providerId: p.id, modelId: m.id }); setSubmenu(null) }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowRight") {
                        e.preventDefault()
                        setHovered({ providerId: p.id, modelId: m.id })
                        setSubmenu(null)
                        requestAnimationFrame(() => {
                          level2Ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus()
                        })
                      }
                    }}
                    onClick={() => void pick(p, m)}
                    className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] transition-colors disabled:opacity-50 ${isPreviewed ? "bg-hover text-ink" : "text-soft hover:bg-hover hover:text-ink"} ${isCurrent ? "font-medium text-ink" : ""}`}
                  >
                    <span className="min-w-0 flex-1 truncate">{m.name}</span>
                    {isCurrent ? <Check size={14} aria-hidden className="shrink-0 text-accent" /> : null}
                  </button>
                )
              })}
            </div>
          )
        })}
        {loading ? <p className="px-2.5 py-2 text-[11.5px] text-mute">{tr(lang, "正在读取模型列表…", "Loading models…")}</p> : null}
        {connected.some((p) => catalogs[p.id] && !catalogs[p.id]!.ok) ? (
          <div className="space-y-0.5 pt-1">
            {connected.map((p) => {
              const res = catalogs[p.id]
              if (!res || res.ok) return null
              return <p key={p.id} className="px-2.5 text-[11px] break-words [overflow-wrap:anywhere] text-danger">{p.name}：{res.error ?? "模型列表读取失败"}</p>
            })}
          </div>
        ) : null}
      </div>

      <div role="none" className="mt-1.5 border-t border-line pt-1.5">
        <button
          type="button"
          role="menuitem"
          onClick={() => { trigger.current?.focus(); setOpen(false); setPrefs({ settingsTab: "model" }); openSettings() }}
          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs text-soft hover:bg-hover hover:text-ink"
        >
          <Pencil size={13} aria-hidden className="shrink-0 text-mute" />
          <span>{tr(lang, "管理厂商与模型…", "Manage models…")}</span>
        </button>
      </div>
    </div>
  )

  const renderLevel3Choices = (kind: "effort" | "context") => {
    if (!previewProvider || !previewModel) return null
    if (kind === "effort") {
      if (!previewEffortMeta.supported) return null
      return (
        <div role="group" aria-label="快捷推理档位" className="space-y-0.5">
          {previewEffortMeta.choices.map((opt) => {
            const active = previewEffortVal === opt.value
            return (
              <button
                key={opt.value ?? "default"}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                disabled={saving}
                onClick={() => void applyOption(previewProvider, previewModel, { reasoningEffort: opt.value })}
                className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] transition-colors disabled:opacity-50 ${active ? "bg-hover font-medium text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}
              >
                <span>{opt.label}</span>
                {active ? <Check size={14} aria-hidden className="shrink-0 text-accent" /> : null}
              </button>
            )
          })}
        </div>
      )
    }
    return (
      <div role="group" aria-label="快捷上下文窗口" className="space-y-0.5">
        {previewContextOptions.map((opt) => {
          const active = previewWindowVal === opt.value
          return (
            <button
              key={opt.value}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              disabled={saving}
              onClick={() => void applyOption(previewProvider, previewModel, { contextWindowLimit: opt.value })}
              className={`num flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] transition-colors disabled:opacity-50 ${active ? "bg-hover font-medium text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}
            >
              <span>{opt.label}</span>
              {active ? <Check size={14} aria-hidden className="shrink-0 text-accent" /> : null}
            </button>
          )
        })}
      </div>
    )
  }

  const renderLevel2 = view && previewProvider && previewModel ? (
    <div
      ref={level2Ref}
      className={wide ? "flex w-[14rem] shrink-0 flex-col rounded-2xl border border-line bg-card p-3 shadow-pop" : "flex min-w-0 flex-col border-t border-line bg-sunk/35 p-3"}
      role="none"
    >
      <div className="pb-2">
        <p className="truncate text-[13.5px] font-semibold text-ink">{previewModel.name}</p>
      </div>

      <div className="space-y-1 border-t border-line/80 pt-2">
        <div>
          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            disabled={!previewEffortMeta.supported}
            aria-expanded={submenu === "effort"}
            onMouseEnter={() => { if (wide && previewEffortMeta.supported) setSubmenu("effort") }}
            onClick={() => { if (previewEffortMeta.supported) setSubmenu((cur) => (wide ? "effort" : cur === "effort" ? null : "effort")) }}
            className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-xs transition-colors disabled:cursor-default disabled:opacity-55 ${submenu === "effort" ? "bg-hover text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}
          >
            <span>{tr(lang, "思考强度", "Thinking")}</span>
            <span className="inline-flex items-center gap-1 font-medium text-ink">
              <span>{previewEffortText}</span>
              {previewEffortMeta.supported ? <ChevronRight size={13} aria-hidden className={`text-mute transition-transform ${!wide && submenu === "effort" ? "rotate-90" : ""}`} /> : null}
            </span>
          </button>
          {!wide && submenu === "effort" ? (
            <div className="mt-1 rounded-xl border border-line bg-card p-1">{renderLevel3Choices("effort")}</div>
          ) : null}
        </div>

        <div>
          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={submenu === "context"}
            onMouseEnter={() => { if (wide) setSubmenu("context") }}
            onClick={() => setSubmenu((cur) => (wide ? "context" : cur === "context" ? null : "context"))}
            className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-xs transition-colors ${submenu === "context" ? "bg-hover text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}
          >
            <span>{tr(lang, "上下文窗口", "Context window")}</span>
            <span className="num inline-flex items-center gap-1 font-medium text-ink">
              <span>{previewWindowText}</span>
              <ChevronRight size={13} aria-hidden className={`text-mute transition-transform ${!wide && submenu === "context" ? "rotate-90" : ""}`} />
            </span>
          </button>
          {!wide && submenu === "context" ? (
            <div className="mt-1 rounded-xl border border-line bg-card p-1">{renderLevel3Choices("context")}</div>
          ) : null}
        </div>
      </div>

      {error ? <p className="mt-2 break-words [overflow-wrap:anywhere] text-[11px] text-danger">{error}</p> : null}
    </div>
  ) : error ? (
    <div
      className={wide ? "flex w-[14rem] shrink-0 items-center rounded-2xl border border-line bg-card p-3 shadow-pop" : "flex min-w-0 items-center border-t border-line bg-sunk/35 p-3"}
      role="none"
    >
      <p className="break-words [overflow-wrap:anywhere] text-[11px] text-danger">{error}</p>
    </div>
  ) : null

  const renderLevel3 = wide && submenu && view && previewProvider && previewModel && (submenu === "context" || previewEffortMeta.supported) ? (
    <div className="rise w-[10rem] shrink-0 rounded-2xl border border-line bg-card p-1.5 shadow-pop" role="none">
      <p className="px-2.5 pt-1.5 pb-1 text-[11.5px] font-medium text-mute">
        {submenu === "effort" ? tr(lang, "思考强度", "Thinking") : tr(lang, "上下文窗口", "Context window")}
      </p>
      {renderLevel3Choices(submenu)}
    </div>
  ) : null

  const catalogAlertText = connected
    .map((p) => {
      const res = catalogs[p.id]
      return res && !res.ok ? `${p.name}：${res.error ?? "模型列表读取失败"}` : ""
    })
    .filter(Boolean)
    .join("；")
  const liveAlert = error || catalogAlertText

  const menuNode = open ? (
    wide ? (
      <div
        ref={menuRef}
        role="menu"
        aria-label="切换模型"
        style={{ left: anchor.left, bottom: anchor.bottom }}
        className="rise fixed z-30 flex items-end gap-2"
      >
        {renderLevel1}
        {renderLevel2}
        {renderLevel3}
      </div>
    ) : (
      <div
        ref={menuRef}
        role="menu"
        aria-label="切换模型"
        style={{ bottom: anchor.bottom, maxHeight: anchor.maxHeight }}
        className="rise thin-scroll fixed right-3 z-30 w-[min(20.5rem,calc(100vw-1.5rem))] overflow-y-auto rounded-2xl border border-line bg-card shadow-pop"
      >
        {renderLevel1}
        {renderLevel2}
      </div>
    )
  ) : null

  return (
    <div ref={wrap} className="flex min-w-0 max-w-[45%] shrink">
      <button
        ref={trigger}
        type="button"
        aria-haspopup={configured ? "menu" : "dialog"}
        aria-expanded={configured ? open : undefined}
        aria-label={`当前模型：${label}，点击${configured ? "切换或设置" : "去配置"}`}
        title={configured ? (modelName && model && modelName !== model ? `${modelName}（${model}），点击切换模型` : "点击切换模型") : "尚未配置，点击去配置"}
        onClick={toggle}
        className={`flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full border px-2.5 text-[13px] transition-colors ${open ? "border-line-strong bg-hover text-ink" : "border-line/80 bg-sunk/70 text-soft hover:border-line-strong hover:bg-hover hover:text-ink"}`}
      >
        <ProviderLogo id={view?.provider ?? healthProvider ?? inferProviderFromModel(model)} size={14} />
        <span className="num min-w-0 truncate font-medium">{label}</span>
        <ChevronUp size={13} aria-hidden className={`shrink-0 text-mute transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open && liveAlert ? <div role="alert" className="sr-only">{liveAlert}</div> : null}

      {menuNode ? (typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode) : null}
    </div>
  )
}

/** 提问与主规格等待确认期间的精简切模与思考强度控件（严格走 PUT /api/workspaces/:id/threads/:tid/model）。 */
export function ThreadModelSwitcher({ threadId }: { threadId: string }) {
  const lang = useLang()
  const modelPrefs = usePrefs((p) => p.modelPrefs)
  const workspaceId = useStore((s) => s?.workspaceId)
  const readOnlyDemo = useStore((s) => !!s?.readOnlyDemo)
  const health = useStore((s) => s?.health)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [view, setView] = useState<SettingsView>()
  const [catalogs, setCatalogs] = useState<Record<string, TestResult>>({})
  const [anchor, setAnchor] = useState<{ left: number; bottom: number; maxHeight: number }>({ left: 12, bottom: 64, maxHeight: 340 })
  const wrap = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const reqGen = useRef(0)
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  const label = health?.modelName || health?.model
  const configured = !!health?.modelConfigured

  const measureAnchor = useCallback(() => {
    if (typeof window === "undefined") return
    const vw = (typeof document !== "undefined" && document.documentElement.clientWidth) || window.innerWidth
    const rect = trigger.current?.getBoundingClientRect()
    if (!rect) return
    const menuW = Math.min(288, vw - 24)
    const bottom = Math.max(12, Math.round(window.innerHeight - rect.top + 8))
    const maxHeight = Math.max(180, Math.min(360, Math.round(rect.top - 20)))
    const left = Math.max(12, Math.min(Math.round(rect.left), Math.max(12, vw - menuW - 12)))
    setAnchor({ left, bottom, maxHeight })
  }, [])

  useLayoutEffect(() => {
    if (open) measureAnchor()
  }, [open, measureAnchor])

  useEffect(() => {
    if (!open) {
      reqGen.current++
      return
    }
    let cancelled = false
    const gen = ++reqGen.current
    setView(undefined); setCatalogs({}); setLoading(true); setError("")
    void api.settings().then((v) => {
      if (cancelled || gen !== reqGen.current) return
      setView(v)
      const activeFirst = v.providers.filter((p) => p.configured).sort((a, b) => (a.id === v.provider ? -1 : b.id === v.provider ? 1 : 0))
      if (!activeFirst.length) { setLoading(false); return }
      return Promise.all(activeFirst.map(async (p) => {
        try {
          const r = await fetchCachedModels(p.id)
          if (!cancelled && gen === reqGen.current) setCatalogs((prev) => ({ ...prev, [p.id]: r }))
        } catch (e) {
          if (!cancelled && gen === reqGen.current) setCatalogs((prev) => ({ ...prev, [p.id]: { ok: false, error: (e as Error).message } }))
        }
      })).finally(() => { if (!cancelled && gen === reqGen.current) setLoading(false) })
    }).catch((e) => { if (!cancelled && gen === reqGen.current) { setError((e as Error).message); setLoading(false) } })

    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); trigger.current?.focus() } }
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node
      if (!wrap.current?.contains(t) && !menuRef.current?.contains(t)) setOpen(false)
    }
    window.addEventListener("keydown", onKey, true)
    window.addEventListener("pointerdown", onPointer)
    window.addEventListener("resize", measureAnchor)
    window.addEventListener("scroll", measureAnchor, true)
    return () => {
      cancelled = true
      reqGen.current++
      window.removeEventListener("keydown", onKey, true)
      window.removeEventListener("pointerdown", onPointer)
      window.removeEventListener("resize", measureAnchor)
      window.removeEventListener("scroll", measureAnchor, true)
    }
  }, [open, measureAnchor])

  if (readOnlyDemo || isDemoReadOnly() || !workspaceId || !threadId || !configured || !label) return null

  const connected = view?.providers.filter((p) => p.configured).sort((a, b) => (a.id === view.provider ? -1 : b.id === view.provider ? 1 : 0)) ?? []
  const listForProvider = (p: ProviderView): ChipMenuModel[] => {
    const res = catalogs[p.id]
    const list: ChipMenuModel[] = res?.ok ? [...(res.models ?? [])] : []
    if (p.id === view?.provider && view.model && !loading && !list.some((m) => m.id === view.model)) {
      list.unshift({
        id: view.model,
        name: view.modelName || view.model,
        contextWindow: view.modelInfo?.contextWindow ?? null,
        images: view.modelInfo?.images ?? null,
        maxOutputTokens: view.modelInfo?.maxOutputTokens,
        supportedEfforts: view.modelInfo?.supportedEfforts,
        defaultEffort: view.modelInfo?.defaultEffort,
      })
    }
    return list
  }

  const activeProvider = view?.providers.find((p) => p.id === view.provider)
  const activeModel: ChipMenuModel | undefined = view
    ? (catalogs[view.provider]?.models?.find((m) => m.id === view.model) ?? {
        id: view.model,
        name: view.modelName || view.model,
        contextWindow: view.modelInfo?.contextWindow ?? null,
        images: view.modelInfo?.images ?? null,
        maxOutputTokens: view.modelInfo?.maxOutputTokens,
        supportedEfforts: view.modelInfo?.supportedEfforts,
        defaultEffort: view.modelInfo?.defaultEffort,
      })
    : undefined
  const activeProto: ModelProtocol = view?.protocol ?? activeProvider?.defaultProtocol ?? "openai-completions"
  const activeEffortMeta = activeProvider && activeModel
    ? effortOptionsForModel(activeProvider, activeModel, lang, activeProto)
    : { supported: false, choices: [], defaultValue: null }
  const activeEffortVal = view?.reasoningEffort ?? health?.reasoningEffort ?? activeEffortMeta.defaultValue

  const switchToModel = async (p: ProviderView, item: ChipMenuModel) => {
    if (!view || saving) return
    const gen = ++reqGen.current
    setSaving(true); setError("")
    const sameProvider = p.id === view.provider
    const meta = effortOptionsForModel(p, item, lang, sameProvider ? activeProto : (p.defaultProtocol ?? "openai-completions"))
    const saved = modelPrefs[`${p.id}:${item.id}`]
    const nextEffort = !meta.supported
      ? null
      : saved && saved.reasoningEffort !== undefined && meta.choices.some((c) => c.value === saved.reasoningEffort)
        ? saved.reasoningEffort
        : meta.defaultValue
    try {
      const sw = await switchThreadModel(threadId, {
        provider: p.id,
        model: item.id,
        modelName: item.name,
        region: sameProvider ? view.region : p.regions?.[0]?.id,
        baseURL: sameProvider ? view.baseURL : undefined,
        protocol: sameProvider ? view.protocol : p.defaultProtocol,
        reasoningEffort: nextEffort,
        modelInfo: pickModelDeclaration(item),
      })
      saveModelPref(`${p.id}:${item.id}`, { reasoningEffort: nextEffort })
      if (aliveRef.current && gen === reqGen.current) {
        setView({
          ...view,
          provider: sw?.provider ?? p.id,
          model: sw?.model ?? item.id,
          modelName: item.name,
          region: sameProvider ? view.region : (p.regions?.[0]?.id ?? view.region),
          protocol: sameProvider ? view.protocol : p.defaultProtocol,
          reasoningEffort: sw?.reasoningEffort ?? nextEffort,
          modelInfo: pickModelDeclaration(item),
        })
      }
    } catch (e) {
      if (!aliveRef.current) fail(e)
      else if (gen === reqGen.current) setError((e as Error).message)
    } finally {
      if (aliveRef.current && gen === reqGen.current) setSaving(false)
    }
  }

  const switchEffort = async (effort: ReasoningEffort | null) => {
    if (!view || saving) return
    const gen = ++reqGen.current
    setSaving(true); setError("")
    try {
      const sw = await switchThreadModel(threadId, { provider: view.provider, model: view.model, reasoningEffort: effort })
      saveModelPref(`${view.provider}:${view.model}`, { reasoningEffort: effort })
      if (aliveRef.current && gen === reqGen.current) {
        setView({
          ...view,
          provider: sw?.provider ?? view.provider,
          model: sw?.model ?? view.model,
          reasoningEffort: sw?.reasoningEffort ?? effort,
        })
      }
    } catch (e) {
      if (!aliveRef.current) fail(e)
      else if (gen === reqGen.current) setError((e as Error).message)
    } finally {
      if (aliveRef.current && gen === reqGen.current) setSaving(false)
    }
  }

  const menuNode = open ? (
    <div
      ref={menuRef}
      style={{ left: anchor.left, bottom: anchor.bottom, maxHeight: anchor.maxHeight }}
      className="rise thin-scroll fixed z-30 w-[min(18rem,calc(100vw-1.5rem))] overflow-y-auto rounded-2xl border border-line bg-card p-2 shadow-pop"
    >
      <div role="menu" aria-label="等待期切换模型与思考强度">
        <div role="none" className="space-y-1">
          {connected.map((p) => {
            const list = listForProvider(p)
            if (!list.length) return null
            return (
              <div key={p.id} role="group" aria-label={p.name}>
                {connected.length > 1 ? <p role="presentation" className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-mute">{p.name}</p> : null}
                {list.map((m) => {
                  const active = p.id === view?.provider && m.id === view.model
                  return (
                    <button
                      key={`${p.id}:${m.id}`}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      disabled={saving}
                      onClick={() => void switchToModel(p, m)}
                      className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs transition-colors disabled:opacity-50 ${active ? "bg-accent-soft/60 font-medium text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}
                    >
                      <span className="min-w-0 flex-1 truncate">{m.name}</span>
                      {active ? <Check size={13} aria-hidden className="shrink-0 text-accent" /> : null}
                    </button>
                  )
                })}
              </div>
            )
          })}
          {loading ? <p role="presentation" className="px-2 py-1.5 text-[11.5px] text-mute">{tr(lang, "正在读取模型列表…", "Loading models…")}</p> : null}
        </div>

        {activeEffortMeta.supported ? (
          <div role="group" aria-label={tr(lang, "思考强度", "Thinking")} className="mt-2 border-t border-line pt-2">
            <p role="presentation" className="mb-1.5 px-1 text-[11px] font-medium text-mute">{tr(lang, "思考强度", "Thinking")}</p>
            <div role="none" className="flex flex-wrap gap-1">
              {activeEffortMeta.choices.map((opt) => {
                const active = activeEffortVal === opt.value
                return (
                  <button
                    key={opt.value ?? "default"}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    disabled={saving}
                    onClick={() => void switchEffort(opt.value)}
                    className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 ${active ? "border-accent bg-accent-soft text-accent" : "border-line bg-sunk text-soft hover:text-ink"}`}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}
      </div>

      {error ? <p role="alert" className="mt-2 break-words [overflow-wrap:anywhere] px-1 text-[11px] text-danger">{error}</p> : null}
    </div>
  ) : null

  return (
    <div ref={wrap} className="relative flex min-w-0 shrink">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`等待期切换模型：${label}`}
        title={tr(lang, "等待期切换模型与思考强度", "Switch model or thinking effort")}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 max-w-[14rem] min-w-0 items-center gap-1.5 rounded-lg border border-line/80 bg-sunk/80 px-2 text-xs text-soft transition-colors hover:border-line-strong hover:bg-hover hover:text-ink"
      >
        <ProviderLogo id={view?.provider ?? health?.provider ?? inferProviderFromModel(health?.model)} size={13} />
        <span className="num min-w-0 truncate font-medium">{label}</span>
        {health?.reasoningEffort ? <span className="hidden shrink-0 rounded bg-card px-1 py-px text-[10px] text-mute sm:inline">{effortLabel(health.reasoningEffort, lang)}</span> : null}
        <ChevronUp size={12} aria-hidden className={`shrink-0 text-mute transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {menuNode ? (typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode) : null}
    </div>
  )
}
