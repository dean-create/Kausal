import { useEffect, useRef, type RefObject } from "react"

const FOCUSABLE = 'a[href],summary,button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
let modalStack: symbol[] = []

type KeyboardLikeEvent = {
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
}

/** 统一判断键盘事件是否处于 IME 组合态（兼顾原生 isComposing、SyntheticEvent 与 keyCode === 229）。 */
export function isImeComposing(e: KeyboardLikeEvent | null | undefined): boolean {
  if (!e) return false
  return Boolean(e.isComposing || e.keyCode === 229 || e.nativeEvent?.isComposing || e.nativeEvent?.keyCode === 229)
}

function isInClosedDetails(el: HTMLElement) {
  for (let d = el.closest("details"); d; d = d.parentElement?.closest("details") ?? null) {
    if (!d.hasAttribute("open") && el.closest("summary")?.parentElement !== d) return true
  }
  return false
}

/** 模态框的焦点管理：支持嵌套栈，仅栈顶响应 Esc/Tab，进入时记住触发元素并在关闭时归还。 */
export function useModalFocus(root: RefObject<HTMLElement | null>, onEscape: () => void) {
  const escapeRef = useRef(onEscape)
  escapeRef.current = onEscape
  useEffect(() => {
    const id = Symbol("modal")
    modalStack = [...modalStack, id]
    const opener = document.activeElement as HTMLElement | null
    const keydown = (e: KeyboardEvent) => {
      if (modalStack.at(-1) !== id) return
      if (isImeComposing(e)) return
      if (e.key === "Escape") { if (e.defaultPrevented) return; e.stopPropagation(); escapeRef.current(); return }
      if (e.key !== "Tab" || !root.current) return
      const items = [...root.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden" && !isInClosedDetails(el))
      if (!items.length) return
      const first = items[0]!, last = items.at(-1)!
      if (e.shiftKey && (document.activeElement === first || !root.current.contains(document.activeElement))) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && (document.activeElement === last || !root.current.contains(document.activeElement))) { e.preventDefault(); first.focus() }
    }
    window.addEventListener("keydown", keydown)
    return () => {
      modalStack = modalStack.filter((x) => x !== id)
      window.removeEventListener("keydown", keydown)
      opener?.isConnected && opener.focus()
    }
  }, [])
}
