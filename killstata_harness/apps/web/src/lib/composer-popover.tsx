import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react"
import { createPortal } from "react-dom"

export type ComposerMenuLayout = {
  placement: "above" | "below"
  style: CSSProperties
}

/** 判断锚点是否已完全滚出视口（SSR/测试环境下宽高全为 0 不视为滚出）。 */
export function isAnchorOutOfViewport(
  anchor: { left: number; right: number; top: number; bottom: number; width: number; height: number },
  viewportWidth: number,
  viewportHeight: number,
): boolean {
  if (anchor.width <= 0 && anchor.height <= 0) return false
  return anchor.bottom <= 0 || anchor.top >= viewportHeight || anchor.right <= 0 || anchor.left >= viewportWidth
}

/** 计算 `/` 或 `@` 悬浮菜单在视口内的固定坐标：优先向上展开，若顶缘空间不足则自动向下翻转，避免在 `<Empty>` `overflow-y-auto` 容器中被裁切。 */
export function computeComposerMenuLayout(
  anchor: { left: number; top: number; bottom: number; width: number },
  viewportHeight: number,
  preferredMaxHeight = 288,
): ComposerMenuLayout {
  const margin = 8
  const gap = 6
  const spaceAbove = Math.max(0, anchor.top - margin - gap)
  const spaceBelow = Math.max(0, viewportHeight - anchor.bottom - margin - gap)
  const preferAbove = spaceAbove >= Math.min(preferredMaxHeight, 180) || spaceAbove >= spaceBelow
  const placement: "above" | "below" = preferAbove ? "above" : "below"
  const available = placement === "above" ? spaceAbove : spaceBelow
  const maxHeight = Math.max(96, Math.min(preferredMaxHeight, Math.floor(available)))
  const style: CSSProperties = placement === "above"
    ? {
        position: "fixed",
        left: anchor.left,
        width: anchor.width,
        bottom: Math.max(margin, viewportHeight - anchor.top + gap),
        maxHeight,
      }
    : {
        position: "fixed",
        left: anchor.left,
        width: anchor.width,
        top: Math.max(margin, anchor.bottom + gap),
        maxHeight,
      }
  return { placement, style }
}

/** 将输入框补全菜单通过 Portal 挂载到 document.body，支持点击外部关闭、锚点滚出视口自动隐藏，并在 SSR/零尺寸测试环境下回退内联定位。 */
export function ComposerMenuPopover({
  anchorRef,
  open,
  label,
  maxHeight = 288,
  onClose,
  children,
}: {
  anchorRef: RefObject<HTMLDivElement | null>
  open: boolean
  label: string
  maxHeight?: number
  onClose?: () => void
  children: ReactNode
}) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [layout, setLayout] = useState<ComposerMenuLayout | null>(null)
  const [hidden, setHidden] = useState(false)

  useEffect(() => {
    if (!open || typeof window === "undefined" || typeof document === "undefined") {
      setLayout(null)
      setHidden(false)
      return
    }
    const measure = () => {
      const el = anchorRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const vw = window.innerWidth || 1280
      const vh = window.innerHeight || 720
      if (isAnchorOutOfViewport(rect, vw, vh)) {
        setHidden(true)
        setLayout(null)
        return
      }
      setHidden(false)
      if (rect.width <= 0) {
        setLayout(null)
        return
      }
      setLayout(computeComposerMenuLayout(rect, vh, maxHeight))
    }
    const handleOutside = (e: Event) => {
      const target = e.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      onCloseRef.current?.()
    }
    measure()
    window.addEventListener("resize", measure)
    window.addEventListener("scroll", measure, true)
    document.addEventListener("pointerdown", handleOutside, true)
    document.addEventListener("mousedown", handleOutside, true)
    return () => {
      window.removeEventListener("resize", measure)
      window.removeEventListener("scroll", measure, true)
      document.removeEventListener("pointerdown", handleOutside, true)
      document.removeEventListener("mousedown", handleOutside, true)
    }
  }, [open, anchorRef, maxHeight])

  if (!open || hidden) return null
  if (layout && typeof document !== "undefined" && document.body) {
    return createPortal(
      <div
        ref={popoverRef}
        role="listbox"
        aria-label={label}
        data-placement={layout.placement}
        style={layout.style}
        className="z-40 overflow-y-auto rounded-2xl border border-line bg-paper p-1.5 shadow-xl"
      >
        {children}
      </div>,
      document.body,
    )
  }
  return (
    <div
      ref={popoverRef}
      role="listbox"
      aria-label={label}
      className="absolute right-0 bottom-full left-0 z-30 mb-1.5 max-h-72 overflow-y-auto rounded-2xl border border-line bg-paper p-1.5 shadow-xl"
    >
      {children}
    </div>
  )
}
