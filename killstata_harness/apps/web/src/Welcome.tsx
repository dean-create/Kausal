import { DesktopTitlebar } from "./components/DesktopTitlebar"
import { DEMO_ID, WEB_BASE_URL } from "./demo-format"
import { isLocalRuntime, KAUSAL_RELEASES_URL } from "./demo-showcase-data"

export const WELCOME_KEY = "ks.onboarding.v1"
const FREE_TRIAL_URL = "https://platform.agnes-ai.com/"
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
