import { ArrowRight, ExternalLink, KeyRound, X } from "lucide-react"
import { useRef } from "react"
import { useModalFocus } from "../focus"
import { ProviderBadge } from "./ProviderLogos"

export const AGNES_CONSOLE_URL = "https://platform.agnes-ai.com/"

export function AgnesFreeGuideModal({
  open,
  onClose,
  onGoConfigure,
}: {
  open: boolean
  onClose: () => void
  onGoConfigure: () => void
}) {
  if (!open) return null
  return <AgnesFreeGuideDialog onClose={onClose} onGoConfigure={onGoConfigure} />
}

function AgnesFreeGuideDialog({
  onClose,
  onGoConfigure,
}: {
  onClose: () => void
  onGoConfigure: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  useModalFocus(box, onClose)
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby="agnes-free-guide-title"
        className="min-w-0 w-full max-w-md rounded-2xl border border-line bg-card p-5 shadow-xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <ProviderBadge id="agnes" name="Agnes AI" size="sm" />
            <h3 id="agnes-free-guide-title" className="text-sm font-semibold text-ink">
              免费试用指南（Agnes AI）
            </h3>
          </div>
          <button
            type="button"
            aria-label="关闭免费试用指南"
            onClick={onClose}
            className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink"
          >
            <X size={15} aria-hidden />
          </button>
        </div>

        <ol className="mt-4 space-y-2.5 text-xs text-ink">
          <li className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-sunk/50 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="grid size-5 shrink-0 place-items-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">1</span>
              <span className="truncate">前往 Agnes 官网邮箱注册</span>
            </div>
            <a
              href={AGNES_CONSOLE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 items-center gap-1 font-medium text-accent underline-offset-2 hover:underline"
            >
              打开官网
              <ExternalLink size={12} aria-hidden />
            </a>
          </li>
          <li className="flex items-center gap-2 rounded-xl border border-line bg-sunk/50 px-3 py-2.5">
            <span className="grid size-5 shrink-0 place-items-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">2</span>
            <span>在控制台创建并复制 API 密钥</span>
          </li>
          <li className="flex items-center gap-2 rounded-xl border border-line bg-sunk/50 px-3 py-2.5">
            <span className="grid size-5 shrink-0 place-items-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">3</span>
            <span>回到这里粘贴保存即可开始研究</span>
          </li>
        </ol>

        <p className="mt-3 text-[11px] text-soft">
          正式论文研究仍推荐配置 DeepSeek 等主力付费模型，稳定性更高。
        </p>

        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-line bg-card px-3 py-1.5 text-xs font-medium text-soft hover:bg-hover hover:text-ink"
          >
            稍后再说
          </button>
          <button
            type="button"
            onClick={onGoConfigure}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90"
          >
            <KeyRound size={13} aria-hidden />
            去填入密钥
          </button>
        </div>
      </div>
    </div>
  )
}

export function AgnesFreeGuideBanner({
  onGoConfigure,
  onDismiss,
}: {
  onGoConfigure: () => void
  onDismiss: () => void
}) {
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-sunk/50 px-3.5 py-3">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <ProviderBadge id="agnes" name="Agnes AI" size="sm" />
        <div className="min-w-0 flex-1">
          <p className="break-words text-xs font-medium text-ink">免费体验：Agnes AI（无需充值）</p>
          <p className="mt-0.5 break-words text-[11px] text-soft">1. 官网注册 → 2. 复制 API 密钥 → 3. 粘贴保存即用</p>
        </div>
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-2">
        <a
          href={AGNES_CONSOLE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink hover:bg-hover"
        >
          打开官网
          <ExternalLink size={12} aria-hidden />
        </a>
        <button
          type="button"
          onClick={onGoConfigure}
          className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-accent-ink hover:opacity-90"
        >
          去填入密钥
          <ArrowRight size={12} aria-hidden />
        </button>
        <button
          type="button"
          aria-label="关闭免费试用提示"
          onClick={onDismiss}
          className="rounded-md p-1 text-mute hover:bg-hover hover:text-ink"
        >
          <X size={13} aria-hidden />
        </button>
      </div>
    </div>
  )
}
