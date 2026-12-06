// 通用「UI 几何与视觉自检守卫」：面向 apps/web/e2e 的可复用审计模块。
// 自动扫描五类高频前端问题：
// 1) 视口横向溢出（overflow）
// 2) 浮层视口越界与祖先 overflow/contain 裁切（floating）
// 3) 可见交互按钮/控件遮挡（occlusion）
// 4) 运行时 console.error / pageerror / 异常 4xx-5xx 响应（runtime）
// 5) 浅色/深色对比度（contrast，基于本地 axe-core）
import { mkdirSync } from "node:fs"
import path from "node:path"
import type { ConsoleMessage, Page, Response } from "playwright-core"
import { check } from "./lib"

export type UiViolationCategory = "overflow" | "floating" | "occlusion" | "contrast" | "runtime"

export interface UiViolation {
  category: UiViolationCategory
  scope: string
  message: string
  selector?: string
  detail?: string
}

export interface UiAuditReport {
  label: string
  ok: boolean
  violations: UiViolation[]
  counts: Record<UiViolationCategory, number>
}

export interface RuntimeErrorGuardOptions {
  /** 忽略符合条件的 4xx/5xx 响应（例如刻意测试断网/404 场景）。 */
  ignoreResponse?: (res: { status: number; url: string; method: string }) => boolean
  /** 忽略符合条件的 console.error 或 pageerror 文本。 */
  ignoreMessage?: (message: string) => boolean
}

export interface RuntimeErrorGuard {
  readonly errors: UiViolation[]
  /** 取出当前累积的运行时错误并清空缓冲，便于按交互阶段归因。 */
  drain(): UiViolation[]
  /** 查看当前累积的运行时错误副本（不清空）。 */
  snapshot(): UiViolation[]
  /** 解除全部页面事件监听。 */
  detach(): void
}

export interface UiAuditOptions {
  /** 亚像素容差（px），默认 1.5。 */
  tolPx?: number
  checkOverflow?: boolean
  checkFloating?: boolean
  checkOcclusion?: boolean
  checkContrast?: boolean
  /** 为 true 时除 color-contrast 外也纳入全部 axe serious/critical 违规。 */
  includeSeriousA11y?: boolean
  /** 审计前等待毫秒数（默认 120；建议对页面启用 reducedMotion: "reduce"）。 */
  waitMs?: number
  /** 绑定运行时错误守卫；传入后会在审计中排空并归因到当前状态。 */
  runtimeGuard?: RuntimeErrorGuard
  /** 不清空 runtimeGuard，仅读取当前快照。 */
  keepRuntimeErrors?: boolean
  /** 跳过的浮层选择器白名单。 */
  ignoreFloatingSelectors?: string[]
  /** 跳过的控件遮挡选择器白名单。 */
  ignoreOcclusionSelectors?: string[]
  /** 当存在违规且设置该目录（或环境变量 SHOTS）时保存现场截图。 */
  screenshotOnFailDir?: string
}

const AXE_FILE = path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js")

export function attachRuntimeErrorGuard(page: Page, opts: RuntimeErrorGuardOptions = {}): RuntimeErrorGuard {
  const errors: UiViolation[] = []
  const ignoredHttpCounts = new Map<string, number>()
  const makeHttpKey = (status: number, url: string) => `${status}:${url.replace(/#.*$/, "")}`

  const onPageError = (err: Error) => {
    const text = String(err)
    if (opts.ignoreMessage?.(text)) return
    errors.push({ category: "runtime", scope: "pageerror", message: `未捕获页面异常：${text}` })
  }

  const onConsole = (msg: ConsoleMessage) => {
    if (msg.type() !== "error") return
    const text = msg.text()
    if (opts.ignoreMessage?.(text)) return
    // Chromium 仅会对失败资源补发 "Failed to load resource: ... status of NNN"，需结合具体 URL 按次精确抵消，避免吞掉其他同状态码报错
    const statusMatch = /^Failed to load resource:.*status of (\d{3})\b/.exec(text)
    if (statusMatch) {
      const status = Number(statusMatch[1])
      const locUrl = msg.location().url ?? ""
      if (locUrl) {
        const key = makeHttpKey(status, locUrl)
        const left = ignoredHttpCounts.get(key) ?? 0
        if (left > 0) {
          if (left === 1) ignoredHttpCounts.delete(key)
          else ignoredHttpCounts.set(key, left - 1)
          return
        }
        if (opts.ignoreResponse?.({ status, url: locUrl, method: "GET" })) return
      }
    }
    errors.push({ category: "runtime", scope: "console.error", message: `console.error：${text}` })
  }

  const onResponse = (res: Response) => {
    const status = res.status()
    if (status < 400) return
    const url = res.url()
    const method = res.request().method()
    if (opts.ignoreResponse?.({ status, url, method })) {
      const key = makeHttpKey(status, url)
      ignoredHttpCounts.set(key, (ignoredHttpCounts.get(key) ?? 0) + 1)
      return
    }
    const cleanPath = url.replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "")
    errors.push({ category: "runtime", scope: "http", message: `异常 HTTP ${status} ${method} ${cleanPath}` })
  }

  page.on("pageerror", onPageError)
  page.on("console", onConsole)
  page.on("response", onResponse)

  return {
    errors,
    drain() {
      const copy = errors.splice(0, errors.length)
      ignoredHttpCounts.clear()
      return copy
    },
    snapshot() {
      return [...errors]
    },
    detach() {
      page.off("pageerror", onPageError)
      page.off("console", onConsole)
      page.off("response", onResponse)
    },
  }
}

async function ensureAxeInjected(page: Page): Promise<void> {
  const already = await page.evaluate(() => Boolean((window as unknown as { axe?: unknown }).axe))
  if (already) return
  try {
    await page.addScriptTag({ path: AXE_FILE })
  } catch (err) {
    throw new Error(`无法注入本地 axe-core（${AXE_FILE}），请确认 launchApp({ bypassCSP: true })：${String(err)}`)
  }
}

export async function auditUiGeometryAndContrast(
  page: Page,
  label: string,
  opts: UiAuditOptions = {},
): Promise<UiAuditReport> {
  const tolPx = opts.tolPx ?? 1.5
  const checkOverflow = opts.checkOverflow ?? true
  const checkFloating = opts.checkFloating ?? true
  const checkOcclusion = opts.checkOcclusion ?? true
  const checkContrast = opts.checkContrast ?? true
  const waitMs = opts.waitMs ?? 120

  if (waitMs > 0) await page.waitForTimeout(waitMs)

  const violations: UiViolation[] = []

  if (checkOverflow || checkFloating || checkOcclusion) {
    const domViolations = await page.evaluate(
      (cfg) => {
        const out: { category: "overflow" | "floating" | "occlusion"; scope: string; message: string; selector?: string; detail?: string }[] = []
        const vw = document.documentElement.clientWidth || window.innerWidth
        const vh = document.documentElement.clientHeight || window.innerHeight
        const tol = cfg.tolPx

        const describeEl = (el: Element): string => {
          const tag = el.tagName.toLowerCase()
          const role = el.getAttribute("role")
          const aria = el.getAttribute("aria-label")
          const id = el.id ? `#${el.id}` : ""
          const testId = el.getAttribute("data-testid")
          const cls = typeof (el as HTMLElement).className === "string"
            ? (el as HTMLElement).className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join(".")
            : ""
          const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 24)
          const attrs = [role ? `[role=${role}]` : "", aria ? `[aria-label="${aria.slice(0, 24)}"]` : "", testId ? `[data-testid="${testId}"]` : ""].filter(Boolean).join("")
          return `${tag}${id}${cls ? `.${cls}` : ""}${attrs}${text && !aria ? `("${text}")` : ""}`
        }

        const matchesAny = (el: Element, selectors: string[]) =>
          selectors.some((sel) => {
            try {
              return el.matches(sel) || Boolean(el.closest(sel))
            } catch {
              return false
            }
          })

        const isSrOnly = (el: Element, cs: CSSStyleDeclaration): boolean => {
          const r = el.getBoundingClientRect()
          if (r.width <= 1 && r.height <= 1 && (cs.overflow === "hidden" || cs.overflow === "clip")) return true
          if (cs.clip === "rect(0px, 0px, 0px, 0px)") return true
          if (cs.clipPath && /inset\(50%/.test(cs.clipPath)) return true
          return false
        }

        const isVisuallyHidden = (el: Element): boolean => {
          for (let cur: Element | null = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
            const cs = getComputedStyle(cur)
            if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return true
            if (Number.parseFloat(cs.opacity) < 0.05) return true
            if (isSrOnly(cur, cs)) return true
          }
          return false
        }

        const isHidden = (el: Element): boolean => {
          for (let cur: Element | null = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
            if (cur.hasAttribute("inert") || cur.getAttribute("aria-hidden") === "true") return true
          }
          return isVisuallyHidden(el)
        }

        const isScrollableX = (cs: CSSStyleDeclaration) => cs.overflowX === "auto" || cs.overflowX === "scroll"
        const isClipX = (cs: CSSStyleDeclaration) => cs.overflowX === "hidden" || cs.overflowX === "clip" || /paint|strict|content/.test(cs.contain)
        const isClipY = (cs: CSSStyleDeclaration) => cs.overflowY === "hidden" || cs.overflowY === "clip" || /paint|strict|content/.test(cs.contain)
        const isScrollableY = (cs: CSSStyleDeclaration) => cs.overflowY === "auto" || cs.overflowY === "scroll"

        const createsFixedContainingBlock = (cs: CSSStyleDeclaration): boolean => {
          const ext = cs as unknown as { translate?: string; scale?: string; rotate?: string; containerType?: string }
          if (cs.transform !== "none" || cs.filter !== "none" || cs.perspective !== "none") return true
          if (ext.translate && ext.translate !== "none") return true
          if (ext.scale && ext.scale !== "none") return true
          if (ext.rotate && ext.rotate !== "none") return true
          if (cs.backdropFilter && cs.backdropFilter !== "none") return true
          if (/transform|filter|backdrop-filter|perspective|translate|scale|rotate|contain/.test(cs.willChange)) return true
          if (/paint|layout|strict|content/.test(cs.contain)) return true
          if (ext.containerType && ext.containerType !== "normal") return true
          return false
        }

        const getEffectiveZIndex = (el: Element): number => {
          for (let cur: Element | null = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
            const z = Number.parseInt(getComputedStyle(cur).zIndex, 10)
            if (Number.isFinite(z)) return z
          }
          return 0
        }

        const isPopoverLike = (el: Element): boolean => {
          const role = el.getAttribute("role")
          if (role === "menu" || role === "listbox" || role === "tooltip" || role === "dialog" || role === "alertdialog") return true
          if (el.hasAttribute("data-ks-popover")) return true
          return false
        }

        // 1) 视口横向溢出
        if (cfg.checkOverflow) {
          const docSw = document.documentElement.scrollWidth
          const bodySw = document.body?.scrollWidth ?? 0
          if (docSw > vw + tol || bodySw > vw + tol) {
            const culprits: string[] = []
            for (const el of document.querySelectorAll<HTMLElement>("body *")) {
              if (isVisuallyHidden(el)) continue
              const r = el.getBoundingClientRect()
              if (r.width < 2 || r.height < 2) continue
              if (r.right > vw + tol || r.left < -tol) {
                // 排除处于可横向滚动或裁剪容器内部的子元素
                let insideHandled = false
                for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
                  const acs = getComputedStyle(a)
                  if (isScrollableX(acs) || isClipX(acs)) {
                    insideHandled = true
                    break
                  }
                }
                if (!insideHandled) culprits.push(`${describeEl(el)}[${Math.round(r.left)}..${Math.round(r.right)}]`)
              }
              if (culprits.length >= 4) break
            }
            out.push({
              category: "overflow",
              scope: cfg.label,
              message: `视口发生横向溢出（doc.scrollWidth=${docSw}, body.scrollWidth=${bodySw}, clientWidth=${vw}）`,
              detail: culprits.length ? `疑似越界元素：${culprits.join("；")}` : undefined,
            })
          }
        }

        // 2) 浮层视口越界与祖先裁切
        if (cfg.checkFloating) {
          const seen = new Set<Element>()
          const candidates: Element[] = []
          const addCandidate = (el: Element) => {
            if (seen.has(el)) return
            if (matchesAny(el, cfg.ignoreFloatingSelectors)) return
            if (isVisuallyHidden(el)) return
            const r = el.getBoundingClientRect()
            if (r.width < 4 || r.height < 4) return
            seen.add(el)
            candidates.push(el)
          }

          for (const el of document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"], [data-ks-popover]')) {
            addCandidate(el)
          }
          for (const el of document.querySelectorAll<HTMLElement>("body *")) {
            if (seen.has(el)) continue
            const cs = getComputedStyle(el)
            if (cs.position !== "fixed" && cs.position !== "absolute") continue
            const z = Number.parseInt(cs.zIndex, 10)
            if (!Number.isFinite(z) || z < 20) continue
            if (cs.pointerEvents === "none") continue
            const r = el.getBoundingClientRect()
            if (r.width < 24 || r.height < 16) continue
            // 排除整页纯点击遮罩（没有内容文字且无交互子元素）
            if (r.width >= vw - 4 && r.height >= vh - 4 && el.children.length === 0) continue
            // 排除收起在视口外的移动抽屉（已明确通过 transform 移出整块区域且不属于开放浮层）
            if ((r.right <= 1 || r.left >= vw - 1) && (el.tagName === "ASIDE" || el.tagName === "NAV")) continue
            addCandidate(el)
          }

          for (const el of candidates) {
            const cs = getComputedStyle(el)
            const r = el.getBoundingClientRect()
            const desc = describeEl(el)
            const role = el.getAttribute("role")

            // 2a. 视口边界检查（跳过文档流内普通 static 非 dialog 列表，避免长滚动页内静态 listbox 误报）
            const isFlowStaticNonDialog = cs.position === "static" && role !== "dialog" && role !== "alertdialog"
            const edges: string[] = []
            if (!isFlowStaticNonDialog) {
              if (r.left < -tol) edges.push(`左越界 ${Math.round(-r.left)}px`)
              if (r.right > vw + tol) edges.push(`右越界 ${Math.round(r.right - vw)}px`)
              if (r.top < -tol) edges.push(`上越界 ${Math.round(-r.top)}px`)
              if (r.bottom > vh + tol) edges.push(`下越界 ${Math.round(r.bottom - vh)}px`)
            }
            if (edges.length > 0) {
              out.push({
                category: "floating",
                scope: cfg.label,
                selector: desc,
                message: `浮层超出视口边界（${edges.join("，")}）`,
                detail: `rect=[${Math.round(r.left)},${Math.round(r.top)}..${Math.round(r.right)},${Math.round(r.bottom)}] viewport=${vw}x${vh}`,
              })
            }

            // 2b. 若为全屏模态遮罩（fixed inset-0），额外检查其内部主对话框面板是否越界
            const isFullScreenBackdrop = (role === "dialog" || role === "alertdialog")
              && r.left <= 1 && r.top <= 1 && r.right >= vw - 1 && r.bottom >= vh - 1
              && cs.overflowY !== "auto" && cs.overflowY !== "scroll"
            if (isFullScreenBackdrop) {
              for (const child of el.children) {
                if (isVisuallyHidden(child)) continue
                const cr = child.getBoundingClientRect()
                if (cr.width < 16 || cr.height < 16) continue
                const cEdges: string[] = []
                if (cr.left < -tol) cEdges.push(`左越界 ${Math.round(-cr.left)}px`)
                if (cr.right > vw + tol) cEdges.push(`右越界 ${Math.round(cr.right - vw)}px`)
                if (cr.top < -tol) cEdges.push(`上越界 ${Math.round(-cr.top)}px`)
                if (cr.bottom > vh + tol) cEdges.push(`下越界 ${Math.round(cr.bottom - vh)}px`)
                if (cEdges.length > 0) {
                  out.push({
                    category: "floating",
                    scope: cfg.label,
                    selector: describeEl(child),
                    message: `模态框内容面板超出视口边界（${cEdges.join("，")}）`,
                    detail: `panel=[${Math.round(cr.left)},${Math.round(cr.top)}..${Math.round(cr.right)},${Math.round(cr.bottom)}] viewport=${vw}x${vh}`,
                  })
                }
              }
            }

            // 2c. 祖先裁切检查（overflow: hidden|clip / contain: paint / 弹出层被滚动祖先截断）
            let startAnc: Element | null = el.parentElement
            if (cs.position === "fixed") {
              // position: fixed 仅在祖先创建了 fixed 包含块（transform/translate/@container/filter/contain）时才会受祖先裁剪影响
              let fixedCb: Element | null = null
              for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
                if (createsFixedContainingBlock(getComputedStyle(a))) {
                  fixedCb = a
                  break
                }
              }
              startAnc = fixedCb
            } else if (cs.position === "absolute") {
              // position: absolute 仅受其包含块（最近非 static 定位祖先或 fixed 包含块祖先）及其更上层祖先的裁剪
              let absCb: Element | null = null
              for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
                const acs = getComputedStyle(a)
                if (acs.position !== "static" || createsFixedContainingBlock(acs)) {
                  absCb = a
                  break
                }
              }
              startAnc = absCb
            }

            const isAbsolutePopup = cs.position === "absolute" && (role === "menu" || role === "listbox" || role === "tooltip" || el.hasAttribute("data-ks-popover"))
            for (let a = startAnc; a && a !== document.documentElement; a = a.parentElement) {
              const acs = getComputedStyle(a)
              const ar = a.getBoundingClientRect()
              if (ar.width < 2 || ar.height < 2) continue

              // 非弹出流式元素进入滚动容器后由滚动条承载，停止向上算裁剪
              if (!isAbsolutePopup && (isScrollableX(acs) || isScrollableY(acs))) break

              const clipX = isClipX(acs) || (isAbsolutePopup && isScrollableX(acs))
              const clipY = isClipY(acs) || (isAbsolutePopup && isScrollableY(acs))
              if (!clipX && !clipY) continue

              const cut: string[] = []
              if (clipX && r.left < ar.left - tol) cut.push(`左侧被裁 ${Math.round(ar.left - r.left)}px`)
              if (clipX && r.right > ar.right + tol) cut.push(`右侧被裁 ${Math.round(r.right - ar.right)}px`)
              if (clipY && r.top < ar.top - tol) cut.push(`顶部被裁 ${Math.round(ar.top - r.top)}px`)
              if (clipY && r.bottom > ar.bottom + tol) cut.push(`底部被裁 ${Math.round(r.bottom - ar.bottom)}px`)
              if (cut.length > 0) {
                out.push({
                  category: "floating",
                  scope: cfg.label,
                  selector: desc,
                  message: `浮层被祖先 ${describeEl(a)} 裁切（${cut.join("，")}）`,
                  detail: `overflow=${acs.overflowX}/${acs.overflowY}, contain=${acs.contain}`,
                })
                break
              }
            }
          }
        }

        // 3) 可见交互控件遮挡检查
        if (cfg.checkOcclusion) {
          // 识别最顶层模态对话框作用域，避免误报被模态遮罩盖住的底层背景按钮
          const visibleModals: Element[] = []
          for (const dlg of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
            if (isHidden(dlg)) continue
            const r = dlg.getBoundingClientRect()
            if (r.width < 16 || r.height < 16) continue
            const cs = getComputedStyle(dlg)
            const isModal = dlg.getAttribute("aria-modal") === "true"
              || (cs.position === "fixed" && r.width >= vw - 4 && r.height >= vh - 4)
            if (isModal) visibleModals.push(dlg)
          }
          const topModal = visibleModals.length ? visibleModals[visibleModals.length - 1]! : null

          const controls = document.querySelectorAll<HTMLElement>(
            'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="option"], input:not([type="hidden"]), select, textarea',
          )

          for (const el of controls) {
            if (matchesAny(el, cfg.ignoreOcclusionSelectors)) continue
            if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") continue
            if (isHidden(el)) continue
            const cs = getComputedStyle(el)
            if (cs.pointerEvents === "none") continue

            // 如果存在顶层模态框，只检查该模态框内部以及独立挂在 body 上、层叠序位于模态框之上的 Portal 浮层控件
            if (topModal && !topModal.contains(el)) {
              const portal = el.closest('[role="menu"], [role="listbox"], [role="tooltip"], [role="dialog"], [role="alertdialog"], [data-ks-popover]')
              if (!portal || portal === topModal || !document.body.contains(portal)) continue
              const portalZ = getEffectiveZIndex(portal)
              const modalZ = getEffectiveZIndex(topModal)
              if (portalZ < modalZ) continue
              if (portalZ === modalZ && (portal.compareDocumentPosition(topModal) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) continue
            }

            const r = el.getBoundingClientRect()
            if (r.width < 6 || r.height < 6) continue

            // 计算控件在视口与所有裁剪/滚动祖先内的可见交集矩形
            let left = Math.max(0, r.left)
            let top = Math.max(0, r.top)
            let right = Math.min(vw, r.right)
            let bottom = Math.min(vh, r.bottom)

            let fixedCbChecked = false
            for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
              const acs = getComputedStyle(a)
              if (cs.position === "fixed" && !fixedCbChecked) {
                if (!createsFixedContainingBlock(acs)) continue
                fixedCbChecked = true
              }
              if (isClipX(acs) || isScrollableX(acs)) {
                const ar = a.getBoundingClientRect()
                left = Math.max(left, ar.left)
                right = Math.min(right, ar.right)
              }
              if (isClipY(acs) || isScrollableY(acs)) {
                const ar = a.getBoundingClientRect()
                top = Math.max(top, ar.top)
                bottom = Math.min(bottom, ar.bottom)
              }
            }

            if (right - left < 4 || bottom - top < 4) continue

            // 全视口背景关闭遮罩按钮（如 fixed/absolute inset-0 关闭对话框背景）：
            // - 若同时带有 tabIndex=-1 且无可见文本（如移动端 w-full 全屏抽屉底部的 backdrop 占位），属于非焦点背景层，跳过遮挡检查；
            // - 其余全视口背景按钮几何中心天然在居中卡片之下，只要四角安全边缘可点击即视为未遮挡；
            // - 普通尺寸交互控件严格检测可见中心点。
            const isFullscreenBackdropBtn = el.tagName === "BUTTON" && r.width >= vw - 4 && r.height >= vh - 4
            if (isFullscreenBackdropBtn && el.tabIndex < 0 && (el.textContent ?? "").trim() === "" && el.closest('[role="dialog"], [role="alertdialog"]')) {
              continue
            }
            const samplePoints: Array<[number, number]> = isFullscreenBackdropBtn
              ? [
                  [Math.min(right - 4, left + 12), Math.min(bottom - 4, top + 12)],
                  [Math.max(left + 4, right - 12), Math.min(bottom - 4, top + 12)],
                  [Math.min(right - 4, left + 12), Math.max(top + 4, bottom - 12)],
                  [Math.max(left + 4, right - 12), Math.max(top + 4, bottom - 12)],
                ]
              : [[left + (right - left) / 2, top + (bottom - top) / 2]]

            let visibleHit = false
            let lastHit: Element | null = null
            let lastPt: [number, number] = samplePoints[0]!
            for (const [px, py] of samplePoints) {
              const hit = document.elementFromPoint(px, py)
              lastHit = hit
              lastPt = [px, py]
              if (!hit) {
                visibleHit = true
                break
              }
              const hitSelf = hit === el || el.contains(hit)
              const hitLabelForInput = !hitSelf && el.tagName === "INPUT" && (hit.closest("label") as HTMLLabelElement | null)?.control === el
              if (hitSelf || hitLabelForInput) {
                visibleHit = true
                break
              }
              // 若命中点落在一个当前打开的独立浮层（如下拉 menu/listbox/tooltip）中，且被测按钮不在这个浮层内，属于正常覆盖
              const hitPopover = hit.closest('[role="menu"], [role="listbox"], [role="tooltip"], [role="dialog"], [role="alertdialog"], [data-ks-popover]')
              if (!isFullscreenBackdropBtn && hitPopover && !hitPopover.contains(el) && isPopoverLike(hitPopover)) {
                visibleHit = true
                break
              }
            }
            if (visibleHit || !lastHit) continue

            out.push({
              category: "occlusion",
              scope: cfg.label,
              selector: describeEl(el),
              message: `交互控件被 ${describeEl(lastHit)} 遮挡`,
              detail: `探测点=(${Math.round(lastPt[0])},${Math.round(lastPt[1])}) 控件=[${Math.round(r.left)},${Math.round(r.top)}..${Math.round(r.right)},${Math.round(r.bottom)}]`,
            })
          }
        }

        return out
      },
      {
        label,
        tolPx,
        checkOverflow,
        checkFloating,
        checkOcclusion,
        ignoreFloatingSelectors: opts.ignoreFloatingSelectors ?? [],
        ignoreOcclusionSelectors: opts.ignoreOcclusionSelectors ?? [],
      },
    )
    violations.push(...domViolations)
  }

  // 4) 浅色/深色对比度（axe-core）
  if (checkContrast) {
    await ensureAxeInjected(page)
    const axeViolations = await page.evaluate(async (includeSeriousA11y) => {
      const axe = (window as unknown as { axe: { run: (ctx: Document, o: Record<string, unknown>) => Promise<{ violations: Array<{ id: string; impact?: string; help: string; nodes: Array<{ target: string[]; failureSummary?: string }> }> }> } }).axe
      const runOpts = includeSeriousA11y
        ? { resultTypes: ["violations"] }
        : { runOnly: { type: "rule", values: ["color-contrast"] }, resultTypes: ["violations"] }
      const res = await axe.run(document, runOpts)
      const list: { id: string; impact: string; help: string; selector: string; detail: string }[] = []
      for (const v of res.violations) {
        if (includeSeriousA11y && v.id !== "color-contrast" && v.impact !== "serious" && v.impact !== "critical") continue
        for (const n of v.nodes.slice(0, 6)) {
          const summary = (n.failureSummary ?? "").split("\n").map((s) => s.trim()).filter(Boolean).slice(1, 3).join(" ")
          list.push({
            id: v.id,
            impact: v.impact ?? "serious",
            help: v.help,
            selector: n.target.join(" "),
            detail: summary,
          })
        }
      }
      return list
    }, Boolean(opts.includeSeriousA11y))

    for (const v of axeViolations) {
      violations.push({
        category: "contrast",
        scope: label,
        selector: v.selector,
        message: `${v.id}[${v.impact}] ${v.help}`,
        detail: v.detail || undefined,
      })
    }
  }

  // 5) 运行时错误（console.error / pageerror / >=400 HTTP）
  if (opts.runtimeGuard) {
    const rt = opts.keepRuntimeErrors ? opts.runtimeGuard.snapshot() : opts.runtimeGuard.drain()
    for (const v of rt) violations.push({ ...v, scope: `${label}/${v.scope}` })
  }

  const counts: Record<UiViolationCategory, number> = {
    overflow: 0,
    floating: 0,
    occlusion: 0,
    contrast: 0,
    runtime: 0,
  }
  for (const v of violations) counts[v.category]++

  const shotDir = opts.screenshotOnFailDir ?? process.env.SHOTS
  if (violations.length > 0 && shotDir) {
    mkdirSync(shotDir, { recursive: true })
    const safe = label.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-").slice(0, 60)
    await page.screenshot({ path: path.join(shotDir, `ui-guard-fail-${safe}.png`), fullPage: false }).catch(() => {})
  }

  return { label, ok: violations.length === 0, violations, counts }
}

export function formatUiViolations(violations: UiViolation[], max = 6): string {
  return violations
    .slice(0, max)
    .map((v) => `[${v.category}] ${v.selector ? `${v.selector} — ` : ""}${v.message}${v.detail ? ` (${v.detail})` : ""}`)
    .join(" | ")
    + (violations.length > max ? ` ...(+${violations.length - max})` : "")
}

/** 运行通用自检并直接登记到 e2e/lib.ts 的 check() 结果表。 */
export async function assertUiClean(
  page: Page,
  label: string,
  opts: UiAuditOptions = {},
): Promise<UiAuditReport> {
  const report = await auditUiGeometryAndContrast(page, label, opts)
  check(
    `UI 自检通过：${label}`,
    report.ok,
    report.ok ? undefined : formatUiViolations(report.violations),
  )
  return report
}
