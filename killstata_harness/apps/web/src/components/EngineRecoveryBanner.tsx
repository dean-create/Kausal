// 桌面端本地研究引擎崩溃一键自愈横幅：正常运行时返回 null（零占位），崩溃时展示高对比告警与重启入口。
import { AlertTriangle, RotateCw } from "lucide-react"
import { tidyPaths } from "../hygiene"

export type EngineCrashState = {
  message?: string
  stderrTail?: string
  exitCode?: number | null
  restartCount?: number
}

export type EngineRecoveryBannerProps = {
  crash: EngineCrashState | null
  restarting?: boolean
  restartError?: string | null
  onRestart: () => void | Promise<void>
}

export function EngineRecoveryBanner({
  crash,
  restarting = false,
  restartError = null,
  onRestart,
}: EngineRecoveryBannerProps) {
  if (!crash) return null
  const exitText = typeof crash.exitCode === "number" ? `退出码 ${crash.exitCode}` : null
  const summaryMessage = crash.message?.trim() ? tidyPaths(crash.message.trim()) : null
  const stderrText = crash.stderrTail?.trim() ? tidyPaths(crash.stderrTail.trim()) : null

  return (
    <div
      role="alert"
      data-testid="engine-recovery-banner"
      className="shrink-0 border-b border-danger/35 bg-danger-soft px-3.5 py-2 text-xs text-danger"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <AlertTriangle size={14} aria-hidden className="shrink-0" />
          <span className="font-semibold">本地研究引擎已意外停止</span>
          {exitText ? <span className="num shrink-0 rounded bg-danger/15 px-1.5 py-px text-[11px] font-medium">{exitText}</span> : null}
          {summaryMessage ? <span className="min-w-0 truncate">{summaryMessage}</span> : null}
        </div>
        <button
          type="button"
          disabled={restarting}
          onClick={() => void onRestart()}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-danger px-2.5 text-xs font-medium text-bg transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          <RotateCw size={12} aria-hidden className={restarting ? "spin" : ""} />
          <span>{restarting ? "正在重启引擎…" : "一键重启引擎"}</span>
        </button>
      </div>

      {restartError ? <p className="mt-1.5 text-[11.5px] font-medium">{tidyPaths(restartError)}</p> : null}

      {stderrText ? (
        <details className="mt-1.5">
          <summary className="cursor-pointer font-medium hover:underline">查看错误详情</summary>
          <pre
            tabIndex={0}
            aria-label="引擎错误输出"
            className="mt-1.5 max-h-28 overflow-auto rounded-lg border border-danger/25 bg-bg/90 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink"
          >
            {stderrText}
          </pre>
        </details>
      ) : null}
    </div>
  )
}

/** 仅供状态画廊静态预览（零请求）。 */
export function EngineRecoveryBannerGalleryPreview() {
  return (
    <div className="space-y-2 overflow-hidden rounded-xl border border-line">
      <EngineRecoveryBanner
        crash={{
          exitCode: 137,
          message: "后台进程异常退出",
          stderrTail: "Error: sidecar worker exited unexpectedly (exit 137)",
          restartCount: 1,
        }}
        onRestart={() => {}}
      />
      <EngineRecoveryBanner
        crash={{ exitCode: 1, message: "正在恢复连接" }}
        restarting
        onRestart={() => {}}
      />
    </div>
  )
}
