// 本地方法检查只复用独占probe命令入口；回环端点拒绝所有模型请求。
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { harnessRoot } from "../../../packages/codex-client/src/rpc"
import { parseCodexServerVersion } from "../../../packages/codex-client/src/identity"
import { WorkspaceWorker } from "./worker"

type Code = "method_check_invalid" | "method_check_unavailable" | "method_check_model_request"
export class MethodCheckWorkerError extends Error {
  constructor(readonly code: Code) {
    super(({ method_check_invalid: "方法检查进程参数无效。", method_check_unavailable: "方法检查固定运行版本不可用。", method_check_model_request: "本地方法检查不允许模型请求。" })[code])
    this.name = "MethodCheckWorkerError"
  }
}
export async function startMethodCheckWorker(checkId: string, deniedRoots: readonly string[]) {
  if (typeof checkId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(checkId) || !Array.isArray(deniedRoots) || !deniedRoots.every(root => typeof root === "string" && path.isAbsolute(root) && !/[\x00-\x1f\x7f]/.test(root))) throw new MethodCheckWorkerError("method_check_invalid")
  const roots = [...deniedRoots]
  let expectedCodexVersion: string
  try {
    const declarations = readFileSync(path.join(harnessRoot, "codex.lock"), "utf8").split(/\r?\n/).filter(line => line.startsWith("runtime="))
    const match = declarations.length === 1 && /^runtime=npm:@openai\/codex@([^\s]+)$/.exec(declarations[0]!)
    if (!match || parseCodexServerVersion(`killstata/${match[1]} (version-check)`) !== match[1]) throw Error()
    expectedCodexVersion = match[1]!
  } catch { throw new MethodCheckWorkerError("method_check_unavailable") }
  let requests = 0
  const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++
    return Response.json({ error: "本地方法检查不允许模型请求。", code: "method_check_model_request" }, { status: 503 })
  } })
  let worker: WorkspaceWorker
  try {
    worker = new WorkspaceWorker(checkId, { url: `http://127.0.0.1:${endpoint.port}/v1`, token: randomUUID(), modelId: "local-method-check", deniedRoots: roots, expectedCodexVersion }, { purpose: "probe" })
  } catch (error) {
    try { await endpoint.stop(true) } catch (cleanupError) { throw Object.assign(new AggregateError([error, cleanupError], "方法检查创建失败，清理未确认。"), { code: "method_check_cleanup_unconfirmed" }) }
    throw error
  }
  let closing: Promise<void> | undefined
  const close = () => {
    if (closing) return closing
    let resolve!: () => void, reject!: (error: unknown) => void
    closing = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    void (async () => {
      const failures: unknown[] = []
      try { await worker.closeProbeAndWait() } catch (error) { failures.push(error) }
      try { await endpoint.stop(true) } catch (error) { failures.push(error) }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, "方法检查清理未确认。")
    })().then(resolve, reject)
    return closing
  }
  return { worker, assertNoModelRequests() { if (requests) throw new MethodCheckWorkerError("method_check_model_request") }, close }
}
