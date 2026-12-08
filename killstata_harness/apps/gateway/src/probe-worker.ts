// 固定捕获目标与现有私有Worker的薄接线；不创建研究线程或模型回合。
import { randomUUID } from "node:crypto"
import { startAdapter, type AdapterOptions, type ProbeWireObserver } from "../../../packages/model-adapter/src/server"
import { parseCodexServerVersion } from "../../../packages/codex-client/src/identity"
import { safeRmSync } from "./lib/file-safety"
import type { CapturedTarget } from "./probe-target"
import { WorkspaceWorker } from "./worker"

type Reason = "invalid_target" | "target_changed" | "cancelled" | "initialization_failed" | "cleanup_unconfirmed"
export class ProbeWorkerError extends Error {
  constructor(readonly code: Reason) { super("模型自检进程未能完成本次操作。"); this.name = "ProbeWorkerError" }
}

export async function startProbeWorker(target: CapturedTarget, options: { runId?: string; signal?: AbortSignal; probeObserve?: ProbeWireObserver; textOnly?: AdapterOptions["textOnly"] } = {}) {
  // Captured外层可变；所有异步路径仅使用本次固定引用和scope副本。
  let fixed: Pick<CapturedTarget, "upstream" | "accounting" | "isCurrent" | "bindingId" | "modelId" | "expectedCodexVersion"> & { deniedRoots: string[] }
  try {
    const { upstream, accounting, isCurrent, bindingId, modelId, expectedCodexVersion } = target
    if (target.availability !== "available" || !upstream || typeof isCurrent !== "function" || !/^[a-f0-9]{64}$/.test(bindingId) || typeof modelId !== "string" || !modelId || modelId !== upstream.model || typeof expectedCodexVersion !== "string" || parseCodexServerVersion(`killstata/${expectedCodexVersion} (version-check)`) !== expectedCodexVersion || !Array.isArray(target.deniedRoots)) throw new ProbeWorkerError("invalid_target")
    fixed = { upstream, accounting, isCurrent, bindingId, modelId, expectedCodexVersion, deniedRoots: [...target.deniedRoots] }
  } catch { throw new ProbeWorkerError("invalid_target") }
  const { upstream, accounting, isCurrent, bindingId, modelId, expectedCodexVersion, deniedRoots } = fixed, { signal, probeObserve, textOnly } = options
  const current = () => {
    try {
      const value: unknown = isCurrent.call(target)
      if (value instanceof Promise) void Promise.prototype.then.call(value, undefined, () => {})
      return value === true
    } catch { return false }
  }
  if (signal?.aborted) throw new ProbeWorkerError("cancelled")
  if (!current()) throw new ProbeWorkerError("target_changed")
  let worker: WorkspaceWorker | undefined, adapter: ReturnType<typeof startAdapter> | undefined
  let closed = false, initialized = false, returned = false, closing: Promise<void> | undefined
  const close = () => {
    closed = true
    signal?.removeEventListener("abort", aborted)
    if (closing) return closing
    let resolve!: () => void, reject!: (error: unknown) => void
    closing = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    void (async () => {
      let failed = false
      try { await worker?.closeProbeAndWait() } catch { failed = true }
      if (worker?.paths?.root) try { safeRmSync(worker.paths.root, { recursive: true, force: true }) } catch {}
      try { await adapter?.stop() } catch { failed = true }
      if (failed) throw new ProbeWorkerError("cleanup_unconfirmed")
    })().then(resolve, reject)
    return closing
  }
  const aborted = () => {
    closed = true
    // init尚未挂接RPC时stopAndWait不能确认退出；等ensure终态统一清理。
    if (initialized) void close().catch(() => {})
  }
  signal?.addEventListener("abort", aborted, { once: true })
  try {
    if (signal?.aborted) throw new ProbeWorkerError("cancelled")
    const token = randomUUID()
    adapter = startAdapter({ resolve: () => upstream, accounting, probeObserve, textOnly, requestGuard: () => !closed && !signal?.aborted && current(), requireToken: token })
    worker = new WorkspaceWorker(options.runId ?? randomUUID(), { url: `http://127.0.0.1:${adapter.port}/v1`, token, modelId, deniedRoots, expectedCodexVersion }, { purpose: "probe" })
    await worker.ensure(); initialized = true
    const targetCurrent = current()
    if (signal?.aborted) throw new ProbeWorkerError("cancelled")
    if (!targetCurrent) throw new ProbeWorkerError("target_changed")
    returned = true
    return { worker, bindingId, close }
  } catch (error) {
    throw error instanceof ProbeWorkerError ? error : new ProbeWorkerError("initialization_failed")
  } finally {
    if (!returned) await close()
  }
}
