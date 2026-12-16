// Table 1 描述统计/均衡表与活论文槽位速查前端 API 适配层。
import type { ReportPreset, Table1Document } from "../../../../packages/contract/src"
import { isDemoReadOnly } from "../api"
import { triggerBase64Download } from "./studio-api"

export type Table1ExportFormat = "docx" | "tex" | "md" | "xlsx"

export type WorkspaceTable1Item = {
  id: string
  source: "delivery" | "output"
  deliveryId?: string
  deliveryTitle?: string
  path: string
  modifiedAt: number
  table1: Table1Document
}

export type Table1ExportRequest = {
  source: "delivery" | "output"
  deliveryId?: string
  path: string
  format: Table1ExportFormat
  preset?: ReportPreset
  decimals?: number
  title?: string
}

export type ManuscriptSlotItem = {
  key: string
  label: string
  value: string
  group: string
  mustache: string
  latex: string
}

function wsUrl(workspaceId: string, suffix: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}${suffix}`
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  if (isDemoReadOnly()) throw new Error("录制演示只供查看，请退出演示后开始研究。")
  const res = await fetch(url, {
    ...init,
    headers: init?.body && typeof init.body === "string" ? { "content-type": "application/json" } : undefined,
  })
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string }
  if (!res.ok) {
    throw new Error(data.error ?? data.message ?? `请求失败（${res.status}）`)
  }
  return data
}

export async function listTable1(workspaceId: string, signal?: AbortSignal): Promise<WorkspaceTable1Item[]> {
  if (isDemoReadOnly()) return []
  const data = await fetchJson<{ ok?: boolean; items?: WorkspaceTable1Item[] }>(wsUrl(workspaceId, "/table1"), {
    method: "GET",
    signal,
  })
  return Array.isArray(data.items) ? data.items : []
}

export async function exportTable1(
  workspaceId: string,
  payload: Table1ExportRequest,
): Promise<{ filename: string }> {
  const data = await fetchJson<{ ok?: boolean; contentBase64: string; mimeType: string; filename: string }>(
    wsUrl(workspaceId, "/table1/export"),
    { method: "POST", body: JSON.stringify(payload) },
  )
  const filename = data.filename || `table1.${payload.format}`
  triggerBase64Download(data.contentBase64, data.mimeType || "application/octet-stream", filename)
  return { filename }
}

export async function listManuscriptSlots(
  workspaceId: string,
  deliveryId: string,
  opts: { language?: "zh" | "en"; decimals?: number; signal?: AbortSignal } = {},
): Promise<ManuscriptSlotItem[]> {
  if (isDemoReadOnly()) return []
  const q = new URLSearchParams({ deliveryId })
  if (opts.language) q.set("language", opts.language)
  if (opts.decimals !== undefined) q.set("decimals", String(opts.decimals))
  const data = await fetchJson<{ ok?: boolean; slots?: ManuscriptSlotItem[] }>(
    wsUrl(workspaceId, `/manuscript/slots?${q.toString()}`),
    { method: "GET", signal: opts.signal },
  )
  return Array.isArray(data.slots) ? data.slots : []
}
