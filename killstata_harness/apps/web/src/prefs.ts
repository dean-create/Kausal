// 界面偏好（只存在这台浏览器里，不进 Gateway）：语言、外观、会话字号、工作步骤展示、快捷键、繁忙时发送行为、设置页上次停留页、各模型对话参数记忆。
import { useSyncExternalStore } from "react"
import type { ReasoningEffort, ReportPreset } from "../../../packages/contract/src"

export type Theme = "light" | "dark" | "system"
export type Language = "zh" | "en"
export type Steps = "compact" | "standard" | "detailed"
export type BusySend = "queue" | "steer"
export type SettingsTab = "general" | "model" | "environment" | "conventions" | "typography" | "skills" | "mcp" | "projects" | "runtime"
export type JournalUncertainty = "se" | "t" | "ci"
export type JournalPrefs = {
  preset: ReportPreset
  uncertainty: JournalUncertainty
  precision: number
  stars: boolean
}
export type ShortcutAction = "toggleSidebar" | "searchThreads" | "toggleCanvas" | "newResearch" | "openSettings"
export type Shortcuts = Record<ShortcutAction, string>
export type ModelPref = { reasoningEffort?: ReasoningEffort | null; contextWindowLimit?: number }

export type Prefs = {
  theme: Theme
  language: Language
  fontSize: number
  steps: Steps
  busySend: BusySend
  shortcuts: Shortcuts
  settingsTab: SettingsTab
  modelPrefs: Record<string, ModelPref>
  journal: JournalPrefs
  desktopNotify: boolean
  closeToTray: boolean
  quickEntryEnabled: boolean
}

export const FONT_MIN = 12, FONT_MAX = 20
export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = ["toggleSidebar", "searchThreads", "toggleCanvas", "newResearch", "openSettings"]
export const DEFAULT_SHORTCUTS: Shortcuts = {
  toggleSidebar: "Mod+B",
  searchThreads: "Mod+K",
  toggleCanvas: "Mod+J",
  newResearch: "Mod+Shift+K",
  openSettings: "Mod+,",
}
export const DEFAULT_JOURNAL: JournalPrefs = {
  preset: "default",
  uncertainty: "se",
  precision: 3,
  stars: true,
}
export const DEFAULTS: Prefs = {
  theme: "system",
  language: "zh",
  fontSize: 15,
  steps: "standard",
  busySend: "queue",
  shortcuts: { ...DEFAULT_SHORTCUTS },
  settingsTab: "model",
  modelPrefs: {},
  journal: { ...DEFAULT_JOURNAL },
  desktopNotify: false,
  closeToTray: true,
  quickEntryEnabled: true,
}
const KEY = "ks.prefs"

const CODE_TO_KEY: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "-",
  Equal: "=",
  Backslash: "\\",
  Backquote: "`",
}
const VALID_KEY = /^(?:[A-Z0-9]|[,./;'[\]\-=\\`])$/
export const RESERVED_SHORTCUTS = new Set([
  "Mod+A",
  "Mod+C",
  "Mod+V",
  "Mod+X",
  "Mod+Z",
  "Mod+Shift+Z",
  "Mod+W",
  "Mod+Q",
  "Mod+R",
  "Mod+T",
  "Mod+N",
])

/** 规范化组合键为 `[Mod+][Alt+][Shift+]<Key>`；必须含 Mod 或 Alt，且避开系统/文本编辑保留快捷键。 */
export function normalizeShortcut(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 40) return null
  const parts = trimmed.split("+").map((p) => p.trim()).filter(Boolean)
  if (parts.length < 2 || parts.length > 4) return null
  let mod = false, alt = false, shift = false
  for (let i = 0; i < parts.length - 1; i++) {
    const low = parts[i]!.toLowerCase()
    if (low === "mod" || low === "meta" || low === "cmd" || low === "command" || low === "ctrl" || low === "control") {
      if (mod) return null; mod = true
    } else if (low === "alt" || low === "option") {
      if (alt) return null; alt = true
    } else if (low === "shift") {
      if (shift) return null; shift = true
    } else {
      return null
    }
  }
  if (!mod && !alt) return null
  const rawKey = parts.at(-1)!
  const key = /^[a-z]$/.test(rawKey) ? rawKey.toUpperCase() : rawKey
  if (!VALID_KEY.test(key)) return null
  const chord = [...(mod ? ["Mod"] : []), ...(alt ? ["Alt"] : []), ...(shift ? ["Shift"] : []), key].join("+")
  if (RESERVED_SHORTCUTS.has(chord)) return null
  return chord
}

/** 将真实 KeyboardEvent 转为规范化组合键；优先用 physical code 避开 macOS Option 变体与 Dead 键（如 Option+S/E/U/I/N/`）。 */
export function eventToShortcut(e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): string | null {
  if (!e.metaKey && !e.ctrlKey && !e.altKey) return null
  if (["Meta", "Control", "Alt", "Shift", "Process"].includes(e.key)) return null
  let key = ""
  if (typeof e.code === "string" && /^Key[A-Z]$/.test(e.code)) key = e.code.slice(3)
  else if (typeof e.code === "string" && /^Digit[0-9]$/.test(e.code)) key = e.code.slice(5)
  else if (typeof e.code === "string" && Object.hasOwn(CODE_TO_KEY, e.code)) key = CODE_TO_KEY[e.code]!
  else if (typeof e.key === "string" && e.key.length === 1) key = /^[a-z]$/.test(e.key) ? e.key.toUpperCase() : e.key
  if (!VALID_KEY.test(key)) return null
  return [...((e.metaKey || e.ctrlKey) ? ["Mod"] : []), ...(e.altKey ? ["Alt"] : []), ...(e.shiftKey ? ["Shift"] : []), key].join("+")
}

export function matchShortcut(e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, chord: string): boolean {
  const actual = eventToShortcut(e)
  return actual !== null && actual === chord
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
}

export function formatShortcutParts(chord: string, mac = isMacPlatform()): string[] {
  return chord.split("+").map((p) => {
    if (p === "Mod") return mac ? "⌘" : "Ctrl"
    if (p === "Alt") return mac ? "⌥" : "Alt"
    if (p === "Shift") return mac ? "⇧" : "Shift"
    return p
  })
}

function parseShortcuts(raw: unknown): Shortcuts {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const result: Partial<Shortcuts> = {}
  const used = new Set<string>()
  for (const action of SHORTCUT_ACTIONS) {
    if (!Object.hasOwn(src, action)) continue
    const norm = normalizeShortcut(src[action])
    if (norm && !used.has(norm)) {
      result[action] = norm
      used.add(norm)
    }
  }
  for (const action of SHORTCUT_ACTIONS) {
    if (result[action]) continue
    const def = DEFAULT_SHORTCUTS[action]
    if (!used.has(def)) {
      result[action] = def
      used.add(def)
    }
  }
  // 极端情况：用户把 B 绑成了 A 的默认键且把 A 写坏了，则冲突双方均回退默认，保证每个动作都有唯一合法键位。
  if (SHORTCUT_ACTIONS.some((a) => !result[a])) return { ...DEFAULT_SHORTCUTS }
  return result as Shortcuts
}

const VALID_EFFORTS = new Set<ReasoningEffort>(["off", "minimal", "low", "medium", "high", "max"])
const RESERVED_PREF_KEYS = new Set(["__proto__", "constructor", "prototype"])
const MAX_MODEL_PREFS = 64

function parseModelPrefs(raw: unknown): Record<string, ModelPref> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const entries: [string, ModelPref][] = []
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || k.length > 200 || RESERVED_PREF_KEYS.has(k) || !v || typeof v !== "object" || Array.isArray(v)) continue
    const rec = v as Record<string, unknown>
    const clean: ModelPref = {}
    if (rec.reasoningEffort === null) clean.reasoningEffort = null
    else if (typeof rec.reasoningEffort === "string" && VALID_EFFORTS.has(rec.reasoningEffort as ReasoningEffort)) {
      clean.reasoningEffort = rec.reasoningEffort as ReasoningEffort
    }
    if (typeof rec.contextWindowLimit === "number" && Number.isSafeInteger(rec.contextWindowLimit) && rec.contextWindowLimit >= 1024 && rec.contextWindowLimit <= 10_000_000) {
      clean.contextWindowLimit = rec.contextWindowLimit
    }
    if (clean.reasoningEffort !== undefined || clean.contextWindowLimit !== undefined) {
      entries.push([k, clean])
    }
  }
  const out: Record<string, ModelPref> = {}
  for (const [k, clean] of entries.slice(-MAX_MODEL_PREFS)) out[k] = clean
  return out
}

const VALID_JOURNAL_PRESETS = new Set<ReportPreset>(["default", "ej_zh", "glsj_zh", "aer", "qje", "jpe"])
const VALID_SETTINGS_TABS = new Set<SettingsTab>(["general", "model", "environment", "conventions", "typography", "skills", "mcp", "projects", "runtime"])

function parseJournal(raw: unknown): JournalPrefs {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const preset = typeof o.preset === "string" && VALID_JOURNAL_PRESETS.has(o.preset as ReportPreset)
    ? (o.preset as ReportPreset)
    : DEFAULT_JOURNAL.preset
  const uncertainty: JournalUncertainty = o.uncertainty === "se" || o.uncertainty === "t" || o.uncertainty === "ci"
    ? o.uncertainty
    : DEFAULT_JOURNAL.uncertainty
  const rawPrec = typeof o.precision === "number" && Number.isFinite(o.precision) ? Math.round(o.precision) : DEFAULT_JOURNAL.precision
  const precision = Math.min(6, Math.max(2, rawPrec))
  const stars = typeof o.stars === "boolean" ? o.stars : DEFAULT_JOURNAL.stars
  return { preset, uncertainty, precision, stars }
}

/** 读出来的内容不可信（可能被手改、可能是旧版本）：逐项校验，不合法的用默认值（旧 `"providers"` 标签自动迁移到 `"model"`）。 */
export function parsePrefs(raw: unknown): Prefs {
  const o = raw && typeof raw === "object" ? raw as Record<string, unknown> : {}
  const size = typeof o.fontSize === "number" && Number.isFinite(o.fontSize) ? Math.round(o.fontSize) : DEFAULTS.fontSize
  const settingsTab: SettingsTab = o.settingsTab === "providers"
    ? "model"
    : typeof o.settingsTab === "string" && VALID_SETTINGS_TABS.has(o.settingsTab as SettingsTab)
      ? (o.settingsTab as SettingsTab)
      : DEFAULTS.settingsTab
  return {
    theme: o.theme === "light" || o.theme === "dark" || o.theme === "system" ? o.theme : DEFAULTS.theme,
    language: o.language === "zh" || o.language === "en" ? o.language : DEFAULTS.language,
    fontSize: Math.min(FONT_MAX, Math.max(FONT_MIN, size)),
    steps: o.steps === "compact" || o.steps === "standard" || o.steps === "detailed" ? o.steps : DEFAULTS.steps,
    busySend: o.busySend === "queue" || o.busySend === "steer" ? o.busySend : DEFAULTS.busySend,
    shortcuts: parseShortcuts(o.shortcuts),
    settingsTab,
    modelPrefs: parseModelPrefs(o.modelPrefs),
    journal: parseJournal(o.journal),
    desktopNotify: typeof o.desktopNotify === "boolean" ? o.desktopNotify : DEFAULTS.desktopNotify,
    closeToTray: typeof o.closeToTray === "boolean" ? o.closeToTray : DEFAULTS.closeToTray,
    quickEntryEnabled: typeof o.quickEntryEnabled === "boolean" ? o.quickEntryEnabled : DEFAULTS.quickEntryEnabled,
  }
}

function load(): Prefs {
  try { return parsePrefs(JSON.parse(localStorage.getItem(KEY) ?? "null")) } catch { return DEFAULTS }
}
let prefs = load()
const listeners = new Set<() => void>()

/** 把偏好落到页面上：外观写在 <html data-theme>（跟随系统就不写），语言写在 <html lang>，字号写成 CSS 变量。 */
export function applyPrefs(p: Prefs = prefs) {
  if (typeof document === "undefined") return
  const root = document.documentElement
  if (p.theme === "system") root.removeAttribute("data-theme"); else root.setAttribute("data-theme", p.theme)
  if (p.journal.preset === "default") root.removeAttribute("data-journal-preset"); else root.setAttribute("data-journal-preset", p.journal.preset)
  root.lang = p.language === "en" ? "en" : "zh-CN"
  root.style.setProperty("--ks-content-size", `${p.fontSize}px`)
}
export function setPrefs(patch: Partial<Prefs>) {
  prefs = parsePrefs({
    ...prefs,
    ...patch,
    shortcuts: patch.shortcuts ? { ...prefs.shortcuts, ...patch.shortcuts } : prefs.shortcuts,
    modelPrefs: patch.modelPrefs ?? prefs.modelPrefs,
    journal: patch.journal ? { ...prefs.journal, ...patch.journal } : prefs.journal,
  })
  try { localStorage.setItem(KEY, JSON.stringify(prefs)) } catch { /* 无痕模式下只在本次有效 */ }
  applyPrefs(); listeners.forEach((l) => l())
}
/** 记住单个模型在对话窗口中选择的思考强度与上下文窗口（LRU 上限 64 项）。 */
export function saveModelPref(modelKey: string, patch: Partial<ModelPref>) {
  if (!modelKey || modelKey.length > 200 || RESERVED_PREF_KEYS.has(modelKey)) return
  const entries = Object.entries(prefs.modelPrefs).filter(([k]) => k !== modelKey)
  const merged: ModelPref = { ...(prefs.modelPrefs[modelKey] ?? {}), ...patch }
  entries.push([modelKey, merged])
  const trimmed = entries.slice(-MAX_MODEL_PREFS)
  setPrefs({ modelPrefs: Object.fromEntries(trimmed) })
}
export const getPrefs = () => prefs
export function usePrefs<T>(pick: (p: Prefs) => T): T {
  return useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => { listeners.delete(cb) } },
    () => pick(prefs),
    () => pick(prefs),
  )
}
export const useLang = () => usePrefs((p) => p.language)
export const tr = (lang: Language, zh: string, en: string) => (lang === "en" ? en : zh)
if (typeof document !== "undefined") applyPrefs()
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (e: StorageEvent) => {
    if (e.key !== KEY) return
    prefs = load()
    applyPrefs()
    listeners.forEach((l) => l())
  })
}
