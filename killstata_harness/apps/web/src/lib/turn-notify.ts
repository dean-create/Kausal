import {
  isTauriDesktop,
  requestNativeDesktopNotificationPermission,
  sendNativeDesktopNotification,
} from "./desktop-bridge"

export type KsProgress = {
  stage: string
  label: string
  current: number
  total: number
  etaSeconds: number | null
}

export type TurnTitleStatus = "idle" | "waiting_input" | "completed"

export type DesktopNotifyPermission = "granted" | "denied" | "default" | "unsupported"

export type DesktopNotifyOptions = {
  enabled: boolean
  title: string
  body: string
  tag?: string
  archived?: boolean
  workspaceId?: string
  threadId?: string
}

const PROGRESS_LINE_RE = /^KS_PROGRESS\s+(\{.*\})$/
const MAX_LINE_LEN = 8192
const MAX_ETA_SECONDS = 86400 * 30
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return false
  }
  return true
}

function parseProgressObject(rawJson: string): KsProgress | null {
  if (rawJson.length > MAX_LINE_LEN) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return null
  }
  if (!isPlainRecord(parsed)) return null

  const { stage, label, current, total } = parsed
  const etaSeconds = parsed.etaSeconds !== undefined ? parsed.etaSeconds : parsed.eta_s
  if (typeof stage !== "string" || typeof label !== "string") return null
  const cleanStage = stage.trim()
  const cleanLabel = label.trim()
  if (!cleanStage || !cleanLabel || cleanStage.length > 64 || cleanLabel.length > 200) return null

  if (typeof current !== "number" || typeof total !== "number") return null
  if (!Number.isFinite(current) || !Number.isFinite(total)) return null
  if (current < 0 || total <= 0 || current > total * 10) return null

  let cleanEta: number | null = null
  if (etaSeconds !== undefined && etaSeconds !== null) {
    if (typeof etaSeconds !== "number" || !Number.isFinite(etaSeconds)) return null
    if (etaSeconds < 0 || etaSeconds > MAX_ETA_SECONDS) return null
    cleanEta = etaSeconds
  }

  return {
    stage: cleanStage,
    label: cleanLabel,
    current,
    total,
    etaSeconds: cleanEta,
  }
}

/** 从输出文本中提取最后一条合法的 `KS_PROGRESS {...}` 进度行，畸形内容安全返回 null。 */
export function parseKsProgress(raw: string): KsProgress | null {
  if (typeof raw !== "string" || !raw.includes("KS_PROGRESS")) return null
  const lines = raw.split(/\r\n?|\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]?.trim() ?? ""
    if (!trimmed.startsWith("KS_PROGRESS")) continue
    const match = PROGRESS_LINE_RE.exec(trimmed)
    if (!match?.[1]) continue
    const parsed = parseProgressObject(match[1])
    if (parsed) return parsed
  }
  return null
}

/** 根据当前状态同步浏览器标签页标题，非浏览器环境静默跳过。 */
export function syncDocumentTitle(baseTitle: string, status: TurnTitleStatus): void {
  if (typeof document === "undefined") return
  if (status === "waiting_input") {
    document.title = `[待确认] ${baseTitle}`
  } else if (status === "completed") {
    document.title = `[已完成] ${baseTitle}`
  } else {
    document.title = baseTitle
  }
}

/** 请求桌面通知权限；桌面端走原生系统通知权限，浏览器走 Web Notification API。 */
export async function requestDesktopNotifyPermission(): Promise<DesktopNotifyPermission> {
  if (isTauriDesktop()) {
    return requestNativeDesktopNotificationPermission()
  }
  if (typeof Notification === "undefined" || typeof Notification.requestPermission !== "function") {
    return "unsupported"
  }
  try {
    const result = await Notification.requestPermission()
    if (result === "granted" || result === "denied" || result === "default") return result
    return "denied"
  } catch {
    return "denied"
  }
}

/** 汇总已归档及归档中的线程 ID，供待办过滤与通知门禁复用。 */
export function collectArchivedThreadIds(
  archived: readonly { id: string }[],
  ...extras: readonly ReadonlySet<string>[]
): Set<string> {
  const ids = new Set<string>()
  for (const item of archived) {
    if (item && typeof item.id === "string" && item.id) ids.add(item.id)
  }
  for (const set of extras) {
    for (const id of set) {
      if (id) ids.add(id)
    }
  }
  return ids
}

/** 仅保留未归档线程的待确认项，防止已归档研究混入待办计数与标题提醒。 */
export function filterActivePending<T extends { threadId: string }>(
  pending: readonly T[],
  archivedIds: ReadonlySet<string>,
): T[] {
  if (!archivedIds.size || !pending.length) return [...pending]
  return pending.filter((item) => !archivedIds.has(item.threadId))
}

/** 过滤掉已归档线程 ID（用于 runningIds 等活跃状态投影）。 */
export function filterActiveThreadIds(ids: readonly string[], archivedIds: ReadonlySet<string>): string[] {
  if (!archivedIds.size || !ids.length) return [...ids]
  return ids.filter((id) => !archivedIds.has(id))
}

/** 按活跃待办数量变化同步页签标题：有活跃待办标 `[待确认]`，由非空清零时复位 `idle`。 */
export function syncTitleForPending(baseTitle: string, prevCount: number, nextCount: number): void {
  if (nextCount > 0) syncDocumentTitle(baseTitle, "waiting_input")
  else if (prevCount > 0) syncDocumentTitle(baseTitle, "idle")
}

/** 仅在启用、未归档且窗口处于后台/失焦时发送桌面通知（桌面端走原生 OS 通知并在宿主侧校验失焦）。 */
export function maybeSendDesktopNotify(opts: DesktopNotifyOptions): boolean {
  if (!opts.enabled || opts.archived) return false
  const title = opts.title.trim()
  if (!title) return false
  if (isTauriDesktop()) {
    // 独立画布副窗口不重复派发系统通知，统一由主窗口发送。
    if (typeof window !== "undefined" && typeof window.location?.search === "string") {
      try {
        if (new URLSearchParams(window.location.search).has("ks-canvas")) return false
      } catch {
        // ignore
      }
    }
    void sendNativeDesktopNotification({
      title,
      body: opts.body,
      workspaceId: opts.workspaceId,
      threadId: opts.threadId,
    })
    return true
  }
  if (
    typeof Notification === "undefined" ||
    Notification.permission !== "granted" ||
    typeof document === "undefined" ||
    !document.hidden
  ) {
    return false
  }
  try {
    const notice = new Notification(title, opts.tag ? { body: opts.body, tag: opts.tag } : { body: opts.body })
    notice.onclick = () => {
      try {
        if (typeof window !== "undefined") window.focus()
        notice.close()
      } catch {
        // 聚焦或关闭通知失败时忽略
      }
    }
    return true
  } catch {
    return false
  }
}
