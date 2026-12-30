import { useEffect } from "react"
import { DesktopTitlebar } from "./components/DesktopTitlebar"
import { DEMO_ID, WEB_BASE_URL } from "./demo-format"
import { isLocalRuntime, KAUSAL_RELEASES_URL } from "./demo-showcase-data"
import {
  hasPendingOpenPaths,
  isTauriDesktop,
  onDesktopEvent,
  openExternalUrl,
} from "./lib/desktop-bridge"
import { getPrefs, setPrefs } from "./prefs"

export const WELCOME_KEY = "ks.onboarding.v1"
export const WELCOME_HANDOFF_PATHS_KEY = "ks.desktopWelcomePaths"
export const WELCOME_HANDOFF_ACTION_KEY = "ks.desktopWelcomeAction"
export type InitialScreenKind = "gallery" | "canvas" | "quick-entry" | "demo" | "welcome" | "app"

/**
 * 入口路由解析：桌面端与本机运行时打开即直达完整工作台（不拦截看演示）；
 * 公开静态站点（如 GitHub Pages 无本地后端）仍默认落到导览页，?demo=1 / ?ks-demo=1 保持公开演示入口。
 */
export function resolveInitialScreen(
  search: string,
  opts: { localRuntime: boolean; desktop: boolean; welcomed: boolean },
): InitialScreenKind {
  const query = new URLSearchParams(search)
  if (query.has("ks-gallery")) return "gallery"
  if (query.has("ks-canvas")) return "canvas"
  if (query.has("ks-quick-entry")) return "quick-entry"
  if (query.has("ks-demo") || query.has("demo")) return "demo"
  if (query.has("ks-welcome")) return "welcome"
  if (opts.desktop || opts.localRuntime || opts.welcomed || query.has("ks-start")) return "app"
  return "welcome"
}

const FREE_TRIAL_URL = "https://platform.agnes-ai.com/"
const DOCS_URL = "https://github.com/dean-create/Kausal#readme"
export function enterApp() {
  try { localStorage.setItem(WELCOME_KEY, "1") } catch { /* 浏览器不允许保存偏好时仍可进入。 */ }
  window.location.assign(`${WEB_BASE_URL}?ks-start=1`)
}
export function enterAppWithTrial() {
  try { localStorage.setItem(WELCOME_KEY, "1") } catch { /* 浏览器不允许保存偏好时仍可进入。 */ }
  window.location.assign(`${WEB_BASE_URL}?ks-start=1&ks-trial=1`)
}

export default function Welcome() {
  const localHost = isLocalRuntime()

  // 桌面端首次导览页无缝承接：若经由访达「打开方式」/拖到窗口/菜单栏动作启动，自动进入主工作台并交接。
  useEffect(() => {
    if (!isTauriDesktop() || !localHost) return
    let active = true
    void hasPendingOpenPaths().then((has) => {
      if (active && has) enterApp()
    })
    const unsub = onDesktopEvent((ev) => {
      if (ev.kind === "drop" || ev.kind === "open-paths") {
        if (!ev.entries.length) return
        try { sessionStorage.setItem(WELCOME_HANDOFF_PATHS_KEY, JSON.stringify(ev.entries)) } catch { /* ignore */ }
        enterApp()
        return
      }
      if (ev.kind === "menu-action") {
        if (ev.action === "open-docs") { void openExternalUrl(DOCS_URL); return }
        if (ev.action === "check-update") { window.dispatchEvent(new CustomEvent("ks-desktop-check-update")); return }
        if (ev.action === "toggle-theme") {
          const cur = getPrefs().theme
          const prefersDark = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)").matches : false
          setPrefs({ theme: cur === "dark" ? "light" : cur === "light" ? "dark" : prefersDark ? "light" : "dark" })
          return
        }
        if (
          ev.action === "new-research" ||
          ev.action === "new-window" ||
          ev.action === "open-folder" ||
          ev.action === "open-settings" ||
          ev.action === "open-environment"
        ) {
          try { sessionStorage.setItem(WELCOME_HANDOFF_ACTION_KEY, ev.action) } catch { /* ignore */ }
          enterApp()
        }
      }
    })
    return () => { active = false; unsub() }
  }, [localHost])

  return (
    <div className="flex h-full flex-col bg-bg text-ink">
      <DesktopTitlebar />
      <main aria-label="首次导览" className="thin-scroll flex flex-1 items-center justify-center overflow-y-auto px-5 py-10">
        <div className="w-full max-w-lg text-center">
          <img src={`${WEB_BASE_URL}logo-96.png`} alt="" aria-hidden width={48} height={48} className="mx-auto mb-5 size-12" />
          <h1 className="text-[26px] font-semibold tracking-tight">从一个研究问题开始</h1>
          <p className="mt-3 text-[15px] leading-relaxed text-soft">先看两份合成数据如何连接、确认设定并生成结果，也可以使用自己的模型开始研究。</p>
          <div className="mt-7 grid gap-3 sm:grid-cols-2">
            <button onClick={() => window.location.assign(`${WEB_BASE_URL}?ks-demo=${DEMO_ID}`)} className="rounded-xl bg-accent px-4 py-3 text-[14px] font-medium text-accent-ink hover:opacity-90">查看录制演示</button>
            {localHost ? (
              <button onClick={enterApp} className="rounded-xl border border-line bg-card px-4 py-3 text-[14px] font-medium hover:bg-hover">使用自己的模型开始</button>
            ) : (
              <a href={KAUSAL_RELEASES_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center justify-center rounded-xl border border-line bg-card px-4 py-3 text-[14px] font-medium hover:bg-hover">下载桌面版</a>
            )}
          </div>
          <div className="mt-3">
            {localHost ? (
              <button type="button" onClick={enterAppWithTrial} className="text-xs font-medium text-accent underline-offset-2 hover:underline">
                免费领额度试用
              </button>
            ) : (
              <a href={FREE_TRIAL_URL} target="_blank" rel="noopener noreferrer" className="text-xs font-medium text-accent underline-offset-2 hover:underline">
                免费领额度试用
              </a>
            )}
          </div>
          <p className="mt-3 text-xs leading-relaxed text-mute">演示无需密钥。计算在本机执行；真实研究会把消息和工具输出发送到你配置的模型服务。</p>
        </div>
      </main>
    </div>
  )
}
