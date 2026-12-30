// M2 运行时治理 API：网络代理/PyPI 镜像配置、磁盘 5 类占用统计与安全清理、全局脱敏诊断包导出。
import type {
  NetworkConfigPatch,
  NetworkConfigView,
  ProxyMode,
  PypiMirrorPreset,
  StorageBreakdownView,
  StorageCleanResponse,
  StorageCleanTarget,
} from "../../../../packages/contract/src"
import { isDemoReadOnly } from "../api"

export type {
  NetworkConfigPatch,
  NetworkConfigView,
  ProxyMode,
  PypiMirrorPreset,
  StorageBreakdownView,
  StorageCleanResponse,
  StorageCleanTarget,
}

const DEFAULT_DIAGNOSTICS_FILENAME = "kausal-desktop-diagnostics.json"

async function rawRequest(path: string, init?: RequestInit): Promise<Response> {
  if (isDemoReadOnly()) throw new Error("演示模式仅支持查看，退出后可管理网络与存储设置。")
  const r = await fetch(path, {
    ...init,
    headers: init?.body && typeof init.body === "string" ? { "content-type": "application/json" } : undefined,
  })
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { error?: string } | null
    throw new Error(j?.error ?? `请求失败（${r.status}）`)
  }
  return r
}

const jsonRequest = async <T,>(path: string, init?: RequestInit): Promise<T> => (await rawRequest(path, init)).json() as Promise<T>

function parseFilename(disposition: string | null): string {
  const m = disposition ? /filename="?([^";]+)"?/i.exec(disposition) : null
  const clean = m?.[1]?.trim()
  return clean && /^[\w.-]+$/.test(clean) ? clean : DEFAULT_DIAGNOSTICS_FILENAME
}

function triggerFileDownload(blob: Blob, filename: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const runtimeGovernanceApi = {
  getNetwork: (signal?: AbortSignal) => jsonRequest<NetworkConfigView>("/api/runtime/network", { signal }),
  saveNetwork: (body: NetworkConfigPatch) =>
    jsonRequest<NetworkConfigView>("/api/runtime/network", { method: "PUT", body: JSON.stringify(body) }),
  getStorage: (signal?: AbortSignal) => jsonRequest<StorageBreakdownView>("/api/runtime/storage", { signal }),
  cleanStorage: (targets: StorageCleanTarget[]) =>
    jsonRequest<StorageCleanResponse>("/api/runtime/storage/clean", { method: "POST", body: JSON.stringify({ targets }) }),
  downloadDiagnosticsBundle: async (): Promise<{ filename: string }> => {
    const res = await rawRequest("/api/runtime/diagnostics-bundle", { method: "POST", body: "{}" })
    const filename = parseFilename(res.headers.get("content-disposition"))
    const blob = new Blob([await res.text()], { type: "application/json;charset=utf-8" })
    triggerFileDownload(blob, filename)
    return { filename }
  },
}
