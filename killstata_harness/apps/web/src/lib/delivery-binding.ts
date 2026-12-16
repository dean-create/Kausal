import type { Delivery } from "../../../../packages/contract/src"
import type { Item } from "../store"

type DeliveryLikeBlock =
  | { kind: "delivery"; id: string; item: Item }
  | { kind: string; id: string }

const DELIVERY_ID_RE = /deliveryId\\*":\\*"([^"\\]+)/

/** 从 research_deliver 工具调用条目中提取稳定 deliveryId。 */
export function extractDeliveryIdFromItem(item: Item): string | undefined {
  if (typeof item.deliveryId === "string" && item.deliveryId.trim()) return item.deliveryId.trim()
  if (Array.isArray(item.contentItems)) {
    for (const part of item.contentItems) {
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        const text = (part as { text: string }).text
        try {
          const parsed = JSON.parse(text) as { deliveryId?: unknown }
          if (typeof parsed?.deliveryId === "string" && parsed.deliveryId.trim()) return parsed.deliveryId.trim()
        } catch {
          const m = DELIVERY_ID_RE.exec(text)
          if (m?.[1]) return m[1]
        }
      }
    }
  }
  if (item.contentItems != null) {
    const m = DELIVERY_ID_RE.exec(JSON.stringify(item.contentItems))
    if (m?.[1]) return m[1]
  }
  return undefined
}

/** 判断交付调用条目是否仍在进行中或尚未返回确定交付结果（禁止按索引顶替旧卡）。 */
export function isDeliveryItemInProgress(item: Item): boolean {
  if (item.status === "inProgress") return true
  if (item.status !== "completed" && item.success === undefined && !extractDeliveryIdFromItem(item)) return true
  return false
}

function itemRequestedTitle(item: Item): string {
  const args = item.arguments
  if (args && typeof args === "object" && typeof (args as { title?: unknown }).title === "string") {
    return (args as { title: string }).title.trim()
  }
  return ""
}

/** 单张 DeliveryCard 的精确绑定：仅按稳定 deliveryId（或已完成旧夹具的唯一标题）匹配，绝不按数组下标错位顶替旧卡。 */
export function resolveDeliveryForCard(item: Item, threadDeliveries: readonly Delivery[]): Delivery | undefined {
  const id = extractDeliveryIdFromItem(item)
  if (id) return threadDeliveries.find((d) => d.id === id)
  if (isDeliveryItemInProgress(item)) return undefined
  const title = itemRequestedTitle(item)
  if (title) {
    const matches = threadDeliveries.filter((d) => d.title === title)
    if (matches.length === 1) return matches[0]
  }
  return undefined
}

/** 统一计算行内交付块与历史未内联交付卡片的精确绑定，避免进行中交付吞掉或顶替历史交付卡。 */
export function resolveInlineDeliveries(
  blocks: readonly DeliveryLikeBlock[],
  threadDeliveries: readonly Delivery[],
): { byBlockId: Map<string, Delivery>; unrepresented: Delivery[] } {
  const byBlockId = new Map<string, Delivery>()
  const boundIds = new Set<string>()
  const deliveryBlocks = blocks.filter((b): b is { kind: "delivery"; id: string; item: Item } => b.kind === "delivery")

  // 第一轮：按确定性 deliveryId 精确绑定
  for (const b of deliveryBlocks) {
    const id = extractDeliveryIdFromItem(b.item)
    if (!id) continue
    const hit = threadDeliveries.find((d) => d.id === id && !boundIds.has(d.id))
    if (hit) {
      byBlockId.set(b.id, hit)
      boundIds.add(hit.id)
    }
  }

  // 第二轮：仅对已完成且无 deliveryId 的旧夹具条目，按标题匹配剩余未绑定交付
  for (const b of deliveryBlocks) {
    if (byBlockId.has(b.id)) continue
    if (extractDeliveryIdFromItem(b.item) || isDeliveryItemInProgress(b.item)) continue
    const title = itemRequestedTitle(b.item)
    if (!title) continue
    const hit = threadDeliveries.find((d) => !boundIds.has(d.id) && d.title === title)
    if (hit) {
      byBlockId.set(b.id, hit)
      boundIds.add(hit.id)
    }
  }

  const unrepresented = threadDeliveries.filter((d) => !boundIds.has(d.id))
  return { byBlockId, unrepresented }
}
