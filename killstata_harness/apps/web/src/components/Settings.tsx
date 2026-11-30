import { Cpu, Settings, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { api, type SettingsView } from "../api"
import { useModalFocus } from "../focus"
import { getPrefs, setPrefs, tr, useLang, type SettingsTab } from "../prefs"
import { closeSettings, useStore } from "../store"
import { GeneralSettings } from "./GeneralSettings"
import { ModelsTab } from "./ModelsSettings"

export function SettingsDialog() {
  const open = useStore((s) => s.settingsOpen)
  return open ? <SettingsShell /> : null
}

const TABS: { id: SettingsTab; zh: string; en: string; Icon: typeof Settings }[] = [
  { id: "general", zh: "通用", en: "General", Icon: Settings },
  { id: "model", zh: "模型", en: "Models", Icon: Cpu },
]

/** 设置窗口：左侧两项导航（通用 / 模型），右侧单栏；厂商配置内联展开在模型页内。 */
function SettingsShell() {
  const box = useRef<HTMLDivElement>(null)
  useModalFocus(box, closeSettings)
  const lang = useLang()
  const unconfigured = useStore((s) => !!s.health && !s.health.modelConfigured)
  const [tab, setTab] = useState<SettingsTab>(() => (unconfigured ? "model" : getPrefs().settingsTab))
  const [view, setView] = useState<SettingsView>()
  const [loadError, setLoadError] = useState("")
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>()

  useEffect(() => {
    ;(box.current?.querySelector<HTMLElement>('button[aria-current="page"]') ?? box.current?.querySelector<HTMLElement>('button:not([tabindex="-1"])'))?.focus()
    let cancelled = false
    void api.settings().then((v) => { if (!cancelled) setView(v) }).catch((e) => { if (!cancelled) setLoadError(String(e.message ?? e)) })
    return () => { cancelled = true }
  }, [])

  const choose = (id: SettingsTab) => { setTab(id); setNotice(undefined); setPrefs({ settingsTab: id }) }
  const updateView = (next: SettingsView, nextNotice?: { ok: boolean; text: string }) => {
    setView(next)
    if (nextNotice) setNotice(nextNotice)
  }
  const dialogLabel = tab === "general" ? tr(lang, "通用设置", "General settings") : tr(lang, "模型设置", "Model settings")

  return (
    <div className="fixed inset-0 z-40 grid place-items-center p-4" role="dialog" aria-modal="true" aria-label={dialogLabel}>
      <button aria-label={tr(lang, "关闭设置", "Close settings")} tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={closeSettings} />
      <div ref={box} className="rise relative flex h-[min(38.5rem,calc(100dvh-2rem))] max-h-full w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-line bg-paper shadow-xl">
        <div className="flex shrink-0 items-center justify-between border-b border-line px-6 py-3.5">
          <h2 className="text-lg font-semibold text-ink">{tr(lang, "设置", "Settings")}</h2>
          <button aria-label={tr(lang, "关闭", "Close")} onClick={closeSettings} className="rounded-md p-1 text-soft hover:bg-hover hover:text-ink"><X size={18} /></button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <nav aria-label={tr(lang, "设置分类", "Settings sections")} className="flex shrink-0 gap-1 overflow-x-auto px-3 py-2.5 max-sm:border-b max-sm:border-line sm:w-44 sm:flex-col sm:border-r sm:border-line sm:overflow-visible">
            {TABS.map(({ id, zh, en, Icon }) => (
              <button key={id} aria-current={tab === id ? "page" : undefined} onClick={() => choose(id)}
                className={`flex shrink-0 items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[14px] ${tab === id ? "bg-hover font-medium text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}>
                <Icon size={16} aria-hidden />{tr(lang, zh, en)}
              </button>
            ))}
          </nav>
          <div className="thin-scroll min-h-0 min-w-0 flex-1 overflow-y-auto pt-4">
            {tab === "general" ? (
              <GeneralSettings />
            ) : !view ? (
              <p className="px-6 py-4 text-sm text-mute">{loadError || tr(lang, "正在读取…", "Loading…")}</p>
            ) : (
              <ModelsTab view={view} notice={notice} onUpdate={updateView} />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
