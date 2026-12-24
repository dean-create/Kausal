// Python 计算环境探测与按需安装接口封装（独立于 api.ts 保持单文件简洁）。
import type {
  PythonInstallProgress,
  PythonInstallRequest,
  PythonRuntimeStatusView,
} from "../../../../packages/contract/src"
import { isDemoReadOnly } from "../api"

async function jsonReq<T>(path: string, init?: RequestInit): Promise<T> {
  if (isDemoReadOnly()) {
    throw new Error("演示模式仅支持查看，退出后可管理计算环境。")
  }
  const r = await fetch(path, {
    ...init,
    headers: init?.body && typeof init.body === "string" ? { "content-type": "application/json" } : undefined,
  })
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { error?: string } | null
    throw new Error(j?.error ?? `请求失败（${r.status}）`)
  }
  return r.json() as Promise<T>
}

export const pythonRuntimeApi = {
  status: (refresh = false, signal?: AbortSignal) =>
    jsonReq<PythonRuntimeStatusView>(`/api/runtime/python/status${refresh ? "?refresh=1" : ""}`, { signal }),

  probe: (signal?: AbortSignal) =>
    jsonReq<PythonRuntimeStatusView>("/api/runtime/python/probe", { method: "POST", body: "{}", signal }),

  select: (pythonPath: string | null) =>
    jsonReq<PythonRuntimeStatusView>("/api/runtime/python/select", {
      method: "POST",
      body: JSON.stringify({ pythonPath }),
    }),

  startInstall: (body: PythonInstallRequest = {}) =>
    jsonReq<PythonInstallProgress>("/api/runtime/python/install", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  cancelInstall: () =>
    jsonReq<PythonInstallProgress>("/api/runtime/python/install/cancel", {
      method: "POST",
      body: "{}",
    }),

  subscribeInstall: (onProgress: (p: PythonInstallProgress) => void, onError?: () => void): (() => void) => {
    if (typeof EventSource === "undefined" || isDemoReadOnly()) return () => {}
    const es = new EventSource("/api/runtime/python/install/events")
    es.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(ev.data) as PythonInstallProgress
        if (parsed && typeof parsed.phase === "string") onProgress(parsed)
      } catch {
        // 忽略无效事件帧
      }
    }
    es.onerror = () => {
      onError?.()
    }
    return () => {
      es.close()
    }
  },
}
