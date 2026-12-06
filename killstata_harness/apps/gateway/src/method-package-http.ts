// 方法包HTTP只处理用户显式动作；包内代码与说明始终作为数据读取。
import path from "node:path"
import type { MethodChecksResponse, MethodDraftRequest, MethodPackageSaveRequest, MethodPackageSelectionRequest, MethodPackageSharePreview, MethodScaffoldRequest } from "../../../packages/contract/src"
import { deleteMethodPackage, listMethodDrafts, listMethodPackages, listMethodVersions, MethodPackageError, prepareMethodPackageShare, previewMethodDraft, readMethodSelection, readMethodVersion, saveMethodVersion, scaffoldMethodDraft, selectMethodVersions } from "./method-packages"
import { MethodCheckError, methodQualification } from "./method-check-records"
import { supportsArFQualification } from "./method-ar-f-oracle"
import type { MethodPackageCheckService } from "./method-package-checks"
import type { WorkspacePaths } from "./workspaces"

function need(value: unknown): asserts value { if (!value) throw new MethodPackageError("method_invalid") }
async function body(request: Request, onIncomplete?: () => void): Promise<unknown> {
  need(request.body)
  const reader = request.body.getReader(), raw = new Uint8Array(16 * 1024)
  let length = 0, done = false, overflow = false
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) { done = true; break }
      if (overflow) {
        length += chunk.value.byteLength
        if (length > 64 * 1024) break
        continue
      }
      if (length + chunk.value.byteLength > raw.length) {
        overflow = true
        length += chunk.value.byteLength
        if (length > 64 * 1024) break
        continue
      }
      raw.set(chunk.value, length); length += chunk.value.byteLength
    }
    if (overflow) throw new MethodPackageError("method_limit")
  } finally {
    if (!done) { onIncomplete?.(); await reader.cancel().catch(() => {}) }
    reader.releaseLock()
  }
  try {
    const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw.subarray(0, length)), stack: (Set<string> | null)[] = []
    for (let i = 0; i < source.length; i++) {
      const c = source[i]
      if (c === '"') {
        const start = i; for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++
        let next = i + 1; while (next < source.length && /\s/.test(source[next]!)) next++
        if (source[next] === ":") { const keys = stack.at(-1), key = JSON.parse(source.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) }
      } else if (c === "{" || c === "[") { stack.push(c === "{" ? new Set() : null); need(stack.length <= 64) }
      else if (c === "}" || c === "]") stack.pop()
    }
    const value = JSON.parse(source)
    function finite(v: unknown): void {
      if (typeof v === "number") need(Number.isFinite(v))
      else if (typeof v === "string") need(Buffer.from(v).toString("utf8") === v)
      else if (Array.isArray(v)) v.forEach(finite)
      else if (v && typeof v === "object") for (const [key, item] of Object.entries(v)) { finite(key); finite(item) }
    }
    finite(value); return value
  } catch { throw new MethodPackageError("method_invalid") }
}

export async function handleMethodPackageHTTP(request: Request, url: URL, w?: WorkspacePaths, checks?: MethodPackageCheckService): Promise<Response | null> {
  const global = !w && /^\/api\/method-packages(?:\/([^/]+)\/versions(?:\/([^/]+))?)?$/.exec(url.pathname)
  const delItem = !w && /^\/api\/method-packages\/items\/([^/]+)$/.exec(url.pathname)
  const local = w && /^\/api\/workspaces\/([^/]+)\/method-packages\/(drafts|preview|save|selection|scaffold)$/.exec(url.pathname)
  const check = w && /^\/api\/workspaces\/([^/]+)\/method-packages\/([^/]+)\/versions\/([^/]+)\/checks$/.exec(url.pathname)
  const share = w && /^\/api\/workspaces\/([^/]+)\/method-packages\/([^/]+)\/versions\/([^/]+)\/share\/(preview|export)$/.exec(url.pathname)
  if (!global && !delItem && !local && !check && !share) return null
  const action = local?.[2], method = request.method
  const allowed = delItem ? ["DELETE"] : share ? ["POST"] : check ? ["GET", "POST"] : global || action === "drafts" ? ["GET"] : action === "selection" ? ["GET", "PUT"] : ["POST"]
  if (!allowed.includes(method)) return Response.json({ error: "不支持的操作" }, { status: 405, headers: { allow: allowed.join(", ") } })
  let closeConnection = false
  const readBody = () => body(request, () => { closeConnection = true })
  try {
    need(!url.searchParams.size)
    if (local || check || share) need((local || check || share)![1] === path.basename(w!.root))
    const current = () => { if (request.signal.aborted) throw new MethodPackageError("method_changed") }
    current()
    if (share) {
      const raw = await readBody(); current()
      need(raw && typeof raw === "object" && !Array.isArray(raw))
      const download = share[4] === "export", expected = raw as Record<string, unknown>
      need(download ? Object.keys(expected).length === 1 && typeof expected.expectedSHA256 === "string" && /^[a-f0-9]{64}$/.test(expected.expectedSHA256) : Object.keys(expected).length === 0)
      const result = prepareMethodPackageShare(share[2]!, share[3]!); current()
      const headers = { "cache-control": "no-store" }
      if (download) {
        if (expected.expectedSHA256 !== result.sha256) throw new MethodPackageError("method_changed")
        return new Response(result.raw, { headers: { ...headers, "content-type": "application/json;charset=utf-8", "content-disposition": `attachment; filename="${result.filename}"` } })
      }
      return Response.json({ schema: "killstata_method_share_preview", version: 1, workspaceId: share[1]!, packageId: share[2]!, contentHash: share[3]!, filename: result.filename,
        sha256: result.sha256, bytes: result.bytes, bundle: result.bundle } satisfies MethodPackageSharePreview, { headers })
    }
    if (check) {
      if (!checks) throw new MethodCheckError("method_check_unavailable")
      const packageId = check[2]!, contentHash = check[3]!
      if (method === "GET") {
        const version = readMethodVersion(packageId, contentHash)
        return Response.json({ schema: "killstata_method_checks_response", version: 1, workspaceId: check[1]!, packageId, contentHash,
          records: checks.list(packageId, contentHash), qualification: methodQualification(packageId, contentHash),
          ...(supportsArFQualification(version.draft.validatorRef) ? { independentAvailable: true } : {}) } satisfies MethodChecksResponse)
      }
      const raw = await readBody(); current()
      const record = await checks.create(packageId, contentHash, raw, { signal: request.signal, isCurrent: () => !request.signal.aborted })
      current(); return Response.json(record, { status: 201 })
    }
    if (delItem) return Response.json(deleteMethodPackage(delItem[1]!))
    if (global) return Response.json(global[2] ? readMethodVersion(global[1]!, global[2]) : global[1] ? listMethodVersions(global[1]) : listMethodPackages())
    if (action === "drafts") return Response.json(listMethodDrafts(w!))
    if (action === "selection" && method === "GET") return Response.json(readMethodSelection(w!))
    const raw = await readBody(); current()
    // Store验证完整字段与CAS；HTTP不从包数据提取权限或命令。
    if (action === "preview") return Response.json(previewMethodDraft(w!, raw as MethodDraftRequest))
    if (action === "save") return Response.json(saveMethodVersion(w!, raw as MethodPackageSaveRequest), { status: 201 })
    if (action === "scaffold") return Response.json(scaffoldMethodDraft(w!, raw as MethodScaffoldRequest), { status: 201 })
    return Response.json(selectMethodVersions(w!, raw as MethodPackageSelectionRequest))
  } catch (error) {
    const failure = error instanceof MethodCheckError ? new MethodCheckError(error.code) : new MethodPackageError(error instanceof MethodPackageError ? error.code : "method_unavailable")
    const headers: Record<string, string> = { ...(share ? { "cache-control": "no-store" } : {}), ...(closeConnection ? { connection: "close" } : {}) }
    return Response.json({ error: failure.message, code: failure.code }, { status: failure.status, ...(Object.keys(headers).length ? { headers } : {}) })
  }
}
