import { ArrowLeft, BookOpenText, Cpu, FolderKanban, Plug, Puzzle, ScrollText, Settings, SlidersHorizontal } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { api, type SettingsView } from "../api"
import { useModalFocus } from "../focus"
import { setPrefs, tr, useLang, usePrefs, type SettingsTab } from "../prefs"
import { closeSettings, useStore } from "../store"
import { ConventionsSettings } from "./ConventionsSettings"
import { GeneralSettings } from "./GeneralSettings"
import { McpSettings } from "./McpSettings"
import { ModelsTab } from "./ModelsSettings"
import { ProjectsDataSettings } from "./ProjectsDataSettings"
import { RuntimeMethodsSettings } from "./RuntimeMethodsSettings"
import { SkillsSettings } from "./SkillsSettings"
import { TypographySettings } from "./TypographySettings"

export function SettingsDialog() {
  const open = useStore((s) => s.settingsOpen)
  return open ? <SettingsShell /> : null
}

const TABS: {
  id: SettingsTab
  zh: string
  en: string
  dialogZh: string
  dialogEn: string
  Icon: typeof Settings
}[] = [
  { id: "general", zh: "通用", en: "General", dialogZh: "通用设置", dialogEn: "General settings", Icon: Settings },
  { id: "model", zh: "模型", en: "Models", dialogZh: "模型设置", dialogEn: "Model settings", Icon: Cpu },
  { id: "skills", zh: "技能", en: "Skills", dialogZh: "技能设置", dialogEn: "Skills settings", Icon: Puzzle },
  { id: "mcp", zh: "MCP", en: "MCP", dialogZh: "MCP 设置", dialogEn: "MCP settings", Icon: Plug },
  { id: "conventions", zh: "研究约定", en: "Conventions", dialogZh: "研究约定设置", dialogEn: "Research conventions settings", Icon: ScrollText },
  { id: "typography", zh: "期刊排版", en: "Typography", dialogZh: "期刊排版设置", dialogEn: "Journal typography settings", Icon: BookOpenText },
  { id: "projects", zh: "项目与数据", en: "Projects & data", dialogZh: "项目与数据设置", dialogEn: "Projects and data settings", Icon: FolderKanban },
  { id: "runtime", zh: "方法与环境", en: "Methods & runtime", dialogZh: "方法与环境设置", dialogEn: "Methods and environment settings", Icon: SlidersHorizontal },
]

/** 全视口 5 栏设置中心：左侧返回研究 + 分类导航，右侧居中限宽内容区。 */
export function SettingsShell() {
  const box = useRef<HTMLDivElement>(null)
  useModalFocus(box, closeSettings)
  const lang = useLang()
  const tab = usePrefs((p) => p.settingsTab)
  const [view, setView] = useState<SettingsView>()
  const [loadError, setLoadError] = useState("")
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>()

  useEffect(() => {
    ;(box.current?.querySelector<HTMLElement>('button[aria-current="page"]') ?? box.current?.querySelector<HTMLElement>('button:not([tabindex="-1"])'))?.focus()
    let cancelled = false
    void api.settings().then((v) => { if (!cancelled) setView(v) }).catch((e) => { if (!cancelled) setLoadError(String(e.message ?? e)) })
    return () => { cancelled = true }
  }, [])

  // 打开全视口设置中心时将背景同级区域标为 inert，避免键盘或读屏焦点落到遮罩背后。
  useEffect(() => {
    const dialog = box.current
    const parent = dialog?.parentElement
    if (!dialog || !parent) return
    const prev: Array<{ el: HTMLElement; inert: boolean }> = []
    for (const child of Array.from(parent.children)) {
      if (child === dialog || !(child instanceof HTMLElement)) continue
      prev.push({ el: child, inert: child.inert })
      child.inert = true
    }
    return () => {
      for (const item of prev) item.el.inert = item.inert
    }
  }, [])

  const choose = (id: SettingsTab) => { setNotice(undefined); setPrefs({ settingsTab: id }) }
  const updateView = (next: SettingsView, nextNotice?: { ok: boolean; text: string }) => {
    setView(next)
    if (nextNotice) setNotice(nextNotice)
  }

  const activeMeta = TABS.find((t) => t.id === tab) ?? TABS[1]!
  const activeDialogLabel = tr(lang, activeMeta.dialogZh, activeMeta.dialogEn)

  return (
    <div
      ref={box}
      className="fixed inset-0 z-50 flex flex-col bg-bg sm:flex-row"
      role="dialog"
      aria-modal="true"
      aria-label={activeDialogLabel}
    >
      <aside className="flex shrink-0 flex-col border-b border-line bg-sunk sm:w-56 sm:border-r sm:border-b-0">
        <div className="flex h-12 shrink-0 items-center px-3">
          <button
            type="button"
            onClick={closeSettings}
            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13.5px] font-medium text-soft transition-colors hover:bg-hover hover:text-ink"
          >
            <ArrowLeft size={15} aria-hidden />
            <span>{tr(lang, "返回研究", "Back to research")}</span>
          </button>
        </div>
        <nav
          aria-label={tr(lang, "设置分类", "Settings sections")}
          className="thin-scroll flex shrink-0 gap-1 overflow-x-auto px-3 pb-2.5 max-sm:[mask-image:linear-gradient(to_right,transparent,black_12px,black_calc(100%-24px),transparent)] max-sm:[scrollbar-width:none] max-sm:[&::-webkit-scrollbar]:hidden sm:flex-1 sm:flex-col sm:overflow-y-auto sm:py-2"
        >
          {TABS.map(({ id, zh, en, Icon }) => (
            <button
              key={id}
              type="button"
              aria-current={tab === id ? "page" : undefined}
              onClick={() => choose(id)}
              className={`flex shrink-0 items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13.5px] transition-colors ${tab === id ? "bg-hover font-medium text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}
            >
              <Icon size={16} aria-hidden className="shrink-0" />
              <span className="truncate">{tr(lang, zh, en)}</span>
            </button>
          ))}
        </nav>
      </aside>
      <div className="thin-scroll min-h-0 min-w-0 flex-1 overflow-y-auto bg-bg">
        <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8">
          {tab === "general" ? (
            <GeneralSettings />
          ) : tab === "model" ? (
            !view ? (
              <p className="px-2 py-4 text-sm text-mute">{loadError || tr(lang, "正在读取…", "Loading…")}</p>
            ) : (
              <ModelsTab view={view} notice={notice} onUpdate={updateView} />
            )
          ) : tab === "conventions" ? (
            <ConventionsSettings />
          ) : tab === "typography" ? (
            <TypographySettings />
          ) : tab === "skills" ? (
            <SkillsSettings />
          ) : tab === "mcp" ? (
            <McpSettings />
          ) : tab === "projects" ? (
            <ProjectsDataSettings />
          ) : (
            <RuntimeMethodsSettings />
          )}
        </div>
      </div>
    </div>
  )
}
